/**
 * UI + API 混合会话层（HybridSession）
 *
 * 设计来源：吸收 DrissionPage「ChromiumPage + SessionPage 会话共享」设计精华，
 * 并结合 V1.0 实测破案（P18：企业微前端/SSO 常将 token 同时落盘 sessionStorage + cookie）进行全通道增强：
 *   1. 自动探测提取 sessionStorage → localStorage → cookies 中的鉴权 Token，零硬编码键名；
 *   2. 自动同步当前 BrowserContext 的完整 Cookie 头，实现“UI 登录一次，API 全程同权”；
 *   3. 支持测试前 API 极速造数、测试中 UI 端到端验证、测试后 API 精准清理 AUTO_ 前缀测试数据；
 *   4. 内置写/删护栏：safeDeleteAutoRecord 强制校验待删记录标识以 AUTO_ 开头，严禁误删真实业务数据。
 */
import type { APIRequestContext, APIResponse, Page } from '@playwright/test';

export interface AuthExtractionOptions {
  /** 优先查找的 token 键名列表（也会叠加环境变量 APP_TOKEN_KEYS，逗号分隔） */
  tokenKeys?: string[];
  /** 鉴权请求头名（默认 Authorization，也可设 X-Token 等） */
  tokenHeader?: string;
  /** 鉴权前缀（默认 'Bearer '；若设为 '' 则原样传 token） */
  tokenPrefix?: string;
}

export interface ExtractedBrowserAuth {
  origin: string;
  token: string;
  tokenSource: string;
  cookieHeader: string;
  cookieCount: number;
}

export interface HybridRequestOptions {
  headers?: Record<string, string>;
  params?: Record<string, string | number | boolean>;
  timeout?: number;
}

export interface HybridJsonResult<T = unknown> {
  ok: boolean;
  status: number;
  url: string;
  data: T | null;
  rawText: string;
  response: APIResponse;
}

export interface HybridSessionConfig extends AuthExtractionOptions {
  baseURL?: string;
  extraHeaders?: Record<string, string>;
  ignoreHTTPSErrors?: boolean;
}

const DEFAULT_TOKEN_KEYS = [
  'token',
  'access_token',
  'accessToken',
  'auth_token',
  'Authorization',
];

/** 剥离存储值外层 JSON 引号或尝试读取嵌套对象中的 access_token / token 字段 */
export function normalizeTokenValue(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed.trim();
    } catch {
      // ignore
    }
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      for (const k of ['access_token', 'accessToken', 'token', 'value']) {
        if (typeof obj[k] === 'string' && obj[k].trim()) {
          return String(obj[k]).trim();
        }
      }
    } catch {
      // ignore
    }
  }
  return trimmed;
}

/**
 * 从当前已登录浏览器页面全通道提取鉴权信息（sessionStorage → localStorage → cookies）。
 * 严禁打印 token 明文，仅返回 tokenSource 键名供排障定位。
 */
export async function extractBrowserAuth(
  page: Page,
  options: AuthExtractionOptions = {},
): Promise<ExtractedBrowserAuth> {
  const envKeys = (process.env.APP_TOKEN_KEYS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const preferredKeys = Array.from(new Set([...(options.tokenKeys || []), ...envKeys, ...DEFAULT_TOKEN_KEYS]));

  let origin = '';
  try {
    const u = new URL(page.url());
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      origin = u.origin;
    }
  } catch {
    origin = '';
  }

  const storageHit = await page
    .evaluate((keys: string[]) => {
      const scanStorage = (store: Storage, storeName: string) => {
        // 1) 精确命中优先键
        for (const k of keys) {
          const v = store.getItem(k);
          if (v && v.trim()) return { raw: v, source: `${storeName}:${k}` };
        }
        // 2) 智能后缀/关键字匹配（兼容 <prefix>:token 等命名，排除 refresh_token）
        for (let i = 0; i < store.length; i++) {
          const k = store.key(i);
          if (!k) continue;
          if (/refresh/i.test(k)) continue;
          if (/(?:^|[:_.-])(access_?token|auth_?token|token)$/i.test(k)) {
            const v = store.getItem(k);
            if (v && v.trim()) return { raw: v, source: `${storeName}:${k}` };
          }
        }
        return null;
      };

      // P18 实测优先顺序：sessionStorage -> localStorage
      try {
        const sHit = scanStorage(window.sessionStorage, 'sessionStorage');
        if (sHit) return sHit;
      } catch {
        // about:blank 无 storage
      }
      try {
        const lHit = scanStorage(window.localStorage, 'localStorage');
        if (lHit) return lHit;
      } catch {
        // ignore
      }
      return { raw: '', source: 'none' };
    }, preferredKeys)
    .catch(() => ({ raw: '', source: 'none' }));

  const cookies = typeof page.context === 'function' ? await page.context().cookies().catch(() => []) : [];
  const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');

  let token = normalizeTokenValue(storageHit.raw);
  let tokenSource = storageHit.source;

  if (!token && cookies.length > 0) {
    const cookieHit =
      cookies.find((c) => preferredKeys.includes(c.name) && c.value) ||
      cookies.find((c) => !/refresh/i.test(c.name) && /(?:^|[:_.-])(access_?token|token)$/i.test(c.name) && c.value);
    if (cookieHit) {
      token = normalizeTokenValue(cookieHit.value);
      tokenSource = `cookie:${cookieHit.name}`;
    }
  }

  return {
    origin,
    token,
    tokenSource: token ? tokenSource : 'none',
    cookieHeader,
    cookieCount: cookies.length,
  };
}

/** 构造带鉴权头的请求头对象 */
export function buildAuthHeaders(
  auth: ExtractedBrowserAuth,
  options: AuthExtractionOptions & { extraHeaders?: Record<string, string> } = {},
): Record<string, string> {
  const headerName = options.tokenHeader || process.env.APP_TOKEN_HEADER || 'Authorization';
  const defaultPrefix = headerName.toLowerCase() === 'authorization' ? 'Bearer ' : '';
  const prefix = options.tokenPrefix !== undefined ? options.tokenPrefix : defaultPrefix;

  const headers: Record<string, string> = {
    Accept: 'application/json, text/plain, */*',
    ...(options.extraHeaders || {}),
  };

  if (auth.token) {
    const hasPrefix = prefix && auth.token.toLowerCase().startsWith(prefix.toLowerCase());
    headers[headerName] = hasPrefix ? auth.token : `${prefix}${auth.token}`;
  }
  if (auth.cookieHeader) {
    headers.Cookie = auth.cookieHeader;
  }
  return headers;
}

export interface RequestFactory {
  newContext(options: {
    baseURL?: string;
    extraHTTPHeaders?: Record<string, string>;
    ignoreHTTPSErrors?: boolean;
  }): Promise<APIRequestContext>;
}

export class HybridSession {
  private readonly page: Page;
  private readonly requestFactory: RequestFactory;
  private readonly config: HybridSessionConfig;
  private context: APIRequestContext | null = null;
  private lastAuth: ExtractedBrowserAuth | null = null;

  constructor(page: Page, requestFactory: RequestFactory, config: HybridSessionConfig = {}) {
    this.page = page;
    this.requestFactory = requestFactory;
    this.config = config;
  }

  /** 初始化或刷新底层 APIRequestContext（从浏览器同步最新 Cookie + Token） */
  async refreshAuth(): Promise<ExtractedBrowserAuth> {
    if (this.context) {
      await this.context.dispose().catch(() => {});
      this.context = null;
    }
    const auth = await extractBrowserAuth(this.page, this.config);
    const baseURL =
      this.config.baseURL ||
      process.env.API_BASE_URL ||
      process.env.APP_BASE_URL ||
      auth.origin ||
      undefined;

    this.context = await this.requestFactory.newContext({
      baseURL,
      extraHTTPHeaders: buildAuthHeaders(auth, this.config),
      ignoreHTTPSErrors: this.config.ignoreHTTPSErrors ?? true,
    });
    this.lastAuth = auth;
    return auth;
  }

  /** 返回最近一次同步的鉴权元信息（不含敏感 token 原文） */
  getAuthSummary(): { origin: string; hasToken: boolean; tokenSource: string; cookieCount: number } {
    return {
      origin: this.lastAuth?.origin || '',
      hasToken: Boolean(this.lastAuth?.token),
      tokenSource: this.lastAuth?.tokenSource || 'uninitialized',
      cookieCount: this.lastAuth?.cookieCount || 0,
    };
  }

  private async ensureContext(): Promise<APIRequestContext> {
    if (!this.context) {
      await this.refreshAuth();
    }
    return this.context as APIRequestContext;
  }

  private async parseResponse<T>(response: APIResponse): Promise<HybridJsonResult<T>> {
    const rawText = await response.text().catch(() => '');
    let data: T | null = null;
    if (rawText.trim()) {
      try {
        data = JSON.parse(rawText) as T;
      } catch {
        data = null;
      }
    }
    return {
      ok: response.ok(),
      status: response.status(),
      url: response.url(),
      data,
      rawText,
      response,
    };
  }

  async getJson<T = unknown>(endpoint: string, opts: HybridRequestOptions = {}): Promise<HybridJsonResult<T>> {
    const ctx = await this.ensureContext();
    const res = await ctx.get(endpoint, opts);
    return this.parseResponse<T>(res);
  }

  async postJson<T = unknown>(
    endpoint: string,
    payload: unknown,
    opts: HybridRequestOptions = {},
  ): Promise<HybridJsonResult<T>> {
    const ctx = await this.ensureContext();
    const res = await ctx.post(endpoint, { ...opts, data: payload });
    return this.parseResponse<T>(res);
  }

  async putJson<T = unknown>(
    endpoint: string,
    payload: unknown,
    opts: HybridRequestOptions = {},
  ): Promise<HybridJsonResult<T>> {
    const ctx = await this.ensureContext();
    const res = await ctx.put(endpoint, { ...opts, data: payload });
    return this.parseResponse<T>(res);
  }

  /**
   * 测试后置清理专用 DELETE 接口（内置 ADR-07 防误删红线）：
   * 必须显式传入待删记录的名称或编码，且默认强制要求以 AUTO_ 开头，严禁误删真实业务数据！
   */
  async safeDeleteAutoRecord<T = unknown>(
    endpoint: string,
    recordNameOrCode: string,
    opts: HybridRequestOptions & { requiredPrefix?: string } = {},
  ): Promise<HybridJsonResult<T>> {
    const prefix = opts.requiredPrefix || 'AUTO_';
    const label = String(recordNameOrCode || '').trim();
    if (!label.startsWith(prefix)) {
      throw new Error(
        `safeDeleteAutoRecord 安全拦截：仅允许清理以 "${prefix}" 开头的自动化测试数据，已拒绝删除 "${label}"`,
      );
    }
    const ctx = await this.ensureContext();
    const res = await ctx.delete(endpoint, opts);
    return this.parseResponse<T>(res);
  }

  async dispose(): Promise<void> {
    if (this.context) {
      await this.context.dispose().catch(() => {});
      this.context = null;
    }
  }
}

export async function createHybridSession(
  page: Page,
  requestFactory: RequestFactory,
  config: HybridSessionConfig = {},
): Promise<HybridSession> {
  const session = new HybridSession(page, requestFactory, config);
  await session.refreshAuth();
  return session;
}
