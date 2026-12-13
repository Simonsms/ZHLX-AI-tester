---
name: web-e2e-run-verify
description: 企业微前端 UI 自动化第 3 阶段技能：离线运行 Playwright --repeat-each=3 0 算力回归，核验四态判定、NO_API 假绿审计、WARN_FALLBACK 告警与视觉预算，并按标准格式输出验收回执。
---

# 阶段 3：0 算力回归执行与四态验收（`web-e2e-run-verify`）

> **职责边界**：只负责离线执行、收集证据与严格四态判定；**发现失败严禁擅自修改脚本，转交 `/web-e2e-heal-triage`**。

## 一、离线执行命令（严禁 `npx`）

- **单条 / 模块 3 次连续回归**（`NO_PROXY` 防本地 CDP 被代理拦截）：
  ```bash
  NO_PROXY="127.0.0.1,localhost,${NO_PROXY:-}" PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    node ./node_modules/@playwright/test/cli.js test <spec-path> \
    --config=./poc-framework/playwright.config.ts --repeat-each=3
  ```
- **一键封装脚本**：`bash ./poc-framework/run-poc.sh --repeat 3` 或 `bash ./pilot-kit/run-test.sh <spec> 3`。
- 默认保持 `trace: 'retain-on-failure'`、`video: 'off'`，减少 IO 开销并避免沙箱目录拷贝噪声。

## 二、验收闸门核查清单

1. **稳定性闸门**：`--repeat-each=3` 通过率必须 **≥ 90%**（3/3 最佳），退出码为 `0`。
2. **防假绿审计**：
   - 检查是否存在 `NO_API`（业务接口捕获数为 0）或非 2xx 业务接口报错；存在即一票否决。
   - 检查注解中是否出现 `WARN_FALLBACK`（下拉命中非 `form-item` 回退路径）或 `VISUAL_CALLS`（视觉步调用次数/耗时），必须显式列在回执中供人工复核。
3. **测试数据清理核对**：核对写操作造数（`AUTO_WB_*`）是否已通过 `SeedLedger` 回滚或列出待人工清理编号。
4. **四态准确归类**：
   - `PASS` | `FAIL_LOCATOR` | `FIX_CASE` | `SUSPECT_BUG`（若失败，立即交由 `/web-e2e-heal-triage` 归因，不直接改代码）。

## 三、标准 5 项交付回执格式

1. **最终判定**：`PASS` / `FAIL_LOCATOR` / `FIX_CASE` / `SUSPECT_BUG` / `BLOCKED`
2. **耗时统计**：单次平均耗时与 `--repeat-each=3` 逐轮明细（如触发视觉步，单列 `VISUAL_CALLS` 与模型耗时）
3. **步骤与断言核对表**：`步骤 | 期望 | 实际 | 状态`
4. **网络与安全审计摘要**：业务 API 捕获数、状态码、`WARN_FALLBACK` 提示、`AUTO_WB_` 清理台账
5. **证据路径与退出码**：脚本路径、原始退出码、通过数（如 `3/3`）、HTML 报告与失败 Trace/截图路径
