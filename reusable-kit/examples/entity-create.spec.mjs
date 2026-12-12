/**
 * 企业微前端实体新增写操作 P0 闭环模板（新增 → 保存 → 回查，全脱敏 · 无假绿）
 *
 * 标准闭环链路：
 *   列表页【新增】→ create 页选只读下拉框（点 .el-select 容器再点下拉第一项，P21）
 *   → 填编号/名称（按标签锚定输入框，禁止 getByPlaceholder('请输入')，P7/P20）
 *   → 点【保存】→ 显式断言写接口 POST/PUT 2xx（P17）
 *   → toast「保存成功」（MutationObserver 记录 sessionStorage，SPA 路由跳转不丢失，P22）
 *   → 跳转编辑页 → 回列表按名称查询 → 断言列表回查精准命中。
 *
 * 红线：凭证仅 env 注入；数据必须 AUTO_WB_ 前缀；禁止 expect(true).toBe(true) 类假绿；
 *       租户/域名一律不写入文件。
 *
 * 运行示例（两种方式任选）：
 *   方式 1（先运行 save-auth.mjs 手动登录存态，后续零密码免重登）：
 *     APP_BASE_URL="http://<internal-host>" npx playwright test ./entity-create.spec.mjs --repeat-each=3
 *   方式 2（全自动首登并缓存，第 2~3 次自动免重登）：
 *     APP_BASE_URL="http://<internal-host>" APP_USER="<account>" APP_PASS="<password>" \
 *       npx playwright test ./entity-create.spec.mjs --repeat-each=3
 */
import path from 'node:path';
import { test, expect } from '@playwright/test';
import {
  installGuideBlocker,
  loadDualAuthState,
  ensureAppLoggedIn,
  navigateToModuleRoute,
  waitForMicroAppReady,
  locateInputByLabel,
  selectReadonlyOption,
  installToastRecorder,
  clearRecordedToasts,
  waitForToastMatch,
  safeDataName,
} from '../src/index.mjs';

const BASE_URL = process.env.APP_BASE_URL || process.env.TEST_BASE_URL || '';
const TENANT = process.env.APP_TENANT || process.env.TEST_TENANT || '';
const USER = process.env.APP_USER || process.env.TEST_USERNAME || '';
const PASS = process.env.APP_PASS || process.env.TEST_PASSWORD || '';
const AUTH_FILE = process.env.APP_AUTH_FILE || path.resolve(process.cwd(), '.auth/app-auth.json');

const ENTITY_CONFIG = {
  listRoute: process.env.APP_ENTITY_LIST_ROUTE || '/app/demo/resource/list',
  createUrlRe: new RegExp(process.env.APP_ENTITY_CREATE_URL_RE || '/resource/create', 'i'),
  editUrlRe: new RegExp(process.env.APP_ENTITY_EDIT_URL_RE || '/resource/\\d+/edit', 'i'),
  listHeading: process.env.APP_ENTITY_HEADING || '资源列表',
  selectLabel: process.env.APP_ENTITY_SELECT_LABEL || '所属组织',
  codeLabel: process.env.APP_ENTITY_CODE_LABEL || '资源编号',
  nameLabel: process.env.APP_ENTITY_NAME_LABEL || '资源名称',
  saveApiRe: new RegExp(process.env.APP_ENTITY_SAVE_API_RE || '/api/.*resource(?!/page)', 'i'),
  listApiRe: new RegExp(process.env.APP_ENTITY_LIST_API_RE || '/api/.*resource/page', 'i'),
};

test.describe('企业微前端实体新增写操作 P0 闭环（无假绿）', () => {
  test.beforeEach(async ({ context, page }) => {
    const hasCachedAuth = Boolean(loadDualAuthState(AUTH_FILE));
    test.skip(
      !BASE_URL || (!hasCachedAuth && (!USER || !PASS)),
      '请提供 APP_BASE_URL，并提前运行 save-auth.mjs 保存免登录态或通过环境变量注入 APP_USER / APP_PASS',
    );
    await installGuideBlocker(context);
    // P22：toast 记录器（SPA 内部路由跳转不清空 sessionStorage，杜绝 3s toast 竞态漏记）
    await installToastRecorder(page);

    // P18：双通道免重登（cookies + localStorage + sessionStorage），过期自动回退 loginApp + 租户自发现并刷新缓存
    const loginRes = await ensureAppLoggedIn(context, page, {
      baseURL: BASE_URL,
      tenant: TENANT,
      username: USER,
      password: PASS,
      authFile: AUTH_FILE,
      headless: process.env.TEST_HEADLESS !== 'false',
      submitRetries: 3,
    });
    expect(loginRes.ok, `登录/免登复用失败：${loginRes.message}`).toBe(true);
    await clearRecordedToasts(page);
  });

  test('实体台账：新增 → 保存(POST 2xx + toast) → 列表回查命中', async ({ page }) => {
    // 唯一测试数据（AUTO_WB_ 前缀红线），每次执行后缀唯一，保证可重复回放
    const code = safeDataName('AUTO_WB');
    test.info().annotations.push({ type: 'TEST_DATA', description: `本次造数：${code}` });

    // 1. 进入实体列表（等待微前端挂载完成）
    await navigateToModuleRoute(page, BASE_URL, ENTITY_CONFIG.listRoute, { settleMs: 1500 });
    await expect(page).toHaveURL(
      new RegExp(ENTITY_CONFIG.listRoute.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
      { timeout: 15_000 },
    );
    const scope = await waitForMicroAppReady(page, { timeoutMs: 30_000 });
    await expect(scope.getByText(ENTITY_CONFIG.listHeading).first()).toBeVisible({ timeout: 15_000 });

    // 2. 点击【新增】进入 create 页
    await scope.getByRole('button', { name: /新\s*增/ }).first().click();
    await page.waitForURL(ENTITY_CONFIG.createUrlRe, { timeout: 15_000 });
    const formScope = await waitForMicroAppReady(page, { timeoutMs: 20_000 });
    const saveBtn = formScope.getByRole('button', { name: /^保\s*存$/ }).first();
    await expect(saveBtn).toBeVisible({ timeout: 20_000 });

    // 3. 必选只读下拉框（P21：点外层 .el-select 容器展开 → 点下拉第一项）
    await expect(formScope.getByText(ENTITY_CONFIG.selectLabel).first()).toBeVisible({ timeout: 10_000 });
    await selectReadonlyOption(formScope, ENTITY_CONFIG.selectLabel);
    await page.waitForTimeout(300);

    // 4. 必填文本：按前置标签锚定输入框（禁止 placeholder 泛定位 P7/P20）
    const codeInput = locateInputByLabel(formScope, ENTITY_CONFIG.codeLabel);
    const nameInput = locateInputByLabel(formScope, ENTITY_CONFIG.nameLabel);
    await codeInput.fill(code);
    await nameInput.fill(code);
    expect(await codeInput.inputValue()).toBe(code);

    // 5. 保存：先挂 POST 监听再点击（杜绝固定 sleep 竞态 P17），2xx 硬断言
    const saveResp = page.waitForResponse(
      (r) => ENTITY_CONFIG.saveApiRe.test(r.url()) && ['POST', 'PUT'].includes(r.request().method()),
      { timeout: 20_000 },
    );
    await saveBtn.click();
    const resp = await saveResp;
    expect(resp.request().method(), '保存操作必须为写方法（POST/PUT）').toMatch(/POST|PUT/i);
    expect(resp.status(), `保存接口异常：HTTP ${resp.status()}`).toBeGreaterThan(0);
    expect(resp.ok(), `保存接口非 2xx：HTTP ${resp.status()}`).toBe(true);

    // 6. 跳转编辑页 + toast「保存成功」双通道断言（实时 DOM + MutationObserver 记录器，杜绝 3s toast 竞态 P22）
    await page.waitForURL(ENTITY_CONFIG.editUrlRe, { timeout: 15_000 });
    const toastRes = await waitForToastMatch(page, /成功/, { timeoutMs: 5_000, intervalMs: 200 });
    expect(toastRes.matched, `未捕获到「成功」toast，实收：${JSON.stringify(toastRes.allMessages)}`).toBe(true);

    // 7. 回列表 → 按名称查询 → 断言回查接口 2xx 且命中本次编号
    await navigateToModuleRoute(page, BASE_URL, ENTITY_CONFIG.listRoute, { settleMs: 1000 });
    const backScope = await waitForMicroAppReady(page, { timeoutMs: 20_000 });
    const searchInput = locateInputByLabel(backScope, ENTITY_CONFIG.nameLabel);
    await searchInput.fill(code);
    const listResp = page.waitForResponse(
      (r) => ENTITY_CONFIG.listApiRe.test(r.url()),
      { timeout: 20_000 },
    );
    await backScope.getByRole('button', { name: /^查\s*询$/ }).first().click();
    const listState = await listResp;
    expect(listState.ok(), `回查接口 HTTP ${listState.status()}`).toBe(true);
    await page.waitForTimeout(1200);
    const tableText = await backScope.locator('.vxe-table, .el-table').first().innerText().catch(() => '');
    expect(tableText.includes(code), `列表回查未命中记录 ${code}`).toBe(true);
  });
});
