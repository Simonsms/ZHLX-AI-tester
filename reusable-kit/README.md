# `reusable-kit`：纯内网 Web 自动化测试可复用核心组件包

> **定位**：面向纯内网离线桌面环境的企业微前端 Web 自动化测试零件库，集成了零依赖 Excel 解析、四态防假绿单文件 HTML 报告、原子增量落盘与 22 大微前端实战排坑 Helper。  
> **依赖策略**：除 `web-e2e-helper.mjs` 运行时需宿主机已有 Playwright 外，其余模块 **0 第三方 npm 依赖**，纯 Node 20+/24 离线直跑。  
> **安全红线**：本目录 **不包含** 任何硬编码密码、内网真实域名/IP、业务系统内部代号、个人用户路径、OAuth 凭据或验证码自动绕过逻辑。

---

## 模块清单

| 文件 | 能力说明 | 设计要点 |
| :--- | :--- | :--- |
| [src/xlsx-parser.mjs](./src/xlsx-parser.mjs) | 纯 Node (`node:zlib`) 零依赖 `.xlsx` 读取器 | 支持旧版二进制 OLE `.xls` 文件头识别与友好报错提示；支持十六进制 XML 实体解码（`&#x...;`） |
| [src/case-loader.mjs](./src/case-loader.mjs) | `.xlsx` / `.csv` / `.tsv` / `.json` 统一用例加载与摘要 | 支持多行引号 CSV 解析；兼容常见中英文表头别名；支持 `only` / `limit` / `filter` |
| [src/report-generator.mjs](./src/report-generator.mjs) | 单文件自包含 HTML 验收报告 + 原子增量 JSON 落盘 | 支持 ADR-07 四态分类（`PASS` / `FAIL_LOCATOR` / `FIX_CASE` / `SUSPECT_BUG`）；内置前端筛选与展开收起；原子临时文件 rename 落盘防崩溃损坏 |
| [src/web-e2e-helper.mjs](./src/web-e2e-helper.mjs) | 企业微前端（`micro-app` / `iframe` + Vue 3 + Element Plus）全套排坑 Helper | 完整覆盖 **22 大实测坑位（P1~P22）**（见 [microapp-pitfalls-playbook.md](../docs/microapp-pitfalls-playbook.md)）：CDP 多标签页复用、`driver.js` + `el-tour` 双重遮罩清理、零硬编码登录（含 P11a 非标准租户异步轮询、`resolveTenantName` 匿名自发现、纯 `<span>` 协议点【我已阅读】、动态账号 placeholder 正则、首击竞态重试与 P19 欢迎 toast 识别）、路由直达防抽屉收起、双态微前端异步探测、树形末级叶子选择、P20 XPath 1.0 union 按标签锚定、校验自错隔离、「更多」回退、红框截图、主文档网络去噪审计（`api=0` 必标 `NO_API`）、`waitForListReady`、快照去噪控 ≤150 行、双通道免重登（`saveDualAuthState` / `ensureAppLoggedIn`）、**P21 只读 `.el-select` 容器点击（`selectReadonlyOption`）**与 **P22 3s toast 双通道记录器（`installToastRecorder`/`waitForToastMatch`）** |
| [src/utils.mjs](./src/utils.mjs) | 时间戳、HTML 安全转义、`AUTO_` 测试数据命名 | 提供 `safeDataName()` 规范测试数据前缀 |
| [examples/playwright.config.mjs](./examples/playwright.config.mjs) | `examples/` 专用 Playwright 离线配置 | 复用宿主机本机 Chrome，失败自动留截图与 Trace |
| [examples/save-auth.mjs](./examples/save-auth.mjs) | **双通道免登录态一键保存工具（P18）** | 支持**手动登录窗口 / CDP 抓态 / 自动登录**三种模式，一键保存 `cookies + localStorage + sessionStorage` 至 `.auth/app-auth.json`（`0600` 权限） |
| [examples/list-init.spec.mjs](./examples/list-init.spec.mjs) | 列表初始化 P0 无假绿标准模板 | 已接入 `ensureAppLoggedIn()` 双通道免重登（缓存失效自动回退重登）；复用 `createApiAuditor` + `waitForListReady` + 强断言 |
| [examples/entity-create.spec.mjs](./examples/entity-create.spec.mjs) | 实体新增写操作 P0 闭环黄金模板 | 已接入 `ensureAppLoggedIn()` 双通道免重登 + `installToastRecorder`/`waitForToastMatch`（P22）；新增 → 只读下拉选择（P21）→ `POST 2xx` + toast → 列表精准命中 |
| [examples/crud-draft.spec.mjs](./examples/crud-draft.spec.mjs) | 通用表单新增暂存 P0 写操作模板 | 已接入 `ensureAppLoggedIn()` 双通道免重登与 P22 双通道 toast；覆盖左侧锚点、按标签填必填、`AUTO_` 命名与「保存 0 请求」显式 `SUSPECT_BUG` 真实失败检测 |
| [test/selftest.mjs](./test/selftest.mjs) | 离线自动化单元测试 + 全仓脱敏红线扫描（**13/13 PASS**） | 无需网络和浏览器即可验证全部模块、P1~P22 核心逻辑（含双通道免重登全链路）与脱敏红线 |

---

## 快速使用示例

### 1. 运行离线自检与脱敏扫描
```bash
node test/selftest.mjs
```

### 2. 读取 Excel / CSV 用例集（供 WorkBuddy 或测试脚本消费）
```js
import { loadCases, summarizeCases } from './src/index.mjs';

const cases = loadCases('./cases.xlsx', { limit: 10 });
console.log(summarizeCases(cases));
```

### 3. 在 Playwright 脚本中复用微前端 Helper
```js
import {
  connectOrLaunchBrowser,
  dismissDriverGuide,
  resolveMicroAppFrame,
  locateInputByLabel,
  captureAnnotatedScreenshot,
  safeDataName,
} from './src/index.mjs';

// 模式 A：CDP 直连本机已登录 Chrome（推荐单体试用期）
//   export TEST_CDP_URL=http://127.0.0.1:9222
// 模式 B：复用本机 Chrome + 双通道认证文件（推荐无人值守回归）
//   export TEST_CHROME_PATH=/usr/bin/google-chrome
const session = await connectOrLaunchBrowser({ storageState: './auth.json' });
try {
  const { page } = session;
  await dismissDriverGuide(page);
  const bizFrame = await resolveMicroAppFrame(page);

  const nameInput = locateInputByLabel(bizFrame, '计划名称');
  await nameInput.fill(safeDataName('AUTO_WB'));

  await captureAnnotatedScreenshot(page, {
    locator: nameInput,
    scope: bizFrame,
    badgeText: '计划名称',
    outPath: './reports/evidence/001_pass.png',
  });
} finally {
  await session.close();
}
```

### 4. 生成单文件离线 HTML 验收报告 + 增量落盘
```js
import { writeIncrementalResults, renderReport } from './src/index.mjs';

writeIncrementalResults('./reports/results_run1.json', { summary, results }, { partial: false });
const { outPath, embeddedImages } = renderReport(
  { summary, results, profile: { name: '示例业务模块' } },
  { outPath: './reports/acceptance_report.html', evidenceBaseDir: './reports' },
);
```
