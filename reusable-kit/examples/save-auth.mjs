#!/usr/bin/env node
/**
 * 一键生成双通道免登录态快照（cookies + localStorage + sessionStorage → .auth/app-auth.json）
 *
 * 支持 3 种模式：
 *   1. 手动登录模式（前期推荐，零明文密码、兼容滑块/扫码）：
 *      APP_BASE_URL="http://<internal-host>" node ./reusable-kit/examples/save-auth.mjs
 *      → 打开本机 Chrome 窗口，人工完成登录跳转到工作台后自动抓取并保存 .auth/app-auth.json（权限 0600）
 *   2. CDP 直连抓态模式（秒级从已登录 Chrome 导出，不关用户浏览器）：
 *      APP_BASE_URL="http://<internal-host>" TEST_CDP_URL="http://127.0.0.1:9222" \
 *        node ./reusable-kit/examples/save-auth.mjs
 *   3. 自动登录模式（无人值守 / 定时回归）：
 *      APP_BASE_URL="http://<internal-host>" APP_USER="<user>" APP_PASS="<pass>" \
 *        node ./reusable-kit/examples/save-auth.mjs --auto
 *
 * 安全红线：严禁将生成的 .auth/app-auth.json 提交进 Git 仓库或外发（已由 .gitignore 强制屏蔽）。
 */
import path from 'node:path';
import {
  connectOrLaunchBrowser,
  loginApp,
  resolveTenantName,
  saveDualAuthState,
} from '../src/index.mjs';

const args = process.argv.slice(2);
const autoMode = args.includes('--auto');
const outArgIdx = args.indexOf('--out');
const outPath =
  (outArgIdx >= 0 && args[outArgIdx + 1]) ||
  process.env.APP_AUTH_FILE ||
  path.resolve(process.cwd(), '.auth/app-auth.json');

const baseURL = process.env.APP_BASE_URL || process.env.TEST_BASE_URL || '';
const cdpUrl = process.env.TEST_CDP_URL || '';
const loginUrlPattern = /\/login/;
const manualTimeoutMs = Number(process.env.APP_MANUAL_LOGIN_TIMEOUT_MS || 180000);

if (!baseURL && !cdpUrl) {
  console.error('用法错误：请至少设置 APP_BASE_URL（如 http://<internal-host>）或 TEST_CDP_URL。');
  process.exit(1);
}

const session = await connectOrLaunchBrowser({
  cdpUrl,
  targetUrl: baseURL || undefined,
  headless: autoMode ? process.env.TEST_HEADLESS !== 'false' : false,
  navTimeout: 45000,
});

try {
  const { page } = session;

  if (session.mode === 'cdp') {
    console.log(`[save-auth] 已通过 CDP 连接本机 Chrome，当前页：${page.url()}`);
    if (loginUrlPattern.test(page.url())) {
      throw new Error('当前 CDP 标签页仍处于登录页，请先在浏览器中完成登录后重试');
    }
  } else if (autoMode) {
    console.log('[save-auth] 启动自动登录模式（零明文落盘）...');
    const tenant = await resolveTenantName(page, baseURL).catch(() => '');
    const res = await loginApp(page, {
      baseURL,
      tenant,
      headless: process.env.TEST_HEADLESS !== 'false',
      submitRetries: 3,
      log: (m) => console.log(`[login] ${m}`),
    });
    if (!res.ok) {
      throw new Error(`自动登录失败：${res.message}`);
    }
  } else {
    console.log('[save-auth] 已打开 Chrome 窗口，请在浏览器中手动完成选租户、账号密码与协议/滑块登录...');
    await page.goto(new URL('/', baseURL).href, { waitUntil: 'domcontentloaded', timeout: 45000 });
    const deadline = Date.now() + manualTimeoutMs;
    while (Date.now() < deadline) {
      const url = page.url();
      if (url && !url.startsWith('about:') && !loginUrlPattern.test(url)) {
        // 等登录后的 sessionStorage / cookie 写入落定
        await page.waitForTimeout(1500);
        break;
      }
      await page.waitForTimeout(800);
    }
    if (loginUrlPattern.test(page.url())) {
      throw new Error(`等待 ${Math.round(manualTimeoutMs / 1000)}s 后仍未完成手动登录`);
    }
  }

  const meta = await saveDualAuthState(page, outPath);
  console.log(
    `[PASS] 双通道免登录态已保存：${meta.outPath}\n` +
      `       cookies=${meta.cookieCount} | sessionStorageKeys=${meta.sessionKeyCount} | origin=${meta.origin || '<unknown>'}\n` +
      '       （已设仅当前用户可读权限 0600，严禁提交到 Git 或外发）',
  );
} finally {
  await session.close();
}
