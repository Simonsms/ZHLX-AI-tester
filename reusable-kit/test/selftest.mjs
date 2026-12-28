#!/usr/bin/env node
/**
 * reusable-kit 离线自检与脱敏扫描（零网络、零浏览器依赖）
 * 运行方式：node test/selftest.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import {
  stamp,
  nowStr,
  dateStr,
  esc,
  safeDataName,
  readZip,
  readCasesSheet,
  decodeXmlEntities,
  loadCases,
  summarizeCases,
  renderReport,
  writeIncrementalResults,
  normalizeVerdict,
  resolveMicroAppFrame,
  locateInputByLabel,
  robustClick,
  loginApp,
  selectTenantOption,
  resolveTenantName,
  acceptUserAgreementIfPresent,
  readFieldValidationError,
  clickToolbarOrMoreAction,
  GUIDE_OVERLAY_SELECTORS,
  dismissDriverGuide,
  navigateToModuleRoute,
  createApiAuditor,
  waitForListReady,
  filterSnapshotNoise,
  captureSessionStorage,
  injectSessionStorage,
  saveDualAuthState,
  loadDualAuthState,
  applyDualAuthState,
  ensureAppLoggedIn,
  selectReadonlyOption,
  installToastRecorder,
  clearRecordedToasts,
  waitForToastMatch,
} from '../src/index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KIT_ROOT = path.resolve(HERE, '..');

/** 用纯 Node zlib 构造最小合法 ZIP（供合成 .xlsx 测试使用） */
function buildZip(files) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const compBuf = zlib.deflateRawSync(rawBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8); // deflate
    localHeader.writeUInt32LE(compBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, compBuf);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(0, 8);
    cdHeader.writeUInt16LE(8, 10);
    cdHeader.writeUInt32LE(compBuf.length, 20);
    cdHeader.writeUInt32LE(rawBuf.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt16LE(0, 30);
    cdHeader.writeUInt16LE(0, 32);
    cdHeader.writeUInt32LE(offset, 42);
    cdParts.push(cdHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-e2e-kit-test-'));
let passed = 0;
const runTest = async (name, fn) => {
  await fn();
  passed++;
  console.log(`  [PASS] ${name}`);
};

try {
  console.log('=== reusable-kit 离线自检 ===');

  await runTest('utils: 时间戳 / 转义 / AUTO_ 命名规范', () => {
    assert.match(stamp(), /^\d{8}-\d{6}$/);
    assert.match(nowStr(), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.match(dateStr(), /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(esc(`<script>"a"&'b'</script>`), '&lt;script&gt;&quot;a&quot;&amp;&#39;b&#39;&lt;/script&gt;');
    assert.match(safeDataName('AUTO'), /^AUTO_\d{8}_\d{6}_[A-Z0-9]{4}$/);
  });

  await runTest('xlsx-parser: 合成标准 .xlsx 解析（sharedStrings + inlineStr + 十六进制实体）', () => {
    assert.equal(decodeXmlEntities('A &amp; B &#x4E2D; &#25991;'), 'A & B 中 文');
    const xlsxPath = path.join(tmpDir, 'synthetic_cases.xlsx');
    const zipBuf = buildZip({
      'xl/workbook.xml': `<?xml version="1.0"?><workbook><sheets>
        <sheet name="封面" r:id="rId1"/>
        <sheet name="核心用例" r:id="rId2"/>
      </sheets></workbook>`,
      'xl/_rels/workbook.xml.rels': `<?xml version="1.0"?><Relationships>
        <Relationship Id="rId1" Target="worksheets/sheet1.xml"/>
        <Relationship Id="rId2" Target="worksheets/sheet2.xml"/>
      </Relationships>`,
      'xl/sharedStrings.xml': `<sst>
        <si><t>用例编号</t></si>
        <si><t>用例名称</t></si>
        <si><t>优先级</t></si>
        <si><t>操作步骤</t></si>
        <si><t>预期结果</t></si>
        <si><t>PLAN_001</t></si>
        <si><t>新增业务计划暂存</t></si>
        <si><t>P0</t></si>
        <si><t>#1. 点击新增&#x000A;#2. 填写计划名称并暂存</t></si>
      </sst>`,
      'xl/worksheets/sheet1.xml': `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>说明页</t></is></c></row></sheetData></worksheet>`,
      'xl/worksheets/sheet2.xml': `<worksheet><sheetData>
        <row r="1">
          <c r="A1" t="s"><v>0</v></c>
          <c r="B1" t="s"><v>1</v></c>
          <c r="C1" t="s"><v>2</v></c>
          <c r="D1" t="s"><v>3</v></c>
          <c r="E1" t="s"><v>4</v></c>
        </row>
        <row r="2">
          <c r="A2" t="s"><v>5</v></c>
          <c r="B2" t="s"><v>6</v></c>
          <c r="C2" t="s"><v>7</v></c>
          <c r="D2" t="s"><v>8</v></c>
          <c r="E2" t="inlineStr"><is><t>计划编号自动生成且可检索</t></is></c>
        </row>
      </sheetData></worksheet>`,
    });
    fs.writeFileSync(xlsxPath, zipBuf);

    const parsed = readCasesSheet(xlsxPath);
    assert.equal(parsed.sheetName, '核心用例');
    assert.equal(parsed.records.length, 1);
    assert.equal(parsed.records[0]['用例编号'], 'PLAN_001');

    const cases = loadCases(xlsxPath);
    assert.equal(cases.length, 1);
    assert.equal(cases[0].short, '001');
    assert.equal(cases[0].priority, 'P0');
    assert.deepEqual(cases[0].steps, ['点击新增', '填写计划名称并暂存']);
    assert.equal(cases[0].exp, '计划编号自动生成且可检索');
  });

  await runTest('xlsx-parser: 识别旧版二进制 OLE (.xls) 并给出明确提示', () => {
    const oleBuf = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00]);
    assert.throws(() => readZip(oleBuf), /旧版二进制 Excel/);
  });

  await runTest('case-loader: 多行引号 CSV 加载 + only/limit 过滤 + 摘要统计', () => {
    const csvPath = path.join(tmpDir, 'cases.csv');
    fs.writeFileSync(
      csvPath,
      '\uFEFF编号,标题,等级,步骤,预期\n' +
        'MOD_001,"列表检索校验",P0,"#1. 输入名称\n#2. 点击查询","列表展示命中记录"\n' +
        'MOD_002,"草稿编辑校验",P1,"#1. 点编辑\n#2. 修改说明并保存","保存成功"\n',
      'utf8',
    );
    const all = loadCases(csvPath);
    assert.equal(all.length, 2);
    assert.deepEqual(all[0].steps, ['输入名称', '点击查询']);
    const onlyOne = loadCases(csvPath, { only: '002' });
    assert.equal(onlyOne.length, 1);
    assert.equal(onlyOne[0].short, '002');
    const sum = summarizeCases(all);
    assert.equal(sum.total, 2);
    assert.equal(sum.priority.P0, 1);
    assert.equal(sum.priority.P1, 1);
  });

  await runTest('report-generator: 四态分类 + 原子增量落盘 + 单文件 HTML Base64 内嵌与 XSS 防护', () => {
    assert.equal(normalizeVerdict('pass'), 'PASS');
    assert.equal(normalizeVerdict('FAIL_LOCATOR'), 'FAIL_LOCATOR');
    assert.equal(normalizeVerdict('FIX_CASE'), 'FIX_CASE');
    assert.equal(normalizeVerdict('SUSPECT_BUG'), 'SUSPECT_BUG');

    // 1x1 透明 PNG
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const shotRel = path.join('evidence', '001_pass.png');
    const shotAbs = path.join(tmpDir, shotRel);
    fs.mkdirSync(path.dirname(shotAbs), { recursive: true });
    fs.writeFileSync(shotAbs, Buffer.from(pngBase64, 'base64'));

    const results = [
      {
        id: '001',
        name: '新增业务计划暂存',
        priority: 'P0',
        type: '流程',
        pre: '已进入台账页',
        steps: ['点击新增', '填写<script>alert(1)</script>并暂存'],
        exp: '生成计划编号',
        detail: '已生成编号并可在列表检索命中',
        verdict: 'PASS',
        shot: shotRel,
        durationMs: 4200,
      },
      {
        id: '002',
        name: '必填校验拦截验证',
        priority: 'P0',
        type: '校验',
        pre: '已打开新增表单',
        steps: ['不填必填项直接点保存'],
        exp: '提示必填错误并阻止保存',
        detail: '实测未拦截且返回 200',
        verdict: 'SUSPECT_BUG',
        failReason: '必填校验缺失，已标 test.fixme()',
        suggestion: '请业务与研发复核表单校验规则',
      },
      {
        id: '003',
        name: '旧字段文案核对',
        priority: 'P1',
        verdict: 'FIX_CASE',
        detail: '页面已移除该字段',
        failReason: '疑似用例过时，退回修订',
      },
    ];

    const jsonPath = path.join(tmpDir, 'results_test.json');
    writeIncrementalResults(jsonPath, { summary: { runId: 'test-run' }, results }, { partial: false });
    const persisted = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    assert.equal(persisted.summary.partial, false);
    assert.equal(persisted.summary.pass, 1);
    assert.equal(persisted.summary.suspectBug, 1);
    assert.equal(persisted.summary.fixCase, 1);

    const htmlPath = path.join(tmpDir, 'report.html');
    const rep = renderReport(
      { summary: { runId: 'test-run', env: { baseURL: 'http://<internal-host>' } }, results, profile: { name: '示例业务模块' } },
      { outPath: htmlPath, evidenceBaseDir: tmpDir },
    );
    assert.equal(rep.embeddedImages, 1);
    assert.equal(rep.counts.pass, 1);
    assert.equal(rep.counts.suspectBug, 1);
    const html = fs.readFileSync(htmlPath, 'utf8');
    assert.ok(html.includes('data:image/png;base64,'));
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  });

  await runTest('web-e2e-helper: 双态微前端探测（子 iframe 与主文档 <micro-app>）与按标签锚定', async () => {
    // 形态 B：DOM 在子 iframe（sub-app-a），sub-app-b 为空
    const mainEmpty = {
      name: () => '',
      url: () => 'http://example.local/home',
      isDetached: () => false,
      evaluate: async () => 0,
    };
    const emptySub = {
      name: () => 'sub-app-b',
      url: () => 'http://example.local/app/empty',
      isDetached: () => false,
      evaluate: async () => 0,
    };
    const activeSub = {
      name: () => 'sub-app-a',
      url: () => 'http://example.local/app/plan',
      isDetached: () => false,
      evaluate: async () => 18,
    };
    const mockPageIframeMode = {
      mainFrame: () => mainEmpty,
      frames: () => [mainEmpty, emptySub, activeSub],
      frame: ({ name }) => [emptySub, activeSub].find((f) => f.name() === name) || null,
    };
    const pickedB = await resolveMicroAppFrame(mockPageIframeMode, { frameNames: ['sub-app-b', 'sub-app-a'] });
    assert.equal(pickedB, activeSub);

    // 形态 A：DOM 在主文档 <micro-app>，子 iframe 为空 JS 沙箱
    const mainWithMicroApp = {
      name: () => '',
      url: () => 'http://example.local/app/plan',
      isDetached: () => false,
      evaluate: async (_fn, sel) => (String(sel).includes('micro-app') ? 12 : 0),
    };
    const sandboxSub = {
      name: () => 'sub-app-a',
      url: () => 'about:blank',
      isDetached: () => false,
      evaluate: async () => 0,
    };
    const mockPageMicroAppMode = {
      mainFrame: () => mainWithMicroApp,
      frames: () => [mainWithMicroApp, sandboxSub],
      frame: () => sandboxSub,
    };
    const pickedA = await resolveMicroAppFrame(mockPageMicroAppMode);
    assert.equal(pickedA, mainWithMicroApp);

    // 验证 locateInputByLabel（P20 XPath 1.0 union 双路兼容，不退化为裸 getByPlaceholder('请输入')）
    let calledSelector = '';
    const mkLoc = () => ({
      filter: () => mkLoc(),
      locator: (sel) => { calledSelector = String(sel); return mkLoc(); },
      or: () => mkLoc(),
      first: () => ({ __ok: true }),
    });
    const mockScope = { locator: (sel) => { calledSelector = String(sel); return mkLoc(); } };
    const loc = locateInputByLabel(mockScope, '计划名称');
    assert.equal(loc.__ok, true);
    assert.ok(calledSelector.includes('form-item'));
    assert.ok(calledSelector.includes('following::input'));
  });

  await runTest('web-e2e-helper: robustClick 引导遮罩恢复、零硬编码登录、校验自错隔离与「更多」菜单回退', async () => {
    // 1) robustClick：首次拦截 -> 清引导 -> 重试成功
    let clickAttempt = 0;
    const mockLoc = {
      click: async () => {
        clickAttempt++;
        if (clickAttempt === 1) throw new Error('#driver-page-overlay intercepts pointer events');
      },
    };
    const mockGuidePage = {
      evaluate: async (fn, arg) => (Array.isArray(arg) && arg.includes('关闭') ? '关闭' : 1),
      waitForTimeout: async () => {},
    };
    const how = await robustClick(mockGuidePage, mockLoc);
    assert.equal(how, 'after-dismiss-guide');
    assert.equal(clickAttempt, 2);

    // 无引导遮罩时不得静默吞错
    const mockNoGuidePage = {
      evaluate: async (_fn, arg) => (Array.isArray(arg) && arg.includes('关闭') ? '' : 0),
      waitForTimeout: async () => {},
    };
    await assert.rejects(
      () => robustClick(mockNoGuidePage, { click: async () => { throw new Error('real ui bug'); } }),
      /real ui bug/,
    );

    // 2) loginApp：严禁硬编码默认密码，未传凭据必报错
    await assert.rejects(() => loginApp({}, { baseURL: 'http://example.local', username: 'tester' }), /禁止硬编码凭据/);

    // 3) readFieldValidationError：精确区分自错与他错
    const mockErrScope = {
      locator: (sel) => {
        if (sel.includes('form-item__error:visible')) {
          return { allInnerTexts: async () => ['请输入计划名称', '请选择需求单位'] };
        }
        return {
          filter: () => ({
            first: () => ({
              locator: () => ({
                first: () => ({ innerText: async () => '请输入计划名称' }),
              }),
            }),
          }),
        };
      },
    };
    const errRes = await readFieldValidationError(mockErrScope, '计划名称');
    assert.equal(errRes.selfError, '请输入计划名称');
    assert.deepEqual(errRes.otherErrors, ['请选择需求单位']);

    // 4) clickToolbarOrMoreAction：直显不存在时自动回退展开「更多」下拉
    let moreClicked = false;
    let itemClicked = false;
    const mockToolbarScope = {
      getByRole: (_role, { name }) => ({
        first: () => {
          if (String(name).includes('更')) {
            return {
              isVisible: async () => true,
              waitFor: async () => {},
              evaluate: async () => {},
              click: async () => { moreClicked = true; },
            };
          }
          return { isVisible: async () => false };
        },
      }),
      locator: () => ({
        filter: () => ({
          first: () => ({
            waitFor: async () => {},
            click: async () => { itemClicked = true; },
          }),
        }),
      }),
    };
    const mode = await clickToolbarOrMoreAction(mockToolbarScope, '列设置');
    assert.equal(mode, 'via-more');
    assert.equal(moreClicked, true);
    assert.equal(itemClicked, true);
  });

  await runTest('web-e2e-helper: P11/P11a 非标准租户异步轮询回退 & P12 纯 span 用户协议弹窗点【我已阅读】', async () => {
    // P11/P11a：标准 role=menuitem / role=option 不可见时，轮询 waitFor 自动回退精确文本定位
    let selectedTenant = false;
    const mockTenantPage = {
      getByRole: () => ({ first: () => ({ isVisible: async () => false, waitFor: async () => { throw new Error('hidden'); } }) }),
      getByText: (txt, opts) => ({
        first: () => ({
          isVisible: async () => Boolean(opts?.exact && txt === 'Demo Tenant Corp'),
          waitFor: async () => { if (!opts?.exact || txt !== 'Demo Tenant Corp') throw new Error('hidden'); },
          click: async () => { selectedTenant = true; },
        }),
      }),
      locator: () => ({ first: () => ({ waitFor: async () => { throw new Error('hidden'); } }) }),
      evaluate: async () => 0,
      waitForTimeout: async () => {},
    };
    const via = await selectTenantOption(mockTenantPage, 'Demo Tenant Corp');
    assert.equal(via, 'exact-text');
    assert.equal(selectedTenant, true);

    // P12：点击《用户协议》打开弹窗，随后精确点击【我已阅读】
    let modalOpen = false;
    let agreed = false;
    const mockAgreePage = {
      getByRole: (_role, { name }) => ({
        first: () => ({
          isVisible: async () => modalOpen && name.test('我已阅读'),
          waitFor: async () => { if (!modalOpen) throw new Error('hidden'); },
          click: async () => { agreed = true; },
        }),
      }),
      getByText: (pattern) => ({
        first: () => {
          if (pattern instanceof RegExp && pattern.test('《用户协议》')) {
            return {
              isVisible: async () => true,
              click: async () => { modalOpen = true; },
            };
          }
          return {
            isVisible: async () => false,
            waitFor: async () => { throw new Error('not needed'); },
          };
        },
      }),
      waitForTimeout: async () => {},
    };
    const agreeRes = await acceptUserAgreementIfPresent(mockAgreePage);
    assert.equal(agreeRes, 'confirmed-via-agreement-modal');
    assert.equal(modalOpen, true);
    assert.equal(agreed, true);
  });

  await runTest('web-e2e-helper: P15/P16 el-tour 清理 + 动态账号框正则 + 登录首击竞态重试', async () => {
    // P16：引导选择器必须覆盖 Element Plus el-tour 镂空层
    assert.ok(GUIDE_OVERLAY_SELECTORS.includes('.el-tour'));
    assert.ok(GUIDE_OVERLAY_SELECTORS.includes('.el-tour__hollow'));

    // P15：首次点击登录停留 /login（静默不发请求），第二次重试点击跳转 /home 成功
    let currentUrl = 'http://example.local/login';
    let submitClicks = 0;
    let filledUser = '';
    const mockLoginPage = {
      goto: async () => { currentUrl = 'http://example.local/login'; },
      url: () => currentUrl,
      waitForURL: async () => {},
      waitForTimeout: async () => {},
      evaluate: async () => 0,
      getByPlaceholder: (re) => ({
        first: () => ({
          waitFor: async () => {},
          fill: async (val) => {
            if (re.test('请输入您的账号')) filledUser = val;
          },
        }),
      }),
      getByRole: (_role, { name }) => ({
        first: () => {
          if (name instanceof RegExp && name.test('登 录')) {
            return {
              click: async () => {
                submitClicks += 1;
                if (submitClicks >= 2) currentUrl = 'http://example.local/home';
              },
            };
          }
          return { isVisible: async () => false };
        },
      }),
      getByText: () => ({ first: () => ({ isVisible: async () => false }) }),
      locator: () => ({ first: () => ({ isVisible: async () => false }) }),
    };

    const res = await loginApp(mockLoginPage, {
      baseURL: 'http://example.local',
      username: 'demo-user',
      password: 'demo-value',
      handleAgreement: false,
      submitRetries: 3,
      submitAttemptTimeoutMs: 50,
      submitRetryDelayMs: 10,
      actionTimeout: 100,
    });
    assert.equal(res.ok, true);
    assert.equal(res.attempts, 2);
    assert.equal(filledUser, 'demo-user');
    assert.equal(submitClicks, 2);
  });

  await runTest('web-e2e-helper: P13/P14/P17/P18 防空数组假绿审计 + waitForListReady + 快照去噪 + sessionStorage', async () => {
    // 1) createApiAuditor：api=0 必标 NO_API（严防 [].every() 假绿），自动过滤全局轮询噪声
    const listeners = [];
    const mockApiPage = {
      on: (_evt, fn) => listeners.push(fn),
      off: (_evt, fn) => {
        const idx = listeners.indexOf(fn);
        if (idx >= 0) listeners.splice(idx, 1);
      },
    };
    const emitRes = (url, status) => {
      for (const fn of listeners) fn({ url: () => url, status: () => status, request: () => ({ method: () => 'GET' }) });
    };

    const auditor = createApiAuditor(mockApiPage);
    // 仅收到全局噪声 503，无业务请求 -> 必为 NO_API，绝不是 ALL_2xx
    emitRes('http://example.local/api/portal/banner/display/active', 503);
    assert.equal(auditor.snapshot().status, 'NO_API');
    assert.equal(auditor.snapshot().noiseCount, 1);
    assert.equal(auditor.snapshot().businessCount, 0);

    // 收到 1 条正常业务请求 -> ALL_2xx
    emitRes('http://example.local/api/demo/resource/page?pageSize=10', 200);
    assert.equal(auditor.snapshot().status, 'ALL_2xx');
    assert.equal(auditor.snapshot().businessCount, 1);

    // 收到业务 504 -> HAS_ERROR
    emitRes('http://example.local/api/demo/department/page', 504);
    assert.equal(auditor.snapshot().status, 'HAS_ERROR');
    assert.equal(auditor.snapshot().errorCount, 1);
    auditor.dispose();
    assert.equal(listeners.length, 0);

    // 2) waitForListReady：先挂监听再 trigger，正常捕获与超时未捕获均准确
    const callOrder = [];
    const mockListPage = {
      waitForResponse: async (matcher) => {
        callOrder.push('waitForResponse');
        const fakeRes = { url: () => 'http://example.local/api/demo/department/page', status: () => 200 };
        assert.equal(matcher(fakeRes), true);
        return fakeRes;
      },
      waitForTimeout: async () => {},
      locator: () => ({ count: async () => 6 }),
    };
    const listOk = await waitForListReady(mockListPage, {
      apiPattern: /department\/page/,
      trigger: async () => { callOrder.push('trigger'); },
      settleMs: 0,
    });
    assert.deepEqual(callOrder, ['waitForResponse', 'trigger']);
    assert.equal(listOk.matched, true);
    assert.equal(listOk.responseOk, true);
    assert.equal(listOk.rowCount, 6);

    const mockTimeoutPage = {
      waitForResponse: async () => { throw new Error('Timeout'); },
      waitForTimeout: async () => {},
      locator: () => ({ count: async () => 0 }),
    };
    const listTimeout = await waitForListReady(mockTimeoutPage, { apiPattern: /department\/page/, settleMs: 0 });
    assert.equal(listTimeout.matched, false);
    assert.equal(listTimeout.responseOk, false);
    assert.equal(listTimeout.responseStatus, 0);

    // 3) filterSnapshotNoise：折叠 50 行重复 aria-live + 过滤快捷岛 + 控 150 行上限
    const noisySnap = [
      '- heading "资源列表" [ref=e1]',
      '- button "待办" [ref=e2]',
      '- button "快速发起" [ref=e3]',
      ...Array.from({ length: 50 }, (_, i) => `- status "用户通知区域" [ref=e${10 + i}]`),
      ...Array.from({ length: 180 }, (_, i) => `- row "第 ${i + 1} 行记录" [ref=e${100 + i}]`),
    ].join('\n');
    const cleaned = filterSnapshotNoise(noisySnap, { maxLines: 150, maxRepeat: 2 });
    assert.equal(cleaned.truncated, true);
    assert.ok(cleaned.droppedNoiseLines >= 50);
    assert.ok(cleaned.keptLines <= 151);
    assert.ok(!cleaned.text.includes('快速发起'));

    // 4) captureSessionStorage & injectSessionStorage
    const mockSsPage = { evaluate: async () => ({ 'tenant-token': 'demo-jwt-token' }) };
    const snapSs = await captureSessionStorage(mockSsPage);
    assert.deepEqual(snapSs, { 'tenant-token': 'demo-jwt-token' });
    let injectedPayload = null;
    await injectSessionStorage(
      { addInitScript: async (_fn, arg) => { injectedPayload = arg; } },
      snapSs,
      { origin: 'http://example.local' },
    );
    assert.deepEqual(injectedPayload, { items: [['tenant-token', 'demo-jwt-token']], targetOrigin: 'http://example.local' });
  });

  await runTest('web-e2e-helper: P19 欢迎 toast 先行识别 + 匿名租户自发现 + P21/P22 只读下拉与 toast 双通道捕获', async () => {
    // 1) resolveTenantName：零硬编码匿名拉取首项租户
    const discovered = await resolveTenantName(
      {
        request: {
          get: async () => ({
            ok: () => true,
            status: () => 200,
            json: async () => ({ data: [{ name: 'Demo Auto Tenant' }] }),
          }),
        },
      },
      'http://example.local',
    );
    assert.equal(discovered, 'Demo Auto Tenant');

    // 2) P19：欢迎 toast（「晚上好,欢迎回来！」）先行于 URL 跳转，不得误判登录失败，且正常执行 storageState 保存
    let welcomeUrl = 'http://example.local/login';
    let savedStorage = '';
    const mockWelcomePage = {
      goto: async () => { welcomeUrl = 'http://example.local/login'; },
      url: () => welcomeUrl,
      waitForURL: async (pred) => {
        welcomeUrl = 'http://example.local/home';
        if (typeof pred === 'function') assert.equal(pred(welcomeUrl), true);
      },
      waitForTimeout: async () => {},
      evaluate: async () => 0,
      context: () => ({ storageState: async ({ path: p }) => { savedStorage = p; } }),
      getByPlaceholder: () => ({ first: () => ({ waitFor: async () => {}, fill: async () => {} }) }),
      getByRole: (_role, { name }) => ({
        first: () => (name instanceof RegExp && name.test('登 录') ? { click: async () => {} } : { isVisible: async () => false }),
      }),
      getByText: () => ({ first: () => ({ isVisible: async () => false }) }),
      locator: (sel) => ({
        first: () => ({
          isVisible: async () => String(sel).includes('alert'),
          innerText: async () => '晚上好,欢迎回来！',
        }),
      }),
    };
    const storagePath = path.join(tmpDir, 'auth_p19.json');
    const loginWelcomeRes = await loginApp(mockWelcomePage, {
      baseURL: 'http://example.local',
      username: 'demo-user',
      password: 'demo-value',
      handleAgreement: false,
      saveStoragePath: storagePath,
      submitRetries: 1,
      actionTimeout: 200,
    });
    assert.equal(loginWelcomeRes.ok, true);
    assert.match(loginWelcomeRes.message, /欢迎toast/);
    assert.equal(savedStorage, storagePath);

    // 3) P21：selectReadonlyOption 点击外层 .el-select 容器并点选项
    let selectClicked = false;
    let optionClicked = false;
    const mockSelectScope = {
      locator: (sel) => {
        if (String(sel).includes('el-select-dropdown__item')) {
          return {
            filter: () => ({
              first: () => ({
                waitFor: async () => {},
                innerText: async () => '示例组织A',
                click: async () => { optionClicked = true; },
              }),
            }),
            first: () => ({
              waitFor: async () => {},
              innerText: async () => '示例组织A',
              click: async () => { optionClicked = true; },
            }),
          };
        }
        return {
          filter: () => ({
            locator: () => ({
              first: () => ({
                waitFor: async () => {},
                evaluate: async () => {},
                click: async () => { selectClicked = true; },
              }),
            }),
          }),
        };
      },
    };
    const pickedUnit = await selectReadonlyOption(mockSelectScope, '所属组织', '示例组织A');
    assert.equal(selectClicked, true);
    assert.equal(optionClicked, true);
    assert.equal(pickedUnit, '示例组织A');

    // 4) P22：installToastRecorder / clearRecordedToasts / waitForToastMatch 双通道命中
    let hookInstalled = false;
    let cleared = false;
    await installToastRecorder({ addInitScript: async () => { hookInstalled = true; } });
    assert.equal(hookInstalled, true);
    await clearRecordedToasts({ evaluate: async () => { cleared = true; } });
    assert.equal(cleared, true);
    const toastHit = await waitForToastMatch(
      {
        locator: () => ({ allTextContents: async () => [] }),
        evaluate: async () => ['保存成功'],
        waitForTimeout: async () => {},
      },
      /成功/,
      { timeoutMs: 200, intervalMs: 20 },
    );
    assert.equal(toastHit.matched, true);
    assert.equal(toastHit.message, '保存成功');
  });

  await runTest('web-e2e-helper: P18 双通道免重登全链路（保存/加载/过期判定/注入复用/失效自动回退刷新）', async () => {
    const authFile = path.join(tmpDir, '.auth', 'app-auth.json');

    // 1) saveDualAuthState + loadDualAuthState
    const mockSavePage = {
      url: () => 'http://example.local/home',
      context: () => ({
        storageState: async () => ({
          cookies: [{ name: 'token', value: 'demo-cookie', domain: 'example.local', path: '/' }],
          origins: [{ origin: 'http://example.local', localStorage: [{ name: 'tenantId', value: '1' }] }],
        }),
      }),
      evaluate: async () => ({ 'demo:token': 'demo-session', 'demo:refresh': 'demo-refresh' }),
    };
    const meta = await saveDualAuthState(mockSavePage, authFile);
    assert.equal(meta.cookieCount, 1);
    assert.equal(meta.sessionKeyCount, 2);
    assert.equal(meta.origin, 'http://example.local');

    const loaded = loadDualAuthState(authFile);
    assert.ok(loaded);
    assert.equal(loaded.storageState.cookies.length, 1);
    assert.equal(loaded.sessionStorage['demo:token'], 'demo-session');

    // 过期缓存应安全返回 null
    const expiredPath = path.join(tmpDir, '.auth', 'expired.json');
    const expiredObj = { ...loaded, savedAt: new Date(Date.now() - 10 * 3600 * 1000).toISOString() };
    fs.writeFileSync(expiredPath, JSON.stringify(expiredObj), 'utf8');
    assert.equal(loadDualAuthState(expiredPath, { maxAgeMs: 8 * 3600 * 1000 }), null);

    // 2) applyDualAuthState：验证 cookies + localStorage + sessionStorage 三路注入
    let addedCookies = 0;
    let initScripts = 0;
    const mockContext = {
      addCookies: async (cs) => { addedCookies += cs.length; },
      addInitScript: async () => { initScripts += 1; },
      storageState: async () => loaded.storageState,
    };
    await applyDualAuthState(mockContext, loaded);
    assert.equal(addedCookies, 1);
    assert.equal(initScripts, 2); // localStorage + sessionStorage

    // 3) ensureAppLoggedIn：缓存有效直接复用（跳过 loginApp，attempts=0）
    let reusedUrl = '';
    const mockReusePage = {
      goto: async (u) => { reusedUrl = u; },
      url: () => reusedUrl,
      waitForTimeout: async () => {},
      evaluate: async () => 0,
    };
    const reuseRes = await ensureAppLoggedIn(mockContext, mockReusePage, {
      baseURL: 'http://example.local',
      authFile,
      verifySettleMs: 0,
    });
    assert.equal(reuseRes.ok, true);
    assert.equal(reuseRes.mode, 'reused-dual-auth');
    assert.equal(reuseRes.attempts, 0);

    // 4) ensureAppLoggedIn：缓存被服务端踢回 /login → 自动回退重新登录并刷新 authFile
    let fallbackUrl = '';
    const mockFallbackPage = {
      goto: async (u) => {
        fallbackUrl = String(u).includes('/home') ? 'http://example.local/login' : 'http://example.local/login';
      },
      url: () => fallbackUrl,
      waitForURL: async () => {},
      waitForTimeout: async () => {},
      evaluate: async (fn) => {
        if (String(fn).includes('sessionStorage')) return { 'demo:token': 'fresh-session-token' };
        return 0;
      },
      context: () => mockContext,
      getByPlaceholder: () => ({ first: () => ({ waitFor: async () => {}, fill: async () => {} }) }),
      getByRole: (_role, { name }) => ({
        first: () =>
          name instanceof RegExp && name.test('登 录')
            ? { click: async () => { fallbackUrl = 'http://example.local/home'; } }
            : { isVisible: async () => false },
      }),
      getByText: () => ({ first: () => ({ isVisible: async () => false }) }),
      locator: () => ({ first: () => ({ isVisible: async () => false }) }),
    };
    const fallbackRes = await ensureAppLoggedIn(mockContext, mockFallbackPage, {
      baseURL: 'http://example.local',
      username: 'demo-user',
      password: 'demo-value',
      authFile,
      handleAgreement: false,
      autoDiscoverTenant: false,
      verifySettleMs: 0,
      submitRetries: 1,
      actionTimeout: 200,
    });
    assert.equal(fallbackRes.ok, true);
    assert.equal(fallbackRes.mode, 'fresh-login-saved');
    const refreshed = loadDualAuthState(authFile);
    assert.equal(refreshed.sessionStorage['demo:token'], 'fresh-session-token');
  });

  await runTest('web-e2e-helper (A2/A3 提速): dismissDriverGuide O(1) 无遮罩短路 + navigateToModuleRoute readyButtonRe 放行', async () => {
    // 1) A2：无引导遮罩时仅执行 1 次 O(1) querySelector 探测即返回，彻底跳过全文档扫描
    let evalCalls = 0;
    const cleanPage = {
      evaluate: async () => {
        evalCalls += 1;
        return false;
      },
    };
    const rClean = await dismissDriverGuide(cleanPage);
    assert.deepEqual(rClean, { closed: '', removed: 0 });
    assert.equal(evalCalls, 1, '无引导遮罩时应 O(1) 短路，仅触发 1 次 evaluate');

    // 2) A3：navigateToModuleRoute 命中 readyButtonRe 立即放行，不触发固定 waitForTimeout 死等
    let sleptMs = 0;
    let navUrl = '';
    const fastNavPage = {
      goto: async (u) => { navUrl = u; },
      url: () => navUrl,
      waitForTimeout: async (ms) => { sleptMs += ms; },
      evaluate: async () => false,
      getByRole: (_role, { name }) => ({
        first: () => ({
          waitFor: async () => {
            assert.ok(name instanceof RegExp && name.test('查询'));
          },
        }),
      }),
    };
    await navigateToModuleRoute(fastNavPage, 'http://example.local', '/list', { readyButtonRe: /查\s*询/ });
    assert.equal(sleptMs, 0, '命中 readyButtonRe 后不应再执行固定 waitForTimeout');

    // 3) A3：未传 readyButtonRe 时默认 settleMs 已压降至 300ms（不再是 1500ms）
    let defaultSleepMs = 0;
    const defaultNavPage = {
      goto: async (u) => { navUrl = u; },
      url: () => navUrl,
      waitForTimeout: async (ms) => { defaultSleepMs += ms; },
      evaluate: async () => false,
    };
    await navigateToModuleRoute(defaultNavPage, 'http://example.local', '/list');
    assert.equal(defaultSleepMs, 300);
  });

  await runTest('security: 全目录高危凭据与内部业务标识脱敏红线扫描', () => {
    const examplesDir = path.join(KIT_ROOT, 'examples');
    const exampleFiles = fs.existsSync(examplesDir)
      ? fs
          .readdirSync(examplesDir)
          .map((f) => path.join(examplesDir, f))
          .filter((p) => fs.statSync(p).isFile())
      : [];
    const filesToScan = [
      path.join(KIT_ROOT, 'README.md'),
      path.join(KIT_ROOT, 'package.json'),
      ...fs.readdirSync(path.join(KIT_ROOT, 'src')).map((f) => path.join(KIT_ROOT, 'src', f)),
      ...exampleFiles,
    ];
    const forbidden = [
      { label: '内网/真实域名 URL', re: /https?:\/\/(?!127\.0\.0\.1|localhost|example\.local|<internal-host>|<internal-llm-gateway>|github\.com)[^\s'"`>]+/i },
      { label: '内网私有 IP', re: /\b(?:10\.\d+\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|192\.168\.\d+\.\d+)\b/ },
      { label: '本机绝对用户目录', re: /C:\\Users\\|\/home\/[a-z0-9._-]+\//i },
      { label: '硬编码明文密码/Basic认证', re: /(?:password\s*[:=]\s*['"][^'"]+['"]|Authorization:\s*Basic\s+[A-Za-z0-9+/=]{8,})/i },
      { label: '滑块自动求解逻辑', re: new RegExp(['solve' + 'Slide', 'compute' + 'GapX', 'AJ-' + 'Captcha'].join('|'), 'i') },
      { label: '未泛化内部业务标识', re: new RegExp(['ne' + 'xp', 'build' + 'item', 'resource/' + 'item', 'mat' + 'Warehouse', 'mat' + 'Department', 'zhlx-' + 'ui', 'zhlx-' + 'llm', '推送B' + 'IP', 'lx-' + 'search-filter', 'lx-' + 'detail-header'].join('|'), 'i') },
    ];
    for (const file of filesToScan) {
      const text = fs.readFileSync(file, 'utf8');
      for (const rule of forbidden) {
        assert.equal(rule.re.test(text), false, `敏感内容命中 [${rule.label}]: ${path.relative(KIT_ROOT, file)}`);
      }
    }
  });

  console.log(`\n全部通过：${passed}/${passed}`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
