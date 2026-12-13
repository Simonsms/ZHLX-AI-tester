# Web 自动化测试方案演进与微前端 PoC 验证指南（`poc` 分支）

> **分支说明**：本指南对应 `poc` 分支新增的 [`poc-framework/`](../poc-framework/package.json)。它保持 `main`（V1.0）底座不变，将开源项目 [DrissionPage](https://github.com/g1879/DrissionPage) 最受好评的三大工程设计精华，以 **Playwright TypeScript + 商业友好（Apache-2.0）** 方式落地，并与 V1.0 沉淀的 22 条微前端排坑纪律（[microapp-pitfalls-playbook.md](./microapp-pitfalls-playbook.md)）及双通道免重登深度融合。

---

## 1. 选型背景与核心结论

### 1.1 技术栈与被测系统特征
- **团队技术栈**：TypeScript + Java（Java 侧承担后端造数接口、数据清理与 CI 调度，通过 HTTP 与测试层协同）。
- **被测系统特征**：复杂企业 B 端后台管理系统，采用 `micro-app` 微前端架构的 `iframe` 沙箱模式，子应用技术栈为 Vue 3 + Element Plus。

### 1.2 为何“借鉴 DrissionPage 精华”而非直接引入其 Python 库

| 维度 | DrissionPage | Playwright (TypeScript) | Selenium |
| :--- | :--- | :--- | :--- |
| **底层机制** | 自研内核，基于 CDP 直连 | 协议直连（CDP 等），免外部驱动 | W3C WebDriver，需匹配浏览器驱动 |
| **浏览器覆盖** | 仅 Chromium 系 | Chromium / Firefox / WebKit | 主流浏览器全覆盖 |
| **核心优势** | 语法极简、UI+接口融合、调试顺手 | 自动等待强、BrowserContext 隔离、原生 Trace 与并发 | 历史沉淀深、多语言标准生态成熟 |
| **商用许可** | 自 2024-12 起改为仅限个人学习与非盈利，**商用需授权（一票否决）** | **Apache-2.0（商用友好）** | Apache-2.0（商用友好） |
| **企业测试适配** | 缺少原生断言体系、Trace Viewer 与成熟并发隔离生态 | 现代 Web/SPA 及微前端企业级测试首选 | 存量项目维护场景 |

### 1.3 吸收 DrissionPage 的三大精华 + 融合 V1.0 实战增强

| DrissionPage 设计精华 | `poc-framework/` 落地模块 | 相比初版调研原型新增的 V1.0 实测增强 |
| :--- | :--- | :--- |
| **1. 强韧元素交互（破跨 Realm 拦截）** | [`core/micro-app-driver.ts`](../poc-framework/core/micro-app-driver.ts) | `safeClick` 集成 P1/P16（先清 `driver.js` + `el-tour` 遮罩）+ **拒绝盲点 `disabled` 按钮** + P9 视口居中滚避底部悬浮栏 + 硬件坐标兜底；`safeFill` 覆盖 ASCII 真按键、中文同 Realm 隐藏 `iframe` 注入与 IME 合成事件 + 回读强校验；`clickAndWaitApi` 防 `NO_API` 假绿 |
| **2. UI + API 会话共享（ChromiumPage + SessionPage）** | [`core/hybrid-api.ts`](../poc-framework/core/hybrid-api.ts) | 解决初版原型仅读 `localStorage` 会扑空的问题：结合 P18 实测升级为 **`sessionStorage → localStorage → cookies` 全通道自动探测** + 完整 Cookie 同步；新增 `safeDeleteAutoRecord` 强制校验 `AUTO_` 前缀防误删真实业务数据 |
| **3. 本地已打开 Chrome 秒级接管热调试** | [`core/cdp-helper.ts`](../poc-framework/core/cdp-helper.ts) & [`core/fixtures.ts`](../poc-framework/core/fixtures.ts) | 修复盲取 `pages()[0]` 易拿到 `about:blank` 的坑，按 `POC_LIST_ROUTE` 精准挑选活跃业务标签页且断开绝不关用户 Chrome；内置 `ensureLocalNoProxy` 自动免疫企业 `http_proxy` 劫持 `127.0.0.1:9222`；**未设 `DEBUG_CDP` 时自动无缝切回 V1.0 双通道免重登（`.auth/app-auth.json`）** |
| **4. 面向业务的极简 POM 封装** | [`components/element-plus.ts`](../poc-framework/components/element-plus.ts) & [`pages/base-micro-page.ts`](../poc-framework/pages/base-micro-page.ts) | `BaseMicroPage` 同时支持 `micro-app[name="..."]` keep-alive 隔离与双 Frame 延迟挂载轮询（`waitForReadyScope` 防首跑抖动，带 `readyButtonRe` 时自动压缩固定等待至 200ms）；`ElementPlusAdapter` 使用单条同 Frame XPath 兼容标准表单 `.el-form-item` 与无 `.el-form-item` 搜索栏，**硬排除 `.el-pagination` 分页器与跨字段错配**（回退命中记 `WARN_FALLBACK` 并提供 `probeSelect` 预检），支持 `[子 Frame, 主文档 Page]` 双作用域 Teleport 弹层定位与诊断；内置 P7/P20 标签锚定、P21 只读下拉容器、P22 3s Toast 双通道捕获、P8 字段自错隔离与「0 请求标 `SUSPECT_BUG`」防假绿机制 |

---

## 2. 微前端 `micro-app` iframe 沙箱痛点根因回顾

当子应用 DOM 物理渲染在主文档 `<micro-app>` 标签内、而 Vue 3 + Element Plus 运行在隐藏 `iframe` 沙箱内时，主文档 `window` 与子应用 `iframe` 之间存在 **跨 Realm（双执行上下文）** 原型断裂：
1. **点击误报 `target_covered`**：依赖 `hit instanceof Node` 或严格 `frameId` 一致性的驱动会在跨 Realm 时误判被遮挡 → `MicroAppDriver.safeClick` 先清理引导遮罩、核验非 `disabled`，必要时自动降级为 `boundingBox()` 中心硬件坐标 `page.mouse.click(cx, cy)` 绕过跨 Realm 校验。
2. **输入不触发 Vue 3 `v-model`**：主文档上下文构造的 `Event` 经代理层后可能无法唤醒子应用响应式监听 → `MicroAppDriver.safeFill` 对 ASCII 使用真键盘序列 `pressSequentially`，对中文优先使用子应用隐藏 `iframe.contentWindow` 同 Realm 原型 setter + `Event`，无隐藏 iframe 时降级为模拟 IME 合成事件周期，并在失焦后强制回读断言。

---

## 3. 目录结构

```text
poc-framework/
├── package.json                  # 离线单测与 Playwright 运行脚本
├── tsconfig.json                 # strict TypeScript 配置（allowImportingTsExtensions + noEmit）
├── playwright.config.ts          # 自动适配 DEBUG_CDP 热调试与隔离免重登双模式
├── start-chrome-cdp.sh           # 一键启动 9222 远程调试 Chrome（Linux/麒麟/macOS）
├── run-poc.sh                    # 一键离线执行 --selftest / CDP 热调试 / 批量回归（零 npx）
├── core/
│   ├── cdp-helper.ts             # CDP 多标签页精准匹配（不关用户 Chrome）+ ensureLocalNoProxy
│   ├── fixtures.ts               # 统一 Fixture 入口：appPage / driver / ep / api / ledger / visual / auditor + 多角色快照
│   ├── micro-app-driver.ts       # 沙箱交互层：safeClick / safeFill / clickAndWaitApi
│   ├── hybrid-api.ts             # UI+API 四通道共享会话（含 page.on('request') 被动嗅探与脱敏指纹）+ AUTO_ 安全清理护栏
│   ├── seed-ledger.ts            # AUTO_ 造数台账、LIFO 逆序回滚与 HAR/cURL 脱敏造数解析器
│   └── visual-fallback.ts        # 按需懒加载 Midscene 局部视觉兜底插件（PlaywrightAgent(appPage, cache)，禁 aiAct/aiAssert）
├── components/
│   └── element-plus.ts           # Element Plus Teleport 下拉 / 只读下拉 / 防分页器与跨字段假绿 / 自错隔离 / 双通道 Toast
├── pages/
│   ├── base-micro-page.ts        # MicroAppPage 基类（作用域隔离 + 极简语义 DSL + 防假绿草稿保存）
│   └── demo-entity.page.ts       # 极简业务 Page Object 样板（含 UI 草稿保存 + API Seed 深链提速双范例）
├── tests/
│   ├── auth.setup.ts             # 全局双通道免登录态生成（.auth/app-auth.json）
│   └── poc-verify.spec.ts        # 6 项现场验收 Checklist 验证套件
└── test/
    └── selftest.ts               # 零浏览器/零网络离线单元测试 + 35B 护栏与脱敏扫描（17/17 PASS）
```

---

## 4. 快速启动与现场测试步骤（3 分钟跑起来）

### 4.1 先跑零依赖离线自检（验证本地 Node 与代码完整性）

```bash
bash ./poc-framework/run-poc.sh --selftest
# 或（Node 22.18+ / 24+）：
node ./poc-framework/test/selftest.ts
```

### 4.2 模式 A（推荐本地开发调试）：DrissionPage 式 CDP 热接管本机 Chrome

1. **以 9222 调试端口启动本机 Chrome 并手动登录业务系统**：
   - **Linux / 银河麒麟 V10 / macOS**：
     ```bash
     bash ./poc-framework/start-chrome-cdp.sh "http://<internal-host>"
     ```
   - **Windows (PowerShell)**：
     ```powershell
     & "C:\Program Files\Google\Chrome\Application\chrome.exe" `
       --remote-debugging-port=9222 `
       --user-data-dir="C:\temp\chrome-e2e-debug" `
       --ignore-certificate-errors
     ```
2. **在弹出的 Chrome 中手动完成登录并停留在待测模块页面**。
3. **以热接管模式运行 6 项现场 PoC 验收套件**（按你的目标页面调整 env，**不关闭浏览器、不掉登录态**）：
   ```bash
   DEBUG_CDP="http://127.0.0.1:9222" \
   POC_SUBAPP_NAME="<可选子应用name>" \
   POC_LIST_ROUTE="/app/demo/resource/list" \
   POC_LIST_API_RE="/api/.*/page" \
   POC_CLICK_BTN_NAME="新增" \
   POC_INPUT_LABEL="名称" \
   POC_SELECT_LABEL="所属组织" \
   POC_API_HEALTH_PATH="/api/user/current" \
     bash ./poc-framework/run-poc.sh
   ```

### 4.3 模式 B（团队回归 / CI）：双通道免重登隔离回放（`--repeat 3`）

```bash
# 1) 提前手动登录保存一次双通道登录态（cookies + localStorage + sessionStorage）
APP_BASE_URL="http://<internal-host>" node ./reusable-kit/examples/save-auth.mjs

# 2) 不设 DEBUG_CDP，自动走隔离上下文 + 双通道免重登连跑 3 次
APP_BASE_URL="http://<internal-host>" \
POC_LIST_ROUTE="/app/demo/resource/list" \
POC_API_HEALTH_PATH="/api/user/current" \
  bash ./poc-framework/run-poc.sh --repeat 3
```

---

## 5. 现场验收 Checklist（6 项实测对照）

| 序号 | 验证项 | 验证动作 | 预期通过标准 | 异常排查方向 |
| :---: | :--- | :--- | :--- | :--- |
| **1** | 本地浏览器接管 | 设置 `DEBUG_CDP=http://127.0.0.1:9222` 运行 | 直接在已登录 Chrome 业务标签页执行，不重开窗口、不掉登录态 | 检查 9222 端口占用；确认启动 Chrome 带了独立 `--user-data-dir` |
| **2** | 沙箱按钮点击 | `driver.safeClick` 点击目标按钮 | 稳定触发回调，无 `target_covered` 误报；报告注解可见策略（`native` / `after-dismiss-guide` / `coordinate-fallback`） | 检查按钮是否处于 `disabled`（P6 前置树节点未选）或正在动画移位 |
| **3** | Vue 3 英文 + 中文输入 | `driver.safeFill` 输入 ASCII 与中文并失焦回读 | 无乱码、无吞字，失焦回读一致，提交 Payload 与输入完全一致 | 查看注解 `ZH_FILL_STRATEGY`（`iframe-realm` 或 `ime-composition`）；必要时显式指定 `POC_IFRAME_SELECTOR` |
| **4** | Element Plus Teleport 交互 | `ep.selectOption` 选下拉项 | 正确选中可见 `.el-popper[aria-hidden="false"]` 选项且弹层收起 | 检查是否被引导遮罩拦截，或确认下拉组件是否为只读 `.el-select` |
| **5** | UI + API 会话共享 | `api.getJson(POC_API_HEALTH_PATH)` 请求业务接口 | 返回 HTTP 200 且具备当前登录用户权限 | 查看报告注解 `HYBRID_AUTH_SOURCE`；如系统用自定义头（如 `X-Token`），设置 `APP_TOKEN_HEADER` / `APP_TOKEN_KEYS` |
| **6** | 极简 POM 列表防假绿 | `pageObj.searchList` 触发查询 | 真实捕获目标列表接口 2xx（`matched=true`）、审计为 `ALL_2xx`、非预期空表不静默放行 | 核对 `POC_LIST_API_RE` 与当前列表分页接口路径是否匹配 |
