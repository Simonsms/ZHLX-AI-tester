/**
 * 微前端极简 POM 基类（BaseMicroPage）
 *
 * 吸收 DrissionPage 面向业务的极简操作体验，同时严格固化企业微前端工程红线：
 *   1. 子应用作用域隔离与延迟挂载防抖：
 *      - 若指定 subAppName，锁定 micro-app[name="..."] 防多子应用 keep-alive 串扰；
 *      - 若未指定或 DOM 落在延迟渲染的子 iframe（如主文档 t=2.4s 已有壳节点而子 frame t=3.2s 才渲染出按钮），
 *        waitForReadyScope 会持续重探 resolveScope() 直至目标业务控件真实可见，彻底消灭首跑抖动；
 *   2. 表单输入一律按前置标签锚定（P7/P20，严禁 getByPlaceholder('请输入')），底层走 MicroAppDriver.safeFill；
 *   3. 列表查询一律先等目标查询按钮在正确作用域就绪，再挂 waitForResponse 触发查询（P17），显式返回防假绿结构；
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
import {
  ElementPlusAdapter,
  buildSelectCandidates,
  type FieldValidationResult,
  type SelectOptionParams,
  type SelectOptionResult,
  type SelectProbeResult,
  type ToastMatchResult,
} from '../components/element-plus.ts';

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

  /** P4 + P5：路由直达并等待微前端业务容器（及可选关键按钮）稳定挂载 */
  async open(
    route: string,
    opts: { settleMs?: number; readyTimeoutMs?: number; readyButtonRe?: RegExp } = {},
  ): Promise<Locator | Frame> {
    const baseURL = this.options.baseURL || process.env.APP_BASE_URL || this.page.url() || 'http://127.0.0.1';
    // A3 优化：若已传入 readyButtonRe，直接由 waitForReadyScope 命中即放行（settleMs=0）；否则压缩默认 settleMs 至 300ms
    const defaultSettleMs = opts.readyButtonRe ? 0 : 300;
    await navigateToModuleRoute(this.page, baseURL, route, { settleMs: opts.settleMs ?? defaultSettleMs });
    const envReadyMs = Number(process.env.POC_READY_TIMEOUT_MS || 0);
    const timeoutMs = opts.readyTimeoutMs ?? Math.max(20_000, Number.isFinite(envReadyMs) ? envReadyMs : 0);
    if (opts.readyButtonRe) {
      return this.waitForReadyScope(
        (scope) => scope.getByRole('button', { name: opts.readyButtonRe as RegExp }).first(),
        { timeoutMs },
      );
    }
    return this.resolveScope(timeoutMs);
  }

  /**
   * 锁定当前微前端业务作用域：
   *   1) 若配置了 subAppName 且主文档存在 micro-app[name="..."]，直接返回该容器 Locator（防 keep-alive 串扰）；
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

  /**
   * 抗双 Frame 延迟挂载轮询（修复主文档壳节点先于子 iframe 出现导致误锁旧 scope 的首跑抖动）：
   * 周期性重探当前微前端作用域（同时兼容主文档与延迟渲染的子 iframe），直到目标关键控件真实可见。
   */
  async waitForReadyScope(
    probeLocatorFactory: (scope: Locator | Frame) => Locator,
    opts: { initialScope?: Locator | Frame; timeoutMs?: number; intervalMs?: number } = {},
  ): Promise<Locator | Frame> {
    const timeoutMs = opts.timeoutMs ?? 20_000;
    const intervalMs = opts.intervalMs ?? 350;
    const deadline = Date.now() + timeoutMs;

    let currentScope: Locator | Frame = opts.initialScope || (await this.resolveScope(Math.min(timeoutMs, 3_000)));
    while (Date.now() <= deadline) {
      const target = probeLocatorFactory(currentScope);
      if (await target.isVisible().catch(() => false)) {
        return currentScope;
      }
      // 同步扫描所有存活子 frame，避免主文档已有 1 个外壳节点时死等主文档而错过延迟挂载的子 iframe
      const frames = typeof this.page.frames === 'function' ? this.page.frames() : [];
      for (const f of frames) {
        if (f.isDetached?.()) continue;
        if (await probeLocatorFactory(f).isVisible().catch(() => false)) {
          return f;
        }
      }
      if (Date.now() >= deadline) break;
      await this.page.waitForTimeout?.(intervalMs);
      currentScope = await this.resolveScope(Math.min(1500, Math.max(300, deadline - Date.now())));
    }
    return currentScope;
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

  /**
   * 跨主文档与存活子 Frame 预检目标标签是否绑定非分页器 .el-select（用于前置诊断，不触发点击）。
   * 默认超时 10s 覆盖微前端冷挂载耗时（~5s），一旦命中 select 或 input-not-select 立即提前返回，不拖慢快页面。
   */
  async probeSelect(
    scope: Locator | Frame | Page,
    labelText: string,
    opts: { timeoutMs?: number; intervalMs?: number; strictFormItem?: boolean } = {},
  ): Promise<SelectProbeResult & { scope: Locator | Frame }> {
    const timeoutMs = opts.timeoutMs ?? 10_000;
    const intervalMs = opts.intervalMs ?? 250;
    const deadline = Date.now() + timeoutMs;
    const probeOpts = { strictFormItem: opts.strictFormItem };
    let lastInputScope: Locator | Frame | null = null;

    while (Date.now() <= deadline) {
      const scopes: Array<Locator | Frame> = [scope as Locator | Frame];
      const frames = typeof this.page.frames === 'function' ? this.page.frames() : [];
      for (const f of frames) {
        if (!f.isDetached?.() && !scopes.includes(f)) {
          scopes.push(f);
        }
      }

      for (const s of scopes) {
        const res = await this.ep.probeSelectContainer(s, labelText, probeOpts);
        if (res.found) {
          return { ...res, scope: s };
        }
        if (res.detectedKind === 'input-not-select' && !lastInputScope) {
          lastInputScope = s;
        }
      }

      // 若已明确看到该标签在页面中对应 .el-input，且所有 frame 均无同名 .el-select，提前结束等待
      if (lastInputScope) {
        return { found: false, matchedBy: null, detectedKind: 'input-not-select', scope: lastInputScope };
      }

      if (Date.now() >= deadline) break;
      await this.page.waitForTimeout?.(intervalMs);
    }

    return { found: false, matchedBy: null, detectedKind: 'not-found', scope: scope as Locator | Frame };
  }

  /** Element Plus 下拉选值（抗子 iframe 延迟挂载 + 兼容表单页/列表页无 .el-form-item + 硬排除分页器 + 双 Frame Teleport 弹层） */
  async select(
    scope: Locator | Frame | Page,
    labelText: string,
    optionText = '',
    opts: SelectOptionParams = {},
  ): Promise<SelectOptionResult> {
    const timeout = opts.timeout ?? 10_000;
    const probeOpts = { strictFormItem: opts.strictFormItem };

    // 按 form-item -> label-ancestor -> label-sibling 优先级同轮跨主/子 frame 探测，命中即走，避免在 0 form-item 页面白等 3 秒
    const findFirstMatchingScope = async (initial: Locator | Frame): Promise<Locator | Frame | null> => {
      const scopes: Array<Locator | Frame> = [initial];
      const frames = typeof this.page.frames === 'function' ? this.page.frames() : [];
      for (const f of frames) {
        if (!f.isDetached?.() && !scopes.includes(f)) scopes.push(f);
      }
      for (const s of scopes) {
        for (const c of buildSelectCandidates(s, labelText, probeOpts)) {
          if (await c.locator.isVisible().catch(() => false)) {
            return s;
          }
        }
      }
      return null;
    };

    const probeDeadline = Date.now() + Math.min(timeout, 3_000);
    let finalScope: Locator | Frame = scope as Locator | Frame;
    while (Date.now() <= probeDeadline) {
      const hit = await findFirstMatchingScope(finalScope);
      if (hit) {
        finalScope = hit;
        break;
      }
      if (Date.now() >= probeDeadline) break;
      await this.page.waitForTimeout?.(250);
    }

    return this.ep.selectOption(finalScope, labelText, optionText, opts);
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

  /**
   * P17：先轮询等待含【查询】按钮的微前端作用域真正就绪，再填写筛选条件并触发查询，
   * 强等业务列表接口返回后统计行数（彻底消除子 iframe 延迟挂载抖动与 NO_API 假绿）。
   */
  async searchList(
    scope: Locator | Frame | Page,
    filters: Record<string, string>,
    apiPattern: RegExp | string | ((res: Response) => boolean),
    opts: { timeout?: number; settleMs?: number; queryButtonRe?: RegExp } = {},
  ): Promise<SearchListResult> {
    const queryButtonRe = opts.queryButtonRe || /查\s*询/;
    const timeout = opts.timeout ?? 20_000;
    const initialQueryBtn = scope.getByRole('button', { name: queryButtonRe }).first();
    const alreadyReady = await initialQueryBtn.isVisible().catch(() => false);
    const readyScope = alreadyReady
      ? (scope as Locator | Frame)
      : await this.waitForReadyScope(
          (s) => s.getByRole('button', { name: queryButtonRe }).first(),
          { initialScope: scope as Locator | Frame, timeoutMs: timeout },
        );

    for (const [label, value] of Object.entries(filters)) {
      await this.fill(readyScope, label, value);
    }
    const queryBtn = readyScope.getByRole('button', { name: queryButtonRe }).first();
    return waitForListReady(this.page, {
      apiPattern,
      scope: readyScope as unknown as Page,
      trigger: () => this.driver.safeClick(queryBtn, { timeout }),
      timeout,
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
