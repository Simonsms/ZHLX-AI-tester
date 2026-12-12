/**
 * PoC 统一 Playwright Fixture 入口（CDP 热调试接管 + 双通道免重登 + UI/API 会话共享）
 *
 * 使用方式：
 *   1) 本地开发热调试（DrissionPage 式秒接管已登录 Chrome）：
 *      DEBUG_CDP=http://127.0.0.1:9222 npx playwright test --headed
 *   2) 团队批量回归 / CI（隔离上下文 + 自动复用 .auth/app-auth.json 双通道免重登）：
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
import { resolveCdpTargetPage, ensureLocalNoProxy } from './cdp-helper.ts';
import { MicroAppDriver } from './micro-app-driver.ts';
import { HybridSession, createHybridSession } from './hybrid-api.ts';
import { ElementPlusAdapter } from '../components/element-plus.ts';

export type ApiAuditor = ReturnType<typeof createApiAuditor>;

export interface PocFixtures {
  /** 自动适配 CDP 接管或双通道免重登后的活跃页面 */
  appPage: Page;
  /** 微前端沙箱强韧驱动层（safeClick / safeFill / clickAndWaitApi） */
  driver: MicroAppDriver;
  /** Element Plus Teleport / 只读下拉 / 自错隔离 / 双通道 Toast 适配器 */
  ep: ElementPlusAdapter;
  /** UI + API 全通道共享会话（自动同步 sessionStorage + localStorage + cookie） */
  api: HybridSession;
  /** 防 NO_API 假绿主文档网络审计器（用例结束自动 dispose） */
  auditor: ApiAuditor;
}

export const test = base.extend<PocFixtures>({
  appPage: async ({ context, page }, use) => {
    const cdpUrl = process.env.DEBUG_CDP || process.env.TEST_CDP_URL || '';

    if (cdpUrl) {
      // 免疫内网 http_proxy 劫持 127.0.0.1:9222 导致 connectOverCDP 报 404/502
      ensureLocalNoProxy(cdpUrl);
      const browser = await chromium.connectOverCDP(cdpUrl);
      const { page: activePage } = await resolveCdpTargetPage(browser, {
        targetRoute: process.env.POC_TARGET_ROUTE || process.env.POC_LIST_ROUTE || '',
        baseURL: process.env.APP_BASE_URL || '',
      });
      await installToastRecorder(activePage).catch(() => {});
      await use(activePage);
      // 接管模式严禁关闭用户日常 Chrome 实例，仅释放控制权
      return;
    }

    // 标准隔离模式：常驻清引导遮罩（P1/P16）+ Toast 记录器（P22）+ 双通道免重登（P18）
    await installGuideBlocker(context);
    await installToastRecorder(page);

    const baseURL = process.env.APP_BASE_URL || process.env.TEST_BASE_URL || '';
    const authFile = process.env.APP_AUTH_FILE || path.resolve(process.cwd(), '.auth/app-auth.json');
    const hasAuth = Boolean(loadDualAuthState(authFile));
    const hasCreds = Boolean(
      (process.env.APP_USER || process.env.TEST_USERNAME) &&
        (process.env.APP_PASS || process.env.TEST_PASSWORD),
    );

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
  },

  driver: async ({ appPage }, use) => {
    await use(new MicroAppDriver(appPage));
  },

  ep: async ({ appPage, driver }, use) => {
    await use(new ElementPlusAdapter(appPage, driver));
  },

  api: async ({ appPage, playwright }, use) => {
    const session = await createHybridSession(appPage, playwright.request, {
      baseURL: process.env.API_BASE_URL || process.env.APP_BASE_URL || undefined,
    });
    try {
      await use(session);
    } finally {
      await session.dispose();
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
});

export { expect };
