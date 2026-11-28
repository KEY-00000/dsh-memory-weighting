# 存储契约（Storage Contract）

`dsh-memory-weighting` 是纯函数库，不绑定任何数据库。使用方只需提供下列字段/表（SQLite 为例），
把函数返回值写进去；读取时把行原样传给函数即可。

## 1. `memories` 需要的最小列

| 列 | 类型 | 语义 |
|---|---|---|
| `id` | INTEGER PK | 记忆 id（纯函数只用它做关联，不解析） |
| `kind` | TEXT | fact / preference / project / promise / episode（可自定义，未知 kind 按 0 加成） |
| `content` | TEXT | 记忆正文（prompt 只截前 160 字） |
| `weight` | REAL | 当前权重，约定 `[0.05, 0.95]`；`>= 0.9` 视为受保护 |
| `weight_reason` | TEXT | 权重理由（审计；没有理由的调整不应生效） |
| `weight_source` | TEXT | `derived`（规则/自我）或 `human`（人类指定，自我不得覆盖） |
| `pinned` | INTEGER | 1 = 受保护：不软遗忘、不降权、漂移再慢 10 倍 |
| `weight_updated_at` | TEXT | 权重最后变更时间（衰减积分起点 + 回顾 CAS 前置条件） |
| `recorded_at` | TEXT | 首次记录时间（软遗忘 age 起算点） |
| `next_review_at` | TEXT NULL | 下次复习时间；NULL = 从未复习、视为到期 |
| `review_count` | INTEGER | 已复习次数 |
| `status` | TEXT | `active` / `dormant` / `forgotten` 等；只有 active 参与统计与到期 |
| `source_tier` | TEXT | T0–T3 来源分级（可选；T3 默认不参与回顾） |
| `source_status` | TEXT | refuted/suspect（可选；默认排除） |

> 其中只有 `weight`、`weight_updated_at`、`recorded_at`、`next_review_at`、`review_count`、
> `weight_source`、`pinned`、`status` 是**必需**的；其余按你自己的记忆模型可省。

## 2. 两张审计表

### `review_log`（每批回顾一条）

```sql
CREATE TABLE IF NOT EXISTS review_log (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  at        TEXT NOT NULL,
  batch     TEXT,              -- JSON: [{id,kind,weight,content(前120字)}]
  decisions TEXT,              -- JSON: 模型原始决策（含 delta/reason）
  tokens    INTEGER DEFAULT 0,
  applied   INTEGER DEFAULT 0,
  source    TEXT DEFAULT 'auto' -- auto | cli
);
```

### `weight_snapshots`（每天一条，同日覆盖）

```sql
CREATE TABLE IF NOT EXISTS weight_snapshots (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  at             TEXT NOT NULL,
  day            TEXT NOT NULL,
  n              INTEGER DEFAULT 0,
  mean           REAL DEFAULT 0,
  median         REAL DEFAULT 0,
  p10            REAL DEFAULT 0,
  p90            REAL DEFAULT 0,
  share_high     REAL DEFAULT 0,
  share_low      REAL DEFAULT 0,
  human_count    INTEGER DEFAULT 0,
  pinned_count   INTEGER DEFAULT 0,
  up_total       REAL DEFAULT 0,
  down_total     REAL DEFAULT 0,
  review_batches INTEGER DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_weight_snap_day ON weight_snapshots(day);
```

## 3. 使用方需要实现的 adapter（最小集合）

```js
// 读：到期批次（等价 SQL 见下）
dueForReview(nowIso, limit) -> rows
// 写：回顾应用（必须带乐观并发前置条件）
updateMemoryReview({ id, weight, weightUpdatedAt, weightReason, nextReviewAt, reviewCount, expectWeightUpdatedAt }) -> { applied: boolean }
// 写：审计
addReviewLog({ at, batch, decisions, tokens, applied, source })
// 读：日志（按时间倒序 / 从某时刻起）
reviewLogs(limit) / reviewLogsSince(sinceIso, limit)
// 写/读：快照
insertWeightSnapshot(snapshot) / weightSnapshots(days, nowIso) / latestWeightSnapshot()
// 读：全量活跃记忆（统计用；建议分页）
allActiveMemories() -> rows
```

### 到期查询参考 SQL

```sql
SELECT * FROM memories
WHERE status='active'
  AND COALESCE(weight_source,'derived') <> 'human'
  AND COALESCE(source_tier,'T1') <> 'T3'
  AND COALESCE(source_status,'active') NOT IN ('refuted','suspect')
  AND (next_review_at IS NULL OR next_review_at <= ?)
ORDER BY COALESCE(next_review_at, recorded_at), id
LIMIT ?;
```

### 条件更新参考 SQL（乐观并发）

```sql
UPDATE memories
SET weight=?, weight_updated_at=?, weight_reason=?, next_review_at=?, review_count=?
WHERE id=? AND (weight_updated_at IS ? OR weight_updated_at = ?);
-- 断言 changes === 1，否则视为冲突、不重试旧值（让调用方重读后重新决策）
```

## 4. 不变量（使用方必须保证）

1. `weight` 永远在 `[0.05, 0.95]`；`>= 0.9` 的行应同时视为受保护（`pinned=1` 或由你的模型等价保证）。
2. `weight_source='human'` 的行：引擎不自动强化、不参与回顾、不被自动降权。
3. 受保护行（`pinned=1`）不得被自动降权；允许上调与推进排期。
4. 软遗忘只改 `status='dormant'`，不物理删除；硬删除只能由用户显式操作。
5. 所有「现在」由调用方传入（ISO 字符串），函数内部不读真实时钟。
6. 所有写操作应带审计：`weight_reason`、`review_log`、快照；保证可回放/可解释。

## 5. 可选：冷热分层（主库 + 年度副库）

当记忆达到数万条 / events 明显膨胀时，可以在不改本库 API 的前提下加一层「主库热数据 + `archive/YYYY.sqlite` 冷数据」的存储架构：
下沉条件用本库的 `weight` 与 `last_access`，冷检索命中后用 `rehearse()` 提升权重。
完整的搬移协议（copy → verify → delete）、清单表、防抖、冷检索预算与事件归档见 [`TIERING-PATTERN.md`](TIERING-PATTERN.md)。

## 6. 可选的参考实现

本仓库提供两个参考实现：

- `example/in-memory.mjs`：零依赖的内存实现（数组 + 简单方法），演示
  「编码 → 复习 → 衰减 → 到期回顾 → 应用 → 统计 → 快照 → 告警」全流程；
- `src/sqlite.js`（子路径 `dsh-memory-weighting/sqlite`）：用 Node 内置 `node:sqlite` 实现本文的 SQLite 契约
  （包含 `dueForReview`、带乐观并发的 `updateMemoryReview`、`review_log`、`weight_snapshots` 同日覆盖）；
  `example/sqlite-demo.mjs` 跑通全流程（需要 Node >= 22.5）。

两者都可直接复制成你自己的 adapter；核心库不依赖它们。