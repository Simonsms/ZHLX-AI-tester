/**
 * 企业微前端列表初始化 P0 标准模板（全脱敏 · 无假绿 · 复用 reusable-kit）
 *
 * 重点工程纪律：
 *   1. 彻底消除假绿：禁止 expect(true).toBe(true)；强制校验业务 API 真实捕获（禁止 api=0 判 ALL_2xx）且 HTTP 2xx；
 *   2. 消除 P17 固定 sleep 竞态：改用 waitForListReady（先挂 waitForResponse 再触发查询）统计表格行；
 *   3. 消除 P16/P15 登录抖动：统一走 loginApp（含 driver.js + el-tour 双清、P11 非标准租户、P12 纯 span 协议、首击重试）；
 *   4. 双通道免重登（P18）：优先复用 .auth/app-auth.json（cookies + localStorage + sessionStorage）；
 *      首条未命中或 token 过期时自动回退 loginApp 登录并刷新缓存，第 2~N 条秒级免重登；
 *   5. 全量脱敏：系统地址、租户名、账号密码与业务路由全部支持环境变量注入，零硬编码。
 *
 * 运行示例（两种方式任选）：
 *   方式 1（先手动登录存态，后续零密码免重登）：
 *     APP_BASE_URL="http://<internal-host>" node ./reusable-kit/examples/save-auth.mjs
 *     APP_BASE_URL="http://<internal-host>" npx playwright test ./list-init.spec.mjs --repeat-each=3
 *   方式 2（全自动首登并自动缓存复用）：
 *     APP_BASE_URL="http://<internal-host>" APP_USER="<account>" APP_PASS="<password>" \
 *       npx playwright test ./list-init.spec.mjs --repeat-each=3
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
  createApiAuditor,
  waitForListReady,
} from '../src/index.mjs';

const BASE_URL = process.env.APP_BASE_URL || process.env.TEST_BASE_URL || '';
const TENANT = process.env.APP_TENANT || process.env.TEST_TENANT || '';
const USER = process.env.APP_USER || process.env.TEST_USERNAME || '';
const PASS = process.env.APP_PASS || process.env.TEST_PASSWORD || '';
const AUTH_FILE = process.env.APP_AUTH_FILE || path.resolve(process.cwd(), '.auth/app-auth.json');

const PRIMARY_ROUTE = process.env.APP_LIST_ROUTE || '/app/demo/resource/list';
const SECONDARY_ROUTE = process.env.APP_SECONDARY_LIST_ROUTE || '/app/demo/department/list';

/**
 * 同型列表模块矩阵：后续扩展仅需追加配置项，无需复制登录与断言骨架。
 * - allowEmpty=false（默认）：若业务 API 正常但行数为 0，显式失败并标注待复核，避免静默假绿；
 * - 若确认为环境后端 5xx/504，断言真实失败并附加 SUSPECT_BUG 注解（绝不静默放行）。
 */
const LIST_MODULES = [
  {
    caseId: '资源台账_001',
    route: PRIMARY_ROUTE,
    urlPattern: new RegExp(PRIMARY_ROUTE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    apiPattern: new RegExp(process.env.APP_LIST_API_PATTERN || '/api/.*resource/page', 'i'),
    headingText: process.env.APP_LIST_HEADING || '资源列表',
    searchLabels: (process.env.APP_LIST_SEARCH_LABELS || '资源编号,资源名称')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    allowEmpty: false,
  },
  {
    caseId: '组织部门_005',
    route: SECONDARY_ROUTE,
    urlPattern: new RegExp(SECONDARY_ROUTE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    apiPattern: new RegExp(process.env.APP_SECONDARY_LIST_API_PATTERN || '/api/.*department/page', 'i'),
    headingText: process.env.APP_SECONDARY_LIST_HEADING || '部门名称',
    searchLabels: [],
    allowEmpty: false,
  },
];

test.describe('企业微前端列表初始化 P0 模板（无假绿标准版）', () => {
  test.beforeEach(async ({ context, page }) => {
    const hasCachedAuth = Boolean(loadDualAuthState(AUTH_FILE));
    test.skip(
      !BASE_URL || (!hasCachedAuth && (!USER || !PASS)),
      '请提供 APP_BASE_URL，并提前运行 save-auth.mjs 保存免登录态或通过环境变量注入 APP_USER / APP_PASS',
    );

    // P1 + P16：上下文级常驻清理 driver.js 与 Element Plus el-tour 遮罩
    await installGuideBlocker(context);

    // P18：双通道免重登（命中缓存秒跳过登录；未命中/失效自动回退 loginApp 并刷新 .auth/app-auth.json）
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
  });

  for (const mod of LIST_MODULES) {
    test(`${mod.caseId} 列表页初始化与查询断言`, async ({ page }) => {
      // P13 + P17：主文档挂载去噪 API 审计器（禁止空数组 api=0 误判 ALL_2xx）
      const auditor = createApiAuditor(page);
      try {
        // P4 + P18：优先路由直达，规避「业务域」抽屉自动收起与悬浮层残留
        await navigateToModuleRoute(page, BASE_URL, mod.route, { settleMs: 1200 });
        await expect(page).toHaveURL(mod.urlPattern, { timeout: 15_000 });

        // P5 + P13：等待微前端业务 DOM 稳定挂载
        const scope = await waitForMicroAppReady(page, { timeoutMs: 20_000 });
        await dismissDriverGuide(page);

        await expect(scope.getByText(mod.headingText).first()).toBeVisible({ timeout: 10_000 });

        // P7：严禁 getByPlaceholder('请输入')，一律按前置标签锚定
        for (const label of mod.searchLabels) {
          await expect(locateInputByLabel(scope, label)).toBeVisible({ timeout: 10_000 });
        }

        const queryBtn = scope.getByRole('button', { name: /查\s*询/ }).first();
        await expect(queryBtn).toBeVisible({ timeout: 10_000 });

        // P17：先挂 waitForResponse，再点击【查询】，杜绝固定 waitForTimeout 行数竞态
        const listState = await waitForListReady(page, {
          apiPattern: mod.apiPattern,
          scope,
          trigger: () => queryBtn.click(),
          timeout: 20_000,
          settleMs: 500,
        });

        const audit = auditor.snapshot();

        // 核心硬断言 1：必须真实捕获到业务列表接口响应（防 NO_API 假绿）
        expect(listState.matched, `未捕获到目标列表接口 ${mod.apiPattern}（防止 NO_API 假绿）`).toBe(true);

        // 核心硬断言 2：业务列表接口必须 2xx（若 5xx/504 标注 SUSPECT_BUG 并真实失败，不凑绿）
        if (!listState.responseOk) {
          test.info().annotations.push({
            type: 'SUSPECT_BUG',
            description: `列表接口返回 HTTP ${listState.responseStatus} (${listState.responseUrl})`,
          });
        }
        expect(
          listState.responseOk,
          `业务列表接口异常：HTTP ${listState.responseStatus} (${listState.responseUrl})`,
        ).toBe(true);

        // 核心硬断言 3：全页去噪后业务 API 无报错且非空
        expect(audit.status, `页面业务 API 审计异常：${JSON.stringify(audit.errors)}`).toBe('ALL_2xx');

        // 核心硬断言 4：表格数据行校验（默认不允许非预期空表静默放行）
        if (!mod.allowEmpty && listState.rowCount === 0) {
          test.info().annotations.push({
            type: 'SUSPECT_BUG',
            description: `接口 200 但表格行数为 0，需人工核实是否空库或渲染缺陷 (${mod.caseId})`,
          });
        }
        if (!mod.allowEmpty) {
          expect(listState.rowCount, `${mod.caseId} 表格行数为 0（非预期空表，禁止静默放行）`).toBeGreaterThan(0);
        }
      } finally {
        auditor.dispose();
      }
    });
  }
});
