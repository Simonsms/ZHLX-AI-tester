/**
 * PoC 统一 Playwright Fixture 入口（CDP 热调试接管 + 多角色双通道免重登 + UI/API 共享会话 + 逆序清理台账 + 懒加载视觉兜底）
 *
 * 使用方式：
 *   1) 本地开发热调试（DrissionPage 式秒接管已登录 Chrome）：
 *      DEBUG_CDP=http://127.0.0.1:9222 npx playwright test --headed
 *   2) 团队批量回归 / CI（隔离上下文 + 自动复用 .auth/app-auth.json 双通道免重登，支持多角色 APP_AUTH_ROLE）：
 *      APP_BASE_URL="http://<host>" npx playwright test --repeat-each=3
 */
import path from 'node:path';
import { test as base, chromium, expect, type Page } from '@playwright/test';
import {
  installGuideBlocker,
  installToastRecorder,
  ensureAppLoggedIn,
  createApiAuditor,
  loadDualAuthState,
} from '../../reusable-kit/src/web-e2e-helper.mjs';
import { resolveCdpTargetPage, ensureNoProxyHosts } from './cdp-helper.ts';
import { MicroAppDriver } from './micro-app-driver.ts';
import { HybridSession, PassiveHeaderSniffer, createHybridSession } from './hybrid-api.ts';
import { SeedLedger } from './seed-ledger.ts';
import { VisualFallbackAdapter } from './visual-fallback.ts';
import { ElementPlusAdapter } from '../components/element-plus.ts';
import { FaultInjector } from './fault-injector.ts';
import { DialogGuard, type ExpectedDialogRule, type RecordedDialogEvent } from './dialog-guard.ts';
import {
  collectPageLocatorCandidates,
  isLocatorRelatedFailure,
  type LocatorCandidate,
} from './locator-diagnostics.ts';

export { DialogGuard, type ExpectedDialogRule, type RecordedDialogEvent };

const PAGE_SNIFFER_MAP = new WeakMap<Page, PassiveHeaderSniffer>();
const PAGE_DIALOG_GUARD_MAP = new WeakMap<Page, DialogGuard>();

export type ApiAuditor = ReturnType<typeof createApiAuditor>;

/**
 * 解析角色对应的双通道登录态快照文件路径（支持多角色权限对比 / 制单-审批双角色流转）：
 *   - 传空角色或 'default'：回退 APP_AUTH_FILE 或 .auth/app-auth.json；
 *   - 传具体角色（如 'approver'）：优先读 APP_ROLE_AUTH_MAP JSON 映射，否则落 .auth/role-<role>.json。
 */
export function resolveRoleAuthFile(role = '', cwd = process.cwd()): string {
  const cleanRole = String(role || process.env.APP_AUTH_ROLE || '').trim();
  if (!cleanRole || cleanRole === 'default') {
    return process.env.APP_AUTH_FILE || path.resolve(cwd, '.auth/app-auth.json');
  }
  const mapRaw = process.env.APP_ROLE_AUTH_MAP || '';
  if (mapRaw.trim()) {
    try {
      const parsed = JSON.parse(mapRaw) as Record<string, string>;
      if (parsed[cleanRole]) {
        return path.resolve(cwd, parsed[cleanRole]);
      }
    } catch {
      // ignore invalid json map
    }
  }
  const safeRole = cleanRole.replace(/[^a-zA-Z0-9._-]+/g, '_');
  return path.resolve(cwd, `.auth/role-${safeRole}.json`);
}

export interface PocFixtures {
  /** 可选业务角色名（默认空，覆写 test.use({ authRole: 'approver' }) 可免重登切换角色快照） */
  authRole: string;
  /** 自动适配 CDP 接管或双通道免重登后的活跃页面 */
  appPage: Page;
  /** 微前端沙箱强韧驱动层（safeClick / safeFill / clickAndWaitApi） */
  driver: MicroAppDriver;
  /** Element Plus Teleport / 只读下拉 / 自错隔离 / 双通道 Toast 适配器 */
  ep: ElementPlusAdapter;
  /** UI + API 四通道共享会话（sessionStorage + localStorage + cookie + page.on('request') 被动嗅探） */
  api: HybridSession;
  /** AUTO_ 测试造数台账（用例结束自动按 LIFO 逆序安全清理并写注解） */
  ledger: SeedLedger;
  /** 按需懒加载 Midscene 局部视觉兜底插件（默认关闭 0 开销，绑定 appPage 而非默认隔离 page） */
  visual: VisualFallbackAdapter;
  /** 防 NO_API 假绿主文档网络审计器（用例结束自动 dispose） */
  auditor: ApiAuditor;
  /** 原生浏览器弹窗守卫（未注册 alert/confirm/prompt 立即 dismiss 并硬失败，防静默吞错或卡死） */
  dialogGuard: DialogGuard;
  /** 单变量 Playwright page.route() 故障注入与卸载恢复因果校验器 */
  fault: FaultInjector;
}

async function attachLocatorCandidatesOnFailure(
  activePage: Page,
  testInfo: {
    status?: string;
    expectedStatus?: string;
    error?: { message?: string };
    annotations: Array<{ type: string; description?: string }>;
    attach: (name: string, options: { body: string | Buffer; contentType: string }) => Promise<void>;
  },
): Promise<LocatorCandidate[]> {
  if (!testInfo.status || testInfo.status === testInfo.expectedStatus) return [];
  const errMsg = String(testInfo.error?.message || '');
  if (!isLocatorRelatedFailure(errMsg)) return [];
  const res = await collectPageLocatorCandidates(activePage, errMsg, { topK: 5, budgetMs: 3_500 }).catch(() => ({
    query: '',
    candidates: [] as LocatorCandidate[],
  }));
  if (res.candidates.length > 0) {
    const compact = res.candidates.map((c) => ({
      role: c.role,
      name: c.name,
      score: c.score,
      matchReason: c.matchReason,
      suggestedLocator: c.suggestedLocator,
      ...(c.frameName ? { frameName: c.frameName } : {}),
    }));
    testInfo.annotations.push({
      type: 'LOCATOR_CANDIDATES',
      description: JSON.stringify({ query: res.query, candidates: compact }).slice(0, 1800),
    });
    await testInfo
      .attach('locator-candidates.json', {
        body: Buffer.from(JSON.stringify({ query: res.query, candidates: res.candidates }, null, 2), 'utf8'),
        contentType: 'application/json',
      })
      .catch(() => {});
  }
  return res.candidates;
}

export const test = base.extend<PocFixtures>({
  authRole: ['', { option: true }],

  appPage: async ({ context, page, authRole }, use, testInfo) => {
    const cdpUrl = process.env.DEBUG_CDP || process.env.TEST_CDP_URL || '';
    const baseURL = process.env.APP_BASE_URL || process.env.TEST_BASE_URL || '';

    // 统一豁免本地环回（127.0.0.1/localhost）及目标内网业务域名，防沙箱代理返 502
    ensureNoProxyHosts([cdpUrl, baseURL, process.env.API_BASE_URL]);

    if (cdpUrl) {
      const browser = await chromium.connectOverCDP(cdpUrl);
      const { page: activePage } = await resolveCdpTargetPage(browser, {
        targetRoute: process.env.POC_TARGET_ROUTE || process.env.POC_LIST_ROUTE || '',
        baseURL,
      });
      const sniffer = new PassiveHeaderSniffer(activePage);
      sniffer.start();
      PAGE_SNIFFER_MAP.set(activePage, sniffer);
      const dialogGuard = new DialogGuard(activePage);
      PAGE_DIALOG_GUARD_MAP.set(activePage, dialogGuard);
      await installToastRecorder(activePage).catch(() => {});
      let unhandledDialogErr: Error | null = null;
      try {
        await use(activePage);
      } finally {
        await attachLocatorCandidatesOnFailure(activePage, testInfo);
        const unhandled = dialogGuard.getUnhandledDialogs();
        if (unhandled.length > 0) {
          testInfo.annotations.push({
            type: 'UNHANDLED_DIALOG',
            description: unhandled.map((u) => `[${u.type}] ${u.message}`).join(' | ').slice(0, 500),
          });
          if (testInfo.status === testInfo.expectedStatus) {
            try {
              dialogGuard.assertNoUnhandled();
            } catch (e) {
              unhandledDialogErr = e instanceof Error ? e : new Error(String(e));
            }
          }
        }
        dialogGuard.dispose();
        PAGE_DIALOG_GUARD_MAP.delete(activePage);
        sniffer.stop();
        PAGE_SNIFFER_MAP.delete(activePage);
      }
      if (unhandledDialogErr) throw unhandledDialogErr;
      // 接管模式严禁关闭用户日常 Chrome 实例，仅释放控制权
      return;
    }

    // 标准隔离模式：在登录与首屏加载之前先挂被动嗅探器，完整捕获真实 XHR authorization + tenant-id
    const sniffer = new PassiveHeaderSniffer(page);
    sniffer.start();
    PAGE_SNIFFER_MAP.set(page, sniffer);
    const dialogGuard = new DialogGuard(page);
    PAGE_DIALOG_GUARD_MAP.set(page, dialogGuard);

    await installGuideBlocker(context);
    await installToastRecorder(page);

    const authFile = resolveRoleAuthFile(authRole);
    const hasAuth = Boolean(loadDualAuthState(authFile));
    const hasCreds = Boolean(
      (process.env.APP_USER || process.env.TEST_USERNAME) &&
        (process.env.APP_PASS || process.env.TEST_PASSWORD),
    );

    let unhandledDialogErr: Error | null = null;
    try {
      if (baseURL && (hasAuth || hasCreds)) {
        const loginRes = await ensureAppLoggedIn(context, page, {
          baseURL,
          authFile,
          headless: process.env.TEST_HEADLESS !== 'false',
          submitRetries: 3,
        });
        expect(loginRes.ok, `双通道免登/登录失败：${loginRes.message}`).toBe(true);
      } else if (baseURL) {
        const entry = process.env.POC_LIST_ROUTE
          ? new URL(process.env.POC_LIST_ROUTE, baseURL).href
          : baseURL;
        await page.goto(entry, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      }

      await use(page);
    } finally {
      await attachLocatorCandidatesOnFailure(page, testInfo);
      const unhandled = dialogGuard.getUnhandledDialogs();
      if (unhandled.length > 0) {
        testInfo.annotations.push({
          type: 'UNHANDLED_DIALOG',
          description: unhandled.map((u) => `[${u.type}] ${u.message}`).join(' | ').slice(0, 500),
        });
        if (testInfo.status === testInfo.expectedStatus) {
          try {
            dialogGuard.assertNoUnhandled();
          } catch (e) {
            unhandledDialogErr = e instanceof Error ? e : new Error(String(e));
          }
        }
      }
      dialogGuard.dispose();
      PAGE_DIALOG_GUARD_MAP.delete(page);
      sniffer.stop();
      PAGE_SNIFFER_MAP.delete(page);
    }
    if (unhandledDialogErr) throw unhandledDialogErr;
  },

  driver: async ({ appPage }, use) => {
    await use(new MicroAppDriver(appPage));
  },

  ep: async ({ appPage, driver }, use) => {
    await use(new ElementPlusAdapter(appPage, driver));
  },

  api: async ({ appPage, playwright }, use) => {
    const preAttachedSniffer = PAGE_SNIFFER_MAP.get(appPage);
    const session = await createHybridSession(appPage, playwright.request, {
      baseURL: process.env.API_BASE_URL || process.env.APP_BASE_URL || undefined,
      enablePassiveSniffer: true,
      sniffer: preAttachedSniffer,
    });
    try {
      await use(session);
    } finally {
      await session.dispose();
    }
  },

  ledger: async ({ api }, use, testInfo) => {
    const ledger = new SeedLedger(api);
    try {
      await use(ledger);
    } finally {
      if (ledger.list().length > 0) {
        const summary = await ledger.rollbackAll({ continueOnError: true });
        testInfo.annotations.push({
          type: 'SEED_ROLLBACK',
          description: `total=${summary.total} succeeded=${summary.succeeded} failed=${summary.failed}`,
        });
      }
    }
  },

  visual: async ({ appPage }, use, testInfo) => {
    const cacheId = `${path.basename(testInfo.file, path.extname(testInfo.file))}-${testInfo.title}`;
    const adapter = new VisualFallbackAdapter(appPage, { cacheId });
    try {
      await use(adapter);
    } finally {
      const metrics = adapter.getMetrics();
      if (metrics.calls > 0 || metrics.dedupHits > 0) {
        testInfo.annotations.push({
          type: 'VISUAL_METRICS',
          description:
            `calls=${metrics.calls}/${metrics.maxCallsPerTest} ` +
            `locate=${metrics.locateCalls} query=${metrics.queryCalls} ` +
            `dedup=${metrics.dedupHits} modelMs=${metrics.totalModelMs}`,
        });
      }
      await adapter.destroy();
    }
  },

  auditor: async ({ appPage }, use) => {
    const auditor = createApiAuditor(appPage);
    try {
      await use(auditor);
    } finally {
      auditor.dispose();
    }
  },

  dialogGuard: async ({ appPage }, use) => {
    const existing = PAGE_DIALOG_GUARD_MAP.get(appPage);
    if (existing) {
      await use(existing);
      return;
    }
    const guard = new DialogGuard(appPage);
    try {
      await use(guard);
    } finally {
      guard.dispose();
    }
  },

  fault: async ({ appPage }, use) => {
    await use(new FaultInjector(appPage));
  },
});

export { expect };
