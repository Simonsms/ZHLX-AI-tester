/**
 * poc-framework 零依赖用时采集器与离线可视化用时面板（Playwright Custom Reporter）
 *
 * 一次执行，三端同步输出（纯内网离线、零外部 CDN / 第三方依赖）：
 *   1. 终端即时榜单：跑完立即可见总耗时、阶段占比、Top 慢用例、Top 慢步骤与优化对比；
 *   2. 单文件离线 HTML 用时面板（timing-report/index.html）：
 *      KPI 总览 + 6 阶段耗时堆叠条 + 历史 20 次趋势对比（优化前后复测）+ Top 慢步骤热点 + 可展开步骤瀑布流 + 一键复制 WorkBuddy 诊断摘要；
 *   3. 精简结构化 JSON（test-results/perf-timing.json + timing-history.json）：
 *      专供 web-e2e-perf-diagnose Skill 与阶段 2 mcp-server/src/perf-diagnoser.ts 读取，严格控体积不爆 35B 上下文。
 *
 * 老用例 0 改动即可用：直接解析 Playwright result.steps 树并按 exclusive self-time 去重归类，绝不重复计算父子步骤耗时。
 */
import fs from 'node:fs';
import path from 'node:path';

export type PerfPhaseKey =
  | 'auth_setup'
  | 'navigation'
  | 'api_wait'
  | 'interaction'
  | 'assertion'
  | 'teardown_io'
  | 'other';

export interface PerfPhaseMeta {
  key: PerfPhaseKey;
  label: string;
  color: string;
  bg: string;
}

export const PERF_PHASES: PerfPhaseMeta[] = [
  { key: 'auth_setup', label: '登录与准备', color: '#2563eb', bg: '#dbeafe' },
  { key: 'navigation', label: '进页与挂载', color: '#7c3aed', bg: '#ede9fe' },
  { key: 'api_wait', label: '接口与等待', color: '#d97706', bg: '#fef3c7' },
  { key: 'interaction', label: '表单与交互', color: '#0891b2', bg: '#cffafe' },
  { key: 'assertion', label: '断言与校验', color: '#16a34a', bg: '#dcfce7' },
  { key: 'teardown_io', label: '清理与IO', color: '#dc2626', bg: '#fee2e2' },
  { key: 'other', label: '其他步骤', color: '#64748b', bg: '#f1f5f9' },
];

export const PERF_PHASE_MAP: Record<PerfPhaseKey, PerfPhaseMeta> = Object.fromEntries(
  PERF_PHASES.map((p) => [p.key, p]),
) as Record<PerfPhaseKey, PerfPhaseMeta>;

export interface TimingStepNode {
  title: string;
  category: string;
  phase: PerfPhaseKey;
  durationMs: number;
  selfDurationMs: number;
  offsetMs: number;
  file?: string;
  line?: number;
  error?: string;
  children?: TimingStepNode[];
}

export interface SlowStepItem {
  testTitle: string;
  testFile: string;
  title: string;
  category: string;
  phase: PerfPhaseKey;
  durationMs: number;
  selfDurationMs: number;
  file?: string;
  line?: number;
  severity: 'high' | 'warn' | 'info';
}

export interface TimingCaseRecord {
  id: string;
  title: string;
  file: string;
  line?: number;
  status: string;
  durationMs: number;
  retry: number;
  workerIndex: number;
  phaseMs: Record<PerfPhaseKey, number>;
  annotations: Array<{ type: string; description?: string }>;
  errorMessage?: string;
  steps: TimingStepNode[];
}

export interface TimingPhaseSummary {
  key: PerfPhaseKey;
  label: string;
  durationMs: number;
  pct: number;
}

export interface TimingHistoryEntry {
  runId: string;
  timestamp: string;
  mode: string;
  workers: number;
  totalDurationMs: number;
  caseSumMs: number;
  passed: number;
  failed: number;
  skipped: number;
  slowestCaseMs: number;
  slowestCaseTitle: string;
  phaseMs: Record<PerfPhaseKey, number>;
}

export interface TimingDeltaSummary {
  previousRunId: string;
  previousTimestamp: string;
  previousTotalDurationMs: number;
  deltaMs: number;
  deltaPct: number;
  trend: 'faster' | 'slower' | 'flat';
}

export interface PerfTimingReport {
  schemaVersion: '1.0';
  runId: string;
  timestamp: string;
  mode: string;
  workers: number;
  totalDurationMs: number;
  caseSumMs: number;
  status: string;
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
  phaseBreakdown: TimingPhaseSummary[];
  deltaVsPrevious: TimingDeltaSummary | null;
  slowestCases: Array<{
    title: string;
    file: string;
    status: string;
    durationMs: number;
    topPhase: PerfPhaseKey;
    topPhaseMs: number;
  }>;
  slowestSteps: SlowStepItem[];
  quickSignals: string[];
  cases: TimingCaseRecord[];
}

export interface TimingReporterOptions {
  /** 输出目录基准（默认取 playwright config rootDir 或 cwd） */
  baseDir?: string;
  /** 精简 JSON 路径（相对 baseDir，默认 test-results/perf-timing.json） */
  jsonOutputPath?: string;
  /** 历史记录路径（相对 baseDir，默认 test-results/timing-history.json） */
  historyPath?: string;
  /** 单文件 HTML 面板路径（相对 baseDir，默认 timing-report/index.html） */
  htmlOutputPath?: string;
  /** 历史保留条数上限（默认 20） */
  maxHistoryEntries?: number;
  /** 慢步骤收录阈值（默认 500ms） */
  slowStepThresholdMs?: number;
  /** 是否打印终端汇总（默认 true） */
  printConsoleSummary?: boolean;
}

/** 结构化兼容 Playwright Reporter 回调类型，零运行时依赖 @playwright/test */
interface PwLocation {
  file: string;
  line: number;
  column?: number;
}

interface PwStepLike {
  title: string;
  category?: string;
  duration: number;
  startTime?: Date;
  location?: PwLocation;
  error?: { message?: string };
  steps?: PwStepLike[];
}

interface PwTestCaseLike {
  id?: string;
  title: string;
  titlePath?: () => string[];
  location?: PwLocation;
  annotations?: Array<{ type: string; description?: string }>;
}

interface PwTestResultLike {
  status: string;
  duration: number;
  retry?: number;
  workerIndex?: number;
  startTime?: Date;
  error?: { message?: string };
  errors?: Array<{ message?: string }>;
  steps?: PwStepLike[];
}

interface PwFullConfigLike {
  rootDir?: string;
  workers?: number;
}

interface PwFullResultLike {
  status: string;
  duration?: number;
}

export function createEmptyPhaseMap(): Record<PerfPhaseKey, number> {
  return {
    auth_setup: 0,
    navigation: 0,
    api_wait: 0,
    interaction: 0,
    assertion: 0,
    teardown_io: 0,
    other: 0,
  };
}

/** 按步骤标题与 Playwright category 归类至 6 大性能阶段 */
export function classifyStepPhase(
  title: string,
  category = '',
  parentPhase?: PerfPhaseKey,
): PerfPhaseKey {
  const t = String(title || '').trim();
  const c = String(category || '').trim().toLowerCase();

  if (/\b(?:after\s*hooks?|aftereach|afterall|teardown)\b|清理|回滚|rollback|trace|screenshot|video|dispose/i.test(t)) {
    return 'teardown_io';
  }
  if (
    /\b(?:before\s*hooks?|beforeeach|beforeall)\b|fixture:\s*(?:browser|context|page|appPage|authRole|api|driver|ep|ledger|visual|auditor)|cdp|接管|登录|login|auth|storageState/i.test(
      t,
    )
  ) {
    return 'auth_setup';
  }
  if (c === 'expect' || /\bexpect\b|toBeVisible|toHave|toEqual|toBe\(|断言|校验/i.test(t)) {
    return 'assertion';
  }
  if (
    /\b(?:waitForResponse|waitForRequest|waitForTimeout|waitForLoadState|waitForCapturedAuth)\b|wait\s+for\s+event\s+["'](?:response|request)["']|apiRequestContext|HybridSession|\/api\/|查询|接口|等待/i.test(
      t,
    )
  ) {
    return 'api_wait';
  }
  if (
    /\b(?:page\.goto|goto|reload|goBack|resolveScope|waitForMicroAppReady|navigateToModuleRoute)\b|进页|打开|路由|挂载|micro-app|iframe/i.test(
      t,
    )
  ) {
    return 'navigation';
  }
  if (
    /\b(?:click|dblclick|fill|press|pressSequentially|type|selectOption|hover|focus|blur|scroll|locator\.|getByRole|getByText|mouse\.|keyboard\.|safeClick|safeFill)\b|点击|输入|填写|下拉|选值|按钮/i.test(
      t,
    )
  ) {
    return 'interaction';
  }
  if (parentPhase && parentPhase !== 'other') {
    return parentPhase;
  }
  if (c === 'hook' || c === 'fixture') {
    return 'auth_setup';
  }
  return 'other';
}

function normalizeRelFile(file: string | undefined, baseDir: string): string | undefined {
  if (!file) return undefined;
  const cleaned = path.isAbsolute(file) ? path.relative(baseDir, file) : file;
  return cleaned.replace(/\\/g, '/');
}

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, '');
}

function escapeHtml(text: string): string {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatMs(ms: number): string {
  const safe = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  if (safe < 1000) return `${Math.round(safe)}ms`;
  return `${(safe / 1000).toFixed(2)}s`;
}

function formatShortSec(ms: number): string {
  const safe = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  if (safe < 1000) return `${Math.round(safe)}ms`;
  return `${(safe / 1000).toFixed(1)}s`;
}

interface WalkStepsResult {
  nodes: TimingStepNode[];
  phaseMs: Record<PerfPhaseKey, number>;
  slowSteps: SlowStepItem[];
}

/**
 * 递归解析 Playwright result.steps：
 *   - 按 selfDurationMs = max(0, duration - sum(children.duration)) 累计阶段耗时，彻底消除父子步骤重复计费；
 *   - 自动收集超过阈值的慢步骤热点（含源码位置与告警级别）。
 */
export function extractStepTimings(
  steps: PwStepLike[] | undefined,
  opts: {
    baseDir: string;
    testStartMs: number;
    testTitle: string;
    testFile: string;
    slowStepThresholdMs: number;
    maxDepth?: number;
  },
): WalkStepsResult {
  const phaseMs = createEmptyPhaseMap();
  const slowSteps: SlowStepItem[] = [];
  const maxDepth = opts.maxDepth ?? 4;

  const walk = (
    list: PwStepLike[],
    depth: number,
    parentPhase?: PerfPhaseKey,
  ): TimingStepNode[] => {
    const out: TimingStepNode[] = [];
    for (const s of list) {
      const durationMs = Math.max(0, Math.round(Number(s.duration) || 0));
      const category = String(s.category || 'pw:api');
      const phase = classifyStepPhase(s.title, category, parentPhase);
      const rawChildren = Array.isArray(s.steps) ? s.steps : [];

      const childrenDurationSum = rawChildren.reduce(
        (acc, ch) => acc + Math.max(0, Math.round(Number(ch.duration) || 0)),
        0,
      );
      const selfDurationMs = Math.max(0, durationMs - childrenDurationSum);
      phaseMs[phase] += selfDurationMs;

      const startMs = s.startTime instanceof Date ? s.startTime.getTime() : opts.testStartMs;
      const offsetMs = Math.max(0, Math.round(startMs - opts.testStartMs));
      const relFile = normalizeRelFile(s.location?.file, opts.baseDir);
      const line = s.location?.line;
      const errMsg = s.error?.message ? stripAnsi(s.error.message).split(/\r?\n/)[0].slice(0, 180) : undefined;

      const children =
        rawChildren.length > 0 && depth < maxDepth ? walk(rawChildren, depth + 1, phase) : undefined;

      // 若达到截断深度但仍有子步骤，将子步骤耗时归入当前节点，避免漏算
      if (rawChildren.length > 0 && depth >= maxDepth) {
        phaseMs[phase] += childrenDurationSum;
      }

      // 慢步骤收录：优先收录叶子操作或用户显式 test.step，避免顶层 "Before Hooks" 掩盖内部真实慢步
      const isLeaf = rawChildren.length === 0 || depth >= maxDepth;
      const isUserStep = category === 'test.step';
      const candidateDuration = isLeaf ? durationMs : selfDurationMs;
      const effectiveDuration = isUserStep ? durationMs : candidateDuration;
      if (effectiveDuration >= opts.slowStepThresholdMs && !/^Before Hooks$|^After Hooks$/i.test(s.title.trim())) {
        slowSteps.push({
          testTitle: opts.testTitle,
          testFile: opts.testFile,
          title: s.title,
          category,
          phase,
          durationMs: isUserStep ? durationMs : durationMs,
          selfDurationMs: isLeaf ? durationMs : selfDurationMs,
          file: relFile,
          line,
          severity: effectiveDuration >= 3_000 ? 'high' : effectiveDuration >= 1_000 ? 'warn' : 'info',
        });
      }

      const keepNode =
        depth <= 1 ||
        durationMs >= 20 ||
        Boolean(errMsg) ||
        category === 'test.step' ||
        category === 'hook' ||
        (children && children.length > 0);
      if (keepNode) {
        out.push({
          title: s.title,
          category,
          phase,
          durationMs,
          selfDurationMs,
          offsetMs,
          ...(relFile ? { file: relFile } : {}),
          ...(typeof line === 'number' ? { line } : {}),
          ...(errMsg ? { error: errMsg } : {}),
          ...(children && children.length > 0 ? { children } : {}),
        });
      }
    }
    return out;
  };

  const nodes = Array.isArray(steps) && steps.length > 0 ? walk(steps, 0) : [];
  return { nodes, phaseMs, slowSteps };
}

function detectExecutionMode(envObj: Record<string, string | undefined> = process.env): string {
  if (envObj.DEBUG_CDP || envObj.TEST_CDP_URL) return 'cdp-attach';
  if (envObj.APP_BASE_URL || envObj.TEST_BASE_URL) return 'isolated-dual-auth';
  return 'local-default';
}

function buildQuickSignals(report: Omit<PerfTimingReport, 'quickSignals'>): string[] {
  const signals: string[] = [];
  const totalPhaseMs = Math.max(
    1,
    report.phaseBreakdown.reduce((acc, p) => acc + p.durationMs, 0),
  );
  const byKey = Object.fromEntries(report.phaseBreakdown.map((p) => [p.key, p])) as Record<
    PerfPhaseKey,
    TimingPhaseSummary
  >;

  if (byKey.auth_setup.durationMs >= 4_000 && byKey.auth_setup.pct >= 20) {
    signals.push(
      `[C1.1] 登录与准备阶段占 ${byKey.auth_setup.pct}% (${formatMs(byKey.auth_setup.durationMs)})，建议核查双通道免重登缓存或调试期启用 DEBUG_CDP 热接管`,
    );
  }
  if (byKey.navigation.durationMs >= 4_000 && byKey.navigation.pct >= 25) {
    signals.push(
      `[C1.2] 进页与微前端挂载占 ${byKey.navigation.pct}% (${formatMs(byKey.navigation.durationMs)})，建议用 open(route, { readyButtonRe }) 联合等待替代固定 settleMs`,
    );
  }
  if (byKey.api_wait.durationMs >= 3_000 && byKey.api_wait.pct >= 20) {
    signals.push(
      `[C2.2] 接口与等待阶段占 ${byKey.api_wait.pct}% (${formatMs(byKey.api_wait.durationMs)})，建议核查是否存在 waitForTimeout / networkidle 或慢接口阻塞`,
    );
  }
  if (byKey.interaction.durationMs >= 6_000 && byKey.interaction.pct >= 30) {
    signals.push(
      `[C2.1] 表单与交互阶段占 ${byKey.interaction.pct}% (${formatMs(byKey.interaction.durationMs)})，若含前置造数建议迁移至 HybridSession API Seed + 深链直达`,
    );
  }
  if (byKey.teardown_io.durationMs >= 2_500 && byKey.teardown_io.pct >= 15) {
    signals.push(
      `[C3.1] 清理与 IO 阶段占 ${byKey.teardown_io.pct}% (${formatMs(byKey.teardown_io.durationMs)})，建议确认 playwright.config 为 trace: 'retain-on-failure'、video: 'off'`,
    );
  }

  const fixedWaitHits = report.slowestSteps.filter((s) => /waitForTimeout|networkidle/i.test(s.title));
  if (fixedWaitHits.length > 0) {
    signals.push(
      `[C2.2] 运行期直接捕获 ${fixedWaitHits.length} 处硬等待步骤（如 "${fixedWaitHits[0].title}" 耗 ${formatMs(fixedWaitHits[0].durationMs)}）`,
    );
  }

  const maxCase = report.slowestCases[0];
  if (maxCase && maxCase.durationMs >= 20_000) {
    signals.push(
      `[C2.1] 最慢用例 "${maxCase.title}" 耗时 ${formatMs(maxCase.durationMs)}（主耗时阶段：${PERF_PHASE_MAP[maxCase.topPhase].label} ${formatMs(maxCase.topPhaseMs)}）`,
    );
  }

  if (signals.length === 0 && totalPhaseMs > 0) {
    signals.push('本次运行未触发明确的高耗时预警，可按需展开最慢用例查看步骤级分布。');
  }
  return signals;
}

export function buildTimingReport(params: {
  cases: TimingCaseRecord[];
  totalDurationMs: number;
  status: string;
  workers: number;
  mode?: string;
  timestamp?: string;
  runId?: string;
  history?: TimingHistoryEntry[];
  slowStepThresholdMs?: number;
}): PerfTimingReport {
  const timestamp = params.timestamp || new Date().toISOString();
  const runId = params.runId || `run_${timestamp.replace(/[-:TZ.]/g, '').slice(0, 14)}`;
  const mode = params.mode || detectExecutionMode();
  const cases = params.cases;

  const passed = cases.filter((c) => c.status === 'passed').length;
  const skipped = cases.filter((c) => c.status === 'skipped').length;
  const failed = cases.length - passed - skipped;

  const caseDurations = cases.map((c) => c.durationMs).sort((a, b) => a - b);
  const caseSumMs = caseDurations.reduce((a, b) => a + b, 0);
  const avgCaseMs = cases.length > 0 ? Math.round(caseSumMs / cases.length) : 0;
  const p90Idx = caseDurations.length > 0 ? Math.min(caseDurations.length - 1, Math.floor((caseDurations.length - 1) * 0.9)) : 0;
  const p90CaseMs = caseDurations.length > 0 ? caseDurations[p90Idx] : 0;

  const totalPhaseMs = createEmptyPhaseMap();
  for (const c of cases) {
    for (const key of Object.keys(totalPhaseMs) as PerfPhaseKey[]) {
      totalPhaseMs[key] += c.phaseMs[key] || 0;
    }
  }
  const phaseSum = Math.max(
    1,
    Object.values(totalPhaseMs).reduce((a, b) => a + b, 0),
  );
  const phaseBreakdown: TimingPhaseSummary[] = PERF_PHASES.map((meta) => {
    const ms = totalPhaseMs[meta.key] || 0;
    return {
      key: meta.key,
      label: meta.label,
      durationMs: ms,
      pct: Number(((ms / phaseSum) * 100).toFixed(1)),
    };
  }).sort((a, b) => b.durationMs - a.durationMs);

  const slowestCases = [...cases]
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, 12)
    .map((c) => {
      const topEntry = (Object.entries(c.phaseMs) as Array<[PerfPhaseKey, number]>).sort(
        (x, y) => y[1] - x[1],
      )[0];
      return {
        title: c.title,
        file: c.file,
        status: c.status,
        durationMs: c.durationMs,
        topPhase: topEntry ? topEntry[0] : 'other',
        topPhaseMs: topEntry ? topEntry[1] : 0,
      };
    });

  // 汇总全部慢步骤（从 cases 内递归收集，确保调用 buildTimingReport 也能独立工作）
  const threshold = params.slowStepThresholdMs ?? 500;
  const allSlowSteps: SlowStepItem[] = [];
  const collectSlow = (c: TimingCaseRecord, list: TimingStepNode[]) => {
    for (const n of list) {
      const hasChildren = Boolean(n.children && n.children.length > 0);
      const isUserStep = n.category === 'test.step';
      const metricMs = isUserStep || !hasChildren ? n.durationMs : n.selfDurationMs;
      if (metricMs >= threshold && !/^Before Hooks$|^After Hooks$/i.test(n.title.trim())) {
        allSlowSteps.push({
          testTitle: c.title,
          testFile: c.file,
          title: n.title,
          category: n.category,
          phase: n.phase,
          durationMs: n.durationMs,
          selfDurationMs: n.selfDurationMs,
          file: n.file,
          line: n.line,
          severity: metricMs >= 3_000 ? 'high' : metricMs >= 1_000 ? 'warn' : 'info',
        });
      }
      if (n.children) collectSlow(c, n.children);
    }
  };
  for (const c of cases) collectSlow(c, c.steps);
  allSlowSteps.sort((a, b) => b.durationMs - a.durationMs);
  const slowestSteps = allSlowSteps.slice(0, 18);

  const highSlowStepCount = allSlowSteps.filter((s) => s.severity === 'high').length;
  const warnSlowStepCount = allSlowSteps.filter((s) => s.severity === 'warn').length;

  const prev = params.history && params.history.length > 0 ? params.history[params.history.length - 1] : null;
  let deltaVsPrevious: TimingDeltaSummary | null = null;
  if (prev && prev.totalDurationMs > 0) {
    const deltaMs = params.totalDurationMs - prev.totalDurationMs;
    const deltaPct = Number(((deltaMs / prev.totalDurationMs) * 100).toFixed(1));
    deltaVsPrevious = {
      previousRunId: prev.runId,
      previousTimestamp: prev.timestamp,
      previousTotalDurationMs: prev.totalDurationMs,
      deltaMs,
      deltaPct,
      trend: Math.abs(deltaPct) < 2 ? 'flat' : deltaMs < 0 ? 'faster' : 'slower',
    };
  }

  const baseReport = {
    schemaVersion: '1.0' as const,
    runId,
    timestamp,
    mode,
    workers: params.workers,
    totalDurationMs: Math.max(0, Math.round(params.totalDurationMs)),
    caseSumMs,
    status: params.status,
    summary: {
      total: cases.length,
      passed,
      failed,
      skipped,
      avgCaseMs,
      p90CaseMs,
      highSlowStepCount,
      warnSlowStepCount,
    },
    phaseBreakdown,
    deltaVsPrevious,
    slowestCases,
    slowestSteps,
    cases,
  };

  return {
    ...baseReport,
    quickSignals: buildQuickSignals(baseReport),
  };
}

export function toHistoryEntry(report: PerfTimingReport): TimingHistoryEntry {
  const phaseMs = createEmptyPhaseMap();
  for (const p of report.phaseBreakdown) {
    phaseMs[p.key] = p.durationMs;
  }
  const top = report.slowestCases[0];
  return {
    runId: report.runId,
    timestamp: report.timestamp,
    mode: report.mode,
    workers: report.workers,
    totalDurationMs: report.totalDurationMs,
    caseSumMs: report.caseSumMs,
    passed: report.summary.passed,
    failed: report.summary.failed,
    skipped: report.summary.skipped,
    slowestCaseMs: top ? top.durationMs : 0,
    slowestCaseTitle: top ? top.title : '',
    phaseMs,
  };
}

/** 生成 WorkBuddy 终端即时可见的精简耗时榜单 */
export function formatConsoleTimingSummary(
  report: PerfTimingReport,
  paths?: { htmlPath?: string; jsonPath?: string },
): string {
  const lines: string[] = [];
  const deltaText = report.deltaVsPrevious
    ? ` | 较上次 ${report.deltaVsPrevious.deltaMs < 0 ? '-' : '+'}${formatMs(Math.abs(report.deltaVsPrevious.deltaMs))} (${report.deltaVsPrevious.deltaPct > 0 ? '+' : ''}${report.deltaVsPrevious.deltaPct}%)`
    : '';
  lines.push('');
  lines.push('================ [PoC 用时面板摘要] ================');
  lines.push(
    `总墙钟: ${formatMs(report.totalDurationMs)}${deltaText} | 用例: ${report.summary.passed}/${report.summary.total} 通过 (失败 ${report.summary.failed}, 跳过 ${report.summary.skipped}) | workers=${report.workers} | mode=${report.mode}`,
  );
  const topPhases = report.phaseBreakdown
    .filter((p) => p.durationMs > 0)
    .slice(0, 5)
    .map((p) => `${p.label} ${formatShortSec(p.durationMs)}(${p.pct}%)`)
    .join(' | ');
  if (topPhases) {
    lines.push(`阶段占比: ${topPhases}`);
  }
  if (report.slowestCases.length > 0) {
    lines.push('Top 慢用例:');
    for (const c of report.slowestCases.slice(0, 5)) {
      lines.push(
        `  - [${c.status.toUpperCase()}] ${formatMs(c.durationMs).padStart(7)}  ${c.title} (主耗时: ${PERF_PHASE_MAP[c.topPhase].label} ${formatShortSec(c.topPhaseMs)})`,
      );
    }
  }
  if (report.slowestSteps.length > 0) {
    lines.push('Top 慢步骤:');
    for (const s of report.slowestSteps.slice(0, 5)) {
      const loc = s.file ? ` @ ${s.file}${s.line ? `:${s.line}` : ''}` : '';
      const mark = s.severity === 'high' ? '!!' : s.severity === 'warn' ? '! ' : '  ';
      lines.push(
        `  ${mark} ${formatMs(s.durationMs).padStart(7)} [${PERF_PHASE_MAP[s.phase].label}] ${s.title}${loc}`,
      );
    }
  }
  if (report.quickSignals.length > 0) {
    lines.push('初筛提示:');
    for (const sig of report.quickSignals.slice(0, 3)) {
      lines.push(`  * ${sig}`);
    }
  }
  if (paths?.htmlPath) {
    lines.push(`用时面板 HTML: ${paths.htmlPath}`);
  }
  if (paths?.jsonPath) {
    lines.push(`诊断数据 JSON: ${paths.jsonPath} (可在 WorkBuddy 中用 /web-e2e-perf-diagnose 只读分析)`);
  }
  lines.push('====================================================');
  return lines.join('\n');
}

function buildWorkBuddyPromptSnippet(report: PerfTimingReport): string {
  const lines: string[] = [
    `请使用 /web-e2e-perf-diagnose 只读分析本次 UI 自动化耗时（默认不要修改任何代码，给出编号建议等我确认）：`,
    `- 运行 ID：${report.runId} | 模式：${report.mode} | workers=${report.workers}`,
    `- 总墙钟：${formatMs(report.totalDurationMs)} | 用例：${report.summary.passed}/${report.summary.total} 通过 | 均值：${formatMs(report.summary.avgCaseMs)} | P90：${formatMs(report.summary.p90CaseMs)}`,
    `- 阶段分布：${report.phaseBreakdown
      .filter((p) => p.durationMs > 0)
      .map((p) => `${p.label} ${formatShortSec(p.durationMs)}(${p.pct}%)`)
      .join('，')}`,
  ];
  if (report.slowestCases.length > 0) {
    lines.push('- Top 慢用例：');
    for (const c of report.slowestCases.slice(0, 5)) {
      lines.push(`  - ${c.title} (${formatMs(c.durationMs)}, 主耗时: ${PERF_PHASE_MAP[c.topPhase].label})`);
    }
  }
  if (report.slowestSteps.length > 0) {
    lines.push('- Top 慢步骤：');
    for (const s of report.slowestSteps.slice(0, 5)) {
      const loc = s.file ? ` (${s.file}${s.line ? `:${s.line}` : ''})` : '';
      lines.push(`  - [${PERF_PHASE_MAP[s.phase].label}] ${s.title}: ${formatMs(s.durationMs)}${loc}`);
    }
  }
  lines.push('- 结构化数据文件：poc-framework/test-results/perf-timing.json');
  return lines.join('\n');
}

function renderStepRowsHtml(
  steps: TimingStepNode[],
  caseDurationMs: number,
  depth = 0,
): string {
  const denom = Math.max(1, caseDurationMs);
  return steps
    .map((s) => {
      const meta = PERF_PHASE_MAP[s.phase];
      const leftPct = Math.min(98, Math.max(0, (s.offsetMs / denom) * 100));
      const widthPct = Math.min(100 - leftPct, Math.max(1.2, (s.durationMs / denom) * 100));
      const sevClass =
        s.durationMs >= 3_000 ? 'sev-high' : s.durationMs >= 1_000 ? 'sev-warn' : 'sev-ok';
      const loc = s.file ? `${s.file}${s.line ? `:${s.line}` : ''}` : '';
      const childHtml =
        s.children && s.children.length > 0 ? renderStepRowsHtml(s.children, caseDurationMs, depth + 1) : '';
      return `
        <div class="wf-row ${sevClass}" style="--depth:${depth}">
          <div class="wf-title" title="${escapeHtml(s.title)}">
            <span class="wf-indent"></span>
            <span class="phase-pill" style="color:${meta.color};background:${meta.bg}">${escapeHtml(meta.label)}</span>
            <span class="wf-name">${escapeHtml(s.title)}</span>
            ${loc ? `<span class="wf-loc">${escapeHtml(loc)}</span>` : ''}
            ${s.error ? `<span class="wf-err">${escapeHtml(s.error)}</span>` : ''}
          </div>
          <div class="wf-track">
            <div class="wf-bar" style="left:${leftPct.toFixed(1)}%;width:${widthPct.toFixed(1)}%;background:${meta.color}"></div>
          </div>
          <div class="wf-ms">${escapeHtml(formatMs(s.durationMs))}</div>
        </div>
        ${childHtml}
      `;
    })
    .join('');
}

function renderHistorySvg(history: TimingHistoryEntry[]): string {
  if (history.length === 0) {
    return '<div class="empty-hint">暂无历史趋势数据（运行 2 次以上自动呈现优化前后耗时曲线）</div>';
  }
  const items = history.slice(-16);
  const maxMs = Math.max(1000, ...items.map((h) => h.totalDurationMs));
  const w = 720;
  const h = 180;
  const padL = 48;
  const padR = 16;
  const padT = 18;
  const padB = 34;
  const innerW = w - padL - padR;
  const innerH = h - padT - padB;
  const gap = innerW / Math.max(1, items.length);
  const barW = Math.min(28, Math.max(10, gap * 0.54));

  const gridLines = [0, 0.5, 1]
    .map((ratio) => {
      const y = padT + innerH * (1 - ratio);
      const val = formatShortSec(maxMs * ratio);
      return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${w - padR}" y2="${y.toFixed(1)}" stroke="#e2e8f0" stroke-dasharray="3 3" />
              <text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="10" fill="#64748b">${escapeHtml(val)}</text>`;
    })
    .join('');

  const bars = items
    .map((item, idx) => {
      const cx = padL + gap * idx + gap / 2;
      const barH = Math.max(4, (item.totalDurationMs / maxMs) * innerH);
      const y = padT + innerH - barH;
      const isLast = idx === items.length - 1;
      const fill = item.failed > 0 ? '#ef4444' : isLast ? '#0f172a' : '#3b82f6';
      const label = item.timestamp.slice(5, 16).replace('T', ' ');
      const shortLbl = isLast ? '本次' : `#${idx + 1}`;
      return `
        <g>
          <rect x="${(cx - barW / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" rx="4" fill="${fill}" opacity="${isLast ? '1' : '0.82'}">
            <title>${escapeHtml(`${item.runId} (${label}) | 总耗时 ${formatMs(item.totalDurationMs)} | 通过 ${item.passed}/${item.passed + item.failed + item.skipped}`)}</title>
          </rect>
          <text x="${cx.toFixed(1)}" y="${(y - 4).toFixed(1)}" text-anchor="middle" font-size="10" font-weight="${isLast ? '700' : '500'}" fill="${isLast ? '#0f172a' : '#475569'}">${escapeHtml(formatShortSec(item.totalDurationMs))}</text>
          <text x="${cx.toFixed(1)}" y="${h - 10}" text-anchor="middle" font-size="10" fill="#64748b">${escapeHtml(shortLbl)}</text>
        </g>
      `;
    })
    .join('');

  return `<svg viewBox="0 0 ${w} ${h}" class="trend-svg" role="img" aria-label="历史执行耗时趋势">${gridLines}${bars}</svg>`;
}

/** 生成纯离线单文件 HTML 用时面板（零外网 CDN / 字体依赖） */
export function renderTimingPanelHtml(
  report: PerfTimingReport,
  history: TimingHistoryEntry[] = [],
): string {
  const promptSnippet = buildWorkBuddyPromptSnippet(report);
  const deltaBadge = report.deltaVsPrevious
    ? (() => {
        const d = report.deltaVsPrevious;
        const cls = d.trend === 'faster' ? 'delta-fast' : d.trend === 'slower' ? 'delta-slow' : 'delta-flat';
        const arrow = d.trend === 'faster' ? '▼ 提速' : d.trend === 'slower' ? '▲ 变慢' : '● 持平';
        return `<span class="delta-pill ${cls}">${arrow} ${escapeHtml(formatMs(Math.abs(d.deltaMs)))} (${d.deltaPct > 0 ? '+' : ''}${d.deltaPct}%)</span>`;
      })()
    : '<span class="delta-pill delta-flat">首次基线</span>';

  const stackedSegments = report.phaseBreakdown
    .filter((p) => p.durationMs > 0)
    .map((p) => {
      const meta = PERF_PHASE_MAP[p.key];
      return `<div class="stack-seg" style="width:${Math.max(1.5, p.pct)}%;background:${meta.color}" title="${escapeHtml(`${p.label}: ${formatMs(p.durationMs)} (${p.pct}%)`)}"></div>`;
    })
    .join('');

  const phaseLegend = report.phaseBreakdown
    .map((p) => {
      const meta = PERF_PHASE_MAP[p.key];
      return `
        <div class="legend-item">
          <span class="legend-dot" style="background:${meta.color}"></span>
          <span class="legend-name">${escapeHtml(p.label)}</span>
          <span class="legend-val">${escapeHtml(formatMs(p.durationMs))}</span>
          <span class="legend-pct">${p.pct}%</span>
        </div>
      `;
    })
    .join('');

  const slowStepRows =
    report.slowestSteps.length > 0
      ? report.slowestSteps
          .slice(0, 10)
          .map((s, idx) => {
            const meta = PERF_PHASE_MAP[s.phase];
            const loc = s.file ? `${s.file}${s.line ? `:${s.line}` : ''}` : '-';
            const badgeCls = s.severity === 'high' ? 'badge-high' : s.severity === 'warn' ? 'badge-warn' : 'badge-ok';
            const badgeTxt = s.severity === 'high' ? '高危 ≥3s' : s.severity === 'warn' ? '偏慢 ≥1s' : '关注';
            return `
              <tr>
                <td class="mono muted">${idx + 1}</td>
                <td><span class="phase-pill" style="color:${meta.color};background:${meta.bg}">${escapeHtml(meta.label)}</span></td>
                <td>
                  <div class="step-main">${escapeHtml(s.title)}</div>
                  <div class="step-sub">${escapeHtml(s.testTitle)}</div>
                </td>
                <td class="mono muted">${escapeHtml(loc)}</td>
                <td class="mono right strong">${escapeHtml(formatMs(s.durationMs))}</td>
                <td><span class="sev-badge ${badgeCls}">${badgeTxt}</span></td>
              </tr>
            `;
          })
          .join('')
      : '<tr><td colspan="6" class="empty-cell">本次执行无超过阈值的慢步骤</td></tr>';

  const caseCards = report.cases
    .slice()
    .sort((a, b) => b.durationMs - a.durationMs)
    .map((c, idx) => {
      const statusCls =
        c.status === 'passed' ? 'st-pass' : c.status === 'skipped' ? 'st-skip' : 'st-fail';
      const phaseSum = Math.max(
        1,
        Object.values(c.phaseMs).reduce((a, b) => a + b, 0),
      );
      const miniStack = PERF_PHASES.map((meta) => {
        const ms = c.phaseMs[meta.key] || 0;
        if (ms <= 0) return '';
        const pct = (ms / phaseSum) * 100;
        return `<span style="width:${pct.toFixed(1)}%;background:${meta.color}" title="${escapeHtml(`${meta.label}: ${formatMs(ms)} (${pct.toFixed(1)}%)`)}"></span>`;
      }).join('');
      const annHtml =
        c.annotations.length > 0
          ? `<div class="ann-list">${c.annotations
              .map(
                (a) =>
                  `<span class="ann-chip"><b>${escapeHtml(a.type)}</b>${a.description ? `: ${escapeHtml(a.description)}` : ''}</span>`,
              )
              .join('')}</div>`
          : '';
      const wfHtml =
        c.steps.length > 0
          ? renderStepRowsHtml(c.steps, Math.max(1, c.durationMs))
          : '<div class="empty-hint">该用例无详细子步骤记录</div>';
      const slowFlag = c.durationMs >= 10_000 ? 'slow' : 'normal';
      return `
        <details class="case-card" data-status="${escapeHtml(c.status)}" data-slow="${slowFlag}" data-title="${escapeHtml(c.title.toLowerCase())}" ${idx === 0 ? 'open' : ''}>
          <summary class="case-summary">
            <span class="status-dot ${statusCls}">${escapeHtml(c.status.toUpperCase())}</span>
            <div class="case-head">
              <div class="case-title">${escapeHtml(c.title)}</div>
              <div class="case-meta">${escapeHtml(c.file)}${c.line ? `:${c.line}` : ''} · worker #${c.workerIndex}${c.retry > 0 ? ` · retry ${c.retry}` : ''}</div>
            </div>
            <div class="case-mini-stack" aria-label="阶段耗时占比">${miniStack}</div>
            <div class="case-dur mono">${escapeHtml(formatMs(c.durationMs))}</div>
          </summary>
          <div class="case-body">
            ${c.errorMessage ? `<div class="case-error">${escapeHtml(c.errorMessage)}</div>` : ''}
            ${annHtml}
            <div class="wf-wrap">${wfHtml}</div>
          </div>
        </details>
      `;
    })
    .join('');

  const signalsHtml = report.quickSignals
    .map((s) => `<li>${escapeHtml(s)}</li>`)
    .join('');

  const topCase = report.slowestCases[0];
  const topStep = report.slowestSteps[0];

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>UI 自动化用时面板 · ${escapeHtml(report.runId)}</title>
<style>
  :root {
    --bg: #f8fafc;
    --surface: #ffffff;
    --border: #e2e8f0;
    --ink: #0f172a;
    --muted: #64748b;
    --accent: #2563eb;
    --high: #dc2626;
    --warn: #d97706;
    --ok: #16a34a;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    background: var(--bg);
    color: var(--ink);
    line-height: 1.5;
    font-size: 13px;
  }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .muted { color: var(--muted); }
  .right { text-align: right; }
  .strong { font-weight: 700; }
  .wrap { max-width: 1240px; margin: 0 auto; padding: 20px 20px 48px; }
  header.hero {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
    background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 18px 20px;
    margin-bottom: 16px;
  }
  .hero h1 { margin: 0; font-size: 19px; letter-spacing: -0.01em; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .hero-meta { margin-top: 4px; color: var(--muted); font-size: 12px; display: flex; gap: 12px; flex-wrap: wrap; }
  .delta-pill { font-size: 12px; font-weight: 600; padding: 3px 10px; border-radius: 999px; }
  .delta-fast { background: #dcfce7; color: #15803d; }
  .delta-slow { background: #fee2e2; color: #b91c1c; }
  .delta-flat { background: #f1f5f9; color: #475569; }
  .btn-copy {
    border: 1px solid #0f172a; background: #0f172a; color: #fff; padding: 8px 14px; border-radius: 8px;
    font-size: 12px; font-weight: 600; cursor: pointer;
  }
  .btn-copy:hover { opacity: 0.9; }
  .kpi-grid { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 12px; margin-bottom: 16px; }
  @media (max-width: 960px) { .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  .kpi {
    background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px;
  }
  .kpi-label { font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
  .kpi-val { font-size: 22px; font-weight: 700; margin-top: 4px; }
  .kpi-sub { font-size: 11px; color: var(--muted); margin-top: 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .grid-2 { display: grid; grid-template-columns: 1.15fr 1fr; gap: 16px; margin-bottom: 16px; }
  @media (max-width: 960px) { .grid-2 { grid-template-columns: 1fr; } }
  .card {
    background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 16px 18px;
    margin-bottom: 16px;
  }
  .grid-2 .card { margin-bottom: 0; }
  .card h2 { margin: 0 0 12px; font-size: 14px; font-weight: 700; display: flex; align-items: center; justify-content: space-between; }
  .stack-bar { height: 18px; border-radius: 8px; overflow: hidden; display: flex; background: #f1f5f9; gap: 1px; margin-bottom: 12px; }
  .stack-seg { height: 100%; }
  .legend-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 14px; }
  .legend-item { display: flex; align-items: center; gap: 6px; font-size: 12px; }
  .legend-dot { width: 9px; height: 9px; border-radius: 3px; flex-shrink: 0; }
  .legend-name { flex: 1; color: var(--ink); }
  .legend-val { font-family: ui-monospace, monospace; font-weight: 600; }
  .legend-pct { color: var(--muted); width: 42px; text-align: right; font-family: ui-monospace, monospace; }
  .signals { margin: 12px 0 0; padding: 10px 14px 10px 28px; background: #fffbeb; border: 1px solid #fde68a; border-radius: 8px; color: #92400e; font-size: 12px; }
  .signals li { margin: 3px 0; }
  .trend-svg { width: 100%; height: auto; display: block; }
  .empty-hint { color: var(--muted); padding: 14px 0; font-size: 12px; }
  table.hot { width: 100%; border-collapse: collapse; font-size: 12px; }
  table.hot th { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); color: var(--muted); font-weight: 600; background: #f8fafc; }
  table.hot td { padding: 8px 10px; border-bottom: 1px solid #f1f5f9; vertical-align: middle; }
  .step-main { font-weight: 600; color: var(--ink); }
  .step-sub { font-size: 11px; color: var(--muted); }
  .phase-pill { display: inline-block; font-size: 11px; font-weight: 600; padding: 1px 7px; border-radius: 999px; white-space: nowrap; }
  .sev-badge { display: inline-block; font-size: 11px; font-weight: 600; padding: 2px 7px; border-radius: 6px; }
  .badge-high { background: #fee2e2; color: #b91c1c; }
  .badge-warn { background: #fef3c7; color: #b45309; }
  .badge-ok { background: #f1f5f9; color: #475569; }
  .empty-cell { text-align: center; color: var(--muted); padding: 20px !important; }
  .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 12px; }
  .filter-btn {
    border: 1px solid var(--border); background: var(--surface); color: var(--ink); padding: 5px 11px;
    border-radius: 7px; font-size: 12px; cursor: pointer;
  }
  .filter-btn.active { background: #0f172a; color: #fff; border-color: #0f172a; }
  .search-input {
    margin-left: auto; border: 1px solid var(--border); border-radius: 7px; padding: 5px 10px; font-size: 12px; width: 220px;
  }
  .case-card { border: 1px solid var(--border); border-radius: 10px; margin-bottom: 10px; background: var(--surface); overflow: hidden; }
  .case-summary {
    list-style: none; cursor: pointer; display: grid; grid-template-columns: 74px 1fr 180px 84px; gap: 12px;
    align-items: center; padding: 11px 14px; background: #fcfdff;
  }
  .case-summary::-webkit-details-marker { display: none; }
  .status-dot { text-align: center; font-size: 11px; font-weight: 700; padding: 2px 6px; border-radius: 6px; }
  .st-pass { background: #dcfce7; color: #15803d; }
  .st-fail { background: #fee2e2; color: #b91c1c; }
  .st-skip { background: #f1f5f9; color: #475569; }
  .case-title { font-weight: 600; font-size: 13px; }
  .case-meta { font-size: 11px; color: var(--muted); }
  .case-mini-stack { height: 10px; border-radius: 5px; overflow: hidden; display: flex; background: #f1f5f9; }
  .case-dur { text-align: right; font-weight: 700; font-size: 13px; }
  .case-body { padding: 10px 14px 14px; border-top: 1px solid var(--border); }
  .case-error { background: #fef2f2; border: 1px solid #fecaca; color: #991b1b; padding: 8px 10px; border-radius: 6px; margin-bottom: 10px; font-family: ui-monospace, monospace; font-size: 11px; }
  .ann-list { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
  .ann-chip { background: #f1f5f9; color: #334155; font-size: 11px; padding: 2px 8px; border-radius: 6px; }
  .wf-wrap { display: flex; flex-direction: column; gap: 4px; }
  .wf-row { display: grid; grid-template-columns: 1fr 220px 72px; gap: 10px; align-items: center; padding: 4px 6px; border-radius: 6px; font-size: 12px; }
  .wf-row:hover { background: #f8fafc; }
  .wf-row.sev-high { background: #fff5f5; }
  .wf-row.sev-warn { background: #fffdf0; }
  .wf-title { display: flex; align-items: center; gap: 6px; min-width: 0; overflow: hidden; }
  .wf-indent { display: inline-block; width: calc(var(--depth, 0) * 14px); flex-shrink: 0; }
  .wf-name { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .wf-loc { font-family: ui-monospace, monospace; font-size: 11px; color: var(--muted); white-space: nowrap; }
  .wf-err { font-size: 11px; color: var(--high); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .wf-track { position: relative; height: 10px; background: #eef2f7; border-radius: 5px; overflow: hidden; }
  .wf-bar { position: absolute; top: 0; bottom: 0; border-radius: 5px; opacity: 0.88; }
  .wf-ms { text-align: right; font-family: ui-monospace, monospace; font-weight: 600; font-size: 11px; }
  @media (max-width: 820px) {
    .case-summary { grid-template-columns: 68px 1fr 74px; }
    .case-mini-stack { display: none; }
    .wf-row { grid-template-columns: 1fr 68px; }
    .wf-track { display: none; }
  }
</style>
</head>
<body>
<div class="wrap">
  <header class="hero">
    <div>
      <h1>UI 自动化性能用时面板 ${deltaBadge}</h1>
      <div class="hero-meta">
        <span>Run ID: <b class="mono">${escapeHtml(report.runId)}</b></span>
        <span>时间: ${escapeHtml(report.timestamp.replace('T', ' ').slice(0, 19))}</span>
        <span>模式: <b class="mono">${escapeHtml(report.mode)}</b></span>
        <span>并行度: <b class="mono">workers=${report.workers}</b></span>
      </div>
    </div>
    <button class="btn-copy" id="copyBtn" type="button">复制 WorkBuddy 诊断摘要</button>
  </header>

  <section class="kpi-grid">
    <div class="kpi">
      <div class="kpi-label">总墙钟耗时</div>
      <div class="kpi-val mono">${escapeHtml(formatMs(report.totalDurationMs))}</div>
      <div class="kpi-sub">用例累计 ${escapeHtml(formatMs(report.caseSumMs))} · 均值 ${escapeHtml(formatMs(report.summary.avgCaseMs))}</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">用例执行概况</div>
      <div class="kpi-val mono">${report.summary.passed}/${report.summary.total}</div>
      <div class="kpi-sub">失败 ${report.summary.failed} · 跳过 ${report.summary.skipped} · P90 ${escapeHtml(formatMs(report.summary.p90CaseMs))}</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">最慢用例</div>
      <div class="kpi-val mono">${topCase ? escapeHtml(formatMs(topCase.durationMs)) : '-'}</div>
      <div class="kpi-sub" title="${topCase ? escapeHtml(topCase.title) : ''}">${topCase ? escapeHtml(topCase.title) : '无'}</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">最慢步骤</div>
      <div class="kpi-val mono">${topStep ? escapeHtml(formatMs(topStep.durationMs)) : '-'}</div>
      <div class="kpi-sub" title="${topStep ? escapeHtml(topStep.title) : ''}">${topStep ? escapeHtml(topStep.title) : '无慢步骤'}</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">慢步骤预警</div>
      <div class="kpi-val mono" style="color:${report.summary.highSlowStepCount > 0 ? 'var(--high)' : 'var(--ok)'}">${report.summary.highSlowStepCount} / ${report.summary.warnSlowStepCount}</div>
      <div class="kpi-sub">高危 ≥3s / 偏慢 ≥1s</div>
    </div>
  </section>

  <section class="grid-2">
    <div class="card">
      <h2>6 阶段耗时占比（去重自耗时）</h2>
      <div class="stack-bar">${stackedSegments}</div>
      <div class="legend-grid">${phaseLegend}</div>
      <ul class="signals">${signalsHtml}</ul>
    </div>
    <div class="card">
      <h2>历史运行趋势对比（最近 ${Math.min(16, history.length)} 次）</h2>
      ${renderHistorySvg(history)}
    </div>
  </section>

  <section class="card">
    <h2>Top 慢步骤热点（按耗时降序）</h2>
    <table class="hot">
      <thead>
        <tr>
          <th style="width:42px">#</th>
          <th style="width:104px">阶段</th>
          <th>步骤与所属用例</th>
          <th style="width:210px">源码位置</th>
          <th style="width:90px" class="right">耗时</th>
          <th style="width:92px">级别</th>
        </tr>
      </thead>
      <tbody>${slowStepRows}</tbody>
    </table>
  </section>

  <section class="card">
    <h2>逐用例步骤耗时瀑布流（共 ${report.cases.length} 条）</h2>
    <div class="toolbar">
      <button class="filter-btn active" data-filter="all" type="button">全部</button>
      <button class="filter-btn" data-filter="slow" type="button">仅慢用例 (≥10s)</button>
      <button class="filter-btn" data-filter="failed" type="button">仅失败</button>
      <input class="search-input" id="searchCase" type="search" placeholder="按用例名称筛选..." />
    </div>
    <div id="caseList">${caseCards}</div>
  </section>
</div>
<script id="wbSnippet" type="application/json">${JSON.stringify(promptSnippet).replace(/</g, '\\u003c')}</script>
<script>
(function(){
  var btn = document.getElementById('copyBtn');
  var snippet = JSON.parse(document.getElementById('wbSnippet').textContent || '""');
  btn.addEventListener('click', function(){
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(snippet).then(function(){
        btn.textContent = '已复制，可贴入 WorkBuddy 诊断';
        setTimeout(function(){ btn.textContent = '复制 WorkBuddy 诊断摘要'; }, 2200);
      });
    } else {
      window.prompt('复制以下摘要到 WorkBuddy：', snippet);
    }
  });
  var activeFilter = 'all';
  var searchEl = document.getElementById('searchCase');
  var cards = Array.prototype.slice.call(document.querySelectorAll('.case-card'));
  function applyFilters(){
    var kw = (searchEl.value || '').trim().toLowerCase();
    cards.forEach(function(el){
      var st = el.getAttribute('data-status') || '';
      var slow = el.getAttribute('data-slow') || '';
      var title = el.getAttribute('data-title') || '';
      var okFilter = activeFilter === 'all' || (activeFilter === 'slow' && slow === 'slow') || (activeFilter === 'failed' && st !== 'passed' && st !== 'skipped');
      var okKw = !kw || title.indexOf(kw) !== -1;
      el.style.display = (okFilter && okKw) ? '' : 'none';
    });
  }
  document.querySelectorAll('.filter-btn').forEach(function(b){
    b.addEventListener('click', function(){
      document.querySelectorAll('.filter-btn').forEach(function(x){ x.classList.remove('active'); });
      b.classList.add('active');
      activeFilter = b.getAttribute('data-filter') || 'all';
      applyFilters();
    });
  });
  searchEl.addEventListener('input', applyFilters);
})();
</script>
</body>
</html>`;
}

function readHistory(historyFile: string): TimingHistoryEntry[] {
  if (!fs.existsSync(historyFile)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
    return Array.isArray(raw) ? (raw as TimingHistoryEntry[]) : [];
  } catch {
    return [];
  }
}

function writeFileSafe(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

export class TimingPanelReporter {
  private readonly options: TimingReporterOptions;
  private baseDir: string;
  private workers = 1;
  private runStartMs = 0;
  private cases: TimingCaseRecord[] = [];

  constructor(options: TimingReporterOptions = {}) {
    this.options = options;
    this.baseDir = path.resolve(options.baseDir || process.cwd());
  }

  onBegin(config: PwFullConfigLike): void {
    this.runStartMs = Date.now();
    this.cases = [];
    if (config?.rootDir && !this.options.baseDir) {
      // rootDir 通常为 poc-framework/tests，取其上级作为 poc-framework 根
      this.baseDir = path.basename(config.rootDir) === 'tests' ? path.dirname(config.rootDir) : config.rootDir;
    }
    this.workers = Math.max(1, Number(config?.workers || 1));
  }

  onTestEnd(test: PwTestCaseLike, result: PwTestResultLike): void {
    const relFile = normalizeRelFile(test.location?.file, this.baseDir) || 'unknown.spec.ts';
    const testStartMs =
      result.startTime instanceof Date ? result.startTime.getTime() : Math.max(this.runStartMs, Date.now() - (result.duration || 0));
    const slowThreshold = this.options.slowStepThresholdMs ?? 500;

    const extracted = extractStepTimings(result.steps, {
      baseDir: this.baseDir,
      testStartMs,
      testTitle: test.title,
      testFile: relFile,
      slowStepThresholdMs: slowThreshold,
    });

    const durationMs = Math.max(0, Math.round(Number(result.duration) || 0));
    const attributedMs = Object.values(extracted.phaseMs).reduce((a, b) => a + b, 0);
    if (durationMs > attributedMs) {
      extracted.phaseMs.other += durationMs - attributedMs;
    }

    const rawErr =
      result.error?.message ||
      (Array.isArray(result.errors) && result.errors[0]?.message) ||
      undefined;
    const errorMessage = rawErr ? stripAnsi(rawErr).split(/\r?\n/).slice(0, 3).join(' | ').slice(0, 260) : undefined;

    this.cases.push({
      id: test.id || `${relFile}::${test.title}`,
      title: test.title,
      file: relFile,
      line: test.location?.line,
      status: result.status || 'unknown',
      durationMs,
      retry: Number(result.retry || 0),
      workerIndex: Number(result.workerIndex || 0),
      phaseMs: extracted.phaseMs,
      annotations: Array.isArray(test.annotations) ? test.annotations : [],
      ...(errorMessage ? { errorMessage } : {}),
      steps: extracted.nodes,
    });
  }

  onEnd(result: PwFullResultLike): void {
    const totalDurationMs =
      typeof result?.duration === 'number' && result.duration >= 0
        ? result.duration
        : Math.max(0, Date.now() - this.runStartMs);

    const jsonAbs = path.resolve(this.baseDir, this.options.jsonOutputPath || 'test-results/perf-timing.json');
    const historyAbs = path.resolve(this.baseDir, this.options.historyPath || 'test-results/timing-history.json');
    const htmlAbs = path.resolve(this.baseDir, this.options.htmlOutputPath || 'timing-report/index.html');
    const maxHistory = Math.max(2, this.options.maxHistoryEntries ?? 20);

    const prevHistory = readHistory(historyAbs);
    const report = buildTimingReport({
      cases: this.cases,
      totalDurationMs,
      status: result?.status || 'finished',
      workers: this.workers,
      history: prevHistory,
      slowStepThresholdMs: this.options.slowStepThresholdMs ?? 500,
    });

    const nextHistory = [...prevHistory, toHistoryEntry(report)].slice(-maxHistory);
    const html = renderTimingPanelHtml(report, nextHistory);

    writeFileSafe(jsonAbs, JSON.stringify(report, null, 2));
    writeFileSafe(historyAbs, JSON.stringify(nextHistory, null, 2));
    writeFileSafe(htmlAbs, html);

    if (this.options.printConsoleSummary !== false) {
      console.log(
        formatConsoleTimingSummary(report, {
          htmlPath: htmlAbs,
          jsonPath: jsonAbs,
        }),
      );
    }
  }
}

export default TimingPanelReporter;
