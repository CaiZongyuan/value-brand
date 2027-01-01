# Value Brand — Vivian Club 合成 Fixture 与文件/知识库/SQL 基准套件

本目录承载 Issue #7 与 Issue #8 的**零真实隐私、确定性种子合成测试数据生成器**与**可复现基准脚本**（Phase 0 基线设施，不引入额外常驻进程或 Python/Redis 依赖）。

## 设计原则

1. **100% 合成数据**：所有会员、员工、课程、预约与企业 SOP 均由固定伪随机种子（默认 `seed=20270101`）生成，绝不写入任何真实会员隐私或真实业务资料。
2. **可核对 Golden 真值**：生成器同时产出精确的 `golden.json`（30 天各服务活跃去重会员数、完成课次、14 天内到期续费清单、以及知识库问答与越权负例真值），供端侧 DuckDB-Wasm、SQLite FTS5 与语音任务基准自动对账。
3. **隔离输出**：生成产物默认输出到系统临时目录或 `.cache/vivian-fixtures`（不污染 Git 工作树）。

## 快速运行

```bash
# 生成默认规模（10 员工 / 100 会员 / 5 服务 / 1,000 课次 + 知识库 SOP + Golden 真值）
node benchmarks/files/generate-fixtures.mjs --sessions 1000 --out .cache/vivian-fixtures/1k

# 生成大规模基准集（10k / 100k 课次）
node benchmarks/files/generate-fixtures.mjs --sessions 10000 --out .cache/vivian-fixtures/10k

# 运行本地 SQLite WAL + 零 DDL 投影 + Keyset 导出 + 确定性真值自检
node benchmarks/files/bench-baseline.mjs --sessions 10000
```

## 覆盖的验收维度

- **Issue #7**：5 大服务模块（美容护肤、精品健身/瑜伽/普拉提、知识付费/培训、宠物生活服务、珠宝与私人穿搭）、未绑定账号会员、同音/同名消歧样本（林欣 / 林心）、撤权与到期续费边界、SQL Golden 真值。
- **Issue #8**：中英混合企业 SOP 与越权/草稿/旧版陷阱文档、不可压缩伪随机文件流 SHA-256 清单、安全负例元数据（含提示注入文本样本）。
