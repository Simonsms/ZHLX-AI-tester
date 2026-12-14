# ZHLX-AI-tester（V1.2：DrissionPage 融合内核 + 模块化 Agent 工作流）

> **版本基线**：`v1.0.0` 为最初纯净底座、`v1.1.0` 合入 DrissionPage 融合内核；当前 `main` 已升版至 **V1.2（`v1.2.0`）**，正式合入经纯内网真实业务系统五轮迭代全绿验收的阶段 1.5 能力——WorkBuddy **1 领域专家 + 5 小颗粒 Skill**（适配 35B ≤150 行护栏）、`HybridSession` 真流量请求头优先嗅探与自动刷新、`SeedLedger` LIFO 逆序清理、按需懒加载 Midscene 局部视觉兜底插件（ADR-05）以及全缺陷（缺陷 1~7）闭环。详见 [docs/drissionpage-poc-guide.md](./docs/drissionpage-poc-guide.md)。

面向纯内网离线桌面环境（如银河麒麟 V10 / Linux + 本机 Chrome + 私有化 OpenAI 兼容模型网关）的 **AI 辅助 Web UI 自动化测试套件**。

核心理念：**AI 负责探索、脚本沉淀与失败归因；日常高频回归运行确定性 Playwright 脚本（0 模型算力消耗），并以四态分流机制严防“假绿”。**

---

## 核心特性

- **微前端实战验证**：针对 `micro-app` / `iframe` + Vue 3 + Element Plus 企业 B 端系统沉淀 **22 条排坑纪律（P1~P22）** 与确定性 Helper（见 [docs/microapp-pitfalls-playbook.md](./docs/microapp-pitfalls-playbook.md)）。
- **零第三方依赖零件库（`reusable-kit/`）**：纯 Node 20+/24 离线直跑，覆盖 `.xlsx`/`.csv` 用例加载、四态单文件红框 HTML 验收报告、原子增量落盘、防空数组假绿网络审计器（`api=0` 强制标 `NO_API`）、`waitForResponse` 列表强等、短寿命 toast 双通道捕获与 `sessionStorage` 登录态复用辅助。
- **开箱即用的 WorkBuddy Skill 与试点脚手架**：提供经纯内网实机验收的 [workbuddy/skills/enterprise-web-e2e/SKILL.md](./workbuddy/skills/enterprise-web-e2e/SKILL.md)（v1.1）与 [pilot-kit/](./pilot-kit/00-测试同事快速上手手册.md)，支持测试团队一键初始化，并为后续升级内网公共业务级 MCP 服务保持平滑兼容。
- **零明文凭据设计**：目标地址、租户、账号密码、业务路由一律经环境变量或运行时匿名接口注入，内置全仓脱敏红线扫描（`node reusable-kit/test/selftest.mjs`）。

---

## 目录结构

```text
ZHLX-AI-tester/
├── README.md                                        # 项目总览与快速开始
├── .env.example                                     # 环境变量模板（禁止提交真实 .env）
├── .gitignore                                       # 强制屏蔽凭据、报告、截图与离线压缩包
├── docs/
│   ├── architecture.md                              # 5 层技术栈与 ADR-01 ~ ADR-09 架构决策
│   ├── microapp-pitfalls-playbook.md                # 企业微前端 22 大实测排坑手册（P1~P22）
│   ├── drissionpage-poc-guide.md                    # PoC 选型调研、架构融合与 6 项现场验收指南
│   └── phase2-mcp-guide.md                          # [阶段 2] 零依赖业务级测试 MCP Server 与 Hybrid QA-RAG 指南
├── mcp-server/                                      # [阶段 2] 零外部依赖原生 TS 业务级测试 MCP Server（7 工具 + 双协议 + 5 面板极薄 Web 壳）
│   ├── src/                                         # mcp-protocol / guardrails / job-manager / auth-inspector / triage-engine / qa-rag / perf-diagnoser / web-shell
│   ├── start-mcp.sh                                 # 一键离线启动（stdio / http / selftest，自动设 NO_PROXY）
│   └── test/selftest.ts                             # 离线单测 + 真实 stdio/HTTP/Web 壳全链路集成测试 + 脱敏扫描
├── qa-graph/                                        # [阶段 2] Git 版本化轻量 UI-API 业务依赖图谱（5 类节点 + 2 跳召回）
├── poc-framework/                                   # [V1.1+] DrissionPage 精华 + Playwright TS 封装层（18/18 离线自检）
│   ├── core/                                        # MicroAppDriver / HybridSession(四通道嗅探) / SeedLedger / VisualFallback / CDP Fixtures
│   ├── components/                                  # ElementPlusAdapter（Teleport/只读下拉/防分页器与跨字段假绿/双通道 Toast）
│   ├── pages/                                       # BaseMicroPage 极简 POM 基类 + DemoEntityPage（含 API Seed 提速样板）
│   ├── tests/                                       # auth.setup.ts + 6 项现场验收 poc-verify.spec.ts
│   └── test/selftest.ts                             # 零浏览器/零网络离线单元测试 + 35B 护栏与脱敏扫描
├── pilot-kit/
│   ├── 00-测试同事快速上手手册.md                     # 测试同事一键装机与填空卡片手册
│   ├── init.sh                                      # 自动探测 Node/浏览器 + 无损合并 MCP/全量 Skill 初始化脚本
│   ├── save-auth.sh                                 # 一键保存双通道免登录态（cookies + storage）
│   ├── run-test.sh                                  # 一键运行 --repeat-each 0 算力回归脚本
│   └── cases/                                       # 人工冻结核心断言与脚本映射台账模板
├── tools/
│   ├── env_check.sh                                 # Linux / 银河麒麟 V10 宿主机只读环境采集脚本
│   ├── llm_day1_probe.py                            # 零依赖大模型 4 维压测脚本（连通/ToolCalling/视觉/长表）
│   └── day2_smoke_chrome.mjs                        # 10 秒本机 Chrome 驱动最小冒烟脚本
├── workbuddy/
│   ├── mcp.example.json                             # WorkBuddy 离线 Playwright MCP 配置模板
│   ├── experts/web-e2e-qa-expert/                   # WorkBuddy 领域专家包（固化红线 + 5 小 Skill 路由 + MCP 点名避坑）
│   └── skills/                                      # v1.2 模块化技能族（总入口 + 5 个 ≤100 行按需子技能，适配 35B 护栏）
└── reusable-kit/                                    # 零依赖核心零件库（13/13 离线自检通过）
    ├── package.json
    ├── README.md
    ├── src/                                         # xlsx-parser / case-loader / report-generator / web-e2e-helper / utils
    ├── examples/                                    # 无假绿列表模板、实体新增写操作黄金模板、通用草稿模板与配置
    └── test/selftest.mjs                            # 离线单元测试 + 全仓脱敏红线扫描
```

---

## 快速开始

### 1. 运行离线自检与脱敏扫描（零浏览器、零网络依赖）

```bash
node reusable-kit/test/selftest.mjs
node poc-framework/test/selftest.ts
node mcp-server/test/selftest.ts
```

### 2. 双通道免登录态初始化（推荐，前期可手动登录，后续全自动免重登）

```bash
# 方式 A（推荐前期）：打开本机 Chrome 手动完成一次登录，自动落盘 .auth/app-auth.json（0600 权限）
APP_BASE_URL="http://<internal-host>" node ./reusable-kit/examples/save-auth.mjs

# 方式 B（秒级从已登录 Chrome 抓态）：
APP_BASE_URL="http://<internal-host>" TEST_CDP_URL="http://127.0.0.1:9222" \
  node ./reusable-kit/examples/save-auth.mjs

# 方式 C（无人值守自动首登存态）：
APP_BASE_URL="http://<internal-host>" APP_USER="<test-account>" APP_PASS="<test-password>" \
  node ./reusable-kit/examples/save-auth.mjs --auto
```

保存后，运行所有 `.spec.mjs` 示例将通过 `ensureAppLoggedIn()` 自动注入 `cookies + localStorage + sessionStorage` 实现免重登；若 token 过期被踢回 `/login`，自动回退重新登录并刷新快照。

### 3. 纯内网宿主机基线探测（首次部署前）

```bash
# 1) 采集宿主机 OS / glibc / Node / Chrome / 共享库状态（只读）
bash tools/env_check.sh

# 2) 压测内网 OpenAI 兼容模型（Python 3.6+ 零第三方依赖）
python3 tools/llm_day1_probe.py \
  --base-url "http://<internal-llm-gateway>/v1" \
  --api-key "$LLM_API_KEY" \
  --model "<model-id>" \
  --rounds 10 \
  --a11y-rows "50,150"
```

### 4. 接入 WorkBuddy（团队单体试用）

1. 在内网宿主机准备好离线 `node_modules`（含 `@playwright/mcp`、`@playwright/cli`、`@playwright/test`），并在工作目录创建 `node_modules` 软链（或直接使用 `pilot-kit/init.sh` 自动完成）。
2. 参考 [workbuddy/mcp.example.json](./workbuddy/mcp.example.json) 在 WorkBuddy 中配置本地离线 Playwright MCP（推荐使用绝对路径，纯内网严禁使用 `npx`；单体试用优先 CDP 直连本机已登录 Chrome 跳过登录摩擦）。
3. 在 WorkBuddy 客户端「技能 / Skills」中导入目录 `workbuddy/skills/enterprise-web-e2e/`。

### 5. 运行标准无假绿示例脚本（`--repeat-each=3`）

```bash
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
APP_BASE_URL="http://<internal-host>" \
APP_USER="<test-account>" \
APP_PASS="<test-password>" \
  node ./node_modules/@playwright/test/cli.js test \
  list-init.spec.mjs \
  --config=./reusable-kit/examples/playwright.config.mjs \
  --repeat-each=3
```

---

## 防“假绿”与安全红线

1. **四态分流**：执行偏差强制归类为 `PASS` / `FAIL_LOCATOR` / `FIX_CASE` / `SUSPECT_BUG`，严禁为跑绿静默删改核心业务断言。
2. **禁止无效断言**：严禁 `expect(true).toBe(true)`；业务接口捕获数为 `0`（`api=0`）时必须判为 `NO_API`，严禁误判 `ALL_2xx`。
3. **写操作护栏**：新建测试数据强制加 `AUTO_WB_` 前缀；试点期仅允许暂存/保存草稿，严禁自动触发提交、外部推送或删除非测试数据。
4. **严禁明文凭据与敏感截图入库**：所有真实域名、账号密码、token、带水印截图及离线压缩包均已被 `.gitignore` 屏蔽。

---

## 演进规划

- **V1.0（`v1.0.0` 历史基线）**：WorkBuddy + Playwright 离线闭环、22 大排坑 Helper、双通道免重登标配（`save-auth.mjs` + `ensureAppLoggedIn`）、`reusable-kit/` 零件库（13/13 离线自检）、读写 P0 实测模板、团队 `SKILL.md` v1.1 与 `pilot-kit/` 试点脚手架。
- **V1.1（`v1.1.0` 历史基线）**：正式合入经纯内网实测验收的 `poc-framework/`（CDP 热接管免疫 `NO_PROXY`、跨 Realm `safeClick/safeFill`、`HybridSession`、`ElementPlusAdapter` 防分页器/跨字段假绿、`BaseMicroPage` 子 frame 延迟挂载防抖）。
- **V1.2（`v1.2.0` 当前主干基线）**：完成真实内网系统五轮实测全绿收口（缺陷 1~7 全闭环、0 失败 0 假绿）：WorkBuddy 1 专家 + 5 小颗粒 Skill 拆分（双轨 Codegen/CLI + 需求-界面差异表 + 2 轮受控自愈 + 5 维性能体检）、`HybridSession` 真流量 `request-header` 自动刷新 + `waitForCapturedAuth`、`SeedLedger` LIFO 逆序清理、内网域名 `NO_PROXY` 豁免、按需懒加载 Midscene 局部视觉兜底插件（13/13 + 18/18 离线自检通过）。
- **V2.0（阶段 2 三支柱平台化）**：对齐 **「01 统一 LLM 网关 + 02 测试专用 Hybrid QA-RAG（轻量 UI-API 图谱 + 内网 Embedding & Reranker）+ 03 业务级测试 MCP Server（Streamable HTTP/SSE + 异步队列长轮询 + 离线双层归因与 AST 断言锁）」**，向团队多人与 CI 开放共享服务。
