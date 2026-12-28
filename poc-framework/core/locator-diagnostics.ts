/**
 * 失败定位器 Top-5 编辑距离近邻候选诊断器（零外部依赖 · 纯 TS）
 *
 * 拆件来源：e2e-inc/e2e (`packages/e2e/src/run/failure-evidence.ts`)。
 * 能力边界：
 *   1. 仅在定位器失效/超时/strict mode 失败瞬间触发，受时间预算（默认 4s）保护，绝不掩盖原始失败；
 *   2. 采集主文档及同源存活子 frame 的可见交互控件摘要（严禁采集 password / 敏感字段值）；
 *   3. 基于分词重合 + Levenshtein 编辑距离筛选 Top-5 最接近控件，喂给 triage-engine（35B 归因）与报告。
 */
import type { Frame, Page } from '@playwright/test';

export interface ObservedControl {
  role: string;
  tag: string;
  name: string;
  placeholder?: string;
  label?: string;
  testId?: string;
  frameName?: string;
}

export interface LocatorCandidate {
  score: number;
  role: string;
  tag: string;
  name: string;
  label?: string;
  placeholder?: string;
  testId?: string;
  frameName?: string;
  matchReason: string;
  suggestedLocator: string;
}

const LOCATOR_FAILURE_RE =
  /Timeout \d+ms exceeded|strict mode violation|waiting for locator|locator\(|getByRole|getByText|getByLabel|未找到可见|element\(s\) not found|resolved to \d+ elements/i;

/** 判断报错文本是否属于定位器失效或元素等待超时场景 */
export function isLocatorRelatedFailure(errorMessage: string): boolean {
  return LOCATOR_FAILURE_RE.test(String(errorMessage || ''));
}

/** 标准 Levenshtein 编辑距离（纯 TS，空间 O(min(m,n))） */
export function levenshteinDistance(a: string, b: string): number {
  const s = a.toLowerCase();
  const t = b.toLowerCase();
  if (s === t) return 0;
  if (!s.length) return t.length;
  if (!t.length) return s.length;

  let prev = new Array<number>(t.length + 1);
  let curr = new Array<number>(t.length + 1);
  for (let j = 0; j <= t.length; j++) prev[j] = j;

  for (let i = 1; i <= s.length; i++) {
    curr[0] = i;
    const sc = s.charCodeAt(i - 1);
    for (let j = 1; j <= t.length; j++) {
      const cost = sc === t.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[t.length];
}

/** 归一化文本用于中英文混合分词与编辑距离比对 */
function normalizeText(raw: string): string {
  return String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[：:【】\[\]()（）"'`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(text: string): string[] {
  const norm = normalizeText(text).toLowerCase();
  if (!norm) return [];
  const tokens: string[] = [];
  // 英文/数字词元 + 中文单字/双字切片
  const parts = norm.match(/[a-z0-9_]+|[\u4e00-\u9fff]+/g) || [];
  for (const part of parts) {
    if (/^[a-z0-9_]+$/.test(part)) {
      tokens.push(part);
    } else {
      for (let i = 0; i < part.length; i++) {
        tokens.push(part[i]);
        if (i + 1 < part.length) tokens.push(part.slice(i, i + 2));
      }
    }
  }
  return Array.from(new Set(tokens));
}

/** 从常见 Playwright / ElementPlusAdapter 失败信息中提取目标控件名称/标签 */
export function extractFailedTargetQuery(errorMessage: string): string {
  const msg = String(errorMessage || '');
  const patterns: RegExp[] = [
    /label=["'“]([^"'”\n]{1,60})["'”]/i,
    /option=["'“]([^"'”\n]{1,60})["'”]/i,
    /name:\s*\/([^/\n]{1,60})\/[gimsuy]*/i,
    /name:\s*["']([^"'\n]{1,60})["']/i,
    /getBy(?:Text|Label|Placeholder|Title|TestId)\(\s*["']([^"'\n]{1,60})["']/i,
    /getBy(?:Text|Label|Placeholder|Title|TestId)\(\s*\/([^/\n]{1,60})\//i,
    /「([^」\n]{1,40})」/,
    /has-text\(["']([^"'\n]{1,60})["']\)/i,
    /contains\(normalize-space\(\),\s*["']([^"'\n]{1,60})["']\)/i,
  ];
  for (const re of patterns) {
    const m = msg.match(re);
    if (m?.[1]) {
      const cleaned = m[1]
        .replace(/\\s\*/g, '')
        .replace(/[\^$]/g, '')
        .trim();
      if (cleaned) return cleaned;
    }
  }
  return '';
}

function buildSuggestedLocator(ctrl: ObservedControl): string {
  const cleanName = normalizeText(ctrl.name || ctrl.label || '');
  const esc = (s: string) => s.replace(/'/g, "\\'");
  if (ctrl.testId) {
    return `getByTestId('${esc(ctrl.testId)}')`;
  }
  if (ctrl.label && (ctrl.tag === 'input' || ctrl.tag === 'textarea' || ctrl.role === 'combobox')) {
    return `locateInputByLabel(scope, '${esc(ctrl.label)}')`;
  }
  if (ctrl.role && cleanName && ['button', 'link', 'tab', 'menuitem', 'checkbox', 'radio'].includes(ctrl.role)) {
    return `getByRole('${ctrl.role}', { name: '${esc(cleanName)}' })`;
  }
  if (cleanName) {
    return `getByText('${esc(cleanName)}')`;
  }
  return `locator('${ctrl.tag || '*'}')`;
}

/**
 * 基于精确/包含/分词重合 + 编辑距离（typo 容忍）对页面控件打分，筛选 Top-K 相似近邻候选。
 */
export function rankLocatorCandidates(
  query: string,
  controls: ObservedControl[],
  topK = 5,
): LocatorCandidate[] {
  const normQuery = normalizeText(query);
  const queryLower = normQuery.toLowerCase();
  const queryTokens = tokenize(normQuery);

  const scored: LocatorCandidate[] = [];
  const dedup = new Set<string>();

  for (const ctrl of controls) {
    const primaryText = normalizeText(ctrl.name || ctrl.label || ctrl.placeholder || ctrl.testId || '');
    if (!primaryText) continue;

    const dedupKey = `${ctrl.role}|${ctrl.tag}|${primaryText}|${ctrl.frameName || ''}`;
    if (dedup.has(dedupKey)) continue;
    dedup.add(dedupKey);

    const fields = [ctrl.name, ctrl.label, ctrl.placeholder, ctrl.testId]
      .map((f) => normalizeText(f || ''))
      .filter(Boolean);

    let bestScore = 0;
    let matchReason = 'page-visible';

    if (!queryLower) {
      // 无显式目标词时返回页面关键可交互控件摘要（低基线分）
      bestScore = ['button', 'tab', 'menuitem', 'combobox', 'checkbox', 'radio'].includes(ctrl.role) ? 0.35 : 0.2;
      matchReason = 'visible-interactive-control';
    } else {
      for (const field of fields) {
        const fl = field.toLowerCase();
        if (fl === queryLower) {
          bestScore = Math.max(bestScore, 1.0);
          matchReason = 'exact-text';
          continue;
        }
        if (fl.includes(queryLower) || queryLower.includes(fl)) {
          const ratio = Math.min(fl.length, queryLower.length) / Math.max(fl.length, queryLower.length);
          const s = Number((0.72 + ratio * 0.22).toFixed(3));
          if (s > bestScore) {
            bestScore = s;
            matchReason = 'substring';
          }
        }
        const dist = levenshteinDistance(queryLower, fl);
        const maxLen = Math.max(queryLower.length, fl.length);
        const editSim = maxLen > 0 ? Math.max(0, 1 - dist / maxLen) : 0;
        const typoBudget = Math.max(1, Math.floor(maxLen * 0.4));
        if (dist <= typoBudget && editSim > 0.35) {
          const s = Number((0.45 + editSim * 0.45).toFixed(3));
          if (s > bestScore) {
            bestScore = s;
            matchReason = `edit-distance(${dist})`;
          }
        }

        const fTokens = tokenize(field);
        if (queryTokens.length > 0 && fTokens.length > 0) {
          const fSet = new Set(fTokens);
          const hits = queryTokens.filter((tk) => fSet.has(tk)).length;
          if (hits > 0) {
            const jaccard = hits / (queryTokens.length + fTokens.length - hits);
            const s = Number((0.35 + jaccard * 0.5).toFixed(3));
            if (s > bestScore) {
              bestScore = s;
              matchReason = 'token-overlap';
            }
          }
        }
      }
    }

    if (bestScore >= 0.2) {
      scored.push({
        score: Number(bestScore.toFixed(3)),
        role: ctrl.role || ctrl.tag || 'generic',
        tag: ctrl.tag || 'div',
        name: primaryText.slice(0, 80),
        ...(ctrl.label ? { label: normalizeText(ctrl.label).slice(0, 60) } : {}),
        ...(ctrl.placeholder ? { placeholder: normalizeText(ctrl.placeholder).slice(0, 60) } : {}),
        ...(ctrl.testId ? { testId: ctrl.testId.slice(0, 60) } : {}),
        ...(ctrl.frameName ? { frameName: ctrl.frameName } : {}),
        matchReason,
        suggestedLocator: buildSuggestedLocator(ctrl),
      });
    }
  }

  return scored
    .sort((a, b) => b.score - a.score || a.name.length - b.name.length)
    .slice(0, Math.max(1, topK));
}

/** 采集单个文档作用域（Page 或同源子 Frame）内可见交互控件（严禁采集密码值） */
async function collectControlsFromFrame(frame: Frame | Page, maxItems = 120): Promise<ObservedControl[]> {
  const frameName = typeof (frame as Frame).name === 'function' ? (frame as Frame).name() : '';
  return frame
    .evaluate((limit: number) => {
      const selector = [
        'button',
        'a',
        'input:not([type="hidden"])',
        'textarea',
        'select',
        '[role="button"]',
        '[role="tab"]',
        '[role="menuitem"]',
        '[role="option"]',
        '[role="checkbox"]',
        '[role="radio"]',
        '[role="combobox"]',
        '.el-checkbox',
        '.el-radio',
        '.el-select',
      ].join(',');

      const nodes = Array.from(document.querySelectorAll(selector));
      const out: Array<{
        role: string;
        tag: string;
        name: string;
        placeholder?: string;
        label?: string;
        testId?: string;
      }> = [];

      const isVisible = (el: Element): boolean => {
        const html = el as HTMLElement;
        const rect = html.getBoundingClientRect();
        if (rect.width <= 0 && rect.height <= 0) return false;
        const style = window.getComputedStyle(html);
        return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0;
      };

      const findFieldLabel = (el: Element): string => {
        const formItem = el.closest('.el-form-item');
        if (formItem) {
          const lbl = formItem.querySelector('.el-form-item__label, label');
          if (lbl?.textContent) return lbl.textContent.trim();
        }
        const wrapLabel = el.closest('label');
        if (wrapLabel?.textContent) return wrapLabel.textContent.trim();
        const ariaLabel = el.getAttribute('aria-label');
        return ariaLabel ? ariaLabel.trim() : '';
      };

      for (const el of nodes) {
        if (out.length >= limit) break;
        if (!isVisible(el)) continue;
        const tag = el.tagName.toLowerCase();
        const typeAttr = (el.getAttribute('type') || '').toLowerCase();
        // 安全脱敏：严禁读取密码输入框值
        const isSecretInput = typeAttr === 'password';
        const role =
          el.getAttribute('role') ||
          (tag === 'button'
            ? 'button'
            : tag === 'a'
              ? 'link'
              : el.classList.contains('el-select')
                ? 'combobox'
                : el.classList.contains('el-checkbox')
                  ? 'checkbox'
                  : el.classList.contains('el-radio')
                    ? 'radio'
                    : tag === 'input'
                      ? typeAttr || 'textbox'
                      : tag);
        const label = findFieldLabel(el);
        const placeholder = isSecretInput ? '' : (el.getAttribute('placeholder') || '').trim();
        const rawText =
          tag === 'input' || tag === 'textarea'
            ? label || placeholder
            : ((el as HTMLElement).innerText || el.textContent || label || '').replace(/\s+/g, ' ').trim();
        const testId = (el.getAttribute('data-testid') || el.getAttribute('data-test-id') || '').trim();
        if (!rawText && !label && !placeholder && !testId) continue;

        out.push({
          role,
          tag,
          name: rawText.slice(0, 80),
          ...(placeholder ? { placeholder: placeholder.slice(0, 60) } : {}),
          ...(label ? { label: label.slice(0, 60) } : {}),
          ...(testId ? { testId: testId.slice(0, 60) } : {}),
        });
      }
      return out;
    }, maxItems)
    .then((items) => items.map((it) => ({ ...it, ...(frameName ? { frameName } : {}) })))
    .catch(() => []);
}

/**
 * 失败瞬间在时间预算内采集当前页面（主文档 + 存活子 Frame）可见交互控件并计算 Top-5 相似候选。
 */
export async function collectPageLocatorCandidates(
  page: Page,
  errorMessage: string,
  opts: { topK?: number; budgetMs?: number; queryOverride?: string } = {},
): Promise<{ query: string; candidates: LocatorCandidate[] }> {
  const topK = opts.topK ?? 5;
  const budgetMs = opts.budgetMs ?? 4_000;
  const query = opts.queryOverride ?? extractFailedTargetQuery(errorMessage);

  const collectAll = async (): Promise<ObservedControl[]> => {
    const controls: ObservedControl[] = [];
    const frames = typeof page.frames === 'function' ? page.frames() : [];
    const targets: Array<Page | Frame> = frames.length > 0 ? frames.filter((f) => !f.isDetached?.()) : [page];
    for (const target of targets.slice(0, 6)) {
      const part = await collectControlsFromFrame(target, 80);
      controls.push(...part);
      if (controls.length >= 240) break;
    }
    return controls;
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const controls = await Promise.race([
    collectAll(),
    new Promise<ObservedControl[]>((resolve) => {
      timer = setTimeout(() => resolve([]), budgetMs);
      timer.unref?.();
    }),
  ]).catch(() => [] as ObservedControl[]);
  if (timer) clearTimeout(timer);

  return {
    query,
    candidates: rankLocatorCandidates(query, controls, topK),
  };
}
