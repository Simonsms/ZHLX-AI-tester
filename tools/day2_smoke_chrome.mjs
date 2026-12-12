#!/usr/bin/env node
/**
 * 最小冒烟脚本：验证离线 Playwright 能否直接驱动宿主机本机 Chrome（无需调用模型）
 * 用法:
 *   NODE_PATH=<path-to-pw-cli-bundle>/node_modules \
 *     node ./tools/day2_smoke_chrome.mjs "http://<internal-host>"
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core');

const targetUrl = process.argv[2] || 'about:blank';
const chromePath = process.env.TEST_CHROME_PATH || process.env.CHROME_PATH || '/usr/bin/google-chrome';
const launchArgs = ['--disable-gpu'];
if (process.env.TEST_NO_SANDBOX === 'true') {
  launchArgs.push('--no-sandbox');
}

const t0 = Date.now();
let browser;
try {
  console.log(`[1/3] 启动本机 Chrome: ${chromePath}`);
  browser = await chromium.launch({
    executablePath: chromePath,
    headless: true,
    args: launchArgs,
  });
  const context = await browser.newContext({
    viewport: { width: 1920, height: 1080 },
    ignoreHTTPSErrors: true,
  });
  const page = await context.newPage();

  console.log(`[2/3] 访问目标页: ${targetUrl}`);
  await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
  const title = await page.title();
  const shotPath = './day2_smoke_shot.png';
  await page.screenshot({ path: shotPath });

  console.log(`[3/3] [PASS] 标题="${title}" | 截图=${shotPath} | 耗时=${Date.now() - t0}ms`);
} catch (err) {
  console.error('[FAIL] 冒烟失败:', err?.message || err);
  console.error('提示: 若报沙箱错误可设置 TEST_NO_SANDBOX=true；若找不到 playwright-core 请检查 NODE_PATH 或 node_modules 软链。');
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
}
