/**
 * UI + API 混合会话层（HybridSession）
 *
 * 设计来源：吸收 DrissionPage「ChromiumPage + SessionPage 会话共享」设计精华，
 * 并结合 V1.0 实测破案（P18）与阶段 1.5 四通道被动嗅探进行全通道增强：
 *   1. 四通道自动探测提取鉴权 Token：sessionStorage → localStorage → cookies → Playwright 原生 page.on('request') 被动嗅探
 *      （补齐 Token 仅驻留 Pinia/闭包内存态与 X-Tenant-Id/X-Org-Id 等自定义请求头盲区，无需任何浏览器插件）；
 *   2. 自动同步当前 BrowserContext 的完整 Cookie 头，实现“UI 登录一次，API 全程同权”；
 *   3. 所有排障摘要仅输出不可逆脱敏指纹（len + sha256 前 8 位），严禁打印 Token 明文；
 *   4. 内置写/删护栏：safeDeleteAutoRecord 强制校验待删记录标识以 AUTO_ 开头，严禁误删真实业务数据。
 */
import { createHash } from 'node:crypto';
import type { APIRequestContext, APIResponse, Page, Request } from '@playwright/test';

export interface AuthExtractionOptions {
  /** 优先查找的 token 键名列表（也会叠加环境变量 APP_TOKEN_KEYS，逗号分隔） */
  tokenKeys?: string[];
  /** 鉴权请求头名（默认 Authorization，也可设 X-Token 等） */
  tokenHeader?: string;
  /** 鉴权前缀（默认 'Bearer '；若设为 '' 则原样传 token） */
  tokenPrefix?: string;
  /** 被动嗅探时额外保留的业务上下文请求头（大小写不敏感，默认含 X-Tenant-Id / X-Org-Id 等） */
  captureHeaderNames?: string[];
}

export interface PassiveCapturedAuth {
  token: string;
  tokenHeaderName: string;
  extraHeaders: Record<string, string>;
  captureCount: number;
  lastUrl: string;
}

export interface ExtractedBrowserAuth {
  origin: string;
  token: string;
  tokenSource: string;
  /** 不可逆脱敏指纹（len + sha256 前 8 位），便于排障对比而不泄露原文 */
  tokenFingerprint: string;
  cookieHeader: string;
  cookieCount: number;
  /** 从运行时浏览器请求头被动捕获的租户/组织等自定义上下文头 */
  extraCapturedHeaders: Record<string, string>;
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
  /** 是否自动挂载 Playwright 原生 page.on('request') 被动请求头嗅探（默认 true） */
  enablePassiveSniffer?: boolean;
  /** 可选由外部（如 fixtures.ts 在登录前）预挂载的嗅探器，复用其登录/首屏期间捕获的真实 XHR 头 */
  sniffer?: PassiveHeaderSniffer;
}

const DEFAULT_TOKEN_KEYS = [
  'token',
  'access_token',
  'accessToken',
  'auth_token',
  'Authorization',
];

const DEFAULT_PASSIVE_TOKEN_HEADERS = [
  'authorization',
  'x-token',
  'x-access-token',
  'access-token',
  'satoken',
  'token',
];

const DEFAULT_CAPTURE_CONTEXT_HEADERS = [
  'x-tenant-id',
  'tenant-id',
  'x-org-id',
  'x-dept-id',
  'x-app-id',
  'x-project-id',
  'x-client-id',
];

const STATIC_ASSET_RE = /\.(?:png|jpe?g|gif|svg|ico|webp|woff2?|ttf|eot|css|js|map)(?:\?|$)/i;

/** 计算不可逆脱敏指纹，便于日志比对 Token 是否变化且绝不泄露明文 */
export function maskSecretFingerprint(secret: string): string {
  const clean = String(secret || '').trim();
  if (!clean) return 'none';
  const digest = createHash('sha256').update(clean, 'utf8').digest('hex').slice(0, 8);
  return `len=${clean.length},sha256:${digest}`;
}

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
 * Playwright 原生被动请求头嗅探器（零浏览器扩展）：
 * 通过 page.on('request') 旁路捕获运行时内存态 Token（如 Pinia/闭包变量）以及 X-Tenant-Id 等自定义请求头。
 */
export class PassiveHeaderSniffer {
  private readonly page: Page;
  private readonly tokenHeaderSet: Set<string>;
  private readonly contextHeaderSet: Set<string>;
  private readonly handler: (req: Request) => void;
  private attached = false;
  private captured: PassiveCapturedAuth = {
    token: '',
    tokenHeaderName: '',
    extraHeaders: {},
    captureCount: 0,
    lastUrl: '',
  };

  constructor(page: Page, options: AuthExtractionOptions = {}) {
    this.page = page;
    const configuredHeader = (options.tokenHeader || process.env.APP_TOKEN_HEADER || '').trim().toLowerCase();
    this.tokenHeaderSet = new Set(
      [...DEFAULT_PASSIVE_TOKEN_HEADERS, ...(configuredHeader ? [configuredHeader] : [])].map((h) => h.toLowerCase()),
    );
    const envExtraHeaders = (process.env.APP_EXTRA_AUTH_HEADERS || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    this.contextHeaderSet = new Set([
      ...DEFAULT_CAPTURE_CONTEXT_HEADERS,
      ...(options.captureHeaderNames || []).map((h) => h.toLowerCase()),
      ...envExtraHeaders,
    ]);

    this.handler = (req: Request) => {
      try {
        const url = typeof req.url === 'function' ? req.url() : '';
        if (!url || !/^https?:\/\//i.test(url) || STATIC_ASSET_RE.test(url)) return;
        const rType = typeof req.resourceType === 'function' ? req.resourceType() : 'xhr';
        if (rType && !['xhr', 'fetch', 'document', 'other'].includes(rType)) return;
        const rawHeaders = typeof req.headers === 'function' ? req.headers() : {};
        if (!rawHeaders || typeof rawHeaders !== 'object') return;
        this.ingestHeaders(rawHeaders, url);
      } catch {
        // 被动监听严禁影响主业务请求流
      }
    };
  }

  /** 主动投喂一份请求头快照（供单测或外部事件复用） */
  ingestHeaders(rawHeaders: Record<string, string>, url = ''): void {
    let hit = false;
    for (const [k, rawVal] of Object.entries(rawHeaders)) {
      const lower = k.toLowerCase();
      const val = String(rawVal || '').trim();
      if (!val) continue;

      if (this.tokenHeaderSet.has(lower)) {
        // 忽略 OAuth2 登录换票阶段的 Basic 客户端凭据，避免污染真实用户会话 Bearer Token
        if (lower === 'authorization' && /^Basic\s+/i.test(val)) {
          continue;
        }
        const stripped = val.replace(/^Bearer\s+/i, '').trim();
        if (stripped) {
          this.captured.token = stripped;
          this.captured.tokenHeaderName = k;
          hit = true;
        }
        continue;
      }

      if (this.contextHeaderSet.has(lower)) {
        this.captured.extraHeaders[k] = val;
        hit = true;
      }
    }
    if (hit) {
      this.captured.captureCount += 1;
      if (url) this.captured.lastUrl = url;
    }
  }

  start(): void {
    if (this.attached) return;
    if (typeof this.page?.on === 'function') {
      this.page.on('request', this.handler);
      this.attached = true;
    }
  }

  stop(): void {
    if (!this.attached) return;
    if (typeof this.page?.off === 'function') {
      this.page.off('request', this.handler);
    }
    this.attached = false;
  }

  snapshot(): PassiveCapturedAuth {
    return {
      ...this.captured,
      extraHeaders: { ...this.captured.extraHeaders },
    };
  }
}

/**
 * 从当前已登录浏览器页面四通道提取鉴权信息（真流量最高权威）：
 *   1) page.on('request') 被动嗅探到的真实业务 XHR 鉴权头（最高优先，防前端 sessionStorage 存非 API 包装值）；
 *   2) sessionStorage（P18，静止页面兜底）；
 *   3) localStorage；
 *   4) cookies。
 * 严禁打印 token 明文，仅返回 tokenSource 键名与不可逆脱敏指纹供排障定位。
 */
export async function extractBrowserAuth(
  page: Page,
  options: AuthExtractionOptions = {},
  passiveSnapshot?: PassiveCapturedAuth | null,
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

  const cookies = typeof page.context === 'function' ? await page.context().cookies().catch(() => []) : [];
  const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');

  // 通道 1（最高优先）：若已观测到真实业务 XHR 携带鉴权头，直接使用真流量凭证（避免被前端 UI 包装 token 覆盖）
  let token = '';
  let tokenSource = 'none';
  if (passiveSnapshot?.token) {
    token = normalizeTokenValue(passiveSnapshot.token);
    tokenSource = `request-header:${passiveSnapshot.tokenHeaderName || 'Authorization'}`;
  }

  if (!token) {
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

    token = normalizeTokenValue(storageHit.raw);
    tokenSource = storageHit.source;
  }

  if (!token && cookies.length > 0) {
    const cookieHit =
      cookies.find((c) => preferredKeys.includes(c.name) && c.value) ||
      cookies.find((c) => !/refresh/i.test(c.name) && /(?:^|[:_.-])(access_?token|token)$/i.test(c.name) && c.value);
    if (cookieHit) {
      token = normalizeTokenValue(cookieHit.value);
      tokenSource = `cookie:${cookieHit.name}`;
    }
  }

  const extraCapturedHeaders = { ...(passiveSnapshot?.extraHeaders || {}) };

  return {
    origin,
    token,
    tokenSource: token ? tokenSource : 'none',
    tokenFingerprint: maskSecretFingerprint(token),
    cookieHeader,
    cookieCount: cookies.length,
    extraCapturedHeaders,
  };
}

/** 构造带鉴权头与被动捕获自定义上下文头的请求头对象 */
export function buildAuthHeaders(
  auth: ExtractedBrowserAuth,
  options: AuthExtractionOptions & { extraHeaders?: Record<string, string> } = {},
): Record<string, string> {
  const headerName = options.tokenHeader || process.env.APP_TOKEN_HEADER || 'Authorization';
  const defaultPrefix = headerName.toLowerCase() === 'authorization' ? 'Bearer ' : '';
  const prefix = options.tokenPrefix !== undefined ? options.tokenPrefix : defaultPrefix;

  const headers: Record<string, string> = {
    Accept: 'application/json, text/plain, */*',
    ...(auth.extraCapturedHeaders || {}),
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
  private readonly sniffer: PassiveHeaderSniffer | null;
  private readonly ownsSniffer: boolean;
  private context: APIRequestContext | null = null;
  private lastAuth: ExtractedBrowserAuth | null = null;
  private lastSnifferCaptureCount = -1;

  constructor(page: Page, requestFactory: RequestFactory, config: HybridSessionConfig = {}) {
    this.page = page;
    this.requestFactory = requestFactory;
    this.config = config;
    if (config.sniffer) {
      this.sniffer = config.sniffer;
      this.ownsSniffer = false;
    } else if (config.enablePassiveSniffer !== false) {
      this.sniffer = new PassiveHeaderSniffer(page, config);
      this.sniffer.start();
      this.ownsSniffer = true;
    } else {
      this.sniffer = null;
      this.ownsSniffer = false;
    }
  }

  /** 初始化或刷新底层 APIRequestContext（四通道同步最新 Cookie + Token + 被动嗅探上下文头） */
  async refreshAuth(): Promise<ExtractedBrowserAuth> {
    if (this.context) {
      await this.context.dispose().catch(() => {});
      this.context = null;
    }
    const passiveSnap = this.sniffer ? this.sniffer.snapshot() : null;
    const auth = await extractBrowserAuth(this.page, this.config, passiveSnap);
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
    this.lastSnifferCaptureCount = passiveSnap?.captureCount || 0;
    return auth;
  }

  /**
   * 短等待页面发出首条携带真实鉴权头的业务 XHR 后刷新上下文（解决双通道免登刚落盘 domcontentloaded 时
   * SPA 尚未发 XHR 导致过早冻结 sessionStorage 兜底快照的竞态；若已捕获则 0ms 立即返回）。
   */
  async waitForCapturedAuth(
    opts: { timeoutMs?: number; intervalMs?: number } = {},
  ): Promise<ExtractedBrowserAuth> {
    const timeoutMs = opts.timeoutMs ?? 2_500;
    const intervalMs = opts.intervalMs ?? 150;

    if (this.sniffer) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() <= deadline) {
        const snap = this.sniffer.snapshot();
        if (snap.token) break;
        if (Date.now() >= deadline) break;
        await this.page.waitForTimeout?.(intervalMs);
      }
      const latestCount = this.sniffer.snapshot().captureCount;
      if (!this.lastAuth || latestCount > this.lastSnifferCaptureCount) {
        return this.refreshAuth();
      }
      return this.lastAuth;
    }

    return this.lastAuth || this.refreshAuth();
  }

  /** 返回当前最新鉴权元信息（实时融合被动嗅探器新捕获到的真流量头，绝不含明文 Token） */
  getAuthSummary(): {
    origin: string;
    hasToken: boolean;
    tokenSource: string;
    tokenFingerprint: string;
    cookieCount: number;
    capturedHeaderNames: string[];
    passiveCaptureCount: number;
  } {
    const passiveSnap = this.sniffer ? this.sniffer.snapshot() : null;
    const hasNewerPassive = Boolean(passiveSnap && passiveSnap.captureCount > this.lastSnifferCaptureCount);
    const livePassiveToken = hasNewerPassive && passiveSnap?.token ? normalizeTokenValue(passiveSnap.token) : '';
    const effectiveToken = livePassiveToken || this.lastAuth?.token || '';
    const effectiveSource = livePassiveToken
      ? `request-header:${passiveSnap?.tokenHeaderName || 'Authorization'}`
      : this.lastAuth?.tokenSource || 'uninitialized';
    const mergedHeaders = {
      ...(this.lastAuth?.extraCapturedHeaders || {}),
      ...(passiveSnap?.extraHeaders || {}),
    };

    return {
      origin: this.lastAuth?.origin || '',
      hasToken: Boolean(effectiveToken),
      tokenSource: effectiveToken ? effectiveSource : this.lastAuth?.tokenSource || 'uninitialized',
      tokenFingerprint: effectiveToken ? maskSecretFingerprint(effectiveToken) : this.lastAuth?.tokenFingerprint || 'none',
      cookieCount: this.lastAuth?.cookieCount || 0,
      capturedHeaderNames: Object.keys(mergedHeaders),
      passiveCaptureCount: passiveSnap?.captureCount || 0,
    };
  }

  private async ensureContext(): Promise<APIRequestContext> {
    const liveCaptureCount = this.sniffer ? this.sniffer.snapshot().captureCount : 0;
    const snifferAdvanced = Boolean(this.sniffer && liveCaptureCount > this.lastSnifferCaptureCount);
    if (!this.context || snifferAdvanced) {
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
    if (this.ownsSniffer) {
      this.sniffer?.stop();
    }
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
