# Changelog

本项目遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)；当前为实验性 `0.x`，API 可能小改。

## [0.2.0] - 2026-11-28

### Added

- **可选 SQLite adapter 进入核心子路径**：`src/sqlite.js`，通过 `dsh-memory-weighting/sqlite` 导入；
  实现存储契约的核心表与 API（`memories` + `review_log` + `weight_snapshots`、`dueForReview`、
  带乐观并发的 `updateMemoryReview`、`rehearseMemory`、快照同日覆盖）。使用 Node 内置 `node:sqlite`，
  **不增加任何 npm 依赖**；主入口不加载它。
- `test/sqlite.test.mjs`：3 条契约测试（Node < 22.5 无 `node:sqlite` 时自动跳过），总测试数 65。

### Changed

- `README` 增加 SQLite adapter 用法、Node 版本要求与模块表；`docs/STORAGE-CONTRACT.md` 的参考实现指向 `src/sqlite.js`。
- 版本号 0.2.0（新增功能，minor）。

## [0.1.0] - 2026-11-28

### Added

- 从已归档的 [dsh-self](https://github.com/KEY-00000/dsh-self) v0.23.0 抽出三个纯函数模块：
  - `src/weight.js`：编码先验、复习强化、权重时间漂移（微分方程）、软遗忘、排序加权、有界随机扰动；
  - `src/review.js`：间隔复习排期、到期批次、prompt 构建、严格 JSON 解析、受限应用（delta / 日上限 / 保护 / human 只读）；
  - `src/weight-curve.js`：权重分布统计、每日快照、通胀/塌陷/同质化告警、CLI 文本与内联 SVG。
- `docs/STORAGE-CONTRACT.md`：最小存储字段、两张审计表 DDL、adapter 接口、参考 SQL 与不变量。
- `docs/TIERING-PATTERN.md`：SQLite 主库 + 年度副库冷热分层设计模式（copy→verify→delete、防抖、冷检索、events 归档、配置与抽取评估），不属于 0.1 运行时。
- `example/in-memory.mjs`：零依赖全流程示例（编码 → 复习 → 衰减 → 到期回顾 → 应用 → 统计 → 告警）。
- `example/sqlite-demo.mjs`：真实 SQLite 全流程 demo（0.2 起改用 `src/sqlite.js`，需 Node >= 22.5）。
- 62 条 `node:test` 纯函数测试（22 + 11 + 29），全部通过。

### Notes

- 运行时零依赖；只要求 Node >= 20（测试用 `node:test`）。
- 不包含存储、检索、embedding、模型调用与界面；这些由使用方按存储契约自行实现。
- MIT License，保留 dsh-self 原版权与来源说明。