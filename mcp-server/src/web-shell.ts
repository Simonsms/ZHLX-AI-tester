/**
 * 阶段 2 切片 2.3：极薄 5 面板 Web 调度壳与 REST/SSE 控制器（零外部前端依赖、零构建、纯内网离线直出）
 *
 * 严格遵循 ADR-06 / ADR-09 / ADR-10 裁剪边界：
 *   - 仅保留 5 个高价值面板：① 用例与环境注入 ② 任务队列与实时进度 ③ 四态证据中心
 *     ④ 计划先行失败归因审批抽屉（默认不勾选写入）⑤ RAG 试检索与 AI 审计日志；
 *   - 坚决不做需求管理、手工用例 CRUD、Postman 或多角色 RBAC 大后台；
 *   - 所有调度/归因/检索/体检请求统一走 McpProtocolEngine.invokeTool，100% 复用 6 道安全护栏与脱敏审计日志。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { HttpRouteContext, McpProtocolEngine } from './mcp-protocol.ts';
import type { TestJobManager } from './job-manager.ts';
import type { AuditLogger } from './audit-log.ts';
import { renderQaGraphHtml, type HybridQaRagEngine } from './qa-rag.ts';
import { loadPerfTimingView, resolveTimingReportHtmlPath } from './perf-diagnoser.ts';
import { DEFAULT_SPEC_ROOTS, resolveAllowedHosts } from './guardrails.ts';
import {
  getSanitizedConfigView,
  probeAiGateways,
  saveEnvConfig,
  type SaveConfigInput,
} from './env-config.ts';
import type { AuthLoginMode, AuthLoginRunner } from './auth-login-runner.ts';
import type { FailureClusterStore } from './failure-cluster.ts';

export interface WebShellDeps {
  workspaceRoot: string;
  engine: McpProtocolEngine;
  jobManager: TestJobManager;
  ragEngine: HybridQaRagEngine;
  authLoginRunner: AuthLoginRunner;
  clusterStore?: FailureClusterStore;
  audit: AuditLogger;
  envObj: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
}

export interface DiscoveredSpecItem {
  relativePath: string;
  group: string;
  presetAlias?: string;
}

const PRESET_ALIASES: Record<string, string> = {
  'poc-framework/tests/poc-verify.spec.ts': 'poc-smoke',
  'reusable-kit/examples/list-init.spec.mjs': 'list-init',
  'reusable-kit/examples/crud-draft.spec.mjs': 'crud-draft',
  'reusable-kit/examples/entity-create.spec.mjs': 'entity-create',
};

/** 扫描白名单脚本目录（最深 3 层，跳过 node_modules 与隐藏目录） */
export function discoverAllowedSpecs(
  workspaceRoot: string,
  allowedRoots: string[] = DEFAULT_SPEC_ROOTS,
): DiscoveredSpecItem[] {
  const results: DiscoveredSpecItem[] = [];
  const seen = new Set<string>();
  const skipDirs = new Set(['node_modules', '.git', '.auth', '.mcp-runtime', 'playwright-report', 'test-results']);

  const walk = (dir: string, group: string, depth: number): void => {
    if (depth > 3 || !fs.existsSync(dir)) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (skipDirs.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, group, depth + 1);
      } else if (/\.spec\.(ts|mjs|js)$/i.test(ent.name)) {
        const rel = path.relative(workspaceRoot, full).replace(/\\/g, '/');
        if (seen.has(rel)) continue;
        seen.add(rel);
        results.push({
          relativePath: rel,
          group,
          presetAlias: PRESET_ALIASES[rel],
        });
      }
    }
  };

  for (const root of allowedRoots) {
    walk(path.join(workspaceRoot, root), root, 0);
  }
  return results.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

function sendJson(res: HttpRouteContext['res'], status: number, payload: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload, null, 2));
}

async function parseRequestJson(ctx: HttpRouteContext): Promise<Record<string, unknown> | null> {
  const raw = await ctx.readBody(1024 * 1024);
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export function createWebShellHandlers(deps: WebShellDeps) {
  const triageHistory: Array<Record<string, unknown>> = [];

  const recordTriage = (item: Record<string, unknown>): void => {
    triageHistory.unshift({
      recorded_at: new Date().toISOString(),
      ...item,
    });
    if (triageHistory.length > 30) triageHistory.length = 30;
  };

  const publicRouteHandler = (ctx: HttpRouteContext): boolean => {
    if (ctx.method === 'GET' && ctx.pathname === '/favicon.ico') {
      ctx.res.writeHead(204);
      ctx.res.end();
      return true;
    }
    if (ctx.method === 'GET' && (ctx.pathname === '/' || ctx.pathname === '/ui')) {
      ctx.res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      ctx.res.end(renderWebShellHtml(deps.engine.serverInfo.version));
      return true;
    }
    return false;
  };

  const authenticatedRouteHandler = async (ctx: HttpRouteContext): Promise<boolean> => {
    const { method, pathname, url } = ctx;

    // 1. 实时 SSE 事件流（前端携带 Authorization 头通过 fetch 流式消费，绝不在 URL 泄漏 Token）
    if (method === 'GET' && pathname === '/api/events') {
      ctx.attachSse();
      return true;
    }

    // 2. 面板 1：白名单用例清单与脱敏环境摘要
    if (method === 'GET' && pathname === '/api/specs') {
      const specs = discoverAllowedSpecs(deps.workspaceRoot);
      const allowedHosts = resolveAllowedHosts(deps.envObj);
      const rawDefaultUrl = deps.envObj.APP_BASE_URL || deps.envObj.TEST_BASE_URL || 'http://127.0.0.1';
      const defaultBaseUrl = rawDefaultUrl.includes('<internal') ? 'http://127.0.0.1' : rawDefaultUrl;
      sendJson(ctx.res, 200, {
        specs,
        allowedHosts,
        defaultBaseUrl,
        defaultCdpUrl: deps.envObj.DEBUG_CDP || deps.envObj.TEST_CDP_URL || '',
        maxConcurrentJobs: deps.jobManager.maxConcurrentJobs,
        authRequired: ctx.authRequired,
      });
      return true;
    }

    // 3. 面板 1：双通道登录态与 CDP 探活（复用 check_env_auth_status）
    if (method === 'GET' && pathname === '/api/auth-status') {
      const toolRes = await deps.engine.invokeTool(
        'check_env_auth_status',
        {
          env_id: url.searchParams.get('env_id') || 'default',
          auth_role: url.searchParams.get('auth_role') || 'default',
          ...(url.searchParams.has('cdp_url') ? { cdp_url: url.searchParams.get('cdp_url') || '' } : {}),
        },
        'http',
      );
      sendJson(ctx.res, toolRes.isError ? 400 : 200, toolRes.structuredContent ?? { error: toolRes.content[0]?.text });
      return true;
    }

    // 3b. 面板 1：可视化 .env 环境与内网模型网关配置（密文零回显 + 保存即热生效，免命令行与重启）
    if (method === 'GET' && pathname === '/api/config') {
      sendJson(ctx.res, 200, getSanitizedConfigView(deps.workspaceRoot, deps.envObj));
      return true;
    }
    if (method === 'POST' && pathname === '/api/config') {
      const body = await parseRequestJson(ctx);
      if (!body) {
        sendJson(ctx.res, 400, { error: 'Invalid JSON request body' });
        return true;
      }
      const started = Date.now();
      try {
        const view = saveEnvConfig(deps.workspaceRoot, body as SaveConfigInput, deps.envObj);
        deps.audit.record({
          timestamp: new Date().toISOString(),
          requestId: null,
          transport: 'http',
          toolName: 'web_save_env_config',
          durationMs: Date.now() - started,
          ok: true,
          responseLines: 1,
          responseBytes: 0,
          argSummary: body,
        });
        sendJson(ctx.res, 200, view);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        deps.audit.record({
          timestamp: new Date().toISOString(),
          requestId: null,
          transport: 'http',
          toolName: 'web_save_env_config',
          durationMs: Date.now() - started,
          ok: false,
          responseLines: 1,
          responseBytes: 0,
          argSummary: body,
          meta: { error: msg },
        });
        sendJson(ctx.res, 400, { error: msg });
      }
      return true;
    }
    if (method === 'POST' && pathname === '/api/config/test-llm') {
      const started = Date.now();
      const probe = await probeAiGateways(deps.envObj, deps.fetchImpl ?? globalThis.fetch);
      deps.audit.record({
        timestamp: new Date().toISOString(),
        requestId: null,
        transport: 'http',
        toolName: 'web_test_llm_gateways',
        durationMs: Date.now() - started,
        ok: probe.ok,
        responseLines: probe.results.length,
        responseBytes: 0,
        argSummary: {},
      });
      sendJson(ctx.res, 200, probe);
      return true;
    }

    // 3c. 面板 1：零命令行一键登录存态（自动登录 / 手动弹窗登录 / CDP 秒级抓态）
    if (method === 'GET' && pathname === '/api/auth-login/status') {
      sendJson(ctx.res, 200, deps.authLoginRunner.getState());
      return true;
    }
    if (method === 'POST' && pathname === '/api/auth-login') {
      const body = await parseRequestJson(ctx);
      if (!body) {
        sendJson(ctx.res, 400, { error: 'Invalid JSON request body' });
        return true;
      }
      const started = Date.now();
      try {
        const mode = (
          body.mode === 'manual' ? 'manual' : body.mode === 'cdp' ? 'cdp' : 'auto'
        ) as AuthLoginMode;
        const state = deps.authLoginRunner.start({
          mode,
          baseUrl: body.base_url ? String(body.base_url) : undefined,
          tenant: body.tenant !== undefined ? String(body.tenant) : undefined,
          tenantApi: body.tenant_api !== undefined ? String(body.tenant_api) : undefined,
          username: body.username ? String(body.username) : undefined,
          password: body.password ? String(body.password) : undefined,
          authRole: body.auth_role ? String(body.auth_role) : undefined,
          cdpUrl: body.cdp_url ? String(body.cdp_url) : undefined,
          headless: typeof body.headless === 'boolean' ? body.headless : undefined,
          timeoutSec: typeof body.timeout_sec === 'number' ? body.timeout_sec : undefined,
        });
        deps.audit.record({
          timestamp: new Date().toISOString(),
          requestId: null,
          transport: 'http',
          toolName: 'web_start_auth_login',
          durationMs: Date.now() - started,
          ok: true,
          responseLines: 1,
          responseBytes: 0,
          argSummary: body,
        });
        sendJson(ctx.res, 202, state);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        sendJson(ctx.res, 400, { error: msg });
      }
      return true;
    }
    if (method === 'POST' && pathname === '/api/auth-login/cancel') {
      const state = await deps.authLoginRunner.cancel();
      sendJson(ctx.res, 200, state);
      return true;
    }

    // 4. 面板 2：任务列表（含并发元数据与失败簇摘要）
    if (method === 'GET' && pathname === '/api/clusters') {
      const clusters = deps.clusterStore ? deps.clusterStore.listClusters(50) : [];
      sendJson(ctx.res, 200, { clusters });
      return true;
    }

    if (method === 'GET' && pathname === '/api/jobs') {
      const jobs = deps.jobManager.listJobs(30).map((j) => {
        if (!deps.clusterStore) return j;
        return {
          ...j,
          cases: j.cases.map((c) => ({
            ...c,
            clusterInfo: deps.clusterStore!.getCaseClusterState(c.file || j.suiteOrSpec, c.title || c.caseId),
          })),
        };
      });
      const activeCount = jobs.filter((j) => j.status === 'running').length;
      const queuedCount = jobs.filter((j) => j.status === 'queued').length;
      sendJson(ctx.res, 200, {
        jobs,
        activeCount,
        queuedCount,
        maxConcurrentJobs: deps.jobManager.maxConcurrentJobs,
      });
      return true;
    }

    // 5. 面板 1 -> 2：触发异步测试任务（统一经 start_test_job 6 道护栏）
    if (method === 'POST' && pathname === '/api/jobs') {
      const body = await parseRequestJson(ctx);
      if (!body) {
        sendJson(ctx.res, 400, { error: 'Invalid JSON request body' });
        return true;
      }
      const toolRes = await deps.engine.invokeTool('start_test_job', body, 'http');
      sendJson(ctx.res, toolRes.isError ? 400 : 202, toolRes.structuredContent ?? { error: toolRes.content[0]?.text });
      return true;
    }

    // 6. 面板 2：一键终止排队/运行中任务（统一经 cancel_test_job）
    if (method === 'POST' && /^\/api\/jobs\/[^/]+\/cancel$/.test(pathname)) {
      const jobId = decodeURIComponent(pathname.slice('/api/jobs/'.length, -'/cancel'.length));
      const body = (await parseRequestJson(ctx)) ?? {};
      const toolRes = await deps.engine.invokeTool(
        'cancel_test_job',
        { job_id: jobId, reason: body.reason ? String(body.reason) : 'cancelled via Web Shell' },
        'http',
      );
      sendJson(ctx.res, toolRes.isError ? 400 : 200, toolRes.structuredContent ?? { error: toolRes.content[0]?.text });
      return true;
    }

    // 7. 面板 3：5 维只读性能体检（统一经 diagnose_test_perf）+ 步骤级用时快照/瀑布流报告
    if (method === 'POST' && pathname === '/api/perf') {
      const body = await parseRequestJson(ctx);
      if (!body) {
        sendJson(ctx.res, 400, { error: 'Invalid JSON request body' });
        return true;
      }
      const toolRes = await deps.engine.invokeTool('diagnose_test_perf', body, 'http');
      sendJson(ctx.res, toolRes.isError ? 400 : 200, toolRes.structuredContent ?? { error: toolRes.content[0]?.text });
      return true;
    }
    if (method === 'GET' && pathname === '/api/perf/timing') {
      const timing = loadPerfTimingView(deps.workspaceRoot);
      sendJson(ctx.res, 200, {
        available: Boolean(timing),
        timing,
      });
      return true;
    }
    if (method === 'GET' && pathname === '/api/perf/timing-report') {
      const htmlAbs = resolveTimingReportHtmlPath(deps.workspaceRoot);
      if (!htmlAbs) {
        ctx.res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        ctx.res.end(
          '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>暂无用时瀑布流报告</title></head><body style="font-family:sans-serif;padding:32px;color:#334155;"><h2>尚未生成步骤级用时报告</h2><p>请先在面板 1 执行一次 <code>poc-framework/tests/*.spec.ts</code> 测试任务，执行完成后将自动产出 <code>poc-framework/timing-report/index.html</code>。</p></body></html>',
        );
        return true;
      }
      ctx.res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      ctx.res.end(fs.readFileSync(htmlAbs, 'utf8'));
      return true;
    }

    // 8. 面板 4：计划先行失败归因与受控审批（统一经 triage_test_failure，默认只读）
    if (method === 'GET' && pathname === '/api/triages') {
      sendJson(ctx.res, 200, { triages: triageHistory });
      return true;
    }
    if (method === 'POST' && pathname === '/api/triage') {
      const body = await parseRequestJson(ctx);
      if (!body) {
        sendJson(ctx.res, 400, { error: 'Invalid JSON request body' });
        return true;
      }
      const toolRes = await deps.engine.invokeTool(
        'triage_test_failure',
        { ...body, apply_patch: body.apply_patch === true },
        'http',
      );
      const data = (toolRes.structuredContent ?? { error: toolRes.content[0]?.text }) as Record<string, unknown>;
      if (!toolRes.isError) recordTriage(data);
      sendJson(ctx.res, toolRes.isError ? 400 : 200, data);
      return true;
    }

    // 9. 面板 5：Hybrid QA-RAG 试检索（统一经 search_qa_knowledge，<=80 行硬控）
    if (method === 'POST' && pathname === '/api/rag/search') {
      const body = await parseRequestJson(ctx);
      if (!body) {
        sendJson(ctx.res, 400, { error: 'Invalid JSON request body' });
        return true;
      }
      const toolRes = await deps.engine.invokeTool('search_qa_knowledge', body, 'http');
      sendJson(ctx.res, toolRes.isError ? 400 : 200, {
        ...(toolRes.structuredContent ?? {}),
        rendered_text: toolRes.content[0]?.text ?? '',
      });
      return true;
    }

    // 10. 面板 5：单文件离线人审 HTML 依赖图谱
    if (method === 'GET' && pathname === '/api/graph/html') {
      const html = renderQaGraphHtml(deps.ragEngine.getGraphSnapshot());
      ctx.res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      ctx.res.end(html);
      return true;
    }

    return false;
  };

  return { publicRouteHandler, authenticatedRouteHandler };
}

/** 渲染零构建、零外部 CDN 的极薄 5 面板 Web 调度壳单页 HTML */
export function renderWebShellHtml(version = '1.3.0'): string {
  const safeVer = String(version).replace(/[^0-9A-Za-z._-]/g, '');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='7' fill='%231d4ed8'/%3E%3Ctext x='16' y='22' text-anchor='middle' font-family='sans-serif' font-size='18' font-weight='700' fill='%23fff'%3EZ%3C/text%3E%3C/svg%3E" />
<title>ZHLX-AI-tester · 阶段 2 极薄 5 面板调度壳</title>
<style>
  :root {
    --bg: #f3f5f9;
    --surface: #ffffff;
    --surface-subtle: #f8fafc;
    --border: #dce3ee;
    --border-strong: #c5d0e0;
    --ink: #0f172a;
    --ink-2: #334155;
    --muted: #64748b;
    --accent: #1d4ed8;
    --accent-soft: #eff6ff;
    --accent-border: #bfdbfe;
    --pass: #15803d;
    --pass-bg: #ecfdf5;
    --locator: #b45309;
    --locator-bg: #fffbeb;
    --fix: #4338ca;
    --fix-bg: #eef2ff;
    --bug: #b91c1c;
    --bug-bg: #fef2f2;
    --noapi: #be185d;
    --noapi-bg: #fdf2f8;
    --mono: ui-monospace, "Cascadia Mono", "Consolas", "Liberation Mono", monospace;
    --sans: "Microsoft YaHei UI", "PingFang SC", "Noto Sans CJK SC", system-ui, -apple-system, sans-serif;
    --radius: 10px;
    --shadow: 0 1px 2px rgba(15, 23, 42, 0.05), 0 4px 12px rgba(15, 23, 42, 0.04);
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: var(--bg); color: var(--ink); font-family: var(--sans); font-size: 13.5px; line-height: 1.5; }
  button, input, select, textarea { font-family: inherit; font-size: 13px; }
  code, pre { font-family: var(--mono); }

  /* 顶部精密状态栏 */
  .topbar {
    position: sticky; top: 0; z-index: 30;
    display: flex; align-items: center; justify-content: space-between; gap: 14px;
    padding: 10px 20px; background: #0f172a; color: #f8fafc;
    border-bottom: 1px solid #1e293b;
  }
  .brand { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .brand-mark {
    width: 28px; height: 28px; border-radius: 7px;
    background: linear-gradient(135deg, #2563eb, #0284c7);
    display: grid; place-items: center; font-weight: 700; font-size: 13px; color: #fff; flex-shrink: 0;
  }
  .brand-title { font-weight: 700; font-size: 14.5px; letter-spacing: 0.2px; white-space: nowrap; }
  .brand-sub { color: #94a3b8; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .ver-pill {
    font-family: var(--mono); font-size: 11px; padding: 2px 7px; border-radius: 999px;
    background: #1e293b; color: #93c5fd; border: 1px solid #334155;
  }
  .topbar-right { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .status-pill {
    display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px;
    background: #1e293b; border: 1px solid #334155; font-size: 12px; color: #e2e8f0;
  }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: #64748b; display: inline-block; }
  .dot.ok { background: #22c55e; box-shadow: 0 0 0 3px rgba(34, 197, 94, 0.2); }
  .dot.warn { background: #f59e0b; }
  .dot.err { background: #ef4444; }
  .token-box { display: flex; align-items: center; gap: 6px; }
  .token-box input {
    width: 168px; padding: 5px 8px; border-radius: 6px; border: 1px solid #334155;
    background: #1e293b; color: #f8fafc; font-size: 12px;
  }
  .token-box input::placeholder { color: #94a3b8; }

  /* 主体两栏结构 */
  .layout { display: grid; grid-template-columns: 226px 1fr; min-height: calc(100vh - 50px); }
  .sidebar {
    background: var(--surface); border-right: 1px solid var(--border);
    padding: 16px 12px; display: flex; flex-direction: column; gap: 6px;
  }
  .nav-group-label {
    font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.6px;
    color: var(--muted); padding: 6px 10px 4px;
  }
  .nav-btn {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    width: 100%; padding: 9px 11px; border: 1px solid transparent; border-radius: 8px;
    background: transparent; color: var(--ink-2); text-align: left; cursor: pointer;
    font-weight: 500; transition: all 0.14s ease;
  }
  .nav-btn:hover { background: var(--surface-subtle); color: var(--ink); }
  .nav-btn.active {
    background: var(--accent-soft); color: var(--accent); border-color: var(--accent-border); font-weight: 600;
  }
  .nav-idx {
    font-family: var(--mono); font-size: 11px; width: 18px; height: 18px; border-radius: 5px;
    display: inline-grid; place-items: center; background: #e2e8f0; color: #334155; flex-shrink: 0;
  }
  .nav-btn.active .nav-idx { background: var(--accent); color: #fff; }
  .nav-left { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .nav-count {
    font-family: var(--mono); font-size: 11px; padding: 1px 6px; border-radius: 999px;
    background: #eef2f6; color: var(--muted);
  }
  .sidebar-foot {
    margin-top: auto; padding: 10px; border-radius: 8px; background: var(--surface-subtle);
    border: 1px dashed var(--border-strong); font-size: 11.5px; color: var(--muted);
  }
  .sidebar-foot strong { color: var(--ink-2); display: block; margin-bottom: 4px; }

  .main { padding: 18px 22px 32px; max-width: 1380px; width: 100%; }
  .panel { display: none; flex-direction: column; gap: 16px; }
  .panel.active { display: flex; }

  /* 通用卡片与排版 */
  .panel-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .panel-head h1 { margin: 0; font-size: 18px; font-weight: 700; letter-spacing: -0.2px; }
  .panel-head p { margin: 2px 0 0; color: var(--muted); font-size: 12.5px; }
  .card {
    background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
    padding: 16px; box-shadow: var(--shadow);
  }
  .card-title {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    margin: 0 0 12px; font-size: 14px; font-weight: 700; color: var(--ink);
  }
  .grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
  .grid-4 { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
  .kpi {
    background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius);
    padding: 12px 14px; display: flex; flex-direction: column; gap: 4px;
  }
  .kpi-label { font-size: 12px; color: var(--muted); font-weight: 500; }
  .kpi-val { font-family: var(--mono); font-size: 22px; font-weight: 700; }
  .kpi.pass .kpi-val { color: var(--pass); }
  .kpi.locator .kpi-val { color: var(--locator); }
  .kpi.fix .kpi-val { color: var(--fix); }
  .kpi.bug .kpi-val { color: var(--bug); }

  /* 表单与按钮 */
  .form-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px 12px; }
  .field { display: flex; flex-direction: column; gap: 4px; }
  .span-2 { grid-column: span 2; }
  .span-3 { grid-column: span 3; }
  .field label { font-size: 12px; font-weight: 600; color: var(--ink-2); }
  .field input[type="text"], .field input[type="password"], .field input[type="number"], .field select, .field textarea {
    width: 100%; padding: 7px 9px; border: 1px solid var(--border-strong); border-radius: 7px;
    background: #fff; color: var(--ink); outline: none; transition: border-color 0.14s;
  }
  .field input:focus, .field select:focus, .field textarea:focus { border-color: var(--accent); box-shadow: 0 0 0 3px rgba(29, 78, 216, 0.1); }
  .check-row { display: flex; flex-direction: row; align-items: center; gap: 8px; padding-top: 4px; }
  .actions-row { display: flex; flex-direction: row; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 8px; }
  .btn {
    display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 7px 13px; border-radius: 7px;
    border: 1px solid var(--border-strong); background: #fff; color: var(--ink);
    font-weight: 600; cursor: pointer; white-space: nowrap; transition: all 0.14s;
  }
  .btn:hover { background: var(--surface-subtle); }
  .btn:disabled { opacity: 0.55; cursor: not-allowed; }
  .btn-primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .btn-primary:hover { background: #1e40af; }
  .btn-danger { background: #fff; border-color: #fecaca; color: var(--bug); }
  .btn-danger:hover { background: var(--bug-bg); }
  .btn-sm { padding: 4px 9px; font-size: 12px; }

  /* 表格与徽章 */
  .table-wrap { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 12.8px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
  th { font-size: 11.8px; font-weight: 700; color: var(--muted); background: var(--surface-subtle); white-space: nowrap; }
  tbody tr:hover { background: #f8fafc; }
  .badge {
    display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 999px;
    font-family: var(--mono); font-size: 11.2px; font-weight: 600; white-space: nowrap;
  }
  .b-pass { background: var(--pass-bg); color: var(--pass); }
  .b-locator { background: var(--locator-bg); color: var(--locator); }
  .b-fix { background: var(--fix-bg); color: var(--fix); }
  .b-bug { background: var(--bug-bg); color: var(--bug); }
  .b-noapi { background: var(--noapi-bg); color: var(--noapi); border: 1px solid #fbcfe8; }
  .b-muted { background: #f1f5f9; color: #475569; }
  .b-skipped { background: #f1f5f9; color: #64748b; border: 1px solid #cbd5e1; }
  .b-running { background: #dbeafe; color: #1d4ed8; }

  /* 提示条与代码块 */
  .banner {
    padding: 10px 13px; border-radius: 8px; border: 1px solid var(--border);
    background: var(--surface-subtle); font-size: 12.5px; color: var(--ink-2);
  }
  .banner.warn { background: var(--locator-bg); border-color: #fde68a; color: #92400e; }
  .banner.danger { background: var(--bug-bg); border-color: #fecaca; color: #991b1b; }
  .banner.ok { background: var(--pass-bg); border-color: #bbf7d0; color: #166534; }
  .codebox {
    margin: 0; padding: 10px 12px; border-radius: 8px; background: #0f172a; color: #e2e8f0;
    font-size: 12px; line-height: 1.48; overflow-x: auto; max-height: 220px; white-space: pre-wrap; word-break: break-word;
  }
  .tag-list { display: flex; flex-wrap: wrap; gap: 6px; }
  .tag {
    display: inline-block; padding: 2px 8px; border-radius: 6px; font-size: 11.8px;
    background: var(--accent-soft); color: var(--accent); border: 1px solid var(--accent-border);
  }
  .progress-bar { height: 7px; border-radius: 999px; background: #e2e8f0; overflow: hidden; }
  .progress-fill { height: 100%; background: var(--accent); transition: width 0.25s ease; }

  /* 面板 3：步骤级 6 阶段用时堆叠条 */
  .timing-bar { display: flex; height: 18px; border-radius: 999px; overflow: hidden; background: #e2e8f0; margin: 10px 0 8px; }
  .timing-seg { height: 100%; min-width: 2px; transition: width 0.25s ease; }
  .timing-legend { display: flex; flex-wrap: wrap; gap: 10px 14px; font-size: 12px; color: var(--ink-2); margin-bottom: 10px; }
  .timing-legend-item { display: inline-flex; align-items: center; gap: 5px; }
  .timing-swatch { width: 10px; height: 10px; border-radius: 3px; flex-shrink: 0; }
  .timing-mini-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin-bottom: 10px; }
  .timing-mini { background: var(--surface-subtle); border: 1px solid var(--border); border-radius: 8px; padding: 9px 11px; }
  .timing-mini-label { font-size: 11.5px; color: var(--muted); display: block; }
  .timing-mini-val { font-size: 17px; font-weight: 700; font-family: var(--mono); color: var(--ink); margin-top: 2px; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  @media (max-width: 1120px) { .timing-mini-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }

  /* 右侧「计划先行」归因审批抽屉 */
  .drawer-backdrop {
    position: fixed; inset: 0; background: rgba(15, 23, 42, 0.36); z-index: 50;
    display: none; justify-content: flex-end;
  }
  .drawer-backdrop.open { display: flex; }
  .drawer {
    width: min(640px, 95vw); height: 100vh; background: var(--surface);
    border-left: 1px solid var(--border-strong); box-shadow: -8px 0 30px rgba(15, 23, 42, 0.14);
    display: flex; flex-direction: column; overflow: hidden;
  }
  .drawer-head {
    padding: 14px 18px; border-bottom: 1px solid var(--border);
    display: flex; align-items: center; justify-content: space-between; gap: 10px; background: var(--surface-subtle);
  }
  .drawer-body { padding: 16px 18px; overflow-y: auto; flex: 1; display: flex; flex-direction: column; gap: 14px; }
  .stepper { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
  .step-pill {
    padding: 7px 10px; border-radius: 7px; border: 1px solid var(--border);
    background: var(--surface-subtle); font-family: var(--mono); font-size: 11.8px; text-align: center; color: var(--muted);
  }
  .step-pill.done { background: var(--pass-bg); border-color: #bbf7d0; color: var(--pass); font-weight: 700; }
  .step-pill.active { background: var(--accent-soft); border-color: var(--accent-border); color: var(--accent); font-weight: 700; }
  .confirm-gate {
    padding: 11px 12px; border-radius: 8px; border: 1px solid #fecaca; background: #fff7f7;
    display: flex; align-items: flex-start; gap: 9px; font-size: 12.5px; color: #7f1d1d;
  }
  .cfg-section {
    grid-column: span 3; border: 1px solid var(--border); border-radius: 8px;
    padding: 12px; background: var(--surface-subtle);
  }
  .cfg-section.required-box { background: #ffffff; border-color: #cbd5e1; }
  .cfg-section-head {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    margin-bottom: 10px; font-size: 12.8px; font-weight: 700; color: var(--ink);
  }
  .cfg-details {
    grid-column: span 3; border: 1px solid var(--border); border-radius: 8px;
    background: var(--surface-subtle); padding: 9px 12px;
  }
  .cfg-details summary {
    cursor: pointer; font-weight: 700; font-size: 12.8px; color: var(--ink-2);
    list-style: none; display: flex; align-items: center; justify-content: space-between; gap: 8px;
  }
  .cfg-details summary::-webkit-details-marker { display: none; }
  .cfg-details[open] summary { margin-bottom: 10px; padding-bottom: 8px; border-bottom: 1px dashed var(--border-strong); }
  .req-tag {
    display: inline-block; margin-left: 4px; padding: 0 5px; border-radius: 4px;
    font-size: 11px; font-weight: 700; background: var(--bug-bg); color: var(--bug); border: 1px solid #fecaca;
  }
  .cond-tag {
    display: inline-block; margin-left: 4px; padding: 0 5px; border-radius: 4px;
    font-size: 11px; font-weight: 600; background: var(--locator-bg); color: var(--locator); border: 1px solid #fde68a;
  }
  .opt-tag {
    display: inline-block; margin-left: 4px; padding: 0 5px; border-radius: 4px;
    font-size: 11px; font-weight: 500; background: #f1f5f9; color: var(--muted);
  }
  .field.is-required input { border-color: #93c5fd; background: #f8fbff; }

  .toast-host { position: fixed; right: 18px; bottom: 18px; z-index: 70; display: flex; flex-direction: column; gap: 8px; }
  .toast {
    padding: 9px 14px; border-radius: 8px; background: #0f172a; color: #f8fafc;
    box-shadow: 0 8px 20px rgba(15, 23, 42, 0.25); font-size: 12.5px; max-width: 380px;
  }
  .toast.err { background: #991b1b; }
  .muted { color: var(--muted); }
  .mono { font-family: var(--mono); }

  @media (max-width: 960px) {
    .layout { grid-template-columns: 1fr; }
    .sidebar { flex-direction: row; overflow-x: auto; border-right: none; border-bottom: 1px solid var(--border); padding: 8px 12px; }
    .nav-group-label, .sidebar-foot { display: none; }
    .nav-btn { width: auto; white-space: nowrap; }
    .grid-2, .grid-4, .form-grid { grid-template-columns: 1fr; }
    .span-2, .span-3, .cfg-section, .cfg-details { grid-column: span 1; }
  }
</style>
</head>
<body>
  <header class="topbar">
    <div class="brand">
      <div class="brand-mark">Z</div>
      <div>
        <div class="brand-title">ZHLX-AI-tester · 业务级测试 MCP 调度壳 <span class="ver-pill">v${safeVer}</span></div>
        <div class="brand-sub">纯内网零构建 · 仅 5 个高价值面板 · 全链路复用 7 工具安全护栏与防假绿红线</div>
      </div>
    </div>
    <div class="topbar-right">
      <span class="status-pill" id="ssePill"><span class="dot" id="sseDot"></span><span id="sseText">SSE 连接中</span></span>
      <span class="status-pill">并发 <strong id="topConcurrency" class="mono">0/2</strong></span>
      <span class="status-pill">审计 <strong id="topAuditCount" class="mono">0</strong></span>
      <div class="token-box" id="tokenBox" title="若服务端启用 MCP_API_TOKEN，请在此填入（仅存 sessionStorage）">
        <input id="apiTokenInput" type="password" placeholder="可选 MCP_API_TOKEN" autocomplete="off" />
        <button class="btn btn-sm" id="saveTokenBtn" type="button">应用 Token</button>
      </div>
    </div>
  </header>

  <div class="layout">
    <aside class="sidebar" aria-label="5 面板导航">
      <div class="nav-group-label">5 核心面板（ADR-10）</div>
      <button class="nav-btn active" data-panel="cases" type="button">
        <span class="nav-left"><span class="nav-idx">1</span><span>用例与环境注入</span></span>
        <span class="nav-count" id="navSpecCount">0</span>
      </button>
      <button class="nav-btn" data-panel="queue" type="button">
        <span class="nav-left"><span class="nav-idx">2</span><span>任务队列与进度</span></span>
        <span class="nav-count" id="navJobCount">0</span>
      </button>
      <button class="nav-btn" data-panel="evidence" type="button">
        <span class="nav-left"><span class="nav-idx">3</span><span>四态证据中心</span></span>
        <span class="nav-count" id="navNoApiBadge">0</span>
      </button>
      <button class="nav-btn" data-panel="triage" type="button">
        <span class="nav-left"><span class="nav-idx">4</span><span>归因审批抽屉</span></span>
        <span class="nav-count" id="navTriageCount">0</span>
      </button>
      <button class="nav-btn" data-panel="rag" type="button">
        <span class="nav-left"><span class="nav-idx">5</span><span>RAG 试检索与审计</span></span>
        <span class="nav-count" id="navAuditCount">0</span>
      </button>

      <div class="sidebar-foot">
        <strong>刻意裁剪边界</strong>
        不做需求/手工用例 CRUD、Postman 或 RBAC 大后台；脚本版本走 Git，本壳仅承接调度、证据、审批与观测。
      </div>
    </aside>

    <main class="main">
      <div class="banner danger" id="authErrorBanner" style="display:none;margin-bottom:14px;">
        服务端已启用 <code>MCP_API_TOKEN</code> 鉴权。请在右上角输入有效 Token 并点击「应用 Token」（仅存当前标签页 <code>sessionStorage</code>）。
      </div>

      <!-- 面板 1：UI 用例/套件与环境注入管理 -->
      <section class="panel active" id="panel-cases">
        <div class="panel-head">
          <div>
            <h1>1. UI 用例 / 套件与环境注入</h1>
            <p>读取白名单目录中的确定性 Playwright 脚本，核验双通道登录态或 CDP 端口后一键触发异步执行。</p>
          </div>
          <div class="actions-row" style="margin-top:0;">
            <button class="btn" id="refreshSpecsBtn" type="button">刷新用例清单</button>
            <button class="btn" id="checkAuthBtn" type="button">体检登录态 / CDP</button>
          </div>
        </div>

        <div class="card">
          <div class="card-title">
            <span>① 测试环境与内网模型配置（<code>.env</code> 可视化 · 保存热生效，免命令行与重启）</span>
            <div class="actions-row" style="margin-top:0;">
              <button class="btn btn-sm" id="testLlmBtn" type="button">测通模型网关</button>
              <button class="btn btn-sm" id="toggleConfigBtn" type="button">展开配置</button>
            </div>
          </div>
          <div class="tag-list" id="configSummaryBadges" style="margin-bottom:8px;"></div>
          <div id="llmProbeBox" class="banner" style="display:none;margin-bottom:10px;"></div>

          <form id="envConfigForm" class="form-grid" style="display:none;margin-top:10px;padding-top:12px;border-top:1px solid var(--border);">
            <div class="span-3 banner ok" style="margin-bottom:2px;">
              <strong>极简上手指南：</strong>只需要填写下面<strong>第 1 组</strong>里的 <strong>测试系统地址</strong>（走「自动登录」再补填账号与密码）并保存，就可以直接开始测试！模型与高级参数全部有默认兜底，按需展开即可。
            </div>

            <!-- 第 1 组：必填 · 基础连接（仅 4 项） -->
            <div class="cfg-section required-box">
              <div class="cfg-section-head">
                <span>A. 基础连接（跑通测试只需填这里）</span>
                <span class="req-tag">核心必填</span>
              </div>
              <div class="form-grid">
                <div class="field span-2 is-required">
                  <label for="cBaseUrl">测试系统地址 <span class="req-tag">* 必填</span></label>
                  <input id="cBaseUrl" type="text" placeholder="例如 https://test.example.local（保存自动加入白名单与免代理）" required />
                </div>
                <div class="field">
                  <label for="cTenant">租户名称 <span class="opt-tag">选填</span></label>
                  <input id="cTenant" type="text" placeholder="留空自动拉取默认首项" />
                </div>
                <div class="field is-required">
                  <label for="cUser">测试账号 <span class="cond-tag">自动登录必填</span></label>
                  <input id="cUser" type="text" placeholder="手动弹窗登录可留空" autocomplete="off" />
                </div>
                <div class="field is-required">
                  <label for="cPass">测试密码 <span class="cond-tag">自动登录必填</span></label>
                  <input id="cPass" type="password" placeholder="不回显明文，留空保留原值" autocomplete="new-password" />
                </div>
                <div class="field" style="justify-content:flex-end;">
                  <div class="muted" style="font-size:11.8px;line-height:1.45;">
                    若测试环境有滑块/图形验证码，账号密码可不填，直接点下方「手动弹窗登录存态」即可。
                  </div>
                </div>
              </div>
            </div>

            <!-- 第 2 组：可选 · 内网 AI 模型与 RAG 网关（默认折叠） -->
            <details class="cfg-details" id="cfgModelDetails">
              <summary>
                <span>B. 内网 AI 模型与 RAG 网关（点此展开：启用 35B 归因与向量重排）</span>
                <span class="badge b-fix">选填 · 不配也能离线运行</span>
              </summary>
              <div class="form-grid">
                <div class="field">
                  <label for="cLlmUrl">35B 模型网关（填到 /v1） <span class="opt-tag">选填</span></label>
                  <input id="cLlmUrl" type="text" placeholder="http://ai-gateway.local/v1" />
                </div>
                <div class="field">
                  <label for="cLlmModel">35B 模型名 <span class="opt-tag">选填</span></label>
                  <input id="cLlmModel" type="text" placeholder="qwen4-35b-a3b" />
                </div>
                <div class="field">
                  <label for="cLlmKey">模型 API Key <span class="opt-tag">选填 · 不回显</span></label>
                  <input id="cLlmKey" type="password" placeholder="留空保留已保存 Key" autocomplete="new-password" />
                </div>
                <div class="field">
                  <label for="cEmbUrl">向量端点（含 /v1/embeddings） <span class="opt-tag">选填</span></label>
                  <input id="cEmbUrl" type="text" placeholder="http://ai-gateway.local/v1/embeddings" />
                </div>
                <div class="field">
                  <label for="cEmbModel">向量模型 <span class="opt-tag">默认 qwen3-embedding-4b</span></label>
                  <input id="cEmbModel" type="text" placeholder="qwen3-embedding-4b" />
                </div>
                <div class="field">
                  <label for="cRagKey">RAG API Key <span class="opt-tag">留空复用 LLM Key</span></label>
                  <input id="cRagKey" type="password" placeholder="留空保留或复用 LLM Key" autocomplete="new-password" />
                </div>
                <div class="field span-2">
                  <label for="cRerankUrl">重排端点（含 /v1/rerank） <span class="opt-tag">选填</span></label>
                  <input id="cRerankUrl" type="text" placeholder="http://ai-gateway.local/v1/rerank" />
                </div>
                <div class="field">
                  <label for="cRerankModel">重排模型 <span class="opt-tag">默认 bge-reranker-v2-m3</span></label>
                  <input id="cRerankModel" type="text" placeholder="bge-reranker-v2-m3" />
                </div>
              </div>
            </details>

            <!-- 第 3 组：高级参数（默认折叠，一般不用改） -->
            <details class="cfg-details" id="cfgAdvancedDetails">
              <summary>
                <span>C. 高级与 PoC 验收参数（代理/白名单会自动生成，日常测试一般不用改）</span>
                <span class="badge b-muted">高级 · 默认已配好</span>
              </summary>
              <div class="form-grid">
                <div class="field">
                  <label for="cTenantApi">租户发现接口（APP_TENANT_API）</label>
                  <input id="cTenantApi" type="text" placeholder="/api/admin/tenant/list" />
                </div>
                <div class="field">
                  <label for="cAllowedHosts">白名单主机（保存时自动并入测试域名）</label>
                  <input id="cAllowedHosts" type="text" placeholder="127.0.0.1,localhost" />
                </div>
                <div class="field">
                  <label for="cNoProxy">免代理域名（保存时自动并入业务与网关）</label>
                  <input id="cNoProxy" type="text" placeholder="自动并入" />
                </div>
                <div class="field">
                  <label for="cPocRoute">PoC 默认列表路由（POC_LIST_ROUTE）</label>
                  <input id="cPocRoute" type="text" placeholder="/app/demo/resource/list" />
                </div>
                <div class="field">
                  <label for="cPocApiRe">PoC 列表接口正则（POC_LIST_API_RE）</label>
                  <input id="cPocApiRe" type="text" placeholder="/api/.*/page" />
                </div>
                <div class="field">
                  <label for="cPocHealth">PoC 只读探活接口（POC_API_HEALTH_PATH）</label>
                  <input id="cPocHealth" type="text" placeholder="/api/admin/user/info" />
                </div>
                <div class="field">
                  <label for="cPocBtn">PoC 按钮名（POC_CLICK_BTN_NAME）</label>
                  <input id="cPocBtn" type="text" placeholder="新增" />
                </div>
                <div class="field">
                  <label for="cPocInput">PoC 输入框标签（POC_INPUT_LABEL）</label>
                  <input id="cPocInput" type="text" placeholder="名称" />
                </div>
                <div class="field">
                  <label for="cPocSelect">PoC 下拉框标签（POC_SELECT_LABEL）</label>
                  <input id="cPocSelect" type="text" placeholder="所属组织" />
                </div>
              </div>
            </details>

            <div class="span-3 actions-row">
              <button class="btn btn-primary" type="submit">保存 .env 并热生效</button>
              <span class="muted" style="font-size:12px;">写入权限 <code>0600</code>（已被 <code>.gitignore</code> 屏蔽），立即刷新白名单、代理与归因/RAG 模型连接。</span>
            </div>
          </form>
        </div>

        <div class="card">
          <div class="card-title">
            <span>② 双通道免重登态管理（免跑命令行 <code>save-auth.mjs</code>）</span>
            <span id="authBadge" class="badge b-muted">未检测</span>
          </div>
          <div id="authStatusSummary" class="banner">正在读取默认角色登录态摘要...</div>
          <div class="actions-row">
            <button class="btn btn-primary btn-sm" id="btnAutoLogin" type="button">自动登录存态（无验证码）</button>
            <button class="btn btn-sm" id="btnManualLogin" type="button">手动弹窗登录存态（有验证码/滑块）</button>
            <button class="btn btn-sm" id="btnCdpGrab" type="button">从已开 Chrome CDP 抓态</button>
            <button class="btn btn-danger btn-sm" id="btnCancelLogin" type="button" style="display:none;">取消登录</button>
          </div>
          <div id="authLoginProgress" style="display:none;margin-top:10px;">
            <div id="authLoginMsg" class="banner" style="margin-bottom:6px;"></div>
            <pre class="codebox" id="authLoginLog" style="max-height:130px;"></pre>
          </div>
        </div>

        <div class="grid-2">
          <div class="card">
            <div class="card-title">
              <span>白名单测试脚本（点选自动填入右侧）</span>
              <span class="muted mono" id="allowedHostsNote"></span>
            </div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>脚本路径</th><th>快捷别名</th><th>操作</th></tr></thead>
                <tbody id="specTableBody"><tr><td colspan="3" class="muted">加载中...</td></tr></tbody>
              </table>
            </div>
          </div>

          <div class="card">
            <div class="card-title"><span>异步调度与环境注入参数（start_test_job）</span></div>
            <form id="startJobForm" class="form-grid">
              <div class="field span-3">
                <label for="fSpec">目标套件 / Spec 路径</label>
                <input id="fSpec" type="text" value="poc-smoke" required />
              </div>
              <div class="field span-2">
                <label for="fBaseUrl">目标测试 URL（须在 MCP_ALLOWED_HOSTS 白名单内）</label>
                <input id="fBaseUrl" type="text" value="http://127.0.0.1" required />
              </div>
              <div class="field">
                <label for="fMode">运行模式</label>
                <select id="fMode">
                  <option value="smoke">smoke（快速冒烟）</option>
                  <option value="regression">regression（回归）</option>
                </select>
              </div>
              <div class="field">
                <label for="fWorkers">并发 Workers (1~4)</label>
                <input id="fWorkers" type="number" min="1" max="4" value="1" />
              </div>
              <div class="field">
                <label for="fRepeat">重复次数 (1~5)</label>
                <input id="fRepeat" type="number" min="1" max="5" value="1" />
              </div>
              <div class="field">
                <label for="fRole">认证角色（auth_role）</label>
                <input id="fRole" type="text" value="default" />
              </div>
              <div class="field span-2">
                <label for="fCdpUrl">可选本地 CDP 地址（填入自动降 workers=1）</label>
                <input id="fCdpUrl" type="text" placeholder="例如 http://127.0.0.1:9222" />
              </div>
              <div class="field">
                <label for="fPrefix">测试数据前缀（强制 AUTO_）</label>
                <input id="fPrefix" type="text" value="AUTO_WB_" />
              </div>
              <div class="span-3 check-row">
                <input id="fInjectAuth" type="checkbox" checked />
                <label for="fInjectAuth" style="margin:0;font-weight:500;">跟随双通道免重登环境注入（<code>inject_auth=true</code>，取消勾选则不注入登录快照）</label>
              </div>
              <div class="span-3 actions-row">
                <button class="btn btn-primary" type="submit">启动异步测试任务</button>
                <button class="btn" id="quickPerfSpecBtn" type="button">对该脚本做 5 维只读性能体检</button>
              </div>
            </form>
          </div>
        </div>
      </section>

      <!-- 面板 2：异步任务队列与实时进度看板 -->
      <section class="panel" id="panel-queue">
        <div class="panel-head">
          <div>
            <h1>2. 异步任务队列与实时进度</h1>
            <p>通过服务端 SSE 事件流实时同步排队、执行中与终态作业，支持一键安全终止并清理子进程树。</p>
          </div>
          <button class="btn" id="refreshJobsBtn" type="button">手动刷新队列</button>
        </div>

        <div class="card">
          <div class="card-title">
            <span>并发池状态</span>
            <span class="mono muted" id="queueCapacityLabel">running=0 | queued=0 | max=2</span>
          </div>
          <div class="progress-bar"><div class="progress-fill" id="queueCapacityBar" style="width:0%;"></div></div>
        </div>

        <div class="card">
          <div class="card-title"><span>任务执行记录</span></div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr><th>任务 ID</th><th>目标脚本</th><th>状态</th><th>四态结论</th><th>进度 / NO_API</th><th>耗时</th><th>操作</th></tr>
              </thead>
              <tbody id="jobTableBody"><tr><td colspan="7" class="muted">暂无任务，可在面板 1 启动测试任务。</td></tr></tbody>
            </table>
          </div>
        </div>

        <div class="card">
          <div class="card-title">
            <span>选中任务实时输出尾窗（stdout / stderr）</span>
            <span class="mono muted" id="tailJobLabel">未选择任务</span>
          </div>
          <pre class="codebox" id="jobLogTail">点击上方任务列表中的「日志 / 证据」即可查看最近输出尾窗。</pre>
        </div>
      </section>

      <!-- 面板 3：执行记录与防假绿四态证据中心 -->
      <section class="panel" id="panel-evidence">
        <div class="panel-head">
          <div>
            <h1>3. 四态证据中心与只读性能体检</h1>
            <p>严守 ADR-07 防假绿红线：四态分布 + NO_API 假绿拦截高亮 + 失败用例直达归因抽屉 + 5 维只读性能拆解。</p>
          </div>
          <div class="actions-row" style="margin-top:0;">
            <select id="evidenceJobSelect" style="min-width:250px;padding:7px 9px;border-radius:7px;border:1px solid var(--border-strong);background:#fff;"></select>
            <button class="btn" id="runPerfFromEvidenceBtn" type="button">5 维只读性能体检</button>
          </div>
        </div>

        <div class="grid-4">
          <div class="kpi pass"><span class="kpi-label">PASS（确定通过）</span><div style="display:flex;align-items:baseline;justify-content:space-between;gap:8px;"><span class="kpi-val" id="evPass">0</span><span class="badge b-skipped" id="evSkipMeta">SKIP: 0</span></div></div>
          <div class="kpi locator"><span class="kpi-label">FAIL_LOCATOR（定位/时序）</span><span class="kpi-val" id="evLocator">0</span></div>
          <div class="kpi fix"><span class="kpi-label">FIX_CASE（用例/假绿/环境）</span><span class="kpi-val" id="evFix">0</span></div>
          <div class="kpi bug"><span class="kpi-label">SUSPECT_BUG（疑似系统缺陷）</span><span class="kpi-val" id="evBug">0</span></div>
        </div>

        <div class="banner danger" id="noApiBanner" style="display:none;"></div>

        <div class="card">
          <div class="card-title">
            <span>逐用例四态结果与防假绿信号</span>
            <span class="mono muted" id="evidenceMetaLabel">未选中任务</span>
          </div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>用例 ID</th><th>标题</th><th>状态</th><th>四态</th><th>假绿/降级信号</th><th>耗时</th><th>报错摘要</th><th>操作</th></tr></thead>
              <tbody id="caseTableBody"><tr><td colspan="8" class="muted">请先选择或运行一个任务。</td></tr></tbody>
            </table>
          </div>
        </div>

        <div class="card" id="timingPanelCard">
          <div class="card-title">
            <div>
              <span>步骤级用时拆解与瓶颈热点（TimingPanelReporter）</span>
              <span class="mono muted" id="timingMetaLabel" style="margin-left:8px;font-weight:400;font-size:12px;">等待运行采样</span>
            </div>
            <div class="actions-row" style="margin-top:0;flex-wrap:nowrap;">
              <button class="btn btn-sm" id="refreshTimingBtn" type="button">刷新用时</button>
              <button class="btn btn-sm btn-primary" id="openTimingHtmlBtn" type="button">打开完整步骤瀑布流</button>
            </div>
          </div>
          <div id="timingEmptyNotice" class="banner" style="margin-bottom:4px;">尚未检测到 <code>poc-framework/test-results/perf-timing.json</code>。在面板 1 运行任意 <code>poc-framework/tests/*.spec.ts</code> 后将自动展示 6 阶段用时堆叠条、历史趋势对比与 Top 慢步骤热点。</div>
          <div id="timingContentWrap" style="display:none;">
            <div class="timing-mini-grid">
              <div class="timing-mini">
                <span class="timing-mini-label">总墙钟耗时（较上次对比）</span>
                <span class="timing-mini-val"><span id="tTotalSec">0.00s</span><span id="tDeltaBadge"></span></span>
              </div>
              <div class="timing-mini">
                <span class="timing-mini-label">单用例均值 / P90</span>
                <span class="timing-mini-val" id="tAvgP90">0.00s / 0.00s</span>
              </div>
              <div class="timing-mini">
                <span class="timing-mini-label">高危 / 告警慢步骤</span>
                <span class="timing-mini-val" id="tSlowCounts">0 / 0</span>
              </div>
              <div class="timing-mini">
                <span class="timing-mini-label">历史趋势样本 / 模式</span>
                <span class="timing-mini-val" id="tHistoryMode">0 次</span>
              </div>
            </div>
            <div class="timing-bar" id="timingPhaseBar"></div>
            <div class="timing-legend" id="timingPhaseLegend"></div>
            <div class="tag-list" id="timingSignals" style="margin-bottom:10px;"></div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>Top 慢步骤</th><th>所属用例</th><th>归属阶段</th><th>耗时</th><th>源码定位</th><th>等级</th></tr></thead>
                <tbody id="timingSlowStepsBody"><tr><td colspan="6" class="muted">暂无超过 500ms 的慢步骤。</td></tr></tbody>
              </table>
            </div>
          </div>
        </div>

        <div class="card" id="perfCard" style="display:none;">
          <div class="card-title">
            <span>5 维只读性能体检报告（diagnose_test_perf · 严格只读）</span>
            <span class="badge b-pass">readonlyMode=true</span>
          </div>
          <div id="perfSummary" class="banner" style="margin-bottom:10px;"></div>
          <div class="table-wrap" style="margin-bottom:10px;">
            <table>
              <thead><tr><th>分析维度</th><th>观测值</th><th>状态</th></tr></thead>
              <tbody id="perfStageBody"></tbody>
            </table>
          </div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>排名</th><th>编号</th><th>高收益优化建议</th><th>证据位置</th><th>预计节省</th><th>风险</th></tr></thead>
              <tbody id="perfRecBody"></tbody>
            </table>
          </div>
        </div>
      </section>

      <!-- 面板 4：失败归因「计划先行」审批中心 -->
      <section class="panel" id="panel-triage">
        <div class="panel-head">
          <div>
            <h1>4. 失败归因「计划先行」审批中心</h1>
            <p>离线双层归因（Layer 1 规则优先 → Layer 2 35B 单选）+ AST/Diff 断言锁 + 2 轮熔断；默认只读，人工勾选确认后才落盘。</p>
          </div>
          <button class="btn btn-primary" id="openManualTriageBtn" type="button">打开归因审批抽屉</button>
        </div>

        <div class="card">
          <div class="card-title"><span>近期归因计划与审批留痕</span></div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>时间</th><th>任务 / 用例</th><th>分流层级</th><th>根因枚举</th><th>四态</th><th>轮次</th><th>落盘状态</th><th>操作</th></tr></thead>
              <tbody id="triageHistoryBody"><tr><td colspan="8" class="muted">暂无归因记录，可从「四态证据中心」失败用例旁点击「AI 归因」，或点右上角手工演练。</td></tr></tbody>
            </table>
          </div>
        </div>
      </section>

      <!-- 面板 5：Hybrid QA-RAG 试检索 & AI 调用审计日志 -->
      <section class="panel" id="panel-rag">
        <div class="panel-head">
          <div>
            <h1>5. Hybrid QA-RAG 试检索 &amp; AI 调用审计日志</h1>
            <p>验证 Git 轻量 UI-API 依赖图谱（2 跳确定性召回）与离线 BM25 / 内网 Embedding+Reranker 召回质量（硬控 ≤80 行），并监控 35B 工具调用审计。</p>
          </div>
          <div class="actions-row" style="margin-top:0;">
            <button class="btn" id="openGraphHtmlBtn" type="button">新标签打开离线图谱 HTML</button>
            <button class="btn" id="refreshAuditBtn" type="button">刷新审计日志</button>
          </div>
        </div>

        <div class="card">
          <div class="card-title">
            <span>RAG 试检索调试器（search_qa_knowledge）</span>
            <span class="badge b-muted" id="ragModeBadge">待检索</span>
          </div>
          <form id="ragSearchForm" class="form-grid">
            <div class="field span-2">
              <label for="rQuery">检索关键词 / 业务问题</label>
              <input id="rQuery" type="text" value="demo-resource 下拉 分页器 假绿" required />
            </div>
            <div class="field">
              <label for="rCategory">分类过滤</label>
              <select id="rCategory">
                <option value="all">all（全量）</option>
                <option value="graph">graph（依赖图谱）</option>
                <option value="pitfall">pitfall（排坑纪律）</option>
                <option value="locator">locator（定位规范）</option>
                <option value="contract">contract（接口契约）</option>
                <option value="bug">bug（历史缺陷/假绿）</option>
              </select>
            </div>
            <div class="field">
              <label for="rTopK">Top-K (1~5)</label>
              <input id="rTopK" type="number" min="1" max="5" value="4" />
            </div>
            <div class="field">
              <label for="rMaxLines">35B 行数上限 (20~80)</label>
              <input id="rMaxLines" type="number" min="20" max="80" value="80" />
            </div>
            <div class="field" style="justify-content:flex-end;">
              <button class="btn btn-primary" type="submit">执行 Hybrid 试检索</button>
            </div>
          </form>

          <div id="ragResultBox" style="margin-top:14px;display:none;">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;gap:8px;flex-wrap:wrap;">
              <span class="mono muted" id="ragBudgetText">行数预算：0/80</span>
              <span class="muted" id="ragWarnText"></span>
            </div>
            <div class="progress-bar" style="margin-bottom:10px;"><div class="progress-fill" id="ragBudgetBar" style="width:0%;"></div></div>
            <div class="tag-list" id="ragNeighbors" style="margin-bottom:10px;"></div>
            <pre class="codebox" id="ragRenderedText"></pre>
          </div>
        </div>

        <div class="card">
          <div class="card-title">
            <span>脱敏 AI / MCP 工具调用审计日志（/api/audit）</span>
            <span class="mono muted" id="auditStatsLine">calls=0 | errors=0 | avg=0ms | maxLines=0</span>
          </div>
          <div class="tag-list" id="auditToolCounts" style="margin-bottom:10px;"></div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>时间</th><th>传输层</th><th>工具名</th><th>结果</th><th>耗时</th><th>返回行数</th><th>脱敏参数摘要</th></tr></thead>
              <tbody id="auditTableBody"><tr><td colspan="7" class="muted">暂无审计记录。</td></tr></tbody>
            </table>
          </div>
        </div>
      </section>
    </main>
  </div>

  <!-- 右侧滑出：计划先行失败归因审批抽屉 -->
  <div class="drawer-backdrop" id="triageDrawerBackdrop" aria-hidden="true">
    <div class="drawer" role="dialog" aria-label="失败归因计划先行审批抽屉">
      <div class="drawer-head">
        <div>
          <strong style="font-size:15px;">AI 失败归因 · 计划先行审批抽屉</strong>
          <div class="muted" style="font-size:12px;">规则优先 → 35B 单选枚举 → AST 断言锁（默认只读，严禁改业务断言）</div>
        </div>
        <button class="btn btn-sm" id="closeDrawerBtn" type="button">关闭</button>
      </div>
      <div class="drawer-body">
        <div class="stepper">
          <div class="step-pill active" id="stAnalyze">1. [analyze]</div>
          <div class="step-pill" id="stPlan">2. [plan]</div>
          <div class="step-pill" id="stConfirm">3. [wait_confirm]</div>
        </div>

        <form id="triageForm" class="form-grid">
          <div class="field">
            <label for="tJobId">关联任务 ID</label>
            <input id="tJobId" type="text" placeholder="可选 job_xxx" />
          </div>
          <div class="field">
            <label for="tCaseId">用例 ID</label>
            <input id="tCaseId" type="text" value="case_001" />
          </div>
          <div class="field">
            <label for="tSpecFile">目标 Spec 路径</label>
            <input id="tSpecFile" type="text" placeholder="poc-framework/tests/..." />
          </div>
          <div class="field span-3">
            <label for="tErrorMsg">失败报错摘要（无关联任务时可直接填写）</label>
            <textarea id="tErrorMsg" rows="2" placeholder="例如：locator('button') Timeout 或 NO_API 或 HTTP 500"></textarea>
          </div>
          <div class="field span-3">
            <label for="tDiff">可选拟改 Unified Diff（将强制经过 AST/Diff 防假绿断言锁检查）</label>
            <textarea id="tDiff" rows="4" class="mono" placeholder="@@ -10,3 +10,3 @@&#10;-const btn = ...&#10;+const btn = ..."></textarea>
          </div>
          <div class="field span-3">
            <label class="confirm-gate">
              <input id="tApplyPatch" type="checkbox" />
              <span><strong>确认时写入修补（apply_patch=true）</strong>：默认不勾选！仅当你已审阅归因计划与 Diff、确认属于定位器/等待技术问题且未削弱任何业务断言时，才手动勾选落盘。</span>
            </label>
          </div>
          <div class="span-3 actions-row" style="margin-top:0;">
            <button class="btn btn-primary" id="triageSubmitBtn" type="submit">只读生成归因计划 / 预检 Diff</button>
          </div>
        </form>

        <div id="triageResultArea" style="display:none;flex-direction:column;gap:10px;">
          <div class="tag-list" id="triageBadges"></div>
          <div class="banner danger" id="triageGuardBanner" style="display:none;"></div>
          <div class="banner ok" id="triageAppliedBanner" style="display:none;"></div>
          <pre class="codebox" id="triagePlanOutput"></pre>
        </div>
      </div>
    </div>
  </div>

  <div class="toast-host" id="toastHost"></div>

<script>
(() => {
  const state = {
    token: sessionStorage.getItem('zhlx_mcp_token') || '',
    specs: [],
    jobs: [],
    selectedJobId: '',
    triages: [],
    sseAbort: null,
  };

  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  function toast(msg, isErr = false) {
    const el = document.createElement('div');
    el.className = 'toast' + (isErr ? ' err' : '');
    el.textContent = msg;
    $('toastHost').appendChild(el);
    setTimeout(() => el.remove(), 3600);
  }

  function authHeaders(extra = {}) {
    const h = { ...extra };
    if (state.token) h['Authorization'] = 'Bearer ' + state.token;
    return h;
  }

  async function apiFetch(url, opts = {}) {
    const resp = await fetch(url, { ...opts, headers: authHeaders(opts.headers || {}) });
    if (resp.status === 401) {
      $('authErrorBanner').style.display = 'block';
      throw new Error('需要有效的 MCP_API_TOKEN 才能访问服务端接口');
    }
    $('authErrorBanner').style.display = 'none';
    const text = await resp.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    if (!resp.ok) throw new Error(data.error || ('HTTP ' + resp.status));
    return data;
  }

  function verdictBadge(v) {
    if (!v) return '<span class="badge b-muted">-</span>';
    const cls = v === 'PASS' ? 'b-pass' : v === 'FAIL_LOCATOR' ? 'b-locator' : v === 'SUSPECT_BUG' ? 'b-bug' : 'b-fix';
    return '<span class="badge ' + cls + '">' + esc(v) + '</span>';
  }

  function statusBadge(s) {
    const cls = s === 'completed' || s === 'passed' ? 'b-pass' : s === 'running' ? 'b-running' : s === 'skipped' ? 'b-skipped' : s === 'failed' || s === 'timeout' || s === 'timedOut' ? 'b-bug' : 'b-muted';
    return '<span class="badge ' + cls + '">' + esc(s) + '</span>';
  }

  function caseStatusBadge(s) {
    if (s === 'passed') return '<span class="badge b-pass">passed</span>';
    if (s === 'skipped') return '<span class="badge b-skipped">skipped</span>';
    return '<span class="badge b-bug">' + esc(s || 'failed') + '</span>';
  }

  function switchPanel(name) {
    document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.panel === name));
    document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === 'panel-' + name));
    if (name === 'rag') loadAudit();
    if (name === 'triage') loadTriages();
  }

  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchPanel(btn.dataset.panel));
  });

  // Token 认证切换
  $('apiTokenInput').value = state.token;
  $('saveTokenBtn').addEventListener('click', () => {
    state.token = $('apiTokenInput').value.trim();
    if (state.token) sessionStorage.setItem('zhlx_mcp_token', state.token);
    else sessionStorage.removeItem('zhlx_mcp_token');
    toast(state.token ? '已应用会话 Token' : '已清除会话 Token');
    bootstrapAll();
  });

  // 面板 1：可视化 .env 环境与模型配置 + 一键登录存态
  async function loadConfig() {
    const cfg = await apiFetch('/api/config');
    const v = cfg.values || {};
    const s = cfg.secrets || {};
    $('cBaseUrl').value = v.APP_BASE_URL || '';
    $('cTenant').value = v.APP_TENANT || '';
    $('cTenantApi').value = v.APP_TENANT_API || '/api/admin/tenant/list';
    $('cUser').value = v.APP_USER || '';
    $('cPass').value = '';
    $('cPass').placeholder = (s.APP_PASS && s.APP_PASS.configured) ? ('已配置（' + s.APP_PASS.fingerprint + '），留空保留') : '输入测试密码';
    $('cAllowedHosts').value = v.MCP_ALLOWED_HOSTS || '';
    $('cNoProxy').value = v.APP_NO_PROXY_DOMAINS || '';
    $('cPocRoute').value = v.POC_LIST_ROUTE || '';
    $('cPocApiRe').value = v.POC_LIST_API_RE || '';
    $('cPocHealth').value = v.POC_API_HEALTH_PATH || '';
    $('cPocBtn').value = v.POC_CLICK_BTN_NAME || '';
    $('cPocInput').value = v.POC_INPUT_LABEL || '';
    $('cPocSelect').value = v.POC_SELECT_LABEL || '';
    $('cLlmUrl').value = v.LLM_BASE_URL || '';
    $('cLlmModel').value = v.LLM_MODEL_NAME || '';
    $('cLlmKey').value = '';
    $('cLlmKey').placeholder = (s.LLM_API_KEY && s.LLM_API_KEY.configured) ? ('已配置（' + s.LLM_API_KEY.fingerprint + '），留空保留') : '输入内网模型 API Key';
    $('cEmbUrl').value = v.RAG_EMBEDDING_URL || '';
    $('cEmbModel').value = v.RAG_EMBEDDING_MODEL || 'qwen3-embedding-4b';
    $('cRerankUrl').value = v.RAG_RERANK_URL || '';
    $('cRerankModel').value = v.RAG_RERANK_MODEL || 'bge-reranker-v2-m3';
    $('cRagKey').value = '';
    $('cRagKey').placeholder = (s.RAG_API_KEY && s.RAG_API_KEY.configured) ? ('已配置（' + s.RAG_API_KEY.fingerprint + '），留空保留') : '留空复用 LLM Key';

    if (v.APP_BASE_URL) $('fBaseUrl').value = v.APP_BASE_URL;

    const badges = [
      '<span class="badge ' + (v.APP_BASE_URL ? 'b-pass' : 'b-locator') + '">测试地址: ' + esc(v.APP_BASE_URL || '未配置') + '</span>',
      '<span class="badge ' + (v.APP_USER && s.APP_PASS && s.APP_PASS.configured ? 'b-pass' : 'b-muted') + '">账号凭据: ' + (v.APP_USER ? esc(v.APP_USER) + (s.APP_PASS && s.APP_PASS.configured ? ' (已设密码)' : ' (未设密码)') : '未配置') + '</span>',
      '<span class="badge ' + (v.LLM_BASE_URL ? 'b-fix' : 'b-muted') + '">35B 归因网关: ' + esc(v.LLM_BASE_URL ? (v.LLM_MODEL_NAME || '已配') : '离线规则降级') + '</span>',
      '<span class="badge ' + (v.RAG_EMBEDDING_URL ? 'b-fix' : 'b-muted') + '">RAG 向量/重排: ' + (v.RAG_EMBEDDING_URL ? '已配置' : '离线图谱+BM25') + '</span>',
    ];
    $('configSummaryBadges').innerHTML = badges.join('');
  }

  $('toggleConfigBtn').addEventListener('click', () => {
    const form = $('envConfigForm');
    const open = form.style.display === 'none';
    form.style.display = open ? 'grid' : 'none';
    $('toggleConfigBtn').textContent = open ? '收起配置' : '展开配置';
  });

  $('envConfigForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const payload = {
        values: {
          APP_BASE_URL: $('cBaseUrl').value.trim(),
          APP_TENANT: $('cTenant').value.trim(),
          APP_TENANT_API: $('cTenantApi').value.trim(),
          APP_USER: $('cUser').value.trim(),
          MCP_ALLOWED_HOSTS: $('cAllowedHosts').value.trim(),
          APP_NO_PROXY_DOMAINS: $('cNoProxy').value.trim(),
          POC_LIST_ROUTE: $('cPocRoute').value.trim(),
          POC_LIST_API_RE: $('cPocApiRe').value.trim(),
          POC_API_HEALTH_PATH: $('cPocHealth').value.trim(),
          POC_CLICK_BTN_NAME: $('cPocBtn').value.trim(),
          POC_INPUT_LABEL: $('cPocInput').value.trim(),
          POC_SELECT_LABEL: $('cPocSelect').value.trim(),
          LLM_BASE_URL: $('cLlmUrl').value.trim(),
          LLM_MODEL_NAME: $('cLlmModel').value.trim(),
          RAG_EMBEDDING_URL: $('cEmbUrl').value.trim(),
          RAG_EMBEDDING_MODEL: $('cEmbModel').value.trim(),
          RAG_RERANK_URL: $('cRerankUrl').value.trim(),
          RAG_RERANK_MODEL: $('cRerankModel').value.trim(),
        },
        secrets: {
          ...( $('cPass').value.trim() ? { APP_PASS: $('cPass').value.trim() } : {} ),
          ...( $('cLlmKey').value.trim() ? { LLM_API_KEY: $('cLlmKey').value.trim() } : {} ),
          ...( $('cRagKey').value.trim() ? { RAG_API_KEY: $('cRagKey').value.trim() } : {} ),
        },
      };
      await apiFetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      toast('配置已写入 .env (0600) 并热生效，无需重启服务');
      await Promise.all([loadConfig(), loadSpecs(), loadAuthStatus(), loadAudit()]);
    } catch (err) { toast(err.message, true); }
  });

  $('testLlmBtn').addEventListener('click', async () => {
    const box = $('llmProbeBox');
    box.style.display = 'block';
    box.className = 'banner';
    box.textContent = '正在探测内网 LLM / Embedding / Reranker 端点连通性...';
    try {
      const res = await apiFetch('/api/config/test-llm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const items = res.results || [];
      box.className = 'banner ' + (res.ok ? 'ok' : 'warn');
      box.textContent = items.map((it) => it.name.toUpperCase() + ': ' + (it.ok ? 'PASS' : it.configured ? 'FAIL' : '未配') + ' (' + it.latencyMs + 'ms) ' + it.message).join(' ｜ ');
      await loadAudit();
    } catch (err) {
      box.className = 'banner danger';
      box.textContent = '探测失败：' + err.message;
    }
  });

  function renderAuthLoginState(st) {
    const box = $('authLoginProgress');
    const cancelBtn = $('btnCancelLogin');
    const isRunning = st && st.status === 'running';
    cancelBtn.style.display = isRunning ? 'inline-flex' : 'none';
    ['btnAutoLogin', 'btnManualLogin', 'btnCdpGrab'].forEach((id) => { $(id).disabled = isRunning; });
    if (!st || st.status === 'idle') {
      box.style.display = 'none';
      return;
    }
    box.style.display = 'block';
    const cls = st.status === 'succeeded' ? 'ok' : st.status === 'failed' ? 'danger' : 'warn';
    $('authLoginMsg').className = 'banner ' + cls;
    $('authLoginMsg').textContent = '[' + st.status + '] ' + (st.message || '');
    $('authLoginLog').textContent = (st.logTail && st.logTail.length) ? st.logTail.join('\\n') : '等待登录脚本输出...';
  }

  async function loadAuthLoginStatus() {
    const st = await apiFetch('/api/auth-login/status');
    renderAuthLoginState(st);
    if (st.status === 'succeeded') await loadAuthStatus();
  }

  async function startAuthLogin(mode) {
    const baseUrl = $('cBaseUrl').value.trim() || $('fBaseUrl').value.trim();
    if (mode !== 'cdp' && !baseUrl) {
      $('envConfigForm').style.display = 'grid';
      $('toggleConfigBtn').textContent = '收起配置';
      $('cBaseUrl').focus();
      toast('请先填写必填项：测试系统地址（APP_BASE_URL）', true);
      return;
    }
    try {
      const payload = {
        mode,
        base_url: baseUrl,
        auth_role: $('fRole').value.trim() || 'default',
        ...( $('fCdpUrl').value.trim() ? { cdp_url: $('fCdpUrl').value.trim() } : {} ),
        ...( $('cUser').value.trim() ? { username: $('cUser').value.trim() } : {} ),
        ...( $('cPass').value.trim() ? { password: $('cPass').value.trim() } : {} ),
      };
      const st = await apiFetch('/api/auth-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      renderAuthLoginState(st);
      toast('已启动一键登录存态（mode=' + mode + '）');
      await loadAudit();
    } catch (err) {
      if (String(err.message || '').includes('账号') || String(err.message || '').includes('密码')) {
        $('envConfigForm').style.display = 'grid';
        $('toggleConfigBtn').textContent = '收起配置';
        $('cUser').focus();
      }
      toast(err.message, true);
    }
  }

  $('btnAutoLogin').addEventListener('click', () => startAuthLogin('auto'));
  $('btnManualLogin').addEventListener('click', () => startAuthLogin('manual'));
  $('btnCdpGrab').addEventListener('click', () => startAuthLogin('cdp'));
  $('btnCancelLogin').addEventListener('click', async () => {
    try {
      const st = await apiFetch('/api/auth-login/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      renderAuthLoginState(st);
      toast('已取消登录存态');
    } catch (err) { toast(err.message, true); }
  });

  // 面板 1：加载白名单 Spec 与登录态
  async function loadSpecs() {
    const data = await apiFetch('/api/specs');
    state.specs = data.specs || [];
    $('navSpecCount').textContent = String(state.specs.length);
    const rawHosts = data.allowedHosts || [];
    const loopbackRe = /^(127\.0\.0\.1|localhost|::1|example\.local)$/i;
    const sortedHosts = [
      ...rawHosts.filter((h) => !loopbackRe.test(h)),
      ...rawHosts.filter((h) => loopbackRe.test(h)),
    ];
    $('allowedHostsNote').textContent = '白名单(' + sortedHosts.length + '): ' + sortedHosts.join(', ');
    if (data.defaultBaseUrl && $('fBaseUrl').value === 'http://127.0.0.1') {
      $('fBaseUrl').value = data.defaultBaseUrl;
    }
    if (data.defaultCdpUrl && !$('fCdpUrl').value) {
      $('fCdpUrl').value = data.defaultCdpUrl;
    }
    const tbody = $('specTableBody');
    if (state.specs.length === 0) {
      tbody.innerHTML = '<tr><td colspan="3" class="muted">未发现白名单测试脚本</td></tr>';
      return;
    }
    tbody.innerHTML = state.specs.map((s) =>
      '<tr>' +
        '<td class="mono">' + esc(s.relativePath) + '</td>' +
        '<td>' + (s.presetAlias ? '<span class="badge b-fix">' + esc(s.presetAlias) + '</span>' : '<span class="muted">-</span>') + '</td>' +
        '<td><button class="btn btn-sm pick-spec-btn" data-spec="' + esc(s.relativePath) + '" type="button">填入调度</button></td>' +
      '</tr>'
    ).join('');
    tbody.querySelectorAll('.pick-spec-btn').forEach((b) => {
      b.addEventListener('click', () => {
        $('fSpec').value = b.dataset.spec;
        toast('已选择脚本：' + b.dataset.spec);
      });
    });
  }

  async function loadAuthStatus() {
    const role = $('fRole').value.trim() || 'default';
    const cdp = $('fCdpUrl').value.trim();
    const qs = new URLSearchParams({ auth_role: role, cdp_url: cdp });
    const data = await apiFetch('/api/auth-status?' + qs.toString());
    const valid = Boolean(data.auth_valid);
    $('authBadge').className = 'badge ' + (valid ? 'b-pass' : 'b-locator');
    $('authBadge').textContent = valid ? ('有效 (' + data.source + ')') : '需刷新登录态';
    const box = $('authStatusSummary');
    box.className = 'banner ' + (valid ? 'ok' : 'warn');
    const warnText = Array.isArray(data.warnings) && data.warnings.length ? (' ｜ 提示：' + data.warnings.join('；')) : '';
    box.textContent =
      '文件=' + data.auth_file +
      ' ｜ cookies=' + data.cookie_count + ' ｜ sessionKeys=' + data.session_key_count +
      ' ｜ 指纹=' + data.token_fingerprint +
      ' ｜ 剩余约 ' + data.expires_in_sec + 's' +
      ' ｜ CDP=' + (data.cdp_reachable ? ('可达 ' + (data.cdp_browser_version || '')) : '未连') +
      ' ｜ 建议跳过 setup=' + (data.skip_setup_recommended ? '是' : '否') + warnText;
  }

  // 面板 2 & 3：加载任务队列与四态证据
  async function loadJobs() {
    const data = await apiFetch('/api/jobs');
    state.jobs = data.jobs || [];
    const active = data.activeCount || 0;
    const queued = data.queuedCount || 0;
    const maxC = data.maxConcurrentJobs || 2;
    $('navJobCount').textContent = String(state.jobs.length);
    $('topConcurrency').textContent = active + '/' + maxC;
    $('queueCapacityLabel').textContent = 'running=' + active + ' | queued=' + queued + ' | max=' + maxC;
    $('queueCapacityBar').style.width = Math.min(100, Math.round((active / Math.max(1, maxC)) * 100)) + '%';

    const totalNoApi = state.jobs.reduce((acc, j) => acc + ((j.summary && j.summary.noApiCount) || 0), 0);
    $('navNoApiBadge').textContent = String(totalNoApi);

    const tbody = $('jobTableBody');
    if (state.jobs.length === 0) {
      tbody.innerHTML = '<tr><td colspan="7" class="muted">暂无任务，可在面板 1 启动测试任务。</td></tr>';
    } else {
      tbody.innerHTML = state.jobs.map((j) => {
        const canCancel = j.status === 'queued' || j.status === 'running';
        const dur = j.durationBreakdown ? ((j.durationBreakdown.totalMs / 1000).toFixed(1) + 's') : '-';
        const prog = j.summary ? (j.summary.passed + '/' + j.summary.total + (j.summary.skipped > 0 ? (' (SKIP=' + j.summary.skipped + ')') : '') + (j.summary.noApiCount > 0 ? (' (NO_API=' + j.summary.noApiCount + ')') : '')) : '0/0';
        return '<tr>' +
          '<td class="mono">' + esc(j.jobId) + '</td>' +
          '<td class="mono">' + esc(j.suiteOrSpec) + '</td>' +
          '<td>' + statusBadge(j.status) + '</td>' +
          '<td>' + verdictBadge(j.verdict) + '</td>' +
          '<td class="mono">' + esc(prog) + '</td>' +
          '<td class="mono">' + esc(dur) + '</td>' +
          '<td style="white-space:nowrap;">' +
            '<button class="btn btn-sm inspect-job-btn" data-id="' + esc(j.jobId) + '" type="button">证据</button> ' +
            (canCancel ? '<button class="btn btn-sm btn-danger cancel-job-btn" data-id="' + esc(j.jobId) + '" type="button">终止</button>' : '') +
          '</td>' +
        '</tr>';
      }).join('');

      tbody.querySelectorAll('.inspect-job-btn').forEach((b) => {
        b.addEventListener('click', () => {
          selectJob(b.dataset.id);
          switchPanel('evidence');
        });
      });
      tbody.querySelectorAll('.cancel-job-btn').forEach((b) => {
        b.addEventListener('click', async () => {
          try {
            await apiFetch('/api/jobs/' + encodeURIComponent(b.dataset.id) + '/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
            toast('已发送终止指令：' + b.dataset.id);
            await loadJobs();
          } catch (err) { toast(err.message, true); }
        });
      });
    }

    // 同步证据中心任务下拉框
    const sel = $('evidenceJobSelect');
    if (state.jobs.length === 0) {
      sel.innerHTML = '<option value="">暂无任务记录</option>';
      state.selectedJobId = '';
      renderEvidence(null);
      return;
    }
    if (!state.selectedJobId || !state.jobs.some((j) => j.jobId === state.selectedJobId)) {
      state.selectedJobId = state.jobs[0].jobId;
    }
    sel.innerHTML = state.jobs.map((j) =>
      '<option value="' + esc(j.jobId) + '"' + (j.jobId === state.selectedJobId ? ' selected' : '') + '>' +
        esc(j.jobId + ' [' + j.status + '] ' + j.suiteOrSpec) +
      '</option>'
    ).join('');
    selectJob(state.selectedJobId);
  }

  function selectJob(jobId) {
    state.selectedJobId = jobId;
    const job = state.jobs.find((j) => j.jobId === jobId) || null;
    $('tailJobLabel').textContent = job ? (job.jobId + ' (' + job.status + ')') : '未选择任务';
    const logs = job ? [...(job.stdoutTail || []).map((l) => '[OUT] ' + l), ...(job.stderrTail || []).map((l) => '[ERR] ' + l)] : [];
    $('jobLogTail').textContent = logs.length ? logs.join('\\n') : '当前任务暂无标准输出/错误尾行。';
    renderEvidence(job);
  }

  function renderEvidence(job) {
    if (!job) {
      $('evPass').textContent = '0'; $('evSkipMeta').textContent = 'SKIP: 0'; $('evLocator').textContent = '0'; $('evFix').textContent = '0'; $('evBug').textContent = '0';
      $('noApiBanner').style.display = 'none';
      $('evidenceMetaLabel').textContent = '未选中任务';
      $('caseTableBody').innerHTML = '<tr><td colspan="8" class="muted">请先选择或运行一个任务。</td></tr>';
      return;
    }
    const vc = (job.summary && job.summary.verdictCounts) || { PASS: 0, FAIL_LOCATOR: 0, FIX_CASE: 0, SUSPECT_BUG: 0 };
    const passCount = typeof (job.summary && job.summary.passed) === 'number' ? job.summary.passed : (vc.PASS || 0);
    const skipCount = (job.summary && job.summary.skipped) || 0;
    $('evPass').textContent = String(passCount);
    $('evSkipMeta').textContent = 'SKIP: ' + skipCount;
    $('evLocator').textContent = String(vc.FAIL_LOCATOR || 0);
    $('evFix').textContent = String(vc.FIX_CASE || 0);
    $('evBug').textContent = String(vc.SUSPECT_BUG || 0);
    $('evidenceMetaLabel').textContent = job.suiteOrSpec + ' ｜ mode=' + job.mode + ' ｜ workers=' + job.workers + ' ｜ prefix=' + job.autoDataPrefix + (skipCount > 0 ? (' ｜ SKIP=' + skipCount) : '');

    const noApiCount = (job.summary && job.summary.noApiCount) || 0;
    const isStaleReceipt = job.receiptStatus === 'STALE';
    if (noApiCount > 0 || isStaleReceipt) {
      $('noApiBanner').style.display = 'block';
      const msgs = [];
      if (noApiCount > 0) {
        msgs.push('ADR-07 防假绿拦截生效：检测到 ' + noApiCount + ' 条用例触发 NO_API（业务接口捕获数为 0），已强制降级为 FIX_CASE 禁止通过！');
      }
      if (isStaleReceipt) {
        msgs.push('STALE 陈旧回执警示：' + ((job.receiptReasons || []).join('；') || '当前回执落后于最新代码提交，请重跑验证'));
      }
      $('noApiBanner').textContent = msgs.join(' ｜ ');
    } else {
      $('noApiBanner').style.display = 'none';
    }

    const cases = job.cases || [];
    const tbody = $('caseTableBody');
    if (cases.length === 0) {
      tbody.innerHTML = '<tr><td colspan="8" class="muted">当前任务暂无解析后的用例明细（status=' + esc(job.status) + '）。</td></tr>';
      return;
    }
    tbody.innerHTML = cases.map((c) => {
      const signals = [];
      if (c.noApi) signals.push('<span class="badge b-noapi">NO_API 假绿拦截</span>');
      if (c.warnFallback) signals.push('<span class="badge b-locator">WARN_FALLBACK</span>');
      if (c.clusterInfo && c.clusterInfo.persistentFailure) {
        signals.push('<span class="badge b-bug">PERSISTENT_FAILURE</span>');
      } else if (c.clusterInfo && (c.clusterInfo.state === 'flaky_watch' || c.clusterInfo.state === 'quarantined')) {
        signals.push('<span class="badge b-locator">' + esc(c.clusterInfo.state) + '</span>');
      }
      if (Array.isArray(c.locatorCandidates) && c.locatorCandidates.length > 0) {
        signals.push('<span class="badge b-fix">Top-' + c.locatorCandidates.length + ' 候选</span>');
      }
      const isSkipped = c.status === 'skipped' && !c.noApi;
      const isFailed = !isSkipped && (c.status !== 'passed' || c.noApi);
      const verdictHtml = isSkipped ? '<span class="badge b-skipped">SKIPPED</span>' : verdictBadge(c.verdict);
      return '<tr>' +
        '<td class="mono">' + esc(c.caseId) + '</td>' +
        '<td>' + esc(c.title) + '</td>' +
        '<td>' + caseStatusBadge(c.status) + '</td>' +
        '<td>' + verdictHtml + '</td>' +
        '<td>' + (signals.length ? signals.join(' ') : '<span class="muted">正常</span>') + '</td>' +
        '<td class="mono">' + ((c.durationMs || 0) / 1000).toFixed(2) + 's</td>' +
        '<td class="muted" style="max-width:260px;word-break:break-word;">' + esc((c.errorMessage || '').slice(0, 140) || '-') + '</td>' +
        '<td>' + (isFailed ? '<button class="btn btn-sm btn-danger open-triage-btn" data-job="' + esc(job.jobId) + '" data-case="' + esc(c.caseId) + '" data-spec="' + esc(job.suiteOrSpec) + '" data-err="' + esc(c.errorMessage || '') + '" type="button">AI 归因</button>' : '<span class="muted">-</span>') + '</td>' +
      '</tr>';
    }).join('');

    tbody.querySelectorAll('.open-triage-btn').forEach((b) => {
      b.addEventListener('click', () => {
        openTriageDrawer({
          jobId: b.dataset.job,
          caseId: b.dataset.case,
          specFile: b.dataset.spec,
          errorMessage: b.dataset.err,
          autoRun: true,
        });
      });
    });
  }

  $('evidenceJobSelect').addEventListener('change', (e) => selectJob(e.target.value));

  // 步骤级用时拆解面板渲染（同步消费 poc-framework/test-results/perf-timing.json）
  const PHASE_COLORS = {
    auth_setup: '#2563eb',
    navigation: '#7c3aed',
    api_wait: '#d97706',
    interaction: '#0891b2',
    assertion: '#16a34a',
    teardown_io: '#dc2626',
    other: '#64748b',
  };

  function fmtSec(ms) {
    const v = Number(ms || 0);
    return (v / 1000).toFixed(2) + 's';
  }

  function renderTimingSnapshot(t) {
    if (!t) {
      $('timingEmptyNotice').style.display = 'block';
      $('timingContentWrap').style.display = 'none';
      $('timingMetaLabel').textContent = '尚未采样';
      return;
    }
    $('timingEmptyNotice').style.display = 'none';
    $('timingContentWrap').style.display = 'block';
    $('timingMetaLabel').textContent = (t.runId || 'latest') + ' ｜ workers=' + (t.workers || 1);
    $('tTotalSec').textContent = fmtSec(t.totalDurationMs);

    const delta = t.deltaVsPrevious;
    if (delta && typeof delta.deltaMs === 'number') {
      const cls = delta.trend === 'faster' ? 'b-pass' : delta.trend === 'slower' ? 'b-bug' : 'b-muted';
      const sign = delta.deltaMs > 0 ? '+' : '';
      $('tDeltaBadge').innerHTML = '<span class="badge ' + cls + '">' + sign + fmtSec(delta.deltaMs) + ' (' + (delta.deltaPct > 0 ? '+' : '') + delta.deltaPct + '%)</span>';
    } else {
      $('tDeltaBadge').innerHTML = '<span class="badge b-muted">首轮基线</span>';
    }

    const sum = t.summary || {};
    $('tAvgP90').textContent = fmtSec(sum.avgCaseMs) + ' / ' + fmtSec(sum.p90CaseMs);
    $('tSlowCounts').innerHTML =
      '<span class="badge ' + ((sum.highSlowStepCount || 0) > 0 ? 'b-bug' : 'b-pass') + '">高危 ' + esc(sum.highSlowStepCount || 0) + '</span>' +
      '<span class="badge ' + ((sum.warnSlowStepCount || 0) > 0 ? 'b-locator' : 'b-muted') + '">告警 ' + esc(sum.warnSlowStepCount || 0) + '</span>';
    $('tHistoryMode').textContent = (t.historyCount || 0) + ' 次 ｜ ' + (t.mode || 'unknown');

    const phases = (t.phaseBreakdown || []).filter((p) => Number(p.durationMs || 0) > 0);
    $('timingPhaseBar').innerHTML = phases.length
      ? phases.map((p) => {
          const color = PHASE_COLORS[p.key] || '#64748b';
          const pct = Math.max(1, Number(p.pct || 0));
          return '<div class="timing-seg" style="width:' + pct + '%;background:' + color + ';" title="' + esc(p.label + ': ' + fmtSec(p.durationMs) + ' (' + p.pct + '%)') + '"></div>';
        }).join('')
      : '<div class="timing-seg" style="width:100%;background:#cbd5e1;"></div>';

    $('timingPhaseLegend').innerHTML = phases.map((p) => {
      const color = PHASE_COLORS[p.key] || '#64748b';
      return '<span class="timing-legend-item"><span class="timing-swatch" style="background:' + color + ';"></span><span>' + esc(p.label) + '</span><span class="mono muted">' + fmtSec(p.durationMs) + ' (' + esc(p.pct) + '%)</span></span>';
    }).join('');

    const signals = t.quickSignals || [];
    $('timingSignals').innerHTML = signals.map((s) => '<span class="tag">' + esc(s) + '</span>').join('');

    const steps = t.slowestSteps || [];
    $('timingSlowStepsBody').innerHTML = steps.length
      ? steps.map((s) => {
          const color = PHASE_COLORS[s.phase] || '#64748b';
          const sevCls = s.severity === 'high' ? 'b-bug' : s.severity === 'warn' ? 'b-locator' : 'b-muted';
          const loc = s.file ? (s.file + (s.line ? ':' + s.line : '')) : '-';
          return '<tr>' +
            '<td><strong>' + esc(s.title) + '</strong></td>' +
            '<td class="muted" style="max-width:200px;word-break:break-word;">' + esc(s.testTitle || '-') + '</td>' +
            '<td><span class="timing-legend-item"><span class="timing-swatch" style="background:' + color + ';"></span><span class="mono">' + esc(s.phase) + '</span></span></td>' +
            '<td class="mono"><strong>' + fmtSec(s.durationMs) + '</strong></td>' +
            '<td class="mono muted">' + esc(loc) + '</td>' +
            '<td><span class="badge ' + sevCls + '">' + esc(s.severity || 'info') + '</span></td>' +
          '</tr>';
        }).join('')
      : '<tr><td colspan="6" class="muted">本轮未检出超过 500ms 的慢步骤。</td></tr>';
  }

  async function loadPerfTiming() {
    const data = await apiFetch('/api/perf/timing');
    renderTimingSnapshot(data.available ? data.timing : null);
  }

  $('refreshTimingBtn').addEventListener('click', () => loadPerfTiming().then(() => toast('已刷新步骤级用时快照')).catch((e) => toast(e.message, true)));
  $('openTimingHtmlBtn').addEventListener('click', async () => {
    try {
      const resp = await fetch('/api/perf/timing-report', { headers: authHeaders() });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const html = await resp.text();
      const blobUrl = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
      window.open(blobUrl, '_blank', 'noopener');
    } catch (err) { toast('打开用时瀑布流失败：' + err.message, true); }
  });

  // 5 维只读性能体检
  async function runPerfDiagnose(payload) {
    try {
      const data = await apiFetch('/api/perf', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      switchPanel('evidence');
      if (data.timing_snapshot) {
        renderTimingSnapshot(data.timing_snapshot);
      } else {
        loadPerfTiming().catch(() => {});
      }
      $('perfCard').style.display = 'block';
      $('perfSummary').textContent = data.summary + ' ' + (data.next_action_notice || '');
      $('perfStageBody').innerHTML = (data.stage_timings || []).map((st) => {
        const cls = st.severity === 'high' ? 'b-bug' : st.severity === 'warn' ? 'b-locator' : 'b-pass';
        return '<tr><td><strong>' + esc(st.label) + '</strong></td><td>' + esc(st.observedValue) + '</td><td><span class="badge ' + cls + '">' + esc(st.severity) + '</span></td></tr>';
      }).join('');
      const recs = data.ranked_recommendations || [];
      $('perfRecBody').innerHTML = recs.length
        ? recs.map((r) => '<tr><td class="mono">#' + esc(r.rank) + '</td><td class="mono">' + esc(r.causeRef) + '</td><td><strong>' + esc(r.title) + '</strong><div class="muted">' + esc(r.changePlan) + '</div></td><td class="mono">' + esc(r.evidence) + '</td><td>' + esc(r.estimatedSavings) + '</td><td>' + esc(r.risk) + '</td></tr>').join('')
        : '<tr><td colspan="6" class="muted">当前目标未检出明显性能反模式。</td></tr>';
      toast('已完成 5 维只读性能体检');
    } catch (err) { toast(err.message, true); }
  }

  $('runPerfFromEvidenceBtn').addEventListener('click', () => {
    runPerfDiagnose(state.selectedJobId ? { job_id: state.selectedJobId } : { spec_path: $('fSpec').value.trim() });
  });
  $('quickPerfSpecBtn').addEventListener('click', () => {
    runPerfDiagnose({ spec_path: $('fSpec').value.trim() });
  });

  // 面板 4 & 右侧计划先行归因审批抽屉
  function setStepper(stage) {
    $('stAnalyze').className = 'step-pill ' + (stage >= 2 ? 'done' : 'active');
    $('stPlan').className = 'step-pill ' + (stage >= 3 ? 'done' : stage === 2 ? 'active' : '');
    $('stConfirm').className = 'step-pill ' + (stage === 4 ? 'done' : stage === 3 ? 'active' : '');
  }

  function openTriageDrawer(opts = {}) {
    $('tJobId').value = opts.jobId || state.selectedJobId || '';
    $('tCaseId').value = opts.caseId || 'case_001';
    $('tSpecFile').value = opts.specFile || $('fSpec').value.trim() || '';
    $('tErrorMsg').value = opts.errorMessage || '';
    $('tDiff').value = opts.diff || '';
    $('tApplyPatch').checked = false;
    $('triageSubmitBtn').textContent = '只读生成归因计划 / 预检 Diff';
    $('triageResultArea').style.display = 'none';
    setStepper(1);
    $('triageDrawerBackdrop').classList.add('open');
    $('triageDrawerBackdrop').setAttribute('aria-hidden', 'false');
    if (opts.autoRun) {
      $('triageForm').dispatchEvent(new Event('submit', { cancelable: true }));
    }
  }

  function closeTriageDrawer() {
    $('triageDrawerBackdrop').classList.remove('open');
    $('triageDrawerBackdrop').setAttribute('aria-hidden', 'true');
  }

  $('openManualTriageBtn').addEventListener('click', () => openTriageDrawer({ autoRun: false }));
  $('closeDrawerBtn').addEventListener('click', closeTriageDrawer);
  $('triageDrawerBackdrop').addEventListener('click', (e) => { if (e.target === $('triageDrawerBackdrop')) closeTriageDrawer(); });
  $('tApplyPatch').addEventListener('change', (e) => {
    $('triageSubmitBtn').textContent = e.target.checked ? '人工确认并写入修补（apply_patch=true）' : '只读生成归因计划 / 预检 Diff';
  });

  $('triageForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    setStepper(2);
    const payload = {
      ...( $('tJobId').value.trim() ? { job_id: $('tJobId').value.trim() } : {} ),
      case_id: $('tCaseId').value.trim() || 'case_001',
      ...( $('tSpecFile').value.trim() ? { spec_file: $('tSpecFile').value.trim() } : {} ),
      ...( $('tErrorMsg').value.trim() ? { error_message: $('tErrorMsg').value.trim() } : {} ),
      ...( $('tDiff').value.trim() ? { proposed_diff: $('tDiff').value } : {} ),
      apply_patch: $('tApplyPatch').checked,
    };
    try {
      const data = await apiFetch('/api/triage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      setStepper(data.patch_applied ? 4 : 3);
      $('triageResultArea').style.display = 'flex';
      $('triageBadges').innerHTML =
        '<span class="badge b-fix">layer=' + esc(data.triage_layer) + '</span>' +
        '<span class="badge b-locator">cause=' + esc(data.root_cause_enum) + '</span>' +
        verdictBadge(data.mapped_verdict) +
        '<span class="badge b-muted">round=' + esc(data.attempt_round) + '/' + esc(data.max_rounds) + '</span>' +
        '<span class="badge ' + (data.allow_patch ? 'b-pass' : 'b-bug') + '">allow_patch=' + esc(data.allow_patch) + '</span>';
      if (data.guard_blocked_reason) {
        $('triageGuardBanner').style.display = 'block';
        $('triageGuardBanner').textContent = '安全锁拦截：' + data.guard_blocked_reason;
      } else {
        $('triageGuardBanner').style.display = 'none';
      }
      if (data.patch_applied) {
        $('triageAppliedBanner').style.display = 'block';
        $('triageAppliedBanner').textContent = '已按人工确认写入补丁，请立即重跑复测验证。';
      } else {
        $('triageAppliedBanner').style.display = 'none';
      }
      $('triagePlanOutput').textContent = data.plan_markdown || JSON.stringify(data, null, 2);
      await loadTriages();
      await loadAudit();
    } catch (err) { toast(err.message, true); }
  });

  async function loadTriages() {
    const data = await apiFetch('/api/triages');
    state.triages = data.triages || [];
    $('navTriageCount').textContent = String(state.triages.length);
    const tbody = $('triageHistoryBody');
    if (state.triages.length === 0) {
      tbody.innerHTML = '<tr><td colspan="8" class="muted">暂无归因记录，可从「四态证据中心」失败用例旁点击「AI 归因」，或点右上角手工演练。</td></tr>';
      return;
    }
    tbody.innerHTML = state.triages.map((t, idx) =>
      '<tr>' +
        '<td class="mono muted">' + esc((t.recorded_at || '').slice(11, 19)) + '</td>' +
        '<td class="mono">' + esc(t.job_id + ' / ' + t.case_id) + '</td>' +
        '<td><span class="badge b-fix">' + esc(t.triage_layer) + '</span></td>' +
        '<td class="mono">' + esc(t.root_cause_enum) + '</td>' +
        '<td>' + verdictBadge(t.mapped_verdict) + '</td>' +
        '<td class="mono">' + esc(t.attempt_round + '/' + t.max_rounds) + (t.circuit_breaker_tripped ? ' 熔断' : '') + '</td>' +
        '<td>' + (t.patch_applied ? '<span class="badge b-pass">已确认写入</span>' : t.guard_blocked_reason ? '<span class="badge b-bug">安全锁拦截</span>' : '<span class="badge b-muted">只读待确认</span>') + '</td>' +
        '<td><button class="btn btn-sm replay-triage-btn" data-idx="' + idx + '" type="button">查看计划</button></td>' +
      '</tr>'
    ).join('');
    tbody.querySelectorAll('.replay-triage-btn').forEach((b) => {
      b.addEventListener('click', () => {
        const t = state.triages[Number(b.dataset.idx)];
        if (!t) return;
        openTriageDrawer({ jobId: t.job_id, caseId: t.case_id, autoRun: false });
        setStepper(t.patch_applied ? 4 : 3);
        $('triageResultArea').style.display = 'flex';
        $('triagePlanOutput').textContent = t.plan_markdown || '';
      });
    });
  }

  // 面板 5：RAG 试检索与审计日志
  $('ragSearchForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const data = await apiFetch('/api/rag/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: $('rQuery').value.trim(),
          category: $('rCategory').value,
          top_k: Number($('rTopK').value || 4),
          max_lines: Number($('rMaxLines').value || 80),
        }),
      });
      $('ragResultBox').style.display = 'block';
      $('ragModeBadge').className = 'badge b-pass';
      $('ragModeBadge').textContent = data.retrieval_mode || 'graph+bm25-offline';
      const used = Number(data.total_lines || 0);
      const maxL = Number(data.max_lines || 80);
      $('ragBudgetText').textContent = '35B 上下文预算：' + used + '/' + maxL + ' 行 ｜ 命中分块 ' + data.returned_chunks + '/' + data.total_matched;
      $('ragBudgetBar').style.width = Math.min(100, Math.round((used / Math.max(1, maxL)) * 100)) + '%';
      $('ragWarnText').textContent = (data.warnings || []).join('；');
      $('ragNeighbors').innerHTML = (data.graph_neighbors || []).map((n) => '<span class="tag">' + esc(n) + '</span>').join('');
      $('ragRenderedText').textContent = data.rendered_text || '';
      await loadAudit();
    } catch (err) { toast(err.message, true); }
  });

  $('openGraphHtmlBtn').addEventListener('click', async () => {
    try {
      const resp = await fetch('/api/graph/html', { headers: authHeaders() });
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const html = await resp.text();
      const blobUrl = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
      window.open(blobUrl, '_blank', 'noopener');
    } catch (err) { toast('打开图谱失败：' + err.message, true); }
  });

  async function loadAudit() {
    const data = await apiFetch('/api/audit?limit=30');
    const st = data.stats || { totalCalls: 0, errorCalls: 0, avgDurationMs: 0, maxResponseLines: 0, byTool: {} };
    $('topAuditCount').textContent = String(st.totalCalls);
    $('navAuditCount').textContent = String(st.totalCalls);
    $('auditStatsLine').textContent = 'calls=' + st.totalCalls + ' | errors=' + st.errorCalls + ' | avg=' + st.avgDurationMs + 'ms | maxLines=' + st.maxResponseLines;
    $('auditToolCounts').innerHTML = Object.entries(st.byTool || {}).map(([k, v]) => '<span class="tag mono">' + esc(k) + ': ' + esc(v) + '</span>').join('');
    const recent = (data.recent || []).slice().reverse();
    const tbody = $('auditTableBody');
    if (recent.length === 0) {
      tbody.innerHTML = '<tr><td colspan="7" class="muted">暂无审计记录。</td></tr>';
      return;
    }
    tbody.innerHTML = recent.map((e) =>
      '<tr>' +
        '<td class="mono muted">' + esc((e.timestamp || '').slice(11, 19)) + '</td>' +
        '<td class="mono">' + esc(e.transport) + '</td>' +
        '<td class="mono"><strong>' + esc(e.toolName) + '</strong></td>' +
        '<td>' + (e.ok ? '<span class="badge b-pass">OK</span>' : '<span class="badge b-bug">ERR</span>') + '</td>' +
        '<td class="mono">' + esc(e.durationMs) + 'ms</td>' +
        '<td class="mono">' + esc(e.responseLines) + '</td>' +
        '<td class="mono muted" style="max-width:300px;word-break:break-all;">' + esc(JSON.stringify(e.argSummary || {}).slice(0, 140)) + '</td>' +
      '</tr>'
    ).join('');
  }

  // 启动异步任务表单提交
  $('startJobForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const payload = {
        suite_or_spec: $('fSpec').value.trim(),
        base_url: $('fBaseUrl').value.trim(),
        mode: $('fMode').value,
        workers: Number($('fWorkers').value || 1),
        repeat: Number($('fRepeat').value || 1),
        inject_auth: $('fInjectAuth').checked,
        auth_role: $('fRole').value.trim() || 'default',
        auto_data_prefix: $('fPrefix').value.trim() || 'AUTO_WB_',
        ...( $('fCdpUrl').value.trim() ? { cdp_url: $('fCdpUrl').value.trim() } : {} ),
      };
      const res = await apiFetch('/api/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      state.selectedJobId = res.job_id;
      toast('已入队任务：' + res.job_id);
      await loadJobs();
      switchPanel('queue');
    } catch (err) { toast(err.message, true); }
  });

  // 使用 fetch 流式消费 /api/events（支持带 Authorization 头，绝不在 URL 暴露 Token）
  async function connectSse() {
    if (state.sseAbort) state.sseAbort.abort();
    const ctrl = new AbortController();
    state.sseAbort = ctrl;
    $('sseDot').className = 'dot warn';
    $('sseText').textContent = 'SSE 连接中';
    try {
      const resp = await fetch('/api/events', { headers: authHeaders({ Accept: 'text/event-stream' }), signal: ctrl.signal });
      if (!resp.ok || !resp.body) throw new Error('HTTP ' + resp.status);
      $('sseDot').className = 'dot ok';
      $('sseText').textContent = 'SSE 实时已连';
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        if (buf.includes('\\n\\n')) {
          const frames = buf.split('\\n\\n');
          buf = frames.pop() || '';
          for (const frame of frames) {
            if (frame.includes('data:')) {
              if (frame.includes('auth.login.')) {
                loadAuthLoginStatus().catch(() => {});
              } else {
                loadJobs().catch(() => {});
                loadPerfTiming().catch(() => {});
              }
              loadAudit().catch(() => {});
            }
          }
        }
      }
    } catch (err) {
      if (ctrl.signal.aborted) return;
      $('sseDot').className = 'dot err';
      $('sseText').textContent = 'SSE 断开重连';
      setTimeout(() => connectSse(), 3000);
    }
  }

  $('refreshSpecsBtn').addEventListener('click', () => loadSpecs().catch((e) => toast(e.message, true)));
  $('checkAuthBtn').addEventListener('click', () => loadAuthStatus().catch((e) => toast(e.message, true)));
  $('refreshJobsBtn').addEventListener('click', () => loadJobs().catch((e) => toast(e.message, true)));
  $('refreshAuditBtn').addEventListener('click', () => loadAudit().catch((e) => toast(e.message, true)));

  async function bootstrapAll() {
    try {
      await Promise.all([loadConfig(), loadSpecs(), loadAuthStatus(), loadAuthLoginStatus(), loadJobs(), loadPerfTiming(), loadTriages(), loadAudit()]);
      connectSse();
    } catch (err) {
      toast(err.message, true);
    }
  }

  bootstrapAll();
})();
</script>
</body>
</html>`;
}
