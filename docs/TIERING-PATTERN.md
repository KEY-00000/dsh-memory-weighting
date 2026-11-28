# 设计模式：SQLite 主库 + 年度副库冷热分层

> 状态：**设计文档，不属于 0.1 运行时库**。本库（`dsh-memory-weighting`）只负责权重/复习/曲线；
> 本文描述如何在不改这些纯函数的前提下，给它们加一层「冷热分层」的存储架构。
> 参考实现来自 dsh-self v0.23.0 的 `lib/core/tiering.js`（1,440 行）+ `lib/adapters/archive.js`（133 行），见文末「抽取评估」。

## 1. 为什么需要

单库 SQLite 会随记忆和事件无界增长：

- 约 12k 条记忆 ≈ 57 MB；events 每年几十 MB；
- 备份、损坏恢复、`VACUUM`、全表扫描的成本都跟着涨；
- 但多数记忆是「冷且低权重」的，检索很少用到。

目标：**主库只留热数据（小、快、常备份），冷数据按年份进 `archive/YYYY.sqlite`，深检索时按需打开。**

## 2. 架构

```
数据目录/
├── self.sqlite                 # 主库：活跃记忆 + 热事件 + 全部元数据（review_log/weight_snapshots…）
└── archive/
    ├── 2024.sqlite             # 年度副库：同构的 memories/events 表 + 自己的 FTS
    ├── 2025.sqlite
    └── 2026.sqlite
```

主库里维护两张「账本」表：

```sql
-- 副库清单（一行一年）
CREATE TABLE IF NOT EXISTS archives (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  year INTEGER NOT NULL,
  path TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'active',   -- active / sealed / missing / damaged
  memories INTEGER NOT NULL DEFAULT 0,
  events INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_checked_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_archives_year ON archives(year);

-- 搬移幂等标记：同一条记忆不会被重复搬/重复丢
CREATE TABLE IF NOT EXISTS archive_marks (
  memory_id INTEGER PRIMARY KEY,
  content_hash TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'moved',
  moved_at TEXT NOT NULL
);
```

**关键约束：WAL 模式下没有跨库事务**（跨库写只保证单库原子性）。所以不能用「一个事务同时删主库、写副库」，
必须用下面的 copy → verify → delete 协议。

## 3. 搬移协议（崩溃安全）

```
1. 选候选：weight < archiveWeight、且 last_access/recorded_at 早于 archiveAfterDays、且不在提升宽限期
2. 按「最后访问年份（无则录入年份）」分组
3. 对每个年份：
   a. 打开 archive/YYYY.sqlite
   b. INSERT OR IGNORE 写入副库
   c. 逐 id 回读校验（getMemory 能取到才算成功）；events 用集合/返回值校验
   d. 校验通过 → 在主库 DELETE 这些行
   e. 写 archive_marks（幂等标记）与更新 archives 清单
4. 任一步失败：保留主库行；下次重放会跳过已存在行并补完删除
```

最坏情况是「副库有、主库也有」（重复但**不丢**）；协议保证不会出现「主库删了、副库没有」。

> 实战细节：副库要校验「实例身份」（同一 home 的 UUID），否则误把别人的副库接进来；旧副库无 UUID 时
> 标记 legacy，导入校验通过后再采纳。删除前必须有副库实存证明，失败计入 failed 而不是静默吞掉。

## 4. 下沉（demotion）策略

| 条件 | 默认 |
|---|---|
| 仅在主库活跃记忆数 **超过软上限** 时才搬 | 40,000 条 |
| 权重低于阈值 | 0.15 |
| 最后访问/录入早于 N 天 | 180 天 |
| 提升后的宽限期（防抖） | 7 天 |
| 单批条数 / 单轮上限 | 200 / 1,000 |
| 单轮 events 搬移硬上限 | 5,000 |

低权重 + 长期未访问 = 冷数据；`weight` 正好由本库的权重模块维护，两者天然衔接。
**不要把 pinned/受保护记忆下沉**；人类明确要求删除的记忆走硬删，不归分层管。

## 5. 提升（promotion）

冷检索命中后：

1. 从副库 `importMemories` 回主库；
2. 删副库行、更新清单；
3. 记 `promoted_at` + 宽限期，期间不再被下沉（迟滞/hysteresis，避免来回搬运抖动）；
4. 更新 `last_access`/权重（可复用本库的 `rehearse`）。

## 6. 冷检索（cold search）

主库检索无结果时才走：

- 按年份 **新 → 旧** 最多打开 3 个副库；
- 总时间预算默认 **100ms**，超预算立即返回已有命中（标记 `reason='budget'`）；
- FTS + 可选向量（向量矩阵可缓存，LRU 上限 12）；
- 返回**主库格式的行**，调用方不需要知道行来自哪个副库。

## 7. events 归档

- 主库 events 超过 `events.retentionDays`（默认 90 天）或 `events.maxRows`（默认 200,000）时归档；
- 按年写入副库的 events 表；
- 单轮硬上限 5,000 条，避免一次维护把 WAL 撑爆；
- 导入校验：副库事件总量 ≤ 20,000 时做全量集合比对，超过则退化为导入返回值/逐条兜底。

## 8. 配置字段（13 个，来自参考实现）

| 字段 | 默认 | 说明 |
|---|---|---|
| `tiering.enabled` | true | 总开关 |
| `tiering.mainMaxMemories` | 40000 | 主库软上限 |
| `tiering.archiveWeight` | 0.15 | 下沉权重上限 |
| `tiering.archiveAfterDays` | 180 | 多久没访问才下沉 |
| `tiering.promoteGraceDays` | 7 | 提升宽限（防抖） |
| `tiering.sweepBatch` | 200 | 单批条数 |
| `tiering.sweepIntervalMs` | 21600000 | 扫描间隔（6h） |
| `tiering.sweepMaxPerRun` | 1000 | 单轮最多搬移 |
| `tiering.maxArchivesPerSearch` | 3 | 冷检索最多打开几个副库 |
| `tiering.coldSearchBudgetMs` | 100 | 冷检索预算 |
| `events.retentionDays` | 90 | events 保留天数 |
| `events.maxRows` | 200000 | events 主库行数上限 |

## 9. 与 `dsh-memory-weighting` 的关系

- 权重/复习函数**不关心行在主库还是副库**：它们只接收行、返回新值；副库保留同样的 `weight/next_review_at/review_count/...` 列即可。
- `archiveWeight=0.15` 与权重模块的 `isStale`/`weightAfterDays` 可以联动：低权重 + 老 = 冷数据。
- 下沉重构不应改变权重语义；提升时可调用 `rehearse()` 抬高权重。
- 常规 review 默认只读主库（冷数据不占模型预算）；需要时再提升后回顾。

## 10. 什么时候值得用 / 不值得用

**值得**：单用户长期使用 1–3 年、记忆达到数万级、events 明显膨胀；需要小主库快备份。
**不值得**：< 10k 条记忆、刚起步、没有冷检索需求——直接单库 SQLite 更简单，分层会增加两套 schema/迁移/校验成本。

## 11. 抽取评估（如果要做成代码）

| 方案 | 内容 | 成本 | 建议 |
|---|---|---|---|
| A. 只保留本文 | 设计模式 + DDL/伪代码 | 已完成 | **推荐**，先看有没有真实需求 |
| B. 独立包 `dsh-memory-tiering` | 抽 `tiering.js` + `archive.js` + 测试，SQLite-only，依赖 `node:sqlite` | 2–4 天 | 有人要“万级/十年记忆”再做 |
| C. 塞进 0.1 核心库 | 会破坏「零依赖、纯函数、易接入」定位 | 不建议 | ❌ |

参考实现规模：`tiering.js` 1,440 行 + `archive.js` 133 行 + 13 个配置字段 + 大量边界测试；
它依赖 store 接口（`archiveCandidates/exportMemories/deleteMemoriesHard/importMemories/...`）、
FTS/向量/准入模块与 `node:sqlite`，所以只适合作为 **SQLite 专用可选包**，不适合纯函数核心。

## 12. 不变量（实现时必须遵守）

1. 不假设跨库事务；只用 copy → verify → delete。
2. 任何失败都不能丢数据；宁可重复，不可缺失。
3. 搬移/提升幂等；重复执行不产生重复行或丢行。
4. 副库有实例身份；拒绝异源副库。
5. 硬删除只有用户明确操作；分层只做「搬」，不做「删」。
6. 所有操作留审计事件与清单（`archives` 表 / 日志）。