#!/usr/bin/env node
/**
 * 最小冒烟脚本：验证离线 Playwright 能否直接驱动宿主机本机 Chrome（无需调用模型）
 * 用法:
 *   NODE_PATH=<path-to-pw-cli-bundle>/node_modules \
 *     node ./tools/day2_smoke_chrome.mjs "http://<internal-host>"
 * 可选参数:
 *   --verify-cdp   额外启动临时随机端口 Chrome 并执行 connectOverCDP 环回自检，提前暴露代理劫持 127.0.0.1 问题
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core');

const rawArgs = process.argv.slice(2);
const verifyCdp = rawArgs.includes('--verify-cdp');
const targetUrl = rawArgs.find((a) => !a.startsWith('--')) || 'about:blank';
const chromePath = process.env.TEST_CHROME_PATH || process.env.CHROME_PATH || '/usr/bin/google-chrome';
const launchArgs = ['--disable-gpu'];
if (process.env.TEST_NO_SANDBOX === 'true') {
  launchArgs.push('--no-sandbox');
}

function ensureNoProxyLoopback() {
  for (const key of ['NO_PROXY', 'no_proxy']) {
    const items = String(process.env[key] || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const host of ['localhost', '127.0.0.1']) {
      if (!items.includes(host)) items.unshift(host);
    }
    process.env[key] = items.join(',');
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function runCdpLoopbackCheck() {
  ensureNoProxyLoopback();
  const port = await getFreePort();
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-cdp-smoke-'));
  const cdpUrl = `http://127.0.0.1:${port}`;
  const proc = spawn(
    chromePath,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${tmpProfile}`,
      '--headless=new',
      '--disable-gpu',
      '--ignore-certificate-errors',
      ...(process.env.TEST_NO_SANDBOX === 'true' ? ['--no-sandbox'] : []),
      'about:blank',
    ],
    { stdio: 'ignore' },
  );

  try {
    let connected = null;
    const deadline = Date.now() + 10_000;
    let lastErr = null;
    while (Date.now() < deadline) {
      try {
        connected = await chromium.connectOverCDP(cdpUrl, { timeout: 2500 });
        break;
      } catch (e) {
        lastErr = e;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    if (!connected) {
      throw new Error(`CDP 环回连接失败 (${cdpUrl})：${lastErr?.message || 'timeout'}`);
    }
    const ctx = connected.contexts()[0] || (await connected.newContext());
    const page = ctx.pages()[0] || (await ctx.newPage());
    const url = page.url();
    await connected.close().catch(() => {});
    console.log(`[CDP] [PASS] 环回 connectOverCDP(${cdpUrl}) 成功，获取 page=${url || 'about:blank'}`);
  } finally {
    try {
      proc.kill();
    } catch {
      // ignore
    }
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(tmpProfile, { recursive: true, force: true });
  }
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
  await browser.close();
  browser = null;

  if (verifyCdp) {
    await runCdpLoopbackCheck();
  }
} catch (err) {
  console.error('[FAIL] 冒烟失败:', err?.message || err);
  console.error('提示: 若报沙箱错误可设置 TEST_NO_SANDBOX=true；若报 CDP 404/502 请确认 NO_PROXY=127.0.0.1,localhost。');
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
}
