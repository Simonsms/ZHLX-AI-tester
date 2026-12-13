---
name: web-e2e-perf-diagnose
description: 企业微前端 UI 自动化第 5 阶段技能：5 步只读性能瓶颈诊断（覆盖浏览器/脚本/AI调用/调度轮询/工具开销/视觉步），内置精简 causes.md 与 examples.md，默认只分析不改代码，人工点名编号后才单项改动复测。
---

# 阶段 5：5 维只读性能瓶颈体检（`web-e2e-perf-diagnose`）

> **核心纪律**：**默认只读分析，严禁未经用户点名擅自改代码**；每次只改 1 个高收益项并用同一命令复测对比前后耗时。

## 五步只读诊断流水线

1. **Step 1：只读采集证据（不重跑全量）**
   - 读取 `playwright.config.ts` / `playwright.config.mjs`（查 `trace`、`video`、`workers`、`timeout`）。
   - 读取最近一次 `results.json` 或控制台逐用例耗时日志。
   - 在目标 `.spec.ts` / `pages/` 全局检索反模式关键字：`waitForTimeout|networkidle|settleMs|goto|aiAct|aiQuery|aiLocate|sleep`。
   - 仅当缺失耗时基线时，在用户同意后跑单条目标用例采样。
2. **Step 2：对照精简内置知识库**
   - 读取同目录 [causes.md](./causes.md)（≤100 行，6 维瓶颈模式与预期收益）与 [examples.md](./examples.md)（≤50 行，标准输出模板），总上下文 ≤150 行。
3. **Step 3：5+1 维耗时拆解**
   - 逐项量化：**① 浏览器/微前端挂载**、**② Playwright 脚本等待与造数**、**③ AI/VLM 调用**、**④ 任务调度与轮询频次**、**⑤ 工具/IO 序列化（Trace/Video/报告）**、**⑥（如启用 Midscene）视觉重试与缓存命中率**。
4. **Step 4：按收益排序输出可量化诊断报告**
   - 严格按 [examples.md](./examples.md) 输出 4 段：结论摘要、阶段耗时表、按收益排序的编号建议（必填 `证据文件:行号 | 改动方案 | 预计节省 | 风险`）、证据摘录。
   - 报告末尾显式声明：**“未收到你的编号指令（如‘执行 1、3’）前，不会修改任何文件。”**
5. **Step 5：单变量改动与同命令复测对比**
   - 收到用户点名后，**每次仅落地 1 项优化**，用相同命令复跑并输出 `优化前 vs 优化后` 耗时对比表，严禁同时改多个变量混杂归因。
