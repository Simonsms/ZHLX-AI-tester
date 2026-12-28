/**
 * 异步测试任务队列、Server 端长轮询与跨平台进程取消中枢
 * 对应业务级 MCP 工具：start_test_job / get_test_job_result / cancel_test_job
 *
 * 核心工程约束（ADR-06 / ADR-07 / ADR-10）：
 *   1. URL 白名单 + Spec 路径防穿越 + AUTO_ 前缀隔离 + 严禁 shell=true 命令注入
 *   2. Server 端长轮询 get_test_job_result(wait_seconds=20, 上限 35s)：事件驱动唤醒，彻底杜绝 35B 高频空轮询雪崩
 *   3. Playwright JSON 报告四态映射与防假绿审计（NO_API 强制降级 FIX_CASE，绝不放过伪通过）
 *   4. 跨平台安全终止子进程树（Windows taskkill /T /F；Linux/POSIX SIGTERM → SIGKILL）
 */
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { ensureNoProxyHosts } from '../../poc-framework/core/cdp-helper.ts';
import type {
  FourStateVerdict,
  JobStatus,
  TestCaseSummary,
  TestJobMode,
  TestJobRecord,
} from './types.ts';
import {
  DEFAULT_SPEC_ROOTS,
  ensureAutoDataPrefix,
  resolveAllowedHosts,
  resolveSafeSpecPath,
  validateTargetUrl,
} from './guardrails.ts';
import { resolveAbsoluteAuthFile } from './env-config.ts';
import {
  buildFailureBundle,
  createSnapshotId,
  extractLocatorCandidatesFromAnnotations,
  FailureClusterStore,
  validateVerificationReceipt,
} from './failure-cluster.ts';

export const TERMINAL_JOB_STATUSES = new Set<JobStatus>([
  'completed',
  'failed',
  'cancelled',
  'timeout',
]);

export interface StartJobInput {
  suiteOrSpec: string;
  envId?: string;
  baseUrl?: string;
  mode?: TestJobMode;
  workers?: number;
  repeat?: number;
  injectAuth?: boolean;
  authRole?: string;
  cdpUrl?: string;
  autoDataPrefix?: string;
  timeoutSec?: number;
}

export interface JobExecutionContext {
  job: TestJobRecord;
  workspaceRoot: string;
  projectRoot: string;
  jobDir: string;
  resultsJsonPath: string;
  env: NodeJS.ProcessEnv;
  onLog: (stream: 'stdout' | 'stderr', line: string) => void;
  registerCancel: (cancelFn: () => Promise<void>) => void;
}

export interface JobExecutionOutput {
  exitCode: number | null;
  timedOut?: boolean;
  cancelled?: boolean;
  reportPath?: string;
  resultsJsonPath?: string;
  cases?: TestCaseSummary[];
}

export type JobExecutor = (ctx: JobExecutionContext) => Promise<JobExecutionOutput>;

export interface JobManagerOptions {
  workspaceRoot: string;
  runtimeDir?: string;
  maxConcurrentJobs?: number;
  allowedSpecRoots?: string[];
  envRegistry?: Record<string, string>;
  envObj?: Record<string, string | undefined>;
  executor?: JobExecutor;
  clusterStore?: FailureClusterStore;
  onJobEvent?: (event: string, payload: Record<string, unknown>) => void;
}

/** 安全读取工作区当前 Git HEAD 提交 SHA 与提交时间（非 Git 环境或超时优雅降级） */
function readWorkspaceGitHead(workspaceRoot: string): { sha: string; commitAt?: string } {
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%H|%cI'], {
      cwd: workspaceRoot,
      encoding: 'utf8',
      timeout: 1_500,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const [sha, commitAt] = out.split('|');
    return { sha: sha || 'unknown', commitAt: commitAt || undefined };
  } catch {
    return { sha: 'unknown' };
  }
}

/** 跨平台强制清理子进程树，防止残留僵尸 Chromium / Node worker */
export async function killProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (!pid || child.killed) return;
  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        shell: false,
      });
      killer.once('exit', () => resolve());
      killer.once('error', () => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      });
    });
    return;
  }

  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      done();
    }, 1_500);
    timer.unref();
    child.once('exit', () => {
      clearTimeout(timer);
      done();
    });
  });
}

/** 根据错误文本、注解与状态映射 ADR-07 四态结论 */
export function classifyCaseVerdict(input: {
  status: TestCaseSummary['status'];
  errorMessage?: string;
  annotations?: Array<{ type: string; description?: string }>;
}): { verdict: FourStateVerdict; noApi: boolean; warnFallback: boolean } {
  const annotations = input.annotations ?? [];
  const err = String(input.errorMessage || '');
  const annTypes = annotations.map((a) => String(a.type || '').toUpperCase());
  const annTexts = annotations.map((a) => `${a.type}:${a.description || ''}`).join(' ');

  const noApi =
    annTypes.includes('NO_API') ||
    /\bNO_API\b/i.test(annTexts) ||
    /\bNO_API\b|业务接口捕获数为\s*0|未捕获到匹配/.test(err);
  const warnFallback =
    annTypes.includes('WARN_FALLBACK') || /\bWARN_FALLBACK\b/i.test(annTexts);

  // 严防假绿：即便状态表面 passed，只要标记了 NO_API 或显式失败注解也强降为 FIX_CASE
  if (noApi) {
    return { verdict: 'FIX_CASE', noApi: true, warnFallback };
  }
  if (annTypes.includes('SUSPECT_BUG')) {
    return { verdict: 'SUSPECT_BUG', noApi: false, warnFallback };
  }
  if (annTypes.includes('FIX_CASE')) {
    return { verdict: 'FIX_CASE', noApi: false, warnFallback };
  }
  if (annTypes.includes('FAIL_LOCATOR')) {
    return { verdict: 'FAIL_LOCATOR', noApi: false, warnFallback };
  }

  if (input.status === 'passed' || input.status === 'skipped') {
    return { verdict: 'PASS', noApi: false, warnFallback };
  }

  // 失败文本快速四态归类（Layer 1 信号）
  if (/HTTP\s*5\d\d|status\s*[:=]\s*5\d\d|SUSPECT_BUG|接口返回异常|保存失败|系统异常|502|503|504/i.test(err)) {
    return { verdict: 'SUSPECT_BUG', noApi: false, warnFallback };
  }
  if (
    /strict mode violation|locator\(|waiting for locator|getByRole|getByText|未找到可见|element\(s\) not found|Timeout \d+ms exceeded/i.test(
      err,
    )
  ) {
    return { verdict: 'FAIL_LOCATOR', noApi: false, warnFallback };
  }
  return { verdict: 'FIX_CASE', noApi: false, warnFallback };
}

/** 递归解析 Playwright 官方 `--reporter=json` 输出文件 */
export function parsePlaywrightJsonReport(jsonPath: string): TestCaseSummary[] {
  if (!fs.existsSync(jsonPath)) return [];
  const raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as { suites?: unknown[] };
  const out: TestCaseSummary[] = [];
  let seq = 0;

  const visitSuite = (suite: Record<string, unknown>, parentTitles: string[]): void => {
    const title = typeof suite.title === 'string' && suite.title ? suite.title : '';
    const file = typeof suite.file === 'string' ? suite.file : '';
    const nextTitles = title ? [...parentTitles, title] : parentTitles;

    const specs = Array.isArray(suite.specs) ? (suite.specs as Array<Record<string, unknown>>) : [];
    for (const spec of specs) {
      const specTitle = typeof spec.title === 'string' ? spec.title : '';
      const specFile = typeof spec.file === 'string' && spec.file ? spec.file : file;
      const tests = Array.isArray(spec.tests) ? (spec.tests as Array<Record<string, unknown>>) : [];

      for (const t of tests) {
        seq += 1;
        const results = Array.isArray(t.results) ? (t.results as Array<Record<string, unknown>>) : [];
        const last = results[results.length - 1] ?? {};
        const rawStatus = String(last.status || t.status || 'failed');
        const normalizedStatus: TestCaseSummary['status'] =
          rawStatus === 'passed' || rawStatus === 'expected'
            ? 'passed'
            : rawStatus === 'skipped'
              ? 'skipped'
              : rawStatus === 'timedOut'
                ? 'timedOut'
                : rawStatus === 'interrupted'
                  ? 'interrupted'
                  : 'failed';

        const durationMs = results.reduce(
          (acc, r) => acc + (typeof r.duration === 'number' ? r.duration : 0),
          0,
        );
        const errObj = (last.error || (Array.isArray(last.errors) ? last.errors[0] : undefined)) as
          | { message?: string; stack?: string }
          | undefined;
        const annotations = [
          ...(Array.isArray(t.annotations) ? (t.annotations as Array<{ type: string; description?: string }>) : []),
          ...(Array.isArray(last.annotations)
            ? (last.annotations as Array<{ type: string; description?: string }>)
            : []),
        ];
        const attachments = Array.isArray(last.attachments)
          ? (last.attachments as Array<{ name?: string; contentType?: string; path?: string }>).map((a) => ({
              name: String(a.name || 'attachment'),
              contentType: String(a.contentType || 'application/octet-stream'),
              path: a.path,
            }))
          : [];

        const classified = classifyCaseVerdict({
          status: normalizedStatus,
          errorMessage: errObj?.message,
          annotations,
        });

        const locatorCandidates = extractLocatorCandidatesFromAnnotations(annotations);

        out.push({
          caseId: `case_${String(seq).padStart(3, '0')}`,
          title: [...nextTitles, specTitle].filter(Boolean).join(' > ') || `case_${seq}`,
          file: specFile,
          status: normalizedStatus,
          verdict: classified.verdict,
          durationMs,
          retries: Math.max(0, results.length - 1),
          noApi: classified.noApi,
          warnFallback: classified.warnFallback,
          errorMessage: errObj?.message,
          errorStack: errObj?.stack,
          ...(locatorCandidates ? { locatorCandidates } : {}),
          annotations,
          attachments,
        });
      }
    }

    const children = Array.isArray(suite.suites) ? (suite.suites as Array<Record<string, unknown>>) : [];
    for (const child of children) visitSuite(child, nextTitles);
  };

  for (const s of Array.isArray(raw.suites) ? (raw.suites as Array<Record<string, unknown>>) : []) {
    visitSuite(s, []);
  }
  return out;
}

/** 查找本地离线 @playwright/test CLI 路径（严禁使用 npx 联网） */
export function resolveOfflinePlaywrightCli(
  workspaceRoot: string,
  projectRoot: string,
  envObj: Record<string, string | undefined> = process.env,
): string | null {
  const candidates = [
    envObj.PW_CLI_PATH || '',
    path.join(projectRoot, 'node_modules', '@playwright', 'test', 'cli.js'),
    path.join(projectRoot, 'node_modules', 'playwright', 'cli.js'),
    path.join(workspaceRoot, 'node_modules', '@playwright', 'test', 'cli.js'),
    path.join(workspaceRoot, 'node_modules', 'playwright', 'cli.js'),
    path.join(workspaceRoot, '..', 'node_modules', '@playwright', 'test', 'cli.js'),
    path.join(workspaceRoot, '..', 'node_modules', 'playwright', 'cli.js'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

/** 默认离线 Playwright 执行器（调用本地已安装 @playwright/test/cli.js，绝不运行 npx） */
export const defaultPlaywrightExecutor: JobExecutor = async (ctx) => {
  const pwCli = resolveOfflinePlaywrightCli(ctx.workspaceRoot, ctx.projectRoot, ctx.env);
  if (!pwCli) {
    throw new Error(
      '未找到本地离线 @playwright/test/cli.js（严禁使用 npx 联网）；请先运行 init-poc.sh/init.sh 或设置 PW_CLI_PATH',
    );
  }

  const configCandidates = [
    path.join(ctx.projectRoot, 'playwright.config.ts'),
    path.join(ctx.projectRoot, 'playwright.config.mjs'),
    path.join(ctx.workspaceRoot, 'reusable-kit', 'examples', 'playwright.config.mjs'),
  ];
  const configFile = configCandidates.find((p) => fs.existsSync(p));
  const specArg = path.relative(ctx.projectRoot, ctx.job.resolvedSpecPath).replace(/\\/g, '/');

  // 若配置已内置 PLAYWRIGHT_JSON_OUTPUT_NAME + timing-reporter，不传 --reporter=json 避免覆盖用时采集器
  let configHasEmbeddedJsonAndTiming = false;
  if (configFile) {
    try {
      const cfgText = fs.readFileSync(configFile, 'utf8');
      configHasEmbeddedJsonAndTiming =
        cfgText.includes('PLAYWRIGHT_JSON_OUTPUT_NAME') && cfgText.includes('timing-reporter');
    } catch {
      configHasEmbeddedJsonAndTiming = false;
    }
  }

  const args = [pwCli, 'test', specArg, `--workers=${ctx.job.workers}`, `--repeat-each=${ctx.job.repeat}`];
  if (!configHasEmbeddedJsonAndTiming) {
    args.push('--reporter=json');
  }
  if (configFile) {
    args.push(`--config=${configFile}`);
  }

  const childEnv: NodeJS.ProcessEnv = {
    ...ctx.env,
    PLAYWRIGHT_JSON_OUTPUT_NAME: ctx.resultsJsonPath,
  };

  let cancelled = false;
  let timedOut = false;
  const child = spawn(process.execPath, args, {
    cwd: ctx.projectRoot,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    detached: process.platform !== 'win32',
  });

  ctx.registerCancel(async () => {
    cancelled = true;
    await killProcessTree(child);
  });

  const pipeLines = (stream: 'stdout' | 'stderr', chunk: Buffer): void => {
    for (const line of chunk.toString('utf8').split(/\r?\n/)) {
      if (line.trim()) ctx.onLog(stream, line);
    }
  };
  child.stdout?.on('data', (c: Buffer) => pipeLines('stdout', c));
  child.stderr?.on('data', (c: Buffer) => pipeLines('stderr', c));

  const maxJobMs = Math.max(30_000, Number(ctx.env.MCP_JOB_TIMEOUT_MS || 10 * 60 * 1000));
  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    void killProcessTree(child);
  }, maxJobMs);
  timeoutHandle.unref();

  const exitCode = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => resolve(code));
  });
  clearTimeout(timeoutHandle);

  const cases = parsePlaywrightJsonReport(ctx.resultsJsonPath);
  const htmlReport = path.join(ctx.projectRoot, 'playwright-report', 'index.html');
  return {
    exitCode,
    timedOut,
    cancelled,
    reportPath: fs.existsSync(htmlReport)
      ? path.relative(ctx.workspaceRoot, htmlReport).replace(/\\/g, '/')
      : undefined,
    resultsJsonPath: fs.existsSync(ctx.resultsJsonPath)
      ? path.relative(ctx.workspaceRoot, ctx.resultsJsonPath).replace(/\\/g, '/')
      : undefined,
    cases,
  };
};

export class TestJobManager {
  readonly workspaceRoot: string;
  readonly runtimeDir: string;
  readonly maxConcurrentJobs: number;
  private readonly allowedSpecRoots: string[];
  private readonly envRegistry: Record<string, string>;
  private readonly envObj: Record<string, string | undefined>;
  private readonly executor: JobExecutor;
  private readonly clusterStore?: FailureClusterStore;
  private readonly onJobEvent?: (event: string, payload: Record<string, unknown>) => void;

  private readonly jobs = new Map<string, TestJobRecord>();
  private readonly queue: string[] = [];
  private readonly activeJobIds = new Set<string>();
  private readonly cancelHooks = new Map<string, () => Promise<void>>();
  private readonly emitter = new EventEmitter();

  constructor(options: JobManagerOptions) {
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.runtimeDir = path.resolve(options.runtimeDir ?? path.join(this.workspaceRoot, '.mcp-runtime'));
    this.envObj = options.envObj ?? process.env;
    this.maxConcurrentJobs = Math.max(
      1,
      Math.min(4, options.maxConcurrentJobs ?? Number(this.envObj.MCP_MAX_CONCURRENT_JOBS || 2)),
    );
    this.allowedSpecRoots = options.allowedSpecRoots ?? DEFAULT_SPEC_ROOTS;
    this.envRegistry = options.envRegistry ?? this.parseEnvRegistry();
    this.executor = options.executor ?? defaultPlaywrightExecutor;
    this.clusterStore = options.clusterStore;
    this.onJobEvent = options.onJobEvent;
    this.emitter.setMaxListeners(100);
    fs.mkdirSync(path.join(this.runtimeDir, 'jobs'), { recursive: true });
  }

  private parseEnvRegistry(): Record<string, string> {
    const out: Record<string, string> = {};
    const raw = String(this.envObj.MCP_ENV_URLS || '').trim();
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Record<string, string>;
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string' && v.trim()) out[k] = v.trim();
        }
      } catch {
        // ignore invalid json
      }
    }
    const defaultUrl = this.envObj.APP_BASE_URL || this.envObj.TEST_BASE_URL || '';
    if (defaultUrl && !out.default) out.default = defaultUrl;
    return out;
  }

  /** 启动异步测试任务（先过全部安全护栏，再入队调度） */
  startJob(input: StartJobInput): TestJobRecord {
    const specCheck = resolveSafeSpecPath(input.suiteOrSpec, this.workspaceRoot, this.allowedSpecRoots);
    if (!specCheck.ok || !specCheck.absolutePath || !specCheck.relativePath || !specCheck.projectRoot) {
      throw new Error(specCheck.reason || '非法测试脚本路径');
    }

    const envId = String(input.envId || 'default').trim() || 'default';
    const dynamicRegistry = { ...this.parseEnvRegistry(), ...this.envRegistry };
    const rawUrl =
      String(input.baseUrl || '').trim() ||
      dynamicRegistry[envId] ||
      this.envObj.APP_BASE_URL ||
      this.envObj.TEST_BASE_URL ||
      'http://127.0.0.1';

    const allowedHosts = resolveAllowedHosts(this.envObj);
    const urlCheck = validateTargetUrl(rawUrl, allowedHosts);
    if (!urlCheck.ok || !urlCheck.normalizedUrl) {
      throw new Error(urlCheck.reason || '目标 URL 未通过白名单校验');
    }

    const mode: TestJobMode = input.mode === 'smoke' ? 'smoke' : 'regression';
    const cdpUrl = String(input.cdpUrl ?? this.envObj.DEBUG_CDP ?? this.envObj.TEST_CDP_URL ?? '').trim();
    const warnings: string[] = [];

    let workers = Math.max(1, Math.min(4, Math.floor(input.workers ?? 1)));
    if (cdpUrl && workers > 1) {
      warnings.push(`CDP 单实例接管模式不支持多 worker 并行，已自动将 workers=${workers} 降为 1`);
      workers = 1;
    }
    const repeat = Math.max(1, Math.min(5, Math.floor(input.repeat ?? (mode === 'smoke' ? 1 : 1))));
    const injectAuth = input.injectAuth !== false;
    const authRole = String(input.authRole || this.envObj.APP_AUTH_ROLE || 'default').trim() || 'default';

    const jobId = `job_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const autoDataPrefix = ensureAutoDataPrefix(input.autoDataPrefix || 'AUTO_WB_', jobId.slice(-6));
    const gitHead = readWorkspaceGitHead(this.workspaceRoot);
    const snapshotId = createSnapshotId(jobId, gitHead.sha);

    const record: TestJobRecord = {
      jobId,
      status: 'queued',
      suiteOrSpec: specCheck.relativePath,
      resolvedSpecPath: specCheck.absolutePath,
      envId,
      baseUrl: urlCheck.normalizedUrl,
      mode,
      workers,
      repeat,
      injectAuth,
      authRole,
      cdpUrl,
      autoDataPrefix,
      snapshotId,
      commitSha: gitHead.sha,
      createdAt: new Date().toISOString(),
      pollCount: 0,
      fastPollCount: 0,
      summary: {
        total: 0,
        passed: 0,
        failed: 0,
        skipped: 0,
        noApiCount: 0,
        warnFallbackCount: 0,
        verdictCounts: { PASS: 0, FAIL_LOCATOR: 0, FIX_CASE: 0, SUSPECT_BUG: 0 },
      },
      durationBreakdown: {
        queueWaitMs: 0,
        executionMs: 0,
        totalMs: 0,
        slowestCases: [],
      },
      cases: [],
      stdoutTail: [],
      stderrTail: [],
      warnings,
    };

    this.jobs.set(jobId, record);
    this.persistJob(record);
    this.queue.push(jobId);
    this.notifyChange(record, 'job.queued');
    this.pumpQueue();
    return this.snapshotJob(record);
  }

  getJob(jobId: string): TestJobRecord | null {
    const inMem = this.jobs.get(jobId);
    if (inMem) return this.snapshotJob(inMem);
    const diskPath = path.join(this.runtimeDir, 'jobs', jobId, 'job.json');
    if (fs.existsSync(diskPath)) {
      try {
        const loaded = JSON.parse(fs.readFileSync(diskPath, 'utf8')) as TestJobRecord;
        this.jobs.set(jobId, loaded);
        return this.snapshotJob(loaded);
      } catch {
        return null;
      }
    }
    return null;
  }

  listJobs(limit = 30): TestJobRecord[] {
    return [...this.jobs.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, Math.max(1, limit))
      .map((j) => this.snapshotJob(j));
  }

  /**
   * Server 端长轮询获取任务结果（核心防 35B 轮询雪崩设计）：
   *   - waitSeconds 默认 20，硬限 [0, 35]（低于 MCP 45s 默认调用超时）
   *   - 若任务已终态，0ms 立刻返回
   *   - 若任务运行中/排队中，事件驱动挂起直至状态跃迁或 waitSeconds 超时，再返回最新快照
   */
  async waitForJobResult(
    jobId: string,
    waitSeconds = 20,
  ): Promise<{
    job: TestJobRecord;
    waitedMs: number;
    statusChanged: boolean;
    recommendedNextPollMs: number;
    pollingWarning?: string;
  }> {
    const record = this.jobs.get(jobId) ?? this.loadJobIntoMemory(jobId);
    if (!record) {
      throw new Error(`未找到任务：${jobId}`);
    }

    const clampedWaitSec = Math.max(0, Math.min(35, Number.isFinite(waitSeconds) ? waitSeconds : 20));
    const now = Date.now();
    record.pollCount += 1;
    if (record.lastPollAt && now - record.lastPollAt < 5_000 && clampedWaitSec < 3) {
      record.fastPollCount += 1;
    }
    record.lastPollAt = now;

    const initialStatus = record.status;
    let waitedMs = 0;

    if (!TERMINAL_JOB_STATUSES.has(record.status) && clampedWaitSec > 0) {
      const startedWait = Date.now();
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          this.emitter.off(`job:${jobId}`, onUpdate);
          clearTimeout(timer);
          resolve();
        };
        const onUpdate = (updated: TestJobRecord) => {
          // 只要到达终态，或从 queued 变为 running，立即唤醒调用方
          if (TERMINAL_JOB_STATUSES.has(updated.status) || updated.status !== initialStatus) {
            finish();
          }
        };
        const timer = setTimeout(finish, Math.round(clampedWaitSec * 1000));
        timer.unref();
        this.emitter.on(`job:${jobId}`, onUpdate);
        // 双重检查，避免注册监听前刚完成竞态
        if (TERMINAL_JOB_STATUSES.has(record.status) || record.status !== initialStatus) {
          finish();
        }
      });
      waitedMs = Date.now() - startedWait;
    }

    const isDone = TERMINAL_JOB_STATUSES.has(record.status);
    const pollingWarning =
      record.fastPollCount >= 3
        ? `检测到高频短轮询（fastPollCount=${record.fastPollCount}），请保持 wait_seconds=20 使用服务端长轮询，避免挤占 35B 上下文`
        : undefined;

    return {
      job: this.snapshotJob(record),
      waitedMs,
      statusChanged: record.status !== initialStatus,
      recommendedNextPollMs: isDone ? 0 : 1_000,
      pollingWarning,
    };
  }

  /** 安全终止排队中或执行中的测试任务，并清理子进程树 */
  async cancelJob(
    jobId: string,
    reason = 'cancelled by user/agent',
  ): Promise<{ cancelled: boolean; previousStatus: JobStatus; status: JobStatus; cleanedArtifacts: boolean }> {
    const record = this.jobs.get(jobId) ?? this.loadJobIntoMemory(jobId);
    if (!record) {
      throw new Error(`未找到任务：${jobId}`);
    }
    const previousStatus = record.status;
    if (TERMINAL_JOB_STATUSES.has(previousStatus)) {
      return { cancelled: false, previousStatus, status: previousStatus, cleanedArtifacts: false };
    }

    record.cancelReason = reason;
    const qIdx = this.queue.indexOf(jobId);
    if (qIdx >= 0) {
      this.queue.splice(qIdx, 1);
      record.status = 'cancelled';
      record.finishedAt = new Date().toISOString();
      record.durationBreakdown.totalMs = Date.now() - Date.parse(record.createdAt);
      this.persistJob(record);
      this.notifyChange(record, 'job.cancelled');
      return { cancelled: true, previousStatus, status: 'cancelled', cleanedArtifacts: true };
    }

    const hook = this.cancelHooks.get(jobId);
    if (hook) {
      await hook();
    }
    if (!TERMINAL_JOB_STATUSES.has(record.status)) {
      record.status = 'cancelled';
      record.finishedAt = new Date().toISOString();
      this.persistJob(record);
      this.notifyChange(record, 'job.cancelled');
    }
    return { cancelled: true, previousStatus, status: record.status, cleanedArtifacts: true };
  }

  /** 优雅关闭所有运行中的任务（用于服务退出清理） */
  async shutdownAll(): Promise<void> {
    for (const jobId of [...this.queue, ...this.activeJobIds]) {
      await this.cancelJob(jobId, 'mcp-server shutdown').catch(() => {});
    }
  }

  private loadJobIntoMemory(jobId: string): TestJobRecord | null {
    const diskPath = path.join(this.runtimeDir, 'jobs', jobId, 'job.json');
    if (!fs.existsSync(diskPath)) return null;
    try {
      const loaded = JSON.parse(fs.readFileSync(diskPath, 'utf8')) as TestJobRecord;
      this.jobs.set(jobId, loaded);
      return loaded;
    } catch {
      return null;
    }
  }

  private pumpQueue(): void {
    while (this.activeJobIds.size < this.maxConcurrentJobs && this.queue.length > 0) {
      const nextId = this.queue.shift();
      if (!nextId) break;
      const job = this.jobs.get(nextId);
      if (!job || job.status !== 'queued') continue;
      this.activeJobIds.add(nextId);
      void this.runJob(job);
    }
  }

  private async runJob(job: TestJobRecord): Promise<void> {
    const jobDir = path.join(this.runtimeDir, 'jobs', job.jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    const resultsJsonPath = path.join(jobDir, 'results.json');

    const startedMs = Date.now();
    job.status = 'running';
    job.startedAt = new Date(startedMs).toISOString();
    job.durationBreakdown.queueWaitMs = Math.max(0, startedMs - Date.parse(job.createdAt));
    this.persistJob(job);
    this.notifyChange(job, 'job.running');

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...this.envObj,
      APP_BASE_URL: job.baseUrl,
      TEST_BASE_URL: job.baseUrl,
      AUTO_DATA_PREFIX: job.autoDataPrefix,
      MCP_JOB_ID: job.jobId,
    };
    if (job.authRole && job.authRole !== 'default') {
      childEnv.APP_AUTH_ROLE = job.authRole;
    }
    if (job.cdpUrl) {
      childEnv.DEBUG_CDP = job.cdpUrl;
    }
    if (job.injectAuth) {
      // 统一将相对或未设置的 APP_AUTH_FILE 规范为基于 workspaceRoot 的绝对路径，彻底避免 poc-framework 子目录 cwd 错位
      childEnv.APP_AUTH_FILE = resolveAbsoluteAuthFile(this.workspaceRoot, childEnv);
    } else {
      delete childEnv.APP_AUTH_FILE;
    }
    // 免疫沙箱/企业代理拦截本地环回与目标业务域名
    ensureNoProxyHosts([job.baseUrl, job.cdpUrl, childEnv.API_BASE_URL], childEnv);

    const projectRoot = job.suiteOrSpec.startsWith('poc-framework/')
      ? path.join(this.workspaceRoot, 'poc-framework')
      : this.workspaceRoot;

    const appendTail = (arr: string[], line: string) => {
      arr.push(line.slice(0, 400));
      if (arr.length > 40) arr.splice(0, arr.length - 40);
    };

    try {
      const execOut = await this.executor({
        job: this.snapshotJob(job),
        workspaceRoot: this.workspaceRoot,
        projectRoot,
        jobDir,
        resultsJsonPath,
        env: childEnv,
        onLog: (stream, line) => {
          appendTail(stream === 'stdout' ? job.stdoutTail : job.stderrTail, line);
        },
        registerCancel: (cancelFn) => {
          this.cancelHooks.set(job.jobId, cancelFn);
        },
      });

      const finishedMs = Date.now();
      job.finishedAt = new Date(finishedMs).toISOString();
      job.exitCode = execOut.exitCode;
      job.reportPath = execOut.reportPath;
      job.resultsJsonPath = execOut.resultsJsonPath;
      job.durationBreakdown.executionMs = Math.max(0, finishedMs - startedMs);
      job.durationBreakdown.totalMs = Math.max(0, finishedMs - Date.parse(job.createdAt));

      const cases = execOut.cases ?? [];
      job.cases = cases;
      this.computeSummary(job);

      if (execOut.cancelled || (job.status as JobStatus) === 'cancelled') {
        job.status = 'cancelled';
      } else if (execOut.timedOut) {
        job.status = 'timeout';
        job.verdict = 'FIX_CASE';
      } else if (
        execOut.exitCode === 0 &&
        job.summary.failed === 0 &&
        job.summary.noApiCount === 0 &&
        job.summary.verdictCounts.SUSPECT_BUG === 0 &&
        job.summary.verdictCounts.FIX_CASE === 0 &&
        job.summary.verdictCounts.FAIL_LOCATOR === 0
      ) {
        job.status = 'completed';
        job.verdict = 'PASS';
      } else {
        job.status = 'failed';
        job.verdict = this.pickAggregateVerdict(job);
      }

      // P1 #4：为失败用例落盘快照锁定的 FailureBundle，并执行回执验真与失败簇状态机更新
      const bundlePaths: Record<string, string> = {};
      for (let idx = 0; idx < job.cases.length; idx++) {
        const c = job.cases[idx];
        if ((c.status !== 'passed' && c.status !== 'skipped') || c.noApi) {
          try {
            const bundle = buildFailureBundle(job, idx);
            const safeCaseId = c.caseId.replace(/[^a-zA-Z0-9._-]+/g, '_');
            const bundlePath = path.join(jobDir, `failure-bundle-${safeCaseId}.json`);
            fs.writeFileSync(bundlePath, JSON.stringify(bundle, null, 2), 'utf8');
            bundlePaths[c.caseId] = bundlePath;
          } catch {
            // ignore non-fatal bundle write error
          }
        }
      }
      if (Object.keys(bundlePaths).length > 0) {
        job.failureBundlePaths = bundlePaths;
      }

      const latestHead = readWorkspaceGitHead(this.workspaceRoot);
      let specMtimeMs: number | undefined;
      try {
        if (job.resolvedSpecPath && fs.existsSync(job.resolvedSpecPath)) {
          specMtimeMs = fs.statSync(job.resolvedSpecPath).mtimeMs;
        }
      } catch {
        // ignore stat error
      }
      const receipt = validateVerificationReceipt({
        job,
        currentCommitSha: latestHead.sha,
        currentCommitAt: latestHead.commitAt,
        specMtimeMs,
      });
      job.receiptStatus = receipt.status;
      job.receiptReasons = receipt.reasons;
      if (receipt.reasons.length > 0) {
        job.warnings.push(...receipt.reasons);
      }
      if (this.clusterStore && job.cases.length > 0) {
        this.clusterStore.recordJobOutcome(job);
      }
    } catch (err) {
      const finishedMs = Date.now();
      job.finishedAt = new Date(finishedMs).toISOString();
      job.durationBreakdown.executionMs = Math.max(0, finishedMs - startedMs);
      job.durationBreakdown.totalMs = Math.max(0, finishedMs - Date.parse(job.createdAt));
      appendTail(job.stderrTail, err instanceof Error ? err.message : String(err));
      if ((job.status as JobStatus) !== 'cancelled') {
        job.status = 'failed';
        job.verdict = 'FIX_CASE';
      }
    } finally {
      this.cancelHooks.delete(job.jobId);
      this.activeJobIds.delete(job.jobId);
      this.persistJob(job);
      this.notifyChange(job, `job.${job.status}`);
      this.pumpQueue();
    }
  }

  private computeSummary(job: TestJobRecord): void {
    const verdictCounts: Record<FourStateVerdict, number> = {
      PASS: 0,
      FAIL_LOCATOR: 0,
      FIX_CASE: 0,
      SUSPECT_BUG: 0,
    };
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    let noApiCount = 0;
    let warnFallbackCount = 0;

    for (const c of job.cases) {
      if (c.status === 'passed' && !c.noApi) passed += 1;
      else if (c.status === 'skipped' && !c.noApi) skipped += 1;
      else failed += 1;
      if (c.noApi) noApiCount += 1;
      if (c.warnFallback) warnFallbackCount += 1;
      // A4 修复：正常 skipped 用例仅计入 summary.skipped，不虚增 verdictCounts.PASS
      if (c.status !== 'skipped' || c.noApi) {
        verdictCounts[c.verdict] = (verdictCounts[c.verdict] || 0) + 1;
      }
    }

    job.summary = {
      total: job.cases.length,
      passed,
      failed,
      skipped,
      noApiCount,
      warnFallbackCount,
      verdictCounts,
    };
    job.durationBreakdown.slowestCases = [...job.cases]
      .sort((a, b) => b.durationMs - a.durationMs)
      .slice(0, 5)
      .map((c) => ({ title: c.title, durationMs: c.durationMs, status: c.status }));
  }

  private pickAggregateVerdict(job: TestJobRecord): FourStateVerdict {
    if (job.summary.verdictCounts.SUSPECT_BUG > 0) return 'SUSPECT_BUG';
    if (job.summary.noApiCount > 0 || job.summary.verdictCounts.FIX_CASE > 0) return 'FIX_CASE';
    if (job.summary.verdictCounts.FAIL_LOCATOR > 0) return 'FAIL_LOCATOR';
    return 'FIX_CASE';
  }

  private persistJob(job: TestJobRecord): void {
    try {
      const dir = path.join(this.runtimeDir, 'jobs', job.jobId);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify(job, null, 2), 'utf8');
    } catch {
      // ignore persistence error
    }
  }

  private notifyChange(job: TestJobRecord, eventName: string): void {
    this.emitter.emit(`job:${job.jobId}`, job);
    this.onJobEvent?.(eventName, {
      jobId: job.jobId,
      status: job.status,
      verdict: job.verdict,
      summary: job.summary,
    });
  }

  private snapshotJob(job: TestJobRecord): TestJobRecord {
    return JSON.parse(JSON.stringify(job)) as TestJobRecord;
  }
}
