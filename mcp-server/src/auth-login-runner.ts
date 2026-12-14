/**
 * 一键可视化登录存态异步执行器（封装 reusable-kit/examples/save-auth.mjs）
 *
 * 支持 3 种零命令行触发模式：
 *   - auto:   无验证码/滑块环境自动登录并落盘双通道快照（.auth/app-auth.json 或角色快照，权限 0600）
 *   - manual: 在宿主机弹出可见 Chrome 窗口，人工完成登录/验证码后自动抓取 cookies + storage 落盘
 *   - cdp:    从本机已登录的 Chrome CDP 端口（如 9222）秒级抓态保存，不关闭用户浏览器
 *
 * 安全约束：
 *   - 单实例互斥运行，防止并发弹出多个 Chrome 窗口；
 *   - 严禁将临时传入的明文密码写入日志或磁盘；日志输出经脱敏截断；
 *   - 支持一键取消并通过 killProcessTree 跨平台清理子进程树。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ensureNoProxyHosts } from '../../poc-framework/core/cdp-helper.ts';
import { resolveAllowedHosts, sanitizeForAudit, validateTargetUrl } from './guardrails.ts';
import { resolveAuthFilePath } from './auth-inspector.ts';
import { killProcessTree, resolveOfflinePlaywrightCli } from './job-manager.ts';

export type AuthLoginMode = 'auto' | 'manual' | 'cdp';
export type AuthLoginStatus = 'idle' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface StartAuthLoginInput {
  mode: AuthLoginMode;
  baseUrl?: string;
  tenant?: string;
  tenantApi?: string;
  username?: string;
  password?: string;
  authRole?: string;
  cdpUrl?: string;
  headless?: boolean;
  timeoutSec?: number;
}

export interface AuthLoginState {
  status: AuthLoginStatus;
  mode?: AuthLoginMode;
  authRole?: string;
  authFile?: string;
  startedAt?: string;
  finishedAt?: string;
  exitCode?: number | null;
  message: string;
  logTail: string[];
}

export interface AuthLoginExecContext {
  mode: AuthLoginMode;
  workspaceRoot: string;
  scriptPath: string;
  authFile: string;
  env: NodeJS.ProcessEnv;
  args: string[];
  timeoutMs: number;
  onLog: (line: string) => void;
  registerCancel: (fn: () => Promise<void>) => void;
}

export type AuthLoginExecutor = (ctx: AuthLoginExecContext) => Promise<{ exitCode: number | null; cancelled?: boolean }>;

export interface AuthLoginRunnerOptions {
  workspaceRoot: string;
  envObj: Record<string, string | undefined>;
  executor?: AuthLoginExecutor;
  onEvent?: (event: string, state: AuthLoginState) => void;
}

function resolveOfflineNodePath(workspaceRoot: string, envObj: Record<string, string | undefined>): string {
  const candidates = [
    path.join(workspaceRoot, 'node_modules'),
    path.join(workspaceRoot, 'poc-framework', 'node_modules'),
  ];
  const pwCli = resolveOfflinePlaywrightCli(workspaceRoot, path.join(workspaceRoot, 'poc-framework'), envObj);
  if (pwCli) {
    // .../node_modules/@playwright/test/cli.js 或 .../node_modules/playwright/cli.js
    const marker = `${path.sep}node_modules${path.sep}`;
    const idx = pwCli.lastIndexOf(marker);
    if (idx >= 0) {
      candidates.unshift(pwCli.slice(0, idx + marker.length - 1));
    }
  }
  const existing = candidates.filter((d) => fs.existsSync(d));
  const inherited = String(envObj.NODE_PATH || '').trim();
  if (inherited) existing.push(inherited);
  return [...new Set(existing)].join(path.delimiter);
}

const defaultAuthLoginExecutor: AuthLoginExecutor = async (ctx) => {
  let cancelled = false;
  const child = spawn(process.execPath, [ctx.scriptPath, ...ctx.args], {
    cwd: ctx.workspaceRoot,
    env: ctx.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    detached: process.platform !== 'win32',
  });

  ctx.registerCancel(async () => {
    cancelled = true;
    await killProcessTree(child);
  });

  const handleChunk = (chunk: Buffer): void => {
    for (const line of chunk.toString('utf8').split(/\r?\n/)) {
      const t = line.trim();
      if (t) ctx.onLog(String(sanitizeForAudit(t)));
    }
  };
  child.stdout?.on('data', handleChunk);
  child.stderr?.on('data', handleChunk);

  const timer = setTimeout(() => {
    ctx.onLog(`登录等待超时（>${Math.round(ctx.timeoutMs / 1000)}s），正在清理子进程...`);
    void killProcessTree(child);
  }, ctx.timeoutMs);
  timer.unref();

  const exitCode = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => resolve(code));
  });
  clearTimeout(timer);

  return { exitCode, cancelled };
};

export class AuthLoginRunner {
  private readonly workspaceRoot: string;
  private readonly envObj: Record<string, string | undefined>;
  private readonly executor: AuthLoginExecutor;
  private readonly onEvent?: (event: string, state: AuthLoginState) => void;
  private cancelHook: (() => Promise<void>) | null = null;
  private state: AuthLoginState = {
    status: 'idle',
    message: '尚未触发一键登录存态',
    logTail: [],
  };

  constructor(options: AuthLoginRunnerOptions) {
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.envObj = options.envObj;
    this.executor = options.executor ?? defaultAuthLoginExecutor;
    this.onEvent = options.onEvent;
  }

  getState(): AuthLoginState {
    return { ...this.state, logTail: [...this.state.logTail] };
  }

  start(input: StartAuthLoginInput): AuthLoginState {
    if (this.state.status === 'running') {
      throw new Error('当前已有登录存态任务正在进行中，请完成登录或先点击「取消」');
    }

    const mode: AuthLoginMode =
      input.mode === 'manual' ? 'manual' : input.mode === 'cdp' ? 'cdp' : 'auto';
    const scriptPath = path.join(this.workspaceRoot, 'reusable-kit', 'examples', 'save-auth.mjs');
    if (!fs.existsSync(scriptPath)) {
      throw new Error(`未找到离线登录脚本：${scriptPath}`);
    }

    const baseUrl = String(input.baseUrl || this.envObj.APP_BASE_URL || this.envObj.TEST_BASE_URL || '').trim();
    const cdpUrl = String(input.cdpUrl || this.envObj.DEBUG_CDP || this.envObj.TEST_CDP_URL || '').trim();

    if (mode === 'cdp') {
      if (!cdpUrl) throw new Error('CDP 抓态模式必须提供本地 Chrome CDP 地址（如 http://127.0.0.1:9222）');
    } else {
      const allowedHosts = resolveAllowedHosts(this.envObj);
      const urlCheck = validateTargetUrl(baseUrl, allowedHosts);
      if (!urlCheck.ok) {
        throw new Error(urlCheck.reason || '目标登录 URL 未通过白名单校验');
      }
    }

    const username = String(input.username || this.envObj.APP_USER || this.envObj.TEST_USERNAME || '').trim();
    const password = String(input.password || this.envObj.APP_PASS || this.envObj.TEST_PASSWORD || '').trim();
    if (mode === 'auto' && (!username || !password)) {
      throw new Error('自动登录模式需先填写测试账号与密码（可在上方环境配置保存，或在登录前填入），或改用「手动弹窗登录」');
    }

    const authRole = String(input.authRole || this.envObj.APP_AUTH_ROLE || 'default').trim() || 'default';
    const authFile = resolveAuthFilePath(this.workspaceRoot, authRole === 'default' ? '' : authRole, this.envObj);
    fs.mkdirSync(path.dirname(authFile), { recursive: true });

    const args: string[] = ['--out', authFile];
    if (mode === 'auto') args.push('--auto');

    const timeoutMs = Math.max(
      15_000,
      Math.min(300_000, (input.timeoutSec ?? (mode === 'manual' ? 180 : 90)) * 1000),
    );

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...this.envObj,
      PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
      NODE_PATH: resolveOfflineNodePath(this.workspaceRoot, this.envObj),
      APP_AUTH_FILE: authFile,
      APP_MANUAL_LOGIN_TIMEOUT_MS: String(timeoutMs),
    };
    if (baseUrl) {
      childEnv.APP_BASE_URL = baseUrl;
      childEnv.TEST_BASE_URL = baseUrl;
    }
    if (input.tenant !== undefined) childEnv.APP_TENANT = String(input.tenant).trim();
    if (input.tenantApi !== undefined) childEnv.APP_TENANT_API = String(input.tenantApi).trim();
    if (username) childEnv.APP_USER = username;
    if (password) childEnv.APP_PASS = password;
    if (mode === 'cdp') {
      childEnv.TEST_CDP_URL = cdpUrl;
    } else {
      delete childEnv.TEST_CDP_URL;
      delete childEnv.DEBUG_CDP;
    }
    if (mode === 'auto') {
      childEnv.TEST_HEADLESS = input.headless === false ? 'false' : 'true';
    } else if (mode === 'manual') {
      childEnv.TEST_HEADLESS = 'false';
    }
    ensureNoProxyHosts([baseUrl, cdpUrl], childEnv);

    this.state = {
      status: 'running',
      mode,
      authRole,
      authFile: path.relative(this.workspaceRoot, authFile).replace(/\\/g, '/'),
      startedAt: new Date().toISOString(),
      message:
        mode === 'manual'
          ? '已在宿主机拉起 Chrome 登录窗口，请完成登录进入首页（跳出 /login 后自动抓态保存）...'
          : mode === 'cdp'
            ? `正在从 CDP (${cdpUrl}) 抓取已登录浏览器双通道态...`
            : '正在执行无头自动登录并保存双通道态...',
      logTail: [],
    };
    this.emit('auth.login.running');

    const appendLog = (line: string): void => {
      this.state.logTail.push(line.slice(0, 320));
      if (this.state.logTail.length > 30) {
        this.state.logTail.splice(0, this.state.logTail.length - 30);
      }
    };

    void (async () => {
      try {
        const res = await this.executor({
          mode,
          workspaceRoot: this.workspaceRoot,
          scriptPath,
          authFile,
          env: childEnv,
          args,
          timeoutMs,
          onLog: appendLog,
          registerCancel: (fn) => {
            this.cancelHook = fn;
          },
        });
        this.state.finishedAt = new Date().toISOString();
        this.state.exitCode = res.exitCode;
        if (res.cancelled || (this.state.status as AuthLoginStatus) === 'cancelled') {
          this.state.status = 'cancelled';
          this.state.message = '已取消本次登录存态任务';
        } else if (res.exitCode === 0) {
          this.state.status = 'succeeded';
          this.state.message = `双通道免登录态已成功落盘：${this.state.authFile}`;
        } else {
          this.state.status = 'failed';
          const lastErr = this.state.logTail[this.state.logTail.length - 1] || `exitCode=${res.exitCode}`;
          this.state.message = `登录存态失败：${lastErr}`;
        }
      } catch (err) {
        this.state.finishedAt = new Date().toISOString();
        if ((this.state.status as AuthLoginStatus) !== 'cancelled') {
          this.state.status = 'failed';
          const msg = err instanceof Error ? err.message : String(err);
          appendLog(msg);
          this.state.message = `登录存态异常：${msg}`;
        }
      } finally {
        this.cancelHook = null;
        this.emit(`auth.login.${this.state.status}`);
      }
    })();

    return this.getState();
  }

  async cancel(): Promise<AuthLoginState> {
    if (this.state.status !== 'running') {
      return this.getState();
    }
    this.state.status = 'cancelled';
    this.state.message = '正在取消登录存态任务并清理浏览器进程...';
    if (this.cancelHook) {
      await this.cancelHook().catch(() => {});
    }
    this.state.finishedAt = new Date().toISOString();
    this.emit('auth.login.cancelled');
    return this.getState();
  }

  private emit(eventName: string): void {
    this.onEvent?.(eventName, this.getState());
  }
}
