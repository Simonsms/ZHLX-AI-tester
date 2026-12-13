---
name: web-e2e-gen-spec
description: 企业微前端 UI 自动化第 2 阶段技能：执行 Step 0 框架自省后，将已确认的测试计划或 codegen 原始录稿增量重构为复用 BaseMicroPage / MicroAppDriver / HybridSession 的确定性 .spec.ts 与 Page Object。
---

# 阶段 2：框架自省与增量脚本生成（`web-e2e-gen-spec`）

> **前置条件**：必须已存在经人工确认的 `plans/<module>-test-plan.md`（或用户明确提供 `recorded/` 录稿与冻结断言）。

## 一、Step 0：强制框架自省（严禁重复造轮子）

在写任何一行测试代码前，先只读扫描以下目录并复用既有资产：
1. `poc-framework/pages/`：查看已有 Page Object（如 `BaseMicroPage`、`DemoEntityPage`），能增量扩展绝不新开重复类。
2. `poc-framework/core/`：核对 `fixtures.ts`（`appPage / driver / ep / api / ledger / visual / auditor`）、`hybrid-api.ts`、`seed-ledger.ts`。
3. `reusable-kit/src/index.mjs`：复用 22 条排坑 Helper（仅按当前模块涉及的痛点查阅 `docs/microapp-pitfalls-playbook.md`，不整本塞入上下文）。

## 二、生成代码硬性规范（目标 DSL 契约）

1. **禁止输出裸脆定位器**：
   - 严禁 `getByPlaceholder('请输入')`；输入框一律走 `pageObj.fill(scope, label, val)`（底层 `safeFill` 解决 Vue 3 跨 Realm 丢值）。
   - 下拉一律走 `pageObj.select(scope, label, option)`（自动排除 `.el-pagination` 分页器与跨字段误匹配）；点击按钮走 `pageObj.clickButton()` 或 `driver.safeClick()`。
   - 多弹窗操作先锁 `page.getByRole('dialog').filter({ hasText: '<标题>' })` 收窄作用域。
2. **禁止假绿断言与需求原文直塞**：
   - **严禁把中文用例期望整句塞进 `getByText(...)`**；必须拆解为确定性 `expect()`（URL、具体业务字段文本、行计数、HTTP 状态、双通道 Toast）。
   - 所有列表查询必须走 `pageObj.searchList(scope, filters, apiRe)` 并断言 `matched === true && responseOk === true && auditor.snapshot().status === 'ALL_2xx'`（拦截 `NO_API`）。
   - 所有写操作必须走 `pageObj.saveDraft()` 或 `driver.clickAndWaitApi()`，0 请求直接判 `SUSPECT_BUG`。
3. **数据隔离与提速优先**：
   - 新建测试数据一律使用 `safeDataName('AUTO_WB')`；前置数据优先走 `api`（`HybridSession`）造数 + `ledger.track(...)` 登记，在 `finally` 自动按 LIFO 逆序安全清理。
   - 路由切换优先 `pageObj.open(route, { readyButtonRe })` 深链直达，不逐级点侧边栏菜单。
   - 凭据与路由全走环境变量（`process.env.*`），严禁出现内网 IP、明文密码或业务硬编码。
4. **视觉步骤严格受控**：
   - 仅当计划中明确标记 `driver=midscene-visual` 时，调用 `visual.visualLocateClick()` 或 `visual.visualQuery()`（配合正则清洗 + Playwright `expect()`），严禁调用 `aiAct` / `aiInput` / `aiAssert`。

## 三、输出与移交

- 输出分层代码：`pages/<module>.page.ts` + `tests/<module>.spec.ts`（保留 `recorded/` 原稿不动）。
- 明确列出本脚本覆盖的冻结断言列表与所需环境变量，提示用户调用 `/web-e2e-run-verify` 执行 3 次离线回归。
