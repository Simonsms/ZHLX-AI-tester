/**
 * P2 #6（源自 xsoway/auto-api-test-harness: harness/fault.py · Playwright 零依赖移植版）：
 * 单变量故障注入与卸载恢复因果验证器（FaultInjector）
 *
 * 核心工程纪律：
 *   1. 单变量铁律（Single-Variable Invariant）：每条 FaultRule 每次只能变异恰好 1 个维度
 *      （statusCode | businessCode | emptyListPath | dropField | overrideField），严禁多变量混杂导致归因失真；
 *   2. 作用域自动卸载：withFault() 通过 Playwright 原生 page.route() 挂载，finally 中强制 page.unroute() 彻底恢复；
 *   3. 因果闭环复验：提供 verifyRecovery() 在卸载故障后复核接口/页面恢复健康。
 */
import type { Page, Route } from '@playwright/test';

export interface FaultRule {
  /** 目标接口 URL 匹配规则（字符串子串或正则） */
  urlPattern: string | RegExp;
  /** 可选 HTTP 方法限定（如 ['GET', 'POST']） */
  methods?: string[];
  /** 可选仅拦截前 N 次匹配（不传则作用域内全部匹配均注入） */
  maxHits?: number;
  /** 变异维度 1：强制改写 HTTP 状态码（如 500 / 503 / 403） */
  statusCode?: number;
  /** 变异维度 2：改写响应 JSON 业务错误码（如 { code: 50001, message: '模拟服务端异常' }） */
  businessCode?: { code: number | string; message?: string; codeField?: string; messageField?: string };
  /** 变异维度 3：将指定点分路径置空数组 []（如 'data.records' 或 'data.list'）测前端空态 */
  emptyListPath?: string;
  /** 变异维度 4：删除指定点分路径字段（如 'data.warehouseName'）测前端缺字段容错 */
  dropField?: string;
  /** 变异维度 5：定点覆写单个点分路径字段值 */
  overrideField?: { path: string; value: unknown };
}

export interface FaultRunResult<T> {
  value: T;
  hitCount: number;
  mutationKind: 'statusCode' | 'businessCode' | 'emptyListPath' | 'dropField' | 'overrideField';
  unrouted: boolean;
}

export interface RecoveryCheckResult {
  recovered: boolean;
  detail: string;
}

export class FaultRuleValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FaultRuleValidationError';
  }
}

/** 强制校验 FaultRule 恰好只声明 1 个故障变异维度（单变量因果纪律） */
export function validateSingleVariableFaultRule(
  rule: FaultRule,
): 'statusCode' | 'businessCode' | 'emptyListPath' | 'dropField' | 'overrideField' {
  const active: Array<'statusCode' | 'businessCode' | 'emptyListPath' | 'dropField' | 'overrideField'> = [];
  if (rule.statusCode !== undefined) active.push('statusCode');
  if (rule.businessCode !== undefined) active.push('businessCode');
  if (rule.emptyListPath !== undefined && rule.emptyListPath.trim() !== '') active.push('emptyListPath');
  if (rule.dropField !== undefined && rule.dropField.trim() !== '') active.push('dropField');
  if (rule.overrideField !== undefined) active.push('overrideField');

  if (active.length !== 1) {
    throw new FaultRuleValidationError(
      `FaultRule 违反单变量纪律：每次故障注入必须指定恰好 1 个变异维度，当前指定了 ${active.length} 个（${active.join(', ') || '无'}）`,
    );
  }
  return active[0];
}

function cloneJson<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj)) as T;
}

function setByPath(root: Record<string, unknown>, dotPath: string, value: unknown): boolean {
  const parts = dotPath.split('.').filter(Boolean);
  if (parts.length === 0) return false;
  let cur: unknown = root;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur || typeof cur !== 'object') return false;
    cur = (cur as Record<string, unknown>)[parts[i]];
  }
  if (!cur || typeof cur !== 'object') return false;
  (cur as Record<string, unknown>)[parts[parts.length - 1]] = value;
  return true;
}

function deleteByPath(root: Record<string, unknown>, dotPath: string): boolean {
  const parts = dotPath.split('.').filter(Boolean);
  if (parts.length === 0) return false;
  let cur: unknown = root;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur || typeof cur !== 'object') return false;
    cur = (cur as Record<string, unknown>)[parts[i]];
  }
  if (!cur || typeof cur !== 'object') return false;
  const leaf = parts[parts.length - 1];
  if (!(leaf in (cur as Record<string, unknown>))) return false;
  delete (cur as Record<string, unknown>)[leaf];
  return true;
}

/** 纯函数应用单变量 JSON 故障变异（便于离线单测与运行时复用） */
export function applyJsonFaultMutation(
  body: unknown,
  rule: FaultRule,
): { status: number; body: unknown; mutated: boolean } {
  const kind = validateSingleVariableFaultRule(rule);

  if (kind === 'statusCode') {
    return {
      status: rule.statusCode as number,
      body: {
        code: rule.statusCode,
        message: `Injected HTTP ${rule.statusCode} fault`,
      },
      mutated: true,
    };
  }

  const target =
    body && typeof body === 'object' && !Array.isArray(body)
      ? cloneJson(body as Record<string, unknown>)
      : {};

  if (kind === 'businessCode') {
    const bc = rule.businessCode!;
    target[bc.codeField || 'code'] = bc.code;
    if (bc.message !== undefined) {
      target[bc.messageField || 'msg'] = bc.message;
    }
    return { status: 200, body: target, mutated: true };
  }

  if (kind === 'emptyListPath') {
    const mutated = setByPath(target, rule.emptyListPath!, []);
    if (mutated && typeof (target.data as Record<string, unknown> | undefined)?.total === 'number') {
      (target.data as Record<string, unknown>).total = 0;
    }
    return { status: 200, body: target, mutated };
  }

  if (kind === 'dropField') {
    const mutated = deleteByPath(target, rule.dropField!);
    return { status: 200, body: target, mutated };
  }

  const ov = rule.overrideField!;
  const mutated = setByPath(target, ov.path, ov.value);
  return { status: 200, body: target, mutated };
}

export class FaultInjector {
  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  /**
   * 在受控作用域内通过 page.route() 注入单变量故障，结束时无论成功或抛错均自动 unroute 恢复干净状态。
   */
  async withFault<T>(rule: FaultRule, action: () => Promise<T>): Promise<FaultRunResult<T>> {
    const mutationKind = validateSingleVariableFaultRule(rule);
    const upperMethods = rule.methods?.map((m) => m.toUpperCase()) ?? null;
    let hitCount = 0;

    const routePattern =
      rule.urlPattern instanceof RegExp
        ? rule.urlPattern
        : (url: URL) => url.href.includes(rule.urlPattern as string);

    const handler = async (route: Route): Promise<void> => {
      const reqMethod = route.request().method().toUpperCase();
      if (upperMethods && !upperMethods.includes(reqMethod)) {
        await route.continue();
        return;
      }
      if (rule.maxHits !== undefined && hitCount >= rule.maxHits) {
        await route.continue();
        return;
      }
      hitCount += 1;

      if (mutationKind === 'statusCode') {
        const mutated = applyJsonFaultMutation({}, rule);
        await route.fulfill({
          status: mutated.status,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify(mutated.body),
        });
        return;
      }

      const upstream = await route.fetch();
      const origStatus = upstream.status();
      const origHeaders = upstream.headers();
      let parsed: unknown = {};
      try {
        parsed = await upstream.json();
      } catch {
        parsed = {};
      }
      const mutated = applyJsonFaultMutation(parsed, rule);
      await route.fulfill({
        status: origStatus,
        headers: { ...origHeaders, 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify(mutated.body),
      });
    };

    await this.page.route(routePattern, handler);
    let unrouted = false;
    try {
      const value = await action();
      return { value, hitCount, mutationKind, unrouted: true };
    } finally {
      await this.page.unroute(routePattern, handler).catch(() => {});
      unrouted = true;
      void unrouted;
    }
  }

  /** 卸载故障后执行因果恢复复核（确认接口或页面回到正常健康态） */
  async verifyRecovery(probe: () => Promise<boolean | { ok: boolean; detail?: string }>): Promise<RecoveryCheckResult> {
    try {
      const res = await probe();
      if (typeof res === 'boolean') {
        return { recovered: res, detail: res ? '故障卸载后接口/页面已恢复正常' : '故障卸载后探活仍未恢复' };
      }
      return {
        recovered: Boolean(res.ok),
        detail: res.detail || (res.ok ? '故障卸载后恢复正常' : '故障卸载后未恢复'),
      };
    } catch (err) {
      return {
        recovered: false,
        detail: `恢复探活抛错：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}
