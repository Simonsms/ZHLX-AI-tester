# 只读性能诊断报告输出模板（examples.md · ≤50 行）

## 1. 结论摘要
- **诊断对象**：`<spec 或套件路径>`（基线总耗时：`XX.Xs`，慢用例：`XX.Xs`）
- **前 2 大瓶颈**：① `<对应 causes 编号，如 C2.1 UI 造前置数据>`（占比 ~XX%）；② `<如 C3.1 trace 全程开启>`（占比 ~XX%）
- **预计总收益**：落地推荐项 1~2 后，单条耗时预计从 `XX.Xs` 降至 `XX.Xs`（降幅 ~XX%）。

## 2. 阶段 / 用例耗时拆解表

| 用例 / 阶段 | 实测耗时 | 归属维度 | 命中的瓶颈模式 |
| :--- | :---: | :--- | :--- |
| 登录态就绪 / 路由打开 | `X.Xs` | 浏览器与微前端 | C1.2（逐级点菜单） |
| 前置数据准备 | `X.Xs` | Playwright 脚本 | C2.1（全走 UI 新增） |
| 业务查询 / 保存交互 | `X.Xs` | Playwright 脚本 | C2.2（固定 waitForTimeout） |
| 报告与 Trace 落盘 | `X.Xs` | IO 与配置 | C3.1（`trace: 'on'`） |

## 3. 按收益排序的优化建议（只读草案）

| 编号 | 证据位置（文件:行号） | 改动方案 | 预计节省 | 潜在风险与回退 |
| :-: | :--- | :--- | :---: | :--- |
| **1** | `pages/demo.page.ts:59` | 前置草稿改用 `HybridSession.postJson` API Seed + `SeedLedger` 逆序清理，直接 `open()` 深链进入 | `8~12s`（~45%） | 需确认后端新建草稿 API 路径；异常时保留原 UI 备选路径 |
| **2** | `playwright.config.ts:31` | `trace` 由 `'on'` 改为 `'retain-on-failure'`、`video: 'off'` | `10%~25%` IO | 成功用例不保留 Trace，需看全过程时传 `--trace on` |
| **3** | `tests/demo.spec.ts:42` | 删除 `waitForTimeout(2000)`，改用 `open(route, { readyButtonRe })` + `waitForResponse` | `1.5~2.0s` | 需确认目标按钮文案在目标子 frame 内唯一可见 |

## 4. 关键证据摘录
- `grep` 命中：`waitForTimeout` 共 `N` 处，`trace: 'on'` 1 处，`VISUAL_CALLS` 共 `M` 次。

> **只读声明**：以上仅为诊断建议，**在您明确点名编号（如“先改 1”或“执行 1、2”）之前，本技能不会修改任何源码或配置文件。**
