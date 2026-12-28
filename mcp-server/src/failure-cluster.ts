/**
 * P1 #4（源自 xsoway/auto-api-test-harness: receipt.py / cluster.py / agents.py）：
 *   1. 三字段验真回执增强（validateVerificationReceipt）：检测 STALE（陈旧代码回执）、UNVERIFIED（NO_API/0 断言）、MISSING_EVIDENCE；
 *   2. 快照锁定自包含失败包（FailureBundle）：绑定唯一 snapshotId，跨快照拼凑直接抛 SnapshotMismatchError；
 *   3. 失败簇指纹状态机（FailureClusterStore）：active -> flaky_watch -> quarantined -> recovered -> resolved，
 *      外加持久失败历史护栏（近 >=3 次从未 PASS 自动跳过 35B 自愈草案生成，省算力并防洗绿）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  FailureBundle,
  FailureClusterEntry,
  FailureClusterState,
  ReceiptValidationResult,
  TestCaseSummary,
  TestJobRecord,
} from './types.ts';

export class SnapshotMismatchError extends Error {
  readonly code = 'SNAPSHOT_MISMATCH';
  readonly expectedSnapshotId: string;
  readonly actualSnapshotId: string;

  constructor(expectedSnapshotId: string, actualSnapshotId: string, detail = '') {
    super(
      `[SNAPSHOT_MISMATCH] 禁止跨运行快照拼凑失败证据：期望 snapshotId="${expectedSnapshotId}"，实际 "${actualSnapshotId}"${detail ? `（${detail}）` : ''}`,
    );
    this.name = 'SnapshotMismatchError';
    this.expectedSnapshotId = expectedSnapshotId;
    this.actualSnapshotId = actualSnapshotId;
  }
}

/** 生成单次运行不可变快照 ID */
export function createSnapshotId(jobId: string, commitSha = 'unknown'): string {
  const seed = `${jobId}|${commitSha}|${Date.now()}|${Math.random().toString(36).slice(2, 8)}`;
  const hash = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 10);
  return `snap_${jobId}_${hash}`;
}

/** 归一化报错文本用于稳定聚簇指纹（消除毫秒、UUID、时间戳、动态行号噪声） */
export function normalizeErrorSignature(errorMessage: string): string {
  return String(errorMessage || 'unknown_error')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<UUID>')
    .replace(/\b\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '<TS>')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/gi, '<DUR>')
    .replace(/:\d+:\d+/g, ':<LINE>:<COL>')
    .replace(/\b\d{4,}\b/g, '<NUM>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
}

/** 计算稳定失败指纹：spec::case::verdict::normErrSig */
export function buildFailureFingerprint(input: {
  specFile: string;
  caseIdOrTitle: string;
  verdict: string;
  errorMessage?: string;
}): string {
  const spec = String(input.specFile || 'unknown.spec').replace(/\\/g, '/').trim();
  const caseKey = String(input.caseIdOrTitle || 'unknown_case').trim();
  const verdict = String(input.verdict || 'FIX_CASE').trim();
  const sig = normalizeErrorSignature(input.errorMessage || '');
  return `${spec}::${caseKey}::${verdict}::${sig}`;
}

/**
 * 验真回执增强检测器（对应 receipt.py）：
 *   1) 陈旧提交检测（STALE）：回执 endedAt 早于当前代码 commitAt 或 spec 修改时间，或 commitSha 不一致；
 *   2) 假通过/零有效验证检测（UNVERIFIED）：存在 NO_API 假绿拦截或总用例数为 0 却宣称 completed/PASS；
 *   3) 证据缺失检测（NEEDS_HUMAN_REVIEW）：存在失败用例但既无错误摘要也无可读回的报告/证据路径。
 */
export function validateVerificationReceipt(input: {
  job: Pick<
    TestJobRecord,
    'status' | 'verdict' | 'finishedAt' | 'commitSha' | 'summary' | 'cases' | 'reportPath' | 'resultsJsonPath'
  >;
  currentCommitSha?: string;
  currentCommitAt?: string;
  specMtimeMs?: number;
}): ReceiptValidationResult {
  const { job } = input;
  const reasons: string[] = [];

  // 1) STALE 陈旧回执检测
  if (
    input.currentCommitSha &&
    job.commitSha &&
    input.currentCommitSha !== 'unknown' &&
    job.commitSha !== 'unknown' &&
    input.currentCommitSha !== job.commitSha
  ) {
    reasons.push(`STALE: 回执对应提交 ${job.commitSha.slice(0, 8)} 落后于当前提交 ${input.currentCommitSha.slice(0, 8)}`);
  }

  const endedMs = job.finishedAt ? Date.parse(job.finishedAt) : NaN;
  const commitMs = input.currentCommitAt ? Date.parse(input.currentCommitAt) : NaN;
  if (Number.isFinite(endedMs) && Number.isFinite(commitMs) && endedMs < commitMs) {
    reasons.push(`STALE: 回执结束时间 (${job.finishedAt}) 早于最新代码提交时间 (${input.currentCommitAt})`);
  }
  if (Number.isFinite(endedMs) && typeof input.specMtimeMs === 'number' && Number.isFinite(input.specMtimeMs)) {
    if (endedMs + 1000 < input.specMtimeMs) {
      reasons.push('STALE: 目标测试脚本在回执生成之后已被修改，禁止采信旧结果');
    }
  }
  if (reasons.length > 0) {
    return { status: 'STALE', stale: true, reasons };
  }

  // 2) UNVERIFIED 零断言 / NO_API 假绿拦截
  if (job.summary.noApiCount > 0) {
    reasons.push(`UNVERIFIED: 存在 ${job.summary.noApiCount} 条 NO_API 假绿用例，禁止判为可信通过`);
  }
  if (job.status === 'completed' && job.summary.passed === 0 && job.summary.failed === 0) {
    reasons.push('UNVERIFIED: 任务宣称 completed 但有效通过用例数为 0（0 断言/全跳过不可作为验证回执）');
  }
  if (reasons.length > 0) {
    return { status: 'UNVERIFIED', stale: false, reasons };
  }

  // 3) MISSING_EVIDENCE 失败证据缺失检测
  const failedCases = job.cases.filter((c) => c.status !== 'passed' && c.status !== 'skipped');
  if (failedCases.length > 0) {
    const hasReport = Boolean(job.reportPath || job.resultsJsonPath);
    const missingErrCases = failedCases.filter(
      (c) => !String(c.errorMessage || '').trim() && (c.attachments || []).length === 0 && !hasReport,
    );
    if (missingErrCases.length > 0) {
      reasons.push(
        `MISSING_EVIDENCE: ${missingErrCases.length} 条失败用例既无报错摘要也无证据文件，需人工复核`,
      );
      return { status: 'NEEDS_HUMAN_REVIEW', stale: false, reasons };
    }
  }

  return { status: 'VALID', stale: false, reasons: [] };
}

/** 为指定失败用例构建快照锁定的自包含 FailureBundle */
export function buildFailureBundle(
  job: TestJobRecord,
  caseIndex: number,
  recentXhr: Array<{ method?: string; url: string; status: number; bodySummary?: string }> = [],
): FailureBundle {
  const target = job.cases[caseIndex];
  if (!target) {
    throw new Error(`buildFailureBundle 索引越界：caseIndex=${caseIndex}`);
  }
  const snapshotId = job.snapshotId || createSnapshotId(job.jobId, job.commitSha || 'unknown');
  const prev = caseIndex > 0 ? job.cases[caseIndex - 1] : undefined;
  const next = caseIndex + 1 < job.cases.length ? job.cases[caseIndex + 1] : undefined;
  const evidencePaths = [
    ...(job.reportPath ? [job.reportPath] : []),
    ...(job.resultsJsonPath ? [job.resultsJsonPath] : []),
    ...(target.attachments || []).map((a) => a.path).filter((p): p is string => Boolean(p)),
  ];

  return {
    snapshotId,
    jobId: job.jobId,
    caseId: target.caseId,
    caseTitle: target.title,
    specFile: target.file || job.suiteOrSpec,
    commitSha: job.commitSha || 'unknown',
    endedAt: job.finishedAt || new Date().toISOString(),
    status: target.status,
    verdict: target.verdict,
    noApi: target.noApi,
    errorMessage: target.errorMessage || '',
    errorStack: target.errorStack ? target.errorStack.split(/\r?\n/).slice(0, 20).join('\n') : undefined,
    locatorCandidates: target.locatorCandidates,
    recentXhr: recentXhr.slice(-5),
    adjacentCases: {
      ...(prev ? { previous: { caseId: prev.caseId, title: prev.title, status: prev.status } } : {}),
      ...(next ? { next: { caseId: next.caseId, title: next.title, status: next.status } } : {}),
    },
    evidencePaths,
  };
}

/** 校验 FailureBundle 是否严格归属于指定 snapshotId */
export function verifyBundleSnapshot(bundle: Pick<FailureBundle, 'snapshotId' | 'caseId'>, expectedSnapshotId: string): void {
  if (!expectedSnapshotId) return;
  if (bundle.snapshotId !== expectedSnapshotId) {
    throw new SnapshotMismatchError(expectedSnapshotId, bundle.snapshotId, `case=${bundle.caseId}`);
  }
}

/** 合并多个失败包证据（强制全部属于同一 snapshotId，禁止跨次运行拼凑） */
export function mergeBundleEvidence(bundles: FailureBundle[]): {
  snapshotId: string;
  caseIds: string[];
  evidencePaths: string[];
} {
  if (bundles.length === 0) {
    throw new Error('mergeBundleEvidence 需要至少 1 个 FailureBundle');
  }
  const anchor = bundles[0].snapshotId;
  const paths = new Set<string>();
  const caseIds: string[] = [];
  for (const b of bundles) {
    verifyBundleSnapshot(b, anchor);
    caseIds.push(b.caseId);
    for (const p of b.evidencePaths || []) paths.add(p);
  }
  return {
    snapshotId: anchor,
    caseIds,
    evidencePaths: [...paths],
  };
}

interface CaseHistoryRecord {
  caseKey: string;
  specFile: string;
  caseTitle: string;
  totalRuns: number;
  passCount: number;
  failCount: number;
  consecutiveFailures: number;
  consecutivePasses: number;
  lastStatus: string;
  lastFingerprint?: string;
  updatedAt: string;
}

interface PersistedClusterFile {
  version: string;
  updatedAt: string;
  clusters: Record<string, FailureClusterEntry>;
  caseHistory: Record<string, CaseHistoryRecord>;
}

/**
 * 失败簇指纹状态机 + 持久失败历史存储（零外部依赖，原子 JSON 落盘 `.mcp-runtime/failure-clusters.json`）
 *
 * 状态流转：
 *   - active -> flaky_watch（连续失败 >=3 次）
 *   - flaky_watch -> quarantined（观察期再败 >=2 次，累计连续失败 >=5 次）
 *   - active/flaky_watch/quarantined -> recovered（连续通过 >=2 次）
 *   - 任意状态 -> resolved（人工终态）
 * 持久失败护栏：
 *   - 单用例 totalRuns >= 3 且 passCount === 0（从未 PASS）→ 判定为 persistentFailure，跳过 35B 自愈。
 */
export class FailureClusterStore {
  readonly filePath: string;
  private clusters = new Map<string, FailureClusterEntry>();
  private caseHistory = new Map<string, CaseHistoryRecord>();

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
    this.load();
  }

  private makeCaseKey(specFile: string, caseIdOrTitle: string): string {
    return `${String(specFile || '').replace(/\\/g, '/')}::${String(caseIdOrTitle || '').trim()}`;
  }

  private load(): void {
    if (!fs.existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as PersistedClusterFile;
      if (parsed.clusters && typeof parsed.clusters === 'object') {
        for (const [k, v] of Object.entries(parsed.clusters)) {
          this.clusters.set(k, v);
        }
      }
      if (parsed.caseHistory && typeof parsed.caseHistory === 'object') {
        for (const [k, v] of Object.entries(parsed.caseHistory)) {
          this.caseHistory.set(k, v);
        }
      }
    } catch {
      // ignore corrupted store
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const payload: PersistedClusterFile = {
        version: '1.0',
        updatedAt: new Date().toISOString(),
        clusters: Object.fromEntries(this.clusters.entries()),
        caseHistory: Object.fromEntries(this.caseHistory.entries()),
      };
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch {
      // non-fatal persistence failure
    }
  }

  /** 记录单次任务全部用例结果并推进状态机 */
  recordJobOutcome(job: Pick<TestJobRecord, 'jobId' | 'suiteOrSpec' | 'cases'>): void {
    const now = new Date().toISOString();
    for (const c of job.cases) {
      if (c.status === 'skipped' && !c.noApi) continue;
      const spec = (c.file || job.suiteOrSpec || '').replace(/\\/g, '/');
      const caseKey = this.makeCaseKey(spec, c.title || c.caseId);
      const isPass = c.status === 'passed' && !c.noApi;

      const hist: CaseHistoryRecord = this.caseHistory.get(caseKey) || {
        caseKey,
        specFile: spec,
        caseTitle: c.title || c.caseId,
        totalRuns: 0,
        passCount: 0,
        failCount: 0,
        consecutiveFailures: 0,
        consecutivePasses: 0,
        lastStatus: c.status,
        updatedAt: now,
      };
      hist.totalRuns += 1;
      hist.lastStatus = isPass ? 'passed' : c.status;
      hist.updatedAt = now;

      if (isPass) {
        hist.passCount += 1;
        hist.consecutivePasses += 1;
        hist.consecutiveFailures = 0;
        // 同步更新关联失败簇的恢复计数
        if (hist.lastFingerprint) {
          const entry = this.clusters.get(hist.lastFingerprint);
          if (entry && entry.state !== 'resolved') {
            entry.consecutivePasses += 1;
            entry.consecutiveFailures = 0;
            entry.lastSeenAt = now;
            if (entry.consecutivePasses >= 2) {
              entry.state = 'recovered';
            }
          }
        }
      } else {
        hist.failCount += 1;
        hist.consecutiveFailures += 1;
        hist.consecutivePasses = 0;
        const fp = buildFailureFingerprint({
          specFile: spec,
          caseIdOrTitle: c.title || c.caseId,
          verdict: c.verdict,
          errorMessage: c.errorMessage,
        });
        hist.lastFingerprint = fp;

        const existing = this.clusters.get(fp);
        if (existing) {
          existing.occurrences += 1;
          existing.consecutiveFailures += 1;
          existing.consecutivePasses = 0;
          existing.lastSeenAt = now;
          existing.lastJobId = job.jobId;
          if (existing.state !== 'resolved') {
            if (existing.consecutiveFailures >= 5) {
              existing.state = 'quarantined';
            } else if (existing.consecutiveFailures >= 3) {
              existing.state = 'flaky_watch';
            } else {
              existing.state = 'active';
            }
          }
        } else {
          this.clusters.set(fp, {
            fingerprint: fp,
            specFile: spec,
            caseTitle: c.title || c.caseId,
            verdict: c.verdict,
            errorSig: normalizeErrorSignature(c.errorMessage || ''),
            state: 'active',
            occurrences: 1,
            consecutiveFailures: 1,
            consecutivePasses: 0,
            firstSeenAt: now,
            lastSeenAt: now,
            lastJobId: job.jobId,
          });
        }
      }

      this.caseHistory.set(caseKey, hist);
    }
    this.save();
  }

  /** 人工确认标记某个失败簇为终态 resolved */
  markResolved(fingerprint: string): boolean {
    const item = this.clusters.get(fingerprint);
    if (!item) return false;
    item.state = 'resolved';
    item.lastSeenAt = new Date().toISOString();
    this.save();
    return true;
  }

  /** 持久失败历史护栏：样本 >= minRuns 且从未 PASS 的用例跳过 35B 自愈 */
  checkPersistentFailure(
    specFile: string,
    caseIdOrTitle: string,
    minRuns = 3,
  ): {
    persistent: boolean;
    totalRuns: number;
    passCount: number;
    consecutiveFailures: number;
    clusterState?: FailureClusterState;
    fingerprint?: string;
  } {
    const key = this.makeCaseKey(specFile, caseIdOrTitle);
    const hist = this.caseHistory.get(key);
    if (!hist) {
      return { persistent: false, totalRuns: 0, passCount: 0, consecutiveFailures: 0 };
    }
    const cluster = hist.lastFingerprint ? this.clusters.get(hist.lastFingerprint) : undefined;
    return {
      persistent: hist.totalRuns >= minRuns && hist.passCount === 0,
      totalRuns: hist.totalRuns,
      passCount: hist.passCount,
      consecutiveFailures: hist.consecutiveFailures,
      clusterState: cluster?.state,
      fingerprint: cluster?.fingerprint,
    };
  }

  /** 按用例查询最新聚类状态（供 Web 壳与归因展示） */
  getCaseClusterState(specFile: string, caseIdOrTitle: string): {
    state?: FailureClusterState;
    persistentFailure: boolean;
    consecutiveFailures: number;
    fingerprint?: string;
  } {
    const check = this.checkPersistentFailure(specFile, caseIdOrTitle);
    return {
      state: check.clusterState,
      persistentFailure: check.persistent,
      consecutiveFailures: check.consecutiveFailures,
      fingerprint: check.fingerprint,
    };
  }

  listClusters(limit = 50): FailureClusterEntry[] {
    return [...this.clusters.values()]
      .sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt))
      .slice(0, limit);
  }
}

export function extractLocatorCandidatesFromAnnotations(
  annotations: Array<{ type: string; description?: string }> = [],
): TestCaseSummary['locatorCandidates'] {
  for (const ann of annotations) {
    if (String(ann.type || '').toUpperCase() === 'LOCATOR_CANDIDATES' && ann.description) {
      try {
        const parsed = JSON.parse(ann.description) as { candidates?: TestCaseSummary['locatorCandidates'] };
        if (Array.isArray(parsed.candidates) && parsed.candidates.length > 0) {
          return parsed.candidates.slice(0, 5);
        }
      } catch {
        // ignore
      }
    }
  }
  return undefined;
}
