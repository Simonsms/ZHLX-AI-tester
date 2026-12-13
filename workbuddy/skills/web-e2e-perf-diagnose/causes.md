# 微前端 UI 自动化性能瓶颈速查库（causes.md · ≤100 行）

## 维度 1：浏览器与微前端加载
- **C1.1 重复全流程登录（每次耗 5~15s）**：未使用 `DEBUG_CDP` 热接管或 `ensureAppLoggedIn` 双通道免重登（`sessionStorage + cookie`）；`auth.setup.ts` 未先校验 `.auth/app-auth.json` 有效期即强制重登。
  - *处方*：本地调试走 `DEBUG_CDP`（~0.6s）；回归走双通道存态复用，有效态直接跳过登录。
- **C1.2 逐级点击侧边栏进模块（每次多耗 3~8s）**：用 UI 菜单点击代替 `pageObj.open(route, { readyButtonRe })` 深链直达。
  - *处方*：改用路由深链 `open(route, { readyButtonRe })`（已将固定 `settleMs` 压至 200ms，命中按钮即放行）。
- **C1.3 内网代理劫持本地回环（导致 404/502 或数秒超时）**：存在 `http_proxy` 时未给 `127.0.0.1,localhost` 设 `NO_PROXY`。
  - *处方*：核对 `ensureLocalNoProxy` 与 `.sh` 脚本中的 `NO_PROXY` 配置。

## 维度 2：Playwright 脚本设计
- **C2.1 用 UI 造前置数据（写操作 26~30s 最大元凶）**：编辑/删除/审批用例每次都走 UI 点新增填表单造数据。
  - *处方*：前置造数改走 `HybridSession` API Seed（~2.0s 复用同权会话）+ `SeedLedger` 逆序清理，预计立省 **40%~50%** 耗时。
- **C2.2 固定 `waitForTimeout` / 大额 `settleMs` 死等**：代码里散布 `waitForTimeout(2000~5000)` 或 `waitForLoadState('networkidle')`（被微前端全局轮询拖死）。
  - *处方*：替换为「关键控件可见 + 业务 XHR `waitForResponse`」联合条件等待；删掉 `networkidle`。
- **C2.3 重复作用域探测或全量扫描**：调用 `open(route, { readyButtonRe })` 后又无条件重探 scope，或在 0 `.el-form-item` 页面死等 3s `form-item`。
  - *处方*：升级至 V1.1 `BaseMicroPage`（`searchList` 已就绪快路径 + `select` 同轮多候选探查）。
- **C2.4 中文输入走慢路径**：`safeFill` 回退多次或重复失焦等待。
  - *处方*：查看 `ZH_FILL_STRATEGY` 注解，显式配好 `POC_IFRAME_SELECTOR` 优先命中同 Realm 注入。

## 维度 3：IO / 报告与配置开销
- **C3.1 全程常开 `trace: 'on'` 与 `video: 'on'`（增 10%~25% IO）**：每条通过的用例都在打包大体积 `trace.zip` 与录像，在受限沙箱目录还会引发 `EPERM copyfile` 噪声。
  - *处方*：默认锁死 `trace: 'retain-on-failure'`、`video: 'off'`，仅排障时按需开启。
- **C3.2 过长全局超时与无分层**：全局 `timeout: 180_000` 导致故障空耗 3 分钟。
  - *处方*：业务用例设 `60~90s`，登录 `setup` 单独设 `90s`，实现异常早停。
- **C3.3 单 worker 串行跑大批只读用例**：无数据冲突的列表校验用例串行执行。
  - *处方*：只读列表集按 `workerIndex` 隔离（非 CDP 单实例模式）开启 3~4 workers 并行，缩减墙钟 **50%~65%**。

## 维度 4：AI 调用与调度轮询
- **C4.1 Agent 频繁空轮询异步任务（既拖慢又烧爆 35B 上下文）**：客户端每隔 2~3 秒调用一次 `get_job_status`。
  - *处方*：阶段 2 MCP Server 的 `get_test_job_result(job_id, wait_seconds=20)` 在服务端长轮询挂起，状态变化即返，30s 任务压至 **1~2 次**调用。
- **C4.2 探索期把 300+ 行全页快照塞给 35B 模型**：触发上下文退化与高首字延迟。
  - *处方*：锁定局部作用域 + 分页 10 条 + `filterSnapshotNoise()` 硬控 ≤150 行，或改走 `codegen` 人工录制（0 探索 Token）。

## 维度 5：Midscene 视觉步（如启用）
- **C5.1 静态布局控件未开缓存**：每次回归都现场调用 VLM（单次 2~4s）。
  - *处方*：`visualLocateClick` 启用 `cache: { strategy: CI ? 'read-only' : 'read-write' }`，实现 CI 二跑 **0 VLM 调用**（动态 `visualQuery` 保持 `cache: false`）。
- **C5.2 失控重试与同态重复调用**：默认重试上限高达 20 次或无状态去重连续调两次视觉。
  - *处方*：经 `visual-fallback.ts` 硬锁单步重试 ≤2、单用例视觉调用 ≤5 及状态指纹去重。
