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
}

export interface SelectOptionResult {
  pickedText: string;
  popperClosed: boolean;
  matchedBy: 'form-item' | 'label-ancestor' | 'label-sibling' | 'first-select';
  popperScope: 'same-frame' | 'main-page';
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

const OPEN_POPPER_CHECK_SELECTOR =
  '.el-popper[aria-hidden="false"] .el-select-dropdown__item:visible, .el-select-dropdown:visible .el-select-dropdown__item:visible';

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

/**
 * 构造按标签定位 .el-select 的多结构候选定位器（全单条 XPath，0 跨 frame 风险）：
 *   1) 标准表单：.el-form-item 内含目标标签的 .el-select；
 *   2) 列表搜索栏近邻容器：最内层标签节点的 1~3 层父容器内的 .el-select；
 *   3) 列表搜索栏兄弟结构：最内层标签节点后紧跟的第一个 .el-select。
 */
export function buildSelectCandidates(
  scope: ScopeLike,
  labelText: string,
): Array<{ via: SelectOptionResult['matchedBy']; locator: Locator }> {
  const clean = String(labelText || '').trim();
  if (!clean) {
    return [{ via: 'first-select', locator: scope.locator('.el-select').first() }];
  }

  const lit = xpathLiteral(clean);
  const selectPred = 'contains(concat(" ",normalize-space(@class)," ")," el-select ")';
  const leafLabel = `.//*[contains(normalize-space(),${lit}) and not(.//*[contains(normalize-space(),${lit})])]`;

  return [
    {
      via: 'form-item',
      locator: scope
        .locator(`xpath=.//*[contains(@class,"form-item")][.//*[contains(normalize-space(),${lit})]]//*[${selectPred}]`)
        .first(),
    },
    {
      via: 'label-ancestor',
      locator: scope
        .locator(`xpath=${leafLabel}/ancestor::*[position()<=3][.//*[${selectPred}]][1]//*[${selectPred}][1]`)
        .first(),
    },
    {
      via: 'label-sibling',
      locator: scope.locator(`xpath=${leafLabel}/following::*[${selectPred}][1]`).first(),
    },
  ];
}

export class ElementPlusAdapter {
  private readonly page: Page;
  private readonly driver: MicroAppDriver;

  constructor(page: Page, driver?: MicroAppDriver) {
    this.page = page;
    this.driver = driver || new MicroAppDriver(page);
  }

  /**
   * 轮询定位目标 .el-select 容器（支持标准表单与无 .el-form-item 的列表搜索栏，零跨 frame 报错）
   */
  private async resolveSelectContainer(
    scope: ScopeLike,
    labelText: string,
    timeout: number,
  ): Promise<{ container: Locator; matchedBy: SelectOptionResult['matchedBy'] }> {
    const candidates = buildSelectCandidates(scope, labelText);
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

    throw new Error(
      `ElementPlusAdapter.selectOption 未找到可见的 .el-select 容器（label="${labelText}"，` +
        `已尝试 form-item / label-ancestor / label-sibling，超时 ${timeout}ms）`,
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
  ): Promise<{ option: Locator; host: Page | Frame; popperScope: SelectOptionResult['popperScope'] }> {
    const sameFrameRoot = relativeRoot(scope, this.page);
    const searchHosts: Array<{ host: Page | Frame; tag: SelectOptionResult['popperScope'] }> = [];
    if (sameFrameRoot && sameFrameRoot !== this.page) {
      searchHosts.push({ host: sameFrameRoot, tag: 'same-frame' });
    }
    searchHosts.push({ host: this.page, tag: 'main-page' });

    const deadline = Date.now() + timeout;
    while (Date.now() <= deadline) {
      for (const { host, tag } of searchHosts) {
        const options = host.locator(VISIBLE_POPPER_OPTION_SELECTOR);
        const target = optionText ? options.filter({ hasText: optionText }).first() : options.first();
        if (await target.isVisible().catch(() => false)) {
          return { option: target, host, popperScope: tag };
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
   * 选择 Element Plus 下拉框选项（兼容表单页/列表页无 .el-form-item、只读 el-select 与双 Frame Teleport 弹层）。
   * 若不传 optionText，则选中第一个可见非禁用选项。
   */
  async selectOption(
    scope: ScopeLike,
    labelText: string,
    optionText = '',
    options: SelectOptionParams = {},
  ): Promise<SelectOptionResult> {
    const { timeout = 10_000, verifyClosed = true } = options;

    // P1 / P16：展开任何 Element Plus 下拉前先清理引导遮罩，防止清理触发外部点击导致下拉瞬间收起
    await dismissDriverGuide(this.page).catch(() => {});

    const { container, matchedBy } = await this.resolveSelectContainer(scope, labelText, timeout);

    // P21：点击外层 .el-select 容器而非内层容易被遮挡的 combobox input
    await this.driver.safeClick(container, { timeout });

    const { option, host, popperScope } = await this.waitVisiblePopperOption(scope, optionText, timeout);
    const pickedText = (await option.innerText().catch(() => '')).trim();
    await this.driver.safeClick(option, { timeout, centerScroll: false });

    let popperClosed = true;
    if (verifyClosed) {
      await this.page.waitForTimeout?.(200);
      const stillOpen = await host
        .locator(OPEN_POPPER_CHECK_SELECTOR)
        .first()
        .isVisible()
        .catch(() => false);
      popperClosed = !stillOpen;
    }

    return { pickedText, popperClosed, matchedBy, popperScope };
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
