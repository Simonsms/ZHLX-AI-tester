/**
 * 全局双通道登录态生成（对齐 PoC 架构 auth.setup.ts + V1.0 P18 sessionStorage + cookie 双通道）
 *
 * 运行示例：
 *   APP_BASE_URL="http://<internal-host>" APP_USER="<user>" APP_PASS="<pass>" \
 *     node ./node_modules/@playwright/test/cli.js test tests/auth.setup.ts --config=./playwright.config.ts
 *
 * 提示：若测试环境启用滑块验证码，推荐改用手动登录窗口一次存态：
 *   APP_BASE_URL="http://<internal-host>" node ../reusable-kit/examples/save-auth.mjs
 */
import path from 'node:path';
import { test as setup, expect } from '@playwright/test';
import {
  installGuideBlocker,
  ensureAppLoggedIn,
  saveDualAuthState,
} from '../../reusable-kit/src/web-e2e-helper.mjs';

const AUTH_FILE = process.env.APP_AUTH_FILE || path.resolve(process.cwd(), '.auth/app-auth.json');

setup('初始化双通道免登录态快照 (.auth/app-auth.json)', async ({ context, page }) => {
  const baseURL = process.env.APP_BASE_URL || process.env.TEST_BASE_URL || '';
  const user = process.env.APP_USER || process.env.TEST_USERNAME || '';
  const pass = process.env.APP_PASS || process.env.TEST_PASSWORD || '';
  setup.skip(!baseURL || !user || !pass, '需提供 APP_BASE_URL、APP_USER、APP_PASS 才运行自动 auth.setup');

  await installGuideBlocker(context);
  const res = await ensureAppLoggedIn(context, page, {
    baseURL,
    username: user,
    password: pass,
    authFile: AUTH_FILE,
    forceFreshLogin: true,
    headless: process.env.TEST_HEADLESS !== 'false',
    submitRetries: 3,
  });
  expect(res.ok, `auth.setup 登录失败：${res.message}`).toBe(true);

  const meta = await saveDualAuthState(page, AUTH_FILE);
  expect(meta.cookieCount + meta.sessionKeyCount, '未捕获到有效 cookie 或 sessionStorage 登录态').toBeGreaterThan(0);
});
