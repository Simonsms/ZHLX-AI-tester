/**
 * 按需懒加载 Midscene.js 局部视觉兜底插件（VisualFallbackAdapter · ADR-05）
 *
 * 核心工程纪律（严守纯内网 35B 算力边界与 ADR-07 防假绿红线）：
 *   1. 零强依赖、零默认开销：仅在 ENABLE_MIDSCENE_VISUAL=true（或显式 enabled: true）且实际调用方法时，
 *      动态 import('@midscene/web/playwright/agent') 并实例化 new PlaywrightAgent(appPage, opts)；
 *      严禁使用 PlaywrightAiFixture（会绑定默认隔离 page 导致 DEBUG_CDP 热接管 appPage 失效！）；
 *   2. 仅开放 2 个受控只读视觉原语，彻底禁用自由 aiAct / aiInput / aiAssert：
 *      - visualLocateClick(desc)：调用 aiLocate 获取中心坐标 → 经 FORBIDDEN_ACTION_RE 拦截 → Playwright page.mouse.click；
 *      - visualQuery(prompt)：强制 cache: false 读图取数 → 可选正则/Schema 清洗 → 交回 Playwright expect() 断言；
 *   3. 静态定位缓存增益：visualLocateClick 默认启用 Midscene v1.19+ 原生 cache（本地 read-write、CI read-only），
 *      实现静态 Canvas / 无文本图标定位在 CI 回归期 0 VLM 调用；
 *   4. 硬熔断与防重复：单步重试硬上限 <= 2（覆盖 Midscene 默认高重试）、单用例视觉总调用硬上限 <= 5、
 *      同状态指纹去重防连续重复推理、自动 ensureLocalNoProxy 防内网代理劫持模型网关。
 */
import type { Page, Response } from '@playwright/test';
import { ensureLocalNoProxy } from './cdp-helper.ts';

export type VisualCacheStrategy = 'read-only' | 'read-write' | 'write-only';

export interface MinimalMidsceneAgent {
  aiLocate(prompt: string, opt?: Record<string, unknown>): Promise<{ center: [number, number]; rect?: unknown; dpr?: number }>;
  aiQuery(demand: unknown, opt?: Record<string, unknown>): Promise<unknown>;
  destroy?: () => Promise<void>;
}

export type MidsceneAgentFactory = (
  page: Page,
  opts: {
    cache: false | { strategy: VisualCacheStrategy; id: string; cacheDir?: string };
    replanningCycleLimit: number;
    generateReport: boolean;
    autoPrintReportMsg: boolean;
  },
) => Promise<MinimalMidsceneAgent>;

export interface VisualFallbackConfig {
  /** 是否允许启用视觉兜底（默认读环境变量 ENABLE_MIDSCENE_VISUAL === 'true'） */
  enabled?: boolean;
  /** 静态定位缓存 ID（默认根据用例名/路由生成） */
  cacheId?: string;
  /** 静态定位缓存策略（默认 CI 下 'read-only'，本地 'read-write'） */
  cacheStrategy?: VisualCacheStrategy;
  /** 可选自定义缓存目录 */
  cacheDir?: string;
  /** 单步最大重试次数（硬上限 2，防止烧干内网 35B 推理队列） */
  maxRetries?: number;
  /** 单用例最大视觉模型调用次数（硬上限默认 5） */
  maxCallsPerTest?: number;
  /** 是否开启 Midscene HTML 报告（默认 false，排障可由 MIDSCENE_REPORT=true 打开） */
  generateReport?: boolean;
  /** 可选自定义 Agent 工厂（供离线单测注入 Mock，零外部依赖） */
  agentFactory?: MidsceneAgentFactory;
}

export interface VisualLocateClickOptions {
  /** 允许高危文案（默认 false，强制走 FORBIDDEN_ACTION_RE 安全拦截） */
  allowHighRisk?: boolean;
  /** 是否跳过同状态坐标去重缓存（默认 false） */
  skipDedup?: boolean;
  /** 可选：点击后同步监听并校验的业务 API 正则（防 NO_API 假绿） */
  waitApiPattern?: RegExp | string;
  waitApiTimeoutMs?: number;
}

export interface VisualLocateClickResult {
  center: [number, number];
  dedupReused: boolean;
  attempts: number;
  durationMs: number;
  apiMatched?: boolean;
  apiStatus?: number;
}

export interface VisualQueryOptions<T = unknown> {
  /** 是否跳过同状态去重缓存（动态数值默认 true，即每次现读不复用旧结果） */
  skipDedup?: boolean;
  /** 结果清洗器（例如去除空白/非法字符或校验结构） */
  sanitize?: (raw: unknown) => T;
}

export interface VisualQueryResult<T = unknown> {
  value: T;
  dedupReused: boolean;
  attempts: number;
  durationMs: number;
}

export interface VisualMetrics {
  enabled: boolean;
  calls: number;
  locateCalls: number;
  queryCalls: number;
  dedupHits: number;
  totalModelMs: number;
  maxCallsPerTest: number;
  maxRetries: number;
}

const FORBIDDEN_ACTION_RE = /提交|外部推送|作废|删除|终审|审批通过/;
const HARD_MAX_RETRIES = 2;

async function defaultMidsceneAgentFactory(
  page: Page,
  opts: {
    cache: false | { strategy: VisualCacheStrategy; id: string; cacheDir?: string };
    replanningCycleLimit: number;
    generateReport: boolean;
    autoPrintReportMsg: boolean;
  },
): Promise<MinimalMidsceneAgent> {
  const gatewayUrl = process.env.MIDSCENE_MODEL_BASE_URL || process.env.LLM_BASE_URL || '';
  if (gatewayUrl) {
    ensureLocalNoProxy(gatewayUrl);
  }
  const moduleSpecifier = '@midscene/web/playwright/agent';
  let mod: Record<string, unknown>;
  try {
    mod = (await import(moduleSpecifier)) as Record<string, unknown>;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `VisualFallbackAdapter 懒加载失败：未安装或未软链离线包 "${moduleSpecifier}"（${detail}）。` +
        '纯 DOM 回归无需安装该包；确需 Canvas/图标视觉兜底时请挂载离线 midscene 依赖包。',
    );
  }
  const PlaywrightAgentCtor = (mod.PlaywrightAgent || mod.PlaywrightPageAgent) as
    | (new (p: Page, o: Record<string, unknown>) => MinimalMidsceneAgent)
    | undefined;
  if (typeof PlaywrightAgentCtor !== 'function') {
    throw new Error(`VisualFallbackAdapter 异常："${moduleSpecifier}" 未导出 PlaywrightAgent 构造函数`);
  }
  return new PlaywrightAgentCtor(page, opts);
}

export class VisualFallbackAdapter {
  private readonly page: Page;
  private readonly enabled: boolean;
  private readonly cacheId: string;
  private readonly cacheStrategy: VisualCacheStrategy;
  private readonly cacheDir?: string;
  private readonly maxRetries: number;
  private readonly maxCallsPerTest: number;
  private readonly generateReport: boolean;
  private readonly agentFactory: MidsceneAgentFactory;

  private locateAgent: MinimalMidsceneAgent | null = null;
  private queryAgent: MinimalMidsceneAgent | null = null;
  private readonly locateDedupMap = new Map<string, [number, number]>();
  private readonly queryDedupMap = new Map<string, unknown>();

  private calls = 0;
  private locateCalls = 0;
  private queryCalls = 0;
  private dedupHits = 0;
  private totalModelMs = 0;

  constructor(page: Page, config: VisualFallbackConfig = {}) {
    this.page = page;
    this.enabled = config.enabled ?? process.env.ENABLE_MIDSCENE_VISUAL === 'true';
    this.cacheId = (config.cacheId || 'poc-visual-static').replace(/[^a-zA-Z0-9._-]+/g, '_');
    this.cacheStrategy = config.cacheStrategy || (process.env.CI ? 'read-only' : 'read-write');
    this.cacheDir = config.cacheDir || process.env.MIDSCENE_CACHE_DIR || undefined;
    this.maxRetries = Math.min(HARD_MAX_RETRIES, Math.max(0, config.maxRetries ?? HARD_MAX_RETRIES));
    this.maxCallsPerTest = Math.max(1, config.maxCallsPerTest ?? 5);
    this.generateReport = config.generateReport ?? process.env.MIDSCENE_REPORT === 'true';
    this.agentFactory = config.agentFactory || defaultMidsceneAgentFactory;
  }

  private assertEnabled(): void {
    if (!this.enabled) {
      throw new Error(
        'VisualFallbackAdapter 未启用（ADR-05 默认关闭以保障 0 算力回归）。' +
          '仅在遇到 Canvas/无语义纯图标/封闭 Shadow DOM 场景时设置 ENABLE_MIDSCENE_VISUAL=true 启用。',
      );
    }
  }

  private consumeBudget(kind: 'locate' | 'query'): void {
    if (this.calls >= this.maxCallsPerTest) {
      throw new Error(
        `VisualFallbackAdapter 预算熔断：单用例视觉调用已达上限（${this.maxCallsPerTest} 次），` +
          '请检查是否出现死循环调用或改用 Playwright 确定性 DOM 定位。',
      );
    }
    this.calls += 1;
    if (kind === 'locate') this.locateCalls += 1;
    else this.queryCalls += 1;
  }

  private buildStateFingerprint(kind: string, prompt: string): string {
    const url = typeof this.page?.url === 'function' ? this.page.url() : '';
    return `${kind}::${url}::${prompt.trim()}`;
  }

  private async getLocateAgent(): Promise<MinimalMidsceneAgent> {
    if (!this.locateAgent) {
      this.locateAgent = await this.agentFactory(this.page, {
        cache: {
          strategy: this.cacheStrategy,
          id: this.cacheId,
          ...(this.cacheDir ? { cacheDir: this.cacheDir } : {}),
        },
        replanningCycleLimit: this.maxRetries,
        generateReport: this.generateReport,
        autoPrintReportMsg: false,
      });
    }
    return this.locateAgent;
  }

  private async getQueryAgent(): Promise<MinimalMidsceneAgent> {
    if (!this.queryAgent) {
      // 动态数据读取强制 cache: false，严禁读到脏缓存制造假绿
      this.queryAgent = await this.agentFactory(this.page, {
        cache: false,
        replanningCycleLimit: this.maxRetries,
        generateReport: this.generateReport,
        autoPrintReportMsg: false,
      });
    }
    return this.queryAgent;
  }

  private async runWithBoundedRetry<T>(fn: () => Promise<T>): Promise<{ value: T; attempts: number; durationMs: number }> {
    const started = Date.now();
    let lastError: unknown;
    const totalAttempts = 1 + this.maxRetries;
    for (let attempt = 1; attempt <= totalAttempts; attempt++) {
      try {
        const value = await fn();
        const durationMs = Date.now() - started;
        this.totalModelMs += durationMs;
        return { value, attempts: attempt, durationMs };
      } catch (err) {
        lastError = err;
        if (attempt < totalAttempts) {
          await this.page.waitForTimeout?.(250);
        }
      }
    }
    const durationMs = Date.now() - started;
    this.totalModelMs += durationMs;
    const msg = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(`VisualFallbackAdapter 视觉调用失败（已达重试上限 ${this.maxRetries} 次）：${msg}`);
  }

  /**
   * 受控视觉定位 + Playwright 确定性坐标点击（仅作 DOM 不可达兜底，禁用 aiAct）：
   * 先走 FORBIDDEN_ACTION_RE 安全校验，再经静态布局缓存调用 aiLocate 取中心坐标，最后由 Playwright page.mouse.click 执行。
   */
  async visualLocateClick(
    description: string,
    opts: VisualLocateClickOptions = {},
  ): Promise<VisualLocateClickResult> {
    this.assertEnabled();
    const desc = String(description || '').trim();
    if (!desc) {
      throw new Error('visualLocateClick 参数错误：控件视觉描述不能为空');
    }
    if (!opts.allowHighRisk && FORBIDDEN_ACTION_RE.test(desc)) {
      throw new Error(`VisualFallbackAdapter 安全拦截：禁止视觉点击高危动作「${desc}」`);
    }

    const fp = this.buildStateFingerprint('locate', desc);
    let center: [number, number];
    let dedupReused = false;
    let attempts = 0;
    let durationMs = 0;

    if (!opts.skipDedup && this.locateDedupMap.has(fp)) {
      center = this.locateDedupMap.get(fp) as [number, number];
      dedupReused = true;
      this.dedupHits += 1;
    } else {
      this.consumeBudget('locate');
      const agent = await this.getLocateAgent();
      const located = await this.runWithBoundedRetry(async () => {
        const res = await agent.aiLocate(desc);
        if (!res || !Array.isArray(res.center) || res.center.length < 2) {
          throw new Error(`aiLocate 未返回有效中心坐标（desc="${desc}"）`);
        }
        return [Number(res.center[0]), Number(res.center[1])] as [number, number];
      });
      center = located.value;
      attempts = located.attempts;
      durationMs = located.durationMs;
      this.locateDedupMap.set(fp, center);
    }

    if (opts.waitApiPattern) {
      const apiMatcher = (res: Response) => {
        const url = res.url();
        return typeof opts.waitApiPattern === 'string'
          ? url.includes(opts.waitApiPattern)
          : (opts.waitApiPattern as RegExp).test(url);
      };
      const waitPromise = this.page.waitForResponse(apiMatcher, { timeout: opts.waitApiTimeoutMs ?? 15_000 });
      await this.page.mouse.click(center[0], center[1]);
      const apiRes = await waitPromise;
      return {
        center,
        dedupReused,
        attempts,
        durationMs,
        apiMatched: true,
        apiStatus: apiRes.status(),
      };
    }

    await this.page.mouse.click(center[0], center[1]);
    return { center, dedupReused, attempts, durationMs };
  }

  /**
   * 受控只读视觉取数（强制 cache: false，结果须由调用方使用 Playwright expect() 做确定性断言，禁用 aiAssert）
   */
  async visualQuery<T = unknown>(
    prompt: string,
    opts: VisualQueryOptions<T> = {},
  ): Promise<VisualQueryResult<T>> {
    this.assertEnabled();
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt) {
      throw new Error('visualQuery 参数错误：视觉查询描述不能为空');
    }

    const skipDedup = opts.skipDedup !== false;
    const fp = this.buildStateFingerprint('query', cleanPrompt);
    if (!skipDedup && this.queryDedupMap.has(fp)) {
      this.dedupHits += 1;
      return {
        value: this.queryDedupMap.get(fp) as T,
        dedupReused: true,
        attempts: 0,
        durationMs: 0,
      };
    }

    this.consumeBudget('query');
    const agent = await this.getQueryAgent();
    const queried = await this.runWithBoundedRetry(async () => {
      const raw = await agent.aiQuery(cleanPrompt);
      return opts.sanitize ? opts.sanitize(raw) : (raw as T);
    });
    if (!skipDedup) {
      this.queryDedupMap.set(fp, queried.value);
    }
    return {
      value: queried.value,
      dedupReused: false,
      attempts: queried.attempts,
      durationMs: queried.durationMs,
    };
  }

  getMetrics(): VisualMetrics {
    return {
      enabled: this.enabled,
      calls: this.calls,
      locateCalls: this.locateCalls,
      queryCalls: this.queryCalls,
      dedupHits: this.dedupHits,
      totalModelMs: this.totalModelMs,
      maxCallsPerTest: this.maxCallsPerTest,
      maxRetries: this.maxRetries,
    };
  }

  async destroy(): Promise<void> {
    this.locateDedupMap.clear();
    this.queryDedupMap.clear();
    if (this.locateAgent) {
      await this.locateAgent.destroy?.().catch(() => {});
      this.locateAgent = null;
    }
    if (this.queryAgent) {
      await this.queryAgent.destroy?.().catch(() => {});
      this.queryAgent = null;
    }
  }
}
