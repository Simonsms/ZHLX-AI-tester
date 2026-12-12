/**
 * CDP 本地已打开 Chrome 接管辅助（无 Playwright 运行时 import，便于零依赖离线单测）
 *
 * 借鉴 DrissionPage“直连已打开浏览器秒级热调试”体验，同时修复盲取 pages()[0] 的常见坑：
 *   1. 若指定 targetRoute / urlPattern，优先命中已停留在目标业务页的标签页；
 *   2. 否则优先选择非 about:blank / 非 chrome:// / 非 devtools:// 的正常业务标签页；
 *   3. 断开时绝不关闭用户日常打开的 Chrome 实例与页面。
 */
import type { Browser, BrowserContext, Page } from '@playwright/test';

export interface CdpTargetOptions {
  targetRoute?: string;
  urlPattern?: RegExp;
  baseURL?: string;
}

export interface CdpAttachResult {
  context: BrowserContext;
  page: Page;
  matchedBy: 'target-route' | 'url-pattern' | 'first-http-page' | 'first-page' | 'new-page';
}

export async function resolveCdpTargetPage(
  browser: Browser,
  options: CdpTargetOptions = {},
): Promise<CdpAttachResult> {
  const contexts = browser.contexts();
  const context = contexts[0] ?? (await browser.newContext({ ignoreHTTPSErrors: true }));
  const pages = context.pages();

  if (options.targetRoute) {
    const hit = pages.find((p) => p.url().includes(options.targetRoute as string));
    if (hit) return { context, page: hit, matchedBy: 'target-route' };
  }

  if (options.urlPattern instanceof RegExp) {
    const hit = pages.find((p) => (options.urlPattern as RegExp).test(p.url()));
    if (hit) return { context, page: hit, matchedBy: 'url-pattern' };
  }

  const httpPage = pages.find((p) => /^https?:\/\//i.test(p.url()));
  if (httpPage) return { context, page: httpPage, matchedBy: 'first-http-page' };

  if (pages[0]) return { context, page: pages[0], matchedBy: 'first-page' };

  const created = await context.newPage();
  return { context, page: created, matchedBy: 'new-page' };
}
