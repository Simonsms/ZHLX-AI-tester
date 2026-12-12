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
export type FillStrategy = 'native-fill' | 'press-sequentially' | 'iframe-realm' | 'ime-composition';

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
  /** auto: ASCII 走 pressSequentially，非 ASCII 走同 Realm / IME；native-first: 先试原生 fill 再校验兜底；sandbox-safe: 强制沙箱安全路径 */
  mode?: 'auto' | 'native-first' | 'sandbox-safe';
  /** 子应用隐藏 iframe 选择器，默认自动尝试探测 iframe[name^="micro-app"] */
  subAppIframeSelector?: string;
  /** 是否在失焦后回读断言输入值一致（默认 true） */
  verify?: boolean;
  /** pressSequentially 按键间隔 ms（默认 15） */
  keyDelayMs?: number;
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
      // P1 / P16：先尝试清理 driver.js 与 Element Plus el-tour 引导遮罩后再重试原生 click()
      const cleaned = await dismissDriverGuide(this.page).catch(() => ({ closed: '', removed: 0 }));
      if (cleaned.closed || cleaned.removed > 0) {
        await this.page.waitForTimeout?.(250);
        try {
          await locator.click({ timeout: nativeTimeout });
          return { strategy: 'after-dismiss-guide' };
        } catch {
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
      timeout = 10_000,
    } = options;

    const text = String(value ?? '');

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

    await this.safeClick(locator, { timeout });

    // 1. 全选并清空旧值
    await this.page.keyboard.press('ControlOrMeta+A');
    await this.page.keyboard.press('Backspace');

    // 2. 按字符特征与沙箱上下文执行输入
    const hasNonAscii = /[^\x00-\x7F]/.test(text);
    let strategy: FillStrategy;

    if (!hasNonAscii) {
      await locator.pressSequentially(text, { delay: keyDelayMs });
      strategy = 'press-sequentially';
    } else {
      const injectedViaIframe = await this.fillViaSameRealmIframe(locator, text, subAppIframeSelector);
      if (injectedViaIframe) {
        strategy = 'iframe-realm';
      } else {
        await this.fillViaImeComposition(locator, text);
        strategy = 'ime-composition';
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
        let targetWin: Window | null = null;
        for (const frame of iframes) {
          try {
            if (frame.contentWindow && frame.contentWindow.Event) {
              targetWin = frame.contentWindow;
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

    const result: ClickAndWaitApiResult = {
      matched: Boolean(response),
      ok,
      status,
      method,
      url,
      clickStrategy: clickRes.strategy,
      response,
      durationMs: Date.now() - t0,
    };

    if (throwOnFailure && !result.matched) {
      throw new Error(
        `clickAndWaitApi 未捕获目标接口响应（NO_API 拦截，超时 ${timeout}ms，pattern=${String(urlPattern)}）`,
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
