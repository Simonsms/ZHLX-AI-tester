/**
 * 微前端沙箱强韧驱动层（MicroAppDriver）
 *
 * 设计来源：吸收 DrissionPage 面向复杂前端的强韧交互思路，并融合 V1.0 内网 22 条实测纪律（P1/P7/P9/P16/P17）：
 *   1. safeClick：先清 driver.js + el-tour 遮罩 -> 原生 CDP 点击 -> 遇跨 Realm target_covered/overlay 误判时，
 *      确认元素可见且未 disabled -> 视口居中滚动避开底部悬浮栏 -> boundingBox 中心硬件鼠标坐标点击。
 *   2. safeFill：解决 micro-app iframe 沙箱跨 Realm 导致 Vue 3 v-model 不响应的问题：
 *      - ASCII 走真实键盘序列（pressSequentially）触发原生 keydown/input/keyup；
 *      - 中文/非 ASCII 优先通过子应用隐藏 iframe.contentWindow 构造同 Realm 原型 setter + Event；
 *      - 无隐藏 iframe 时回退模拟真实 IME 合成事件周期（compositionstart -> input -> compositionend）；
 *      - 末尾失焦 blur + 回读值校验，杜绝“表面填上但 v-model 为空”的假填坑。
 *   3. clickAndWaitApi：动作与 page.waitForResponse 强绑定，彻底杜绝 waitForTimeout 死等与 NO_API 假绿。
 */
import type { Locator, Page, Response } from '@playwright/test';
import { dismissDriverGuide } from '../../reusable-kit/src/web-e2e-helper.mjs';

export type ClickStrategy = 'native' | 'after-dismiss-guide' | 'coordinate-fallback';
export type FillStrategy = 'native-fill' | 'press-sequentially' | 'iframe-realm' | 'cdp-keyboard' | 'ime-composition';
export type ActionErrorCode = 'ACTION_PRE_DISPATCH_TIMEOUT' | 'ACTION_MAY_HAVE_COMMITTED';

/**
 * 源自 e2e-inc/e2e (`actions.ts`) 的动作提交不确定性异常分类：
 *   - ACTION_PRE_DISPATCH_TIMEOUT：动作发出前超时，可安全重试；
 *   - ACTION_MAY_HAVE_COMMITTED：点击/提交已派发后超时或页面销毁，严禁盲目重试防业务双写。
 */
export class ActionDispatchedError extends Error {
  readonly code: ActionErrorCode;
  readonly retryable: boolean;
  readonly phase: 'pre-dispatch' | 'post-dispatch';

  constructor(
    code: ActionErrorCode,
    message: string,
    opts?: { retryable?: boolean; cause?: unknown },
  ) {
    super(message);
    this.name = 'ActionDispatchedError';
    this.code = code;
    this.phase = code === 'ACTION_MAY_HAVE_COMMITTED' ? 'post-dispatch' : 'pre-dispatch';
    this.retryable = opts?.retryable ?? (code !== 'ACTION_MAY_HAVE_COMMITTED');
    if (opts?.cause !== undefined) {
      (this as { cause?: unknown }).cause = opts.cause;
    }
  }
}

const POST_DISPATCH_ERROR_RE =
  /ACTION_MAY_HAVE_COMMITTED|Execution context was destroyed|frame was detached|Target page, context or browser has been closed|Target closed|navigation interrupted/i;

export function isActionMayHaveCommittedError(err: unknown): boolean {
  if (err instanceof ActionDispatchedError) {
    return err.code === 'ACTION_MAY_HAVE_COMMITTED';
  }
  const msg = err instanceof Error ? err.message : String(err || '');
  return POST_DISPATCH_ERROR_RE.test(msg);
}

export interface SafeClickOptions {
  timeout?: number;
  nativeTimeout?: number;
  allowCoordinateFallback?: boolean;
  centerScroll?: boolean;
}

export interface SafeClickResult {
  strategy: ClickStrategy;
  box?: { x: number; y: number; width: number; height: number };
}

export interface SafeFillOptions {
  /** auto: 短 ASCII 走 pressSequentially、长纯 ASCII 优先 fill 直注校验，非 ASCII 走同 Realm / IME；native-first: 先试原生 fill 再校验兜底；sandbox-safe: 强制沙箱安全路径 */
  mode?: 'auto' | 'native-first' | 'sandbox-safe';
  /** 子应用隐藏 iframe 选择器，默认自动尝试探测 iframe[name^="micro-app"] */
  subAppIframeSelector?: string;
  /** 是否在失焦后回读断言输入值一致（默认 true） */
  verify?: boolean;
  /** pressSequentially 按键间隔 ms（默认 15） */
  keyDelayMs?: number;
  /** auto 模式下纯 ASCII 改走 fill() 一次注入的字符数阈值（默认 64，解决 256/1000 字符逐键耗时 31~38s 瓶颈） */
  longAsciiFillThreshold?: number;
  /** 非 ASCII 文本在无隐藏 iframe 时是否优先走 CDP Input.dispatchKeyEvent 硬件键盘通道（默认 true） */
  allowCdpKeyboard?: boolean;
  timeout?: number;
}

export interface SafeFillResult {
  strategy: FillStrategy;
  value: string;
  verified: boolean;
}

export interface ClickAndWaitApiOptions {
  /** 期望 HTTP 状态码；不传则按 2xx（200~299）判定 */
  expectedStatus?: number;
  /** 允许的 HTTP 方法过滤（例如 ['POST', 'PUT']） */
  methods?: string[];
  timeout?: number;
  /** 未捕获或非预期状态时是否抛出异常（默认 true，防 NO_API 假绿） */
  throwOnFailure?: boolean;
  clickOptions?: SafeClickOptions;
}

export interface ClickAndWaitApiResult {
  matched: boolean;
  ok: boolean;
  status: number;
  method: string;
  url: string;
  clickStrategy: ClickStrategy;
  response: Response | null;
  durationMs: number;
  /** 点击已派发但响应超时/未捕获时置 true，提示上游严禁自动盲目重试防重复提交 */
  mayHaveCommitted?: boolean;
}

const DEFAULT_IFRAME_SELECTOR = 'iframe[name^="micro-app"], micro-app iframe';

export class MicroAppDriver {
  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  /**
   * 沙箱安全点击：
   *   1) 先等元素可见，且明确拒绝点击处于 disabled 状态的按钮（防止坐标兜底盲点灰显按钮导致假操作）；
   *   2) 可选滚动至视口中部（P9 避开底部黑色悬浮栏）；
   *   3) 优先执行原生 CDP click()；失败时先清 driver.js / el-tour 引导遮罩重试一次原生 click()；
   *   4) 若仍报跨 Realm 遮挡误判，降级为 boundingBox 中心硬件鼠标坐标点击（page.mouse.click）。
   */
  async safeClick(locator: Locator, options: SafeClickOptions = {}): Promise<SafeClickResult> {
    const {
      timeout = 10_000,
      nativeTimeout = Math.min(timeout, 5_000),
      allowCoordinateFallback = true,
      centerScroll = true,
    } = options;

    await locator.waitFor({ state: 'visible', timeout });

    // 防盲点禁能按钮：若按钮本身为 disabled / is-disabled，立刻失败报错而非强制坐标点击
    const disabled = await locator.isDisabled?.().catch(() => false);
    if (disabled) {
      throw new Error('safeClick 拒绝执行：目标元素当前处于 disabled 状态（检查 P6 前置条件或权限）');
    }

    if (centerScroll) {
      await locator
        .evaluate((el) => {
          if (typeof el.scrollIntoView === 'function') {
            el.scrollIntoView({ block: 'center', inline: 'center' });
          }
        })
        .catch(() => {});
    }

    try {
      await locator.click({ timeout: nativeTimeout });
      return { strategy: 'native' };
    } catch (firstErr) {
      // P0 #2：若点击已派发导致导航/上下文销毁，动作极可能已提交，禁止重复点击防业务双写
      if (isActionMayHaveCommittedError(firstErr)) {
        throw new ActionDispatchedError(
          'ACTION_MAY_HAVE_COMMITTED',
          `[ACTION_MAY_HAVE_COMMITTED] safeClick 派发后上下文变更/销毁，禁止自动重试防双写：${firstErr instanceof Error ? firstErr.message : String(firstErr)}`,
          { retryable: false, cause: firstErr },
        );
      }

      // P1 / P16：先尝试清理 driver.js 与 Element Plus el-tour 引导遮罩后再重试原生 click()
      const cleaned = await dismissDriverGuide(this.page).catch(() => ({ closed: '', removed: 0 }));
      if (cleaned.closed || cleaned.removed > 0) {
        await this.page.waitForTimeout?.(250);
        try {
          await locator.click({ timeout: nativeTimeout });
          return { strategy: 'after-dismiss-guide' };
        } catch (retryErr) {
          if (isActionMayHaveCommittedError(retryErr)) {
            throw new ActionDispatchedError(
              'ACTION_MAY_HAVE_COMMITTED',
              `[ACTION_MAY_HAVE_COMMITTED] safeClick 清理遮罩重试后上下文变更，禁止继续重试：${retryErr instanceof Error ? retryErr.message : String(retryErr)}`,
              { retryable: false, cause: retryErr },
            );
          }
          // 清理遮罩后若仍触发跨 Realm 拦截，继续进入坐标兜底判断
        }
      }

      if (!allowCoordinateFallback) {
        throw firstErr;
      }

      await locator.scrollIntoViewIfNeeded?.().catch(() => {});
      const box = await locator.boundingBox();
      if (!box || box.width <= 0 || box.height <= 0) {
        throw new Error(`safeClick 失败，无法获取元素有效坐标：${String(firstErr)}`);
      }
      await this.page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      return { strategy: 'coordinate-fallback', box };
    }
  }

  /**
   * 沙箱安全输入：兼容 micro-app iframe 沙箱下跨 Realm 原型隔离与 Vue 3 v-model 双向绑定。
   */
  async safeFill(
    locator: Locator,
    value: string,
    options: SafeFillOptions = {},
  ): Promise<SafeFillResult> {
    const {
      mode = 'auto',
      subAppIframeSelector = DEFAULT_IFRAME_SELECTOR,
      verify = true,
      keyDelayMs = 15,
      longAsciiFillThreshold = 64,
      allowCdpKeyboard = true,
      timeout = 10_000,
    } = options;

    const text = String(value ?? '');
    const hasNonAscii = /[^\x00-\x7F]/.test(text);

    // 可选原生优先模式：先试标准 fill()，若值未落定再无缝落入沙箱安全路径
    if (mode === 'native-first') {
      await locator.waitFor({ state: 'visible', timeout });
      await locator.fill(text, { timeout });
      await locator.blur?.().catch(() => {});
      const current = await locator.inputValue().catch(() => '');
      if (current === text) {
        return { strategy: 'native-fill', value: text, verified: verify };
      }
    }

    // A1 提速路径：auto 模式下对纯 ASCII 超长文本（默认 >64 字符）优先走 locator.fill() 一次注入，
    // 失焦并回读校验一致直接返回；若微前端跨 Realm 导致值未落定再无缝回退到 pressSequentially 慢路径
    if (
      mode === 'auto' &&
      !hasNonAscii &&
      text.length > longAsciiFillThreshold &&
      typeof locator.fill === 'function'
    ) {
      await locator.waitFor({ state: 'visible', timeout });
      const disabled = await locator.isDisabled?.().catch(() => false);
      if (disabled) {
        throw new Error('safeFill 拒绝执行：目标输入框当前处于 disabled 状态');
      }
      await locator.fill(text, { timeout });
      await locator.blur?.().catch(() => {});
      const current = await locator.inputValue().catch(() => '');
      if (current === text) {
        return { strategy: 'native-fill', value: text, verified: verify };
      }
    }

    await this.safeClick(locator, { timeout });

    // 1. 全选并清空旧值
    await this.page.keyboard.press('ControlOrMeta+A');
    await this.page.keyboard.press('Backspace');

    // 2. 按字符特征与沙箱上下文执行输入
    let strategy: FillStrategy;

    if (!hasNonAscii) {
      await locator.pressSequentially(text, { delay: keyDelayMs });
      strategy = 'press-sequentially';
    } else {
      const injectedViaIframe = await this.fillViaSameRealmIframe(locator, text, subAppIframeSelector);
      if (injectedViaIframe) {
        strategy = 'iframe-realm';
      } else {
        const typedViaCdp = allowCdpKeyboard ? await this.fillViaCdpKeyboard(locator, text) : false;
        if (typedViaCdp) {
          strategy = 'cdp-keyboard';
        } else {
          await this.fillViaImeComposition(locator, text);
          strategy = 'ime-composition';
        }
      }
    }

    // 3. 失焦触发 Element Plus 表单校验，并回读确认值未丢失
    await locator.blur?.().catch(() => {});

    if (verify) {
      const actual = await locator.inputValue();
      if (actual !== text) {
        throw new Error(`safeFill 回读校验失败（strategy=${strategy}）：期望 "${text}"，实际 "${actual}"`);
      }
    }

    return { strategy, value: text, verified: verify };
  }

  /**
   * 尝试通过子应用隐藏 iframe 的同 Realm 原型 setter + Event 触发 Vue 3 响应式。
   * 返回 true 表示找到了同源可用 iframe 并完成注入；返回 false 表示需降级到 IME 合成事件。
   */
  private async fillViaSameRealmIframe(
    locator: Locator,
    val: string,
    iframeSel: string,
  ): Promise<boolean> {
    if (!iframeSel) return false;
    return locator.evaluate(
      (el, arg: { val: string; iframeSel: string }) => {
        const input = el as HTMLInputElement | HTMLTextAreaElement;
        const iframes = Array.from(document.querySelectorAll(arg.iframeSel)) as HTMLIFrameElement[];
        let targetWin: (Window & typeof globalThis) | null = null;
        for (const frame of iframes) {
          try {
            const win = frame.contentWindow as (Window & typeof globalThis) | null;
            if (win && win.Event) {
              targetWin = win;
              break;
            }
          } catch {
            // 跨域 iframe 跳过
          }
        }
        if (!targetWin) return false;

        const proto =
          input.tagName === 'TEXTAREA'
            ? targetWin.HTMLTextAreaElement?.prototype
            : targetWin.HTMLInputElement?.prototype;
        const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : undefined;
        if (setter) {
          setter.call(input, arg.val);
        } else {
          input.value = arg.val;
        }
        input.dispatchEvent(new targetWin.Event('input', { bubbles: true }));
        input.dispatchEvent(new targetWin.Event('change', { bubbles: true }));
        return true;
      },
      { val, iframeSel },
    );
  }

  /**
   * 源自 e2e-inc/e2e (`press-character.ts`) 的非 ASCII / 中文 CDP 硬件键盘派发通道：
   * 通过 Chromium CDP `Input.dispatchKeyEvent` 逐字符发送 `keyDown(text/unmodifiedText)` + `keyUp`，
   * 触发完整原生浏览器键盘与 Vue v-model 输入事件；无 CDP 能力或回读不一致时返回 false 由调用方降级 IME。
   */
  private async fillViaCdpKeyboard(locator: Locator, val: string): Promise<boolean> {
    const ctx = typeof this.page.context === 'function' ? this.page.context() : null;
    const newCdp = (ctx as { newCDPSession?: (p: Page) => Promise<{ send: (m: string, p?: Record<string, unknown>) => Promise<unknown>; detach?: () => Promise<void> }> } | null)?.newCDPSession;
    if (typeof newCdp !== 'function') return false;

    let cdp: { send: (m: string, p?: Record<string, unknown>) => Promise<unknown>; detach?: () => Promise<void> } | null = null;
    try {
      await locator.focus?.().catch(() => {});
      cdp = await newCdp.call(ctx, this.page);
      for (const ch of Array.from(val)) {
        await cdp.send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          text: ch,
          unmodifiedText: ch,
          key: ch,
        });
        await cdp.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: ch,
        });
      }
      const actual = await locator.inputValue().catch(() => '');
      return actual === val;
    } catch {
      return false;
    } finally {
      if (cdp && typeof cdp.detach === 'function') {
        await cdp.detach().catch(() => {});
      }
    }
  }

  /**
   * 模拟真实中文输入法合成周期（compositionstart -> input -> compositionend -> change）。
   */
  private async fillViaImeComposition(locator: Locator, val: string): Promise<void> {
    await locator.evaluate((el, text: string) => {
      const input = el as HTMLInputElement | HTMLTextAreaElement;
      input.focus();
      const CompEvent = typeof CompositionEvent !== 'undefined' ? CompositionEvent : Event;
      const InpEvent = typeof InputEvent !== 'undefined' ? InputEvent : Event;
      input.dispatchEvent(new CompEvent('compositionstart', { bubbles: true }));
      input.value = text;
      input.dispatchEvent(
        new InpEvent('input', {
          bubbles: true,
          data: text,
          inputType: 'insertCompositionText',
        } as InputEventInit),
      );
      input.dispatchEvent(new CompEvent('compositionend', { bubbles: true, data: text } as CompositionEventInit));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, val);
  }

  /**
   * 动作与后端接口响应绑定等待（替代固定 waitForTimeout，严防 NO_API 假绿）。
   * 严格先挂 waitForResponse 再触发 safeClick，杜绝响应早于监听造成的竞态漏捕。
   */
  async clickAndWaitApi(
    locator: Locator,
    urlPattern: string | RegExp | ((res: Response) => boolean),
    options: ClickAndWaitApiOptions = {},
  ): Promise<ClickAndWaitApiResult> {
    const {
      expectedStatus,
      methods,
      timeout = 20_000,
      throwOnFailure = true,
      clickOptions,
    } = options;

    const upperMethods = methods?.map((m) => m.toUpperCase()) ?? null;
    const matcher = (res: Response): boolean => {
      const reqMethod = res.request?.()?.method?.()?.toUpperCase?.() || 'GET';
      if (upperMethods && !upperMethods.includes(reqMethod)) return false;
      const url = res.url();
      if (typeof urlPattern === 'function') return Boolean(urlPattern(res));
      if (urlPattern instanceof RegExp) return urlPattern.test(url);
      return url.includes(urlPattern);
    };

    const t0 = Date.now();
    // 关键顺序：先挂监听，再点击
    const respPromise = this.page.waitForResponse(matcher, { timeout }).catch(() => null);
    const clickRes = await this.safeClick(locator, clickOptions);
    const response = await respPromise;

    const status = response ? response.status() : 0;
    const method = response?.request?.()?.method?.() || '';
    const url = response ? response.url() : '';
    const ok = response
      ? expectedStatus !== undefined
        ? status === expectedStatus
        : status >= 200 && status < 300
      : false;

    const mayHaveCommitted = !response;
    const result: ClickAndWaitApiResult = {
      matched: Boolean(response),
      ok,
      status,
      method,
      url,
      clickStrategy: clickRes.strategy,
      response,
      durationMs: Date.now() - t0,
      mayHaveCommitted,
    };

    if (throwOnFailure && !result.matched) {
      throw new ActionDispatchedError(
        'ACTION_MAY_HAVE_COMMITTED',
        `[ACTION_MAY_HAVE_COMMITTED] clickAndWaitApi 未捕获目标接口响应（NO_API 拦截，点击已派发严禁盲目重试防重复提交；超时 ${timeout}ms，pattern=${String(urlPattern)}）`,
        { retryable: false },
      );
    }
    if (throwOnFailure && !result.ok) {
      throw new Error(
        `clickAndWaitApi 接口状态异常：期望 ${expectedStatus ?? '2xx'}，实际 HTTP ${status} (${method} ${url})`,
      );
    }
    return result;
  }
}
