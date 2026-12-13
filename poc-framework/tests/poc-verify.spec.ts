/**
 * 微前端 PoC 6 项现场验收套件（对齐调研文档 6.2 Checklist + V1.0 防假绿红线）
 *
 * 快速启动（DrissionPage 式热调试模式，直接接管本机已登录 Chrome，0 登录、不关浏览器）：
 *   DEBUG_CDP="http://127.0.0.1:9222" \
 *   POC_LIST_ROUTE="/app/demo/resource/list" \
 *   POC_API_HEALTH_PATH="/api/user/current" \
 *     bash ./poc-framework/run-poc.sh
 *
 * 完整可配环境变量（全参数化，零业务硬编码）：
 *   - DEBUG_CDP              本地调试 Chrome CDP 地址（如 http://127.0.0.1:9222）
 *   - APP_BASE_URL           非 CDP 模式下的系统基地址（配合 .auth/app-auth.json 双通道免重登）
 *   - POC_SUBAPP_NAME        可选 micro-app[name="..."] 作用域名称
 *   - POC_IFRAME_SELECTOR    可选子应用隐藏 iframe 选择器（默认自动探测 iframe[name^="micro-app"]）
 *   - POC_LIST_ROUTE         可选列表路由（未传时直接检验当前已打开页面；CDP 标签匹配优先用 POC_TARGET_ROUTE，缺省回退本项）
 *   - POC_TARGET_ROUTE       可选 CDP 标签页路由匹配覆写（默认回退 POC_LIST_ROUTE）
 *   - POC_LIST_API_RE        可选列表分页接口正则（默认 /api/.*\/page）
 *   - POC_CLICK_BTN_NAME     可选待测点击按钮文案（默认 "新增"）
 *   - POC_INPUT_LABEL        可选待测输入框前置标签（默认 "名称"）
 *   - POC_SELECT_LABEL       可选待测 Element Plus 下拉标签（默认 ""，填了即验证 Teleport 选值）
 *   - POC_API_HEALTH_PATH    可选 UI+API 会话共享轻量只读接口路径（如 /api/user/current）
 */
import { test, expect } from '../core/fixtures.ts';
import { BaseMicroPage } from '../pages/base-micro-page.ts';
import { safeDataName } from '../../reusable-kit/src/utils.mjs';

const HAS_LIVE_TARGET = Boolean(
  process.env.DEBUG_CDP || process.env.TEST_CDP_URL || process.env.APP_BASE_URL || process.env.TEST_BASE_URL,
);

test.describe('微前端 PoC 现场验收套件（DrissionPage 架构精华 + Playwright 融合版）', () => {
  test.beforeEach(async () => {
    test.skip(!HAS_LIVE_TARGET, '请设置 DEBUG_CDP=http://127.0.0.1:9222 或 APP_BASE_URL 后运行现场 PoC 验收');
  });

  test('Checklist-1: 本地 Chrome 接管 / 双通道免登录态就绪校验', async ({ appPage }) => {
    const url = appPage.url();
    expect(url, '未连接到有效业务页面（请确认浏览器已打开系统并完成登录）').toMatch(/^https?:\/\//i);
    expect(url, '当前停留在登录页，请先完成登录或刷新 .auth/app-auth.json').not.toMatch(/\/login\b/i);
    test.info().annotations.push({ type: 'ATTACHED_URL', description: url });
  });

  test('Checklist-2 & 3: MicroAppDriver 沙箱 safeClick + 英文/中文跨 Realm safeFill 校验', async ({
    appPage,
    driver,
    ep,
  }) => {
    const pageObj = new BaseMicroPage(appPage, driver, ep, {
      subAppName: process.env.POC_SUBAPP_NAME || undefined,
      subAppIframeSelector: process.env.POC_IFRAME_SELECTOR || undefined,
    });

    const scope = process.env.POC_LIST_ROUTE
      ? await pageObj.open(process.env.POC_LIST_ROUTE)
      : await pageObj.resolveScope();

    // 1) 验证沙箱按钮点击不再误报 target_covered（并记录是否走到坐标兜底分支）
    const btnName = process.env.POC_CLICK_BTN_NAME || '新增';
    const targetBtn = scope.getByRole('button', { name: new RegExp(btnName.split('').join('\\s*')) }).first();
    if (await targetBtn.isVisible().catch(() => false)) {
      const clickRes = await driver.safeClick(targetBtn);
      test.info().annotations.push({ type: 'SAFE_CLICK_STRATEGY', description: clickRes.strategy });
    }

    const activeScope = await pageObj.resolveScope();
    const inputLabel = process.env.POC_INPUT_LABEL || '名称';
    const inputLoc = pageObj.input(activeScope, inputLabel);
    await expect(inputLoc, `未按前置标签定位到输入框「${inputLabel}」（P7/P20）`).toBeVisible({ timeout: 10_000 });

    // 2) 验证 ASCII 英文/数字输入
    const asciiVal = safeDataName('AUTO_POC');
    const asciiRes = await driver.safeFill(inputLoc, asciiVal, {
      subAppIframeSelector: process.env.POC_IFRAME_SELECTOR || undefined,
      verify: true,
    });
    expect(asciiRes.verified).toBe(true);
    test.info().annotations.push({ type: 'ASCII_FILL_STRATEGY', description: asciiRes.strategy });

    // 3) 验证中文跨 Realm 输入（无乱码、无吞字、失焦回读一致）
    const zhVal = `自动化PoC中文_${Date.now().toString().slice(-6)}`;
    const zhRes = await driver.safeFill(inputLoc, zhVal, {
      subAppIframeSelector: process.env.POC_IFRAME_SELECTOR || undefined,
      verify: true,
    });
    expect(zhRes.verified).toBe(true);
    await expect(inputLoc).toHaveValue(zhVal);
    test.info().annotations.push({ type: 'ZH_FILL_STRATEGY', description: zhRes.strategy });
  });

  test('Checklist-4: Element Plus Teleport 下拉选值与弹层收起校验', async ({ appPage, driver, ep }) => {
    const selectLabel = process.env.POC_SELECT_LABEL || '';
    test.skip(!selectLabel, '未设置 POC_SELECT_LABEL，跳过可选的 Element Plus 下拉验证');

    const pageObj = new BaseMicroPage(appPage, driver, ep, {
      subAppName: process.env.POC_SUBAPP_NAME || undefined,
    });
    const scope =
      process.env.POC_LIST_ROUTE && !appPage.url().includes(process.env.POC_LIST_ROUTE)
        ? await pageObj.open(process.env.POC_LIST_ROUTE)
        : await pageObj.resolveScope();

    // 前置可用性预检：默认 12s 覆盖真机微前端子应用冷挂载（~5s），命中 select 或 input-not-select 立即返回
    const readyTimeoutMs = Math.max(3_000, Number(process.env.POC_READY_TIMEOUT_MS || 12_000));
    const probe = await pageObj.probeSelect(scope, selectLabel, { timeoutMs: readyTimeoutMs });
    if (probe.detectedKind === 'input-not-select') {
      const reason = `标签「${selectLabel}」在当前页面对应文本输入框(.el-input)而非下拉框(.el-select)，已排除分页器并跳过 Checklist-4；请换用含下拉的页面或标签验证`;
      test.info().annotations.push({ type: 'SELECT_SKIP_REASON', description: reason });
      test.skip(true, reason);
    }

    const res = await pageObj.select(probe.scope, selectLabel, process.env.POC_SELECT_OPTION || '');
    expect(res.pickedText.length, '未成功选中下拉选项').toBeGreaterThan(0);
    expect(res.popperClosed, '选中下拉项后弹层未正常关闭').toBe(true);
    if (res.fallbackWarning) {
      test.info().annotations.push({
        type: 'WARN_FALLBACK',
        description: `label="${selectLabel}" 命中非 form-item 回退路径 matchedBy=${res.matchedBy}，请人工复核选中项「${res.pickedText}」`,
      });
    }
    test.info().annotations.push({
      type: 'SELECT_PICKED',
      description:
        `${res.pickedText} (matchedBy=${res.matchedBy}, popperScope=${res.popperScope}, ` +
        `scopeType=${res.popperDiagnostics.scopeType}, sameFrame=${res.popperDiagnostics.sameFrameVisible}, ` +
        `mainPage=${res.popperDiagnostics.mainPageVisible})`,
    });
  });

  test('Checklist-5: HybridSession UI + API 全通道会话共享校验', async ({ api }) => {
    const healthPath = process.env.POC_API_HEALTH_PATH || '';
    test.skip(!healthPath, '未设置 POC_API_HEALTH_PATH（轻量只读业务接口路径），跳过 API 会话共享校验');

    // 等待 SPA 首屏 XHR（已捕获则 0ms 返回）并刷新上下文，避免读取到登录刚落盘时的过期兜底快照
    await api.waitForCapturedAuth({ timeoutMs: 2_500 });
    const authSummary = api.getAuthSummary();
    test.info().annotations.push({
      type: 'HYBRID_AUTH_SOURCE',
      description:
        `source=${authSummary.tokenSource} fp=${authSummary.tokenFingerprint} ` +
        `cookies=${authSummary.cookieCount} captures=${authSummary.passiveCaptureCount} ` +
        `extraHeaders=${authSummary.capturedHeaderNames.join(',') || 'none'}`,
    });

    const res = await api.getJson(healthPath);
    expect(res.ok, `UI+API 会话共享请求失败：HTTP ${res.status} (${res.url})，source=${authSummary.tokenSource}`).toBe(
      true,
    );
  });

  test('Checklist-6: BaseMicroPage 极简 POM 列表查询与防 NO_API 假绿校验', async ({
    appPage,
    driver,
    ep,
    auditor,
  }) => {
    const listRoute = process.env.POC_LIST_ROUTE || '';
    test.skip(!listRoute, '未设置 POC_LIST_ROUTE，跳过列表查询闭环校验');

    const pageObj = new BaseMicroPage(appPage, driver, ep, {
      subAppName: process.env.POC_SUBAPP_NAME || undefined,
    });
    const scope = await pageObj.open(listRoute, { readyButtonRe: /查\s*询/ });
    const listApiRe = new RegExp(process.env.POC_LIST_API_RE || '/api/.*/page', 'i');

    const listState = await pageObj.searchList(scope, {}, listApiRe);
    const audit = auditor.snapshot();

    // 硬红线：禁止 NO_API 假绿；业务接口必须真实捕获且 2xx
    expect(listState.matched, `未捕获目标列表接口 ${listApiRe}（防 NO_API 假绿）`).toBe(true);
    expect(listState.responseOk, `列表接口返回异常 HTTP ${listState.responseStatus}`).toBe(true);
    expect(audit.status, `页面网络审计异常：${JSON.stringify(audit.errors)}`).toBe('ALL_2xx');
    test.info().annotations.push({
      type: 'LIST_RESULT',
      description: `rows=${listState.rowCount} status=${listState.responseStatus} duration=${listState.durationMs}ms`,
    });
  });
});
