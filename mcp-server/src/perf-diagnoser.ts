/**
 * 5 维只读性能瓶颈诊断器（diagnose_test_perf 工具核心）
 *
 * 对标 workbuddy/skills/web-e2e-perf-diagnose/causes.md（C1.1~C5.2）：
 *   - 严格只读（readonlyMode: true），绝不修改任何代码或配置文件
 *   - 同步核查 playwright.config、任务执行耗时/轮询指标、目标 spec 静态反模式（含精确行号）
 *   - 按收益排序输出编号建议，等待人工点名后再单项优化复测
 */
import fs from 'node:fs';
import path from 'node:path';
import type {
  DiagnosePerfResult,
  PerfAntiPatternHit,
  PerfRecommendation,
  PerfStageTiming,
  PerfTimingHistoryPoint,
  PerfTimingSnapshotView,
  TestJobRecord,
} from './types.ts';
import { DEFAULT_SPEC_ROOTS, resolveSafeSpecPath } from './guardrails.ts';

export interface DiagnosePerfInput {
  workspaceRoot: string;
  job?: TestJobRecord | null;
  specPath?: string;
  /** 可选显式指定 perf-timing.json 路径（缺省自动探测 poc-framework/test-results/perf-timing.json） */
  timingJsonPath?: string;
}

interface ExternalPerfTimingSnapshot {
  runId?: string;
  timestamp?: string;
  mode?: string;
  workers?: number;
  totalDurationMs?: number;
  caseSumMs?: number;
  summary?: {
    total?: number;
    passed?: number;
    failed?: number;
    skipped?: number;
    avgCaseMs?: number;
    p90CaseMs?: number;
    highSlowStepCount?: number;
    warnSlowStepCount?: number;
  };
  phaseBreakdown?: Array<{ key: string; label: string; durationMs: number; pct: number }>;
  deltaVsPrevious?: {
    previousRunId?: string;
    previousTimestamp?: string;
    previousTotalDurationMs?: number;
    deltaMs: number;
    deltaPct: number;
    trend: string;
  } | null;
  slowestCases?: Array<{
    title: string;
    file: string;
    status?: string;
    durationMs: number;
    topPhase: string;
    topPhaseMs: number;
  }>;
  slowestSteps?: Array<{
    testTitle: string;
    title: string;
    phase: string;
    durationMs: number;
    selfDurationMs?: number;
    file?: string;
    line?: number;
    severity?: string;
  }>;
  quickSignals?: string[];
}

/** 探测最新步骤级用时 HTML 报告绝对路径（供 Web 调度壳只读托管） */
export function resolveTimingReportHtmlPath(workspaceRoot: string): string | null {
  const candidates = [
    path.join(workspaceRoot, 'poc-framework/timing-report/index.html'),
    path.join(workspaceRoot, 'timing-report/index.html'),
  ];
  for (const abs of candidates) {
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return abs;
  }
  return null;
}

/** 加载步骤级用时面板快照 + 历史趋势（供 Web 调度壳面板 3 与 diagnose_test_perf 共享） */
export function loadPerfTimingView(
  workspaceRoot: string,
  explicitPath?: string,
): PerfTimingSnapshotView | null {
  const snap = loadPerfTimingSnapshot(workspaceRoot, explicitPath);
  if (!snap) return null;

  const baseDir = path.dirname(path.resolve(workspaceRoot, snap.fileRel));
  const historyAbs = path.join(baseDir, 'timing-history.json');
  let history: PerfTimingHistoryPoint[] = [];
  if (fs.existsSync(historyAbs) && fs.statSync(historyAbs).isFile()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(historyAbs, 'utf8'));
      if (Array.isArray(parsed)) {
        history = parsed.slice(-15).map((h: Record<string, unknown>) => ({
          runId: String(h.runId || ''),
          timestamp: String(h.timestamp || ''),
          mode: String(h.mode || 'unknown'),
          workers: Number(h.workers || 1),
          totalDurationMs: Number(h.totalDurationMs || 0),
          passed: Number(h.passed || 0),
          failed: Number(h.failed || 0),
          skipped: Number(h.skipped || 0),
        }));
      }
    } catch {
      history = [];
    }
  }

  const htmlAbs = resolveTimingReportHtmlPath(workspaceRoot);
  const d = snap.data;
  const sum = d.summary || {};

  return {
    sourceFile: snap.fileRel,
    runId: String(d.runId || 'latest'),
    timestamp: String(d.timestamp || ''),
    mode: String(d.mode || 'unknown'),
    workers: Number(d.workers || 1),
    totalDurationMs: Number(d.totalDurationMs || 0),
    caseSumMs: Number(d.caseSumMs || 0),
    summary: {
      total: Number(sum.total || 0),
      passed: Number(sum.passed || 0),
      failed: Number(sum.failed || 0),
      skipped: Number(sum.skipped || 0),
      avgCaseMs: Number(sum.avgCaseMs || 0),
      p90CaseMs: Number(sum.p90CaseMs || 0),
      highSlowStepCount: Number(sum.highSlowStepCount || 0),
      warnSlowStepCount: Number(sum.warnSlowStepCount || 0),
    },
    phaseBreakdown: (d.phaseBreakdown || []).map((p) => ({
      key: String(p.key || 'other'),
      label: String(p.label || p.key || '其他'),
      durationMs: Number(p.durationMs || 0),
      pct: Number(p.pct || 0),
    })),
    deltaVsPrevious: d.deltaVsPrevious ?? null,
    slowestCases: (d.slowestCases || []).slice(0, 6),
    slowestSteps: (d.slowestSteps || []).slice(0, 10),
    quickSignals: (d.quickSignals || []).slice(0, 6),
    historyCount: history.length,
    history,
    htmlReportAvailable: Boolean(htmlAbs),
    htmlReportRelPath: htmlAbs ? path.relative(workspaceRoot, htmlAbs).replace(/\\/g, '/') : null,
  };
}

function loadPerfTimingSnapshot(
  workspaceRoot: string,
  explicitPath?: string,
): { fileRel: string; data: ExternalPerfTimingSnapshot } | null {
  const candidates = explicitPath
    ? [path.isAbsolute(explicitPath) ? explicitPath : path.resolve(workspaceRoot, explicitPath)]
    : [
        path.join(workspaceRoot, 'poc-framework/test-results/perf-timing.json'),
        path.join(workspaceRoot, 'test-results/perf-timing.json'),
      ];
  for (const abs of candidates) {
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(abs, 'utf8')) as ExternalPerfTimingSnapshot;
      if (parsed && typeof parsed === 'object') {
        return {
          fileRel: path.relative(workspaceRoot, abs).replace(/\\/g, '/'),
          data: parsed,
        };
      }
    } catch {
      // ignore corrupted snapshot
    }
  }
  return null;
}

interface PatternRule {
  code: string;
  dimension: PerfStageTiming['dimension'];
  causeRef: string;
  re: RegExp;
  title: string;
  changePlan: string;
  estimatedSavings: string;
  risk: string;
}

const ANTI_PATTERN_RULES: PatternRule[] = [
  {
    code: 'FIXED_WAIT_TIMEOUT',
    dimension: 'script_wait_seed',
    causeRef: 'C2.2',
    re: /\bwaitForTimeout\s*\(\s*(\d[\d_]*)\s*\)/,
    title: '消除固定 waitForTimeout 死等',
    changePlan: '替换为「关键控件 visible + 业务 XHR waitForResponse」联合条件等待，命中即放行',
    estimatedSavings: '单处省 1~5s，并降低微前端偶发竞态超时',
    risk: '低（需确认监听先于点击挂载，防 NO_API）',
  },
  {
    code: 'NETWORKIDLE_WAIT',
    dimension: 'script_wait_seed',
    causeRef: 'C2.2',
    re: /waitForLoadState\s*\(\s*['"]networkidle['"]\s*\)/,
    title: '移除 waitForLoadState("networkidle")',
    changePlan: '改为等待目标业务 XHR（waitForResponse）或微前端关键按钮可见，避免被全局心跳轮询拖死',
    estimatedSavings: '单次省 3~15s',
    risk: '低',
  },
  {
    code: 'LARGE_SETTLE_MS',
    dimension: 'browser_microapp',
    causeRef: 'C1.2',
    re: /settleMs\s*:\s*(\d[\d_]*)/,
    title: '压缩过大的固定 settleMs 延迟',
    changePlan: '通过 pageObj.open(route, { readyButtonRe }) 联合等待替代 >=800ms 固定 settleMs',
    estimatedSavings: '每次进页省 0.8~2s',
    risk: '低',
  },
  {
    code: 'RAW_TRACE_VIDEO_ON',
    dimension: 'io_report_config',
    causeRef: 'C3.1',
    re: /\b(?:trace|video)\s*:\s*['"]on['"]/,
    title: '将常开 trace/video 改为失败保留',
    changePlan: '在 playwright.config 中改为 trace: "retain-on-failure"、video: "off"',
    estimatedSavings: '减少 10%~25% 磁盘 IO 耗时，消除沙箱 EPERM 复制噪声',
    risk: '极低（失败时仍保留完整 Trace）',
  },
  {
    code: 'EXCESSIVE_GLOBAL_TIMEOUT',
    dimension: 'io_report_config',
    causeRef: 'C3.2',
    re: /\btimeout\s*:\s*(\d[\d_]*)/,
    title: '收缩过长的全局测试超时',
    changePlan: '将超过 120s 的全局 timeout 拆分为业务用例 60~90s、setup 90s，实现异常早停',
    estimatedSavings: '失败路径减少 60~90s 空耗',
    risk: '低（冷登录首屏需保留 >=20s 子 frame 探测窗口）',
  },
  {
    code: 'MIDSCENE_HIGH_RETRY_OR_AIACT',
    dimension: 'visual_midscene',
    causeRef: 'C5.2',
    re: /\b(?:aiAct|aiInput|aiAssert)\s*\(/,
    title: '收敛违规或高耗时视觉写/断言调用',
    changePlan: '禁用 aiAct/aiInput/aiAssert，改为 Playwright 确定性操作 + 仅在 Canvas/图标处用带 cache 的 visualLocateClick',
    estimatedSavings: '单步省 2~13s 模型耗时并消除 ADR-07 假绿风险',
    risk: '低',
  },
];

function scanFileAntiPatterns(absPath: string, workspaceRoot: string): PerfAntiPatternHit[] {
  if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) return [];
  const rel = path.relative(workspaceRoot, absPath).replace(/\\/g, '/');
  const lines = fs.readFileSync(absPath, 'utf8').split(/\r?\n/);
  const hits: PerfAntiPatternHit[] = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*')) continue;

    for (const rule of ANTI_PATTERN_RULES) {
      const m = trimmed.match(rule.re);
      if (!m) continue;
      // 对数值阈值做精准过滤，避免误报合理小值
      if (rule.code === 'FIXED_WAIT_TIMEOUT') {
        const ms = Number(m[1].replace(/_/g, ''));
        if (!Number.isFinite(ms) || ms < 500) continue;
      }
      if (rule.code === 'LARGE_SETTLE_MS') {
        const ms = Number(m[1].replace(/_/g, ''));
        if (!Number.isFinite(ms) || ms < 800) continue;
      }
      if (rule.code === 'EXCESSIVE_GLOBAL_TIMEOUT') {
        const ms = Number(m[1].replace(/_/g, ''));
        if (!Number.isFinite(ms) || ms <= 120_000) continue;
      }

      hits.push({
        code: rule.code,
        dimension: rule.dimension,
        file: rel,
        line: i + 1,
        snippet: trimmed.slice(0, 140),
        causeRef: rule.causeRef,
      });
    }
  }
  return hits;
}

export function diagnoseTestPerf(input: DiagnosePerfInput): DiagnosePerfResult {
  const workspaceRoot = path.resolve(input.workspaceRoot);
  const job = input.job ?? null;
  const filesToScan = new Set<string>();

  // 1) 配置基线（只读）
  for (const cfgRel of [
    'poc-framework/playwright.config.ts',
    'reusable-kit/examples/playwright.config.mjs',
  ]) {
    const abs = path.join(workspaceRoot, cfgRel);
    if (fs.existsSync(abs)) filesToScan.add(abs);
  }

  // 2) 目标 Spec（优先显式传入，其次任务关联 spec）
  let targetLabel = job ? `job:${job.jobId} (${job.suiteOrSpec})` : 'workspace-config';
  if (input.specPath) {
    const check = resolveSafeSpecPath(input.specPath, workspaceRoot, DEFAULT_SPEC_ROOTS);
    if (check.ok && check.absolutePath) {
      filesToScan.add(check.absolutePath);
      targetLabel = check.relativePath || input.specPath;
    }
  } else if (job?.resolvedSpecPath && fs.existsSync(job.resolvedSpecPath)) {
    filesToScan.add(job.resolvedSpecPath);
  }

  const antiPatterns: PerfAntiPatternHit[] = [];
  for (const f of filesToScan) {
    antiPatterns.push(...scanFileAntiPatterns(f, workspaceRoot));
  }

  // 3) 5 维耗时与可观测性拆解（自动融合 poc-framework/test-results/perf-timing.json 步骤级采样）
  const timingSnap = loadPerfTimingSnapshot(workspaceRoot, input.timingJsonPath);
  const stageTimings: PerfStageTiming[] = [];
  const recommendations: PerfRecommendation[] = [];
  const evidenceExcerpts: string[] = [];

  const execMs = job?.durationBreakdown.executionMs ?? timingSnap?.data.totalDurationMs ?? 0;
  const slowest =
    job?.durationBreakdown.slowestCases[0] ??
    (timingSnap?.data.slowestCases?.[0]
      ? {
          title: timingSnap.data.slowestCases[0].title,
          durationMs: timingSnap.data.slowestCases[0].durationMs,
        }
      : undefined);

  const phaseMap = new Map<string, { label: string; durationMs: number; pct: number }>();
  for (const p of timingSnap?.data.phaseBreakdown || []) {
    phaseMap.set(p.key, { label: p.label, durationMs: p.durationMs, pct: p.pct });
  }
  const authNavMs = (phaseMap.get('auth_setup')?.durationMs ?? 0) + (phaseMap.get('navigation')?.durationMs ?? 0);
  const topStep = timingSnap?.data.slowestSteps?.[0];

  if (timingSnap) {
    const delta = timingSnap.data.deltaVsPrevious;
    const deltaStr = delta
      ? `，较上次 ${delta.deltaMs <= 0 ? '' : '+'}${(delta.deltaMs / 1000).toFixed(2)}s (${delta.deltaPct > 0 ? '+' : ''}${delta.deltaPct}%)`
      : '';
    evidenceExcerpts.push(
      `${timingSnap.fileRel} [${timingSnap.data.runId || 'latest'}] 总墙钟 ${(execMs / 1000).toFixed(2)}s${deltaStr}`,
    );
    for (const s of (timingSnap.data.slowestSteps || []).slice(0, 4)) {
      const loc = s.file ? ` @ ${s.file}${s.line ? `:${s.line}` : ''}` : '';
      evidenceExcerpts.push(`慢步骤 ${(s.durationMs / 1000).toFixed(2)}s [${s.phase}] ${s.title}${loc}`);
    }
  }

  stageTimings.push({
    dimension: 'browser_microapp',
    label: '维度 1：浏览器登录态与微前端挂载',
    observedValue: job
      ? `总执行 ${(execMs / 1000).toFixed(1)}s，CDP=${job.cdpUrl ? '已启用' : '未启用'}，injectAuth=${job.injectAuth}`
      : timingSnap
        ? `步骤采样总墙钟 ${(execMs / 1000).toFixed(1)}s（mode=${timingSnap.data.mode || 'unknown'}，登录+进页 ${(authNavMs / 1000).toFixed(1)}s）`
        : '静态扫描模式（无运行期任务采样）',
    severity: execMs > 25_000 || authNavMs > 8_000 ? 'high' : execMs > 15_000 || authNavMs > 4_000 ? 'warn' : 'ok',
  });

  const scriptHits = antiPatterns.filter((h) => h.dimension === 'script_wait_seed');
  stageTimings.push({
    dimension: 'script_wait_seed',
    label: '维度 2：Playwright 脚本等待与前置造数',
    observedValue: slowest
      ? `最慢用例 "${slowest.title}" 耗 ${(slowest.durationMs / 1000).toFixed(1)}s${topStep ? `，最慢步骤 "${topStep.title}" ${(topStep.durationMs / 1000).toFixed(2)}s` : ''}；静态反模式命中 ${scriptHits.length} 处`
      : `静态反模式命中 ${scriptHits.length} 处`,
    severity:
      scriptHits.length > 0 || (slowest && slowest.durationMs > 20_000) || (topStep && topStep.durationMs >= 3_000)
        ? 'high'
        : 'ok',
  });

  const ioHits = antiPatterns.filter((h) => h.dimension === 'io_report_config');
  stageTimings.push({
    dimension: 'io_report_config',
    label: '维度 3：IO / Trace / 并发配置',
    observedValue: job
      ? `workers=${job.workers}, repeat=${job.repeat}；配置反模式 ${ioHits.length} 处`
      : `配置反模式 ${ioHits.length} 处`,
    severity: ioHits.length > 0 ? 'warn' : 'ok',
  });

  const fastPolls = job?.fastPollCount ?? 0;
  stageTimings.push({
    dimension: 'ai_polling',
    label: '维度 4：AI 调用与异步任务轮询',
    observedValue: job
      ? `pollCount=${job.pollCount}, fastPollCount=${fastPolls}`
      : '待采集（建议全程使用 get_test_job_result wait_seconds=20）',
    severity: fastPolls >= 3 ? 'high' : fastPolls > 0 ? 'warn' : 'ok',
  });

  const visualHits = antiPatterns.filter((h) => h.dimension === 'visual_midscene');
  const visualAnns = (job?.cases || []).flatMap((c) =>
    c.annotations.filter((a) => a.type === 'VISUAL_METRICS'),
  );
  stageTimings.push({
    dimension: 'visual_midscene',
    label: '维度 5：Midscene 视觉步与缓存命中',
    observedValue:
      visualAnns.length > 0
        ? visualAnns.map((a) => a.description || '').join(' | ')
        : visualHits.length > 0
          ? `发现 ${visualHits.length} 处违规视觉调用`
          : '0 视觉调用（纯确定性 0 算力回归）',
    severity: visualHits.length > 0 ? 'high' : 'ok',
  });

  // 4) 按收益汇总建议（去重同类规则）
  const seenCodes = new Set<string>();
  for (const hit of antiPatterns) {
    evidenceExcerpts.push(`${hit.file}:${hit.line} [${hit.causeRef}/${hit.code}] ${hit.snippet}`);
    if (seenCodes.has(hit.code)) continue;
    seenCodes.add(hit.code);
    const rule = ANTI_PATTERN_RULES.find((r) => r.code === hit.code);
    if (!rule) continue;
    recommendations.push({
      rank: 0,
      causeRef: rule.causeRef,
      title: rule.title,
      evidence: `${hit.file}:${hit.line}`,
      changePlan: rule.changePlan,
      estimatedSavings: rule.estimatedSavings,
      risk: rule.risk,
    });
  }

  // 任务级高收益处方（如慢用例 API Seed / 慢步骤热点 / 高频轮询 / 只读并发）
  if (topStep && topStep.durationMs >= 3_000) {
    const loc = topStep.file ? `${topStep.file}${topStep.line ? `:${topStep.line}` : ''}` : timingSnap?.fileRel || 'perf-timing.json';
    recommendations.push({
      rank: 0,
      causeRef: topStep.phase === 'auth_setup' ? 'C1.1' : topStep.phase === 'navigation' ? 'C1.2' : 'C2.2',
      title: `优先优化最高耗时步骤 "${topStep.title}"`,
      evidence: `${loc}（步骤实测 ${(topStep.durationMs / 1000).toFixed(2)}s，归属 ${topStep.phase}）`,
      changePlan:
        topStep.phase === 'auth_setup'
          ? '开启双通道登录态有效期复用（或本地调试启用 DEBUG_CDP），避免重复登录'
          : topStep.phase === 'navigation'
            ? '改用 BaseMicroPage.open(route, { readyButtonRe }) 联合等待，跳过逐级菜单与固定 settleMs'
            : '核查该步骤是否触发慢定位回退或固定等待，替换为明确语义定位 + waitForResponse 联合等待',
      estimatedSavings: `单步预计压缩 30%~60%（当前 ${(topStep.durationMs / 1000).toFixed(2)}s）`,
      risk: '低（改动后同命令复测并核对 timing-report 趋势对比）',
    });
  }
  if (slowest && slowest.durationMs >= 20_000) {
    recommendations.push({
      rank: 0,
      causeRef: 'C2.1',
      title: '将慢用例 UI 前置造数迁移为 HybridSession API Seed + 深链直达',
      evidence: `job:${job?.jobId} 最慢用例 "${slowest.title}" (${(slowest.durationMs / 1000).toFixed(1)}s)`,
      changePlan: '使用 HybridSession 同权接口造草稿 + SeedLedger 逆序清理，结合 open(route, { readyButtonRe }) 跳过逐级菜单点击',
      estimatedSavings: '写操作预计压缩 40%~50%（26~30s -> 12~16s）',
      risk: '中（须严格遵守 AUTO_ 前缀与只删自建数据红线）',
    });
  }
  if (fastPolls >= 3) {
    recommendations.push({
      rank: 0,
      causeRef: 'C4.1',
      title: '切换为 Server 端长轮询消除高频空轮询风暴',
      evidence: `job:${job?.jobId} fastPollCount=${fastPolls}, pollCount=${job?.pollCount}`,
      changePlan: '调用 get_test_job_result 时保持 wait_seconds=20（上限 35），由服务端事件唤醒返回',
      estimatedSavings: '30s 任务从 10~15 次 Tool Calling 降至 1~2 次，大幅节省 35B 上下文',
      risk: '无',
    });
  }
  if (job && !job.cdpUrl && job.workers === 1 && job.summary.total >= 4) {
    recommendations.push({
      rank: 0,
      causeRef: 'C3.3',
      title: '对无数据冲突的只读列表用例开启多 worker 并行',
      evidence: `job:${job.jobId} total=${job.summary.total}, workers=1`,
      changePlan: '将只读列表集按 AUTO_w${workerIndex}_ 隔离并以 workers=3 执行',
      estimatedSavings: '批量回归墙钟时间预计缩短 50%~65%',
      risk: '低（CDP 单实例模式与同模块写操作仍保持 workers=1）',
    });
  }

  recommendations.forEach((rec, idx) => {
    rec.rank = idx + 1;
  });

  const summary =
    recommendations.length > 0
      ? `已完成只读 5 维性能体检（目标：${targetLabel}），检出 ${antiPatterns.length} 处静态反模式并整理 ${recommendations.length} 条按收益排序建议。`
      : `已完成只读 5 维性能体检（目标：${targetLabel}），当前配置与目标脚本未检出明显性能反模式。`;

  const timingView = loadPerfTimingView(workspaceRoot, input.timingJsonPath);

  return {
    readonlyMode: true,
    target: targetLabel,
    summary,
    stageTimings,
    antiPatterns,
    rankedRecommendations: recommendations,
    evidenceExcerpts: evidenceExcerpts.slice(0, 15),
    timingSnapshot: timingView,
    nextActionNotice:
      '本工具严格只读，未修改任何文件。请人工审阅编号建议并显式指定要落地的单一项（如“仅执行建议 1”），改动后用同一命令复测对比耗时。',
  };
}
