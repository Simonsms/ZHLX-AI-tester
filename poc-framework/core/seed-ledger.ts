/**
 * 自动化测试造数台账与 LIFO 逆序安全清理器（SeedLedger）+ HAR/cURL 造数脚手架解析器
 *
 * 工程目标：
 *   1. 用 HybridSession API Seed 替代慢速 UI 前置造数（预计压缩写操作耗时 40%~50%）；
 *   2. 登记阶段即强制校验记录名称/编码以 AUTO_（默认 AUTO_）开头，杜绝真实业务数据进入清理台账；
 *   3. 用例结束后严格按 LIFO（后进先出，先删子单据再删主单据）调用 safeDeleteAutoRecord 逆序回滚；
 *   4. 针对无 Swagger 文档的老模块，支持将浏览器复制的 cURL 或 HAR 转换为脱敏的 API Seed 请求草案（自动剔除明文认证头）。
 */
import type { HybridJsonResult, HybridRequestOptions } from './hybrid-api.ts';

export interface SeedCleanupClient {
  postJson<T = unknown>(
    endpoint: string,
    payload: unknown,
    opts?: HybridRequestOptions,
  ): Promise<HybridJsonResult<T>>;
  safeDeleteAutoRecord<T = unknown>(
    endpoint: string,
    recordNameOrCode: string,
    opts?: HybridRequestOptions & { requiredPrefix?: string },
  ): Promise<HybridJsonResult<T>>;
}

export interface SeedRecordInput {
  entityType: string;
  recordNameOrCode: string;
  deleteEndpoint: string;
  id?: string;
  /** 删除方式：默认 DELETE（走 safeDeleteAutoRecord）；若老接口删除走 POST 亦强制校验 AUTO_ 前缀 */
  deleteMethod?: 'DELETE' | 'POST';
  deletePayload?: unknown;
  headers?: Record<string, string>;
}

export interface TrackedSeedRecord extends SeedRecordInput {
  id: string;
  deleteMethod: 'DELETE' | 'POST';
  createdAt: string;
}

export interface RollbackItemResult {
  record: TrackedSeedRecord;
  ok: boolean;
  status: number;
  error?: string;
}

export interface RollbackSummary {
  total: number;
  succeeded: number;
  failed: number;
  items: RollbackItemResult[];
}

export interface SeedAndTrackParams<TCreate = unknown> {
  entityType: string;
  createEndpoint: string;
  payload: unknown;
  recordNameOrCode: string;
  /** 从创建响应中提取主键 ID（供构造删除路径） */
  extractId: (res: HybridJsonResult<TCreate>) => string;
  buildDeleteEndpoint: (id: string) => string;
  deleteMethod?: 'DELETE' | 'POST';
  buildDeletePayload?: (id: string) => unknown;
  requestOpts?: HybridRequestOptions;
}

export interface ParsedSeedStep {
  method: string;
  endpoint: string;
  payload: unknown;
  safeHeaders: Record<string, string>;
  strippedSensitiveHeaders: string[];
}

const SENSITIVE_HEADER_RE = /^(?:authorization|cookie|set-cookie|x-token|x-access-token|access-token|satoken|token)$/i;
const NOISE_HEADER_RE =
  /^(?:host|connection|content-length|user-agent|accept-encoding|accept-language|origin|referer|sec-.*|pragma|cache-control)$/i;

export class SeedLedger {
  private readonly client: SeedCleanupClient;
  private readonly requiredPrefix: string;
  private readonly stack: TrackedSeedRecord[] = [];

  constructor(client: SeedCleanupClient, opts: { requiredPrefix?: string } = {}) {
    this.client = client;
    this.requiredPrefix = opts.requiredPrefix || 'AUTO_';
  }

  private assertSafeAutoName(recordNameOrCode: string): string {
    const clean = String(recordNameOrCode || '').trim();
    if (!clean.startsWith(this.requiredPrefix)) {
      throw new Error(
        `SeedLedger 安全拦截：仅允许登记以 "${this.requiredPrefix}" 开头的自动化测试数据，已拒绝 "${clean}"`,
      );
    }
    return clean;
  }

  /** 登记一条已创建的测试数据，待结束时按 LIFO 逆序清理 */
  track(input: SeedRecordInput): TrackedSeedRecord {
    const safeLabel = this.assertSafeAutoName(input.recordNameOrCode);
    const entry: TrackedSeedRecord = {
      ...input,
      id: String(input.id || safeLabel),
      recordNameOrCode: safeLabel,
      deleteMethod: input.deleteMethod || 'DELETE',
      createdAt: new Date().toISOString(),
    };
    this.stack.push(entry);
    return entry;
  }

  /** 通过 HybridSession API 极速造数并自动入账（建单失败不入账） */
  async seedAndTrack<TCreate = unknown>(
    params: SeedAndTrackParams<TCreate>,
  ): Promise<{ id: string; response: HybridJsonResult<TCreate>; record: TrackedSeedRecord }> {
    const safeLabel = this.assertSafeAutoName(params.recordNameOrCode);
    const response = await this.client.postJson<TCreate>(
      params.createEndpoint,
      params.payload,
      params.requestOpts,
    );
    if (!response.ok) {
      throw new Error(
        `SeedLedger API 造数失败（${params.entityType} HTTP ${response.status} @ ${response.url}）`,
      );
    }
    const id = String(params.extractId(response) || '').trim();
    if (!id) {
      throw new Error(`SeedLedger API 造数返回未提取到记录 ID（${params.entityType} @ ${response.url}）`);
    }
    const record = this.track({
      id,
      entityType: params.entityType,
      recordNameOrCode: safeLabel,
      deleteEndpoint: params.buildDeleteEndpoint(id),
      deleteMethod: params.deleteMethod || 'DELETE',
      deletePayload: params.buildDeletePayload ? params.buildDeletePayload(id) : undefined,
      headers: params.requestOpts?.headers,
    });
    return { id, response, record };
  }

  /** 查看当前待清理台账快照（浅拷贝） */
  list(): TrackedSeedRecord[] {
    return this.stack.map((r) => ({ ...r }));
  }

  /** 严格按 LIFO 逆序清理全部已登记测试数据（先删子记录、再删主记录） */
  async rollbackAll(opts: { continueOnError?: boolean } = {}): Promise<RollbackSummary> {
    const continueOnError = opts.continueOnError !== false;
    const items: RollbackItemResult[] = [];
    let succeeded = 0;
    let failed = 0;

    while (this.stack.length > 0) {
      const rec = this.stack.pop() as TrackedSeedRecord;
      try {
        this.assertSafeAutoName(rec.recordNameOrCode);
        const res =
          rec.deleteMethod === 'POST'
            ? await this.client.postJson(rec.deleteEndpoint, rec.deletePayload ?? { id: rec.id }, {
                headers: rec.headers,
              })
            : await this.client.safeDeleteAutoRecord(rec.deleteEndpoint, rec.recordNameOrCode, {
                headers: rec.headers,
                requiredPrefix: this.requiredPrefix,
              });
        if (res.ok) {
          succeeded += 1;
          items.push({ record: rec, ok: true, status: res.status });
        } else {
          failed += 1;
          const errMsg = `HTTP ${res.status} @ ${res.url}`;
          items.push({ record: rec, ok: false, status: res.status, error: errMsg });
          if (!continueOnError) throw new Error(errMsg);
        }
      } catch (err) {
        failed += 1;
        const msg = err instanceof Error ? err.message : String(err);
        items.push({ record: rec, ok: false, status: 0, error: msg });
        if (!continueOnError) throw err;
      }
    }

    return { total: items.length, succeeded, failed, items };
  }

  /** 格式化简洁摘要（供测试注解/验收回执记录） */
  formatPendingSummary(): string {
    if (this.stack.length === 0) return 'empty';
    return this.stack.map((r) => `${r.entityType}:${r.recordNameOrCode}(${r.id})`).join(', ');
  }
}

function splitHeaderSanitization(headers: Record<string, string>): {
  safeHeaders: Record<string, string>;
  strippedSensitiveHeaders: string[];
} {
  const safeHeaders: Record<string, string> = {};
  const strippedSensitiveHeaders: string[] = [];
  for (const [k, v] of Object.entries(headers)) {
    const key = k.trim();
    if (!key) continue;
    if (SENSITIVE_HEADER_RE.test(key)) {
      strippedSensitiveHeaders.push(key);
      continue;
    }
    if (NOISE_HEADER_RE.test(key)) continue;
    safeHeaders[key] = String(v).trim();
  }
  return { safeHeaders, strippedSensitiveHeaders };
}

function toPathnameWithQuery(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${u.pathname}${u.search}`;
  } catch {
    return rawUrl;
  }
}

/**
 * 将浏览器 DevTools 复制的 cURL 命令解析为脱敏的 HybridSession 造数草案：
 * 自动剥离 Cookie / Authorization 等明文敏感头（运行时由 HybridSession 自动继承），仅保留路径、Payload 与非敏感业务头。
 */
export function parseCurlToSeedSpec(curlCommand: string): ParsedSeedStep {
  const normalized = String(curlCommand || '').replace(/\\\r?\n/g, ' ').trim();
  const urlMatch = normalized.match(/['"](https?:\/\/[^'"]+)['"]|\s(https?:\/\/\S+)/);
  const rawUrl = urlMatch ? urlMatch[1] || urlMatch[2] : '';

  const methodMatch = normalized.match(/(?:-X|--request)\s+['"]?([A-Z]+)['"]?/i);
  const dataMatch = normalized.match(/(?:--data-raw|--data-binary|--data|-d)\s+(?:'([^']*)'|"((?:\\.|[^"\\])*)")/);
  const rawBody = dataMatch ? (dataMatch[1] !== undefined ? dataMatch[1] : (dataMatch[2] || '').replace(/\\"/g, '"')) : '';

  const method = (methodMatch ? methodMatch[1] : rawBody ? 'POST' : 'GET').toUpperCase();

  const rawHeaders: Record<string, string> = {};
  const headerRe = /(?:-H|--header)\s+(?:'([^']*)'|"([^"]*)")/g;
  let m: RegExpExecArray | null;
  while ((m = headerRe.exec(normalized)) !== null) {
    const line = m[1] || m[2] || '';
    const idx = line.indexOf(':');
    if (idx > 0) {
      rawHeaders[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
  }

  let payload: unknown = null;
  if (rawBody.trim()) {
    try {
      payload = JSON.parse(rawBody);
    } catch {
      payload = rawBody;
    }
  }

  const { safeHeaders, strippedSensitiveHeaders } = splitHeaderSanitization(rawHeaders);
  return {
    method,
    endpoint: toPathnameWithQuery(rawUrl),
    payload,
    safeHeaders,
    strippedSensitiveHeaders,
  };
}

/**
 * 从浏览器导出的 HAR JSON 中提取脱敏后的写操作 API 造数步骤（默认仅提取 POST/PUT 业务接口，自动剥离明文认证头）
 */
export function extractApiStepsFromHar(
  harObject: { log?: { entries?: Array<{ request?: { method?: string; url?: string; headers?: Array<{ name: string; value: string }>; postData?: { text?: string } } }> } },
  urlFilter: RegExp = /\/api\//i,
): ParsedSeedStep[] {
  const entries = harObject?.log?.entries || [];
  const results: ParsedSeedStep[] = [];

  for (const entry of entries) {
    const req = entry?.request;
    if (!req?.url) continue;
    const method = String(req.method || 'GET').toUpperCase();
    if (!['POST', 'PUT'].includes(method)) continue;
    if (!urlFilter.test(req.url)) continue;

    const rawHeaders: Record<string, string> = {};
    for (const h of req.headers || []) {
      if (h?.name) rawHeaders[h.name] = h.value ?? '';
    }
    const { safeHeaders, strippedSensitiveHeaders } = splitHeaderSanitization(rawHeaders);

    let payload: unknown = null;
    const rawBody = req.postData?.text || '';
    if (rawBody.trim()) {
      try {
        payload = JSON.parse(rawBody);
      } catch {
        payload = rawBody;
      }
    }

    results.push({
      method,
      endpoint: toPathnameWithQuery(req.url),
      payload,
      safeHeaders,
      strippedSensitiveHeaders,
    });
  }
  return results;
}
