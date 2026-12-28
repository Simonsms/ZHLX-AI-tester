/**
 * 离线双层故障归因与受控自愈引擎（triage_test_failure 工具核心 · ADR-07 / ADR-10）
 *
 * 三道核心防线（专治 35B 模型盲改凑绿）：
 *   1. Layer 1 确定性规则引擎（0 算力，<10ms）先拦截 70%+ 明确异常：
 *      SUSPECT_BUG / NO_API_FALSE_GREEN / AUTH_EXPIRED / FRAMEWORK_DEFECT → 全部禁止自动改业务用例
 *   2. Layer 2 受限单选枚举（接入内网 35B OpenAI 兼容网关，或无网关时走本地启发式降级）：
 *      仅允许从 { locator_stale, timing, bad_data, assertion_mismatch } 选 1 项；
 *      只有技术类（locator_stale / timing）才允许产出只读修复草案
 *   3. 代码层 AST/Diff 防假绿断言锁 + 2 轮硬熔断 + 计划先行（apply_patch 默认 false）
 */
import fs from 'node:fs';
import path from 'node:path';
import type {
  FailureBundle,
  FailureClusterState,
  FourStateVerdict,
  LocatorCandidateSummary,
  TestCaseSummary,
  TestJobRecord,
  TriageFailureResult,
  TriageLayer,
  TriageRootCauseEnum,
} from './types.ts';
import {
  clampLines,
  DEFAULT_SPEC_ROOTS,
  resolveSafeSpecPath,
  validatePatchSafety,
} from './guardrails.ts';
import {
  FailureClusterStore,
  SnapshotMismatchError,
  verifyBundleSnapshot,
} from './failure-cluster.ts';

export type Layer2Enum = 'locator_stale' | 'timing' | 'bad_data' | 'assertion_mismatch';

export interface TriageInput {
  job?: TestJobRecord | null;
  jobId?: string;
  caseId?: string;
  caseTitle?: string;
  specFile?: string;
  errorMessage?: string;
  errorStack?: string;
  errorContext?: string;
  recentXhr?: Array<{ method?: string; url: string; status: number; bodySummary?: string }>;
  annotations?: Array<{ type: string; description?: string }>;
  locatorCandidates?: LocatorCandidateSummary[];
  /** 可选快照锁定 ID：与 job.snapshotId / failureBundle.snapshotId 不一致时立即触发 SnapshotMismatchError */
  snapshotId?: string;
  failureBundle?: FailureBundle;
  proposedDiff?: string;
  applyPatch?: boolean;
}

/** 从入参、用例注解（LOCATOR_CANDIDATES）或 locator-candidates.json 附件提取 Top-5 相似控件候选 */
export function extractLocatorCandidatesFromCase(
  input: Pick<TriageInput, 'locatorCandidates' | 'annotations'>,
  resolvedCase: Pick<TestCaseSummary, 'locatorCandidates' | 'annotations' | 'attachments'>,
): LocatorCandidateSummary[] {
  const normalize = (arr: unknown): LocatorCandidateSummary[] => {
    if (!Array.isArray(arr)) return [];
    const out: LocatorCandidateSummary[] = [];
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      if (!obj.name && !obj.suggestedLocator) continue;
      out.push({
        role: String(obj.role || 'generic'),
        name: String(obj.name || '').slice(0, 80),
        score: Number(obj.score || 0),
        matchReason: String(obj.matchReason || 'candidate'),
        suggestedLocator: String(obj.suggestedLocator || ''),
        ...(obj.frameName ? { frameName: String(obj.frameName) } : {}),
      });
      if (out.length >= 5) break;
    }
    return out;
  };

  if (input.locatorCandidates && input.locatorCandidates.length > 0) {
    return normalize(input.locatorCandidates);
  }
  if (resolvedCase.locatorCandidates && resolvedCase.locatorCandidates.length > 0) {
    return normalize(resolvedCase.locatorCandidates);
  }

  const allAnnotations = [...(input.annotations || []), ...(resolvedCase.annotations || [])];
  for (const ann of allAnnotations) {
    if (String(ann.type || '').toUpperCase() === 'LOCATOR_CANDIDATES' && ann.description) {
      try {
        const parsed = JSON.parse(ann.description) as { candidates?: unknown } | unknown[];
        const list = Array.isArray(parsed) ? parsed : parsed.candidates;
        const normalized = normalize(list);
        if (normalized.length > 0) return normalized;
      } catch {
        // ignore invalid json annotation
      }
    }
  }

  for (const att of resolvedCase.attachments || []) {
    if (att.name === 'locator-candidates.json' && att.path && fs.existsSync(att.path)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(att.path, 'utf8')) as { candidates?: unknown } | unknown[];
        const list = Array.isArray(parsed) ? parsed : parsed.candidates;
        const normalized = normalize(list);
        if (normalized.length > 0) return normalized;
      } catch {
        // ignore unreadable attachment
      }
    }
  }
  return [];
}

export interface LlmChoiceClassifier {
  classify: (prompt: string) => Promise<{
    fail_reason: Layer2Enum;
    evidence: string;
    suggestion?: string;
  } | null>;
}

export interface TriageEngineOptions {
  workspaceRoot: string;
  maxRounds?: number;
  envObj?: Record<string, string | undefined>;
  llmClassifier?: LlmChoiceClassifier;
  clusterStore?: FailureClusterStore;
  fetchImpl?: typeof fetch;
}

const VALID_LAYER2_ENUMS = new Set<Layer2Enum>([
  'locator_stale',
  'timing',
  'bad_data',
  'assertion_mismatch',
]);

/** 从环境变量构造内网 OpenAI 兼容 35B 单选分类器（零外部依赖，原生 fetch） */
function createOpenAiCompatClassifier(
  envObj: Record<string, string | undefined>,
  fetchFn: typeof fetch,
): LlmChoiceClassifier | null {
  const baseUrl = String(envObj.LLM_BASE_URL || '').trim();
  const apiKey = String(envObj.LLM_API_KEY || '').trim();
  const model = String(envObj.LLM_MODEL_NAME || 'qwen4-35b-a3b').trim();
  if (!baseUrl || baseUrl.includes('<internal-llm-gateway>')) return null;

  return {
    classify: async (prompt: string) => {
      const endpoint = `${baseUrl.replace(/\/$/, '')}/chat/completions`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20_000);
      try {
        const resp = await fetchFn(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(apiKey && !apiKey.startsWith('<') ? { Authorization: `Bearer ${apiKey}` } : {}),
          },
          body: JSON.stringify({
            model,
            temperature: 0,
            max_tokens: 256,
            messages: [
              {
                role: 'system',
                content:
                  '你是严格遵循防假绿红线的 UI 自动化故障分流器。仅输出合法 JSON：{"fail_reason":"locator_stale|timing|bad_data|assertion_mismatch","evidence":"简短依据","suggestion":"单句建议"}，禁止输出额外文本。',
              },
              { role: 'user', content: prompt },
            ],
          }),
          signal: controller.signal,
        });
        if (!resp.ok) return null;
        const data = (await resp.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const content = String(data.choices?.[0]?.message?.content || '').trim();
        const jsonMatch = content.match(/\{[\s\S]*\}/);
        if (!jsonMatch) return null;
        const parsed = JSON.parse(jsonMatch[0]) as {
          fail_reason?: string;
          evidence?: string;
          suggestion?: string;
        };
        if (parsed.fail_reason && VALID_LAYER2_ENUMS.has(parsed.fail_reason as Layer2Enum)) {
          return {
            fail_reason: parsed.fail_reason as Layer2Enum,
            evidence: String(parsed.evidence || '35B 单选分类'),
            suggestion: parsed.suggestion ? String(parsed.suggestion) : undefined,
          };
        }
        return null;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** 极简安全的单文件 unified diff 应用器（仅允许单文件、完整上下文匹配，绝不静默破坏代码） */
export function applyUnifiedDiffToFile(
  filePath: string,
  unifiedDiff: string,
): { ok: boolean; reason?: string } {
  if (!fs.existsSync(filePath)) {
    return { ok: false, reason: `目标文件不存在：${filePath}` };
  }
  const origText = fs.readFileSync(filePath, 'utf8');
  const eol = origText.includes('\r\n') ? '\r\n' : '\n';
  const origLines = origText.split(/\r?\n/);

  const diffLines = unifiedDiff.split(/\r?\n/);
  interface Hunk {
    oldStart: number;
    lines: string[];
  }
  const hunks: Hunk[] = [];
  let current: Hunk | null = null;
  for (const line of diffLines) {
    const m = line.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@/);
    if (m) {
      current = { oldStart: Number(m[1]), lines: [] };
      hunks.push(current);
      continue;
    }
    if (current && (line.startsWith(' ') || line.startsWith('+') || line.startsWith('-'))) {
      current.lines.push(line);
    }
  }
  if (hunks.length === 0) {
    return { ok: false, reason: '补丁中未包含有效的 unified diff hunk（@@ -a,b +c,d @@）' };
  }

  // 自下而上应用 hunk，避免行号偏移
  const nextLines = [...origLines];
  for (let i = hunks.length - 1; i >= 0; i--) {
    const hunk = hunks[i];
    const startIdx = Math.max(0, hunk.oldStart - 1);
    let cursor = startIdx;
    const replacement: string[] = [];

    for (const hLine of hunk.lines) {
      const prefix = hLine[0];
      const text = hLine.slice(1);
      if (prefix === ' ') {
        if (nextLines[cursor] !== text) {
          return {
            ok: false,
            reason: `补丁上下文不匹配（第 ${cursor + 1} 行期望 "${text}"，实际 "${nextLines[cursor] ?? '<EOF>'}"），已拒绝写入`,
          };
        }
        replacement.push(text);
        cursor += 1;
      } else if (prefix === '-') {
        if (nextLines[cursor] !== text) {
          return {
            ok: false,
            reason: `补丁删除行不匹配（第 ${cursor + 1} 行期望 "${text}"，实际 "${nextLines[cursor] ?? '<EOF>'}"），已拒绝写入`,
          };
        }
        cursor += 1;
      } else if (prefix === '+') {
        replacement.push(text);
      }
    }

    nextLines.splice(startIdx, cursor - startIdx, ...replacement);
  }

  fs.writeFileSync(filePath, nextLines.join(eol), 'utf8');
  return { ok: true };
}

export class FailureTriageEngine {
  readonly workspaceRoot: string;
  readonly maxRounds: number;
  private readonly envObj: Record<string, string | undefined>;
  private readonly customClassifier: LlmChoiceClassifier | null;
  private readonly clusterStore?: FailureClusterStore;
  private readonly fetchFn: typeof fetch;
  private readonly attemptCounters = new Map<string, number>();

  constructor(options: TriageEngineOptions) {
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.maxRounds = Math.max(1, Math.min(2, options.maxRounds ?? 2));
    this.envObj = options.envObj ?? process.env;
    this.customClassifier = options.llmClassifier ?? null;
    this.clusterStore = options.clusterStore;
    this.fetchFn = options.fetchImpl ?? globalThis.fetch;
  }

  private resolveClassifier(): LlmChoiceClassifier | null {
    if (this.customClassifier) return this.customClassifier;
    return createOpenAiCompatClassifier(this.envObj, this.fetchFn);
  }

  /** 按 ADR-07 / ADR-10 双层规则执行故障归因并校验补丁红线 */
  async triage(input: TriageInput): Promise<TriageFailureResult> {
    const resolvedCase = this.resolveCase(input);
    const jobId = input.jobId || input.job?.jobId || 'standalone';
    const caseId = resolvedCase.caseId;
    const caseTitle = resolvedCase.title;
    const specFile = input.specFile || resolvedCase.file || input.job?.suiteOrSpec || '';

    // P1 #4 快照锁定校验：禁止跨次运行拼凑 FailureBundle 与任务证据
    const activeSnapshotId = input.job?.snapshotId || input.failureBundle?.snapshotId || input.snapshotId;
    if (input.snapshotId && input.job?.snapshotId && input.snapshotId !== input.job.snapshotId) {
      throw new SnapshotMismatchError(input.job.snapshotId, input.snapshotId, `job=${jobId}`);
    }
    if (input.failureBundle && activeSnapshotId) {
      verifyBundleSnapshot(input.failureBundle, activeSnapshotId);
    }

    // 同一用例计数，超过 2 轮强制熔断
    const counterKey = `${jobId}::${caseId}`;
    const attemptRound = (this.attemptCounters.get(counterKey) || 0) + 1;
    this.attemptCounters.set(counterKey, attemptRound);
    const circuitBreakerTripped = attemptRound > this.maxRounds;

    const errMsg = String(
      input.errorMessage || input.failureBundle?.errorMessage || resolvedCase.errorMessage || '',
    ).trim();
    const errStackHead = clampLines(
      String(input.errorStack || input.failureBundle?.errorStack || resolvedCase.errorStack || ''),
      20,
    ).text;
    const contextClamped = clampLines(String(input.errorContext || ''), 60).text;
    const recentXhr = (input.recentXhr || input.failureBundle?.recentXhr || []).slice(-5);
    const annotations = input.annotations || resolvedCase.annotations || [];
    const locatorCandidates = extractLocatorCandidatesFromCase(
      {
        locatorCandidates: input.locatorCandidates || input.failureBundle?.locatorCandidates,
        annotations: input.annotations,
      },
      resolvedCase,
    );

    const evidenceSummary: string[] = [];
    if (activeSnapshotId) evidenceSummary.push(`SnapshotId: ${activeSnapshotId}`);
    if (input.job?.receiptStatus && input.job.receiptStatus !== 'VALID') {
      evidenceSummary.push(`ReceiptStatus[${input.job.receiptStatus}]: ${(input.job.receiptReasons || []).join('；')}`);
    }
    if (errMsg) evidenceSummary.push(`Error: ${errMsg.slice(0, 260)}`);
    for (const a of annotations.slice(0, 5)) {
      if (String(a.type || '').toUpperCase() === 'LOCATOR_CANDIDATES') continue;
      evidenceSummary.push(`Annotation[${a.type}]: ${a.description || ''}`);
    }
    if (locatorCandidates.length > 0) {
      evidenceSummary.push(
        `LocatorCandidates(Top-${locatorCandidates.length}): ` +
          locatorCandidates.map((c) => `${c.role}("${c.name}", score=${c.score}) -> ${c.suggestedLocator}`).join(' | '),
      );
    }
    for (const x of recentXhr) {
      evidenceSummary.push(`XHR: ${x.method || 'GET'} ${x.url} -> ${x.status}${x.bodySummary ? ` (${x.bodySummary.slice(0, 80)})` : ''}`);
    }

    // P1 #4 持久失败历史护栏：近 >=3 次从未 PASS 的用例直接跳过 35B 自愈，省算力并防洗绿
    const persistentCheck = this.clusterStore
      ? this.clusterStore.checkPersistentFailure(specFile, caseTitle || caseId)
      : null;
    const clusterState: FailureClusterState | undefined = persistentCheck?.clusterState;
    let persistentFailureSkipped = false;

    // 1. Layer 1：确定性规则引擎优先拦截（0 算力，<10ms）
    const layer1 = this.classifyLayer1({ errMsg, errStackHead, contextClamped, recentXhr, annotations });

    let triageLayer: TriageLayer = 'rule';
    let rootCauseEnum: TriageRootCauseEnum;
    let mappedVerdict: FourStateVerdict;
    let allowPatch = false;
    let reasonDetail = '';
    let nextStepHint = '';

    if (layer1) {
      triageLayer = 'rule';
      rootCauseEnum = layer1.rootCause;
      mappedVerdict = layer1.verdict;
      allowPatch = false; // Layer 1 命中的业务 Bug / 假绿 / 鉴权失效 / 框架缺陷全部禁止改业务用例
      reasonDetail = layer1.reason;
      nextStepHint = layer1.action;
    } else if (persistentCheck?.persistent) {
      persistentFailureSkipped = true;
      triageLayer = 'rule';
      rootCauseEnum = 'assertion_mismatch';
      mappedVerdict = 'SUSPECT_BUG';
      allowPatch = false;
      reasonDetail = `命中持久失败历史护栏（PERSISTENT_FAILURE：近 ${persistentCheck.totalRuns} 次运行从未 PASS，当前簇状态=${clusterState || 'flaky_watch'}），已自动跳过 35B 自愈草案生成`;
      nextStepHint = '连续多次从未通过的用例极可能为真实产品缺陷或环境/权限缺口，请人工裁决后修产品或标 test.fixme()，严禁反复 AI 自愈洗绿';
    } else {
      // 2. Layer 2：本地 35B 单选枚举（严格 ≤150 行证据）；无网关时走本地启发式降级
      const evidencePayload = clampLines(
        [
          `Case: ${caseTitle}`,
          `Spec: ${specFile}`,
          `Error: ${errMsg}`,
          errStackHead ? `Stack(top20):\n${errStackHead}` : '',
          locatorCandidates.length > 0
            ? `TopLocatorCandidates:\n${locatorCandidates
                .map(
                  (c, idx) =>
                    `${idx + 1}. [${c.role}] "${c.name}" (score=${c.score}, ${c.matchReason}) => ${c.suggestedLocator}`,
                )
                .join('\n')}`
            : '',
          contextClamped ? `DOM/ErrorContext(<=60):\n${contextClamped}` : '',
          recentXhr.length > 0 ? `RecentXHR:\n${recentXhr.map((x) => `${x.method || 'GET'} ${x.url} -> ${x.status}`).join('\n')}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
        150,
      ).text;

      let l2: { fail_reason: Layer2Enum; evidence: string; suggestion?: string } | null = null;
      const classifier = this.resolveClassifier();
      if (classifier) {
        l2 = await classifier.classify(evidencePayload);
      }

      if (l2) {
        triageLayer = 'llm35b';
        rootCauseEnum = l2.fail_reason;
        reasonDetail = l2.evidence;
        nextStepHint = l2.suggestion || '';
      } else {
        triageLayer = 'fallback';
        const heur = this.classifyLayer2Fallback(errMsg, contextClamped);
        rootCauseEnum = heur.rootCause;
        reasonDetail = heur.reason;
        nextStepHint = heur.action;
      }

      if (rootCauseEnum === 'locator_stale' || rootCauseEnum === 'timing') {
        mappedVerdict = 'FAIL_LOCATOR';
        allowPatch = !circuitBreakerTripped;
      } else if (rootCauseEnum === 'bad_data') {
        mappedVerdict = 'FIX_CASE';
        allowPatch = false;
      } else {
        // assertion_mismatch 绝不允许自动修脚本凑绿
        mappedVerdict = 'SUSPECT_BUG';
        allowPatch = false;
      }
    }

    // 3. 2 轮熔断与 AST/Diff 防假绿断言锁检查
    let guardBlockedReason: string | undefined;
    const proposedDiff = input.proposedDiff ? String(input.proposedDiff) : undefined;
    const applyPatchRequested = input.applyPatch === true;
    let patchApplied = false;

    if (input.job?.receiptStatus === 'STALE') {
      allowPatch = false;
      guardBlockedReason = `回执已标记 STALE（旧提交/脚本已变更），严禁基于陈旧运行结果落盘修补：${(input.job.receiptReasons || []).join('；')}`;
    } else if (circuitBreakerTripped) {
      allowPatch = false;
      guardBlockedReason = `已触发 2 轮自愈硬熔断（当前第 ${attemptRound} 轮 > 上限 ${this.maxRounds} 轮），严禁继续自动修补，请人工排查 Trace 与截图`;
    } else if (proposedDiff) {
      const safety = validatePatchSafety(proposedDiff);
      if (!safety.safe) {
        allowPatch = false;
        guardBlockedReason = safety.violations
          .map((v) => `[${v.rule}] ${v.reason} (${v.line.trim()})`)
          .join('；');
      }
    }

    if (applyPatchRequested) {
      if (!allowPatch) {
        guardBlockedReason =
          guardBlockedReason ||
          `当前故障分类 "${rootCauseEnum}" 禁止自动落盘修补（仅技术类 locator_stale / timing 且未熔断时允许）`;
      } else if (!proposedDiff) {
        guardBlockedReason = 'apply_patch=true 但未提供 proposed_diff，已保持只读未改动文件';
      } else if (!specFile) {
        guardBlockedReason = '缺少目标 spec_file 路径，无法安全应用补丁';
      } else {
        const specCheck = resolveSafeSpecPath(specFile, this.workspaceRoot, DEFAULT_SPEC_ROOTS);
        if (!specCheck.ok || !specCheck.absolutePath) {
          guardBlockedReason = `补丁目标路径校验失败：${specCheck.reason}`;
        } else {
          const applied = applyUnifiedDiffToFile(specCheck.absolutePath, proposedDiff);
          if (applied.ok) {
            patchApplied = true;
          } else {
            guardBlockedReason = applied.reason;
          }
        }
      }
    }

    const planMarkdown = this.renderPlanMarkdown({
      caseTitle,
      specFile,
      triageLayer,
      rootCauseEnum,
      mappedVerdict,
      allowPatch,
      attemptRound,
      circuitBreakerTripped,
      reasonDetail,
      nextStepHint,
      guardBlockedReason,
      patchApplied,
      hasProposedDiff: Boolean(proposedDiff),
      locatorCandidates,
    });

    return {
      jobId,
      caseId,
      caseTitle,
      triageLayer,
      rootCauseEnum,
      mappedVerdict,
      allowPatch,
      attemptRound,
      maxRounds: this.maxRounds,
      circuitBreakerTripped,
      applyPatchRequested,
      patchApplied,
      guardBlockedReason,
      planMarkdown,
      proposedDiff: allowPatch ? proposedDiff : undefined,
      evidenceSummary,
      ...(locatorCandidates.length > 0 ? { locatorCandidates } : {}),
      ...(persistentFailureSkipped ? { persistentFailureSkipped: true } : {}),
      ...(clusterState ? { clusterState } : {}),
      ...(activeSnapshotId ? { snapshotId: activeSnapshotId } : {}),
    };
  }

  private resolveCase(input: TriageInput): TestCaseSummary {
    if (input.job && input.job.cases.length > 0) {
      const hit = input.caseId
        ? input.job.cases.find((c) => c.caseId === input.caseId || c.title === input.caseId)
        : input.job.cases.find((c) => c.status !== 'passed' || c.noApi) || input.job.cases[0];
      if (hit) return hit;
    }
    return {
      caseId: input.caseId || 'case_001',
      title: input.caseTitle || input.caseId || '未命名用例',
      file: input.specFile || '',
      status: 'failed',
      verdict: 'FIX_CASE',
      durationMs: 0,
      retries: 0,
      noApi: false,
      warnFallback: false,
      errorMessage: input.errorMessage,
      errorStack: input.errorStack,
      annotations: input.annotations || [],
      attachments: [],
    };
  }

  private classifyLayer1(ctx: {
    errMsg: string;
    errStackHead: string;
    contextClamped: string;
    recentXhr: Array<{ method?: string; url: string; status: number; bodySummary?: string }>;
    annotations: Array<{ type: string; description?: string }>;
  }): { rootCause: TriageRootCauseEnum; verdict: FourStateVerdict; reason: string; action: string } | null {
    const combined = `${ctx.errMsg}\n${ctx.errStackHead}\n${ctx.contextClamped}`;
    const annTypes = ctx.annotations.map((a) => String(a.type || '').toUpperCase());

    // 1) NO_API 假绿拦截 & ACTION_MAY_HAVE_COMMITTED 防双写拦截
    if (
      annTypes.includes('NO_API') ||
      /\bNO_API\b|业务接口捕获数为\s*0|未捕获到匹配|expect\(true\)\.toBe\(true\)/i.test(combined)
    ) {
      const mayCommit = /ACTION_MAY_HAVE_COMMITTED/.test(combined);
      return {
        rootCause: 'NO_API_FALSE_GREEN',
        verdict: 'FIX_CASE',
        reason: mayCommit
          ? '命中 ACTION_MAY_HAVE_COMMITTED + NO_API 护栏：点击已派发但未捕获响应，严禁盲目重试以防业务双写'
          : '命中 ADR-07 假绿硬拦截：未捕获有效业务接口（NO_API）或存在恒真断言',
        action: mayCommit
          ? '先人工核实被测系统是否已实际落库/提交，确认无重复单据后再排查 waitForResponse 正则与接口链路'
          : '检查是否先挂载 waitForResponse 再点击、接口匹配正则是否过窄、或页面按钮实际未触发后端请求',
      };
    }

    // 1b) 未处理的原生浏览器弹窗硬失败（UNHANDLED_DIALOG / INVALID_STATE）
    if (annTypes.includes('UNHANDLED_DIALOG') || /UNHANDLED_DIALOG|未声明的原生浏览器弹窗/.test(combined)) {
      return {
        rootCause: 'SUSPECT_BUG',
        verdict: 'SUSPECT_BUG',
        reason: '检测到未声明的原生浏览器弹窗（alert/confirm/prompt），DialogGuard 已强制拦截防止页面死锁或静默吞错',
        action: '排查是否被测系统意外弹出原生告警；若属预期交互，请在用例中显式注册 dialogGuard.expectDialog(...) 声明预期文案与动作',
      };
    }

    // 2) 框架/代理层缺陷（严禁修改业务用例）
    if (
      /Inner "has" locator must belong to the same frame|connectOverCDP|NO_PROXY|Proxy.*(?:404|502)|target_covered/i.test(
        combined,
      )
    ) {
      return {
        rootCause: 'FRAMEWORK_DEFECT',
        verdict: 'FIX_CASE',
        reason: '命中框架或代理层异常（跨 Frame Locator / CDP 代理拦截 / 沙箱遮罩）',
        action: '排查 poc-framework 组件封装与 NO_PROXY 环境变量，禁止通过修改业务用例绕过框架缺陷',
      };
    }

    // 3) 认证态失效（401/403 或重定向 /login）
    const hasAuthXhr = ctx.recentXhr.some((x) => x.status === 401 || x.status === 403);
    if (
      hasAuthXhr ||
      /\b401\b|\b403\b|Unauthorized|Token.*expired|登录已过期|双通道免登\/登录失败|redirect.*\/login/i.test(combined)
    ) {
      return {
        rootCause: 'AUTH_EXPIRED',
        verdict: 'FIX_CASE',
        reason: '检测到认证态失效（401/403 或回跳登录页），属于环境会话问题而非脚本定位失效',
        action: '调用 check_env_auth_status 核验并执行 save-auth.mjs 刷新 .auth/app-auth.json 或检查已登录 Chrome CDP',
      };
    }

    // 4) 业务接口 5xx / 明确业务异常弹窗 → SUSPECT_BUG
    const has5xxXhr = ctx.recentXhr.some((x) => x.status >= 500);
    const hasBizErrBody = ctx.recentXhr.some((x) => /"code"\s*:\s*(?!0\b|200\b)\d+/.test(x.bodySummary || ''));
    if (
      has5xxXhr ||
      hasBizErrBody ||
      annTypes.includes('SUSPECT_BUG') ||
      /HTTP\s*5\d\d|502 Bad Gateway|504 Gateway|系统异常|保存失败|服务端报错|SUSPECT_BUG/i.test(combined)
    ) {
      return {
        rootCause: 'SUSPECT_BUG',
        verdict: 'SUSPECT_BUG',
        reason: '检测到业务接口 5xx / 非零业务错误码或系统异常提示，疑似真实被测系统缺陷',
        action: '严禁修改脚本凑绿！请保留 Playwright Trace、失败截图与 XHR 响应提交缺陷单或由人工标记 test.fixme()',
      };
    }

    return null;
  }

  private classifyLayer2Fallback(
    errMsg: string,
    contextText: string,
  ): { rootCause: Layer2Enum; reason: string; action: string } {
    const text = `${errMsg}\n${contextText}`;
    if (/未找到可见|strict mode violation|locator\(|getByRole|getByText|getByLabel|resolved to \d+ elements/i.test(text)) {
      return {
        rootCause: 'locator_stale',
        reason: '元素选择器未命中或匹配到多个候选（locator_stale）',
        action: '基于最新局部 DOM 锚定表单标签容器或补充精确角色/文案，仅更新定位器，禁止触碰业务断言',
      };
    }
    if (/Timeout \d+ms exceeded|waiting for|waitForResponse|popper.*未收起|animation|detached from the DOM/i.test(text)) {
      return {
        rootCause: 'timing',
        reason: '子应用延迟挂载、动画过渡或异步响应竞态超时（timing）',
        action: '补充条件等待（关键控件 visible + 业务 XHR waitForResponse），禁止使用 >=3000ms 固定 waitForTimeout',
      };
    }
    if (/已存在|重复|duplicate|not found.*AUTO_|前置数据|record.*missing|无数据/i.test(text)) {
      return {
        rootCause: 'bad_data',
        reason: '测试前置数据缺失或唯一键冲突（bad_data）',
        action: '严禁修改业务断言；改用 HybridSession + SeedLedger 重新构造带唯一时间戳的 AUTO_WB_ 前置数据',
      };
    }
    return {
      rootCause: 'assertion_mismatch',
      reason: '页面或接口实际结果与冻结业务预期不符（assertion_mismatch）',
      action: '严禁自动修改断言！对照《需求-界面差异表》人工裁决归入 SUSPECT_BUG 或 FIX_CASE',
    };
  }

  private renderPlanMarkdown(p: {
    caseTitle: string;
    specFile: string;
    triageLayer: TriageLayer;
    rootCauseEnum: TriageRootCauseEnum;
    mappedVerdict: FourStateVerdict;
    allowPatch: boolean;
    attemptRound: number;
    circuitBreakerTripped: boolean;
    reasonDetail: string;
    nextStepHint: string;
    guardBlockedReason?: string;
    patchApplied: boolean;
    hasProposedDiff: boolean;
    locatorCandidates?: LocatorCandidateSummary[];
  }): string {
    const lines = [
      `## 失败归因计划（计划先行 · 默认只读）`,
      `- **用例**：${p.caseTitle}${p.specFile ? `（\`${p.specFile}\`）` : ''}`,
      `- **分流层级**：\`${p.triageLayer}\` ｜ **根因枚举**：\`${p.rootCauseEnum}\` ｜ **四态映射**：\`${p.mappedVerdict}\``,
      `- **自愈轮次**：${p.attemptRound}/${this.maxRounds}${p.circuitBreakerTripped ? '（已熔断）' : ''} ｜ **允许受限补丁**：${p.allowPatch ? '是（仅定位器/等待）' : '否（禁止改业务脚本）'}`,
      `- **归因依据**：${p.reasonDetail}`,
      `- **处置建议**：${p.nextStepHint || '请人工查看 Playwright Trace 与截图确认'}`,
    ];
    if (p.locatorCandidates && p.locatorCandidates.length > 0) {
      lines.push(`- **当前页面 Top-${p.locatorCandidates.length} 近邻控件候选**：`);
      for (const c of p.locatorCandidates) {
        lines.push(`  - \`${c.role}\` **${c.name}** (score=${c.score}, ${c.matchReason}) → \`${c.suggestedLocator}\``);
      }
    }
    if (p.guardBlockedReason) {
      lines.push(`- **安全锁拦截**：${p.guardBlockedReason}`);
    }
    if (p.patchApplied) {
      lines.push(`- **落盘状态**：已按人工显式确认（\`apply_patch=true\`）应用补丁，请立即重跑复测验证。`);
    } else if (p.allowPatch && p.hasProposedDiff) {
      lines.push(`- **落盘状态**：只读草案（\`apply_patch=false\`）。人工审阅 Diff 确认无误后，传入 \`apply_patch: true\` 方可落盘。`);
    } else {
      lines.push(`- **落盘状态**：只读分析，未修改任何代码文件。`);
    }
    return lines.join('\n');
  }
}
