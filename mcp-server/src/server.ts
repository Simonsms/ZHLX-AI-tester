/**
 * 阶段 2 业务级测试 MCP Server 总装入口（注册全部 7 个带护栏业务工具）
 *
 * 工具清单（严格对齐 design.md ADR-06 / ADR-09 / ADR-10）：
 *   1. start_test_job          — 异步启动白名单 Playwright 回归/冒烟任务（含 URL 白名单与 AUTO_ 隔离）
 *   2. get_test_job_result     — Server 端长轮询（wait_seconds=20，上限 35s）防 35B 轮询雪崩，输出四态与 NO_API 计数
 *   3. cancel_test_job         — 终止排队/运行中任务并清理子进程树
 *   4. check_env_auth_status   — 核验双通道登录态有效期/脱敏指纹与本地 CDP 探活
 *   5. triage_test_failure     — 离线双层归因（规则优先 + 35B 单选枚举）+ AST/Diff 断言锁 + 2 轮熔断 + 默认只读
 *   6. search_qa_knowledge     — Hybrid QA-RAG（Git UI-API 图谱 2 跳 + BM25 / 内网 Embedding+Reranker，硬控 <=80 行）
 *   7. diagnose_test_perf      — 5 维只读性能体检（绝不改代码，输出按收益排序编号建议）
 */
import path from 'node:path';
import type { McpToolCallResult, QaKnowledgeCategory, TestJobMode } from './types.ts';
import { AuditLogger } from './audit-log.ts';
import { McpProtocolEngine } from './mcp-protocol.ts';
import { checkEnvAuthStatus } from './auth-inspector.ts';
import { TestJobManager, type JobExecutor } from './job-manager.ts';
import { FailureTriageEngine, type LlmChoiceClassifier } from './triage-engine.ts';
import { diagnoseTestPerf } from './perf-diagnoser.ts';
import { HybridQaRagEngine } from './qa-rag.ts';
import { AuthLoginRunner, type AuthLoginExecutor } from './auth-login-runner.ts';
import { createWebShellHandlers } from './web-shell.ts';
import { FailureClusterStore } from './failure-cluster.ts';

export interface CreateTestMcpServerOptions {
  workspaceRoot: string;
  runtimeDir?: string;
  maxConcurrentJobs?: number;
  envRegistry?: Record<string, string>;
  envObj?: Record<string, string | undefined>;
  executor?: JobExecutor;
  authLoginExecutor?: AuthLoginExecutor;
  llmClassifier?: LlmChoiceClassifier;
  fetchImpl?: typeof fetch;
}

function okResult(payload: Record<string, unknown>, textOverride?: string): McpToolCallResult {
  return {
    content: [{ type: 'text', text: textOverride ?? JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError: false,
  };
}

function errorResult(message: string, details?: Record<string, unknown>): McpToolCallResult {
  const payload = { error: message, ...(details || {}) };
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError: true,
  };
}

export function createTestMcpServer(options: CreateTestMcpServerOptions) {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const runtimeDir = path.resolve(options.runtimeDir ?? path.join(workspaceRoot, '.mcp-runtime'));
  const envObj = options.envObj ?? process.env;

  const audit = new AuditLogger({
    logFilePath: path.join(runtimeDir, 'audit.jsonl'),
  });

  const engine = new McpProtocolEngine(
    {
      name: 'zhlx-test-mcp-server',
      version: '1.3.1',
      instructions:
        '企业微前端纯内网业务级测试 MCP 服务（ADR-06/07/09/10）。调用异步任务后请使用 get_test_job_result(wait_seconds=20) 长轮询，严禁高频短轮询；失败归因默认只读，严禁篡改业务断言。',
    },
    audit,
  );

  const clusterStore = new FailureClusterStore(path.join(runtimeDir, 'failure-clusters.json'));

  const jobManager = new TestJobManager({
    workspaceRoot,
    runtimeDir,
    maxConcurrentJobs: options.maxConcurrentJobs,
    envRegistry: options.envRegistry,
    envObj,
    executor: options.executor,
    clusterStore,
    onJobEvent: (event, payload) => {
      engine.broadcastNotification(`notifications/zhlx.${event}`, payload);
    },
  });

  const triageEngine = new FailureTriageEngine({
    workspaceRoot,
    envObj,
    llmClassifier: options.llmClassifier,
    clusterStore,
    fetchImpl: options.fetchImpl,
  });

  const ragEngine = new HybridQaRagEngine({
    workspaceRoot,
    envObj,
    fetchImpl: options.fetchImpl,
  });

  // 1. start_test_job
  engine.registerTool({
    definition: {
      name: 'start_test_job',
      description:
        '异步启动受控 Playwright 测试任务（强制校验 URL 白名单、Spec 路径白名单与 AUTO_ 数据隔离前缀）；启动后请调 get_test_job_result(wait_seconds=20) 长轮询等待结果。',
      inputSchema: {
        type: 'object',
        properties: {
          suite_or_spec: {
            type: 'string',
            description: '套件别名（poc-smoke / list-init / crud-draft）或仓库内相对 *.spec.{ts,mjs} 路径',
          },
          env_id: { type: 'string', description: '目标环境标识（默认 default）', default: 'default' },
          base_url: { type: 'string', description: '可选目标测试 URL（必须在 MCP_ALLOWED_HOSTS 白名单内）' },
          mode: { type: 'string', enum: ['regression', 'smoke'], default: 'regression' },
          workers: { type: 'integer', minimum: 1, maximum: 4, default: 1 },
          repeat: { type: 'integer', minimum: 1, maximum: 5, default: 1 },
          inject_auth: { type: 'boolean', description: '是否注入双通道登录态快照（默认 true）', default: true },
          auth_role: { type: 'string', description: '多角色登录态名（默认 default）', default: 'default' },
          cdp_url: { type: 'string', description: '可选本地已登录 Chrome CDP 端点（如 http://127.0.0.1:9222）' },
          auto_data_prefix: { type: 'string', description: '测试数据隔离前缀（自动强制 AUTO_ 开头）', default: 'AUTO_WB_' },
        },
        required: ['suite_or_spec'],
        additionalProperties: false,
      },
    },
    handler: async (args) => {
      try {
        const job = jobManager.startJob({
          suiteOrSpec: String(args.suite_or_spec || ''),
          envId: args.env_id ? String(args.env_id) : undefined,
          baseUrl: args.base_url ? String(args.base_url) : undefined,
          mode: (args.mode === 'smoke' ? 'smoke' : 'regression') as TestJobMode,
          workers: typeof args.workers === 'number' ? args.workers : undefined,
          repeat: typeof args.repeat === 'number' ? args.repeat : undefined,
          injectAuth: typeof args.inject_auth === 'boolean' ? args.inject_auth : true,
          authRole: args.auth_role ? String(args.auth_role) : undefined,
          cdpUrl: args.cdp_url ? String(args.cdp_url) : undefined,
          autoDataPrefix: args.auto_data_prefix ? String(args.auto_data_prefix) : undefined,
        });
        return okResult({
          job_id: job.jobId,
          status: job.status,
          suite_or_spec: job.suiteOrSpec,
          base_url: job.baseUrl,
          workers: job.workers,
          repeat: job.repeat,
          auto_data_prefix: job.autoDataPrefix,
          recommended_wait_sec: 20,
          warnings: job.warnings,
        });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  });

  // 2. get_test_job_result（Server 端长轮询，防 35B 轮询雪崩）
  engine.registerTool({
    definition: {
      name: 'get_test_job_result',
      description:
        '带 Server 端长轮询地获取异步测试任务状态与四态验收结果（默认挂起最多 20s，状态变化或完成立即唤醒，防止高频空轮询撑爆上下文）。',
      inputSchema: {
        type: 'object',
        properties: {
          job_id: { type: 'string', description: 'start_test_job 返回的任务 ID' },
          wait_seconds: {
            type: 'number',
            description: '服务端最长挂起等待秒数（默认 20，硬上限 35，低于 MCP 45s 超时）',
            default: 20,
            minimum: 0,
            maximum: 35,
          },
        },
        required: ['job_id'],
        additionalProperties: false,
      },
    },
    handler: async (args) => {
      try {
        const jobId = String(args.job_id || '').trim();
        const waitSec = typeof args.wait_seconds === 'number' ? args.wait_seconds : 20;
        const res = await jobManager.waitForJobResult(jobId, waitSec);
        const j = res.job;
        return okResult({
          job_id: j.jobId,
          status: j.status,
          verdict: j.verdict ?? null,
          snapshot_id: j.snapshotId ?? null,
          commit_sha: j.commitSha ?? null,
          receipt_status: j.receiptStatus ?? 'VALID',
          receipt_reasons: j.receiptReasons ?? [],
          waited_ms: res.waitedMs,
          status_changed: res.statusChanged,
          progress: {
            total: j.summary.total,
            passed: j.summary.passed,
            failed: j.summary.failed,
            skipped: j.summary.skipped,
          },
          verdict_counts: j.summary.verdictCounts,
          no_api_count: j.summary.noApiCount,
          warn_fallback_count: j.summary.warnFallbackCount,
          duration_breakdown: j.durationBreakdown,
          failed_cases: j.cases
            .filter((c) => c.status !== 'passed' || c.noApi)
            .slice(0, 10)
            .map((c) => ({
              case_id: c.caseId,
              title: c.title,
              status: c.status,
              verdict: c.verdict,
              no_api: c.noApi,
              duration_ms: c.durationMs,
              error: c.errorMessage ? c.errorMessage.slice(0, 220) : undefined,
            })),
          report_path: j.reportPath ?? null,
          results_json_path: j.resultsJsonPath ?? null,
          stderr_tail: j.status === 'failed' || j.status === 'timeout' ? j.stderrTail.slice(-8) : [],
          next_poll_after_ms: res.recommendedNextPollMs,
          polling_warning: res.pollingWarning ?? null,
          warnings: j.warnings,
        });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  });

  // 3. cancel_test_job
  engine.registerTool({
    definition: {
      name: 'cancel_test_job',
      description: '安全终止排队中或执行中的异步测试任务，并跨平台清理子浏览器/Node 进程树。',
      inputSchema: {
        type: 'object',
        properties: {
          job_id: { type: 'string', description: '待终止的任务 ID' },
          reason: { type: 'string', description: '终止原因（写入审计日志）', default: 'cancelled by agent' },
        },
        required: ['job_id'],
        additionalProperties: false,
      },
    },
    handler: async (args) => {
      try {
        const res = await jobManager.cancelJob(
          String(args.job_id || '').trim(),
          args.reason ? String(args.reason) : 'cancelled by agent',
        );
        return okResult({
          job_id: String(args.job_id || '').trim(),
          cancelled: res.cancelled,
          previous_status: res.previousStatus,
          status: res.status,
          cleaned_artifacts: res.cleanedArtifacts,
        });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  });

  // 4. check_env_auth_status
  engine.registerTool({
    definition: {
      name: 'check_env_auth_status',
      description: '检查双通道登录态快照（.auth/app-auth.json 或角色快照）有效期、脱敏指纹及本地 CDP 端口可达性，有效时推荐跳过 auth.setup。',
      inputSchema: {
        type: 'object',
        properties: {
          env_id: { type: 'string', default: 'default' },
          auth_role: { type: 'string', description: '业务角色名（默认 default）', default: 'default' },
          auth_file: { type: 'string', description: '可选覆盖认证快照相对路径' },
          cdp_url: { type: 'string', description: '可选本地 Chrome CDP 地址（如 http://127.0.0.1:9222）' },
        },
        additionalProperties: false,
      },
    },
    handler: async (args) => {
      const res = await checkEnvAuthStatus({
        workspaceRoot,
        envId: args.env_id ? String(args.env_id) : 'default',
        authRole: args.auth_role ? String(args.auth_role) : undefined,
        authFileOverride: args.auth_file ? String(args.auth_file) : undefined,
        cdpUrl: args.cdp_url ? String(args.cdp_url) : undefined,
        envObj,
        fetchImpl: options.fetchImpl,
      });
      return okResult({
        env_id: res.envId,
        auth_role: res.authRole,
        auth_file: res.authFile,
        auth_valid: res.authValid,
        skip_setup_recommended: res.skipSetupRecommended,
        source: res.source,
        expires_in_sec: res.expiresInSec,
        cookie_count: res.cookieCount,
        session_key_count: res.sessionKeyCount,
        local_key_count: res.localKeyCount,
        token_fingerprint: res.tokenFingerprint,
        cdp_reachable: res.cdpReachable,
        cdp_browser_version: res.cdpBrowserVersion ?? null,
        warnings: res.warnings,
      });
    },
  });

  // 5. triage_test_failure
  engine.registerTool({
    definition: {
      name: 'triage_test_failure',
      description:
        '离线双层失败归因（Layer 1 确定性规则优先 -> Layer 2 35B 单选枚举）+ 代码层 AST/Diff 断言锁 + 2 轮熔断；默认只读输出归因计划（apply_patch=false），严禁删改业务断言。',
      inputSchema: {
        type: 'object',
        properties: {
          job_id: { type: 'string', description: '关联的异步任务 ID（可选，若无则直接传 error_message）' },
          case_id: { type: 'string', description: '任务内的用例 ID 或标题' },
          spec_file: { type: 'string', description: '可选目标 spec 相对路径' },
          error_message: { type: 'string', description: '可选直接传入报错摘要' },
          error_context: { type: 'string', description: '可选局部 DOM / 错误上下文（自动截断 <=60 行）' },
          recent_xhr: {
            type: 'array',
            description: '可选最近 <=5 条业务 XHR 摘要',
            items: { type: 'object' },
          },
          proposed_diff: { type: 'string', description: '可选待安全审查或确认落盘的 unified diff' },
          apply_patch: {
            type: 'boolean',
            description: '仅人工审阅 Diff 确认后传 true 才落盘；默认 false 保持只读',
            default: false,
          },
        },
        additionalProperties: false,
      },
    },
    handler: async (args) => {
      const job = args.job_id ? jobManager.getJob(String(args.job_id)) : null;
      const recentXhr = Array.isArray(args.recent_xhr)
        ? (args.recent_xhr as Array<{ method?: string; url: string; status: number; bodySummary?: string }>)
        : undefined;
      const res = await triageEngine.triage({
        job,
        jobId: args.job_id ? String(args.job_id) : undefined,
        caseId: args.case_id ? String(args.case_id) : undefined,
        specFile: args.spec_file ? String(args.spec_file) : undefined,
        errorMessage: args.error_message ? String(args.error_message) : undefined,
        errorContext: args.error_context ? String(args.error_context) : undefined,
        recentXhr,
        proposedDiff: args.proposed_diff ? String(args.proposed_diff) : undefined,
        applyPatch: args.apply_patch === true,
      });
      return okResult(
        {
          job_id: res.jobId,
          case_id: res.caseId,
          triage_layer: res.triageLayer,
          root_cause_enum: res.rootCauseEnum,
          mapped_verdict: res.mappedVerdict,
          allow_patch: res.allowPatch,
          attempt_round: res.attemptRound,
          max_rounds: res.maxRounds,
          circuit_breaker_tripped: res.circuitBreakerTripped,
          patch_applied: res.patchApplied,
          guard_blocked_reason: res.guardBlockedReason ?? null,
          plan_markdown: res.planMarkdown,
          proposed_diff: res.proposedDiff ?? null,
          evidence_summary: res.evidenceSummary,
          locator_candidates: res.locatorCandidates ?? [],
          persistent_failure_skipped: Boolean(res.persistentFailureSkipped),
          cluster_state: res.clusterState ?? null,
          snapshot_id: res.snapshotId ?? null,
        },
        res.planMarkdown,
      );
    },
  });

  // 6. search_qa_knowledge（Hybrid QA-RAG，严格 <=80 行）
  engine.registerTool({
    definition: {
      name: 'search_qa_knowledge',
      description:
        'Hybrid QA-RAG 检索：先按 Git 轻量 UI-API 图谱展开 1~2 跳精确依赖（PO/API/造数实体/角色/排坑编号），再叠加本地 BM25 或内网 Embedding/Reranker 召回，总输出硬控 <=80 行。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索关键词或问题（如“下拉 分页器假绿”或“demo-resource 造数”）' },
          category: {
            type: 'string',
            enum: ['all', 'pitfall', 'contract', 'bug', 'locator', 'graph'],
            default: 'all',
          },
          top_k: { type: 'integer', minimum: 1, maximum: 5, default: 4 },
          max_lines: { type: 'integer', minimum: 20, maximum: 80, default: 80 },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
    handler: async (args) => {
      const res = await ragEngine.search({
        query: String(args.query || ''),
        category: (args.category ? String(args.category) : 'all') as QaKnowledgeCategory,
        topK: typeof args.top_k === 'number' ? args.top_k : 4,
        maxLines: typeof args.max_lines === 'number' ? args.max_lines : 80,
      });

      const formattedLines: string[] = [
        `[Hybrid QA-RAG | mode=${res.retrievalMode} | chunks=${res.returnedChunks}/${res.totalMatched} | max_lines=${res.maxLines}]`,
      ];
      if (res.graphNeighbors.length > 0) {
        formattedLines.push(`GraphNeighbors: ${res.graphNeighbors.slice(0, 6).join(' | ')}`);
      }
      for (const c of res.chunks) {
        formattedLines.push(`### [${c.category}/${c.retrievalMethod}] ${c.title} (${c.sourceFile}, score=${c.score})`);
        formattedLines.push(...c.content.split(/\r?\n/));
      }
      const textTruncated = formattedLines.length > res.maxLines;
      const clampedLines = textTruncated
        ? [...formattedLines.slice(0, Math.max(1, res.maxLines - 1)), `... [已按 ${res.maxLines} 行硬控截断]`]
        : formattedLines;
      const text = clampedLines.join('\n');

      return okResult(
        {
          query: res.query,
          category: res.category,
          retrieval_mode: res.retrievalMode,
          total_matched: res.totalMatched,
          returned_chunks: res.returnedChunks,
          total_lines: clampedLines.length,
          max_lines: res.maxLines,
          truncated: res.truncated || textTruncated,
          graph_neighbors: res.graphNeighbors,
          chunks: res.chunks,
          warnings: res.warnings,
        },
        text,
      );
    },
  });

  // 7. diagnose_test_perf（5 维只读性能体检）
  engine.registerTool({
    definition: {
      name: 'diagnose_test_perf',
      description:
        '5 维只读性能瓶颈诊断（浏览器挂载 / 脚本等待造数 / IO配置 / AI轮询 / 视觉步），输出带证据文件与行号的按收益排序建议；严格只读绝不修改代码。',
      inputSchema: {
        type: 'object',
        properties: {
          job_id: { type: 'string', description: '可选关联的任务 ID（提取耗时与轮询指标）' },
          spec_path: { type: 'string', description: '可选目标测试脚本相对路径（静态反模式扫描）' },
        },
        additionalProperties: false,
      },
    },
    handler: async (args) => {
      const job = args.job_id ? jobManager.getJob(String(args.job_id)) : null;
      const res = diagnoseTestPerf({
        workspaceRoot,
        job,
        specPath: args.spec_path ? String(args.spec_path) : undefined,
      });
      return okResult({
        readonly_mode: res.readonlyMode,
        target: res.target,
        summary: res.summary,
        stage_timings: res.stageTimings,
        anti_patterns: res.antiPatterns,
        ranked_recommendations: res.rankedRecommendations,
        evidence_excerpts: res.evidenceExcerpts,
        timing_snapshot: res.timingSnapshot,
        next_action_notice: res.nextActionNotice,
      });
    },
  });

  const authLoginRunner = new AuthLoginRunner({
    workspaceRoot,
    envObj,
    executor: options.authLoginExecutor,
    onEvent: (event, state) => {
      engine.broadcastNotification(`notifications/zhlx.${event}`, {
        status: state.status,
        mode: state.mode,
        message: state.message,
      });
    },
  });

  const webShell = createWebShellHandlers({
    workspaceRoot,
    engine,
    jobManager,
    ragEngine,
    authLoginRunner,
    clusterStore,
    audit,
    envObj,
    fetchImpl: options.fetchImpl,
  });

  return {
    engine,
    jobManager,
    triageEngine,
    clusterStore,
    ragEngine,
    authLoginRunner,
    audit,
    startHttp: (httpOpts?: { host?: string; port?: number; apiToken?: string }) =>
      engine.startHttpServer({
        ...httpOpts,
        publicRouteHandler: webShell.publicRouteHandler,
        authenticatedRouteHandler: webShell.authenticatedRouteHandler,
        readOnlyHandlers: {
          listJobs: () => jobManager.listJobs(30),
          getJob: (id: string) => jobManager.getJob(id),
          getAudit: (limit: number) => ({ stats: audit.stats(), recent: audit.recent(limit) }),
        },
      }),
    attachStdio: () => engine.attachStdio(process.stdin, process.stdout),
    shutdown: async () => {
      await authLoginRunner.cancel().catch(() => {});
      await jobManager.shutdownAll();
    },
  };
}
