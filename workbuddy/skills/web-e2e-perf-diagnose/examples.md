# 只读性能诊断报告输出模板（examples.md · ≤50 行）

## 1. 结论摘要
- **诊断对象**：`<runId / spec 路径>`（总墙钟：`XX.Xs`，较上次：`±X.Xs / ±XX%`，模式：`cdp-attach / isolated-dual-auth`，`workers=N`）
- **前 2 大瓶颈**：① `<阶段与 causes 编号，如 表单与交互 C2.1 UI 造前置>`（占比 `XX%`）；② `<如 进页与挂载 C1.2 固定 settleMs>`（占比 `XX%`）
- **预计总收益**：逐项落地建议 1~2 后，单条慢用例预计从 `XX.Xs` 降至 `XX.Xs`（降幅 ~XX%）。

## 2. 阶段占比与 Top 慢步骤拆解（来自 `perf-timing.json`）

| 阶段 / 慢步骤 | 实测耗时 | 占比 / 级别 | 源码位置 | 命中模式 |
| :--- | :---: | :---: | :--- | :--- |
| 登录与准备（`auth_setup`） | `X.Xs` | `XX%` | `core/fixtures.ts:121` | C1.1 |
| 进页与挂载（`navigation`） | `X.Xs` | `XX%` | `tests/demo.spec.ts:54` | C1.2 |
| `page.waitForTimeout(2000)` | `2.00s` | 偏慢 ≥1s | `tests/demo.spec.ts:82` | C2.2 |
| 清理与 IO（`teardown_io`） | `X.Xs` | `XX%` | `playwright.config.ts:41` | C3.1 |

## 3. 按收益排序的优化建议（只读草案）

| 编号 | 证据位置（文件:行号） | 改动方案 | 预计节省 | 潜在风险与回退 |
| :-: | :--- | :--- | :---: | :--- |
| **1** | `pages/demo.page.ts:59` | 前置草稿改用 `HybridSession` API Seed + `SeedLedger` 清理，深链进入目标页 | `8~12s`（~45%） | 需确认后端新建接口与 `AUTO_` 前缀 |
| **2** | `tests/demo.spec.ts:82` | 删除 `waitForTimeout(2000)`，改用 `open(route, { readyButtonRe })` + `waitForResponse` | `1.5~2.0s` | 需确保目标按钮在子 frame 唯一可见 |
| **3** | `playwright.config.ts:41` | 保持 `trace: 'retain-on-failure'`、`video: 'off'` | `10%~25%` IO | 排障时按需加 `--trace on` |

## 4. 优化复测对比（仅在用户点名改动并复跑后填写）

| 指标 | 优化前 | 优化后 | 变化 |
| :--- | :---: | :---: | :---: |
| 总墙钟 / 最慢用例 | `XX.Xs` / `XX.Xs` | `XX.Xs` / `XX.Xs` | `▼ -X.Xs (-XX%)` |

> **只读声明**：以上仅为诊断建议，**在您明确点名编号（如“先改 1”）前，本技能不会修改任何文件**；完整瀑布流可双击查看 `poc-framework/timing-report/index.html`。
