#!/usr/bin/env node
/**
 * poc-framework 离线单元测试与脱敏红线扫描（零网络、零浏览器、零第三方依赖）
 * 运行方式（Node 22.18+ / 24+）：node poc-framework/test/selftest.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MicroAppDriver,
  ActionDispatchedError,
  isActionMayHaveCommittedError,
} from '../core/micro-app-driver.ts';
import {
  levenshteinDistance,
  extractFailedTargetQuery,
  rankLocatorCandidates,
  isLocatorRelatedFailure,
} from '../core/locator-diagnostics.ts';
import { DialogGuard } from '../core/dialog-guard.ts';
import {
  FaultInjector,
  FaultRuleValidationError,
  validateSingleVariableFaultRule,
  applyJsonFaultMutation,
} from '../core/fault-injector.ts';
import {
  HybridSession,
  PassiveHeaderSniffer,
  maskSecretFingerprint,
  normalizeTokenValue,
  extractBrowserAuth,
  buildAuthHeaders,
} from '../core/hybrid-api.ts';
import {
  SeedLedger,
  parseCurlToSeedSpec,
  extractApiStepsFromHar,
  analyzeHarCorrelations,
} from '../core/seed-ledger.ts';
import { VisualFallbackAdapter } from '../core/visual-fallback.ts';
import {
  resolveCdpTargetPage,
  ensureLocalNoProxy,
  ensureNoProxyHosts,
  extractNoProxyHost,
} from '../core/cdp-helper.ts';
import {
  ElementPlusAdapter,
  buildSelectCandidates,
  buildStandaloneInputByLabelLocator,
  buildCheckboxOrRadioCandidates,
  isPageOrFrame,
  relativeRoot,
} from '../components/element-plus.ts';
import { BaseMicroPage } from '../pages/base-micro-page.ts';
import {
  TimingPanelReporter,
  classifyStepPhase,
  extractStepTimings,
  buildTimingReport,
  formatConsoleTimingSummary,
  renderTimingPanelHtml,
} from '../core/timing-reporter.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const POC_ROOT = path.resolve(HERE, '..');

let passed = 0;
const runTest = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  passed++;
  console.log(`  [PASS] ${name}`);
};

console.log('=== poc-framework 离线自检 ===');

await runTest('MicroAppDriver.safeClick: 原生点击 + 引导遮罩恢复 + 跨 Realm 坐标兜底 + disabled 拒绝盲点', async () => {
  const normalPage: any = {
    evaluate: async () => 0,
    waitForTimeout: async () => {},
    mouse: { click: async () => {} },
  };
  const driver1 = new MicroAppDriver(normalPage);
  const res1 = await driver1.safeClick({
    waitFor: async () => {},
    isDisabled: async () => false,
    evaluate: async () => {},
    click: async () => {},
  } as any);
  assert.equal(res1.strategy, 'native');

  await assert.rejects(
    () =>
      driver1.safeClick({
        waitFor: async () => {},
        isDisabled: async () => true,
        click: async () => {},
      } as any),
    /disabled/,
  );

  let guideAttempts = 0;
  const guidePage: any = {
    evaluate: async (_fn: any, arg: any) => (Array.isArray(arg) && arg.includes('关闭') ? '关闭' : 1),
    waitForTimeout: async () => {},
    mouse: { click: async () => {} },
  };
  const driver2 = new MicroAppDriver(guidePage);
  const res2 = await driver2.safeClick({
    waitFor: async () => {},
    isDisabled: async () => false,
    evaluate: async () => {},
    click: async () => {
      guideAttempts++;
      if (guideAttempts === 1) throw new Error('#driver-page-overlay intercepts pointer events');
    },
  } as any);
  assert.equal(res2.strategy, 'after-dismiss-guide');
  assert.equal(guideAttempts, 2);

  let mouseClicked: [number, number] | null = null;
  const realmPage: any = {
    evaluate: async (_fn: any, arg: any) => (Array.isArray(arg) && arg.includes('关闭') ? '' : 0),
    waitForTimeout: async () => {},
    mouse: {
      click: async (x: number, y: number) => {
        mouseClicked = [x, y];
      },
    },
  };
  const driver3 = new MicroAppDriver(realmPage);
  const res3 = await driver3.safeClick({
    waitFor: async () => {},
    isDisabled: async () => false,
    evaluate: async () => {},
    scrollIntoViewIfNeeded: async () => {},
    boundingBox: async () => ({ x: 100, y: 200, width: 80, height: 40 }),
    click: async () => {
      throw new Error('target_covered cross-realm mismatch');
    },
  } as any);
  assert.equal(res3.strategy, 'coordinate-fallback');
  assert.deepEqual(mouseClicked, [140, 220]);
});

await runTest('MicroAppDriver.safeFill: ASCII 真按键 + 中文同 Realm iframe 注入 + 中文 IME 合成兜底 + 回读校验', async () => {
  const keysPressed: string[] = [];
  let currentVal = '';
  const mockPage: any = {
    keyboard: {
      press: async (k: string) => {
        keysPressed.push(k);
        if (k === 'Backspace') currentVal = '';
      },
    },
    evaluate: async () => 0,
    waitForTimeout: async () => {},
  };
  const driver = new MicroAppDriver(mockPage);

  const asciiLoc: any = {
    waitFor: async () => {},
    isDisabled: async () => false,
    evaluate: async () => {},
    click: async () => {},
    pressSequentially: async (txt: string) => {
      currentVal = txt;
    },
    blur: async () => {},
    inputValue: async () => currentVal,
  };
  const rAscii = await driver.safeFill(asciiLoc, 'AUTO_POC_001');
  assert.equal(rAscii.strategy, 'press-sequentially');
  assert.equal(rAscii.verified, true);
  assert.ok(keysPressed.includes('ControlOrMeta+A'));

  let zhVal = '';
  const iframeLoc: any = {
    waitFor: async () => {},
    isDisabled: async () => false,
    click: async () => {},
    evaluate: async (_fn: any, arg: any) => {
      if (arg && typeof arg === 'object' && 'iframeSel' in arg) {
        zhVal = arg.val;
        return true;
      }
      return undefined;
    },
    blur: async () => {},
    inputValue: async () => zhVal,
  };
  const rIframe = await driver.safeFill(iframeLoc, '自动化测试中文', {
    subAppIframeSelector: 'iframe[name^="micro-app"]',
  });
  assert.equal(rIframe.strategy, 'iframe-realm');
  assert.equal(rIframe.value, '自动化测试中文');

  let imeVal = '';
  const imeLoc: any = {
    waitFor: async () => {},
    isDisabled: async () => false,
    click: async () => {},
    evaluate: async (_fn: any, arg: any) => {
      if (arg && typeof arg === 'object' && 'iframeSel' in arg) return false;
      if (typeof arg === 'string') imeVal = arg;
      return undefined;
    },
    blur: async () => {},
    inputValue: async () => imeVal,
  };
  const rIme = await driver.safeFill(imeLoc, '中文合成态输入');
  assert.equal(rIme.strategy, 'ime-composition');
  assert.equal(rIme.value, '中文合成态输入');

  const brokenLoc: any = {
    ...asciiLoc,
    pressSequentially: async () => {},
    inputValue: async () => '',
  };
  await assert.rejects(() => driver.safeFill(brokenLoc, 'EXPECT_FAIL'), /回读校验失败/);
});

await runTest('MicroAppDriver.clickAndWaitApi: 先监听后点击顺序校验 + 2xx 捕获 + NO_API 超时拦截', async () => {
  const order: string[] = [];
  const okPage: any = {
    waitForResponse: async (matcher: any) => {
      order.push('waitForResponse');
      const fakeRes = {
        url: () => 'http://example.local/api/demo/resource',
        status: () => 201,
        request: () => ({ method: () => 'POST' }),
      };
      assert.equal(matcher(fakeRes), true);
      return fakeRes;
    },
    evaluate: async () => 0,
  };
  const btnLoc: any = {
    waitFor: async () => {},
    isDisabled: async () => false,
    evaluate: async () => {},
    click: async () => {
      order.push('click');
    },
  };
  const driver = new MicroAppDriver(okPage);
  const res = await driver.clickAndWaitApi(btnLoc, /\/api\/demo\/resource/, { methods: ['POST'] });
  assert.deepEqual(order, ['waitForResponse', 'click']);
  assert.equal(res.matched, true);
  assert.equal(res.ok, true);
  assert.equal(res.status, 201);

  const missDriver = new MicroAppDriver({
    waitForResponse: async () => {
      throw new Error('Timeout');
    },
    evaluate: async () => 0,
  } as any);
  await assert.rejects(() => missDriver.clickAndWaitApi(btnLoc, /\/api\/missing/), /NO_API/);
});

await runTest('HybridSession: sessionStorage 优先提取 token + Cookie 同步 + safeDeleteAutoRecord 硬护栏', async () => {
  assert.equal(normalizeTokenValue('"demo-quoted-jwt"'), 'demo-quoted-jwt');
  assert.equal(normalizeTokenValue('{"access_token":"nested-jwt"}'), 'nested-jwt');

  const mockPage: any = {
    url: () => 'http://example.local/app/home',
    evaluate: async () => ({ raw: '"session-jwt-123"', source: 'sessionStorage:app:token' }),
    context: () => ({
      cookies: async () => [{ name: 'JSESSIONID', value: 'abc' }],
    }),
  };

  const auth = await extractBrowserAuth(mockPage);
  assert.equal(auth.token, 'session-jwt-123');
  assert.equal(auth.tokenSource, 'sessionStorage:app:token');
  assert.equal(auth.cookieHeader, 'JSESSIONID=abc');

  const headers = buildAuthHeaders(auth);
  assert.equal(headers.Authorization, 'Bearer session-jwt-123');
  assert.equal(headers.Cookie, 'JSESSIONID=abc');

  let capturedInitOpts: any = null;
  let deletedEndpoint = '';
  const mockFactory = {
    newContext: async (opts: any) => {
      capturedInitOpts = opts;
      return {
        get: async (ep: string) => ({
          ok: () => true,
          status: () => 200,
          url: () => `http://example.local${ep}`,
          text: async () => '{"code":0,"data":{"user":"tester"}}',
        }),
        post: async () => ({ ok: () => true, status: () => 200, url: () => '', text: async () => '{}' }),
        put: async () => ({ ok: () => true, status: () => 200, url: () => '', text: async () => '{}' }),
        delete: async (ep: string) => {
          deletedEndpoint = ep;
          return { ok: () => true, status: () => 200, url: () => `http://example.local${ep}`, text: async () => '{"ok":true}' };
        },
        dispose: async () => {},
      } as any;
    },
  };

  const session = new HybridSession(mockPage, mockFactory);
  const res = await session.getJson<{ code: number }>('/api/user/current');
  assert.equal(res.ok, true);
  assert.equal(res.data?.code, 0);
  assert.equal(capturedInitOpts.extraHTTPHeaders.Authorization, 'Bearer session-jwt-123');
  assert.equal(session.getAuthSummary().tokenSource, 'sessionStorage:app:token');

  await assert.rejects(() => session.safeDeleteAutoRecord('/api/demo/1', '真实业务记录'), /安全拦截/);
  const delRes = await session.safeDeleteAutoRecord('/api/demo/99', 'AUTO_WB_20261212');
  assert.equal(delRes.ok, true);
  assert.equal(deletedEndpoint, '/api/demo/99');
  await session.dispose();
});

await runTest('CDP Helper: 精准路由标签页匹配 + ensureLocalNoProxy 防代理劫持 127.0.0.1', async () => {
  const blank = { url: () => 'about:blank' };
  const other = { url: () => 'http://example.local/home' };
  const target = { url: () => 'http://example.local/app/demo/resource/list' };
  const mockBrowser: any = {
    contexts: () => [{ pages: () => [blank, other, target], newPage: async () => blank }],
  };

  const hit1 = await resolveCdpTargetPage(mockBrowser, { targetRoute: '/app/demo/resource/list' });
  assert.equal(hit1.page, target);
  assert.equal(hit1.matchedBy, 'target-route');

  const hit2 = await resolveCdpTargetPage(mockBrowser);
  assert.equal(hit2.page, other);
  assert.equal(hit2.matchedBy, 'first-http-page');

  const envStub: Record<string, string | undefined> = {
    NO_PROXY: '.corp.local',
    APP_NO_PROXY_DOMAINS: '.intranet.example,100.64.0.10',
  };
  assert.equal(ensureLocalNoProxy('http://127.0.0.1:9222', envStub), true);
  assert.ok(envStub.NO_PROXY?.includes('127.0.0.1'));
  assert.ok(envStub.NO_PROXY?.includes('localhost'));
  assert.ok(envStub.NO_PROXY?.includes('.corp.local'));
  assert.equal(ensureLocalNoProxy('http://remote.example:9222', envStub), false);

  assert.equal(extractNoProxyHost('https://portal.demo.local:8443/app'), 'portal.demo.local');
  const ensured = ensureNoProxyHosts(['https://portal.demo.local:8443/app', 'http://127.0.0.1:9222'], envStub);
  assert.ok(ensured.includes('portal.demo.local'));
  assert.ok(ensured.includes('.intranet.example'));
  assert.ok(ensured.includes('100.64.0.10'));
  assert.ok(envStub.no_proxy?.includes('portal.demo.local'));
});

await runTest('ElementPlusAdapter (缺陷 1 回归): 子 Frame（含 .page() 方法）严禁跨 frame 跳主文档 + 同 frame Teleport 命中', async () => {
  const mainPage: any = {
    url: () => 'http://example.local/home',
    mainFrame: () => ({}),
    evaluate: async () => 0,
    waitForTimeout: async () => {},
    locator: () => ({
      filter: () => ({ first: () => ({ isVisible: async () => false }) }),
      first: () => ({ isVisible: async () => false }),
    }),
  };

  let containerClicked = false;
  let optionClicked = false;
  let popperOpen = false;
  // 真实 Playwright 子 Frame 同时拥有 url() / parentFrame() 与 page()（返回主文档 Page）
  const subFrame: any = {
    url: () => 'http://example.local/sub/list',
    parentFrame: () => ({}),
    page: () => mainPage,
    locator: (sel: string) => {
      if (sel.includes('form-item')) {
        return {
          first: () => ({
            isVisible: async () => true,
            waitFor: async () => {},
            isDisabled: async () => false,
            evaluate: async () => {},
            click: async () => {
              containerClicked = true;
              popperOpen = true;
            },
          }),
        };
      }
      if (sel.includes('el-select-dropdown__item')) {
        return {
          filter: () => ({
            first: () => ({
              isVisible: async () => popperOpen,
              waitFor: async () => {},
              isDisabled: async () => false,
              evaluate: async () => {},
              innerText: async () => '子Frame选项A',
              click: async () => {
                optionClicked = true;
                popperOpen = false;
              },
            }),
          }),
          first: () => ({ isVisible: async () => popperOpen }),
        };
      }
      return { first: () => ({ isVisible: async () => false }) };
    },
  };

  assert.equal(isPageOrFrame(subFrame), true);
  assert.equal(relativeRoot(subFrame, mainPage), subFrame);

  // Locator（无 url/parentFrame/mainFrame）才应返回 scope.page()
  const mockLocator: any = { page: () => mainPage, locator: () => ({}) };
  assert.equal(isPageOrFrame(mockLocator), false);
  assert.equal(relativeRoot(mockLocator, mainPage), mainPage);

  const ep = new ElementPlusAdapter(mainPage);
  const res = await ep.selectOption(subFrame, '所属组织', '子Frame选项A');
  assert.equal(containerClicked, true);
  assert.equal(optionClicked, true);
  assert.equal(res.pickedText, '子Frame选项A');
  assert.equal(res.matchedBy, 'form-item');
  assert.equal(res.fallbackWarning, false);
  assert.equal(res.popperScope, 'same-frame');
  assert.equal(res.popperDiagnostics.scopeType, 'frame');
  assert.ok(res.popperDiagnostics.sameFrameVisible >= 1);
  assert.equal(res.popperClosed, true);
});

await runTest('ElementPlusAdapter (缺陷 2 回归): 列表页 0 个 .el-form-item 时自动回退紧邻兄弟 label-sibling 并标记 fallbackWarning', async () => {
  let popperOpen = false;
  const mockPage: any = {
    url: () => 'http://example.local/app/list',
    mainFrame: () => ({}),
    evaluate: async () => 0,
    waitForTimeout: async () => {},
    locator: (sel: string) => {
      if (sel.includes('form-item') || sel.includes('/ancestor::*[')) {
        return { first: () => ({ isVisible: async () => false }) };
      }
      if (sel.includes('/following-sibling::*[1]')) {
        return {
          first: () => ({
            isVisible: async () => true,
            waitFor: async () => {},
            isDisabled: async () => false,
            evaluate: async () => {},
            click: async () => {
              popperOpen = true;
            },
          }),
        };
      }
      if (sel.includes('el-select-dropdown__item')) {
        return {
          filter: () => ({
            first: () => ({
              isVisible: async () => popperOpen,
              waitFor: async () => {},
              isDisabled: async () => false,
              evaluate: async () => {},
              innerText: async () => '列表筛选项1',
              click: async () => {
                popperOpen = false;
              },
            }),
          }),
          first: () => ({ isVisible: async () => popperOpen }),
        };
      }
      return { first: () => ({ isVisible: async () => false }) };
    },
  };

  const ep = new ElementPlusAdapter(mockPage);
  const res = await ep.selectOption(mockPage, '资源类型', '列表筛选项1');
  assert.equal(res.matchedBy, 'label-sibling');
  assert.equal(res.fallbackWarning, true);
  assert.equal(res.popperDiagnostics.scopeType, 'page');
  assert.equal(res.pickedText, '列表筛选项1');
  assert.equal(res.popperClosed, true);
});

await runTest('ElementPlusAdapter (缺陷 4 防假绿回归): 严禁全局 following:: 误命中分页器 + 限制跨字段容器 + 识别纯文本输入', async () => {
  const capturedSelectors: string[] = [];
  const recorderScope: any = {
    locator: (sel: string) => {
      capturedSelectors.push(sel);
      return { first: () => ({ isVisible: async () => false }) };
    },
  };

  // 1) 校验所有带标签候选均排除 el-pagination 且不使用无边界 following::
  const cands = buildSelectCandidates(recorderScope, '所属单位');
  assert.deepEqual(
    cands.map((c) => c.via),
    ['form-item', 'label-ancestor', 'label-sibling'],
  );
  for (const sel of capturedSelectors) {
    assert.ok(sel.includes('el-pagination'), `候选 XPath 必须硬排除分页器 el-pagination: ${sel}`);
    assert.equal(/\/following::/.test(sel), false, `禁止使用无边界全局 following:: 轴: ${sel}`);
  }
  const siblingSel = capturedSelectors[2];
  assert.ok(siblingSel.includes('/following-sibling::*[1]'), 'label-sibling 必须收紧为紧邻兄弟轴 following-sibling::*[1]');
  const ancestorSel = capturedSelectors[1];
  assert.ok(ancestorSel.includes('position()<=2'), 'label-ancestor 必须收紧祖先深度至 2 层以内');
  assert.ok(ancestorSel.includes('count('), 'label-ancestor 必须限制单字段容器防止跨字段错配');

  // 2) strictFormItem 仅输出 form-item，不启用降级回退链
  const strictCands = buildSelectCandidates(recorderScope, '所属单位', { strictFormItem: true });
  assert.deepEqual(
    strictCands.map((c) => c.via),
    ['form-item'],
  );

  // 3) 空标签 first-select 也必须硬排除分页器
  capturedSelectors.length = 0;
  buildSelectCandidates(recorderScope, '');
  assert.equal(capturedSelectors.length, 1);
  assert.ok(capturedSelectors[0].includes('el-pagination'), 'first-select 同样必须排除 el-pagination');

  // 4) 当标签在列表页实际绑定 .el-input（无同容器 .el-select）时：probe 返回 input-not-select，selectOption 必须报错而非假绿
  const inputOnlyPage: any = {
    url: () => 'http://example.local/app/list',
    mainFrame: () => ({}),
    frames: () => [],
    evaluate: async () => 0,
    waitForTimeout: async () => {},
    locator: (sel: string) => {
      const isInputProbe = sel.includes(' | ') && sel.includes('el-input');
      return {
        first: () => ({
          isVisible: async () => isInputProbe,
        }),
      };
    },
  };
  const ep = new ElementPlusAdapter(inputOnlyPage);
  const probe = await ep.probeSelectContainer(inputOnlyPage, '所属单位');
  assert.equal(probe.found, false);
  assert.equal(probe.detectedKind, 'input-not-select');

  const inputProbeLoc = buildStandaloneInputByLabelLocator(inputOnlyPage, '所属单位');
  assert.equal(await inputProbeLoc.isVisible(), true);

  await assert.rejects(
    () => ep.selectOption(inputOnlyPage, '所属单位', '', { timeout: 50 }),
    /未找到可见的非分页器 \.el-select 容器.*文本输入框/,
  );

  const pageObj = new BaseMicroPage(inputOnlyPage, undefined, ep);
  const pageProbe = await pageObj.probeSelect(inputOnlyPage, '所属单位', { timeoutMs: 200 });
  assert.equal(pageProbe.found, false);
  assert.equal(pageProbe.detectedKind, 'input-not-select');
});

await runTest('BaseMicroPage (缺陷 3 回归): 主文档外壳先出现、子 Frame 延迟挂载【查询】按钮时自动切换作用域无抖动', async () => {
  let pollTicks = 0;
  let subQueryClicked = false;

  const mainFrame: any = {
    name: () => '',
    url: () => 'http://example.local/app/list',
    isDetached: () => false,
    evaluate: async () => 1,
    getByRole: () => ({ first: () => ({ isVisible: async () => false }) }),
    locator: () => ({ count: async () => 0 }),
  };
  const delayedSubFrame: any = {
    name: () => 'sub-app-a',
    url: () => 'http://example.local/sub/list',
    isDetached: () => false,
    evaluate: async () => (pollTicks >= 2 ? 12 : 0),
    getByRole: () => ({
      first: () => ({
        isVisible: async () => pollTicks >= 2,
        waitFor: async () => {},
        isDisabled: async () => false,
        evaluate: async () => {},
        click: async () => {
          subQueryClicked = true;
        },
      }),
    }),
    locator: () => ({ count: async () => 3 }),
  };

  const mockPage: any = {
    mainFrame: () => mainFrame,
    frames: () => [mainFrame, delayedSubFrame],
    frame: ({ name }: { name: string }) => (name === 'sub-app-a' ? delayedSubFrame : null),
    waitForTimeout: async () => {
      pollTicks += 1;
    },
    evaluate: async () => 0,
    waitForResponse: async () => ({ url: () => 'http://example.local/api/demo/page', status: () => 200 }),
  };

  const pageObj = new BaseMicroPage(mockPage);
  const res = await pageObj.searchList(mainFrame, {}, /\/api\/demo\/page/, { timeout: 3000, settleMs: 0 });
  assert.equal(subQueryClicked, true);
  assert.equal(res.matched, true);
  assert.equal(res.responseOk, true);
  assert.equal(res.rowCount, 3);
});

await runTest('BaseMicroPage: subAppName keep-alive 作用域隔离 + 高危动作拦截 + 0 请求 SUSPECT_BUG 检测', async () => {
  const scopedLocator = { __scoped: 'sub-app-demo', count: async () => 1 };
  const mockPage: any = {
    evaluate: async (fn: any) => (String(fn).includes('__WB_MSGS__') ? [] : 0),
    waitForTimeout: async () => {},
    locator: (sel: string) => {
      if (sel === 'micro-app[name="sub-app-demo"]') return { first: () => scopedLocator };
      return { allTextContents: async () => [] };
    },
    waitForResponse: async () => {
      throw new Error('Timeout');
    },
  };
  const pageObj = new BaseMicroPage(mockPage, undefined, undefined, { subAppName: 'sub-app-demo' });

  const resolved: any = await pageObj.resolveScope();
  assert.equal(resolved.__scoped, 'sub-app-demo');

  await assert.rejects(() => pageObj.clickButton(mockPage, '提交'), /安全拦截/);
  await assert.rejects(() => pageObj.clickButton(mockPage, '删除'), /安全拦截/);

  const mockFormScope: any = {
    getByRole: () => ({
      first: () => ({
        waitFor: async () => {},
        isDisabled: async () => false,
        evaluate: async () => {},
        click: async () => {},
      }),
    }),
  };
  const draftRes = await pageObj.saveDraft(mockFormScope, /\/api\/demo\/save/, {
    timeout: 50,
    toastTimeoutMs: 60,
  });
  assert.equal(draftRes.saved, false);
  assert.equal(draftRes.suspectBug, true);
});

await runTest('HybridSession (阶段 1.5 四通道嗅探): page.on(request) 补盲内存态 Token + 自定义租户头 + 脱敏指纹 + 释放解绑', async () => {
  const fp = maskSecretFingerprint('secret-in-memory-jwt-999');
  assert.match(fp, /^len=24,sha256:[a-f0-9]{8}$/);
  assert.equal(fp.includes('secret-in-memory'), false);
  assert.equal(maskSecretFingerprint(''), 'none');

  let requestHandler: ((req: any) => void) | null = null;
  let offCalled = false;
  const memoryOnlyPage: any = {
    url: () => 'http://example.local/app/dashboard',
    evaluate: async () => ({ raw: '', source: 'none' }),
    context: () => ({ cookies: async () => [] }),
    on: (ev: string, fn: any) => {
      if (ev === 'request') requestHandler = fn;
    },
    off: (ev: string, fn: any) => {
      if (ev === 'request' && fn === requestHandler) offCalled = true;
    },
  };

  let capturedHeaders: Record<string, string> = {};
  const mockFactory = {
    newContext: async (opts: any) => {
      capturedHeaders = opts.extraHTTPHeaders || {};
      return {
        get: async () => ({ ok: () => true, status: () => 200, url: () => '', text: async () => '{}' }),
        post: async () => ({ ok: () => true, status: () => 200, url: () => '', text: async () => '{}' }),
        put: async () => ({ ok: () => true, status: () => 200, url: () => '', text: async () => '{}' }),
        delete: async () => ({ ok: () => true, status: () => 200, url: () => '', text: async () => '{}' }),
        dispose: async () => {},
      } as any;
    },
  };

  const session = new HybridSession(memoryOnlyPage, mockFactory);
  assert.ok(requestHandler, '构造 HybridSession 时应自动挂载 page.on(request)');

  // 静态图片请求应被忽略
  (requestHandler as any)({
    url: () => 'http://example.local/assets/logo.png',
    resourceType: () => 'image',
    headers: () => ({ authorization: 'Bearer wrong-static-token' }),
  });

  // OAuth2 登录换票阶段的 Basic 凭据必须忽略，严禁覆盖真实用户 Bearer Token
  (requestHandler as any)({
    url: () => 'http://example.local/api/auth/oauth2/token',
    resourceType: () => 'xhr',
    headers: () => ({ authorization: 'Basic Y2xpZW50OnNlY3JldA==' }),
  });
  assert.equal(Boolean((await session.refreshAuth()).token), false);

  // 业务 XHR 携带仅驻留内存的 Bearer Token 与 tenant-id / x-org-id
  (requestHandler as any)({
    url: () => 'http://example.local/api/demo/list',
    resourceType: () => 'xhr',
    headers: () => ({
      authorization: 'Bearer mem-pinia-token-888',
      'tenant-id': 'tenant-demo-01',
      'x-org-id': 'org-09',
    }),
  });

  // 即使 sessionStorage 同时存在非 API 的前端 UI token，真流量捕获到的 authorization 必须优先胜出
  const dualSourcePage: any = {
    ...memoryOnlyPage,
    evaluate: async () => ({ raw: '"ui-non-api-wrapper-token"', source: 'sessionStorage:ui:token' }),
  };
  const preSniffer = new PassiveHeaderSniffer(dualSourcePage);
  preSniffer.ingestHeaders(
    { authorization: 'Bearer real-gateway-uuid-777', 'tenant-id': '1' },
    'http://example.local/api/user/info',
  );
  const preAuth = await extractBrowserAuth(dualSourcePage, {}, preSniffer.snapshot());
  assert.equal(preAuth.token, 'real-gateway-uuid-777');
  assert.equal(preAuth.tokenSource, 'request-header:authorization');
  assert.equal(preAuth.extraCapturedHeaders['tenant-id'], '1');

  const auth = await session.refreshAuth();
  assert.equal(auth.token, 'mem-pinia-token-888');
  assert.equal(auth.tokenSource, 'request-header:authorization');
  assert.equal(capturedHeaders.Authorization, 'Bearer mem-pinia-token-888');
  assert.equal(capturedHeaders['tenant-id'], 'tenant-demo-01');
  assert.equal(capturedHeaders['x-org-id'], 'org-09');

  const summary = session.getAuthSummary();
  assert.equal(summary.hasToken, true);
  assert.equal(summary.passiveCaptureCount, 1);
  assert.ok(summary.capturedHeaderNames.includes('tenant-id'));
  assert.equal(summary.tokenFingerprint.includes('mem-pinia-token'), false);

  const sniffer = new PassiveHeaderSniffer(memoryOnlyPage);
  sniffer.ingestHeaders({ 'X-Token': 'direct-x-token', 'X-Tenant-Id': 't2' }, 'http://example.local/api/a');
  assert.equal(sniffer.snapshot().token, 'direct-x-token');

  await session.dispose();
  assert.equal(offCalled, true, 'dispose() 必须解绑 page.off(request) 防止监听泄漏');
});

await runTest('ElementPlusAdapter (缺陷 6 回归): 300ms 退场动画轮询收起 + 真卡死仍返回 false 绝不假绿', async () => {
  // 1) 模拟 3 次轮询（~300ms 过渡动画）后才收起的弹层
  let ticks = 0;
  let clicked = false;
  const animPage: any = {
    url: () => 'http://example.local/app/create',
    mainFrame: () => ({}),
    evaluate: async () => 0,
    waitForTimeout: async () => {
      ticks += 1;
    },
    locator: (sel: string) => {
      if (sel.includes('form-item')) {
        return {
          first: () => ({
            isVisible: async () => true,
            waitFor: async () => {},
            isDisabled: async () => false,
            evaluate: async () => {},
            click: async () => {},
          }),
        };
      }
      if (sel.includes('el-select-dropdown__item')) {
        const isOpen = () => !clicked || ticks < 3;
        return {
          filter: () => ({
            first: () => ({
              isVisible: async () => isOpen(),
              waitFor: async () => {},
              isDisabled: async () => false,
              evaluate: async () => ({ hidden: !isOpen(), ariaHiddenResidue: false }),
              innerText: async () => '延迟动画选项',
              click: async () => {
                clicked = true;
              },
            }),
          }),
          first: () => ({ isVisible: async () => isOpen() }),
        };
      }
      return { first: () => ({ isVisible: async () => false }) };
    },
  };
  const epAnim = new ElementPlusAdapter(animPage);
  const resAnim = await epAnim.selectOption(animPage, '所属组织', '延迟动画选项', { closeTimeoutMs: 1_000 });
  assert.equal(resAnim.pickedText, '延迟动画选项');
  assert.equal(resAnim.popperClosed, true, '300ms 动画结束后应通过轮询判定收起');
  assert.ok(ticks >= 3);

  // 2) 模拟真卡死不收起的弹层（始终 aria-hidden="false" 且可见），必须诚实返回 popperClosed=false
  const stuckPage: any = {
    ...animPage,
    waitForTimeout: async () => {
      await new Promise((r) => setTimeout(r, 20));
    },
    locator: (sel: string) => {
      if (sel.includes('form-item')) {
        return {
          first: () => ({
            isVisible: async () => true,
            waitFor: async () => {},
            isDisabled: async () => false,
            evaluate: async () => {},
            click: async () => {},
          }),
        };
      }
      if (sel.includes('el-select-dropdown__item')) {
        return {
          filter: () => ({
            first: () => ({
              isVisible: async () => true,
              waitFor: async () => {},
              isDisabled: async () => false,
              evaluate: async () => ({ hidden: false, ariaHiddenResidue: false }),
              innerText: async () => '卡死选项',
              click: async () => {},
            }),
          }),
          first: () => ({ isVisible: async () => true }),
        };
      }
      return { first: () => ({ isVisible: async () => false }) };
    },
  };
  const epStuck = new ElementPlusAdapter(stuckPage);
  const resStuck = await epStuck.selectOption(stuckPage, '所属组织', '卡死选项', { closeTimeoutMs: 420 });
  assert.equal(resStuck.popperClosed, false, '真卡死未收起时严禁假绿');
});

await runTest('BaseMicroPage (缺陷 5 回归): 子应用延迟挂载期间 probeSelect 持续轮询直至识别 input-not-select', async () => {
  let mountTicks = 0;
  const delayedInputPage: any = {
    url: () => 'http://example.local/app/list',
    mainFrame: () => ({}),
    frames: () => [],
    evaluate: async () => 0,
    waitForTimeout: async () => {
      mountTicks += 1;
    },
    locator: (sel: string) => {
      const isInputProbe = sel.includes(' | ') && sel.includes('el-input');
      return {
        first: () => ({
          isVisible: async () => isInputProbe && mountTicks >= 3,
        }),
      };
    },
  };
  const bmp = new BaseMicroPage(delayedInputPage);
  const probe = await bmp.probeSelect(delayedInputPage, '仓库编号', { timeoutMs: 2_000, intervalMs: 10 });
  assert.equal(probe.found, false);
  assert.equal(probe.detectedKind, 'input-not-select');
  assert.equal(mountTicks, 3, '命中 input-not-select 后应立即提前返回，不空耗剩余超时');
});

await runTest('SeedLedger (阶段 1.5 造数与清理): AUTO_ 护栏 + LIFO 逆序回滚 + cURL/HAR 脱敏解析', async () => {
  const ops: string[] = [];
  const mockClient: any = {
    postJson: async (ep: string, payload: any) => {
      ops.push(`POST:${ep}`);
      const id = ep.includes('child') ? 'child-2' : 'parent-1';
      return { ok: true, status: 200, url: ep, data: { data: { id } }, rawText: '', response: {} as any };
    },
    safeDeleteAutoRecord: async (ep: string, label: string) => {
      if (!label.startsWith('AUTO_')) throw new Error('安全拦截');
      ops.push(`DELETE:${ep}:${label}`);
      return { ok: true, status: 200, url: ep, data: { ok: true }, rawText: '', response: {} as any };
    },
  };

  const ledger = new SeedLedger(mockClient);
  assert.throws(
    () =>
      ledger.track({
        entityType: 'order',
        recordNameOrCode: '生产订单_001',
        deleteEndpoint: '/api/order/1',
      }),
    /安全拦截/,
  );

  await ledger.seedAndTrack({
    entityType: 'parent',
    createEndpoint: '/api/parent/create',
    payload: { name: 'AUTO_WB_PARENT' },
    recordNameOrCode: 'AUTO_WB_PARENT',
    extractId: (res: any) => res.data.data.id,
    buildDeleteEndpoint: (id) => `/api/parent/${id}`,
  });
  await ledger.seedAndTrack({
    entityType: 'child',
    createEndpoint: '/api/child/create',
    payload: { name: 'AUTO_WB_CHILD' },
    recordNameOrCode: 'AUTO_WB_CHILD',
    extractId: (res: any) => res.data.data.id,
    buildDeleteEndpoint: (id) => `/api/child/${id}`,
  });
  assert.equal(ledger.list().length, 2);

  const rollback = await ledger.rollbackAll();
  assert.equal(rollback.total, 2);
  assert.equal(rollback.succeeded, 2);
  assert.equal(rollback.failed, 0);
  // 严格 LIFO：先删 child-2，再删 parent-1
  assert.deepEqual(ops.slice(2), [
    'DELETE:/api/child/child-2:AUTO_WB_CHILD',
    'DELETE:/api/parent/parent-1:AUTO_WB_PARENT',
  ]);
  assert.equal(ledger.formatPendingSummary(), 'empty');

  const curl = `curl 'http://example.local/api/demo/draft?v=1' -H 'Authorization: Bearer secret-xyz' -H 'Cookie: sid=1' -H 'X-Tenant-Id: t01' --data-raw '{"code":"AUTO_WB_1"}'`;
  const parsedCurl = parseCurlToSeedSpec(curl);
  assert.equal(parsedCurl.method, 'POST');
  assert.equal(parsedCurl.endpoint, '/api/demo/draft?v=1');
  assert.deepEqual(parsedCurl.payload, { code: 'AUTO_WB_1' });
  assert.equal(parsedCurl.safeHeaders['X-Tenant-Id'], 't01');
  assert.equal('Authorization' in parsedCurl.safeHeaders, false);
  assert.ok(parsedCurl.strippedSensitiveHeaders.includes('Authorization'));
  assert.ok(parsedCurl.strippedSensitiveHeaders.includes('Cookie'));

  const harSteps = extractApiStepsFromHar({
    log: {
      entries: [
        { request: { method: 'GET', url: 'http://example.local/api/demo/list', headers: [] } },
        {
          request: {
            method: 'POST',
            url: 'http://example.local/api/demo/save',
            headers: [
              { name: 'Authorization', value: 'Bearer secret-har' },
              { name: 'X-Tenant-Id', value: 't02' },
            ],
            postData: { text: '{"name":"AUTO_WB_HAR"}' },
          },
        },
      ],
    },
  });
  assert.equal(harSteps.length, 1);
  assert.equal(harSteps[0].endpoint, '/api/demo/save');
  assert.equal('Authorization' in harSteps[0].safeHeaders, false);
  assert.equal(harSteps[0].safeHeaders['X-Tenant-Id'], 't02');
});

await runTest('VisualFallbackAdapter (阶段 1.5 ADR-05): 默认关闭 0 开销 + 高危拦截 + 静态缓存/动态禁缓存 + 指纹去重 + 重试与预算熔断', async () => {
  const clickedCoords: Array<[number, number]> = [];
  const factoryCalls: Array<{ cache: unknown; replanningCycleLimit: number }> = [];
  let locateInvokeCount = 0;
  let queryInvokeCount = 0;

  const mockPage: any = {
    url: () => 'http://example.local/app/canvas-report',
    waitForTimeout: async () => {},
    waitForResponse: async () => ({ url: () => 'http://example.local/api/chart/export', status: () => 200 }),
    mouse: {
      click: async (x: number, y: number) => {
        clickedCoords.push([x, y]);
      },
    },
  };

  // 1) 默认关闭时 0 模块加载，直接报错提示
  const disabledAdapter = new VisualFallbackAdapter(mockPage, { enabled: false });
  await assert.rejects(() => disabledAdapter.visualLocateClick('图表刷新图标'), /未启用/);
  assert.equal(disabledAdapter.getMetrics().calls, 0);

  // 2) 启用并注入 mock agentFactory 验证全部护栏
  const adapter = new VisualFallbackAdapter(mockPage, {
    enabled: true,
    cacheId: 'canvas-spec',
    cacheStrategy: 'read-write',
    maxRetries: 20, // 必须被硬封顶到 2
    maxCallsPerTest: 3,
    agentFactory: async (_p, opts) => {
      factoryCalls.push({ cache: opts.cache, replanningCycleLimit: opts.replanningCycleLimit });
      return {
        aiLocate: async () => {
          locateInvokeCount += 1;
          return { center: [320, 180] };
        },
        aiQuery: async () => {
          queryInvokeCount += 1;
          return '  88.5%  ';
        },
        destroy: async () => {},
      };
    },
  });

  // 高危文案必须直接安全拦截（不消耗视觉预算）
  await assert.rejects(() => adapter.visualLocateClick('点击底部提交按钮'), /安全拦截/);
  assert.equal(adapter.getMetrics().calls, 0);

  // 首次 locate：启用静态缓存、replanningCycleLimit 硬压为 2、经 Playwright mouse.click 点击并校验 API
  const r1 = await adapter.visualLocateClick('右上角图表刷新图标', { waitApiPattern: /\/api\/chart\/export/ });
  assert.deepEqual(r1.center, [320, 180]);
  assert.equal(r1.dedupReused, false);
  assert.equal(r1.apiMatched, true);
  assert.equal(r1.apiStatus, 200);
  assert.deepEqual(clickedCoords[0], [320, 180]);
  assert.equal(factoryCalls[0].replanningCycleLimit, 2);
  assert.deepEqual(factoryCalls[0].cache, { strategy: 'read-write', id: 'canvas-spec' });

  // 同 URL + 同描述二次 locate：命中状态指纹去重，不重复调 VLM！
  const r2 = await adapter.visualLocateClick('右上角图表刷新图标');
  assert.equal(r2.dedupReused, true);
  assert.equal(locateInvokeCount, 1);

  // 动态 visualQuery：强制 cache: false 独立 Agent + sanitize 清洗
  const q1 = await adapter.visualQuery<string>('读取柱状图达成率数值', {
    sanitize: (raw) => String(raw).replace(/[^0-9.%]/g, ''),
  });
  assert.equal(q1.value, '88.5%');
  assert.equal(factoryCalls[1].cache, false);
  assert.equal(queryInvokeCount, 1);

  // 第 3 次视觉调用（不同 prompt）命中上限，第 4 次触发预算熔断
  await adapter.visualQuery('读取折线图峰值');
  await assert.rejects(() => adapter.visualQuery('读取第4个指标'), /预算熔断/);

  const metrics = adapter.getMetrics();
  assert.equal(metrics.calls, 3);
  assert.equal(metrics.dedupHits, 1);
  assert.equal(metrics.maxRetries, 2);
  await adapter.destroy();
});

await runTest('WorkBuddy 专家与 5 小颗粒 Skill (阶段 1.5): 目录完整性 + ≤100 行 35B 上下文护栏 + 全量脱敏扫描', () => {
  const repoRoot = path.resolve(POC_ROOT, '..');
  const expectedFiles: Array<{ rel: string; maxLines: number }> = [
    { rel: 'workbuddy/experts/web-e2e-qa-expert/EXPERT.md', maxLines: 80 },
    { rel: 'workbuddy/experts/web-e2e-qa-expert/README.md', maxLines: 60 },
    { rel: 'workbuddy/skills/enterprise-web-e2e/SKILL.md', maxLines: 100 },
    { rel: 'workbuddy/skills/web-e2e-explore-plan/SKILL.md', maxLines: 100 },
    { rel: 'workbuddy/skills/web-e2e-gen-spec/SKILL.md', maxLines: 100 },
    { rel: 'workbuddy/skills/web-e2e-run-verify/SKILL.md', maxLines: 100 },
    { rel: 'workbuddy/skills/web-e2e-heal-triage/SKILL.md', maxLines: 100 },
    { rel: 'workbuddy/skills/web-e2e-perf-diagnose/SKILL.md', maxLines: 80 },
    { rel: 'workbuddy/skills/web-e2e-perf-diagnose/causes.md', maxLines: 100 },
    { rel: 'workbuddy/skills/web-e2e-perf-diagnose/examples.md', maxLines: 55 },
  ];
  const forbiddenRe = new RegExp(
    ['ne' + 'xp', 'build' + 'item', 'resource/' + 'item', 'mat' + 'Warehouse', 'mat' + 'Department', 'zhlx-' + 'ui', 'zhlx-' + 'llm', '推送B' + 'IP'].join('|'),
    'i',
  );
  for (const item of expectedFiles) {
    const full = path.join(repoRoot, item.rel);
    assert.equal(fs.existsSync(full), true, `缺失 WorkBuddy 交付文件: ${item.rel}`);
    const content = fs.readFileSync(full, 'utf8');
    const lines = content.split(/\r?\n/).length;
    assert.ok(lines <= item.maxLines, `${item.rel} 行数 ${lines} 超出 35B 护栏上限 ${item.maxLines}`);
    assert.equal(forbiddenRe.test(content), false, `WorkBuddy 文件命中未脱敏标识: ${item.rel}`);
  }
  const gitignore = fs.readFileSync(path.join(repoRoot, '.gitignore'), 'utf8');
  assert.match(gitignore, /^node_modules$/m, '.gitignore 须使用无尾斜杠的 node_modules 以同时忽略 Linux 软链与目录');
  assert.match(gitignore, /^\.auth\/$/m, '.gitignore 须屏蔽 .auth/ 敏感目录');
  assert.match(gitignore, /^midscene_run\/$/m, '.gitignore 须屏蔽 midscene_run/');
});

await runTest('HybridSession (缺陷 7 回归): 初始过早快照后捕获到真流量 XHR 时自动刷新上下文与实时摘要', async () => {
  let reqHandler: ((req: any) => void) | null = null;
  let contextBuildCount = 0;
  let lastBuiltHeaders: Record<string, string> = {};
  let waitTicks = 0;

  const lateXhrPage: any = {
    url: () => 'http://example.local/home',
    evaluate: async () => ({ raw: '"stale-ui-storage-token"', source: 'sessionStorage:ui:token' }),
    context: () => ({ cookies: async () => [{ name: 'sid', value: '1' }] }),
    on: (ev: string, fn: any) => {
      if (ev === 'request') reqHandler = fn;
    },
    off: () => {},
    waitForTimeout: async () => {
      waitTicks += 1;
      // 模拟 SPA 在 domcontentloaded 后第 2 个 tick 才发出首条携带真 authorization + tenant-id 的 XHR
      if (waitTicks === 2 && reqHandler) {
        reqHandler({
          url: () => 'http://example.local/api/user/info',
          resourceType: () => 'xhr',
          headers: () => ({
            authorization: 'Bearer live-gateway-uuid-999',
            'tenant-id': 'tenant-live-01',
          }),
        });
      }
    },
  };

  const mockFactory = {
    newContext: async (opts: any) => {
      contextBuildCount += 1;
      lastBuiltHeaders = opts.extraHTTPHeaders || {};
      return {
        get: async (ep: string) => ({
          ok: () => true,
          status: () => 200,
          url: () => `http://example.local${ep}`,
          text: async () => '{"ok":true}',
        }),
        post: async () => ({ ok: () => true, status: () => 200, url: () => '', text: async () => '{}' }),
        put: async () => ({ ok: () => true, status: () => 200, url: () => '', text: async () => '{}' }),
        delete: async () => ({ ok: () => true, status: () => 200, url: () => '', text: async () => '{}' }),
        dispose: async () => {},
      } as any;
    },
  };

  // 1) createHybridSession 首次 eager refreshAuth 时尚未有 XHR → 暂落 sessionStorage
  const session = new HybridSession(lateXhrPage, mockFactory);
  await session.refreshAuth();
  assert.equal(contextBuildCount, 1);
  assert.equal(session.getAuthSummary().tokenSource, 'sessionStorage:ui:token');
  assert.equal(lastBuiltHeaders.Authorization, 'Bearer stale-ui-storage-token');

  // 2) waitForCapturedAuth 短等待 SPA 首条 XHR 发出后自动刷新，立即切到 request-header:authorization + tenant-id
  await session.waitForCapturedAuth({ timeoutMs: 1_000, intervalMs: 10 });
  const summaryAfterWait = session.getAuthSummary();
  assert.equal(summaryAfterWait.tokenSource, 'request-header:authorization');
  assert.ok(summaryAfterWait.capturedHeaderNames.includes('tenant-id'));
  assert.equal(summaryAfterWait.passiveCaptureCount, 1);
  assert.equal(contextBuildCount, 2);
  assert.equal(lastBuiltHeaders.Authorization, 'Bearer live-gateway-uuid-999');
  assert.equal(lastBuiltHeaders['tenant-id'], 'tenant-live-01');

  // 3) 后续又有新 XHR 刷新了 Token（未显式调 refreshAuth）→ getAuthSummary 实时可见，且 getJson 的 ensureContext 自动重建上下文
  (reqHandler as any)({
    url: () => 'http://example.local/api/org/list',
    resourceType: () => 'xhr',
    headers: () => ({
      authorization: 'Bearer rotated-gateway-uuid-002',
      'tenant-id': 'tenant-live-02',
    }),
  });
  const liveSummary = session.getAuthSummary();
  assert.equal(liveSummary.tokenSource, 'request-header:authorization');
  assert.equal(liveSummary.passiveCaptureCount, 2);
  assert.notEqual(liveSummary.tokenFingerprint, summaryAfterWait.tokenFingerprint);

  await session.getJson('/api/health');
  assert.equal(contextBuildCount, 3, 'ensureContext 应在 sniffer 捕获新流量后自动刷新底层 APIRequestContext');
  assert.equal(lastBuiltHeaders.Authorization, 'Bearer rotated-gateway-uuid-002');
  assert.equal(lastBuiltHeaders['tenant-id'], 'tenant-live-02');
  await session.dispose();
});

await runTest('TimingPanelReporter: 6 阶段归类 + 父子步骤不重复计费 + HTML/JSON/历史对比三端落盘 + XSS 转义', () => {
  assert.equal(classifyStepPhase('Before Hooks', 'hook'), 'auth_setup');
  assert.equal(classifyStepPhase('page.goto(/app/demo/list)', 'pw:api'), 'navigation');
  assert.equal(classifyStepPhase('page.waitForResponse(/api/demo/page)', 'pw:api'), 'api_wait');
  assert.equal(classifyStepPhase('locator.fill(名称)', 'pw:api'), 'interaction');
  assert.equal(classifyStepPhase('expect.toBeVisible', 'expect'), 'assertion');
  assert.equal(classifyStepPhase('After Hooks', 'hook'), 'teardown_io');

  // 父步骤 4000ms 内含子步骤 3200ms + 500ms，合计阶段耗时不得重复计算超出 4000ms
  const extracted = extractStepTimings(
    [
      {
        title: '阶段：打开列表页',
        category: 'test.step',
        duration: 4_000,
        steps: [
          {
            title: 'page.goto(/app/demo/list)',
            category: 'pw:api',
            duration: 3_200,
            location: { file: path.join(POC_ROOT, 'tests/demo.spec.ts'), line: 28 },
          },
          {
            title: 'page.waitForResponse(/api/demo/page)',
            category: 'pw:api',
            duration: 500,
            location: { file: path.join(POC_ROOT, 'tests/demo.spec.ts'), line: 34 },
          },
        ],
      },
    ],
    {
      baseDir: POC_ROOT,
      testStartMs: 1_000,
      testTitle: '列表查询耗时校验',
      testFile: 'tests/demo.spec.ts',
      slowStepThresholdMs: 400,
    },
  );
  const sumPhase = Object.values(extracted.phaseMs).reduce((a, b) => a + b, 0);
  assert.equal(sumPhase, 4_000, '父子步骤去重自耗时总和必须等于父步骤总耗时，绝不可重复计费');
  assert.equal(extracted.phaseMs.navigation, 3_500);
  assert.equal(extracted.phaseMs.api_wait, 500);
  assert.ok(extracted.slowSteps.some((s) => s.title.includes('page.goto') && s.severity === 'high'));

  // 端到端模拟连续 2 次运行，验证 perf-timing.json / timing-history.json / timing-report/index.html 与提速对比
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'poc-timing-'));
  try {
    const runOnce = (gotoMs: number, waitMs: number, totalMs: number, errMsg?: string) => {
      const rep = new TimingPanelReporter({
        baseDir: tmpRoot,
        printConsoleSummary: false,
        slowStepThresholdMs: 500,
      });
      rep.onBegin({ rootDir: path.join(tmpRoot, 'tests'), workers: 2 });
      rep.onTestEnd(
        {
          id: 't1',
          title: '草稿保存 <script>alert(1)</script> 校验',
          location: { file: path.join(tmpRoot, 'tests/draft.spec.ts'), line: 12 },
          annotations: [{ type: 'LIST_RESULT', description: 'rows=10 status=200' }],
        },
        {
          status: errMsg ? 'failed' : 'passed',
          duration: totalMs,
          workerIndex: 0,
          error: errMsg ? { message: errMsg } : undefined,
          steps: [
            {
              title: 'Before Hooks',
              category: 'hook',
              duration: 1_200,
              steps: [{ title: 'fixture: appPage (CDP 接管)', category: 'fixture', duration: 1_100 }],
            },
            {
              title: 'page.goto(/app/demo/create)',
              category: 'pw:api',
              duration: gotoMs,
              location: { file: path.join(tmpRoot, 'tests/draft.spec.ts'), line: 22 },
            },
            {
              title: 'page.waitForTimeout(2000)',
              category: 'pw:api',
              duration: waitMs,
              location: { file: path.join(tmpRoot, 'tests/draft.spec.ts'), line: 35 },
            },
          ],
        },
      );
      rep.onEnd({ status: errMsg ? 'failed' : 'passed', duration: totalMs });
    };

    runOnce(5_500, 2_000, 12_000);
    runOnce(2_200, 600, 6_000);

    const jsonFile = path.join(tmpRoot, 'test-results/perf-timing.json');
    const histFile = path.join(tmpRoot, 'test-results/timing-history.json');
    const htmlFile = path.join(tmpRoot, 'timing-report/index.html');
    assert.equal(fs.existsSync(jsonFile), true);
    assert.equal(fs.existsSync(histFile), true);
    assert.equal(fs.existsSync(htmlFile), true);

    const parsed = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
    const hist = JSON.parse(fs.readFileSync(histFile, 'utf8'));
    const html = fs.readFileSync(htmlFile, 'utf8');

    assert.equal(hist.length, 2);
    assert.equal(parsed.deltaVsPrevious.trend, 'faster');
    assert.equal(parsed.deltaVsPrevious.deltaMs, -6_000);
    assert.equal(parsed.deltaVsPrevious.deltaPct, -50);
    assert.ok(parsed.quickSignals.some((s: string) => s.includes('waitForTimeout')));
    assert.equal(html.includes('<script>alert(1)</script>'), false, 'HTML 面板必须对用例标题做 XSS 转义');
    assert.ok(html.includes('UI 自动化性能用时面板'));
    assert.ok(html.includes('复制 WorkBuddy 诊断摘要'));

    const consoleSummary = formatConsoleTimingSummary(parsed, { htmlPath: htmlFile, jsonPath: jsonFile });
    assert.ok(consoleSummary.includes('[PoC 用时面板摘要]'));
    assert.ok(consoleSummary.includes('较上次 -6.00s (-50%)'), `终端提速差值格式异常: ${consoleSummary}`);
    assert.ok(consoleSummary.includes('/web-e2e-perf-diagnose'));

    // 直接调用纯函数 buildTimingReport / renderTimingPanelHtml
    const manualReport = buildTimingReport({ cases: parsed.cases, totalDurationMs: 6_000, status: 'passed', workers: 2 });
    const manualHtml = renderTimingPanelHtml(manualReport, hist);
    assert.ok(manualHtml.includes('6 阶段耗时占比'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

await runTest('MicroAppDriver (A1/P0-#2/P0-#3): 长纯 ASCII 直注提速 + ACTION_MAY_HAVE_COMMITTED + 非 ASCII CDP 键入', async () => {
  // 1) A1：>64 字符纯 ASCII 优先走 locator.fill() 一次注入并回读校验，绝不走慢速 pressSequentially
  let fillUsed = false;
  let seqUsed = false;
  let stored = '';
  const longAscii = 'A'.repeat(128);
  const driverA1 = new MicroAppDriver({
    keyboard: { press: async () => {} },
    evaluate: async () => false,
    waitForTimeout: async () => {},
  } as any);
  const fastLoc: any = {
    waitFor: async () => {},
    isDisabled: async () => false,
    fill: async (txt: string) => {
      fillUsed = true;
      stored = txt;
    },
    pressSequentially: async (txt: string) => {
      seqUsed = true;
      stored = txt;
    },
    blur: async () => {},
    inputValue: async () => stored,
  };
  const rLong = await driverA1.safeFill(fastLoc, longAscii);
  assert.equal(rLong.strategy, 'native-fill');
  assert.equal(fillUsed, true);
  assert.equal(seqUsed, false);

  // 2) P0-#2：safeClick 派发后若发生上下文销毁（Execution context was destroyed），立即抛 ACTION_MAY_HAVE_COMMITTED 且禁止坐标重试
  let mouseCalled = false;
  const driverCommit = new MicroAppDriver({
    evaluate: async () => false,
    waitForTimeout: async () => {},
    mouse: { click: async () => { mouseCalled = true; } },
  } as any);
  await assert.rejects(
    () =>
      driverCommit.safeClick({
        waitFor: async () => {},
        isDisabled: async () => false,
        evaluate: async () => {},
        click: async () => {
          throw new Error('Execution context was destroyed, most likely because of a navigation');
        },
      } as any),
    (err: unknown) => err instanceof ActionDispatchedError && err.code === 'ACTION_MAY_HAVE_COMMITTED' && err.retryable === false,
  );
  assert.equal(mouseCalled, false, 'ACTION_MAY_HAVE_COMMITTED 严禁降级坐标重试防重复提交');
  assert.equal(isActionMayHaveCommittedError(new Error('ACTION_MAY_HAVE_COMMITTED')), true);

  // 3) P0-#3：无隐藏 iframe 时，中文优先走 CDP Input.dispatchKeyEvent 硬件键盘通道
  let cdpBuffer = '';
  let cdpDetached = false;
  const cdpEvents: string[] = [];
  const driverCdp = new MicroAppDriver({
    keyboard: { press: async () => {} },
    evaluate: async () => false,
    waitForTimeout: async () => {},
    context: () => ({
      newCDPSession: async () => ({
        send: async (method: string, params?: Record<string, unknown>) => {
          cdpEvents.push(`${method}:${params?.type || ''}`);
          if (method === 'Input.dispatchKeyEvent' && params?.type === 'keyDown' && params?.text) {
            cdpBuffer += String(params.text);
          }
        },
        detach: async () => { cdpDetached = true; },
      }),
    }),
  } as any);
  const cdpLoc: any = {
    waitFor: async () => {},
    isDisabled: async () => false,
    click: async () => {},
    focus: async () => {},
    evaluate: async (_fn: any, arg: any) => (arg && typeof arg === 'object' && 'iframeSel' in arg ? false : undefined),
    blur: async () => {},
    inputValue: async () => cdpBuffer,
  };
  const rCdp = await driverCdp.safeFill(cdpLoc, '中文键盘');
  assert.equal(rCdp.strategy, 'cdp-keyboard');
  assert.equal(rCdp.value, '中文键盘');
  assert.equal(cdpDetached, true);
  assert.ok(cdpEvents.includes('Input.dispatchKeyEvent:keyDown'));
});

await runTest('LocatorDiagnostics (P0-#1): 失败目标提取 + Levenshtein Top-5 近邻候选打分', () => {
  assert.equal(levenshteinDistance('查询', '查询'), 0);
  assert.equal(levenshteinDistance('submit', 'subm1t'), 1);
  assert.equal(isLocatorRelatedFailure('Timeout 10000ms exceeded waiting for locator'), true);
  assert.equal(isLocatorRelatedFailure('HTTP 500 Internal Server Error'), false);
  assert.equal(extractFailedTargetQuery('ElementPlusAdapter 未找到可见容器 (label="仓库名称")'), '仓库名称');
  assert.equal(extractFailedTargetQuery('getByRole("button", { name: "新建入库单" }) Timeout'), '新建入库单');

  const top5 = rankLocatorCandidates(
    '新建入库单',
    [
      { role: 'button', tag: 'button', name: '新增入库单' },
      { role: 'button', tag: 'button', name: '入库单查询' },
      { role: 'button', tag: 'button', name: '导出列表' },
      { role: 'button', tag: 'button', name: '重置' },
      { role: 'textbox', tag: 'input', name: '入库单号', label: '入库单号' },
      { role: 'button', tag: 'button', name: '新建计划' },
    ],
    5,
  );
  assert.ok(top5.length >= 2 && top5.length <= 5);
  assert.equal(top5[0].name, '新增入库单');
  assert.ok(top5[0].suggestedLocator.includes("getByRole('button'"));
});

await runTest('DialogGuard (P0-#2): 声明原生弹窗按规处理 + 未声明弹窗自动 dismiss 并硬失败', async () => {
  const listeners: Array<(d: any) => void> = [];
  const fakePage: any = {
    on: (ev: string, fn: (d: any) => void) => {
      if (ev === 'dialog') listeners.push(fn);
    },
    off: (ev: string, fn: (d: any) => void) => {
      if (ev === 'dialog') {
        const idx = listeners.indexOf(fn);
        if (idx >= 0) listeners.splice(idx, 1);
      }
    },
  };
  const guard = new DialogGuard(fakePage);
  guard.expectDialog({ type: 'confirm', messageRe: /确认暂存/, action: 'accept' });

  let accepted = false;
  let dismissed = false;
  listeners[0]({
    type: () => 'confirm',
    message: () => '确认暂存草稿？',
    accept: async () => { accepted = true; },
    dismiss: async () => {},
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(accepted, true);
  assert.equal(guard.getUnhandledDialogs().length, 0);
  guard.assertNoUnhandled();

  // 触发未声明的意外 alert：自动 dismiss 防止页面死锁，并触发硬失败
  listeners[0]({
    type: () => 'alert',
    message: () => '未预期系统错误弹窗',
    accept: async () => {},
    dismiss: async () => { dismissed = true; },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(dismissed, true);
  assert.equal(guard.getUnhandledDialogs().length, 1);
  assert.throws(() => guard.assertNoUnhandled(), /UNHANDLED_DIALOG/);
  guard.dispose();
  assert.equal(listeners.length, 0);
});

await runTest('ElementPlusAdapter (P0-#3): 隐藏 Checkbox/Radio 替身点击 + 状态真翻转轮询 + 未翻转拦截', async () => {
  const mkMockScope = (state: { checked: boolean; flipOnClick: boolean; disabled?: boolean; hiddenInput?: boolean }) => {
    const clicked: string[] = [];
    const inputLoc: any = {
      isChecked: async () => state.checked,
      isDisabled: async () => Boolean(state.disabled),
      isVisible: async () => !state.hiddenInput,
      evaluate: async () => Boolean(state.hiddenInput),
      waitFor: async () => {},
      click: async () => {
        clicked.push('native-input');
        if (state.flipOnClick) state.checked = !state.checked;
      },
    };
    const wrapperLoc: any = {
      isVisible: async () => true,
      isDisabled: async () => Boolean(state.disabled),
      waitFor: async () => {},
      evaluate: async () => false,
      click: async () => {
        clicked.push('label-stand-in');
        if (state.flipOnClick) state.checked = !state.checked;
      },
      locator: () => ({ first: () => inputLoc }),
    };
    const scope: any = {
      locator: () => ({ first: () => wrapperLoc }),
    };
    return { scope, clicked };
  };

  const mockPage: any = { evaluate: async () => false, waitForTimeout: async () => {} };
  const ep = new ElementPlusAdapter(mockPage);

  // 1) 原生 input 隐藏 -> 自动切换替身 label 点击并验证状态真翻转
  const c1 = mkMockScope({ checked: false, flipOnClick: true, hiddenInput: true });
  assert.ok(buildCheckboxOrRadioCandidates(c1.scope, '启用校验').length >= 2);
  const res1 = await ep.setCheckboxOrRadio(c1.scope, '启用校验', true, { verifyTimeoutMs: 500 });
  assert.equal(res1.checked, true);
  assert.equal(res1.changed, true);
  assert.equal(res1.usedStandIn, true);
  assert.equal(res1.via, 'label-stand-in');
  assert.deepEqual(c1.clicked, ['label-stand-in']);

  // 2) 点击后状态未翻转 -> 必报错防假绿
  const c2 = mkMockScope({ checked: false, flipOnClick: false, hiddenInput: true });
  await assert.rejects(
    () => ep.setCheckboxOrRadio(c2.scope, '假点无效项', true, { verifyTimeoutMs: 400 }),
    /状态未翻转/,
  );

  // 3) disabled 控件 -> 直接拒绝点击
  const c3 = mkMockScope({ checked: false, flipOnClick: true, disabled: true, hiddenInput: true });
  await assert.rejects(() => ep.setCheckboxOrRadio(c3.scope, '禁用项', true), /disabled/);
});

await runTest('SeedLedger & FaultInjector (P2-#6): HAR 三态同义词关联门禁 + 单变量故障注入与卸载恢复', async () => {
  // 1) HAR 噪声过滤 + exact/semantic 同义词关联门禁
  const harSample = {
    log: {
      entries: [
        {
          request: { method: 'POST', url: 'http://example.local/api/demo/create' },
          response: {
            status: 200,
            content: {
              text: JSON.stringify({
                code: 0,
                ok: true,
                data: {
                  orderId: 'ORD_998877',
                  warehouseId: 'WH_1024',
                  tenantId: 'TEN_001',
                },
              }),
            },
          },
        },
        {
          request: {
            method: 'POST',
            url: 'http://example.local/api/demo/detail?orgId=TEN_001',
            postData: {
              text: JSON.stringify({
                orderId: 'ORD_998877', // exact
                storeId: 'WH_1024', // semantic (warehouseId <-> storeId)
                ok: '1', // noise ignored
              }),
            },
          },
          response: { status: 200, content: { text: '{"code":0}' } },
        },
      ],
    },
  };
  const corr = analyzeHarCorrelations(harSample);
  assert.equal(corr.totalReferences, 3);
  assert.equal(corr.exactCount, 1);
  assert.equal(corr.semanticCount, 2);
  assert.equal(corr.failedCount, 0);
  assert.equal(corr.gateStatus, 'green');

  // 2) FaultInjector 单变量强校验（0 个或 >=2 个维度必拒）
  assert.throws(
    () => validateSingleVariableFaultRule({ urlPattern: '/api/demo' }),
    FaultRuleValidationError,
  );
  assert.throws(
    () =>
      validateSingleVariableFaultRule({
        urlPattern: '/api/demo',
        statusCode: 500,
        emptyListPath: 'data.records',
      }),
    FaultRuleValidationError,
  );

  // 3) 纯函数变异：emptyListPath / dropField / businessCode
  const emptyMut = applyJsonFaultMutation(
    { code: 200, data: { total: 5, records: [{ id: 1 }] } },
    { urlPattern: '/api/demo/page', emptyListPath: 'data.records' },
  );
  assert.deepEqual((emptyMut.body as any).data.records, []);
  assert.equal((emptyMut.body as any).data.total, 0);

  const dropMut = applyJsonFaultMutation(
    { code: 200, data: { id: 1, title: 'A' } },
    { urlPattern: '/api/demo/detail', dropField: 'data.title' },
  );
  assert.equal('title' in (dropMut.body as any).data, false);

  // 4) withFault 挂载与 finally 自动 unroute + verifyRecovery 因果验证
  let routedHandler: any = null;
  let unroutedCount = 0;
  let fulfilledPayload: any = null;
  const mockRoutePage: any = {
    route: async (_pat: any, h: any) => { routedHandler = h; },
    unroute: async () => { unroutedCount += 1; routedHandler = null; },
  };
  const injector = new FaultInjector(mockRoutePage);
  const faultRes = await injector.withFault(
    { urlPattern: '/api/demo/save', statusCode: 503 },
    async () => {
      await routedHandler({
        request: () => ({ method: () => 'POST' }),
        continue: async () => {},
        fulfill: async (arg: any) => { fulfilledPayload = arg; },
      });
      return 'observed-503';
    },
  );
  assert.equal(faultRes.value, 'observed-503');
  assert.equal(faultRes.hitCount, 1);
  assert.equal(faultRes.mutationKind, 'statusCode');
  assert.equal(fulfilledPayload.status, 503);
  assert.equal(unroutedCount, 1);

  const rec = await injector.verifyRecovery(async () => ({ ok: true, detail: '200 OK' }));
  assert.equal(rec.recovered, true);
});

await runTest('security: poc-framework 全目录高危凭据与内部业务标识脱敏扫描（对齐 .gitignore 跳过运行期产物）', () => {
  const SKIP_DIRS = new Set([
    '.git',
    '.mcp-runtime',
    'node_modules',
    'playwright-report',
    'timing-report',
    'test-results',
    '.auth',
    'reports',
    'evidence',
    'midscene_run',
    '.midscene',
    '__pycache__',
    '.vscode',
    '.idea',
  ]);
  const isIgnoredRuntimeFile = (name: string): boolean => {
    if (name === '.env' || (name.startsWith('.env.') && name !== '.env.example')) return true;
    return /^(?:auth\.json|batch-result\.json|results_.*\.json|raw_recorded\.spec\..*|.*(?:auth-session|storageState|session-storage).*\.json)$|\.(?:log|png|jpe?g|webp|webm|mp4|tar\.gz|tgz|zip)$/i.test(
      name,
    );
  };
  const walk = (dir: string): string[] => {
    const out: string[] = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...walk(full));
      else if (!isIgnoredRuntimeFile(ent.name)) out.push(full);
    }
    return out;
  };
  assert.equal(isIgnoredRuntimeFile('.env'), true);
  assert.equal(isIgnoredRuntimeFile('.env.example'), false);
  assert.equal(isIgnoredRuntimeFile('results_20261213.json'), true);
  assert.equal(isIgnoredRuntimeFile('hybrid-api.ts'), false);

  const files = walk(POC_ROOT);
  const forbidden = [
    {
      label: '内网私有 IP',
      re: /\b(?:10\.\d+\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|192\.168\.\d+\.\d+)\b/,
    },
    { label: '本机绝对用户目录', re: /C:\\Users\\|\/home\/[a-z0-9._-]+\//i },
    {
      label: '未泛化内部业务标识',
      re: new RegExp(
        ['ne' + 'xp', 'build' + 'item', 'resource/' + 'item', 'mat' + 'Warehouse', 'mat' + 'Department', 'zhlx-' + 'ui', 'zhlx-' + 'llm', '推送B' + 'IP'].join('|'),
        'i',
      ),
    },
  ];
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    for (const rule of forbidden) {
      assert.equal(rule.re.test(text), false, `敏感内容命中 [${rule.label}]: ${path.relative(POC_ROOT, f)}`);
    }
  }
});

console.log(`\n全部通过：${passed}/${passed}`);
