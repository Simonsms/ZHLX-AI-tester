---
name: web-e2e-heal-triage
description: 企业微前端 UI 自动化第 4 阶段技能：离线双层故障归因（确定性规则优先 → 受限单选分类）与受控自愈；仅技术类失败允许生成只读补丁 Diff，硬上限 2 轮，严禁弱化或删除业务断言。
---

# 阶段 4：离线双层故障归因与受控自愈（`web-e2e-heal-triage`）

> **核心原则**：先定性、再出计划、人工确认才落盘；**绝不为了跑绿而瞎改代码或删改业务断言**。

## 一、证据最小化采集（输入硬控 ≤150 行）

收到失败后，只读取以下 4 项精简证据（禁止把整页长快照或完整日志全塞对话）：
1. 报错栈首 20 行 + 失败步骤名与 `driver`；
2. 精简 `error-context` 或目标局部 DOM 片段（≤60 行）；
3. 失败前后最近 5 条业务 XHR（状态码 + URL + 响应摘要）；
4. 注解信号（`NO_API` / `WARN_FALLBACK` / `VISUAL_CALLS` / 失败截图路径）。

## 二、双层强制分流（离线版 JEV 决策树）

### Layer 1：确定性规则优先拦截（0 臆测，命中即定性，严禁自愈业务用例）
- 业务接口 HTTP `5xx/504`、业务 `code != 0`、页面报错弹窗 → 直判 **`SUSPECT_BUG`**，保留 Trace/响应上报，停止修脚本。
- 业务接口捕获数 `= 0`（`NO_API`）或存在 `expect(true)` → 直判 **`FIX_CASE`（假绿拦截）**。
- HTTP `401/403` 或重定向 `/login` → 直判 **`AUTH_EXPIRED`**，提示刷新 `.auth/app-auth.json` 或检查 CDP 登录态。
- 命中框架层报错（如 `Inner "has" locator must belong to the same frame` / 代理 404/502） → 直判 **`FRAMEWORK_DEFECT`**，归类框架缺陷，禁改业务用例。

### Layer 2：受限单选归因（仅未命中 Layer 1 时执行）
从以下 **4 个互斥枚举** 中仅选 1 项并输出 JSON `{ "fail_reason", "evidence", "allow_patch" }`：
- **`locator_stale`**（允许受限修补）：元素文案微调或容器结构变化，业务语义未变。
- **`timing`**（允许受限修补）：子 frame 延迟挂载、接口慢返回或动画遮罩导致的竞态超时。
- **`bad_data`**（**禁止修脚本**）：前置数据缺失/冲突/被删 → 提示重置 `HybridSession` API Seed 数据。
- **`assertion_mismatch`**（**禁止修脚本**）：页面业务结果与冻结预期不符 → 转 **`FIX_CASE`** 或 **`SUSPECT_BUG`** 交人工裁决。

## 三、补丁红线与 2 轮熔断机制

1. **计划先行 + 默认只读**：先输出《归因结论 + 拟改补丁 Diff》，**默认不直接覆盖正式脚本**，经人工确认后再落盘复测。
2. **禁止触碰的红线代码**：补丁中凡是删除/注释/放宽 `expect(...)`、去掉 `waitForResponse` / `clickAndWaitApi`、新增 `waitForTimeout(>=3000)`、或触发高危按钮（提交/外部推送/删除），**一律硬拒绝**。
3. **硬上限 2 轮（1/2 → 2/2）**：同一用例连续受控修复 **2 次仍失败** 必须立即停机，附上 Playwright Trace / 截图路径转交人工排查，严禁无限重试。
