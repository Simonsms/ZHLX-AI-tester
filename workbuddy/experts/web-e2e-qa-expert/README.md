# Web-E2E-QA-Expert（WorkBuddy 领域专家配置包）

本目录将企业微前端纯内网 Web 自动化测试的**防假绿红线、5 个小颗粒按需 Skill 与离线 MCP 调用纪律**打包为一个统一专家入口，适配内网 35B 级私有化模型（上下文硬护栏 ≤150 行）。

## 快速安装

1. 在 WorkBuddy 中导入本仓库 `workbuddy/skills/` 下的全部技能目录（或运行 `pilot-kit/init.sh` 自动同步至 `~/.workbuddy/skills/`）：
   - `web-e2e-explore-plan`（探索/录制与需求差异门禁）
   - `web-e2e-gen-spec`（框架自省与增量脚本生成）
   - `web-e2e-run-verify`（0 算力回归与四态验收）
   - `web-e2e-heal-triage`（规则优先+单选分流受控自愈）
   - `web-e2e-perf-diagnose`（5 维只读性能体检）
2. 在 WorkBuddy 的 `/expert-manager`（专家管理）中新建专家 `Web-E2E-QA-Expert`，将 [EXPERT.md](./EXPERT.md) 设为专家系统指令，并勾选绑定上述 5 个 Skill 与本地 `playwright`（及阶段 2 业务级测试 MCP）。

## 实操避坑（必读）

- **自定义 MCP 在对话框 `+` 列表中搜不到怎么办？**  
  WorkBuddy 对自定义 MCP 连接器偶发搜索不可见，直接在提示词中**显式点名 MCP 名称**（例如：“请使用 `playwright` MCP 打开当前页面并抓取裁剪后的快照”）即可正常触发。
- **切勿把探索、编码、排坑、修脚本、性能优化混在一次对话里**：每次只触发对应阶段的单个小 Skill，保持 35B 模型注意力集中。
