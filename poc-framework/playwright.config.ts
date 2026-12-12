import { defineConfig } from '@playwright/test';

/**
 * PoC 框架专用 Playwright 离线配置：
 *   - 本地开发热调试：设置 DEBUG_CDP=http://127.0.0.1:9222 直接接管本机已登录 Chrome（不关闭浏览器）
 *   - 团队/CI 回归：不设 DEBUG_CDP，自动走隔离上下文 + 双通道免重登（.auth/app-auth.json）
 */
const isCdpDebug = Boolean(process.env.DEBUG_CDP || process.env.TEST_CDP_URL);

export default defineConfig({
  testDir: './tests',
  testMatch: /.*\.spec\.ts$/,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  retries: 0,
  workers: 1,
  reporter: [
    ['list'],
    ['html', { outputFolder: 'playwright-report', open: 'never' }],
  ],
  use: {
    baseURL: process.env.APP_BASE_URL || process.env.TEST_BASE_URL || 'http://127.0.0.1',
    viewport: { width: 1920, height: 1080 },
    headless: isCdpDebug ? false : process.env.TEST_HEADLESS !== 'false',
    ignoreHTTPSErrors: true,
    launchOptions: {
      executablePath:
        process.env.TEST_CHROME_PATH || process.env.CHROME_PATH || '/usr/bin/google-chrome',
      args: process.env.TEST_NO_SANDBOX === 'true' ? ['--no-sandbox'] : [],
    },
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
});
