/**
 * 环境认证态与 CDP 探活检查器（check_env_auth_status 工具核心）
 *
 * 复用 poc-framework/core/cdp-helper.ts 的 NO_PROXY 免疫机制，
 * 零 Playwright 运行时依赖，直接读取双通道快照（.auth/app-auth.json 或多角色 .auth/role-<role>.json）
 * 与本地 CDP 调试端口 /json/version，输出脱敏指纹与是否建议跳过 auth.setup 的结论。
 */
import fs from 'node:fs';
import path from 'node:path';
import { ensureNoProxyHosts } from '../../poc-framework/core/cdp-helper.ts';
import type { EnvAuthStatusResult } from './types.ts';
import { maskSensitiveFingerprint } from './guardrails.ts';

export interface CheckAuthOptions {
  workspaceRoot: string;
  envId?: string;
  authRole?: string;
  authFileOverride?: string;
  cdpUrl?: string;
  maxAgeMs?: number;
  cdpTimeoutMs?: number;
  envObj?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
}

const DEFAULT_MAX_AGE_MS = 8 * 60 * 60 * 1000;
const TOKEN_KEY_RE = /(token|authorization|auth|jwt|access_token)/i;

/** 复用 poc-framework/core/fixtures.ts 约定的角色鉴权文件路径解析（不引入 @playwright/test） */
export function resolveAuthFilePath(
  workspaceRoot: string,
  authRole = '',
  envObj: Record<string, string | undefined> = process.env,
): string {
  const cleanRole = String(authRole || envObj.APP_AUTH_ROLE || '').trim();
  if (!cleanRole || cleanRole === 'default') {
    const raw = envObj.APP_AUTH_FILE || '.auth/app-auth.json';
    return path.isAbsolute(raw) ? raw : path.resolve(workspaceRoot, raw);
  }
  const mapRaw = String(envObj.APP_ROLE_AUTH_MAP || '').trim();
  if (mapRaw) {
    try {
      const parsed = JSON.parse(mapRaw) as Record<string, string>;
      if (parsed[cleanRole]) {
        return path.resolve(workspaceRoot, parsed[cleanRole]);
      }
    } catch {
      // ignore invalid json map
    }
  }
  const safeRole = cleanRole.replace(/[^a-zA-Z0-9._-]+/g, '_');
  return path.resolve(workspaceRoot, `.auth/role-${safeRole}.json`);
}

function extractFirstTokenFromDualAuth(parsed: Record<string, unknown>): string {
  const sessionStorage = parsed.sessionStorage;
  if (sessionStorage && typeof sessionStorage === 'object' && !Array.isArray(sessionStorage)) {
    for (const [k, v] of Object.entries(sessionStorage as Record<string, unknown>)) {
      if (TOKEN_KEY_RE.test(k) && !/refresh/i.test(k) && typeof v === 'string' && v.trim()) {
        return v.trim();
      }
    }
  }
  const storageState = (parsed.storageState || parsed) as Record<string, unknown>;
  const origins = Array.isArray(storageState.origins) ? storageState.origins : [];
  for (const org of origins) {
    const ls = Array.isArray((org as Record<string, unknown>)?.localStorage)
      ? ((org as Record<string, unknown>).localStorage as Array<{ name?: string; value?: string }>)
      : [];
    for (const item of ls) {
      if (item?.name && TOKEN_KEY_RE.test(item.name) && !/refresh/i.test(item.name) && item.value) {
        return String(item.value).trim();
      }
    }
  }
  const cookies = Array.isArray(storageState.cookies)
    ? (storageState.cookies as Array<{ name?: string; value?: string }>)
    : [];
  for (const c of cookies) {
    if (c?.name && TOKEN_KEY_RE.test(c.name) && c.value) {
      return String(c.value).trim();
    }
  }
  return '';
}

export async function checkEnvAuthStatus(options: CheckAuthOptions): Promise<EnvAuthStatusResult> {
  const envObj = options.envObj ?? process.env;
  const envId = String(options.envId || 'default').trim() || 'default';
  const authRole = String(options.authRole || envObj.APP_AUTH_ROLE || 'default').trim() || 'default';
  const maxAgeMs = Math.max(60_000, options.maxAgeMs ?? DEFAULT_MAX_AGE_MS);
  const cdpUrl = String(options.cdpUrl ?? envObj.DEBUG_CDP ?? envObj.TEST_CDP_URL ?? '').trim();
  const warnings: string[] = [];

  const authFile = options.authFileOverride
    ? path.resolve(options.workspaceRoot, options.authFileOverride)
    : resolveAuthFilePath(options.workspaceRoot, authRole === 'default' ? '' : authRole, envObj);

  let authFileExists = false;
  let dualAuthValid = false;
  let savedAt: string | undefined;
  let ageSeconds: number | undefined;
  let expiresInSec = 0;
  let cookieCount = 0;
  let sessionKeyCount = 0;
  let localKeyCount = 0;
  let tokenFingerprint = 'none';

  if (fs.existsSync(authFile) && fs.statSync(authFile).isFile()) {
    authFileExists = true;
    try {
      const raw = JSON.parse(fs.readFileSync(authFile, 'utf8')) as Record<string, unknown>;
      const storageState = (raw.storageState || raw) as Record<string, unknown>;
      const cookies = Array.isArray(storageState.cookies)
        ? (storageState.cookies as Array<{ expires?: number }>)
        : [];
      const origins = Array.isArray(storageState.origins) ? storageState.origins : [];
      const sessionStorage =
        raw.sessionStorage && typeof raw.sessionStorage === 'object' && !Array.isArray(raw.sessionStorage)
          ? (raw.sessionStorage as Record<string, unknown>)
          : {};

      cookieCount = cookies.length;
      sessionKeyCount = Object.keys(sessionStorage).length;
      for (const org of origins) {
        const ls = (org as Record<string, unknown>)?.localStorage;
        if (Array.isArray(ls)) localKeyCount += ls.length;
      }

      const stat = fs.statSync(authFile);
      const savedMs =
        typeof raw.savedAt === 'string' && !Number.isNaN(Date.parse(raw.savedAt))
          ? Date.parse(raw.savedAt)
          : stat.mtimeMs;
      savedAt = new Date(savedMs).toISOString();
      const ageMs = Math.max(0, Date.now() - savedMs);
      ageSeconds = Math.round(ageMs / 1000);
      let remainingSec = Math.max(0, Math.round((maxAgeMs - ageMs) / 1000));

      // 若持久化 Cookie 携带更早的明确到期时间，取较小值避免高估有效期
      const nowSec = Math.floor(Date.now() / 1000);
      const finiteCookieRemaining = cookies
        .map((c) => (typeof c.expires === 'number' && c.expires > 0 ? Math.round(c.expires - nowSec) : null))
        .filter((v): v is number => v !== null);
      if (finiteCookieRemaining.length > 0) {
        const minCookieRem = Math.min(...finiteCookieRemaining);
        if (minCookieRem <= 0) {
          remainingSec = 0;
          warnings.push('检测到双通道快照中的关键 Cookie 已过期，建议重新执行 save-auth.mjs 刷新登录态');
        } else {
          remainingSec = Math.min(remainingSec, minCookieRem);
        }
      }

      expiresInSec = remainingSec;
      const token = extractFirstTokenFromDualAuth(raw);
      tokenFingerprint = maskSensitiveFingerprint(token);

      if (cookieCount === 0 && sessionKeyCount === 0 && localKeyCount === 0) {
        warnings.push('认证文件为空壳（cookies=0 且 storage=0），无法免重登');
      } else if (remainingSec <= 0) {
        warnings.push(`双通道认证文件已超过有效期（age=${ageSeconds}s），建议刷新`);
      } else {
        dualAuthValid = true;
      }
    } catch (err) {
      warnings.push(`认证文件解析失败：${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    warnings.push(`未找到双通道登录态文件：${path.relative(options.workspaceRoot, authFile).replace(/\\/g, '/')}`);
  }

  // 可选 CDP 端口探活（先豁免本地环回代理防 404/502）
  let cdpReachable = false;
  let cdpBrowserVersion: string | undefined;
  let cdpError: string | undefined;
  if (cdpUrl) {
    ensureNoProxyHosts([cdpUrl], envObj);
    const fetchFn = options.fetchImpl ?? globalThis.fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(300, options.cdpTimeoutMs ?? 2_500));
    try {
      const endpoint = new URL('/json/version', cdpUrl).href;
      const resp = await fetchFn(endpoint, { signal: controller.signal });
      if (resp.ok) {
        const info = (await resp.json()) as { Browser?: string };
        cdpReachable = true;
        cdpBrowserVersion = info.Browser || 'unknown';
      } else {
        cdpError = `HTTP ${resp.status}`;
        warnings.push(`CDP 端点 ${cdpUrl} 返回 HTTP ${resp.status}（请核查 NO_PROXY 与 Chrome --remote-debugging-port）`);
      }
    } catch (err) {
      cdpError = err instanceof Error ? err.message : String(err);
      warnings.push(`CDP 端点不可达（${cdpUrl}）：${cdpError}`);
    } finally {
      clearTimeout(timer);
    }
  }

  const authValid = cdpReachable || dualAuthValid;
  const source: EnvAuthStatusResult['source'] = cdpReachable
    ? 'cdp'
    : dualAuthValid
      ? 'dual-auth-file'
      : 'none';

  return {
    envId,
    authRole,
    authFile: path.relative(options.workspaceRoot, authFile).replace(/\\/g, '/'),
    authFileExists,
    authValid,
    skipSetupRecommended: authValid,
    source,
    savedAt,
    ageSeconds,
    expiresInSec: cdpReachable ? Math.max(expiresInSec, 3600) : expiresInSec,
    cookieCount,
    sessionKeyCount,
    localKeyCount,
    tokenFingerprint,
    cdpUrl: cdpUrl || undefined,
    cdpReachable,
    cdpBrowserVersion,
    cdpError,
    warnings,
  };
}
