import { defineConfig } from '@playwright/test';

/**
 * reusable-kit/examples 专用 Playwright 离线配置（复用宿主机本机 Chrome）
 * 运行前提：上级目录或当前目录已软链离线 node_modules。
 */
export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.mjs$/,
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
    headless: process.env.TEST_HEADLESS !== 'false',
    ignoreHTTPSErrors: true,
    launchOptions: {
      executablePath: process.env.TEST_CHROME_PATH || process.env.CHROME_PATH || '/usr/bin/google-chrome',
      args: process.env.TEST_NO_SANDBOX === 'true' ? ['--no-sandbox'] : [],
    },
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
});
