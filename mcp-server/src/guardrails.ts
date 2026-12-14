/**
 * 阶段 2 安全与防假绿护栏（严格落实 ADR-06 / ADR-07 / ADR-10）
 *
 * 覆盖 6 道代码级硬闸门：
 *   1. URL 白名单校验（严禁任意外网/file:// 探测，防止 SSRF 与误打生产环境）
 *   2. Spec 路径逃逸与白名单校验（仅允许仓库内 *.spec.{ts,mjs,js}，彻底阻断路径穿越与命令注入）
 *   3. AUTO_ 测试数据隔离前缀强制校验
 *   4. 自愈补丁 AST/Diff 防假绿断言锁（硬拒删除/弱化 expect、去除 waitForResponse、新增 expect(true) 或高危动作词）
 *   5. 凭据/敏感字段日志脱敏与 SHA-256 短指纹
 *   6. 35B 上下文行数硬截断（search_qa_knowledge ≤80 行、归因证据 ≤150 行）
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PatchSafetyReport } from './types.ts';

/** 同步 ADR-07 与 poc-framework 高危业务写删动作禁令 */
export const FORBIDDEN_ACTION_RE = /(提交|外部推送|批量推送|推送|删除|作废|审核通过|审批通过|驳回|发布|销毁)/;

/** 默认允许作为 Spec 搜索根的仓库相对目录 */
export const DEFAULT_SPEC_ROOTS = [
  'poc-framework/tests',
  'reusable-kit/examples',
  'pilot-kit',
];

/** 对任意敏感值仅输出长度与 8 位不可逆 SHA-256 指纹，绝不回显明文 */
export function maskSensitiveFingerprint(raw: string): string {
  const s = String(raw || '').trim();
  if (!s) return 'none';
  const digest = crypto.createHash('sha256').update(s).digest('hex').slice(0, 8);
  return `len=${s.length},sha256:${digest}`;
}

/** 递归脱敏对象中的凭据/Token 字段，用于审计日志与排障回显 */
export function sanitizeForAudit(input: unknown, depth = 0): unknown {
  if (depth > 4) return '[depth-limit]';
  if (input === null || input === undefined) return input;
  if (typeof input === 'string') {
    const trimmed = input.length > 240 ? `${input.slice(0, 240)}...(len=${input.length})` : input;
    return trimmed
      .replace(/(Bearer\s+)[A-Za-z0-9._-]{8,}/gi, (_m, p1: string) => `${p1}[REDACTED]`)
      .replace(/(Basic\s+)[A-Za-z0-9+/=]{8,}/gi, (_m, p1: string) => `${p1}[REDACTED]`);
  }
  if (typeof input !== 'object') return input;
  if (Array.isArray(input)) {
    return input.slice(0, 20).map((item) => sanitizeForAudit(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (/(pass|password|secret|token|cookie|authorization|api[_-]?key)/i.test(k)) {
      out[k] = typeof v === 'string' ? `[REDACTED:${maskSensitiveFingerprint(v)}]` : '[REDACTED]';
    } else {
      out[k] = sanitizeForAudit(v, depth + 1);
    }
  }
  return out;
}

/** 从环境变量解析允许访问的测试目标主机白名单 */
export function resolveAllowedHosts(envObj: Record<string, string | undefined> = process.env): string[] {
  const hosts = new Set<string>(['127.0.0.1', 'localhost', '::1', 'example.local']);
  const explicit = String(envObj.MCP_ALLOWED_HOSTS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  for (const h of explicit) hosts.add(h);

  for (const urlEnv of [envObj.APP_BASE_URL, envObj.TEST_BASE_URL, envObj.API_BASE_URL]) {
    if (!urlEnv) continue;
    try {
      const u = new URL(urlEnv);
      if (u.hostname) hosts.add(u.hostname.toLowerCase());
    } catch {
      // ignore placeholder values such as http://<internal-host>
    }
  }
  return [...hosts];
}

/** 校验目标测试 URL 是否处于白名单且使用 http/https 协议 */
export function validateTargetUrl(
  rawUrl: string,
  allowedHosts: string[] = resolveAllowedHosts(),
): { ok: boolean; normalizedUrl?: string; hostname?: string; reason?: string } {
  const text = String(rawUrl || '').trim();
  if (!text) {
    return { ok: false, reason: '目标 URL 不能为空（请配置 APP_BASE_URL 或传入 env 映射）' };
  }
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return { ok: false, reason: `非法 URL 格式：${text}` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `仅允许 http/https 协议，已拦截：${parsed.protocol}` };
  }
  const host = parsed.hostname.toLowerCase();
  const matched = allowedHosts.some((rule) => {
    const r = rule.trim().toLowerCase();
    if (!r) return false;
    if (r.startsWith('.')) return host.endsWith(r) || host === r.slice(1);
    if (r.startsWith('*.')) return host.endsWith(r.slice(1));
    return host === r;
  });
  if (!matched) {
    return {
      ok: false,
      hostname: host,
      reason: `URL 主机 "${host}" 不在白名单 MCP_ALLOWED_HOSTS=[${allowedHosts.join(', ')}] 内，已按 ADR-06 安全拦截`,
    };
  }
  return { ok: true, normalizedUrl: parsed.href.replace(/\/$/, ''), hostname: host };
}

/** 校验并解析 Spec / 套件路径：防目录穿越、防命令注入、限制在白名单根目录下 */
export function resolveSafeSpecPath(
  suiteOrSpec: string,
  workspaceRoot: string,
  allowedRoots: string[] = DEFAULT_SPEC_ROOTS,
): { ok: boolean; absolutePath?: string; relativePath?: string; projectRoot?: string; reason?: string } {
  const raw = String(suiteOrSpec || '').trim();
  if (!raw) {
    return { ok: false, reason: 'suite_or_spec 不能为空' };
  }
  if (/[;&|`$<>\\\n\r]/.test(raw)) {
    return { ok: false, reason: `suite_or_spec 包含非法字符（疑似注入或非 POSIX 路径）：${raw}` };
  }

  // 预置快捷套件别名，便于 35B 模型低错误调用
  const presetMap: Record<string, string> = {
    'poc-smoke': 'poc-framework/tests/poc-verify.spec.ts',
    'poc-verify': 'poc-framework/tests/poc-verify.spec.ts',
    'list-init': 'reusable-kit/examples/list-init.spec.mjs',
    'crud-draft': 'reusable-kit/examples/crud-draft.spec.mjs',
    'entity-create': 'reusable-kit/examples/entity-create.spec.mjs',
  };
  const mapped = presetMap[raw] || raw;

  const absRoot = path.resolve(workspaceRoot);
  const absTarget = path.resolve(absRoot, mapped);

  // 确保解析结果位于白名单目录内（防止 ../ 越权访问任意目录）
  const allowedAbsRoots = allowedRoots.map((r) => path.resolve(absRoot, r));
  const inAllowedRoot = allowedAbsRoots.some((rootDir) => {
    const rel = path.relative(rootDir, absTarget);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  });
  if (!inAllowedRoot) {
    return {
      ok: false,
      reason: `路径 "${mapped}" 超出允许的测试脚本目录 [${allowedRoots.join(', ')}]`,
    };
  }

  if (!/\.spec\.(ts|mjs|js)$/i.test(absTarget)) {
    return { ok: false, reason: `仅允许执行 *.spec.{ts,mjs,js} 测试文件，已拦截：${mapped}` };
  }

  if (!fs.existsSync(absTarget) || !fs.statSync(absTarget).isFile()) {
    return { ok: false, reason: `目标测试脚本不存在：${path.relative(absRoot, absTarget).replace(/\\/g, '/')}` };
  }

  const relPosix = path.relative(absRoot, absTarget).replace(/\\/g, '/');
  const projectRoot = relPosix.startsWith('poc-framework/')
    ? path.join(absRoot, 'poc-framework')
    : absRoot;

  return {
    ok: true,
    absolutePath: absTarget,
    relativePath: relPosix,
    projectRoot,
  };
}

/** 强制确保测试数据隔离前缀以 AUTO_ 开头（支持 worker 并发隔离） */
export function ensureAutoDataPrefix(rawPrefix?: string, workerTag = ''): string {
  const cleaned = String(rawPrefix || 'AUTO_WB_')
    .trim()
    .replace(/[^A-Za-z0-9_-]/g, '_');
  const base = cleaned.toUpperCase().startsWith('AUTO_') ? cleaned : `AUTO_${cleaned}`;
  return workerTag ? `${base.replace(/_+$/, '')}_${workerTag}_` : base;
}

/**
 * 自愈补丁 AST/Diff 防假绿静态安全锁（ADR-07 / ADR-10）
 *
 * 严格审查统一 Diff（unified diff）中的删改行：
 *   - 禁止删除/注释原有 expect(...)、assert.* 断言行；
 *   - 禁止新增 expect(true)、expect(1).toBe(1)、test.skip / test.only；
 *   - 禁止删除 waitForResponse / clickAndWaitApi / createApiAuditor / assertApiStatus 接口审计；
 *   - 禁止新增 waitForTimeout(>=3000) 死等；
 *   - 禁止引入高危业务动作词（提交/推送/删除/作废等）；
 *   - 禁止移除 AUTO_ 数据前缀或 safeDeleteAutoRecord 安全删除护栏。
 */
export function validatePatchSafety(unifiedDiff: string): PatchSafetyReport {
  const violations: PatchSafetyReport['violations'] = [];
  const lines = String(unifiedDiff || '').split(/\r?\n/);

  let removedExpectCount = 0;
  let addedExpectCount = 0;

  for (const rawLine of lines) {
    // 跳过 diff 文件头与 hunk 头
    if (
      rawLine.startsWith('+++') ||
      rawLine.startsWith('---') ||
      rawLine.startsWith('@@') ||
      rawLine.startsWith('diff --git')
    ) {
      continue;
    }

    if (rawLine.startsWith('-')) {
      const code = rawLine.slice(1).trim();
      if (!code || code.startsWith('//') || code.startsWith('*')) continue;

      if (/\b(?:expect|assert)\s*[.(]/.test(code)) {
        removedExpectCount += 1;
        violations.push({
          rule: 'ASSERTION_DELETE_OR_WEAKEN',
          line: rawLine,
          reason: '禁止删除或改动人工冻结的核心业务断言（expect/assert），请人工裁决是否属于 SUSPECT_BUG 或 FIX_CASE',
        });
      }
      if (/\b(?:waitForResponse|clickAndWaitApi|waitForListReady|createApiAuditor)\b/.test(code)) {
        violations.push({
          rule: 'API_AUDIT_REMOVAL',
          line: rawLine,
          reason: '禁止删除后端接口响应校验（防止引入 NO_API 假绿）',
        });
      }
      if (/\b(?:safeDeleteAutoRecord|FORBIDDEN_ACTION_RE|AUTO_)\b/.test(code)) {
        violations.push({
          rule: 'DATA_SAFETY_REMOVAL',
          line: rawLine,
          reason: '禁止移除 AUTO_ 测试数据隔离前缀或安全删除护栏',
        });
      }
    } else if (rawLine.startsWith('+')) {
      const code = rawLine.slice(1).trim();
      if (!code) continue;

      if (/\bexpect\s*\(\s*(?:true|1|'ok'|"ok")\s*\)/.test(code)) {
        violations.push({
          rule: 'FAKE_GREEN_ASSERTION',
          line: rawLine,
          reason: '严禁新增恒真假绿断言（如 expect(true).toBe(true)）',
        });
      }
      if (/\b(?:expect|assert)\s*[.(]/.test(code)) {
        addedExpectCount += 1;
      }
      if (/\btest\.(?:skip|only)\s*\(|\.(?:skip)\s*\(/.test(code)) {
        violations.push({
          rule: 'SKIP_BYPASS',
          line: rawLine,
          reason: '禁止通过 test.skip / test.only 绕过失败用例（真实缺陷须经人工确认后标 test.fixme 并附缺陷证据）',
        });
      }
      if (/\/\/\s*(?:await\s+)?expect\s*[.(]/.test(code)) {
        violations.push({
          rule: 'ASSERTION_COMMENTED_OUT',
          line: rawLine,
          reason: '禁止注释原有 expect 业务断言',
        });
      }
      const sleepMatch = code.match(/\bwaitForTimeout\s*\(\s*(\d[\d_]*)\s*\)/);
      if (sleepMatch) {
        const ms = Number(sleepMatch[1].replace(/_/g, ''));
        if (Number.isFinite(ms) && ms >= 3_000) {
          violations.push({
            rule: 'EXCESSIVE_FIXED_SLEEP',
            line: rawLine,
            reason: `禁止在自愈补丁中引入 ≥3000ms 的固定死等（waitForTimeout(${ms})），应改用元素可见或 waitForResponse 条件等待`,
          });
        }
      }
      if (FORBIDDEN_ACTION_RE.test(code) && !/FORBIDDEN_ACTION_RE/.test(code)) {
        // 排除纯注释说明（非操作代码），若出现在点击/名称字面量则硬拦
        if (!code.startsWith('//') && !code.startsWith('*')) {
          violations.push({
            rule: 'FORBIDDEN_HIGH_RISK_ACTION',
            line: rawLine,
            reason: '补丁触及高危写删动作词（提交/推送/删除/作废/审批等），违反 ADR-07 安全红线',
          });
        }
      }
    }
  }

  // 防御检查：即便仅做新增，也不应无端删减断言总数
  if (removedExpectCount > 0 && addedExpectCount < removedExpectCount) {
    const already = violations.some((v) => v.rule === 'ASSERTION_DELETE_OR_WEAKEN');
    if (!already) {
      violations.push({
        rule: 'ASSERTION_COUNT_DROP',
        line: `removed=${removedExpectCount}, added=${addedExpectCount}`,
        reason: '补丁导致断言数量净减少',
      });
    }
  }

  return {
    safe: violations.length === 0,
    violations,
  };
}

/** 强制按行数截断文本（35B 上下文护栏：RAG ≤80 行、归因证据 ≤150 行） */
export function clampLines(
  text: string,
  maxLines: number,
): { text: string; totalLines: number; keptLines: number; truncated: boolean } {
  const safeMax = Math.max(1, Math.floor(maxLines));
  const all = String(text || '').split(/\r?\n/);
  if (all.length <= safeMax) {
    return { text: all.join('\n'), totalLines: all.length, keptLines: all.length, truncated: false };
  }
  const kept = all.slice(0, safeMax);
  kept.push(`... [已按 ${safeMax} 行护栏截断，省略剩余 ${all.length - safeMax} 行]`);
  return {
    text: kept.join('\n'),
    totalLines: all.length,
    keptLines: safeMax,
    truncated: true,
  };
}
