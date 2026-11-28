// 可选 SQLite adapter（Node >= 22.5 的 node:sqlite），实现 docs/STORAGE-CONTRACT.md 的核心接口。
// 通过子路径导入：import { SqliteMemoryStore } from 'dsh-memory-weighting/sqlite'
// 主入口（index.js）不加载本模块，纯函数用户无需安装/启用 SQLite。
// 生产使用请按自己的 schema/迁移策略改写；本模块只覆盖权重/复习/曲线所需的最小表。
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memories (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  kind              TEXT NOT NULL,
  content           TEXT NOT NULL,
  weight            REAL NOT NULL DEFAULT 0.4,
  weight_reason     TEXT,
  weight_source     TEXT NOT NULL DEFAULT 'derived',
  pinned            INTEGER NOT NULL DEFAULT 0,
  weight_updated_at TEXT,
  recorded_at       TEXT NOT NULL,
  last_access       TEXT,
  reinforced_at     TEXT,
  next_review_at    TEXT,
  review_count      INTEGER NOT NULL DEFAULT 0,
  status            TEXT NOT NULL DEFAULT 'active',
  source_tier       TEXT DEFAULT 'T1',
  source_status     TEXT DEFAULT 'active'
);
CREATE INDEX IF NOT EXISTS idx_mem_due ON memories(status, next_review_at);
CREATE INDEX IF NOT EXISTS idx_mem_weight ON memories(weight);

CREATE TABLE IF NOT EXISTS review_log (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  at        TEXT NOT NULL,
  batch     TEXT,
  decisions TEXT,
  tokens    INTEGER DEFAULT 0,
  applied   INTEGER DEFAULT 0,
  source    TEXT DEFAULT 'auto'
);
CREATE INDEX IF NOT EXISTS idx_review_log_at ON review_log(at);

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
`

function jsonParse(text, fallback) {
  try { return JSON.parse(text) } catch { return fallback }
}

export class SqliteMemoryStore {
  constructor(file) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA journal_mode=WAL')
    this.db.exec(SCHEMA)
  }

  // ---------- memories ----------

  insertMemory({
    kind = 'episode',
    content = '',
    weight = 0.4,
    weightReason = null,
    weightSource = 'derived',
    pinned = false,
    weightUpdatedAt = null,
    recordedAt = null,
    nextReviewAt = null,
    reviewCount = 0,
    status = 'active',
    sourceTier = 'T1',
    sourceStatus = 'active',
  } = {}) {
    const at = recordedAt || new Date().toISOString()
    const info = this.db.prepare(
      `INSERT INTO memories(kind,content,weight,weight_reason,weight_source,pinned,weight_updated_at,recorded_at,next_review_at,review_count,status,source_tier,source_status)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(kind, content, Number(weight) || 0, weightReason, weightSource, pinned ? 1 : 0, weightUpdatedAt || at, at, nextReviewAt, Number(reviewCount) || 0, status, sourceTier, sourceStatus)
    return Number(info.lastInsertRowid)
  }

  getMemory(id) {
    return this.db.prepare('SELECT * FROM memories WHERE id=?').get(Number(id))
  }

  updateMemory(id, patch = {}) {
    const cols = ['kind', 'content', 'weight', 'weight_reason', 'weight_source', 'pinned', 'weight_updated_at', 'recorded_at', 'last_access', 'reinforced_at', 'next_review_at', 'review_count', 'status', 'source_tier', 'source_status']
    const sets = []
    const vals = []
    for (const c of cols) if (patch[c] !== undefined) { sets.push(c + '=?'); vals.push(patch[c]) }
    if (!sets.length) return { changes: 0 }
    const info = this.db.prepare(`UPDATE memories SET ${sets.join(', ')} WHERE id=?`).run(...vals, Number(id))
    return { changes: Number(info.changes) }
  }

  /** 被想起 → 复习强化；调用方算好新权重（rehearse(weight)） */
  rehearseMemory(id, weight, at) {
    return this.updateMemory(id, { weight: Number(weight), weight_updated_at: at, last_access: at, reinforced_at: at })
  }

  /** 回顾应用：带乐观并发（expectWeightUpdatedAt 不匹配则不写） */
  updateMemoryReview({ id, weight, weightUpdatedAt, weightReason, nextReviewAt, reviewCount, expectWeightUpdatedAt = null }) {
    const info = this.db.prepare(
      `UPDATE memories
       SET weight=?, weight_updated_at=?, weight_reason=?, next_review_at=?, review_count=?
       WHERE id=? AND CAST(COALESCE(weight_updated_at,'') AS TEXT)=?`,
    ).run(Number(weight), weightUpdatedAt, weightReason, nextReviewAt, Number(reviewCount), Number(id), expectWeightUpdatedAt === null ? '' : String(expectWeightUpdatedAt))
    return { applied: Number(info.changes) === 1 }
  }

  dueForReview(nowIso, limit = 4) {
    return this.db.prepare(
      `SELECT * FROM memories
       WHERE status='active'
         AND COALESCE(weight_source,'derived') <> 'human'
         AND COALESCE(source_tier,'T1') <> 'T3'
         AND COALESCE(source_status,'active') NOT IN ('refuted','suspect')
         AND (next_review_at IS NULL OR next_review_at <= ?)
       ORDER BY COALESCE(next_review_at, recorded_at), id
       LIMIT ?`,
    ).all(String(nowIso), Number(limit) || 4)
  }

  allActiveMemories() {
    return this.db.prepare(`SELECT * FROM memories WHERE status='active' ORDER BY id`).all()
  }

  // ---------- review log ----------

  addReviewLog({ at, batch = [], decisions = [], tokens = 0, applied = 0, source = 'auto' } = {}) {
    this.db.prepare('INSERT INTO review_log(at,batch,decisions,tokens,applied,source) VALUES(?,?,?,?,?,?)')
      .run(at, JSON.stringify(batch), JSON.stringify(decisions), Number(tokens) || 0, Number(applied) || 0, source)
  }

  reviewLogs(limit = 20) {
    return this.db.prepare('SELECT * FROM review_log ORDER BY id DESC LIMIT ?').all(Number(limit) || 20)
      .map((r) => ({ ...r, batch: jsonParse(r.batch, []), decisions: jsonParse(r.decisions, []) }))
  }

  reviewLogsSince(sinceIso, limit = 100) {
    return this.db.prepare('SELECT * FROM review_log WHERE at >= ? ORDER BY id DESC LIMIT ?').all(String(sinceIso), Number(limit) || 100)
      .map((r) => ({ ...r, batch: jsonParse(r.batch, []), decisions: jsonParse(r.decisions, []) }))
  }

  // ---------- weight snapshots ----------

  insertWeightSnapshot(s = {}) {
    this.db.prepare(
      `INSERT INTO weight_snapshots(at,day,n,mean,median,p10,p90,share_high,share_low,human_count,pinned_count,up_total,down_total,review_batches)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(day) DO UPDATE SET
         at=excluded.at, n=excluded.n, mean=excluded.mean, median=excluded.median, p10=excluded.p10, p90=excluded.p90,
         share_high=excluded.share_high, share_low=excluded.share_low, human_count=excluded.human_count,
         pinned_count=excluded.pinned_count, up_total=excluded.up_total, down_total=excluded.down_total,
         review_batches=excluded.review_batches`,
    ).run(s.at, s.day, s.n || 0, s.mean || 0, s.median || 0, s.p10 || 0, s.p90 || 0, s.shareHigh || 0, s.shareLow || 0, s.humanCount || 0, s.pinnedCount || 0, s.upTotal || 0, s.downTotal || 0, s.reviewBatches || 0)
  }

  weightSnapshots(days = 90, nowIso = new Date().toISOString()) {
    const cutoff = new Date(new Date(nowIso).getTime() - Math.max(1, Number(days) || 90) * 86400000).toISOString().slice(0, 10)
    return this.db.prepare('SELECT * FROM weight_snapshots WHERE day >= ? ORDER BY day ASC').all(cutoff)
  }

  latestWeightSnapshot() {
    return this.db.prepare('SELECT * FROM weight_snapshots ORDER BY day DESC LIMIT 1').get()
  }

  close() {
    this.db.close()
  }
}