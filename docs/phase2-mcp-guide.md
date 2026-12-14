# 阶段 2：纯内网零依赖业务级测试 MCP Server 使用指南（`mcp-server/` + `qa-graph/`）

本模块对应架构基线 **ADR-06 / ADR-09 / ADR-10**，以 **零外部 npm 运行依赖的原生 TypeScript（Node 22.18+ / 24+ 直接运行）** 提供 7 个带安全与防假绿护栏的业务级测试 MCP 工具，同时支持本机 `stdio`（WorkBuddy 开箱即用）与内网团队共享 `Streamable HTTP / SSE`。

---

## 1. 为什么不暴露裸浏览器 MCP，而封装 7 个业务级工具

| 工具名 | 核心能力 | 内置红线与 35B 适配设计 |
| :--- | :--- | :--- |
| `start_test_job` | 异步启动白名单 Playwright 回归/冒烟任务 | 校验 `MCP_ALLOWED_HOSTS` URL 白名单、Spec 路径白名单（禁 `..` 与命令注入）、强制 `AUTO_` 数据隔离前缀、CDP 模式自动降 `workers=1` |
| `get_test_job_result` | **Server 端长轮询**拉取进度与四态结果 | 默认挂起 `wait_seconds=20`（上限 `35`，低于 MCP 45s 超时），状态跃迁即刻唤醒；输出四态统计与 `no_api_count`，检测高频短轮询并告警 |
| `cancel_test_job` | 终止排队或运行中任务 | 跨平台清理子进程树（Windows `taskkill /T /F`、Linux 进程组 `SIGTERM → SIGKILL`），防僵尸 Chromium |
| `check_env_auth_status` | 核验双通道登录态与 CDP 可达性 | 检查 `.auth/app-auth.json` / 多角色快照有效期与 Cookie 到期时间，仅输出脱敏 SHA-256 指纹；先并 `NO_PROXY` 再探活 CDP `/json/version` |
| `triage_test_failure` | 离线双层失败归因与受控自愈 | **Layer 1 规则引擎优先**（5xx/`NO_API`/401/框架错直拦禁改业务用例）→ **Layer 2 35B 单选枚举** → **AST/Diff 防假绿断言锁**（禁改 `expect()`/删 `waitForResponse`/加 `expect(true)`/高危词）+ **2 轮硬熔断** + 默认只读（`apply_patch=false`） |
| `search_qa_knowledge` | **Hybrid QA-RAG** 知识检索 | 先经 `qa-graph/*.json` 展开 1~2 跳精确依赖（PO/API/造数实体/角色/排坑 P 编号），再叠加本地离线 BM25 或内网 Embedding（`qwen3-embedding-4b`）+ Reranker（`bge-reranker-v2-m3`），总输出硬控 **≤80 行** |
| `diagnose_test_perf` | 5 维只读性能瓶颈体检 | 读配置、任务耗时/轮询指标与脚本静态反模式，按收益输出带 `file:line` 的编号建议；**严格只读绝不自动改文件** |

---

## 2. 快速启动与离线自检

### 2.1 运行全量离线自检（零网络、零浏览器）
```bash
node mcp-server/test/selftest.ts
```

### 2.2 本机 WorkBuddy `stdio` 模式（零端口、开箱即用）
```bash
bash mcp-server/start-mcp.sh stdio
```
在 WorkBuddy 自定义 MCP 配置中参考 [workbuddy/mcp.example.json](../workbuddy/mcp.example.json) 配置 `zhlx-test-mcp`。
> 实操提示：若自定义 MCP 在 WorkBuddy 对话框 `+` 列表中搜不到，直接在提示词中**显式点名 `zhlx-test-mcp`** 即可触发。

### 2.3 内网团队共享 `Streamable HTTP / SSE` 模式（含极薄 5 面板 Web 调度壳）
```bash
MCP_HOST=0.0.0.0 MCP_PORT=8787 MCP_API_TOKEN="<team-shared-token>" \
  MCP_ALLOWED_HOSTS="127.0.0.1,localhost,.example.local" \
  bash mcp-server/start-mcp.sh http
```
- **极薄 5 面板 Web 调度壳**（零构建、零外部 CDN，浏览器直开）：`http://<host>:8787/`（或 `/ui`）
  1. **用例与环境注入（零命令行免重启）**：可视化编辑测试地址/账号密码/内网 35B+Embedding+Reranker 网关（密文零回显、保存写 `.env` `0600` 即热生效）+ 一键测通模型网关 + **3 模式一键登录存态**（自动登录 / 手动弹窗登录 / CDP 一秒抓态）+ 白名单脚本与异步调度表单；
  2. **任务队列与实时进度**：通过 `GET /api/events`（`fetch` 流式携带 `Authorization` 头，绝不在 URL 暴露 Token）实时同步任务与一键终止；
  3. **四态证据中心**：`PASS` / `FAIL_LOCATOR` / `FIX_CASE` / `SUSPECT_BUG` 分布、`NO_API` 假绿拦截高亮与一键 5 维只读性能体检；
  4. **计划先行归因审批抽屉**：`[analyze] → [plan] → [wait_confirm]` 状态条、AST/Diff 断言锁预检、默认不勾选「确认时写入修补」；
  5. **RAG 试检索与 AI 审计日志**：Hybrid QA-RAG（≤80 行预算条 + 2 跳图谱邻居 + 一键新标签打开离线图谱 HTML）与脱敏工具调用审计。
- MCP 端点：`POST /mcp`（JSON-RPC 2.0，支持 `application/json` 与 `text/event-stream`）、`GET /mcp`（SSE 任务进度广播）、`DELETE /mcp`（释放 `Mcp-Session-Id`）
- 健康检查：`GET /health`（免鉴权）
- REST/SSE 调度端点（全部强制受 `MCP_API_TOKEN` 与 6 道护栏保护）：`GET/POST /api/config`、`POST /api/config/test-llm`、`GET /api/auth-login/status`、`POST /api/auth-login`、`POST /api/auth-login/cancel`、`GET /api/specs`、`GET /api/auth-status`、`GET/POST /api/jobs`、`POST /api/jobs/:id/cancel`、`POST /api/perf`、`GET/POST /api/triage(s)`、`POST /api/rag/search`、`GET /api/graph/html`、`GET /api/events`、`GET /api/audit`

### 2.4 导出离线单文件人审 HTML 依赖图谱
```bash
node mcp-server/src/cli.ts --export-graph-html reports/qa-graph-preview.html
```

---

## 3. 内网 AI 网关与 RAG 可选对接（`.env`）

不配置任何外部模型时，全部 7 个工具均可 **100% 离线可用**（归因自动走 Layer 1 规则 + 启发式降级，检索自动走图谱 2 跳 + 本地 BM25）。配置内网 OpenAI 兼容网关后自动无感升级：
- `LLM_BASE_URL` + `LLM_MODEL_NAME`：启用 `triage_test_failure` Layer 2 本地 35B 单选枚举；
- `RAG_EMBEDDING_URL` + `RAG_EMBEDDING_MODEL`（如 `qwen3-embedding-4b` / `bge-large-zh-v1.5`）：叠加向量语义相似度；
- `RAG_RERANK_URL` + `RAG_RERANK_MODEL`（如 `bge-reranker-v2-m3`）：叠加二次语义重排（网关超时/异常时自动回退本地 BM25）。
