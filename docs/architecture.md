# ZHLX-AI-tester：纯内网 Web AI 自动化测试架构设计与决策记录

> **定位**：面向纯内网离线环境（如银河麒麟桌面 V10 SP1 / Linux + 本地 Chrome + 私有化大模型网关）的企业 Web UI AI 辅助自动化测试架构基线与 ADR 决策记录。

---

## 1. 目标、范围与两阶段演进路线

- **核心目标**：建立一套**稳定、0 算力确定性回归、严防“假绿”**的 AI 辅助 Web UI 自动化测试体系——AI 负责探索、脚本沉淀与失败归因，日常高频回归执行确定性 Playwright 脚本。
- **两阶段演进路径**：
  1. **阶段 1（测试团队单体试用 · V1.0 已打通）**：以 **WorkBuddy** 为统一 Agent 入口，每人本机使用离线 Playwright 依赖 + 团队统一 `SKILL.md` + 本地 `stdio` MCP（或 CDP 直连已登录 Chrome），完成核心 P0/P1 用例探索并沉淀为标准 `.spec.mjs` / `.spec.ts` 回归资产。
  2. **阶段 2（内网公共测试 MCP 服务 · 规划中）**：基于同一套 TypeScript / Node.js 栈薄封装业务级测试 MCP Server（异步任务 `start_test_job` / `get_test_job_result`、代码层 URL/写操作白名单硬护栏、防假绿校验、Streamable HTTP/SSE 共享接入），向团队和 CI 开放，上层 `SKILL.md` 与使用习惯平滑兼容。

---

## 2. 5 层可用技术栈

| 层级 | 可用技术栈选项 | 选型取舍（针对企业 Web 测试） |
| :--- | :--- | :--- |
| **1. 执行驱动层** | • Web：**`Playwright`**、CDP、Puppeteer、Selenium<br>• Mobile：`Maestro`、`ADB / HDC`、Appium<br>• Desktop：`AT-SPI`（Linux）/ `UIA`（Win） | **Web 锁定 `Playwright`**：自动等待、上下文隔离、内置 Trace/截图/录像、直接复用宿主机 Chrome，实测完美兼容微前端（`micro-app` iframe 沙箱 + Vue 3 + Element Plus） |
| **2. 页面感知层** | • 结构感知：**无障碍树（a11y tree + ref）**<br>• 视觉感知：**VLM 坐标定位**（`Qwen4` / `UI-TARS`）<br>• 运行时观测：主文档 `page.on('response')` / Console | **首选「a11y 树为主 + VLM 局部兜底」**：常规表单用 a11y 省 Token、稳且准；遇 Canvas / 纯图标按钮再调 VLM；网络审计挂主文档并去噪 |
| **3. 服务与编排层** | • **方案 A（推荐）**：**TypeScript / Node.js** + `@modelcontextprotocol/sdk` + 异步队列<br>• **方案 B**：**Python** + FastAPI + `mcp` SDK + LangGraph | **Web 优先 TS/Node**：与 Playwright 同语言零跨进程桥接；仅当未来深度对接桌面/移动端模型或 Python 平台时再按需引入方案 B |
| **4. 资产与确定性层** | • 回归脚本：**`@playwright/test`（`.spec.mjs` / `.spec.ts`）**<br>• 通用零件库：**`reusable-kit/`**（零依赖 Excel 解析、四态单文件 HTML 报告、微前端排坑 Helper）<br>• 证据层：Playwright Trace（`.zip`）+ 红框截图 + 接口状态日志 | **必须有确定性资产层**：AI 负责探索、编写与归因，高频回归跑纯脚本（**0 模型算力消耗、结果可复现**） |
| **5. 模型底座层** | • 通用多模态 + Tool Calling：内网私有化 `Qwen4-35B-A3B-AWQ` 类模型<br>• 专用 GUI 视觉模型：`UI-TARS`<br>• 推理与网关：`vLLM` + OpenAI 兼容网关 | 实测 `Qwen4-35B-A3B-AWQ`（默认关闭思考）Tool Calling **40/40（100%）**、`1.04s`、视觉 bbox **3/3**，已同时满足结构化工具调用与局部视觉定位 |

---

## 3. 核心架构决策记录（ADR-01 ~ ADR-09）

| 编号 | 决策主题 | 最终结论 | 决策依据与实测证据 | 备选 / 触发重评条件 |
| :---: | :--- | :--- | :--- | :--- |
| **ADR-01** | **Web 核心引擎与回归形态** | **锁定 `Playwright`（`@playwright/test` + `@playwright/mcp` / `@playwright/cli`）+ 沉淀 `.spec`（0 算力回归）** | 微前端（`micro-app` + Vue 3 + Element Plus）5/5 靶向实测 PASS + 列表 `6/6` + 实体新增保存回查 `3/3` 全绿；原生 `click()` 无遮挡误报、`fill()` 直接触发 Vue `v-model` 与带参 XHR | 出现大量 Canvas/图表/移动端需求时，局部挂载 `@midscene/web` Fixture |
| **ADR-02** | **团队推广主入口 Agent** | **以 `WorkBuddy` 为主验证与推广入口** | 与测试团队日常环境一致；实测纯内网下本地 `stdio` MCP、非交互终端、文件读写、自定义 `SKILL.md` 导入 5/5 全通 | 若客户端禁用自定义 MCP，保底切 `playwright codegen` 录制 + WorkBuddy 补断言重构 |
| **ADR-03** | **内网主力模型与上下文护栏** | **锁定原生多模态 `Qwen4-35B-A3B-AWQ`，单次快照控 ≤150 行（分页 ≤20 行）** | Tool Calling 40/40（1.04s）、150 行大表 4/4（KV Cache 95.1%）、视觉 bbox 3/3（2.05s）；300 行（~24.5k tokens）退化为纯文本 MISS | 复杂逻辑归因可按需路由至更大参数文本模型 |
| **ADR-04** | **插件化浏览器扩展路线（BrowserSkill）** | **止损淘汰（有意排除）** | 微前端 iframe 沙箱下 100% 误报 `target_covered`、`fill` 不触发 Vue `v-model`、双令牌状态机对 35B 模型门槛高 | 除非上游修复微前端沙箱冲突并简化协议 |
| **ADR-05** | **纯视觉框架（Midscene.js）** | **降级为「按需局部视觉插件」保留** | Playwright 已解决点击、输入与免登录，0 算力回归优势明显，冲刺期不引入第二套重型离线包 | 需录像级红点演示报告或重度 Canvas/移动端测试时启用 |
| **ADR-06** | **服务化形态（裸 MCP vs 业务级 MCP）** | **未来对外封装「业务级测试 MCP Server」，不直接暴露裸浏览器 MCP** | 将安全白名单、防假绿校验与异步 `job_id` 队列锁在服务端代码层，避免外部宿主丢弃约束或撞超时 | 单体试用期在受控 WorkBuddy 内使用 `@playwright/mcp` |
| **ADR-07** | **防“假绿”质量红线与脱敏边界** | **人工冻结核心断言 + 四态分流 + 严格脱敏** | 强制 `PASS` / `FAIL_LOCATOR` / `FIX_CASE` / `SUSPECT_BUG`（标 `test.fixme()` 或显式失败）；严禁 `expect(true).toBe(true)`；严禁 `api=0` 判 `ALL_2xx`（必判 `NO_API`）；仅操作 `AUTO_` 前缀草稿，禁点提交/外部推送/删除；所有凭据与租户走 env 或内存自发现 | 每次公开推送前执行全量脱敏红线扫描 |
| **ADR-08** | **规则驱动体检工具拆件融合** | **不替代 Playwright 主线，吸收通用能力与 22 大排坑经验至 `reusable-kit/`** | 规则引擎仅做浅层静态字段体检且易引发必填串扰/未实现动作假绿；将其零依赖 `.xlsx` 读取、红框单文件 HTML 报告、增量落盘与微前端排坑经验（[microapp-pitfalls-playbook.md](./microapp-pitfalls-playbook.md)）全量脱敏重构至 `reusable-kit/`（13/13 离线自检通过）；明确排除滑块自动破解 | 登录态统一走 CDP 直连或 `storageState + sessionStorage` 双通道免重登 |
| **ADR-09** | **双通道免重登标配 & AI 引擎三支柱（网关 + 测试专用 RAG + MCP）** | **① 双通道免重登作为自动化标配；② 知识层由静态 `SKILL.md`/Playbook 平滑演进至测试专用向量 RAG** | ① 已封装 `saveDualAuthState` / `ensureAppLoggedIn` + `save-auth.mjs`（支持前期手动登录存态零密码复用，及无人值守首登缓存 + 失效自动回退重登）；<br>② 随模块扩展，复用内网网关已部署的 Embedding/Reranker 模型（如 `bge-large-zh-v1.5` / `qwen3-embedding-4b` + `bge-reranker-v2-m3`）对历史缺陷、业务契约、排坑规则与用例规范切片入库，通过阶段 2 业务级 MCP Server 的检索工具按需注入上下文，形成「统一网关 + 测试专用 RAG + MCP 执行闭环」三支柱 | 单体试点期保持轻量静态 `SKILL.md` + Playbook，零额外运维依赖 |
