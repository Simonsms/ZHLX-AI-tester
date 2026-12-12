/**
 * 企业微前端表单新增暂存 P0 写操作模板（全脱敏 · 防假绿 · 安全护栏）
 *
 * 用途：覆盖「新增 → 填写必填项 → 暂存草稿 → 编号生成 → 列表检索」完整写操作 P0 闭环。
 * 安全红线：
 *   1. 测试数据强制使用 AUTO_WB_<时间戳> 前缀；
 *   2. 仅允许点击「暂存/保存草稿」，严禁点击「提交」「外部推送」「删除」「作废」；
 *   3. 若点击保存后 0 网络请求且无成功提示，强制附加 SUSPECT_BUG 注解并断言失败，绝不静默放行。
 */
import path from 'node:path';
import { test, expect } from '@playwright/test';
import {
  installGuideBlocker,
  dismissDriverGuide,
  loadDualAuthState,
  ensureAppLoggedIn,
  navigateToModuleRoute,
  waitForMicroAppReady,
  locateInputByLabel,
  clickSectionAnchor,
  scrollCenterAndClick,
  readFieldValidationError,
  createApiAuditor,
  waitForListReady,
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

/** 按目标业务模块通过环境变量调整路由、必填字段与保存接口匹配规则 */
const DRAFT_FLOW_CONFIG = {
  caseId: 'P0_新增表单暂存闭环',
  listRoute: process.env.APP_DRAFT_LIST_ROUTE || process.env.APP_LIST_ROUTE || '/app/demo/plan/list',
  createUrlPattern: /\/create|\/add/i,
  saveApiPattern: new RegExp(process.env.APP_SAVE_API_PATTERN || '/api/.*(save|draft|add|create|insert|plan)', 'i'),
  listApiPattern: new RegExp(process.env.APP_LIST_API_PATTERN || '/api/.*/page', 'i'),
  nameFieldLabel: process.env.APP_NAME_LABEL || '计划名称',
  descFieldLabel: process.env.APP_DESC_LABEL || '编制说明',
  codeFieldLabel: process.env.APP_CODE_LABEL || '计划编号',
  sectionAnchor: process.env.APP_SECTION_ANCHOR || '',
  saveButtonRe: /^(暂\s*存|保\s*存)$/,
};

test.describe('企业微前端写操作 P0 模板（新增暂存 + 列表回查）', () => {
  test.beforeEach(async ({ context, page }) => {
    const hasCachedAuth = Boolean(loadDualAuthState(AUTH_FILE));
    test.skip(
      !BASE_URL || (!hasCachedAuth && (!USER || !PASS)),
      '请提供 APP_BASE_URL，并提前运行 save-auth.mjs 保存免登录态或通过环境变量注入 APP_USER / APP_PASS',
    );
    await installGuideBlocker(context);
    await installToastRecorder(page);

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

  test(`${DRAFT_FLOW_CONFIG.caseId}`, async ({ page }) => {
    const uniqueName = safeDataName('AUTO_WB');
    const auditor = createApiAuditor(page);

    try {
      // 1) 直达列表页并点击【新增】
      await navigateToModuleRoute(page, BASE_URL, DRAFT_FLOW_CONFIG.listRoute, { settleMs: 1200 });
      const listScope = await waitForMicroAppReady(page, { timeoutMs: 20_000 });
      await dismissDriverGuide(page);

      const addBtn = listScope.getByRole('button', { name: /新\s*增/ }).first();
      await scrollCenterAndClick(addBtn);

      const formScope = await waitForMicroAppReady(page, { timeoutMs: 20_000 });
      await dismissDriverGuide(page);

      // 2) 可选点击左侧区域导航锚点（P9：禁止盲按 PageDown）
      if (DRAFT_FLOW_CONFIG.sectionAnchor) {
        await clickSectionAnchor(formScope, DRAFT_FLOW_CONFIG.sectionAnchor);
      }

      // 3) 按标签锚定填必填项（P7：严禁 getByPlaceholder('请输入')；fill() 直接触发 Vue 3 v-model）
      const nameInput = locateInputByLabel(formScope, DRAFT_FLOW_CONFIG.nameFieldLabel);
      await nameInput.fill(uniqueName);
      await expect(nameInput).toHaveValue(uniqueName);

      const descInput = locateInputByLabel(formScope, DRAFT_FLOW_CONFIG.descFieldLabel);
      if (await descInput.isVisible().catch(() => false)) {
        await descInput.fill('自动化试点验证数据（仅暂存）');
      }

      // 4) 点击【暂存/保存】并强等写操作接口响应（严禁点击提交/外部推送/删除）
      const saveBtn = formScope.getByRole('button', { name: DRAFT_FLOW_CONFIG.saveButtonRe }).first();
      await expect(saveBtn).toBeVisible({ timeout: 10_000 });

      auditor.reset();
      const saveRespPromise = page
        .waitForResponse(
          (res) =>
            ['POST', 'PUT'].includes(res.request().method()) &&
            DRAFT_FLOW_CONFIG.saveApiPattern.test(res.url()),
          { timeout: 15_000 },
        )
        .catch(() => null);

      await scrollCenterAndClick(saveBtn);
      const saveResp = await saveRespPromise;

      // 检查当前字段或全表单是否存在校验拦截 + 双通道检查成功 toast（P22）
      const fieldErr = await readFieldValidationError(formScope, DRAFT_FLOW_CONFIG.nameFieldLabel);
      const toastRes = await waitForToastMatch(page, /成功|已保存|暂存/, { timeoutMs: 2_000, intervalMs: 200 });
      const hasSuccessToast = toastRes.matched;

      // 关键防假绿检测：复现「点击保存无请求且无任何校验/成功提示」时，显式标 SUSPECT_BUG 并失败
      if (!saveResp && !hasSuccessToast && fieldErr.allErrors.length === 0) {
        test.info().annotations.push({
          type: 'SUSPECT_BUG',
          description: '点击暂存/保存后 15s 内 0 写请求、无成功提示且无表单校验提示（疑似前端事件未绑定/系统缺陷）',
        });
      }
      expect(
        fieldErr.allErrors,
        `表单存在未通过的校验错误：${fieldErr.allErrors.join(' | ')}`,
      ).toEqual([]);
      expect(
        Boolean(saveResp && saveResp.status() >= 200 && saveResp.status() < 300),
        `未捕获到成功的保存接口响应（实际 status=${saveResp?.status() ?? 'NONE'}，toast=${hasSuccessToast}）`,
      ).toBe(true);

      // 5) 核对编号生成（若当前页仍展示编号字段）
      const codeInput = locateInputByLabel(formScope, DRAFT_FLOW_CONFIG.codeFieldLabel);
      if (await codeInput.isVisible().catch(() => false)) {
        const codeVal = (await codeInput.inputValue().catch(() => '')).trim();
        expect(codeVal, '保存后编号仍为空或未生成').not.toMatch(/^$|保存后自动生成/);
      }

      // 6) 返回列表页检索新建的 AUTO_WB_* 草稿记录
      await navigateToModuleRoute(page, BASE_URL, DRAFT_FLOW_CONFIG.listRoute, { settleMs: 1200 });
      const backScope = await waitForMicroAppReady(page, { timeoutMs: 20_000 });
      const searchInput = locateInputByLabel(backScope, DRAFT_FLOW_CONFIG.nameFieldLabel);
      await searchInput.fill(uniqueName);

      const queryBtn = backScope.getByRole('button', { name: /查\s*询/ }).first();
      const searchState = await waitForListReady(page, {
        apiPattern: DRAFT_FLOW_CONFIG.listApiPattern,
        scope: backScope,
        trigger: () => queryBtn.click(),
        timeout: 20_000,
      });

      expect(searchState.matched && searchState.responseOk, '返回列表查询接口未正常返回 2xx').toBe(true);
      expect(searchState.rowCount, `列表页未检索到刚暂存的记录：${uniqueName}`).toBeGreaterThan(0);
      await expect(backScope.getByText(uniqueName).first()).toBeVisible({ timeout: 10_000 });
    } finally {
      auditor.dispose();
    }
  });
});
