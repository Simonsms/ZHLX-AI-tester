# 用例冻结基线与脚本映射目录（`cases/`）

> **为什么需要这个目录？**  
> AI 批量生成的原始用例不能直接“全自动跑绿”——必须先人工冻结核心断言，再用映射表把**用例编号**与**确定性自动化脚本**绑定起来，避免“用例口径已改版、脚本还在凑绿”或重复建设。

---

## 1. 目录放什么

1. **真实业务用例表（内网团队自备，严禁提交到公网 GitHub）**：
   - 将测试组长下发的模块用例 `.xlsx` 或 `.csv` 文件直接放入本目录（例如 `~/wb-pilot/cases/TC_001_核心业务模块.xlsx`）；
   - 注意：如果旧版 Excel 实际是 `.xls` 二进制格式，请在 WPS/Excel 中“另存为标准 `.xlsx` 或 UTF-8 `.csv`”，`reusable-kit` 零依赖即可直接解析。
2. **冻结断言与脚本映射台账**：
   - 复制 [case-mapping.template.csv](./case-mapping.template.csv) 为 `case-mapping.csv`，每次把一条 P0/P1 用例沉淀为 `.spec.mjs` 时登记一行，确保团队多人不撞车、断言口径可追溯。

---

## 2. 一行命令检查用例表并预览核心用例（无需安装 Python/第三方包）

在 `~/wb-pilot` 目录执行：

```bash
NODE_BIN="$(command -v node || find ~/.workbuddy -maxdepth 6 -type f -name node -executable 2>/dev/null | sort -Vr | head -n 1)"
"$NODE_BIN" -e "
  import('./reusable-kit/src/index.mjs').then(({ loadCases, summarizeCases }) => {
    const cases = loadCases('./cases/<你的用例文件.xlsx或.csv>', { limit: 10 });
    console.log('用例摘要：', summarizeCases(cases));
    console.table(cases.map(c => ({ 编号: c.id, 优先级: c.priority, 名称: c.name, 预期: (c.exp || '').slice(0, 30) })));
  });
"
```

---

## 3. 人工冻结核心断言的 3 个标准（给业务测试同事）

把一条手工用例交给 WorkBuddy 转脚本前，只花 30 秒确认这 3 件事并写进 `case-mapping.csv`：
1. **口令清晰**：实际系统分页是 `10条/页` 还是 `20条/页`？以当前测试环境真实版本为准，过期用例先标 `FIX_CASE` 退回修订；
2. **硬断言明确**：明确写出 2~3 条不可篡改断言（如：`POST /api/... 返回 200` + `出现保存成功 toast` + `列表按新建名称检索命中 ≥1 行`）；
3. **写操作隔离**：涉及新增/编辑的用例一律标明“仅暂存/保存草稿，前缀 `AUTO_WB_`”，禁止勾选提交、外部推送或删除。
