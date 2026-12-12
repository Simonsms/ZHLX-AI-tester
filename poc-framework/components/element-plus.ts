/**
 * Element Plus 组件适配器（ElementPlusAdapter）
 *
 * 重点解决微前端场景下的 Element Plus 4 类高频痛点：
 *   1. Teleport 弹层定位：el-select / el-dropdown / el-dialog 常 Teleport 至主文档 body 或 <micro-app-body>，
 *      统一优先锁定可见弹层 .el-popper[aria-hidden="false"]，避免点中隐藏的历史 keep-alive 下拉节点；
 *   2. 只读 el-select 容器点击（P21）：内层 combobox 常被 placeholder 遮挡，须点击外层 .el-select 容器展开；
 *   3. 表单校验自错精准隔离（P8）：区分当前字段 selfError 与其他必填项 otherErrors，杜绝串扰假绿；
 *   4. 短寿命 3s Toast 双通道捕获（P22）：结合实时 DOM 与 MutationObserver+sessionStorage 记录器，SPA 跳转不漏捕。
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

/** 当 scope 是 Locator（如 micro-app[name="..."]）时，filter({ has }) 必须传入根 Page 的相对 locator，避免重复拼接外层前缀 */
function relativeRoot(scope: ScopeLike, fallbackPage: Page): Page | Frame {
  const maybeLocator = scope as Locator;
  if (typeof maybeLocator.page === 'function') {
    return maybeLocator.page();
  }
  return (scope as Page | Frame) || fallbackPage;
}

export class ElementPlusAdapter {
  private readonly page: Page;
  private readonly driver: MicroAppDriver;

  constructor(page: Page, driver?: MicroAppDriver) {
    this.page = page;
    this.driver = driver || new MicroAppDriver(page);
  }

  /**
   * 选择 Element Plus 下拉框选项（兼容只读 el-select 与 Teleport 至 body / <micro-app-body> 的弹层）。
   * 若不传 optionText，则选中第一个可见非禁用选项。
   */
  async selectOption(
    scope: ScopeLike,
    labelText: string,
    optionText = '',
    options: SelectOptionParams = {},
  ): Promise<{ pickedText: string; popperClosed: boolean }> {
    const { timeout = 10_000, verifyClosed = true } = options;
    const clean = String(labelText || '').trim();

    // P1 / P16：展开任何 Element Plus 下拉前先清理引导遮罩，防止清理触发外部点击导致下拉瞬间收起
    await dismissDriverGuide(this.page).catch(() => {});

    const relRoot = relativeRoot(scope, this.page);
    const selectContainer = clean
      ? scope
          .locator('.el-form-item, [class*="form-item"]')
          .filter({ has: relRoot.locator('.el-form-item__label, label', { hasText: clean }) })
          .locator('.el-select')
          .first()
      : scope.locator('.el-select').first();

    // P21：点击外层 .el-select 容器而非内层容易被遮挡的 combobox input
    await this.driver.safeClick(selectContainer, { timeout });

    // Teleport 弹层通常挂载于主文档 body 或 <micro-app-body>，故在 page 级统一检索可见非禁用选项
    const visibleOptions = this.page.locator(VISIBLE_POPPER_OPTION_SELECTOR);

    const target = optionText
      ? visibleOptions.filter({ hasText: optionText }).first()
      : visibleOptions.first();

    await target.waitFor({ state: 'visible', timeout });
    const pickedText = (await target.innerText().catch(() => '')).trim();
    await this.driver.safeClick(target, { timeout, centerScroll: false });

    let popperClosed = true;
    if (verifyClosed) {
      await this.page.waitForTimeout?.(200);
      const stillOpen = await this.page
        .locator('.el-popper[aria-hidden="false"] .el-select-dropdown__item:visible')
        .first()
        .isVisible()
        .catch(() => false);
      popperClosed = !stillOpen;
    }

    return { pickedText, popperClosed };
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
