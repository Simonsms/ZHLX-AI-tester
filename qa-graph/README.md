# Hybrid QA-RAG 轻量 UI-API 业务依赖图谱（`qa-graph/`）

本目录用于存放 Git 版本化的轻量业务依赖图谱（ADR-09 升级版），与阶段 2 MCP 工具 `search_qa_knowledge` 联动。

## 为什么采用「图谱 + 检索」双层设计
- **纯向量/关键词检索的短板**：擅长召回单篇排坑说明，但在“页面 PO → 依赖接口 → 前置造数实体 → 角色权限 → 排坑规则”多跳链路上容易漏跳，导致 AI 重复造轮子或漏清理数据。
- **本目录的价值**：以零运维的 Git JSON 文件维护 **5 类节点**（`MicroPage`、`BusinessAPI`、`DataEntity`、`AuthRole`、`PitfallRule`）与有向边；AI 检索时先通过图谱确定性展开 1~2 跳邻居，再拼接高相关排坑/契约分块，并强制压在 **≤80 行** 内返回给 35B 模型。

## 增量维护新业务模块
1. 复制 [demo-graph.json](./demo-graph.json) 的节点结构，新建 `qa-graph/<module>.json`（须符合 [schema.json](./schema.json)，严禁写入内网真实域名、明文密码或敏感客户名）。
2. 启动 MCP Server 后，`search_qa_knowledge` 会自动加载 `qa-graph/*.json`。
3. 导出离线单文件 HTML 审阅图（零外链 CDN，可直接在浏览器打开审查）：
   ```bash
   node mcp-server/src/cli.ts --export-graph-html reports/qa-graph-preview.html
   ```
