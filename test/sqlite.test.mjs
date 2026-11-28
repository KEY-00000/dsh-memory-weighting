// 可选 SQLite adapter 的契约测试：动态导入；Node < 22.5（无 node:sqlite）时自动跳过。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let SqliteMemoryStore = null
try {
  ({ SqliteMemoryStore } = await import('../src/sqlite.js'))
} catch {}
const skip = SqliteMemoryStore ? false : 'node:sqlite unavailable（需要 Node >= 22.5）'

const NOW = '2026-11-28T00:00:00.000Z'

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-sqlite-'))
  return { dir, store: new SqliteMemoryStore(path.join(dir, 'memory.sqlite')) }
}

function cleanup(ctx) {
  try { ctx.store.close() } catch {}
  fs.rmSync(ctx.dir, { recursive: true, force: true })
}

test('SQLite adapter：写入/读取/到期批次（human 不参与）', { skip }, () => {
  const ctx = tempStore()
  try {
    const id = ctx.store.insertMemory({ kind: 'fact', content: '用户的名字是「李明」', weight: 0.85, weightUpdatedAt: NOW, recordedAt: NOW })
    ctx.store.insertMemory({ kind: 'fact', content: '人类指定权重', weight: 0.5, weightSource: 'human', weightUpdatedAt: NOW, recordedAt: NOW })
    assert.equal(ctx.store.allActiveMemories().length, 2)

    const row = ctx.store.getMemory(id)
    assert.equal(row.content, '用户的名字是「李明」')
    assert.equal(row.weight, 0.85)

    const due = ctx.store.dueForReview(NOW, 10)
    assert.equal(due.length, 1, 'human 来源不参与回顾')
    assert.equal(due[0].id, id)
  } finally {
    cleanup(ctx)
  }
})

test('SQLite adapter：回顾条件更新（CAS）与审计日志', { skip }, () => {
  const ctx = tempStore()
  try {
    const id = ctx.store.insertMemory({ kind: 'episode', content: '旧事', weight: 0.4, weightUpdatedAt: NOW, recordedAt: NOW })
    const first = ctx.store.updateMemoryReview({
      id, weight: 0.45, weightUpdatedAt: NOW, weightReason: 'review: 重要', nextReviewAt: '2026-12-05T00:00:00.000Z', reviewCount: 1,
      expectWeightUpdatedAt: NOW,
    })
    assert.equal(first.applied, true)
    assert.equal(ctx.store.getMemory(id).weight, 0.45)
    assert.equal(ctx.store.getMemory(id).review_count, 1)

    // 旧前置条件 → 拒绝写入（模拟模型等待期间被其他写者改写）
    const stale = ctx.store.updateMemoryReview({
      id, weight: 0.9, weightUpdatedAt: NOW, weightReason: 'stale', nextReviewAt: NOW, reviewCount: 2,
      expectWeightUpdatedAt: '2020-01-01T00:00:00.000Z',
    })
    assert.equal(stale.applied, false)
    assert.equal(ctx.store.getMemory(id).weight, 0.45)

    ctx.store.addReviewLog({ at: NOW, batch: [{ id }], decisions: [{ id, action: 'up', delta: 0.05 }], tokens: 12, applied: 1, source: 'test' })
    const logs = ctx.store.reviewLogs(5)
    assert.equal(logs.length, 1)
    assert.equal(logs[0].tokens, 12)
    assert.deepEqual(logs[0].decisions, [{ id, action: 'up', delta: 0.05 }])
  } finally {
    cleanup(ctx)
  }
})

test('SQLite adapter：权重快照同日覆盖与窗口读取', { skip }, () => {
  const ctx = tempStore()
  try {
    ctx.store.insertWeightSnapshot({ at: NOW, day: '2026-11-28', n: 2, mean: 0.4, median: 0.4, p10: 0.3, p90: 0.5 })
    ctx.store.insertWeightSnapshot({ at: NOW, day: '2026-11-28', n: 3, mean: 0.5, median: 0.5, p10: 0.3, p90: 0.7 })
    const latest = ctx.store.latestWeightSnapshot()
    assert.equal(latest.day, '2026-11-28')
    assert.equal(latest.n, 3, '同日应覆盖为最新快照')
    assert.equal(ctx.store.weightSnapshots(90, NOW).length, 1)
  } finally {
    cleanup(ctx)
  }
})