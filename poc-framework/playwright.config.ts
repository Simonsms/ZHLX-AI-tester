import { defineConfig, type ReporterDescription } from '@playwright/test';
import { ensureNoProxyHosts } from './core/cdp-helper.ts';

// 在拉起浏览器进程前先合并本地环回、业务基址域名与 APP_NO_PROXY_DOMAINS 到 NO_PROXY，免疫沙箱代理 502
ensureNoProxyHosts([
  process.env.DEBUG_CDP,
  process.env.TEST_CDP_URL,
  process.env.APP_BASE_URL,
  process.env.TEST_BASE_URL,
  process.env.API_BASE_URL,
]);

const jsonOutputFile = (process.env.PLAYWRIGHT_JSON_OUTPUT_NAME || '').trim();
const reporters: ReporterDescription[] = [
  ['list'],
  ['html', { outputFolder: 'playwright-report', open: 'never' }],
  [
    './core/timing-reporter.ts',
    {
      jsonOutputPath: 'test-results/perf-timing.json',
      historyPath: 'test-results/timing-history.json',
      htmlOutputPath: 'timing-report/index.html',
    },
  ],
];
if (jsonOutputFile) {
  reporters.push(['json', { outputFile: jsonOutputFile }]);
}

/**
 * PoC 框架专用 Playwright 离线配置：
 *   - 本地开发热调试：设置 DEBUG_CDP=http://127.0.0.1:9222 直接接管本机已登录 Chrome（不启动新浏览器）
 *   - 团队/CI 回归：不设 DEBUG_CDP，自动走隔离上下文 + 双通道免重登（.auth/app-auth.json）
 *   - 阶段 2 MCP/Web 壳调度：检测 PLAYWRIGHT_JSON_OUTPUT_NAME 后同步挂载 json + timing-reporter，一次执行同时产出四态与用时面板
 */
export default defineConfig({
  testDir: './tests',
  testMatch: /.*\.spec\.ts$/,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  retries: 0,
  workers: 1,
  reporter: reporters,
  use: {
    baseURL: process.env.APP_BASE_URL || process.env.TEST_BASE_URL || 'http://127.0.0.1',
    viewport: { width: 1920, height: 1080 },
    // 仅在非 DEBUG_CDP 的隔离启动模式生效；CDP 接管模式连接已有浏览器，忽略此项
    headless: process.env.TEST_HEADLESS !== 'false',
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
