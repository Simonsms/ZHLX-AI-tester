---
name: web-e2e-perf-diagnose
description: 企业微前端 UI 自动化性能瓶颈分析技能（只读优先）。自动读取 poc-framework 用时面板产出的 perf-timing.json（6 阶段占比、Top 慢步骤、源码行号与历史趋势）并叠加静态反模式扫描，按收益排序给出编号优化建议；严禁未经点名改代码，人工确认后单项优化并同命令复测对比。
---

# UI 自动化性能瓶颈只读诊断技能（`web-e2e-perf-diagnose`）

> **铁律**：**默认只分析、不改任何源码或配置**；收到用户明确编号指令（如“同意 1”或“先改 2”）后，**每次只落地 1 项优化**并用同一命令复测，直接核对优化前后耗时差值。

## 五步只读诊断闭环

1. **Step 1：优先读取用时面板数据（零重跑、先看真数据）**
   - 优先读取 `poc-framework/test-results/perf-timing.json`（含总墙钟、6 阶段占比、`slowestCases`、`slowestSteps` 及 `file:line`、`deltaVsPrevious`）与 `poc-framework/test-results/timing-history.json`。
   - 同步只读核查 `poc-framework/playwright.config.ts`（`trace`/`video`/`workers`/`timeout`）及慢步骤对应的 `.spec.ts` / `pages/` 源码行，检索反模式：`waitForTimeout|networkidle|settleMs|aiAct|aiQuery|aiAssert`。
   - 仅当尚未生成 `perf-timing.json` 时，提醒用户先执行一次 `bash ./poc-framework/run-poc.sh`（或小范围单用例采样）产出基线，避免盲跑全量。
2. **Step 2：对照精简内置知识库（总上下文 ≤150 行）**
   - 读取同目录 [causes.md](./causes.md)（5 维常见慢因 C1.1~C5.2 与处方）及 [examples.md](./examples.md)（标准诊断报告模板）。
3. **Step 3：5 维 + 步骤级热点拆解**
   - 结合真实步骤耗时与静态代码证据，定位时间消耗归属：**① 浏览器/登录与微前端挂载（`auth_setup` + `navigation`）**、**② 脚本等待与前置造数（`api_wait` + `interaction`）**、**③ IO/Trace/并发配置（`teardown_io`）**、**④ AI 调用与异步轮询**、**⑤ Midscene 视觉步与缓存命中**。
4. **Step 4：输出量化诊断报告（只读草案）**
   - 严格按 [examples.md](./examples.md) 输出：结论摘要、6 阶段与 Top 慢步骤拆解表、按预估收益降序的编号建议（必填 `证据文件:行号 | 改动方案 | 预计节省 | 风险`）、关键证据摘录。
   - 末尾必须附声明：**“未收到你的编号确认前，不会修改任何文件；可打开 `poc-framework/timing-report/index.html` 查看完整步骤瀑布流与历史趋势。”**
5. **Step 5：单变量优化 + 同命令复测验证**
   - 用户点名编号后，只修改对应的 **1 个瓶颈**，用相同命令复跑。
   - 读取新生成的 `perf-timing.json` 中的 `deltaVsPrevious` 与阶段变化，输出 `优化前 vs 优化后` 实测对比表，确认真实提速后再决定是否推进下一项。
