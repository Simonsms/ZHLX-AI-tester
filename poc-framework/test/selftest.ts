#!/usr/bin/env node
/**
 * poc-framework 离线单元测试与脱敏红线扫描（零网络、零浏览器、零第三方依赖）
 * 运行方式（Node 22.18+ / 24+）：node poc-framework/test/selftest.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MicroAppDriver } from '../core/micro-app-driver.ts';
import {
  HybridSession,
  normalizeTokenValue,
  extractBrowserAuth,
  buildAuthHeaders,
} from '../core/hybrid-api.ts';
import { resolveCdpTargetPage } from '../core/cdp-helper.ts';
import { ElementPlusAdapter } from '../components/element-plus.ts';
import { BaseMicroPage } from '../pages/base-micro-page.ts';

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
  // 1) 原生正常点击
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

  // 2) disabled 按钮严禁盲点（即便是坐标兜底也不允许绕过 disabled）
  await assert.rejects(
    () =>
      driver1.safeClick({
        waitFor: async () => {},
        isDisabled: async () => true,
        click: async () => {},
      } as any),
    /disabled/,
  );

  // 3) 引导遮罩拦截 -> 清引导 -> 重试原生成功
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

  // 4) 跨 Realm 误判 target_covered（无引导遮罩）-> 降级 boundingBox 中心硬件鼠标点击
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

  // 1) 纯英文/数字 -> pressSequentially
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

  // 2) 中文 + 存在可用同源隐藏 iframe -> iframe-realm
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

  // 3) 中文 + 无同源隐藏 iframe -> ime-composition 兜底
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

  // 4) 回读值不匹配必须显式报错（防假填）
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

  // 超时未捕获接口必须抛出 NO_API 拦截异常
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

  // 安全红线：拒绝删除非 AUTO_ 前缀的真实业务数据
  await assert.rejects(() => session.safeDeleteAutoRecord('/api/demo/1', '真实业务记录'), /安全拦截/);
  const delRes = await session.safeDeleteAutoRecord('/api/demo/99', 'AUTO_WB_20261212');
  assert.equal(delRes.ok, true);
  assert.equal(deletedEndpoint, '/api/demo/99');
  await session.dispose();
});

await runTest('resolveCdpTargetPage: 优先命中业务路由标签页（不盲拿 about:blank pages()[0]）', async () => {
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
});

await runTest('ElementPlusAdapter: Teleport 可见弹层选值 + 只读容器点击 + 弹层收起校验', async () => {
  let containerClicked = false;
  let optionClicked = false;
  const mockPage: any = {
    evaluate: async (fn: any) => (String(fn).includes('__WB_MSGS__') ? [] : 0),
    waitForTimeout: async () => {},
    locator: (sel: string) => {
      if (sel.includes('aria-hidden="false"')) {
        return {
          filter: () => ({
            filter: () => ({
              first: () => ({
                waitFor: async () => {},
                isDisabled: async () => false,
                evaluate: async () => {},
                innerText: async () => '示例选项A',
                click: async () => {
                  optionClicked = true;
                },
              }),
            }),
            first: () => ({
              waitFor: async () => {},
              isDisabled: async () => false,
              evaluate: async () => {},
              innerText: async () => '示例选项A',
              click: async () => {
                optionClicked = true;
              },
            }),
          }),
          first: () => ({ isVisible: async () => false }),
        };
      }
      return { first: () => ({ isVisible: async () => false }) };
    },
  };
  const mockScope: any = {
    locator: () => ({
      filter: () => ({
        locator: () => ({
          first: () => ({
            waitFor: async () => {},
            isDisabled: async () => false,
            evaluate: async () => {},
            click: async () => {
              containerClicked = true;
            },
          }),
        }),
      }),
    }),
  };

  const ep = new ElementPlusAdapter(mockPage);
  const res = await ep.selectOption(mockScope, '所属组织', '示例选项A');
  assert.equal(containerClicked, true);
  assert.equal(optionClicked, true);
  assert.equal(res.pickedText, '示例选项A');
  assert.equal(res.popperClosed, true);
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

  // 1) micro-app[name="..."] 精确隔离
  const resolved: any = await pageObj.resolveScope();
  assert.equal(resolved.__scoped, 'sub-app-demo');

  // 2) 高危按钮红线拦截
  await assert.rejects(() => pageObj.clickButton(mockPage, '提交'), /安全拦截/);
  await assert.rejects(() => pageObj.clickButton(mockPage, '删除'), /安全拦截/);

  // 3) saveDraft 0 请求且无校验错误/无 toast -> 标 suspectBug=true，saved=false（绝不假绿）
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

await runTest('security: poc-framework 全目录高危凭据与内部业务标识脱敏扫描', () => {
  const walk = (dir: string): string[] => {
    const out: string[] = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', 'playwright-report', 'test-results'].includes(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...walk(full));
      else out.push(full);
    }
    return out;
  };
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
