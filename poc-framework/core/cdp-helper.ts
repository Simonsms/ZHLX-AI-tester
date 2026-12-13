/**
 * CDP 本地已打开 Chrome 接管辅助（无 Playwright 运行时 import，便于零依赖离线单测）
 *
 * 借鉴 DrissionPage“直连已打开浏览器秒级热调试”体验，同时补齐内网实测发现的两大关键护栏：
 *   1. 自动免疫代理拦截：当 cdpUrl 指向 127.0.0.1 / localhost 时，自动补齐 NO_PROXY/no_proxy，
 *      防止宿主机配置了 http_proxy 导致 connectOverCDP 返回 404/502；
 *   2. 精准匹配活跃业务标签页（不盲取 about:blank 的 pages()[0]），且断开时绝不关闭用户 Chrome。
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

/**
 * 若 CDP 端点指向本地环回地址（127.0.0.1 / localhost / ::1），确保 NO_PROXY 与 no_proxy 包含环回白名单，
 * 防止企业内网代理环境变量劫持本地 CDP WebSocket/HTTP 握手返回 404/502。
 */
export function ensureLocalNoProxy(
  cdpUrl: string,
  envObj: Record<string, string | undefined> = process.env,
): boolean {
  if (!cdpUrl) return false;
  let host = '';
  try {
    host = new URL(cdpUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  if (!isLoopback) return false;

  const required = ['127.0.0.1', 'localhost'];
  const mergeList = (existing?: string): string => {
    const items = String(existing || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const r of required) {
      if (!items.includes(r)) items.unshift(r);
    }
    return items.join(',');
  };

  envObj.NO_PROXY = mergeList(envObj.NO_PROXY);
  envObj.no_proxy = mergeList(envObj.no_proxy);
  return true;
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
