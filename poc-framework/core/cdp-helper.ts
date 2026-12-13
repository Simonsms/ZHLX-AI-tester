/**
 * CDP 本地已打开 Chrome 接管与代理豁免辅助（无 Playwright 运行时 import，便于零依赖离线单测）
 *
 * 借鉴 DrissionPage“直连已打开浏览器秒级热调试”体验，同时补齐内网实测发现的关键护栏：
 *   1. 自动免疫代理拦截：不仅豁免 127.0.0.1 / localhost 防止 connectOverCDP 返回 404/502，
 *      还通过 ensureNoProxyHosts 自动把 APP_BASE_URL / API_BASE_URL 域名与 APP_NO_PROXY_DOMAINS 并入 NO_PROXY，
 *      避免沙箱代理对内网业务域名返回 502 Bad Gateway；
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

/** 从完整 URL、域名、通配后缀（.example.local）或 IP 中提取可用于 NO_PROXY 的规范主机名 */
export function extractNoProxyHost(urlOrHost: string): string {
  const raw = String(urlOrHost || '').trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw) || /^wss?:\/\//i.test(raw)) {
    try {
      return new URL(raw).hostname.toLowerCase();
    } catch {
      return '';
    }
  }
  // 去掉可选路径/端口，保留主机名或 .domain 后缀
  const cleaned = raw.replace(/^\\+/, '').split('/')[0].split(':')[0].trim().toLowerCase();
  if (!cleaned || /[\s,]/.test(cleaned)) return '';
  return cleaned;
}

/**
 * 将本地环回地址（127.0.0.1 / localhost）、目标业务 URL 域名以及环境变量 APP_NO_PROXY_DOMAINS（逗号分隔）
 * 无损合并进 NO_PROXY 与 no_proxy，免疫企业/沙箱代理劫持本地 CDP 或内网业务域名返回 404/502。
 */
export function ensureNoProxyHosts(
  targets: Array<string | undefined | null> = [],
  envObj: Record<string, string | undefined> = process.env,
): string[] {
  const envExtra = String(envObj.APP_NO_PROXY_DOMAINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const required: string[] = ['127.0.0.1', 'localhost'];
  for (const item of [...targets, ...envExtra]) {
    if (!item) continue;
    const host = extractNoProxyHost(item);
    if (host && !required.includes(host)) {
      required.push(host);
    }
  }

  const mergeList = (existing?: string): string => {
    const items = String(existing || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (let i = required.length - 1; i >= 0; i--) {
      const r = required[i];
      if (!items.includes(r)) items.unshift(r);
    }
    return items.join(',');
  };

  envObj.NO_PROXY = mergeList(envObj.NO_PROXY);
  envObj.no_proxy = mergeList(envObj.no_proxy);
  return required;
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

  ensureNoProxyHosts([], envObj);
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
