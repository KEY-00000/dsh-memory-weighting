# Changelog

本项目遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)；当前为实验性 `0.x`，API 可能小改。

## [0.1.0] - 2026-11-28

### Added

- 从已归档的 [dsh-self](https://github.com/KEY-00000/dsh-self) v0.23.0 抽出三个纯函数模块：
  - `src/weight.js`：编码先验、复习强化、权重时间漂移（微分方程）、软遗忘、排序加权、有界随机扰动；
  - `src/review.js`：间隔复习排期、到期批次、prompt 构建、严格 JSON 解析、受限应用（delta / 日上限 / 保护 / human 只读）；
  - `src/weight-curve.js`：权重分布统计、每日快照、通胀/塌陷/同质化告警、CLI 文本与内联 SVG。
- `docs/STORAGE-CONTRACT.md`：最小存储字段、两张审计表 DDL、adapter 接口、参考 SQL 与不变量。
- `docs/TIERING-PATTERN.md`：SQLite 主库 + 年度副库冷热分层设计模式（copy→verify→delete、防抖、冷检索、events 归档、配置与抽取评估），不属于 0.1 运行时。
- `example/in-memory.mjs`：零依赖全流程示例（编码 → 复习 → 衰减 → 到期回顾 → 应用 → 统计 → 告警）。
- `example/sqlite-store.mjs` + `example/sqlite-demo.mjs`：`node:sqlite` 参考 adapter 与真实 SQLite 全流程 demo（需 Node >= 22.5）；不导出、不是运行时依赖。
- 62 条 `node:test` 纯函数测试（22 + 11 + 29），全部通过。

### Notes

- 运行时零依赖；只要求 Node >= 20（测试用 `node:test`）。
- 不包含存储、检索、embedding、模型调用与界面；这些由使用方按存储契约自行实现。
- MIT License，保留 dsh-self 原版权与来源说明。