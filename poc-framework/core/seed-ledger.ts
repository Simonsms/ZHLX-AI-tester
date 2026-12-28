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

/** P2 #6（源自 xsoway/auto-api-test-harness: scenario/capture.py）：HAR 噪声值过滤 + 业务同义词三态关联门禁 */
export const HAR_NOISE_VALUES = new Set([
  '',
  '0',
  '1',
  'true',
  'false',
  'null',
  'undefined',
  'ok',
  'success',
  '200',
  'yes',
  'no',
  'none',
]);

export const HAR_SEMANTIC_SYNONYM_GROUPS: string[][] = [
  ['tenantid', 'orgid', 'companyid', 'corpid', 'deptid'],
  ['orderid', 'billid', 'docid', 'recordid', 'inboundid', 'outboundid', 'receiptid'],
  ['warehouseid', 'storeid', 'depotid', 'storageid'],
  ['userid', 'ownerid', 'creatorid', 'operatorid', 'applicantid', 'buyerid'],
  ['projectid', 'projid', 'workspaceid', 'programid'],
  ['itemid', 'materialid', 'goodsid', 'productid', 'skuid'],
  ['code', 'billcode', 'ordercode', 'billno', 'orderno', 'docno'],
];

export type HarCorrelationMatchType = 'exact' | 'semantic' | 'failed';
export type HarCorrelationGateStatus = 'green' | 'amber' | 'red';

export interface HarCorrelationLink {
  consumerStepIndex: number;
  consumerEndpoint: string;
  consumerKey: string;
  value: string;
  matchType: HarCorrelationMatchType;
  producerStepIndex?: number;
  producerEndpoint?: string;
  producerPath?: string;
}

export interface HarCorrelationReport {
  totalReferences: number;
  exactCount: number;
  semanticCount: number;
  failedCount: number;
  correlationRate: number;
  gateStatus: HarCorrelationGateStatus;
  links: HarCorrelationLink[];
}

function normalizeFieldKey(key: string): string {
  return String(key || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function areKeysSemanticSynonyms(k1: string, k2: string): boolean {
  const a = normalizeFieldKey(k1);
  const b = normalizeFieldKey(k2);
  if (!a || !b) return false;
  if (a === b) return true;
  for (const group of HAR_SEMANTIC_SYNONYM_GROUPS) {
    if (group.includes(a) && group.includes(b)) return true;
  }
  return false;
}

function isCandidateReferenceKey(key: string): boolean {
  const norm = normalizeFieldKey(key);
  if (/(?:id|code|no|key|uuid)$/.test(norm)) return true;
  for (const group of HAR_SEMANTIC_SYNONYM_GROUPS) {
    if (group.includes(norm)) return true;
  }
  return false;
}

function flattenJsonPrimitives(
  obj: unknown,
  prefix = '',
  out: Array<{ key: string; path: string; value: string }> = [],
  depth = 0,
): Array<{ key: string; path: string; value: string }> {
  if (depth > 5 || obj === null || obj === undefined) return out;
  if (Array.isArray(obj)) {
    obj.slice(0, 10).forEach((item, idx) => flattenJsonPrimitives(item, `${prefix}[${idx}]`, out, depth + 1));
    return out;
  }
  if (typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      const nextPath = prefix ? `${prefix}.${k}` : k;
      if (v === null || v === undefined) continue;
      if (typeof v === 'object') {
        flattenJsonPrimitives(v, nextPath, out, depth + 1);
      } else {
        const val = String(v).trim();
        if (!HAR_NOISE_VALUES.has(val.toLowerCase())) {
          out.push({ key: k, path: nextPath, value: val });
        }
      }
    }
  }
  return out;
}

/**
 * 分析多步 HAR 录制样本中的上下游业务 ID 关联质量：
 *   - 过滤空值/0/1/true/false/ok 等高频噪声；
 *   - 先做同键精确关联（exact），再做企业业务同义词组语义关联（semantic），未命中标 failed；
 *   - 输出三态门禁灯号：>=80% green（自动编排） / 50%~80% amber（抽检） / <50% red（阻断）。
 */
export function analyzeHarCorrelations(
  harObject: {
    log?: {
      entries?: Array<{
        request?: { method?: string; url?: string; postData?: { text?: string } };
        response?: { status?: number; content?: { text?: string } };
      }>;
    };
  },
  urlFilter: RegExp = /\/api\//i,
): HarCorrelationReport {
  const entries = (harObject?.log?.entries || []).filter((e) => e?.request?.url && urlFilter.test(e.request.url));
  const producedPool: Array<{ stepIndex: number; endpoint: string; key: string; path: string; value: string }> = [];
  const links: HarCorrelationLink[] = [];

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const reqUrl = entry.request?.url || '';
    const endpoint = toPathnameWithQuery(reqUrl);

    // 1) 从当前请求的 query 参数与 JSON body 中识别需要关联的业务 ID/Code 参数（仅从第 2 步起或池已有数据时校验）
    if (i > 0) {
      const reqRefs: Array<{ key: string; value: string }> = [];
      try {
        const u = new URL(reqUrl);
        for (const [k, v] of u.searchParams.entries()) {
          const cleanV = v.trim();
          if (isCandidateReferenceKey(k) && !HAR_NOISE_VALUES.has(cleanV.toLowerCase())) {
            reqRefs.push({ key: k, value: cleanV });
          }
        }
      } catch {
        // ignore relative url
      }

      const rawReqBody = entry.request?.postData?.text || '';
      if (rawReqBody.trim()) {
        try {
          const parsedReq = JSON.parse(rawReqBody);
          for (const item of flattenJsonPrimitives(parsedReq)) {
            if (isCandidateReferenceKey(item.key)) {
              reqRefs.push({ key: item.key, value: item.value });
            }
          }
        } catch {
          // ignore non-json body
        }
      }

      for (const ref of reqRefs) {
        const exactHit = [...producedPool]
          .reverse()
          .find((p) => p.value === ref.value && normalizeFieldKey(p.key) === normalizeFieldKey(ref.key));
        if (exactHit) {
          links.push({
            consumerStepIndex: i,
            consumerEndpoint: endpoint,
            consumerKey: ref.key,
            value: ref.value,
            matchType: 'exact',
            producerStepIndex: exactHit.stepIndex,
            producerEndpoint: exactHit.endpoint,
            producerPath: exactHit.path,
          });
          continue;
        }

        const semanticHit = [...producedPool]
          .reverse()
          .find(
            (p) =>
              p.value === ref.value &&
              (areKeysSemanticSynonyms(p.key, ref.key) ||
                (ref.value.length >= 6 && isCandidateReferenceKey(p.key))),
          );
        if (semanticHit) {
          links.push({
            consumerStepIndex: i,
            consumerEndpoint: endpoint,
            consumerKey: ref.key,
            value: ref.value,
            matchType: 'semantic',
            producerStepIndex: semanticHit.stepIndex,
            producerEndpoint: semanticHit.endpoint,
            producerPath: semanticHit.path,
          });
          continue;
        }

        links.push({
          consumerStepIndex: i,
          consumerEndpoint: endpoint,
          consumerKey: ref.key,
          value: ref.value,
          matchType: 'failed',
        });
      }
    }

    // 2) 将本步响应 JSON 中的非噪声值纳入上游输出池，供后续步骤关联
    const rawResp = entry.response?.content?.text || '';
    if (rawResp.trim()) {
      try {
        const parsedResp = JSON.parse(rawResp);
        for (const item of flattenJsonPrimitives(parsedResp)) {
          producedPool.push({
            stepIndex: i,
            endpoint,
            key: item.key,
            path: item.path,
            value: item.value,
          });
        }
      } catch {
        // ignore non-json response
      }
    }
  }

  const totalReferences = links.length;
  const exactCount = links.filter((l) => l.matchType === 'exact').length;
  const semanticCount = links.filter((l) => l.matchType === 'semantic').length;
  const failedCount = links.filter((l) => l.matchType === 'failed').length;
  const correlationRate =
    totalReferences === 0 ? 1 : Number(((exactCount + semanticCount) / totalReferences).toFixed(4));
  const gateStatus: HarCorrelationGateStatus =
    correlationRate >= 0.8 ? 'green' : correlationRate >= 0.5 ? 'amber' : 'red';

  return {
    totalReferences,
    exactCount,
    semanticCount,
    failedCount,
    correlationRate,
    gateStatus,
    links,
  };
}
