---
name: enterprise-web-e2e
description: 纯内网企业 Web 系统（微前端 micro-app / iframe + Vue 3 + Element Plus）自动化测试总导航技能（v1.2）。汇总最高优先级红线与登录策略，并按阶段路由至 5 个轻量化子技能以适配内网 35B 模型 ≤150 行上下文护栏。
---

# 企业微前端纯内网 Web 自动化测试总控技能（v1.2 · 模块化拆分版）

> **为什么升级为「1 专家 + 5 小 Skill」？**  
> 为严守内网私有化 35B 级模型的上下文注意力护栏（单次 ≤150 行），v1.2 将原有的单体工作流拆分为 **5 个职责独立、允许任意切入的小颗粒 Skill**，并打包统一专家 [Web-E2E-QA-Expert](../../experts/web-e2e-qa-expert/EXPERT.md)。本技能保留作为总入口与老版本兼容层。

---

## 一、最高优先级红线（全阶段共享，违反即判无效）

1. **严禁“假绿”与弱化断言**
   - 严禁删改、跳过人工冻结的核心业务断言；严禁 `expect(true).toBe(true)`。
   - 业务接口响应捕获数为 `0`（`api=0`）时，必须判为 **`NO_API`** 并阻断通过。
   - 表单校验须精准区分目标字段自错（`selfError`）与他错（`otherErrors`）；下拉框必须排除分页器 `.el-pagination` 与跨字段误匹配。
2. **强制四态分流**：`PASS` / `FAIL_LOCATOR` / `FIX_CASE` / `SUSPECT_BUG`（业务故障与用例偏差禁止靠改脚本凑绿）。
3. **写删与凭据安全**
   - 严禁硬编码密码、内网 IP、真实域名或真实租户全称；统一经环境变量注入。
   - 严禁编写滑块/图形验证码自动破解逻辑。
   - 新建数据强制带 `AUTO_WB_<时间戳>` 前缀并通过 `SeedLedger` 逆序清理；试点期仅允许暂存/保存，禁点「提交 / 外部推送 / 作废 / 删除」。
   - **纯内网严禁执行 `npx` 或联网装包**，一律使用离线 Node 与预置 `node_modules`。

---

## 二、登录态与运行底座速选

| 场景 | 首选方案 | 核心优势 |
| :--- | :--- | :--- |
| **本地探索 / 调试** | `DEBUG_CDP=http://127.0.0.1:9222` 热接管已登录 Chrome（内置 `NO_PROXY`） | 0.6s 秒连、不关浏览器、不掉登录态 |
| **批量 / CI 回归** | `.auth/app-auth.json` 双通道免重登（`ensureAppLoggedIn` + `save-auth.mjs`） | 兼容 `sessionStorage + cookie`（P18），失效自动重登 |
| **UI + API 混合** | `HybridSession`（4 通道含 `page.on('request')` 被动嗅探）+ `SeedLedger` | 2s 内 API 极速造数与 LIFO 逆序清理 |
| **Canvas / 纯图标兜底** | 懒加载 `visual-fallback.ts`（`PlaywrightAgent(appPage, { cache })`） | 只读 `visualLocateClick` / `visualQuery`，禁用 `aiAct/aiAssert` |

---

## 三、按任务切入对应小颗粒 Skill（推荐直接点名调用）

| 阶段 | 子技能名称 | 核心任务与硬门禁 |
| :-: | :--- | :--- |
| **1** | [`/web-e2e-explore-plan`](../web-e2e-explore-plan/SKILL.md) | 双轨入口（`codegen` 人工录制 0 Token / CLI 裁剪 ≤150 行探路）→ 必出《测试计划 + **需求-界面差异表** + Driver 判定》，人工确认才写代码 |
| **2** | [`/web-e2e-gen-spec`](../web-e2e-gen-spec/SKILL.md) | Step 0 先自省 `poc-framework/` 与 `reusable-kit/` → 增量生成复用 `BaseMicroPage` / `HybridSession` 的 `.spec.ts` 与 PO |
| **3** | [`/web-e2e-run-verify`](../web-e2e-run-verify/SKILL.md) | 离线运行 `--repeat-each=3` 0 算力回归，核验四态判定、`NO_API`、`WARN_FALLBACK` 并输出标准 5 项回执 |
| **4** | [`/web-e2e-heal-triage`](../web-e2e-heal-triage/SKILL.md) | 确定性规则优先 → 受限单选分类；仅 `locator_stale`/`timing` 可出只读 Diff，上限 2 轮，禁改断言 |
| **5** | [`/web-e2e-perf-diagnose`](../web-e2e-perf-diagnose/SKILL.md) | 5 步只读性能瓶颈分析（配 ≤100 行 `causes.md`），默认绝不改代码，人工点名编号后才单项改动复测 |

> **排坑速查**：22 条微前端实测排坑纪律（P1~P22）统一维护在 `docs/microapp-pitfalls-playbook.md`，写脚本时按当前模块痛点按需查阅，勿全量塞入模型上下文。
> **WorkBuddy 自定义 MCP 提示**：若对话 `+` 列表未搜到自定义 MCP，请在提示词中**显式点名 MCP 名称**（如 `playwright`）触发调用。
