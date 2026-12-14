/**
 * 阶段 2 可视化环境与模型网关配置管理（.env 读写 + 零重启热生效 + 密文零回显 + 模型端点测活）
 *
 * 安全设计（ADR-07）：
 *   1. GET 视图绝不向前端回传明文密码（APP_PASS）或 API Key（LLM_API_KEY / RAG_API_KEY），仅返回已配置布尔值与 SHA-256 短指纹；
 *   2. 保存时若密文字段留空，自动保留原 .env / 内存中的已有凭据；仅当显式传入新值（或显式 clear_*）才变更；
 *   3. 写入 .env 强制剥离换行防注入，并设权限 0600；保存后同步刷新 envObj、NO_PROXY、白名单与绝对路径 APP_AUTH_FILE。
 */
import fs from 'node:fs';
import path from 'node:path';
import { ensureNoProxyHosts, extractNoProxyHost } from '../../poc-framework/core/cdp-helper.ts';
import { maskSensitiveFingerprint } from './guardrails.ts';

export const PLAIN_CONFIG_KEYS = [
  'APP_BASE_URL',
  'APP_TENANT',
  'APP_TENANT_API',
  'APP_USER',
  'APP_NO_PROXY_DOMAINS',
  'MCP_ALLOWED_HOSTS',
  'POC_LIST_ROUTE',
  'POC_LIST_API_RE',
  'POC_CLICK_BTN_NAME',
  'POC_INPUT_LABEL',
  'POC_SELECT_LABEL',
  'POC_API_HEALTH_PATH',
  'DEBUG_CDP',
  'LLM_BASE_URL',
  'LLM_MODEL_NAME',
  'RAG_EMBEDDING_URL',
  'RAG_EMBEDDING_MODEL',
  'RAG_RERANK_URL',
  'RAG_RERANK_MODEL',
] as const;

export const SECRET_CONFIG_KEYS = ['APP_PASS', 'LLM_API_KEY', 'RAG_API_KEY'] as const;

export type PlainConfigKey = (typeof PLAIN_CONFIG_KEYS)[number];
export type SecretConfigKey = (typeof SECRET_CONFIG_KEYS)[number];

export interface SanitizedConfigView {
  envFilePath: string;
  envFileExists: boolean;
  resolvedAuthFile: string;
  values: Record<PlainConfigKey, string>;
  secrets: Record<SecretConfigKey, { configured: boolean; fingerprint: string }>;
}

export interface SaveConfigInput {
  values?: Partial<Record<PlainConfigKey, string>>;
  secrets?: Partial<Record<SecretConfigKey, string>>;
  clearSecrets?: SecretConfigKey[];
}

export interface GatewayProbeItem {
  name: 'llm' | 'embedding' | 'rerank';
  configured: boolean;
  url?: string;
  model?: string;
  ok: boolean;
  status?: number;
  latencyMs: number;
  message: string;
}

function stripLineBreaks(raw: string): string {
  return String(raw ?? '').replace(/[\r\n]+/g, ' ').trim();
}

function parseDotEnvText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIdx = cleaned.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = cleaned.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = cleaned.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function formatEnvValue(val: string): string {
  const safe = stripLineBreaks(val);
  if (!safe) return '';
  if (/[\s#$"'`\\]/.test(safe)) {
    return `"${safe.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return safe;
}

/** 将相对或未设置的 APP_AUTH_FILE 规范为基于 workspaceRoot 的绝对路径，彻底避免子目录 cwd 错位 */
export function resolveAbsoluteAuthFile(
  workspaceRoot: string,
  envObj: Record<string, string | undefined>,
): string {
  const raw = String(envObj.APP_AUTH_FILE || '').trim();
  if (!raw) return path.resolve(workspaceRoot, '.auth/app-auth.json');
  return path.isAbsolute(raw) ? raw : path.resolve(workspaceRoot, raw);
}

/** 启动时轻量加载 workspaceRoot/.env（不覆盖已显式注入的高优先级环境变量） */
export function loadDotEnvIfPresent(
  workspaceRoot: string,
  envObj: Record<string, string | undefined> = process.env,
): { loaded: boolean; keys: string[] } {
  const envFile = path.join(path.resolve(workspaceRoot), '.env');
  if (!fs.existsSync(envFile) || !fs.statSync(envFile).isFile()) {
    return { loaded: false, keys: [] };
  }
  const parsed = parseDotEnvText(fs.readFileSync(envFile, 'utf8'));
  const loadedKeys: string[] = [];
  for (const [k, v] of Object.entries(parsed)) {
    if (envObj[k] === undefined || envObj[k] === '') {
      envObj[k] = v;
      loadedKeys.push(k);
    }
  }
  return { loaded: true, keys: loadedKeys };
}

/** 输出供前端可视化渲染的脱敏配置视图（绝不回传任何明文密码或 API Key） */
export function getSanitizedConfigView(
  workspaceRoot: string,
  envObj: Record<string, string | undefined>,
): SanitizedConfigView {
  const envFile = path.join(path.resolve(workspaceRoot), '.env');
  const values = {} as Record<PlainConfigKey, string>;
  for (const key of PLAIN_CONFIG_KEYS) {
    const raw = String(envObj[key] || '').trim();
    values[key] = raw.includes('<internal') || raw.includes('<your-') ? '' : raw;
  }
  const secrets = {} as Record<SecretConfigKey, { configured: boolean; fingerprint: string }>;
  for (const key of SECRET_CONFIG_KEYS) {
    const raw = String(envObj[key] || '').trim();
    const valid = Boolean(raw) && !raw.startsWith('<');
    secrets[key] = {
      configured: valid,
      fingerprint: valid ? maskSensitiveFingerprint(raw) : 'none',
    };
  }
  return {
    envFilePath: path.relative(workspaceRoot, envFile).replace(/\\/g, '/') || '.env',
    envFileExists: fs.existsSync(envFile),
    resolvedAuthFile: resolveAbsoluteAuthFile(workspaceRoot, envObj),
    values,
    secrets,
  };
}

function validateOptionalHttpUrl(field: string, val: string): void {
  if (!val) return;
  let parsed: URL;
  try {
    parsed = new URL(val);
  } catch {
    throw new Error(`字段 ${field} 不是合法 URL：${val}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`字段 ${field} 仅允许 http/https 协议`);
  }
}

/**
 * 持久化保存 .env（权限 0600）并立即热更新内存 envObj 与 NO_PROXY（无需重启服务）
 */
export function saveEnvConfig(
  workspaceRoot: string,
  input: SaveConfigInput,
  envObj: Record<string, string | undefined>,
): SanitizedConfigView {
  const absRoot = path.resolve(workspaceRoot);
  const envFile = path.join(absRoot, '.env');
  const existingDisk = fs.existsSync(envFile) ? parseDotEnvText(fs.readFileSync(envFile, 'utf8')) : {};
  const merged: Record<string, string> = { ...existingDisk };

  const incomingValues = input.values ?? {};
  for (const key of PLAIN_CONFIG_KEYS) {
    if (incomingValues[key] === undefined) continue;
    const clean = stripLineBreaks(String(incomingValues[key]));
    if (
      key === 'APP_BASE_URL' ||
      key === 'DEBUG_CDP' ||
      key === 'LLM_BASE_URL' ||
      key === 'RAG_EMBEDDING_URL' ||
      key === 'RAG_RERANK_URL'
    ) {
      validateOptionalHttpUrl(key, clean);
    }
    merged[key] = clean;
    envObj[key] = clean;
  }

  const clearSet = new Set<SecretConfigKey>(input.clearSecrets ?? []);
  const incomingSecrets = input.secrets ?? {};
  for (const key of SECRET_CONFIG_KEYS) {
    if (clearSet.has(key)) {
      merged[key] = '';
      envObj[key] = '';
      continue;
    }
    const raw = incomingSecrets[key];
    // 密文留空表示“保留已有凭据”，绝不意外清空
    if (typeof raw === 'string' && raw.trim()) {
      const clean = stripLineBreaks(raw);
      merged[key] = clean;
      envObj[key] = clean;
    } else if (merged[key] === undefined && envObj[key]) {
      merged[key] = String(envObj[key]);
    }
  }

  // 自动将 APP_BASE_URL 主机并入白名单与 NO_PROXY，并固化绝对路径 APP_AUTH_FILE 防止子进程目录错位
  const authFileAbs = resolveAbsoluteAuthFile(absRoot, envObj);
  merged.APP_AUTH_FILE = authFileAbs;
  envObj.APP_AUTH_FILE = authFileAbs;

  const baseHost = extractNoProxyHost(envObj.APP_BASE_URL || '');
  if (baseHost) {
    const allowedSet = new Set(
      String(envObj.MCP_ALLOWED_HOSTS || '127.0.0.1,localhost')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    );
    allowedSet.add('127.0.0.1');
    allowedSet.add('localhost');
    allowedSet.add(baseHost);
    const allowedStr = [...allowedSet].join(',');
    merged.MCP_ALLOWED_HOSTS = allowedStr;
    envObj.MCP_ALLOWED_HOSTS = allowedStr;
  }

  // 自动把业务域名与内网模型网关域名并入 APP_NO_PROXY_DOMAINS 与进程 NO_PROXY
  const noProxySet = new Set(
    String(envObj.APP_NO_PROXY_DOMAINS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  for (const u of [
    envObj.APP_BASE_URL,
    envObj.LLM_BASE_URL,
    envObj.RAG_EMBEDDING_URL,
    envObj.RAG_RERANK_URL,
  ]) {
    const h = extractNoProxyHost(u || '');
    if (h && h !== '127.0.0.1' && h !== 'localhost') noProxySet.add(h);
  }
  const noProxyDomains = [...noProxySet].join(',');
  merged.APP_NO_PROXY_DOMAINS = noProxyDomains;
  envObj.APP_NO_PROXY_DOMAINS = noProxyDomains;

  ensureNoProxyHosts(
    [
      envObj.DEBUG_CDP,
      envObj.APP_BASE_URL,
      envObj.LLM_BASE_URL,
      envObj.RAG_EMBEDDING_URL,
      envObj.RAG_RERANK_URL,
    ],
    envObj,
  );

  // 同步写入 process.env（如果调用方直接共享 process.env，上面已同步；保持单进程子服务一致）
  const lines = [
    '# Managed by ZHLX-AI-tester Web Shell (0600, ignored by git)',
    ...Object.keys(merged)
      .sort()
      .map((k) => `${k}=${formatEnvValue(merged[k])}`),
    '',
  ];
  fs.writeFileSync(envFile, lines.join('\n'), { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(envFile, 0o600);
  } catch {
    // Windows 忽略 POSIX chmod
  }

  return getSanitizedConfigView(absRoot, envObj);
}

/** 一键探测内网 LLM / Embedding / Reranker 端点连通性（只读、短超时、零凭据回显） */
export async function probeAiGateways(
  envObj: Record<string, string | undefined>,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<{ ok: boolean; results: GatewayProbeItem[] }> {
  ensureNoProxyHosts(
    [envObj.LLM_BASE_URL, envObj.RAG_EMBEDDING_URL, envObj.RAG_RERANK_URL],
    envObj,
  );
  const results: GatewayProbeItem[] = [];

  const runProbe = async (
    name: GatewayProbeItem['name'],
    url: string,
    model: string,
    apiKey: string,
    body: Record<string, unknown>,
  ): Promise<GatewayProbeItem> => {
    if (!url || url.includes('<internal')) {
      return {
        name,
        configured: false,
        ok: false,
        latencyMs: 0,
        message: '未配置（离线模式自动降级可用）',
      };
    }
    const started = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8_000);
    try {
      const resp = await fetchFn(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(apiKey && !apiKey.startsWith('<') ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const latencyMs = Date.now() - started;
      if (resp.ok) {
        return { name, configured: true, url, model, ok: true, status: resp.status, latencyMs, message: `连通正常（HTTP ${resp.status}）` };
      }
      const errSnippet = (await resp.text().catch(() => '')).slice(0, 120);
      return {
        name,
        configured: true,
        url,
        model,
        ok: false,
        status: resp.status,
        latencyMs,
        message: `HTTP ${resp.status}${errSnippet ? `: ${errSnippet}` : ''}`,
      };
    } catch (err) {
      return {
        name,
        configured: true,
        url,
        model,
        ok: false,
        latencyMs: Date.now() - started,
        message: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
    }
  };

  const llmBase = String(envObj.LLM_BASE_URL || '').trim();
  const llmModel = String(envObj.LLM_MODEL_NAME || 'qwen4-35b-a3b').trim();
  const llmKey = String(envObj.LLM_API_KEY || '').trim();
  results.push(
    await runProbe(
      'llm',
      llmBase && !llmBase.includes('<internal') ? `${llmBase.replace(/\/$/, '')}/chat/completions` : '',
      llmModel,
      llmKey,
      {
        model: llmModel,
        max_tokens: 8,
        temperature: 0,
        messages: [{ role: 'user', content: 'ping' }],
      },
    ),
  );

  const ragKey = String(envObj.RAG_API_KEY || envObj.LLM_API_KEY || '').trim();
  const embedUrl = String(envObj.RAG_EMBEDDING_URL || '').trim();
  const embedModel = String(envObj.RAG_EMBEDDING_MODEL || 'qwen3-embedding-4b').trim();
  results.push(
    await runProbe('embedding', embedUrl, embedModel, ragKey, {
      model: embedModel,
      input: ['ping'],
    }),
  );

  const rerankUrl = String(envObj.RAG_RERANK_URL || '').trim();
  const rerankModel = String(envObj.RAG_RERANK_MODEL || 'bge-reranker-v2-m3').trim();
  results.push(
    await runProbe('rerank', rerankUrl, rerankModel, ragKey, {
      model: rerankModel,
      query: 'ping',
      documents: ['ping'],
      top_n: 1,
    }),
  );

  const configuredItems = results.filter((r) => r.configured);
  const ok = configuredItems.length > 0 && configuredItems.every((r) => r.ok);
  return { ok, results };
}
