/**
 * 企业微前端（micro-app / iframe + Vue 3 + Element Plus）Playwright 公共 Helper
 *
 * 完整覆盖 22 大企业微前端高频坑位（P1~P22）：
 *   1. CDP 多标签页精准复用（不盲拿 pages()[0]、断开不关用户浏览器）与本机 Chrome 自动探测
 *   2. driver.js（#driver-page-overlay）与 Element Plus el-tour（.el-tour/.el-tour__hollow）双重引导遮罩常驻/主动清理（P1/P16）
 *   3. 租户切换触发整页重载 + 账号动态 placeholder 正则 + 登录首击竞态重试 + 欢迎 toast 识别 + 人工滑块等待（P2/P3/P15/P19，零硬编码密码）
 *   4. 路由直达（优先 goto）替代反复点击「业务域」抽屉，避免悬浮层残留、抽屉收起及视图不回列表（P4/P18）
 *   5. 微前端双态 DOM 异步探测（同时兼容主文档 <micro-app> 与显式子 iframe，P5）
 *   6. 前置树形末级叶子选择（pickTreeLeaf，P6）解锁默认 is-disabled 的「新增」等工具栏按钮
 *   7. 禁止 getByPlaceholder('请输入')，XPath 1.0 union 双路按标签锚定（兼容 form-item 与列表 span 兄弟 input，P7/P20）
 *   8. 表单校验错误精准归因（readFieldValidationError 区分当前字段自错与其它必填项报错，防假绿，P8）
 *   9. 列表「更多」折叠操作菜单回退展开 + 左侧「区域导航」锚点 + 视口居中点击 + 红框取证截图（P9）
 *  10. 登录页非标准租户下拉异步轮询回退（selectTenantOption，P11/P11a）+ 匿名租户自发现（resolveTenantName）+ 纯 <span>《用户协议》点【我已阅读】（P12）
 *  11. 主文档网络响应审计 + 全局轮询去噪 + 严格防空数组假绿（api=0 必标 NO_API，P13/P17）
 *  12. 无障碍树快照去噪折叠（aria-live 重复行 / 底部快捷岛，控 ≤150 行，P14）
 *  13. 列表加载强等 waitForResponse 消除固定 sleep 竞态（waitForListReady，P17）
 *  14. sessionStorage 登录态抓取与 addInitScript 注入辅助（captureSessionStorage / injectSessionStorage，P18）
 *  15. 只读 el-select 容器点击（selectReadonlyOption，P21）与 3s 短寿命 toast MutationObserver 双通道捕获（installToastRecorder / waitForToastMatch，P22）
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const LINUX_CHROME_CANDIDATES = [
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

export const GUIDE_OVERLAY_SELECTORS = [
  '#driver-page-overlay',
  '.driver-overlay',
  '.driver-popover',
  '[id^="driver-"]',
  '.el-tour',
  '.el-tour__hollow',
  '.el-tour-mask',
  '.el-tour__content',
];

const GUIDE_CLOSE_LABELS = ['关闭', '知道了', '我知道了', '完成', '跳过'];

export const DEFAULT_API_NOISE_PATTERNS = [
  /banner/i,
  /watermark/i,
  /unread/i,
  /\/i18n\b/i,
  /notice\/count/i,
  /runtime\/layout/i,
];

export const APP_LOGIN_SELECTORS = {
  tenantTrigger: 'role=button[name=/暂未选择租户|ADMIN|租户|组织$/]',
  tenantOption: (name) => `role=menuitem[name="${name}"]`,
  usernameInput: 'input[placeholder="请输入账户"], input[placeholder="请输入您的账号"], input[placeholder*="账"]',
  usernamePlaceholderRe: /请输入(您的)?账[户号]/,
  passwordInput: 'input[placeholder="请输入密码"], input[placeholder*="密码"]',
  passwordPlaceholderRe: /请输入(您的)?密码/,
  submit: 'button.login-content-submit, button:has-text("登")',
  submitNameRe: /登\s*录/,
  agreementLinkSelector: '.login-covenant__hint',
  agreementLinkRe: /《?用户协议》?|用户须知|服务协议/,
  agreementConfirmRe: /^(我已阅读|已阅读并同意|同意并继续|同意)$/,
  alert: '[role="alert"], .el-message--error',
  slideCaptcha: '.verify-move-block, .verify-img-panel',
};

/** 动态加载离线 Playwright（依次尝试默认解析、NODE_PATH、本地 node_modules） */
export function loadPlaywright(extraDirs = []) {
  const candidates = ['playwright-core', 'playwright', '@playwright/test'];
  const searchRoots = [
    ...(process.env.NODE_PATH || '').split(path.delimiter).filter(Boolean),
    ...extraDirs,
    path.join(process.cwd(), 'node_modules'),
  ];

  const tried = [];
  for (const mod of candidates) {
    try {
      return require(mod);
    } catch (e) {
      tried.push(`${mod}: ${e.message}`);
    }
    for (const root of searchRoots) {
      const full = path.join(root, mod);
      if (!fs.existsSync(full)) continue;
      try {
        return require(full);
      } catch (e) {
        tried.push(`${full}: ${e.message}`);
      }
    }
  }
  throw new Error(
    '未能加载 Playwright（请设置 NODE_PATH 指向离线 node_modules，或在工程目录创建软链）。已尝试：\n' +
      tried.map((t) => `  - ${t}`).join('\n'),
  );
}

/** 自动探测宿主机浏览器路径（显式参数 > TEST_CHROME_PATH > Linux 常见路径） */
export function detectChromeExecutable(explicitPath = '') {
  if (explicitPath && fs.existsSync(explicitPath)) return explicitPath;
  const fromEnv = process.env.TEST_CHROME_PATH || process.env.CHROME_PATH || '';
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  for (const p of LINUX_CHROME_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

/**
 * 统一连接或启动浏览器：
 *   - CDP 模式（opts.cdpUrl 或 TEST_CDP_URL）：优先匹配已打开的目标路由标签页，断开时不关闭用户浏览器
 *   - Launch 模式：复用本机 Chrome（支持 storageState: 'auth.json' 与 driver.js 遮罩常驻清理）
 */
export async function connectOrLaunchBrowser(opts = {}) {
  const pw = opts.playwright || loadPlaywright(opts.extraNodePaths);
  const cdpUrl = opts.cdpUrl || process.env.TEST_CDP_URL || '';

  if (cdpUrl) {
    const browser = await pw.chromium.connectOverCDP(cdpUrl);
    const context = browser.contexts()[0] || (await browser.newContext({ ignoreHTTPSErrors: true }));
    const pages = context.pages();
    let page = null;
    if (opts.targetUrl) {
      const targetPath = new URL(opts.targetUrl).pathname;
      page = pages.find((p) => p.url().includes(targetPath)) || null;
    } else if (opts.urlPattern instanceof RegExp) {
      page = pages.find((p) => opts.urlPattern.test(p.url())) || null;
    }
    page = page || pages[0] || (await context.newPage());
    if (opts.targetUrl && !page.url().includes(new URL(opts.targetUrl).pathname)) {
      await page.goto(opts.targetUrl, { waitUntil: 'domcontentloaded', timeout: opts.navTimeout ?? 45000 });
    }
    return {
      mode: 'cdp',
      browser,
      context,
      page,
      close: async () => {
        // CDP 模式下不关闭用户日常 Chrome 进程
      },
    };
  }

  const executablePath = detectChromeExecutable(opts.executablePath);
  const launchArgs = ['--ignore-certificate-errors', '--disable-dev-shm-usage'];
  if (opts.noSandbox || process.env.TEST_NO_SANDBOX === 'true') {
    launchArgs.push('--no-sandbox');
  }

  const browser = await pw.chromium.launch({
    headless: opts.headless ?? process.env.TEST_HEADLESS !== 'false',
    executablePath,
    slowMo: opts.slowMo ?? 0,
    args: launchArgs,
  });

  const contextOpts = {
    viewport: opts.viewport || { width: 1920, height: 1080 },
    ignoreHTTPSErrors: true,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    acceptDownloads: true,
  };
  if (opts.storageState && fs.existsSync(opts.storageState)) {
    contextOpts.storageState = opts.storageState;
  }

  const context = await browser.newContext(contextOpts);
  if (opts.blockDriverGuide !== false) {
    await installGuideBlocker(context);
  }
  const page = await context.newPage();
  page.setDefaultTimeout(opts.actionTimeout ?? 15000);
  page.setDefaultNavigationTimeout(opts.navTimeout ?? 45000);

  return {
    mode: 'launch',
    browser,
    context,
    page,
    close: async () => {
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
    },
  };
}

/** 在 BrowserContext 注入常驻 MutationObserver，清理 driver.js 新手引导遮罩 */
export async function installGuideBlocker(context) {
  await context.addInitScript((selectors) => {
    const kill = () => {
      for (const sel of selectors) {
        document.querySelectorAll(sel).forEach((el) => el.remove());
      }
    };
    const start = () => {
      kill();
      try {
        new MutationObserver(kill).observe(document.documentElement, { childList: true, subtree: true });
      } catch {
        // ignore observer errors on restricted documents
      }
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', start, { once: true });
    } else {
      start();
    }
  }, GUIDE_OVERLAY_SELECTORS);
}

/**
 * 主动关闭/清理当前页面的 driver.js / el-tour 新手引导遮罩。
 * 关键避坑：展开 Element Plus 下拉框（如租户/表单下拉）之前须先调用，
 * 否则展开后再清理会触发外部点击导致下拉菜单瞬间收起。
 *
 * A2 性能优化：入口先做 O(1) `document.querySelector` 存在性探测，常规业务页无引导遮罩时直接返回，
 * 彻底跳过在大表格页全文档扫描 `button, [class*="close"]` 引发的 6~14s 重排耗时。
 */
export async function dismissDriverGuide(page) {
  const hasGuide = await page
    .evaluate((selectors) => {
      for (const sel of selectors) {
        if (document.querySelector(sel)) return true;
      }
      return false;
    }, GUIDE_OVERLAY_SELECTORS)
    .catch(() => false);

  if (!hasGuide) {
    return { closed: '', removed: 0 };
  }

  const closed = await page
    .evaluate((labels) => {
      // 优先限定在已知引导浮层内部查找关闭按钮，避免整页重排；未命中再回退扫描可见关闭控件
      const roots = Array.from(
        document.querySelectorAll('.driver-popover, .el-tour, .el-tour__content, [id^="driver-"]'),
      );
      const tryClick = (nodes) => {
        for (const el of nodes) {
          const text = (el.innerText || '').trim();
          if (el.offsetParent !== null && text && labels.includes(text)) {
            el.click();
            return text;
          }
        }
        return '';
      };
      for (const root of roots) {
        const hit = tryClick(
          Array.from(root.querySelectorAll('button, [role="button"], .driver-popover-close-btn, [class*="close"]')),
        );
        if (hit) return hit;
      }
      return tryClick(
        Array.from(document.querySelectorAll('button, [role="button"], .driver-popover-close-btn, [class*="close"]')),
      );
    }, GUIDE_CLOSE_LABELS)
    .catch(() => '');

  const removed = await page
    .evaluate((selectors) => {
      let n = 0;
      for (const sel of selectors) {
        document.querySelectorAll(sel).forEach((el) => {
          el.remove();
          n += 1;
        });
      }
      return n;
    }, GUIDE_OVERLAY_SELECTORS)
    .catch(() => 0);

  return { closed, removed };
}

/**
 * 抗新手引导遮罩点击：
 * 先执行原生 click()；若被 driver.js 引导遮罩拦截，先主动清理遮罩后重试一次原生 click()。
 * 默认绝不静默降级为 force: true，避免掩盖真实 UI 遮挡缺陷。
 */
export async function robustClick(page, locator, { timeout = 8000 } = {}) {
  try {
    await locator.click({ timeout });
    return 'normal';
  } catch (err) {
    const cleaned = await dismissDriverGuide(page);
    if (cleaned.closed || cleaned.removed > 0) {
      await page.waitForTimeout(300);
      await locator.click({ timeout });
      return 'after-dismiss-guide';
    }
    throw err;
  }
}

/**
 * P11 避坑：选择登录页租户选项（兼容标准 role="menuitem"/role="option" 与非 .el-select-dropdown 自定义列表）
 * P11a 修复（2026-12-10 真机实测）：租户菜单为异步渲染且可能挂载于微前端 shadow DOM / 子 iframe，
 * 单次 isVisible() 易漏检 → 改为轮询 waitFor({ state: 'visible' }) 直至整体超时，并增加 li 文本兜底。
 */
export async function selectTenantOption(page, tenantName, { timeout = 8000 } = {}) {
  const candidates = [
    { via: 'menuitem', loc: page.getByRole?.('menuitem', { name: tenantName }).first() },
    { via: 'option', loc: page.getByRole?.('option', { name: tenantName }).first() },
    { via: 'exact-text', loc: page.getByText?.(tenantName, { exact: true }).first() },
    { via: 'partial-text', loc: page.getByText?.(tenantName).first() },
    { via: 'listitem-text', loc: page.locator?.('li', { hasText: tenantName }).first() },
  ].filter((c) => c.loc);

  const deadline = Date.now() + timeout;
  let lastErr = null;
  while (Date.now() < deadline) {
    for (const { via, loc } of candidates) {
      try {
        await loc.waitFor({ state: 'visible', timeout: 1000 });
        await robustClick(page, loc, { timeout });
        return via;
      } catch (e) {
        lastErr = e;
      }
    }
    await page.waitForTimeout(500);
  }
  throw new Error(`未在已展开的租户下拉中找到选项：${tenantName}（最后错误：${lastErr?.message || 'none'}）`);
}

/**
 * 零硬编码租户自发现：未显式传入 APP_TENANT 时匿名拉取 APP_TENANT_API（默认 /api/auth/tenant/list）取首项 name（仅存内存不落盘）。
 */
export async function resolveTenantName(page, baseURL, explicitTenant = '', { timeout = 15000, tenantApiPath = '' } = {}) {
  const preset = explicitTenant || process.env.APP_TENANT || process.env.TEST_TENANT || '';
  if (preset) return preset;
  if (!baseURL) throw new Error('resolveTenantName 需要提供 baseURL 或显式 APP_TENANT');
  const apiPath = tenantApiPath || process.env.APP_TENANT_API || '/api/auth/tenant/list';
  const url = new URL(apiPath, baseURL).href;
  const resp = await page.request.get(url, { timeout });
  if (!resp.ok()) {
    throw new Error(`租户列表接口异常：HTTP ${resp.status()}`);
  }
  const body = await resp.json().catch(() => ({}));
  const name = Array.isArray(body?.data) && body.data[0]?.name ? String(body.data[0].name).trim() : '';
  if (!name) {
    throw new Error(`无法从 ${apiPath} 解析租户名，请显式设置 APP_TENANT`);
  }
  return name;
}

/**
 * P12 避坑：处理登录页纯 <span> 用户协议与「用户须知」弹窗。
 * 实测根因：
 *   1) 协议复选框为纯 <span>（非标准 el-checkbox / input），勾选态需点击《用户协议》弹窗确认后写入；
 *   2) 「用户须知」弹窗内按钮文案为【我已阅读】且无 --primary class，切忌用通用关闭器误点右上角 ×（关闭≠同意）。
 */
export async function acceptUserAgreementIfPresent(page, { timeout = 8000 } = {}) {
  const findConfirmButton = () => {
    const roleBtn = page.getByRole?.('button', { name: APP_LOGIN_SELECTORS.agreementConfirmRe }).first();
    const textBtn = page.getByText?.(APP_LOGIN_SELECTORS.agreementConfirmRe).first();
    return [roleBtn, textBtn].filter(Boolean);
  };

  // 若弹窗已打开，直接点击【我已阅读】
  for (const btn of findConfirmButton()) {
    if (await btn.isVisible().catch(() => false)) {
      await btn.click({ timeout });
      return 'confirmed-existing-modal';
    }
  }

  // 查找并点击《用户协议》链接触发「用户须知」弹窗（优先匹配 .login-covenant__hint，回退文本正则）
  const linkCandidates = [
    page.locator?.(APP_LOGIN_SELECTORS.agreementLinkSelector).first(),
    page.getByText?.(APP_LOGIN_SELECTORS.agreementLinkRe).first(),
  ].filter(Boolean);

  let link = null;
  for (const cand of linkCandidates) {
    if (await cand.isVisible().catch(() => false)) {
      link = cand;
      break;
    }
  }
  if (!link) {
    return 'not-present';
  }
  await link.click({ timeout });
  await page.waitForTimeout?.(400);

  for (const btn of findConfirmButton()) {
    try {
      await btn.waitFor({ state: 'visible', timeout: Math.min(timeout, 4000) });
      await btn.click({ timeout });
      return 'confirmed-via-agreement-modal';
    } catch {
      // 尝试下一个定位器
    }
  }
  throw new Error('已打开「用户须知/用户协议」弹窗，但未找到【我已阅读】确认按钮（禁止误点右上角 ×）');
}

/**
 * 企业微前端标准登录封装（严格环境变量/参数注入，零硬编码默认密码，零验证码破解）：
 *   1. 打开 baseURL 等待重定向至 /login，清理 driver.js 与 Element Plus el-tour 遮罩（P1/P16）
 *   2. 幂等选择租户（先清遮罩再点下拉，兼容非标准下拉文本定位，选完强制等整页重载 + 重清遮罩，P2/P11/P16）
 *   3. 填写账号（模糊匹配「请输入账户/请输入您的账号」，P15）与密码
 *   4. 处理纯 <span>《用户协议》→「用户须知」弹窗精确点击【我已阅读】（若页面存在，P12）
 *   5. 点击登录按钮并内置 P15 首击竞态重试（仅在停留在 /login 且无错误提示/滑块时有限次重击，不弱化业务断言）
 *   6. 若弹出滑块验证码：有头模式下等待人工手动拖过（默认最多 180s），无头模式下明确报错停止（P3）
 *   7. 登录成功后可选保存 storageState（auth.json）与 sessionStorage 供后续复用（P18）
 */
export async function loginApp(page, opts = {}) {
  const baseURL = opts.baseURL || process.env.APP_BASE_URL || process.env.TEST_BASE_URL || '';
  const tenant = opts.tenant || process.env.APP_TENANT || process.env.TEST_TENANT || '';
  const username = opts.username || process.env.APP_USER || process.env.TEST_USERNAME || '';
  const password = opts.password || process.env.APP_PASS || process.env.TEST_PASSWORD || '';
  const loginUrlPattern = opts.loginUrlPattern || /\/login/;
  const actionTimeout = opts.actionTimeout ?? 15000;
  const navTimeout = opts.navTimeout ?? 45000;
  const submitRetries = Math.max(1, opts.submitRetries ?? 3);
  const submitAttemptTimeoutMs = opts.submitAttemptTimeoutMs ?? 6000;
  const submitRetryDelayMs = opts.submitRetryDelayMs ?? 1500;
  const log = opts.log || (() => {});

  if (!baseURL || !username || !password) {
    throw new Error(
      'loginApp 缺少必要参数：请通过参数或环境变量 APP_BASE_URL/TEST_BASE_URL、APP_USER/TEST_USERNAME、APP_PASS/TEST_PASSWORD 提供（禁止硬编码凭据）',
    );
  }

  const getUsernameInput = () =>
    page.getByPlaceholder?.(APP_LOGIN_SELECTORS.usernamePlaceholderRe).first() ||
    page.locator(APP_LOGIN_SELECTORS.usernameInput).first();
  const getPasswordInput = () =>
    page.getByPlaceholder?.(APP_LOGIN_SELECTORS.passwordPlaceholderRe).first() ||
    page.locator(APP_LOGIN_SELECTORS.passwordInput).first();
  const getSubmitButton = () => {
    const byRole = page.getByRole?.('button', { name: APP_LOGIN_SELECTORS.submitNameRe }).first();
    return byRole || page.locator(APP_LOGIN_SELECTORS.submit).first();
  };

  const loginEntry = opts.loginPath ? new URL(opts.loginPath, baseURL).href : new URL('/', baseURL).href;
  await page.goto(loginEntry, { waitUntil: 'domcontentloaded', timeout: navTimeout });
  if (!loginUrlPattern.test(page.url())) {
    await page.waitForURL(loginUrlPattern, { timeout: navTimeout }).catch(() => {});
  }
  await getUsernameInput().waitFor({ state: 'visible', timeout: actionTimeout });
  // 引导浮层（driver.js / el-tour）多为异步弹出，短等后再清理
  await page.waitForTimeout(1000);
  await dismissDriverGuide(page);

  if (tenant) {
    const trigger = page.locator(APP_LOGIN_SELECTORS.tenantTrigger).first();
    await trigger.waitFor({ state: 'visible', timeout: actionTimeout });
    const current = (await trigger.innerText().catch(() => '')).trim();
    if (!current.includes(tenant)) {
      // 关键坑位：必须在展开下拉前清引导，否则清理会被判定为外部点击导致下拉瞬间收起
      await dismissDriverGuide(page);
      await robustClick(page, trigger, { timeout: actionTimeout });
      const via = await selectTenantOption(page, tenant, { timeout: actionTimeout });
      // 关键坑位：切换租户会触发整页重载，必须重新等待账号输入框挂载并再次清理 el-tour/driver.js
      await page.waitForLoadState('domcontentloaded').catch(() => {});
      await getUsernameInput().waitFor({ state: 'visible', timeout: actionTimeout });
      await page.waitForTimeout(600);
      await dismissDriverGuide(page);
      log(`已切换租户并等待重载完成: ${tenant} (via=${via})`);
    }
  }

  await getUsernameInput().fill(username);
  await getPasswordInput().fill(password);

  if (opts.handleAgreement !== false) {
    const agreeRes = await acceptUserAgreementIfPresent(page, { timeout: actionTimeout });
    if (agreeRes !== 'not-present') log(`已处理登录协议确认: ${agreeRes}`);
  }

  const checkSlideVisible = () =>
    page.locator(APP_LOGIN_SELECTORS.slideCaptcha).first().isVisible().catch(() => false);

  const readLoginAlert = async () => {
    const alertLoc = page.locator(APP_LOGIN_SELECTORS.alert).first();
    if (!(await alertLoc.isVisible().catch(() => false))) return '';
    const msg = (await alertLoc.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    // 忽略无关全局通知轮询提示
    if (!msg || /banner|通知中心/i.test(msg)) return '';
    // P19：登录成功的欢迎 toast（如「晚上好,欢迎回来！」）会挂在 [role="alert"] 上，
    // 不能判作登录失败告警，返回专用标记交由主循环等 URL 跳转落定。
    if (/欢迎回来|晚上好|早上好|中午好|下午好/.test(msg)) return '__LOGIN_SUCCESS__';
    return msg;
  };

  const finishLoginSuccess = async (message, attempts) => {
    if (opts.saveStoragePath && typeof page.context === 'function') {
      fs.mkdirSync(path.dirname(path.resolve(opts.saveStoragePath)), { recursive: true });
      await page.context().storageState({ path: opts.saveStoragePath });
    }
    return { ok: true, url: page.url(), message, attempts };
  };

  let triggeredSlide = false;
  let attempts = 0;

  for (let i = 0; i < submitRetries; i++) {
    attempts = i + 1;
    await dismissDriverGuide(page);
    await robustClick(page, getSubmitButton(), { timeout: actionTimeout });

    const attemptDeadline = Date.now() + (i === submitRetries - 1 ? actionTimeout : submitAttemptTimeoutMs);
    while (Date.now() < attemptDeadline) {
      if (!loginUrlPattern.test(page.url())) {
        return finishLoginSuccess('登录成功', attempts);
      }
      if (await checkSlideVisible()) {
        triggeredSlide = true;
        break;
      }
      const alertMsg = await readLoginAlert();
      // P19：欢迎 toast 先行于 URL 跳转 → 短等 URL 落定后按成功处理并照常保存 storageState
      if (alertMsg === '__LOGIN_SUCCESS__') {
        await page.waitForURL((u) => !loginUrlPattern.test(String(u)), { timeout: 8000 }).catch(() => {});
        if (!loginUrlPattern.test(page.url())) {
          return finishLoginSuccess('登录成功（欢迎toast先行）', attempts);
        }
        continue;
      }
      if (alertMsg) {
        return { ok: false, url: page.url(), message: alertMsg, attempts };
      }
      await page.waitForTimeout(300);
    }

    if (triggeredSlide) break;
    if (i < submitRetries - 1) {
      log(`P15 首击竞态重试：第 ${attempts} 次点登录后仍停留登录页，等待 ${submitRetryDelayMs}ms 后重试`);
      await page.waitForTimeout(submitRetryDelayMs);
    }
  }

  // 检查是否出现滑块验证（严禁自动破解，人工拖过或阻断上报）
  if (triggeredSlide) {
    if (opts.headless) {
      return {
        ok: false,
        url: page.url(),
        message: 'BLOCKED: 无头模式下触发滑块验证码，请改用 CDP 直连、storageState 或人工登录',
        attempts,
      };
    }
    const waitMs = opts.manualSlideTimeoutMs ?? 180000;
    log(`检测到滑块验证，请在可见浏览器窗口手动完成拖动（最长等待 ${Math.round(waitMs / 1000)}s）...`);
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      if (!loginUrlPattern.test(page.url())) break;
      if (!(await checkSlideVisible())) break;
      await page.waitForTimeout(1000);
    }
    if (!loginUrlPattern.test(page.url())) {
      return finishLoginSuccess('登录成功（人工滑块通过）', attempts);
    }
  }

  return {
    ok: false,
    url: page.url(),
    message: `尝试 ${attempts} 次点击登录后仍停留在登录页`,
    attempts,
  };
}

/**
 * 路由直达导航（避坑：SPA 在子表单页重复点同名菜单不会回列表，反复点「业务域」会残留悬浮层遮挡列表）
 * A3 优化：支持传入 readyButtonRe / readySelector 命中即放行；无就绪信号时默认 settleMs 压降至 300ms。
 */
export async function navigateToModuleRoute(
  page,
  baseURL,
  route,
  { navTimeout = 45000, settleMs = 300, readyButtonRe = null, readySelector = '', readyTimeoutMs = 8000 } = {},
) {
  const url = /^https?:\/\//i.test(route) ? route : new URL(route, baseURL).href;
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: navTimeout });

  let readyHit = false;
  if (readyButtonRe && typeof page.getByRole === 'function') {
    readyHit = await page
      .getByRole('button', { name: readyButtonRe })
      .first()
      .waitFor({ state: 'visible', timeout: readyTimeoutMs })
      .then(() => true)
      .catch(() => false);
  } else if (readySelector && typeof page.locator === 'function') {
    readyHit = await page
      .locator(readySelector)
      .first()
      .waitFor({ state: 'visible', timeout: readyTimeoutMs })
      .then(() => true)
      .catch(() => false);
  }

  if (!readyHit && settleMs > 0) {
    await page.waitForTimeout(settleMs);
  }
  await dismissDriverGuide(page);
  return page.url();
}

/**
 * 关闭当前弹窗/抽屉回到干净列表态（Esc -> 点击取消/关闭按钮）
 */
export async function ensureDialogClosed(page, scope, { dialogSelector = '.el-dialog, .el-drawer' } = {}) {
  const target = scope || page;
  const dialog = target.locator(dialogSelector).filter({ hasText: /.*/ }).last();
  if (!(await dialog.isVisible().catch(() => false))) return true;

  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(400);
  if (!(await dialog.isVisible().catch(() => false))) return true;

  const cancelBtn = dialog.getByRole('button', { name: /^(取\s*消|关\s*闭)$/ }).first();
  if (await cancelBtn.isVisible().catch(() => false)) {
    await cancelBtn.click().catch(() => {});
    await page.waitForTimeout(400);
  }
  return !(await dialog.isVisible().catch(() => false));
}

/**
 * 异步定位当前业务微前端作用域（同时兼容两种实测挂载形态）：
 *   形态 A：主文档 <micro-app> 渲染业务 DOM，沙箱 iframe 内无业务 DOM
 *   形态 B：业务 DOM 渲染在显式子 iframe（如 sub-app-a / sub-app-b）内
 *
 * 使用异步 await 探测，避免同步探测漏 await 导致判定失效。
 */
export async function resolveMicroAppFrame(page, opts = {}) {
  const {
    frameNames = ['sub-app-a', 'sub-app-b'],
    urlPattern = /sub-?app|module|workspace|app|plan|order/i,
    probeSelector = '.el-form-item, table, .el-table, [class*="form-item"]',
  } = opts;

  const main = page.mainFrame();
  const allFrames = page.frames();

  const probeCount = async (frame, sel = probeSelector) => {
    if (!frame || frame.isDetached?.()) return 0;
    try {
      return await frame.evaluate((s) => document.querySelectorAll(s).length, sel);
    } catch {
      return 0;
    }
  };

  // 1) 检查显式命名的业务子 iframe
  for (const name of frameNames) {
    const f = typeof page.frame === 'function' ? page.frame({ name }) : allFrames.find((x) => x.name?.() === name);
    if (f && f !== main && (await probeCount(f)) > 0) return f;
  }

  // 2) 检查主文档 <micro-app> 内是否已挂载业务 DOM（形态 A）
  const microDomCount = await probeCount(main, 'micro-app .el-form-item, micro-app table, micro-app .el-table');
  if (microDomCount > 0) return main;

  // 3) 扫描其他子 iframe，按命中 DOM 数量取最丰富的
  const subFrames = allFrames.filter((f) => f !== main);
  const preferred = subFrames.filter((f) => urlPattern.test(f.url?.() || ''));
  const scanOrder = [...preferred, ...subFrames.filter((f) => !preferred.includes(f))];

  let bestFrame = null;
  let bestCount = 0;
  for (const f of scanOrder) {
    const n = await probeCount(f);
    if (n > bestCount) {
      bestCount = n;
      bestFrame = f;
    }
  }
  return bestFrame || main;
}

/** 轮询等待微前端业务容器（表格/表单）完成异步挂载 */
export async function waitForMicroAppReady(page, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 20000;
  const intervalMs = opts.intervalMs ?? 500;
  const probeSelector = opts.probeSelector || '.el-form-item, table thead th, .el-table, .el-empty';
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const frame = await resolveMicroAppFrame(page, { ...opts, probeSelector });
    const count = await frame
      .evaluate((sel) => document.querySelectorAll(sel).length, probeSelector)
      .catch(() => 0);
    if (count > 0) return frame;
    await page.waitForTimeout(intervalMs);
  }
  return resolveMicroAppFrame(page, opts);
}

/**
 * 精准获取同 Frame 相对定位根：
 *   - Page / 子 Frame 自身具有 url/mainFrame/parentFrame/childFrames 方法，必须返回自身（严禁调用 frame.page() 导致跨 frame 报错）；
 *   - 仅当 scope 为 Locator（如 micro-app[name="..."]）时才调用 scope.page() 避免 filter({ has }) 重复拼接外层前缀。
 */
function sameFrameRelativeRoot(scope) {
  if (!scope) return scope;
  const isPageOrFrame =
    typeof scope.url === 'function' ||
    typeof scope.mainFrame === 'function' ||
    typeof scope.parentFrame === 'function' ||
    typeof scope.childFrames === 'function';
  if (isPageOrFrame) return scope;
  return typeof scope.page === 'function' ? scope.page() : scope;
}

/**
 * 前置树形末级叶子选择（如文档管理「文件类型」未选末级节点时「新增」按钮默认 is-disabled）
 */
export async function pickTreeLeaf(scope, labelText, { waitMs = 1200 } = {}) {
  const trigger = locateInputByLabel(scope, labelText);
  await scrollCenterAndClick(trigger);
  await scope.waitForTimeout?.(waitMs);

  const relRoot = sameFrameRelativeRoot(scope);
  const leaf = scope
    .locator('.el-tree-node__content')
    .filter({ has: relRoot.locator('.el-tree-node__expand-icon.is-leaf') })
    .last();

  if (await leaf.isVisible().catch(() => false)) {
    const pickedText = (await leaf.innerText().catch(() => '')).trim();
    await leaf.click();
    return pickedText;
  }
  const fallback = scope.locator('.el-tree-node__content:visible').last();
  const pickedText = (await fallback.innerText().catch(() => '')).trim();
  await fallback.click();
  return pickedText;
}

/**
 * ADR-07 / P20 定位规范：按前置业务标签锚定输入框，严禁 getByPlaceholder('请输入')。
 * 使用 XPath 1.0 union 合成双路定位，兼容：
 *   1) 标准 .el-form-item 嵌套表单字段；
 *   2) 列表页搜索栏 <span class="search-filter__label">标签</span> + 同级兄弟 <input>；
 *   3) 离线旧版 playwright-core（不依赖 Locator#or）。
 */
export function locateInputByLabel(scope, labelText) {
  const clean = String(labelText || '').trim();
  if (!clean) throw new Error('locateInputByLabel 需要非空 labelText');
  const safeLabel = clean.replace(/"/g, '');
  const formPath = `(.//*[contains(@class,"form-item")][.//*[contains(normalize-space(),"${safeLabel}")]]//*[self::input or self::textarea])[not(@type="hidden")]`;
  const siblingPath = `.//*[contains(normalize-space(),"${safeLabel}")]/following::input[not(@type="hidden")][1]`;
  return scope.locator(`xpath=(${formPath} | ${siblingPath})`).first();
}

/**
 * 精准读取目标字段自身校验报错（区分「当前字段自错」与「其它必填项报错」，杜绝必填校验串扰假绿）
 */
export async function readFieldValidationError(scope, labelText) {
  const clean = String(labelText || '').trim();
  const relRoot = sameFrameRelativeRoot(scope);
  const formItem = scope.locator('.el-form-item, [class*="form-item"]').filter({
    has: relRoot.locator('.el-form-item__label, label', { hasText: clean }),
  }).first();

  const selfErr = (
    await formItem
      .locator('.el-form-item__error')
      .first()
      .innerText()
      .catch(() => '')
  ).trim();

  const allErrs = await scope
    .locator('.el-form-item__error:visible, [role="alert"]:visible, .el-message--error:visible')
    .allInnerTexts()
    .catch(() => []);

  const normalizedAll = Array.from(new Set(allErrs.map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean)));
  const otherErrors = normalizedAll.filter((e) => !selfErr || e !== selfErr);
  return {
    selfError: selfErr,
    otherErrors,
    allErrors: normalizedAll,
  };
}

/**
 * 点击列表工具栏/操作按钮：优先直接点击可见按钮；若不存在则自动尝试展开「更多」下拉菜单后点击
 */
export async function clickToolbarOrMoreAction(scope, actionName, clickOpts = {}) {
  const nameRe = new RegExp(`^\\s*${String(actionName).split('').join('\\s*')}\\s*$`);
  const directBtn = scope.getByRole('button', { name: nameRe }).first();
  if (await directBtn.isVisible().catch(() => false)) {
    await scrollCenterAndClick(directBtn, clickOpts);
    return 'direct';
  }

  const moreBtn = scope.getByRole('button', { name: /更\s*多/ }).first();
  if (await moreBtn.isVisible().catch(() => false)) {
    await scrollCenterAndClick(moreBtn, clickOpts);
    const menuItem = scope
      .locator('.el-dropdown-menu__item:visible, [role="menuitem"]:visible')
      .filter({ hasText: actionName })
      .first();
    await menuItem.waitFor({ state: 'visible', timeout: clickOpts.timeout ?? 5000 });
    await menuItem.click(clickOpts);
    return 'via-more';
  }

  throw new Error(`未在工具栏或「更多」菜单中找到操作按钮：${actionName}`);
}

/**
 * 避开页面底部固定悬浮快捷栏遮挡：先将目标滚至视口中部再执行原生 click()
 */
export async function scrollCenterAndClick(locator, clickOpts = {}) {
  await locator.waitFor({ state: 'visible', timeout: clickOpts.timeout ?? 15000 });
  await locator.evaluate((el) => {
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'center', inline: 'center' });
    }
  });
  await locator.click(clickOpts);
}

/**
 * 左侧「区域导航」锚点跳转（适用于多分区长表单，避免连续 PageDown）
 */
export async function clickSectionAnchor(scope, sectionTitle, clickOpts = {}) {
  const anchor = scope
    .locator('a, li, [role="tab"], [class*="anchor"], [class*="nav"] span')
    .filter({ hasText: sectionTitle })
    .first();
  await scrollCenterAndClick(anchor, clickOpts);
}

const HIGHLIGHT_ATTR = 'data-e2e-highlight';

/** 在指定元素上绘制红框 +「被测 ▶ 标签」标注条（仅用于取证截图，不干扰业务逻辑） */
export async function highlightLocator(locator, badgeText = '被测对象') {
  await locator.evaluate(
    (el, { attr, text }) => {
      document.querySelectorAll(`[${attr}]`).forEach((n) => n.remove());
      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'center', inline: 'center' });
      }
      const r = el.getBoundingClientRect();
      if (r.width <= 1 || r.height <= 1) return;

      const box = document.createElement('div');
      box.setAttribute(attr, 'box');
      box.style.cssText =
        `position:fixed;left:${r.left - 4}px;top:${r.top - 4}px;` +
        `width:${r.width + 8}px;height:${r.height + 8}px;` +
        'border:3px solid #dc2626;border-radius:6px;z-index:2147483646;pointer-events:none;' +
        'box-shadow:0 0 0 9999px rgba(15,23,42,.10);';
      document.body.appendChild(box);

      const tag = document.createElement('div');
      tag.setAttribute(attr, 'tag');
      tag.textContent = `被测 ▶ ${text}`;
      tag.style.cssText =
        `position:fixed;left:${Math.max(4, r.left)}px;top:${Math.max(4, r.top - 28)}px;` +
        'z-index:2147483647;background:#dc2626;color:#fff;' +
        'font:700 13px/22px "PingFang SC","Microsoft YaHei",sans-serif;' +
        'padding:1px 10px;border-radius:4px;box-shadow:0 2px 8px rgba(220,38,38,.4);pointer-events:none;';
      document.body.appendChild(tag);
    },
    { attr: HIGHLIGHT_ATTR, text: badgeText },
  );
}

/** 清理红框标注层 */
export async function clearHighlights(scope) {
  await scope
    .evaluate((attr) => {
      document.querySelectorAll(`[${attr}]`).forEach((n) => n.remove());
    }, HIGHLIGHT_ATTR)
    .catch(() => {});
}

/**
 * 全屏红框标注取证截图（try/finally 保证任何异常下都清理标注层，不污染后续步骤）
 */
export async function captureAnnotatedScreenshot(page, { locator, scope, badgeText, outPath }) {
  const cleanScope = scope || page;
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  try {
    if (locator) {
      await highlightLocator(locator, badgeText || '被测对象');
    }
    await page.screenshot({ path: outPath, fullPage: false });
    return outPath;
  } finally {
    await clearHighlights(cleanScope);
  }
}

/**
 * P13 / P17 防假绿网络响应审计器（必须挂载在主文档 page.on('response')）：
 *   1. 自动过滤全局轮询噪声（banner / watermark / unread / i18n 等），不污染业务健康判定；
 *   2. 严格杜绝空数组假绿：businessCount === 0 时返回 'NO_API'，绝不返回 'ALL_2xx'。
 */
export function createApiAuditor(page, opts = {}) {
  const businessPattern = opts.businessPattern || /\/api\//i;
  const noisePatterns = opts.noisePatterns || DEFAULT_API_NOISE_PATTERNS;
  const business = [];
  const noise = [];

  const matchPattern = (url, pat) => {
    if (typeof pat === 'function') return Boolean(pat(url));
    if (pat instanceof RegExp) return pat.test(url);
    return url.includes(String(pat));
  };

  const onResponse = (res) => {
    const url = typeof res.url === 'function' ? res.url() : String(res.url || '');
    const status = typeof res.status === 'function' ? res.status() : Number(res.status || 0);
    const method = typeof res.request === 'function' ? res.request()?.method?.() || 'GET' : res.method || 'GET';
    if (!matchPattern(url, businessPattern)) return;

    const record = { url, status, method, ok: status >= 200 && status < 300, ts: Date.now() };
    if (noisePatterns.some((p) => matchPattern(url, p))) {
      noise.push(record);
    } else {
      business.push(record);
    }
  };

  page.on('response', onResponse);

  return {
    snapshot() {
      const errors = business.filter((r) => !r.ok);
      let status = 'ALL_2xx';
      if (business.length === 0) status = 'NO_API';
      else if (errors.length > 0) status = 'HAS_ERROR';
      return {
        status,
        businessCount: business.length,
        noiseCount: noise.length,
        errorCount: errors.length,
        errors: [...errors],
        business: [...business],
        noise: [...noise],
      };
    },
    reset() {
      business.length = 0;
      noise.length = 0;
    },
    dispose() {
      if (typeof page.off === 'function') {
        page.off('response', onResponse);
      } else if (typeof page.removeListener === 'function') {
        page.removeListener('response', onResponse);
      }
    },
  };
}

/**
 * P17 列表加载强等辅助：先挂 waitForResponse，再执行触发动作（查询/路由跳转），彻底消除固定 sleep 行计数竞态。
 * 注意：未捕获到匹配响应时返回 matched=false, responseOk=false，绝不伪装成功。
 */
export async function waitForListReady(page, opts = {}) {
  const {
    apiPattern,
    trigger,
    scope,
    rowSelector = '.vxe-body--row, .el-table__row',
    timeout = 20000,
    settleMs = 400,
  } = opts;
  if (!apiPattern) {
    throw new Error('waitForListReady 需要提供 apiPattern（RegExp / 字符串 / 函数）以防止固定 sleep 假绿');
  }

  const matcher = (res) => {
    const url = typeof res.url === 'function' ? res.url() : String(res.url || '');
    if (typeof apiPattern === 'function') return Boolean(apiPattern(res));
    if (apiPattern instanceof RegExp) return apiPattern.test(url);
    return url.includes(String(apiPattern));
  };

  const t0 = Date.now();
  const respPromise = page.waitForResponse(matcher, { timeout }).catch(() => null);

  if (typeof trigger === 'function') {
    await trigger();
  }

  const response = await respPromise;
  if (settleMs > 0) {
    await page.waitForTimeout?.(settleMs);
  }

  const targetScope = scope || page;
  const rowCount = await targetScope.locator(rowSelector).count().catch(() => 0);
  const responseStatus = response ? (typeof response.status === 'function' ? response.status() : Number(response.status || 0)) : 0;
  const responseUrl = response ? (typeof response.url === 'function' ? response.url() : String(response.url || '')) : '';

  return {
    matched: Boolean(response),
    responseStatus,
    responseUrl,
    responseOk: responseStatus >= 200 && responseStatus < 300,
    rowCount,
    durationMs: Date.now() - t0,
  };
}

const DEFAULT_SNAPSHOT_DROP_PATTERNS = [
  /^\s*-\s*(?:button|link|generic|text)\s+['"]?(?:待办|抄送|待阅|已发|最近访问|我的关注|快速发起)['"]?\s*(?:\[ref=[^\]]+\])?\s*$/,
];

/**
 * P14 无障碍树快照去噪与长度保护：
 *   - 剔除底部快捷岛常驻冗余行；
 *   - 将 aria-live 等高频重复文案折叠为最多 maxRepeat 行并附摘要；
 *   - 严格控制在 maxLines（默认 150 行）内，防小模型 300 行上下文退化。
 */
export function filterSnapshotNoise(rawText, opts = {}) {
  const maxLines = opts.maxLines ?? 150;
  const maxRepeat = opts.maxRepeat ?? 2;
  const dropPatterns = opts.dropPatterns ?? DEFAULT_SNAPSHOT_DROP_PATTERNS;

  const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  const seenCounts = new Map();
  const kept = [];
  let droppedNoiseLines = 0;

  for (const line of lines) {
    if (!line.trim()) continue;
    if (dropPatterns.some((re) => re.test(line))) {
      droppedNoiseLines += 1;
      continue;
    }
    // 忽略动态 ref 编号后计算文案指纹，精准捕获 aria-live 重复 45+ 行
    const fingerprint = line.replace(/\[ref=[^\]]+\]/g, '').replace(/\s+/g, ' ').trim();
    const count = (seenCounts.get(fingerprint) || 0) + 1;
    seenCounts.set(fingerprint, count);
    if (count > maxRepeat) {
      droppedNoiseLines += 1;
      continue;
    }
    kept.push(line);
  }

  let truncated = false;
  let finalLines = kept;
  if (kept.length > maxLines) {
    truncated = true;
    finalLines = [
      ...kept.slice(0, maxLines),
      `... [已按 ${maxLines} 行上限截断，原有效行 ${kept.length}，另已过滤重复/快捷岛噪音 ${droppedNoiseLines} 行]`,
    ];
  } else if (droppedNoiseLines > 0) {
    finalLines = [...kept, `# [快照去噪摘要] 已折叠重复/快捷岛噪音 ${droppedNoiseLines} 行`];
  }

  return {
    text: finalLines.join('\n'),
    originalLines: lines.length,
    keptLines: finalLines.length,
    droppedNoiseLines,
    truncated,
  };
}

/**
 * P18 登录态辅助：抓取当前页面的 sessionStorage（Playwright storageState 仅保存 cookies + localStorage，不保存 sessionStorage）
 */
export async function captureSessionStorage(page) {
  return page.evaluate(() => {
    const out = {};
    for (let i = 0; i < window.sessionStorage.length; i++) {
      const k = window.sessionStorage.key(i);
      if (k !== null) out[k] = window.sessionStorage.getItem(k);
    }
    return out;
  });
}

/**
 * P18 登录态辅助：向 BrowserContext 注入 sessionStorage 快照（配合 storageState 实现免重登复用）
 */
export async function injectSessionStorage(context, entries = {}, { origin } = {}) {
  const pairs = Object.entries(entries || {});
  if (pairs.length === 0) return;
  await context.addInitScript(
    ({ items, targetOrigin }) => {
      if (targetOrigin && window.location.origin !== targetOrigin) return;
      for (const [k, v] of items) {
        if (v !== null && v !== undefined) {
          window.sessionStorage.setItem(k, String(v));
        }
      }
    },
    { items: pairs, targetOrigin: origin || '' },
  );
}

/**
 * P18 双通道免重登：一次性保存 cookies + localStorage（Playwright storageState）与 sessionStorage 到单个受限权限文件（0o600）。
 * 解决部分微前端/SSO 脚手架将 token/refresh_token 写入 sessionStorage + cookie 双处导致单靠 auth.json 失效的问题。
 */
export async function saveDualAuthState(page, outPath) {
  if (!outPath) throw new Error('saveDualAuthState 需要提供 outPath');
  const absOut = path.resolve(outPath);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });

  const storageState =
    typeof page.context === 'function' ? await page.context().storageState() : { cookies: [], origins: [] };
  const sessionStorage = await captureSessionStorage(page);
  let origin = '';
  try {
    origin = new URL(page.url()).origin;
  } catch {
    origin = '';
  }

  const bundle = {
    version: 1,
    savedAt: new Date().toISOString(),
    origin,
    storageState,
    sessionStorage,
  };

  // 原子写盘 + 限制文件权限（Linux 仅当前用户可读，严禁打印 token 明文）
  const tmpPath = `${absOut}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(bundle, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, absOut);
  try {
    fs.chmodSync(absOut, 0o600);
  } catch {
    // Windows 下忽略 chmod
  }

  return {
    outPath: absOut,
    origin,
    cookieCount: Array.isArray(storageState?.cookies) ? storageState.cookies.length : 0,
    sessionKeyCount: Object.keys(sessionStorage || {}).length,
  };
}

/**
 * P18 双通道免重登：读取并校验本地双通道登录态快照（过期、损坏或不存在时安全返回 null）
 */
export function loadDualAuthState(filePath, { maxAgeMs = 8 * 60 * 60 * 1000 } = {}) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    if (maxAgeMs > 0 && raw.savedAt) {
      const age = Date.now() - Date.parse(raw.savedAt);
      if (Number.isFinite(age) && age > maxAgeMs) return null;
    }
    const storageState = raw.storageState || (Array.isArray(raw.cookies) ? raw : { cookies: [], origins: [] });
    const sessionStorage = raw.sessionStorage && typeof raw.sessionStorage === 'object' ? raw.sessionStorage : {};
    const hasCookies = Array.isArray(storageState.cookies) && storageState.cookies.length > 0;
    const hasSession = Object.keys(sessionStorage).length > 0;
    if (!hasCookies && !hasSession) return null;
    return {
      version: raw.version || 1,
      savedAt: raw.savedAt || '',
      origin: raw.origin || '',
      storageState,
      sessionStorage,
    };
  } catch {
    return null;
  }
}

/**
 * P18 双通道免重登：向已存在的 BrowserContext 注入 cookies + localStorage + sessionStorage（兼容 Playwright Test context fixture）
 */
export async function applyDualAuthState(context, bundle) {
  if (!bundle) return false;
  const cookies = bundle.storageState?.cookies || [];
  if (cookies.length > 0 && typeof context.addCookies === 'function') {
    await context.addCookies(cookies);
  }

  const origins = bundle.storageState?.origins || [];
  if (origins.length > 0 && typeof context.addInitScript === 'function') {
    await context.addInitScript((originList) => {
      for (const item of originList) {
        if (!item?.origin || window.location.origin !== item.origin) continue;
        for (const kv of item.localStorage || []) {
          if (kv?.name !== undefined && kv?.value !== undefined) {
            window.localStorage.setItem(String(kv.name), String(kv.value));
          }
        }
      }
    }, origins);
  }

  if (bundle.sessionStorage && Object.keys(bundle.sessionStorage).length > 0) {
    await injectSessionStorage(context, bundle.sessionStorage, { origin: bundle.origin });
  }
  return true;
}

/**
 * P18 双通道免重登统一入口（支持「手动提前存态复用」与「首条自动登录 + 后续全自动免登 + 过期自动回退重登」）：
 *   1. 若存在未过期的 authFile：自动注入 cookies + localStorage + sessionStorage，打开 verifyRoute 验证未跳回 /login；
 *      验证通过则直接复用（跳过登录链路）；
 *   2. 若 authFile 不存在、已过期或后端已踢回 /login：自动回退 loginApp() 登录，成功后刷新写入 authFile。
 */
export async function ensureAppLoggedIn(context, page, opts = {}) {
  const baseURL = opts.baseURL || process.env.APP_BASE_URL || process.env.TEST_BASE_URL || '';
  const authFile = opts.authFile ?? process.env.APP_AUTH_FILE ?? '';
  const loginUrlPattern = opts.loginUrlPattern || /\/login/;
  const verifyRoute = opts.verifyRoute || '/home';
  const navTimeout = opts.navTimeout ?? 45000;
  const verifySettleMs = opts.verifySettleMs ?? 1200;
  const maxAgeMs = opts.maxAgeMs ?? 8 * 60 * 60 * 1000;
  const log = opts.log || (() => {});

  if (!baseURL) {
    throw new Error('ensureAppLoggedIn 缺少必要参数：请通过参数或环境变量 APP_BASE_URL/TEST_BASE_URL 提供');
  }

  // 1) 优先尝试双通道免重登复用
  if (authFile && opts.forceFreshLogin !== true) {
    const cached = loadDualAuthState(authFile, { maxAgeMs });
    if (cached) {
      await applyDualAuthState(context, cached);
      const verifyUrl = /^https?:\/\//i.test(verifyRoute) ? verifyRoute : new URL(verifyRoute, baseURL).href;
      await page.goto(verifyUrl, { waitUntil: 'domcontentloaded', timeout: navTimeout });
      if (verifySettleMs > 0) await page.waitForTimeout(verifySettleMs);

      if (!loginUrlPattern.test(page.url())) {
        await dismissDriverGuide(page);
        log(`已复用双通道免登录态（cookies + sessionStorage），跳过登录链路: ${page.url()}`);
        return { ok: true, mode: 'reused-dual-auth', url: page.url(), message: '免登录复用成功', attempts: 0 };
      }
      log('本地双通道登录态已失效（已重定向至登录页），自动回退重新登录...');
    }
  }

  // 2) 回退标准登录（支持自动租户自发现与有头人工滑块），成功后落盘刷新双通道快照
  let tenant = opts.tenant ?? process.env.APP_TENANT ?? process.env.TEST_TENANT ?? '';
  if (!tenant && opts.autoDiscoverTenant !== false && page.request?.get) {
    tenant = await resolveTenantName(page, baseURL, '', { tenantApiPath: opts.tenantApiPath }).catch(() => '');
  }

  const loginRes = await loginApp(page, {
    ...opts,
    baseURL,
    tenant,
    loginUrlPattern,
    navTimeout,
    log,
  });

  if (!loginRes.ok) {
    return { ...loginRes, mode: 'fresh-login-failed' };
  }

  let savedMeta = null;
  if (authFile) {
    savedMeta = await saveDualAuthState(page, authFile);
    log(`已刷新双通道免登录态快照（cookies=${savedMeta.cookieCount}, sessionKeys=${savedMeta.sessionKeyCount}）`);
  }
  return {
    ...loginRes,
    mode: authFile ? 'fresh-login-saved' : 'fresh-login',
    authMeta: savedMeta,
  };
}

/**
 * P21 避坑：操作 Element Plus 只读下拉框（如「所属组织」）。
 * 真机实证：内层 combobox 常被 placeholder 遮挡，必须先点外层 .el-select 容器展开，再点可见 .el-select-dropdown__item。
 */
export async function selectReadonlyOption(scope, labelText, optionText = '', { timeout = 10000 } = {}) {
  const clean = String(labelText || '').trim();
  const relRoot = sameFrameRelativeRoot(scope);
  const selectContainer = clean
    ? scope
        .locator('.el-form-item, [class*="form-item"]')
        .filter({ has: relRoot.locator('.el-form-item__label, label', { hasText: clean }) })
        .locator('.el-select')
        .first()
    : scope.locator('.el-select').first();

  await scrollCenterAndClick(selectContainer, { timeout });

  const dropdownItems = scope.locator('.el-select-dropdown__item:visible');
  const target = optionText ? dropdownItems.filter({ hasText: optionText }).first() : dropdownItems.first();
  await target.waitFor({ state: 'visible', timeout });
  const picked = (await target.innerText().catch(() => '')).trim();
  await target.click({ timeout });
  return picked;
}

/**
 * P22 避坑：安装 Element Plus 短寿命 toast 记录器（MutationObserver + sessionStorage 持久化）。
 * 解决保存成功后 SPA 自动跳转 /edit 导致 3s toast 消失漏捕的问题。
 */
export async function installToastRecorder(pageOrContext, { storageKey = '__WB_MSGS__' } = {}) {
  await pageOrContext.addInitScript((key) => {
    try {
      const read = () => {
        try {
          return JSON.parse(window.sessionStorage.getItem(key) || '[]');
        } catch {
          return [];
        }
      };
      window.__WB_MSGS__ = read();
      const collect = () => {
        document.querySelectorAll('.el-message, [role="alert"]').forEach((node) => {
          const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
          if (text && !window.__WB_MSGS__.includes(text)) {
            window.__WB_MSGS__.push(text);
            try {
              window.sessionStorage.setItem(key, JSON.stringify(window.__WB_MSGS__));
            } catch {
              // about:blank 下无 storage，忽略
            }
          }
        });
      };
      const start = () => {
        collect();
        try {
          new MutationObserver(collect).observe(document.body || document.documentElement, {
            subtree: true,
            childList: true,
          });
        } catch {
          // ignore
        }
      };
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', start, { once: true });
      } else {
        start();
      }
    } catch {
      // 记录器异常不阻断主流程
    }
  }, storageKey);
}

/**
 * P22 避坑：清空当前 origin 下已记录的 toast 历史（在触发新的保存动作前调用）
 */
export async function clearRecordedToasts(page, { storageKey = '__WB_MSGS__' } = {}) {
  await page
    .evaluate((key) => {
      window.__WB_MSGS__ = [];
      try {
        window.sessionStorage.setItem(key, '[]');
      } catch {
        // ignore
      }
    }, storageKey)
    .catch(() => {});
}

/**
 * P22 避坑：双通道轮询等待命中指定模式的 toast（实时 DOM .el-message + installToastRecorder 记录器）
 */
export async function waitForToastMatch(page, pattern, { timeoutMs = 5000, intervalMs = 200 } = {}) {
  const matcher = (txt) => (pattern instanceof RegExp ? pattern.test(txt) : txt.includes(String(pattern)));
  const deadline = Date.now() + timeoutMs;
  let lastMsgs = [];

  while (Date.now() <= deadline) {
    const domTexts = await page.locator('.el-message').allTextContents().catch(() => []);
    const recordedRaw = await page
      .evaluate(() => (Array.isArray(window.__WB_MSGS__) ? window.__WB_MSGS__ : []))
      .catch(() => []);
    const recorded = Array.isArray(recordedRaw) ? recordedRaw : [];
    lastMsgs = Array.from(
      new Set([...domTexts, ...recorded].map((s) => String(s || '').replace(/\s+/g, ' ').trim()).filter(Boolean)),
    );
    const hit = lastMsgs.find(matcher);
    if (hit) {
      return { matched: true, message: hit, allMessages: lastMsgs };
    }
    await page.waitForTimeout(intervalMs);
  }
  return { matched: false, message: '', allMessages: lastMsgs };
}
