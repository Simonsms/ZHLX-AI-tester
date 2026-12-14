/**
 * 阶段 2 业务级测试 MCP Server 核心类型契约（零外部依赖，兼容 Node 22+ 原生类型擦除执行）
 */

/** ADR-07 四态验收结论 */
export type FourStateVerdict = 'PASS' | 'FAIL_LOCATOR' | 'FIX_CASE' | 'SUSPECT_BUG';

/** 任务生命周期状态 */
export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'timeout';

/** 任务运行模式 */
export type TestJobMode = 'regression' | 'smoke';

/** JSON Schema 精简定义（用于 tools/list，严控体积以适配 35B 上下文） */
export interface JsonSchemaProperty {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object';
  description?: string;
  enum?: Array<string | number>;
  default?: unknown;
  minimum?: number;
  maximum?: number;
  items?: JsonSchemaProperty;
}

export interface JsonSchemaObject {
  type: 'object';
  properties: Record<string, JsonSchemaProperty>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: JsonSchemaObject;
}

export interface McpToolCallResult {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export type McpToolHandler = (
  args: Record<string, unknown>,
  meta: { requestId: string | number | null; transport: 'stdio' | 'http' | 'direct' },
) => Promise<McpToolCallResult>;

export interface McpRegisteredTool {
  definition: McpToolDefinition;
  handler: McpToolHandler;
}

/** JSON-RPC 2.0 基础消息结构 */
export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

/** 单个用例结果摘要（从 Playwright JSON 报告或执行器提取） */
export interface TestCaseSummary {
  caseId: string;
  title: string;
  file: string;
  status: 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';
  verdict: FourStateVerdict;
  durationMs: number;
  retries: number;
  noApi: boolean;
  warnFallback: boolean;
  errorMessage?: string;
  errorStack?: string;
  annotations: Array<{ type: string; description?: string }>;
  attachments: Array<{ name: string; contentType: string; path?: string }>;
}

export interface JobDurationBreakdown {
  queueWaitMs: number;
  executionMs: number;
  totalMs: number;
  slowestCases: Array<{ title: string; durationMs: number; status: string }>;
}

export interface TestJobRecord {
  jobId: string;
  status: JobStatus;
  suiteOrSpec: string;
  resolvedSpecPath: string;
  envId: string;
  baseUrl: string;
  mode: TestJobMode;
  workers: number;
  repeat: number;
  injectAuth: boolean;
  authRole: string;
  cdpUrl: string;
  autoDataPrefix: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  exitCode?: number | null;
  cancelReason?: string;
  pollCount: number;
  fastPollCount: number;
  lastPollAt?: number;
  verdict?: FourStateVerdict;
  summary: {
    total: number;
    passed: number;
    failed: number;
    skipped: number;
    noApiCount: number;
    warnFallbackCount: number;
    verdictCounts: Record<FourStateVerdict, number>;
  };
  durationBreakdown: JobDurationBreakdown;
  cases: TestCaseSummary[];
  reportPath?: string;
  resultsJsonPath?: string;
  stdoutTail: string[];
  stderrTail: string[];
  warnings: string[];
}

/** check_env_auth_status 输出结构 */
export interface EnvAuthStatusResult {
  envId: string;
  authRole: string;
  authFile: string;
  authFileExists: boolean;
  authValid: boolean;
  skipSetupRecommended: boolean;
  source: 'cdp' | 'dual-auth-file' | 'none';
  savedAt?: string;
  ageSeconds?: number;
  expiresInSec: number;
  cookieCount: number;
  sessionKeyCount: number;
  localKeyCount: number;
  tokenFingerprint: string;
  cdpUrl?: string;
  cdpReachable: boolean;
  cdpBrowserVersion?: string;
  cdpError?: string;
  warnings: string[];
}

/** triage_test_failure 双层归因类型 */
export type TriageLayer = 'rule' | 'llm35b' | 'fallback';

export type TriageRootCauseEnum =
  | 'SUSPECT_BUG'
  | 'NO_API_FALSE_GREEN'
  | 'AUTH_EXPIRED'
  | 'FRAMEWORK_DEFECT'
  | 'locator_stale'
  | 'timing'
  | 'bad_data'
  | 'assertion_mismatch';

export interface PatchSafetyReport {
  safe: boolean;
  violations: Array<{ rule: string; line: string; reason: string }>;
}

export interface TriageFailureResult {
  jobId: string;
  caseId: string;
  caseTitle: string;
  triageLayer: TriageLayer;
  rootCauseEnum: TriageRootCauseEnum;
  mappedVerdict: FourStateVerdict;
  allowPatch: boolean;
  attemptRound: number;
  maxRounds: number;
  circuitBreakerTripped: boolean;
  applyPatchRequested: boolean;
  patchApplied: boolean;
  guardBlockedReason?: string;
  planMarkdown: string;
  proposedDiff?: string;
  evidenceSummary: string[];
}

/** Hybrid QA-RAG 图谱与检索类型 */
export type QaGraphNodeKind = 'MicroPage' | 'BusinessAPI' | 'DataEntity' | 'AuthRole' | 'PitfallRule';

export interface QaGraphNode {
  id: string;
  kind: QaGraphNodeKind;
  name: string;
  module?: string;
  summary: string;
  sourceFile?: string;
  metadata?: Record<string, unknown>;
}

export interface QaGraphEdge {
  from: string;
  to: string;
  relation: string;
  note?: string;
}

export interface QaGraphDocument {
  version: string;
  updatedAt: string;
  description?: string;
  nodes: QaGraphNode[];
  edges: QaGraphEdge[];
}

export type QaKnowledgeCategory = 'all' | 'pitfall' | 'contract' | 'bug' | 'locator' | 'graph';

export interface QaKnowledgeChunk {
  id: string;
  category: Exclude<QaKnowledgeCategory, 'all'>;
  sourceFile: string;
  title: string;
  score: number;
  retrievalMethod: 'graph-hop' | 'bm25' | 'vector+rerank' | 'hybrid';
  content: string;
}

export interface SearchQaKnowledgeResult {
  query: string;
  category: QaKnowledgeCategory;
  retrievalMode: 'graph+bm25-offline' | 'graph+vector' | 'graph+vector+rerank';
  totalMatched: number;
  returnedChunks: number;
  totalLines: number;
  maxLines: number;
  truncated: boolean;
  graphNeighbors: string[];
  chunks: QaKnowledgeChunk[];
  warnings: string[];
}

/** 5 维性能体检类型 */
export interface PerfStageTiming {
  dimension: 'browser_microapp' | 'script_wait_seed' | 'io_report_config' | 'ai_polling' | 'visual_midscene';
  label: string;
  observedValue: string;
  severity: 'ok' | 'warn' | 'high';
}

export interface PerfAntiPatternHit {
  code: string;
  dimension: PerfStageTiming['dimension'];
  file: string;
  line: number;
  snippet: string;
  causeRef: string;
}

export interface PerfRecommendation {
  rank: number;
  causeRef: string;
  title: string;
  evidence: string;
  changePlan: string;
  estimatedSavings: string;
  risk: string;
}

export interface PerfTimingPhaseItem {
  key: string;
  label: string;
  durationMs: number;
  pct: number;
}

export interface PerfTimingSlowCase {
  title: string;
  file: string;
  status?: string;
  durationMs: number;
  topPhase: string;
  topPhaseMs: number;
}

export interface PerfTimingSlowStep {
  testTitle: string;
  title: string;
  phase: string;
  durationMs: number;
  selfDurationMs?: number;
  file?: string;
  line?: number;
  severity?: string;
}

export interface PerfTimingDelta {
  previousRunId?: string;
  previousTimestamp?: string;
  previousTotalDurationMs?: number;
  deltaMs: number;
  deltaPct: number;
  trend: string;
}

export interface PerfTimingHistoryPoint {
  runId: string;
  timestamp: string;
  mode: string;
  workers: number;
  totalDurationMs: number;
  passed: number;
  failed: number;
  skipped: number;
}

export interface PerfTimingSnapshotView {
  sourceFile: string;
  runId: string;
  timestamp: string;
  mode: string;
  workers: number;
  totalDurationMs: number;
  caseSumMs: number;
  summary: {
    total: number;
    passed: number;
    failed: number;
    skipped: number;
    avgCaseMs: number;
    p90CaseMs: number;
    highSlowStepCount: number;
    warnSlowStepCount: number;
  };
  phaseBreakdown: PerfTimingPhaseItem[];
  deltaVsPrevious: PerfTimingDelta | null;
  slowestCases: PerfTimingSlowCase[];
  slowestSteps: PerfTimingSlowStep[];
  quickSignals: string[];
  historyCount: number;
  history: PerfTimingHistoryPoint[];
  htmlReportAvailable: boolean;
  htmlReportRelPath: string | null;
}

export interface DiagnosePerfResult {
  readonlyMode: true;
  target: string;
  summary: string;
  stageTimings: PerfStageTiming[];
  antiPatterns: PerfAntiPatternHit[];
  rankedRecommendations: PerfRecommendation[];
  evidenceExcerpts: string[];
  timingSnapshot: PerfTimingSnapshotView | null;
  nextActionNotice: string;
}

/** 脱敏审计日志条目 */
export interface AuditLogEntry {
  timestamp: string;
  requestId: string | number | null;
  transport: 'stdio' | 'http' | 'direct';
  toolName: string;
  durationMs: number;
  ok: boolean;
  responseLines: number;
  responseBytes: number;
  argSummary: Record<string, unknown>;
  meta?: Record<string, unknown>;
}
