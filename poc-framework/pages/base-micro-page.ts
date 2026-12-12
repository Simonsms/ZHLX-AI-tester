/**
 * 微前端极简 POM 基类（BaseMicroPage）
 *
 * 吸收 DrissionPage 面向业务的极简操作体验，同时严格固化企业微前端工程红线：
 *   1. 子应用作用域隔离：若指定 subAppName，自动锁定 micro-app[name="..."] 防止多子应用 keep-alive 重复元素命中；
 *      若未指定或 DOM 落在显式子 iframe 内，自动走 P5 双态异步探测（resolveMicroAppFrame）；
 *   2. 表单输入一律按前置标签锚定（P7/P20，严禁 getByPlaceholder('请输入')），底层走 MicroAppDriver.safeFill；
 *   3. 列表查询一律先挂 waitForResponse 再触发查询（P17），显式返回 matched/responseOk/rowCount 防假绿；
 *   4. 写操作草稿保存内置安全红线：仅允许匹配「暂存/保存」，绝不触发提交/外部推送/删除，且 0 请求直接标 SUSPECT_BUG。
 */
import type { Frame, Locator, Page, Response } from '@playwright/test';
import {
  dismissDriverGuide,
  navigateToModuleRoute,
  waitForMicroAppReady,
  locateInputByLabel,
  clickSectionAnchor,
  clickToolbarOrMoreAction,
  waitForListReady,
} from '../../reusable-kit/src/web-e2e-helper.mjs';
import { MicroAppDriver, type SafeFillOptions, type SafeFillResult } from '../core/micro-app-driver.ts';
import { ElementPlusAdapter, type FieldValidationResult, type ToastMatchResult } from '../components/element-plus.ts';

export interface MicroPageOptions {
  baseURL?: string;
  /** 可选 micro-app[name="..."] 属性，启用后自动隔离多子应用 keep-alive DOM */
  subAppName?: string;
  /** 子应用隐藏沙箱 iframe 选择器（供 safeFill 同 Realm 注入使用） */
  subAppIframeSelector?: string;
  /** 显式业务子 iframe 名称候选（兼容双态挂载） */
  frameNames?: string[];
}

export interface SearchListResult {
  matched: boolean;
  responseStatus: number;
  responseUrl: string;
  responseOk: boolean;
  rowCount: number;
  durationMs: number;
}

export interface SaveDraftOptions {
  buttonRe?: RegExp;
  timeout?: number;
  toastPattern?: RegExp | string;
  toastTimeoutMs?: number;
  checkFieldLabel?: string;
}

export interface SaveDraftResult {
  saved: boolean;
  suspectBug: boolean;
  status: number;
  method: string;
  url: string;
  toast: ToastMatchResult;
  validation: FieldValidationResult | null;
}

const FORBIDDEN_ACTION_RE = /提交|外部推送|作废|删除|终审|审批通过/;

export class BaseMicroPage {
  protected readonly page: Page;
  protected readonly driver: MicroAppDriver;
  protected readonly ep: ElementPlusAdapter;
  protected readonly options: MicroPageOptions;

  constructor(page: Page, driver?: MicroAppDriver, ep?: ElementPlusAdapter, options: MicroPageOptions = {}) {
    this.page = page;
    this.driver = driver || new MicroAppDriver(page);
    this.ep = ep || new ElementPlusAdapter(page, this.driver);
    this.options = options;
  }

  /** P4 + P5：路由直达并等待微前端业务容器稳定挂载 */
  async open(route: string, opts: { settleMs?: number; readyTimeoutMs?: number } = {}): Promise<Locator | Frame> {
    const baseURL = this.options.baseURL || process.env.APP_BASE_URL || this.page.url() || 'http://127.0.0.1';
    await navigateToModuleRoute(this.page, baseURL, route, { settleMs: opts.settleMs ?? 1200 });
    return this.resolveScope(opts.readyTimeoutMs ?? 20_000);
  }

  /**
   * 锁定当前微前端业务作用域：
   *   1) 若配置了 subAppName 且主文档存在可见的 micro-app[name="..."]，直接返回该容器 Locator（防 keep-alive 串扰）；
   *   2) 否则走 P5 waitForMicroAppReady 异步双态探测（兼容子 iframe 与主文档 <micro-app>）。
   */
  async resolveScope(timeoutMs = 20_000): Promise<Locator | Frame> {
    if (this.options.subAppName) {
      const scoped = this.page.locator(`micro-app[name="${this.options.subAppName}"]`).first();
      const count = await scoped.count().catch(() => 0);
      if (count > 0) {
        await dismissDriverGuide(this.page).catch(() => {});
        return scoped;
      }
    }
    const frame = await waitForMicroAppReady(this.page, {
      timeoutMs,
      frameNames: this.options.frameNames,
    });
    await dismissDriverGuide(this.page).catch(() => {});
    return frame;
  }

  /** P7/P20：按前置业务标签锚定输入框（严禁 getByPlaceholder('请输入')） */
  input(scope: Locator | Frame | Page, labelText: string): Locator {
    return locateInputByLabel(scope as Page, labelText);
  }

  /** 沙箱安全填写指定标签对应的输入框（自动透传子应用隐藏 iframe 选择器） */
  async fill(
    scope: Locator | Frame | Page,
    labelText: string,
    value: string,
    opts: SafeFillOptions = {},
  ): Promise<SafeFillResult> {
    const locator = this.input(scope, labelText);
    const iframeSelector =
      opts.subAppIframeSelector ??
      this.options.subAppIframeSelector ??
      (this.options.subAppName ? `iframe[name="${this.options.subAppName}"]` : undefined);

    return this.driver.safeFill(locator, value, {
      ...opts,
      subAppIframeSelector: iframeSelector,
    });
  }

  /** Element Plus 下拉选值（兼容只读下拉与 Teleport 弹层） */
  async select(
    scope: Locator | Frame | Page,
    labelText: string,
    optionText = '',
  ): Promise<{ pickedText: string; popperClosed: boolean }> {
    return this.ep.selectOption(scope, labelText, optionText);
  }

  /** 安全点击业务按钮（禁止误触提交/外部推送/删除等高危动作；工具栏不可见时自动回退「更多」菜单） */
  async clickButton(
    scope: Locator | Frame | Page,
    actionName: string,
    opts: { allowHighRisk?: boolean; timeout?: number } = {},
  ): Promise<string> {
    if (!opts.allowHighRisk && FORBIDDEN_ACTION_RE.test(actionName)) {
      throw new Error(`BaseMicroPage 安全拦截：试点期禁止自动触发高危动作「${actionName}」`);
    }
    const nameRe = new RegExp(`^\\s*${String(actionName).split('').join('\\s*')}\\s*$`);
    const direct = scope.getByRole('button', { name: nameRe }).first();
    if (await direct.isVisible().catch(() => false)) {
      const clickRes = await this.driver.safeClick(direct, { timeout: opts.timeout });
      return `direct:${clickRes.strategy}`;
    }
    return clickToolbarOrMoreAction(scope as Page, actionName, { timeout: opts.timeout });
  }

  /** P9：点击长表单左侧「区域导航」锚点 */
  async jumpToSection(scope: Locator | Frame | Page, sectionTitle: string): Promise<void> {
    await clickSectionAnchor(scope as Page, sectionTitle);
  }

  /** P17：填写筛选条件并点击【查询】，强等业务列表接口返回后统计行数（严防 NO_API 假绿） */
  async searchList(
    scope: Locator | Frame | Page,
    filters: Record<string, string>,
    apiPattern: RegExp | string | ((res: Response) => boolean),
    opts: { timeout?: number; settleMs?: number; queryButtonRe?: RegExp } = {},
  ): Promise<SearchListResult> {
    for (const [label, value] of Object.entries(filters)) {
      await this.fill(scope, label, value);
    }
    const queryBtn = scope.getByRole('button', { name: opts.queryButtonRe || /查\s*询/ }).first();
    return waitForListReady(this.page, {
      apiPattern,
      scope: scope as Page,
      trigger: () => this.driver.safeClick(queryBtn),
      timeout: opts.timeout ?? 20_000,
      settleMs: opts.settleMs ?? 500,
    });
  }

  /**
   * 写操作草稿保存闭环（仅允许暂存/保存）：
   *   1) 清空旧 toast 记录（P22）；
   *   2) 先挂 POST/PUT 响应监听再 safeClick 保存按钮（P17）；
   *   3) 若 0 写请求 + 无成功 toast + 无表单校验错误，显式标记 suspectBug=true，严禁假绿。
   */
  async saveDraft(
    scope: Locator | Frame | Page,
    saveApiPattern: RegExp | string,
    opts: SaveDraftOptions = {},
  ): Promise<SaveDraftResult> {
    const buttonRe = opts.buttonRe || /^(暂\s*存|保\s*存)$/;
    const saveBtn = scope.getByRole('button', { name: buttonRe }).first();
    await this.ep.clearToasts();

    const apiRes = await this.driver.clickAndWaitApi(saveBtn, saveApiPattern, {
      methods: ['POST', 'PUT'],
      timeout: opts.timeout ?? 15_000,
      throwOnFailure: false,
    });

    const validation = opts.checkFieldLabel
      ? await this.ep.readFieldError(scope, opts.checkFieldLabel)
      : null;
    const toast = await this.ep.waitToast(opts.toastPattern || /成功|已保存|暂存/, {
      timeoutMs: opts.toastTimeoutMs ?? 3_000,
      intervalMs: 200,
    });

    const hasValidationErr = Boolean(validation && validation.allErrors.length > 0);
    const suspectBug = !apiRes.matched && !toast.matched && !hasValidationErr;
    const saved = apiRes.matched && apiRes.ok && !hasValidationErr;

    return {
      saved,
      suspectBug,
      status: apiRes.status,
      method: apiRes.method,
      url: apiRes.url,
      toast,
      validation,
    };
  }
}
