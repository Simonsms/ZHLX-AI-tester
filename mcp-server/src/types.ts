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

/** 失败定位器 Top-5 编辑距离近邻候选摘要 */
export interface LocatorCandidateSummary {
  role: string;
  name: string;
  score: number;
  matchReason: string;
  suggestedLocator: string;
  frameName?: string;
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
  locatorCandidates?: LocatorCandidateSummary[];
  annotations: Array<{ type: string; description?: string }>;
  attachments: Array<{ name: string; contentType: string; path?: string }>;
}

export interface JobDurationBreakdown {
  queueWaitMs: number;
  executionMs: number;
  totalMs: number;
  slowestCases: Array<{ title: string; durationMs: number; status: string }>;
}

/** 验真回执校验状态（源自 auto-api-test-harness receipt.py） */
export type ReceiptStatus = 'VALID' | 'STALE' | 'UNVERIFIED' | 'NEEDS_HUMAN_REVIEW';

export interface ReceiptValidationResult {
  status: ReceiptStatus;
  stale: boolean;
  reasons: string[];
}

/** 失败簇指纹状态机 5 态 */
export type FailureClusterState = 'active' | 'flaky_watch' | 'quarantined' | 'recovered' | 'resolved';

export interface FailureClusterEntry {
  fingerprint: string;
  specFile: string;
  caseTitle: string;
  verdict: FourStateVerdict;
  errorSig: string;
  state: FailureClusterState;
  occurrences: number;
  consecutiveFailures: number;
  consecutivePasses: number;
  firstSeenAt: string;
  lastSeenAt: string;
  lastJobId: string;
}

/** 快照锁定自包含失败包（严禁跨 snapshotId 拼接上下文） */
export interface FailureBundle {
  snapshotId: string;
  jobId: string;
  caseId: string;
  caseTitle: string;
  specFile: string;
  commitSha: string;
  endedAt: string;
  status: TestCaseSummary['status'];
  verdict: FourStateVerdict;
  noApi: boolean;
  errorMessage: string;
  errorStack?: string;
  locatorCandidates?: LocatorCandidateSummary[];
  recentXhr: Array<{ method?: string; url: string; status: number; bodySummary?: string }>;
  adjacentCases: {
    previous?: { caseId: string; title: string; status: string };
    next?: { caseId: string; title: string; status: string };
  };
  evidencePaths: string[];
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
  /** 单次运行不可变快照 ID，用于锁定 FailureBundle 防止跨次运行拼凑证据 */
  snapshotId?: string;
  /** 任务启动时代码仓库 Git Commit SHA（非 Git 目录为 unknown） */
  commitSha?: string;
  /** 验真回执校验状态（VALID / STALE / UNVERIFIED / NEEDS_HUMAN_REVIEW） */
  receiptStatus?: ReceiptStatus;
  receiptReasons?: string[];
  /** 失败用例落盘的自包含 failure-bundle JSON 路径映射（caseId -> path） */
  failureBundlePaths?: Record<string, string>;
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
  /** 定位失败时自动提取的 Top-5 相似页面控件候选（源自 LOCATOR_CANDIDATES 注解或附件） */
  locatorCandidates?: LocatorCandidateSummary[];
  /** 是否因连续 >=3 次从未 PASS 的持久失败护栏而跳过 35B 自愈 */
  persistentFailureSkipped?: boolean;
  /** 关联的失败簇状态与快照 ID */
  clusterState?: FailureClusterState;
  snapshotId?: string;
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
