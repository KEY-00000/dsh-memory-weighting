# dsh-memory-weighting

**当前版本：0.2.0**

> 从已归档的 **dsh-self v0.23.0** 抽出的「记忆权重 + 自然遗忘 + 间隔复习」纯函数库。
> 0.2.0 起附带可选的 SQLite adapter（`dsh-memory-weighting/sqlite`），核心仍保持纯函数、零依赖。
> **零依赖、MIT、不绑定存储/模型/框架**：把「记忆的轻重、淡忘、复习、体检」这四件事交给它，你只管存和取。
>
> *Governed memory weighting, natural forgetting and spaced review for agent memory. Pure functions, zero dependencies, MIT.*

## 它解决什么问题

大多数「记忆插件」能存、能检索，但**记忆的生死是草率的**：

- 所有记忆一个权重 → 回忆时噪音淹没重点；
- 只有「越新越重要」→ 旧但重要的事被淹没；
- 永远不忘 → 库越大越慢、越吵；
- 权重乱涨 → 什么都重要，等于什么都不重要；
- 没有排期 → 从不回看、也从不修复错误。

这个库把 dsh-self 里验证过的整套机制单独拿出来：

| 能力 | 机制 |
|---|---|
| 编码先验 | 类型/重要性/张力/身份相关性 → 初始权重；边界事件自动保护 |
| 复习强化 | 被检索/被重复提及 → 边际递减地加权；人类指定权重不被覆盖 |
| 自然遗忘 | `dw/dt = -r0·w·(1-w)^3`，永不为 0；高权重极慢；受保护再慢 10 倍 |
| 软遗忘 | 存留率低于 5% → 标记 dormant（可恢复，不物理删除） |
| 间隔复习 | `7d × 2^review_count × (0.5+weight)`，clamp 1–365 天 |
| 受限回顾 | 模型只给 keep/up/down；delta≤0.1、单日上调≤0.3、pinned 不降权、human 不动、CAS 防覆盖 |
| 体检 | 每日/每批快照 + 权重通胀/塌陷/同质化告警 + 文本/SVG |

## 30 秒示例

```js
import {
  priorWeight, perturbWeight, rehearse,
  weightAfterDays, dueMemories,
  parseReviewResult, applyReviewDecisions,
  weightStats, makeSnapshot, curveAlerts,
} from 'dsh-memory-weighting'

// 编码
const prior = priorWeight({ kind: 'fact', importance: 0.9, identityHit: true })
const weight = perturbWeight(prior.weight, 'seed:event-123')   // 确定性 ±0.01

// 被想起 → 复习强化
const w2 = rehearse(weight)                                   // w + 0.1*(1-w)

// 时间流逝 → 自然衰减（永不为 0）
const w3 = weightAfterDays(w2, 365)

// 到期回顾 → 严格 JSON → 受限应用
const batch = dueMemories(rows, new Date().toISOString(), 4)
const parsed = parseReviewResult(modelText, batch.map((m) => m.id))
const { patches, applied, skipped } = applyReviewDecisions(batch, parsed.decisions, { now })
```

完整可运行示例：

- `node example/in-memory.mjs`：零依赖、数组模拟存储（Node >= 20）；
- `node example/sqlite-demo.mjs`：真实 SQLite 全流程（编码 → 复习 → 衰减 → 到期回顾 → 条件更新 → 快照），
  使用包内可选 adapter `dsh-memory-weighting/sqlite`；需要 Node >= 22.5 的 `node:sqlite`。

## 它是什么 / 不是什么

**是**：一组纯函数 + 一个存储契约。任何 JS/TS 记忆系统（DSH 插件、Node 服务、桌面 app）都能内联或依赖使用。

**不是**：不是一个记忆插件；不提供存储、检索、embedding、LLM 调用、界面。它只负责「记忆生命周期」这一层。

> 如果你要的是一个开箱即用的 DSH 记忆插件，请用 dsh-engram / dsh-prime-memory / dsh-memgas 等完整项目；
> 如果你想给自己的记忆系统补上「权重治理 + 遗忘 + 复习」，这个库是给你用的。

## 核心模块

| 文件 | 内容 |
|---|---|
| `src/weight.js` | `priorWeight / perturbWeight / rehearse / reviseWeight`、`weightAfterDays / retention / tauDays / weightHalfLifeDays / isStale`、`rankByWeight / rankBoost` |
| `src/review.js` | `reviewIntervalDays / nextReviewAt / dueMemories / buildReviewPrompt / parseReviewResult / applyReviewDecisions` |
| `src/weight-curve.js` | `weightStats / makeSnapshot / curveAlerts / renderCurveText / renderCurveSvg` |
| `src/sqlite.js`（可选） | `SqliteMemoryStore`：`node:sqlite` 参考 adapter，子路径 `dsh-memory-weighting/sqlite` |

完整 API 看源码（每个函数都有注释）或 `docs/STORAGE-CONTRACT.md`。

## SQLite adapter（可选，`dsh-memory-weighting/sqlite`）

`src/sqlite.js` 用 Node 内置 `node:sqlite`（Node >= 22.5）实现了 `docs/STORAGE-CONTRACT.md` 的核心接口：
`memories` + `review_log` + `weight_snapshots`，含 `dueForReview`、带乐观并发的 `updateMemoryReview`、
`rehearseMemory`、快照同日覆盖等。**主入口不加载它**，纯函数用户零负担。

```js
import { SqliteMemoryStore } from 'dsh-memory-weighting/sqlite'

const store = new SqliteMemoryStore('./memory.sqlite')
const id = store.insertMemory({ kind: 'fact', content: '用户的名字是「李明」', weight: 0.85, recordedAt: now })
const due = store.dueForReview(now, 4)
```

生产使用请按自己的 schema/迁移策略改写，或把表结构换成你已有的记忆表。仓库内的 `test/sqlite.test.mjs`
覆盖契约（Node < 22.5 时自动跳过）。

> 完整的 SQLite 适配器参考（4,198 行、schema v19、FTS5、36 张表、向量/分层）在归档的 dsh-self 仓库的
> `lib/adapters/sqlite.js`；本仓库只保留最小核心版本，避免把整个存储层搬进来。

## 集成步骤（约 1–3 天）

1. **建表**：给 `memories` 加 8 个必需列；建 `review_log`、`weight_snapshots`（DDL 见 `docs/STORAGE-CONTRACT.md`）。
2. **编码**：写入前 `priorWeight(...)` + `perturbWeight(...)`，把 `weight / weight_reason / pinned` 落库。
3. **检索命中**：命中后调 `rehearse(weight)`（建议在回合结束时批量结算，避免重复强化）。
4. **维护任务**（每天/每轮）：`weightAfterDays` 更新权重；`isStale` → `status='dormant'`。
5. **回顾循环**（可选，需要模型）：`dueForReview` 取批 → `buildReviewPrompt` → 模型 → `parseReviewResult` → `applyReviewDecisions` → 条件更新落库 → `addReviewLog`；每批后 `weightStats/makeSnapshot/curveAlerts`。

存储适配器最小接口、参考 SQL、不变量见 [`docs/STORAGE-CONTRACT.md`](docs/STORAGE-CONTRACT.md)。

## 关键数值（实测 `weightHalfLifeDays`）

| 权重 | 半衰期 | 受保护（×10） |
|---:|---:|---:|
| 0.4 | ≈ 742 天（约 2 年） | ≈ 20 年 |
| 0.7 | ≈ 7.7 年 | ≈ 76 年 |
| 0.9 | ≈ 59 年 | ≈ 587 年 |
| 0.95 | ≈ 219 年 | 更长 |

软遗忘：`τ(w)=1天×exp(ln30·w/0.5)`，`retention=exp(-age/τ)`；**age 从 recorded_at 起算，复习只抬高权重/时间常数，不重置年龄**。

## 测试

```bash
npm test          # node --test：65 条（权重 22 / 复习 11 / 曲线 29 / SQLite 契约 3，无 node:sqlite 时自动跳过）
node example/in-memory.mjs
npm pack --dry-run
```

只依赖 Node 内置 `node:test` / `node:assert`；运行时零依赖。

## 隐私与安全

- 运行时**零依赖**：不读文件、不联网、不写数据库；「现在」与全部数据行都由调用方传入。
- 本仓库**不包含**任何数据库、真实记忆条目、用户数据、凭据或内网地址；测试与示例使用的全部是虚构文本。
- 唯一与存储相关的内容是 `docs/STORAGE-CONTRACT.md` 里的建表 DDL 文本，它不是可执行数据库，也不含数据。

## 来源与许可

- 抽取自内部项目 **dsh-self v0.23.0**（2026-11-28 归档），保留原作者版权与 MIT 许可。
- 本仓库是独立衍生库：只包含权重/复习/曲线三个纯函数模块、测试与文档；不包含原项目的数据库、用户数据、配置或凭据。
- 设计说明已自包含在本文、源码注释与 `docs/STORAGE-CONTRACT.md` 中，不依赖原项目文档。
- **MIT License**（见 `LICENSE`）。

## Roadmap（0.x）

- **0.1**：纯函数 + 存储契约 + 62 条测试。
- **0.2**：可选 SQLite adapter 进入核心子路径 `dsh-memory-weighting/sqlite` + 3 条契约测试（当前）。
- **后续（按需）**：DSH 插件接入示例、TypeScript 类型声明、`dsh-memory-tiering` 分层包。
- **0.3（按需）**：SQLite 主库 + 年度副库冷热分层（见 [`docs/TIERING-PATTERN.md`](docs/TIERING-PATTERN.md)）——先以设计模式提供，有真实需求再抽成 `dsh-memory-tiering` 独立包。
- 语义化版本；0.x 阶段 API 可能小改，1.0 前会先冻结接口并补迁移说明。