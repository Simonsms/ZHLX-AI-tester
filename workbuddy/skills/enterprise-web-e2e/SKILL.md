---
name: enterprise-web-e2e
description: 纯内网企业 Web 系统（微前端 micro-app / iframe + Vue 3 + Element Plus）自动化测试技能。当测试工程师在 WorkBuddy 中执行用例探索、沉淀 Playwright .spec 脚本、重构 codegen 录制脚本、执行 --repeat-each=3 离线回归或对失败结果进行四态防假绿归因时触发。
---

# 企业微前端纯内网 Web 自动化测试标准作业规范（WorkBuddy Skill v1.1 定型版）

本技能已通过纯内网离线环境 + WorkBuddy 客户端导入及真机 P0 读写闭环验收（列表 `6/6 PASS` + 写操作新增保存回查 `3/3 PASS` + 假绿拦截实证），目标是将人工冻结核心断言的 P0/P1 用例稳定沉淀为 **0 算力可复现的 `.spec.mjs` / `.spec.ts` 回归资产**，严防“假绿”与高危误操作。

---

## 一、最高优先级红线（违反即判无效）

1. **严禁“假绿”与弱化断言**
   - 严禁为了跑绿而修改、删除、跳过用例中**人工冻结的核心业务断言**。
   - 严禁写出 `expect(true).toBe(true)` 或仅 `console.log` / `annotations.push` 却让异常用例返回 PASS（退出码 0）。
   - 业务接口响应捕获数为 `0`（`api=0`）时，**严禁判为 `ALL_2xx`**，必须判为 `NO_API` 并阻断或失败。
   - 表单校验测试必须精确检查目标字段自身 `.el-form-item__error`（区分 `selfError` 与 `otherErrors`），严禁用其他必填项报错冒充当前字段通过。
2. **强制四态分流（遇到预期偏差时停止凑绿）**
   - **`PASS`**：全部核心断言与业务接口 2xx 通过，且 `--repeat-each=3` 达标。
   - **`FAIL_LOCATOR`**：仅文案微调或定位器失效、业务语义不变 → 修复语义定位器后重跑。
   - **`FIX_CASE`**：用例字段/分页条数/流程与真实系统版本不一致（如用例写每页 20 条而系统为 10 条）→ 停止修改脚本凑数据，原样退回用例修订。
   - **`SUSPECT_BUG`**：业务接口 5xx/504、点击保存 0 请求无反馈、校验缺失或编号未生成 → 在脚本中标 `test.fixme()` 或保留真实失败 + 附加 `SUSPECT_BUG` 注解、保留截图/Trace/响应证据。
3. **写操作与凭据安全红线**
   - **严禁硬编码密码、内网真实域名或真实租户全称进脚本/报告**；统一经环境变量 `APP_BASE_URL`、`APP_TENANT`、`APP_USER`、`APP_PASS` 注入。
   - **严禁编写或调用滑块验证码自动破解逻辑**。
   - 测试新建数据一律带 `AUTO_WB_<时间戳>` 前缀；试点期**仅允许暂存/保存草稿**，严禁点击「提交」「外部推送」「作废」「删除」（非 `AUTO_` 草稿数据绝对禁碰）；未知弹窗一律点「取消」。
   - **纯内网严禁执行 `npx` 或联网安装依赖**，一律调用本机已预置的离线 Node 与 `node_modules`。

---

## 二、登录态与运行环境选择策略（双通道免登录已标配）

按使用场景选择（**自动化回放默认启用双通道免重登**）：
1. **方式 ①（标准回归推荐 · 标配）：双通道免重登（`ensureAppLoggedIn()` + `save-auth.mjs`）**：
   - 实证部分微前端框架会将登录 token（`<app-prefix>:token` / `<app-prefix>:refresh_token`）落在 **`sessionStorage` + `cookie`** 双处。
   - **前期手动存态**：运行 `APP_BASE_URL="http://<host>" node ./reusable-kit/examples/save-auth.mjs` 打开浏览器人工完成一次登录（兼容滑块/扫码），自动落盘 `.auth/app-auth.json`（权限 `0600`，`.gitignore` 屏蔽）；之后跑所有脚本**无需账号密码环境变量、免重复登录直接开跑**。
   - **全自动首登复用**：脚本内直接调用 `ensureAppLoggedIn(context, page, { authFile })`——首条自动登录并缓存 `.auth/app-auth.json`，第 2~N 条秒级复用（耗时大幅压低）；若 token 过期被踢回 `/login`，自动回退重登并刷新缓存。
2. **方式 ②（单体交互探索推荐）：CDP 直连本机已登录 Chrome**（`--cdp-endpoint http://127.0.0.1:9222`），也可传 `TEST_CDP_URL` 配合 `save-auth.mjs` 一秒抓取双通道快照。
3. **方式 ③（单次强刷新登录）**：传入 `forceFreshLogin: true` 直接走 `loginApp()` + `resolveTenantName()`（未设 `APP_TENANT` 时匿名拉 `APP_TENANT_API` 内存自发现，零租户硬编码）。

---

## 三、微前端 22 大实测排坑纪律（写脚本与探索必守）

所有沉淀脚本优先 `import` `reusable-kit/src/index.mjs` 对应 Helper，禁止重复造轮子：

| 类别 | 强制执行规则 | 优先复用 Helper |
| :--- | :--- | :--- |
| **引导遮罩（P1/P16）** | 上下文常驻清理 **`driver.js` + Element Plus `.el-tour` / `.el-tour__hollow`**；**展开任何下拉前先清引导**，防下拉瞬间收起 | `installGuideBlocker()`<br>`dismissDriverGuide()`<br>`robustClick()` |
| **登录链路（P2/P3/P11a/P12/P15/P19）** | 租户下拉禁锁 `.el-select-dropdown`，改用**异步轮询 `waitFor`** 回退角色/文本/`li`；未传 `APP_TENANT` 可用 `resolveTenantName()` 内存自发现；切租户后必等整页重载 + 再清遮罩；账号框用正则 `/请输入(您的)?账[户号]/`；纯 `<span>`《用户协议》须点开「用户须知」后精确点 **【我已阅读】**（禁点 `×`）；点登录内置 3 次首击重试；**登录成功欢迎 toast（「晚上好,欢迎回来！」）不得误判为失败告警（P19）** | `loginApp()`<br>`selectTenantOption()`<br>`resolveTenantName()`<br>`acceptUserAgreementIfPresent()` |
| **路由与微前端（P4/P5/P13/P18）** | 模块切换与回列表**优先 `page.goto` 路由直达**（避免「业务域」抽屉导航后自动收起或残留遮挡）；SPA 首屏慢挂载须等 `waitForMicroAppReady()` 后再 snapshot；双态微前端（主文档 `<micro-app>` / 子 `iframe`）走异步探测 | `navigateToModuleRoute()`<br>`resolveMicroAppFrame()`<br>`waitForMicroAppReady()` |
| **定位与表单操作（P6/P7/P8/P9/P20/P21）** | **严禁 `getByPlaceholder('请输入')`**，一律用 `locateInputByLabel()`（XPath 1.0 union 同时兼容 `.el-form-item` 与列表 `span` 兄弟 `<input>`，P20）；**只读 `el-select` 下拉框须点外层 `.el-select` 容器避开 placeholder 遮挡（P21）**；文本首选 `fill()`、点击首选原生 `click()`；长表单点左侧「区域导航」锚点并居中滚动避开底部悬浮栏；校验错误区分自错/他错 | `locateInputByLabel()`<br>`selectReadonlyOption()`<br>`clickSectionAnchor()`<br>`scrollCenterAndClick()`<br>`pickTreeLeaf()`<br>`clickToolbarOrMoreAction()`<br>`readFieldValidationError()` |
| **快照、网络审计与 Toast（P10/P13/P14/P17/P22）** | 列表保持 10 条/页（≤20 行）；快照先去噪折叠（剔除 `aria-live` 重复行与快捷岛），**单次 ≤150 行**；网络审计挂主文档 `page.on('response')` 并过滤全局轮询噪声；**禁固定 sleep 数行**，先挂 `waitForResponse` 再触发查询；`api=0` 必标 `NO_API`；**3s 短寿命「保存成功」toast 须提前挂 `MutationObserver` 写 `sessionStorage` 再双通道断言（P22）** | `filterSnapshotNoise()`<br>`createApiAuditor()`<br>`waitForListReady()`<br>`installToastRecorder()`<br>`clearRecordedToasts()`<br>`waitForToastMatch()` |

---

## 四、标准 4 步执行工作流（SOP）

### 第 1 步：前置体检与用例冻结确认
- 确认当前工作目录已挂载离线 `node_modules` 软链与 `playwright.config.mjs`（写操作模板可直接使用 `reusable-kit/examples/playwright.config.mjs`）。
- 读取待测用例（可用 `reusable-kit` 的 `loadCases()` 读 `.xlsx`/`.csv`），在操作浏览器前先复述并锁定**不可篡改的核心断言清单**。

### 第 2 步：受控探索（或 `codegen` 录制接管）
- **MCP 探索模式**：优先用 `browser_snapshot` 文本定位（严禁用截图代替常规定位），单次快照超 150 行先做分页或 `filterSnapshotNoise` 过滤；同一元素连续 2 次定位失败立刻停止报告。
- **止损线界定**：**单条业务用例交互探索上限 5 分钟**（一次性登录链路调试沉淀后不计入单用例止损）；超时或遇复杂组件，立即切保底路线——由人工用 `playwright codegen` 1 分钟录制原始操作，再由本技能重构补断言。

### 第 3 步：沉淀确定性 `.spec.mjs` 回归脚本
- 参考已真机实证的黄金范例沉淀脚本：
  - 只读列表初始化类：`reusable-kit/examples/list-init.spec.mjs`（真机 `6/6 PASS`）
  - 写操作新增保存回查类：`reusable-kit/examples/entity-create.spec.mjs`（真机 `3/3 PASS`）与通用草稿模板 `reusable-kit/examples/crud-draft.spec.mjs`
- 必须满足：
  1. 复用 `reusable-kit/src/index.mjs` Helper；
  2. 显式断言目标 URL、业务 API 真实捕获且 2xx（`NO_API` 必失败）、核心业务字段/toast/编号/回查结果；
  3. 凭据与环境参数全部走环境变量（含 `resolveTenantName()` 匿名自发现），0 明文落盘；
  4. 写操作造数一律带 `AUTO_WB_` 前缀，脚本结束后在回执中列出造数编号供人工清理。

### 第 4 步：离线 3 次连续回放验收与报告输出
- 在本地终端执行 0 算力纯 Playwright 回放（`--repeat-each=3`）：
  ```bash
  PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    node ./node_modules/@playwright/test/cli.js test ./tests/<target>.spec.mjs \
    --config=./playwright.config.mjs --repeat-each=3
  ```
- **验收线**：3 次连续回放通过率 **≥ 90%**（3/3 最佳）、核心断言零篡改。
- 如需批量验收汇报，调用 `reusable-kit` 的 `writeIncrementalResults()` 与 `renderReport()` 输出单文件红框 HTML 报告（四态统计）。

---

## 五、标准汇报格式（每次交付必须包含）

1. **最终判定**：`PASS` / `FAIL_LOCATOR` / `FIX_CASE` / `SUSPECT_BUG` / `BLOCKED`
2. **耗时统计**：探索/重构耗时（单列一次性登录耗时）vs `--repeat-each=3` 纯脚本回放耗时
3. **步骤与断言核对表**：`步骤 | 期望 | 实际 | 状态`
4. **网络审计摘要**：业务 API 捕获数、状态码、已去噪全局轮询数（若 `api=0` 必须标红报警）
5. **沉淀资产路径与原始回放退出码**：脚本路径、`--repeat-each=3` 通过数（如 `3/3`）、失败 Trace/截图路径（若有）
