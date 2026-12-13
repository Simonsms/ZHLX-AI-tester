/**
 * Element Plus 组件适配器（ElementPlusAdapter）
 *
 * 重点解决微前端（含主文档 <micro-app> 与显式子 iframe 双态挂载）下的 Element Plus 4 类高频痛点：
 *   1. 同 Frame 定位与多结构回退（修复跨 frame filter({ has }) 报错 + 兼容列表搜索栏无 .el-form-item 场景）：
 *      按标签查找 .el-select 依次兼容：
 *        - 标准表单 .el-form-item 嵌套结构；
 *        - 列表搜索栏“标签节点 + 近邻父容器内 .el-select / 同级兄弟 .el-select”结构（0 个 .el-form-item 同样命中）；
 *   2. 双作用域 Teleport 弹层定位：
 *      子 iframe 场景下 Element Plus 弹层默认 Teleport 至子 iframe 的 document.body，主文档微前端则挂主文档 body，
 *      统一按 [当前 Frame, 主文档 Page] 顺序轮询可见非禁用选项 .el-popper[aria-hidden="false"] .el-select-dropdown__item；
 *   3. 只读 el-select 容器点击（P21）：点击外层 .el-select 容器避开内层 combobox placeholder 遮挡；
 *   4. 表单校验自错精准隔离（P8）与短寿命 3s Toast 双通道捕获（P22）。
 */
import type { Frame, Locator, Page } from '@playwright/test';
import {
  dismissDriverGuide,
  ensureDialogClosed,
  pickTreeLeaf as pickTreeLeafHelper,
  readFieldValidationError,
  clearRecordedToasts,
  waitForToastMatch,
} from '../../reusable-kit/src/web-e2e-helper.mjs';
import { MicroAppDriver } from '../core/micro-app-driver.ts';

export type ScopeLike = Page | Frame | Locator;

export interface SelectOptionParams {
  timeout?: number;
  /** 是否在点击选项后断言弹层收起（默认 true） */
  verifyClosed?: boolean;
  /** 选中后轮询等待弹层收起的最长时间（默认 2000ms，覆盖 Element Plus 300ms 退场动画） */
  closeTimeoutMs?: number;
  /** 为 true 时仅允许命中标准 .el-form-item，禁止降级回退链（默认 false） */
  strictFormItem?: boolean;
}

export interface PopperDiagnostics {
  scopeType: 'page' | 'frame' | 'locator';
  sameFrameVisible: number;
  mainPageVisible: number;
}

export interface SelectOptionResult {
  pickedText: string;
  popperClosed: boolean;
  matchedBy: 'form-item' | 'label-ancestor' | 'label-sibling' | 'first-select';
  /** 命中非 form-item 回退链时置 true，便于外层记录 WARN_FALLBACK 人工复核 */
  fallbackWarning: boolean;
  popperScope: 'same-frame' | 'main-page';
  /** 弹层双作用域可见计数快照，便于定位 micro-app Teleport 落点 */
  popperDiagnostics: PopperDiagnostics;
}

export interface SelectProbeResult {
  found: boolean;
  matchedBy: SelectOptionResult['matchedBy'] | null;
  /** 未命中 .el-select 时，若确认该标签同容器绑定的是 .el-input/.el-textarea 则标记为 input-not-select */
  detectedKind: 'select' | 'input-not-select' | 'not-found';
}

export interface ToastMatchResult {
  matched: boolean;
  message: string;
  allMessages: string[];
}

export interface FieldValidationResult {
  selfError: string;
  otherErrors: string[];
  allErrors: string[];
}

const VISIBLE_POPPER_OPTION_SELECTOR = [
  '.el-popper[aria-hidden="false"] .el-select-dropdown__item:not(.is-disabled):visible',
  '.el-select-dropdown:visible .el-select-dropdown__item:not(.is-disabled):visible',
  '.el-select-dropdown__item:not(.is-disabled):visible',
].join(', ');

// 仅匹配仍处于真实展开态（未标 aria-hidden="true"）的弹层选项，避免被 300ms 退场动画或微前端 DOM 残留误判
const OPEN_POPPER_CHECK_SELECTOR =
  '.el-popper[aria-hidden="false"] .el-select-dropdown__item:visible';

/**
 * 判断 scope 是否为 Page 或 Frame（注意：Playwright 的 Frame 同样具备 .page() 方法且返回主文档 Page，
 * 绝不能仅靠 typeof scope.page === 'function' 判定 Locator，否则在子 Frame 中会导致跨 frame 报错！）
 */
export function isPageOrFrame(scope: ScopeLike | null | undefined): scope is Page | Frame {
  if (!scope) return false;
  const anyScope = scope as unknown as Record<string, unknown>;
  return (
    typeof anyScope.url === 'function' ||
    typeof anyScope.mainFrame === 'function' ||
    typeof anyScope.parentFrame === 'function' ||
    typeof anyScope.childFrames === 'function'
  );
}

/**
 * 获取同 Frame 的相对定位根：
 *   - Page / 子 Frame：必须返回自身（严禁调用 frame.page() 跳回主文档引发跨 frame 报错）；
 *   - 主文档 Locator（如 micro-app[name="..."]）：返回 scope.page() 避免 filter({ has }) 重复拼接外层前缀。
 */
export function relativeRoot(scope: ScopeLike, fallbackPage: Page): Page | Frame {
  if (isPageOrFrame(scope)) {
    return scope;
  }
  const maybeLocator = scope as Locator;
  if (typeof maybeLocator?.page === 'function') {
    return maybeLocator.page();
  }
  return fallbackPage;
}

/** 构造安全的 XPath 字符串字面量（兼容含单引号或双引号的中文标签） */
function xpathLiteral(text: string): string {
  if (!text.includes('"')) return `"${text}"`;
  if (!text.includes("'")) return `'${text}'`;
  return `concat(${text
    .split('"')
    .map((part) => `"${part}"`)
    .join(', \'"\', ')})`;
}

/** XPath 1.0 谓词：匹配 .el-select 且硬排除分页器（.el-pagination）内的每页条数下拉，彻底封死假绿 */
const SELECT_CLASS_PRED = 'contains(concat(" ",normalize-space(@class)," ")," el-select ")';
const NOT_PAGINATION_PRED = 'not(ancestor::*[contains(concat(" ",normalize-space(@class)," ")," el-pagination ")])';
const NON_PAGINATION_SELECT_PRED = `${SELECT_CLASS_PRED} and ${NOT_PAGINATION_PRED}`;

/**
 * XPath 1.0 谓词：匹配独立文本输入框（.el-input / .el-textarea），排除嵌套在 .el-select 内部的输入壳；
 * 用于限制 label-ancestor / label-sibling 绝不跨字段抓到隔壁字段的 .el-select。
 */
const STANDALONE_INPUT_PRED =
  '(contains(concat(" ",normalize-space(@class)," ")," el-input ") or ' +
  'contains(concat(" ",normalize-space(@class)," ")," el-textarea ")) and ' +
  'not(ancestor::*[contains(concat(" ",normalize-space(@class)," ")," el-select ")])';

const NON_LAYOUT_CONTAINER_PRED =
  'not(.//*[contains(concat(" ",normalize-space(@class)," ")," el-table ") or ' +
  'contains(concat(" ",normalize-space(@class)," ")," el-pagination ")])';

/**
 * 构造按标签定位 .el-select 的多结构候选定位器（全单条 XPath 1.0，0 跨 frame 风险，防分页器/跨字段假绿）：
 *   1) 标准表单：.el-form-item 内含目标标签的非分页器 .el-select；
 *   2) 列表搜索栏单字段包装盒：最内层标签的 1~2 层祖先容器内仅含 1 个非分页器 .el-select 且不含其它独立输入框；
 *   3) 列表搜索栏紧邻兄弟：最内层标签的紧邻第 1 个兄弟节点（following-sibling::*[1]）自身或其内部仅含 1 个非分页器 .el-select。
 */
export function buildSelectCandidates(
  scope: ScopeLike,
  labelText: string,
  opts: { strictFormItem?: boolean } = {},
): Array<{ via: SelectOptionResult['matchedBy']; locator: Locator }> {
  const clean = String(labelText || '').trim();
  if (!clean) {
    return [{ via: 'first-select', locator: scope.locator(`xpath=.//*[${NON_PAGINATION_SELECT_PRED}]`).first() }];
  }

  const lit = xpathLiteral(clean);
  const leafLabel = `.//*[contains(normalize-space(),${lit}) and not(.//*[contains(normalize-space(),${lit})])]`;

  const candidates: Array<{ via: SelectOptionResult['matchedBy']; locator: Locator }> = [
    {
      via: 'form-item',
      locator: scope
        .locator(
          `xpath=.//*[contains(@class,"form-item")][.//*[contains(normalize-space(),${lit})]]//*[${NON_PAGINATION_SELECT_PRED}]`,
        )
        .first(),
    },
  ];

  if (!opts.strictFormItem) {
    candidates.push(
      {
        via: 'label-ancestor',
        locator: scope
          .locator(
            `xpath=${leafLabel}/ancestor::*[position()<=2][${NON_LAYOUT_CONTAINER_PRED} and count(.//*[${NON_PAGINATION_SELECT_PRED}])=1 and not(.//*[${STANDALONE_INPUT_PRED}])][1]//*[${NON_PAGINATION_SELECT_PRED}][1]`,
          )
          .first(),
      },
      {
        via: 'label-sibling',
        locator: scope
          .locator(
            `xpath=${leafLabel}/following-sibling::*[1][count(descendant-or-self::*[${NON_PAGINATION_SELECT_PRED}])=1 and not(descendant-or-self::*[${STANDALONE_INPUT_PRED}])]/descendant-or-self::*[${NON_PAGINATION_SELECT_PRED}][1]`,
          )
          .first(),
      },
    );
  }

  return candidates;
}

/** 构造判定“该标签实际绑定的是普通文本输入框（.el-input/.el-textarea）而非下拉框”的探测定位器 */
export function buildStandaloneInputByLabelLocator(scope: ScopeLike, labelText: string): Locator {
  const clean = String(labelText || '').trim();
  const lit = xpathLiteral(clean);
  const leafLabel = `.//*[contains(normalize-space(),${lit}) and not(.//*[contains(normalize-space(),${lit})])]`;
  const xpath = [
    `.//*[contains(@class,"form-item")][.//*[contains(normalize-space(),${lit})]]//*[${STANDALONE_INPUT_PRED}]`,
    `${leafLabel}/ancestor::*[position()<=2][${NON_LAYOUT_CONTAINER_PRED} and count(.//*[${STANDALONE_INPUT_PRED}])=1 and not(.//*[${NON_PAGINATION_SELECT_PRED}])][1]//*[${STANDALONE_INPUT_PRED}][1]`,
    `${leafLabel}/following-sibling::*[1][count(descendant-or-self::*[${STANDALONE_INPUT_PRED}])=1 and not(descendant-or-self::*[${NON_PAGINATION_SELECT_PRED}])]/descendant-or-self::*[${STANDALONE_INPUT_PRED}][1]`,
  ].join(' | ');
  return scope.locator(`xpath=${xpath}`).first();
}

export class ElementPlusAdapter {
  private readonly page: Page;
  private readonly driver: MicroAppDriver;

  constructor(page: Page, driver?: MicroAppDriver) {
    this.page = page;
    this.driver = driver || new MicroAppDriver(page);
  }

  /**
   * 轻量预检当前作用域内目标标签是否绑定了可见的非分页器 .el-select（不触发点击，防假绿前置诊断）
   */
  async probeSelectContainer(
    scope: ScopeLike,
    labelText: string,
    opts: { strictFormItem?: boolean } = {},
  ): Promise<SelectProbeResult> {
    const candidates = buildSelectCandidates(scope, labelText, opts);
    for (const cand of candidates) {
      if (await cand.locator.isVisible().catch(() => false)) {
        return { found: true, matchedBy: cand.via, detectedKind: 'select' };
      }
    }
    const clean = String(labelText || '').trim();
    if (clean) {
      const inputLoc = buildStandaloneInputByLabelLocator(scope, clean);
      if (await inputLoc.isVisible().catch(() => false)) {
        return { found: false, matchedBy: null, detectedKind: 'input-not-select' };
      }
    }
    return { found: false, matchedBy: null, detectedKind: 'not-found' };
  }

  /**
   * 轮询定位目标 .el-select 容器（支持标准表单与无 .el-form-item 的列表搜索栏，零跨 frame 报错，硬排除分页器）
   */
  private async resolveSelectContainer(
    scope: ScopeLike,
    labelText: string,
    timeout: number,
    opts: { strictFormItem?: boolean } = {},
  ): Promise<{ container: Locator; matchedBy: SelectOptionResult['matchedBy'] }> {
    const candidates = buildSelectCandidates(scope, labelText, opts);
    const deadline = Date.now() + timeout;

    while (Date.now() <= deadline) {
      for (const cand of candidates) {
        const visible = await cand.locator.isVisible().catch(() => false);
        if (visible) {
          return { container: cand.locator, matchedBy: cand.via };
        }
      }
      if (Date.now() >= deadline) break;
      await this.page.waitForTimeout?.(200);
    }

    const probe = await this.probeSelectContainer(scope, labelText, opts).catch(
      (): SelectProbeResult => ({ found: false, matchedBy: null, detectedKind: 'not-found' }),
    );
    const tried = candidates.map((c) => c.via).join(' / ');
    const hint =
      probe.detectedKind === 'input-not-select'
        ? '；检测到该标签在当前页面实际对应文本输入框(.el-input/.el-textarea)而非下拉框'
        : '';

    throw new Error(
      `ElementPlusAdapter.selectOption 未找到可见的非分页器 .el-select 容器（label="${labelText}"，` +
        `已尝试 ${tried}，超时 ${timeout}ms${hint}）`,
    );
  }

  /**
   * 在 [当前 Frame, 主文档 Page] 双作用域内轮询查找 Teleport 下拉选项：
   *   - 子 iframe 模块的 Teleport 弹层通常挂在子 iframe body 下；
   *   - 主文档 <micro-app> 模块的 Teleport 弹层通常挂在主文档 body / <micro-app-body> 下。
   */
  private async waitVisiblePopperOption(
    scope: ScopeLike,
    optionText: string,
    timeout: number,
  ): Promise<{
    option: Locator;
    host: Page | Frame;
    popperScope: SelectOptionResult['popperScope'];
    popperDiagnostics: PopperDiagnostics;
  }> {
    const scopeType: PopperDiagnostics['scopeType'] =
      scope === this.page ? 'page' : isPageOrFrame(scope) ? 'frame' : 'locator';
    const sameFrameRoot = relativeRoot(scope, this.page);
    const hasDistinctFrame = Boolean(sameFrameRoot && sameFrameRoot !== this.page);
    const searchHosts: Array<{ host: Page | Frame; tag: SelectOptionResult['popperScope'] }> = [];
    if (hasDistinctFrame) {
      searchHosts.push({ host: sameFrameRoot, tag: 'same-frame' });
    }
    searchHosts.push({ host: this.page, tag: 'main-page' });

    const countVisible = async (host: Page | Frame): Promise<number> => {
      const loc = host.locator(VISIBLE_POPPER_OPTION_SELECTOR);
      if (typeof loc?.count === 'function') {
        return loc.count().catch(() => 0);
      }
      return (await loc?.first?.()?.isVisible?.().catch(() => false)) ? 1 : 0;
    };

    const deadline = Date.now() + timeout;
    while (Date.now() <= deadline) {
      for (const { host, tag } of searchHosts) {
        const options = host.locator(VISIBLE_POPPER_OPTION_SELECTOR);
        const target = optionText ? options.filter({ hasText: optionText }).first() : options.first();
        if (await target.isVisible().catch(() => false)) {
          const sameFrameVisible = hasDistinctFrame ? await countVisible(sameFrameRoot) : 0;
          const mainPageVisible = await countVisible(this.page);
          return {
            option: target,
            host,
            popperScope: tag,
            popperDiagnostics: {
              scopeType,
              sameFrameVisible: tag === 'same-frame' ? Math.max(1, sameFrameVisible) : sameFrameVisible,
              mainPageVisible: tag === 'main-page' ? Math.max(1, mainPageVisible) : mainPageVisible,
            },
          };
        }
      }
      if (Date.now() >= deadline) break;
      await this.page.waitForTimeout?.(150);
    }

    throw new Error(
      `ElementPlusAdapter.selectOption 未在下拉弹层中找到可见选项（option="${optionText || '<first>'}"，超时 ${timeout}ms）`,
    );
  }

  /**
   * 轮询等待目标下拉弹层完成收起（解决 Element Plus 300ms el-zoom-in-top 退场动画与 DOM 残留导致的竞态误报）：
   *   1) 常规路径：被点 option 不可见（或 opacity=0 / 脱离文档）且无 aria-hidden="false" 的活跃弹层项，立即返回 true；
   *   2) 微前端残留路径：超过 350ms 退场窗口后，若目标 option 所属 .el-popper 已置 aria-hidden="true" 且无活跃展开弹层，
   *      判定为“已收起（仅 DOM 残留）”，返回 true；
   *   3) 若在 closeTimeoutMs 内弹层始终保持展开态，如实返回 false（绝不假绿）。
   */
  private async waitPopperClosed(
    host: Page | Frame,
    clickedOption: Locator,
    closeTimeoutMs: number,
  ): Promise<boolean> {
    const started = Date.now();
    const deadline = started + Math.max(400, closeTimeoutMs);

    while (Date.now() <= deadline) {
      const activeOpen = await host
        .locator(OPEN_POPPER_CHECK_SELECTOR)
        .first()
        .isVisible()
        .catch(() => false);

      const optionVisible = await clickedOption.isVisible().catch(() => false);
      if (!activeOpen && !optionVisible) {
        return true;
      }

      if (!activeOpen && typeof clickedOption.evaluate === 'function') {
        const domState = await clickedOption
          .evaluate(
            (el: Element) => {
              if (!el || !el.isConnected) return { hidden: true, ariaHiddenResidue: true };
              const style = window.getComputedStyle(el);
              const popper = el.closest('.el-popper');
              const popperStyle = popper ? window.getComputedStyle(popper) : null;
              const hidden =
                style.display === 'none' ||
                style.visibility === 'hidden' ||
                Number(style.opacity) === 0 ||
                popperStyle?.display === 'none' ||
                popperStyle?.visibility === 'hidden' ||
                (popperStyle ? Number(popperStyle.opacity) === 0 : false);
              const ariaHiddenResidue = popper?.getAttribute('aria-hidden') === 'true';
              return { hidden, ariaHiddenResidue };
            },
            undefined,
            { timeout: 250 },
          )
          .catch(() => null);

        if (domState?.hidden) {
          return true;
        }
        // 已完整度过 Element Plus 300ms 退场过渡期且 .el-popper 明确标 aria-hidden="true"，判定为已收起
        if (domState?.ariaHiddenResidue && Date.now() - started >= 350) {
          return true;
        }
        // 若 evaluate 因元素恰好在过渡结束瞬间消失而超时，立即复核可见性避免白等
        if (!domState && !(await clickedOption.isVisible().catch(() => false))) {
          return true;
        }
      }

      if (Date.now() >= deadline) break;
      await this.page.waitForTimeout?.(100);
    }

    return false;
  }

  /**
   * 选择 Element Plus 下拉框选项（兼容表单页/列表页无 .el-form-item、只读 el-select 与双 Frame Teleport 弹层；
   * 强制排除 .el-pagination 分页器与跨字段误匹配，并轮询等待 300ms 退场动画收起）。
   * 若不传 optionText，则选中第一个可见非禁用选项。
   */
  async selectOption(
    scope: ScopeLike,
    labelText: string,
    optionText = '',
    options: SelectOptionParams = {},
  ): Promise<SelectOptionResult> {
    const { timeout = 10_000, verifyClosed = true, closeTimeoutMs = 2_000, strictFormItem = false } = options;

    // P1 / P16：展开任何 Element Plus 下拉前先清理引导遮罩，防止清理触发外部点击导致下拉瞬间收起
    await dismissDriverGuide(this.page).catch(() => {});

    const { container, matchedBy } = await this.resolveSelectContainer(scope, labelText, timeout, {
      strictFormItem,
    });

    // P21：点击外层 .el-select 容器而非内层容易被遮挡的 combobox input
    await this.driver.safeClick(container, { timeout });

    const { option, host, popperScope, popperDiagnostics } = await this.waitVisiblePopperOption(
      scope,
      optionText,
      timeout,
    );
    const pickedText = (await option.innerText().catch(() => '')).trim();
    await this.driver.safeClick(option, { timeout, centerScroll: false });

    const popperClosed = verifyClosed ? await this.waitPopperClosed(host, option, closeTimeoutMs) : true;

    const fallbackWarning = Boolean(String(labelText || '').trim()) && matchedBy !== 'form-item';
    return { pickedText, popperClosed, matchedBy, fallbackWarning, popperScope, popperDiagnostics };
  }

  /** P6：前置树形末级叶子选择（解锁默认 is-disabled 的工具栏按钮） */
  async pickTreeLeaf(scope: ScopeLike, labelText: string, waitMs = 1200): Promise<string> {
    await dismissDriverGuide(this.page).catch(() => {});
    return pickTreeLeafHelper(scope as Page, labelText, { waitMs });
  }

  /** P8：精确读取目标字段自身校验报错（区分 selfError 与 otherErrors） */
  async readFieldError(scope: ScopeLike, labelText: string): Promise<FieldValidationResult> {
    return readFieldValidationError(scope as Page, labelText);
  }

  /** P4：安全关闭当前 Element Plus 弹窗或抽屉（Esc -> 取消/关闭按钮） */
  async closeDialog(scope?: ScopeLike): Promise<boolean> {
    return ensureDialogClosed(this.page, (scope || this.page) as Page);
  }

  /** P22：清空已记录的 toast 历史（每次保存前调用） */
  async clearToasts(): Promise<void> {
    await clearRecordedToasts(this.page);
  }

  /** P22：双通道轮询等待命中指定模式的 .el-message toast（实时 DOM + sessionStorage 记录器） */
  async waitToast(
    pattern: string | RegExp,
    options: { timeoutMs?: number; intervalMs?: number } = {},
  ): Promise<ToastMatchResult> {
    return waitForToastMatch(this.page, pattern, options);
  }
}
