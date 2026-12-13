---
name: web-e2e-explore-plan
description: 企业微前端 UI 自动化第 1 阶段技能：支持「Codegen 人工录制（0 探索 Token）」与「Playwright CLI/MCP 裁剪探路」双轨入口，产出《测试计划 + 需求-界面差异表 + 逐步 Driver 定位判定表》，经人工确认后再进入代码生成。
---

# 阶段 1：双轨页面探索与测试计划门禁（`web-e2e-explore-plan`）

> **职责边界**：本阶段**只探索、定计划、暴露需求差异，不直接生成正式 `.spec.ts` 代码**。

## 一、双轨入口选择（按页面成熟度决策）

1. **轨道 A（主力推荐 · 页面已开发稳定）：`playwright codegen` 人工录制 + AI 整理**
   - 适用：主流程可手动走通的 B 端页面；**录制阶段 0 模型 Token，彻底避开 35B 模型 150 行快照退化线**。
   - 操作：人工运行离线 `playwright codegen` 走完核心路径并保存原始录稿至 `recorded/<module>.raw.ts`，再交给本技能提炼结构化测试计划与核心断言清单。
2. **轨道 B（文档不全 / 老模块摸底）：受控 CLI / MCP 反向探索**
   - 优先连 `DEBUG_CDP=http://127.0.0.1:9222` 复用已登录 Chrome（跳过登录摩擦）。
   - **快照硬裁剪（≤150 行）**：先锁定活跃 `micro-app` / 子 `iframe` / 当前弹窗，表格保 10 条/页、仅保留前 5~10 行结构样本，过 `filterSnapshotNoise()` 剔除 `aria-live` 噪声。
   - **单用例探索止损线 5 分钟**；同一控件连续 2 次定位失败立刻停止并切轨道 A。

## 二、每步 Driver 与定位优先级判定

探索时显式检查页面是否存在 `data-testid`、`canvas`、`iframe`，按下列顺序为每一步标注 `driver`：
1. `playwright-base-micro`（默认 90%~97%）：优先 `BaseMicroPage` 语义封装（`fill` / `select` / `clickButton` / `searchList` / `saveDraft`），其次 `data-testid` / `getByRole` / P20 标签锚定 XPath。
2. `hybrid-api`：前置造数（`HybridSession` API Seed）与后置 `AUTO_` 逆序清理（`SeedLedger`）。
3. `midscene-visual`（仅兜底 ≤10%）：**仅限** Canvas 图表、无文本纯图标或封闭 Shadow DOM；且只允许只读 `visualLocateClick` / `visualQuery`，禁止登录验证码暴力识别。

## 三、强制产出物（缺一不得进入代码生成）

落盘 `plans/<module>-test-plan.md`，必须包含以下 4 段：
1. **模块概览与鉴权策略**：起始 URL、子应用名/子 iframe 特征、鉴权方式（`双通道注入` / `不注入（登录用例）`）、禁点高危按钮清单（提交/外部推送/作废/删除）。
2. **需求-界面差异表（防假绿左移核心）**：
   | 项 | 需求文档 / 用例描述 | 线上界面实测现状 | 差异定性（文档过期 / 疑似 Bug） | 人工裁定验收基准 |
   | :--- | :--- | :--- | :--- | :--- |
   - **硬规则**：发现界面现状与需求不一致时，**严禁默认按界面现状写断言**，必须列出差异等待人工填完“验收基准”。
3. **用例 → 代码映射与 Driver 判定表**：
   `用例 ID | 场景 | 前置造数(API/UI) | 步骤与定位(Driver) | 必校验后端 API 正则 | 人工冻结核心断言`
4. **待确认项（`open_questions`）**：明确提示用户回复「确认计划」后再调用 `/web-e2e-gen-spec`。
