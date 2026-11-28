// 自我回顾单测（v0.9，规格 §3.9）：排期、批次、JSON 判定、权重应用。
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  REVIEW_DEFAULTS,
  applyReviewDecisions,
  buildReviewPrompt,
  dueMemories,
  isReviewable,
  nextReviewAt,
  parseReviewResult,
  reviewIntervalDays,
} from '../src/review.js'

const NOW = '2026-11-25T00:00:00.000Z'
const daysAgo = (n) => new Date(new Date(NOW).getTime() - n * 86400000).toISOString()

function mem(over = {}) {
  return {
    id: 1,
    kind: 'fact',
    content: '用户在做「自我层」项目',
    weight: 0.5,
    status: 'active',
    weight_source: 'derived',
    recorded_at: daysAgo(30),
    review_count: 0,
    ...over,
  }
}

// ---------- 排期 ----------

test('间隔：base 7d × 2^n × (0.5+weight)，clamp 1–365 天', () => {
  assert.equal(reviewIntervalDays(0, 0.5), 7)
  assert.equal(reviewIntervalDays(1, 0.5), 14)
  assert.equal(reviewIntervalDays(2, 0.5), 28)
  assert.equal(reviewIntervalDays(0, 0.9), 10)
  assert.equal(reviewIntervalDays(20, 0.9), 365, '上限 365')
  assert.equal(reviewIntervalDays(0, 0), 4, '最低权重也是 3.5 天 → 1 天以上')
  const at = nextReviewAt(NOW, 0, 0.5)
  assert.equal(Date.parse(at) - Date.parse(NOW), 7 * 86400000)
})

test('可回顾：human 来源不动，forgotten 不回顾', () => {
  assert.equal(isReviewable(mem()), true)
  assert.equal(isReviewable(mem({ weight_source: 'human' })), false)
  assert.equal(isReviewable(mem({ status: 'forgotten' })), false)
  assert.equal(isReviewable(null), false)
})

test('到期批次：null 视为到期、未来不到期、按排期升序、遵守 limit', () => {
  const list = [
    mem({ id: 1, next_review_at: null }),
    mem({ id: 2, next_review_at: '2026-12-01T00:00:00.000Z' }),
    mem({ id: 3, next_review_at: '2026-11-01T00:00:00.000Z' }),
    mem({ id: 4, next_review_at: '2026-11-20T00:00:00.000Z', weight_source: 'human' }),
  ]
  const due = dueMemories(list, NOW, 10)
  assert.deepEqual(due.map((m) => m.id), [1, 3])
  assert.equal(dueMemories(list, NOW, 1).length, 1)
})

// ---------- prompt ----------

test('回顾 prompt：带记忆、构想、规则与严格 JSON 格式', () => {
  const p = buildReviewPrompt([mem()], {
    now: NOW,
    aspiration: { content: '把自我层做扎实' },
    threads: [{ content: '要不要做进日常' }],
    tension: [{ channel: 'harm', value: 0.4 }],
  })
  assert.match(p.system, /只输出一个 JSON/)
  assert.match(p.user, /#1/)
  assert.match(p.user, /自我层/)
  assert.match(p.user, /把自我层做扎实/)
  assert.match(p.user, /harm: 0\.40/)
  assert.match(p.user, /keep/)
  assert.match(p.user, /不能 down/)
})

// ---------- 解析 ----------

test('解析：合法 keep/up/down；围栏容忍；id 必须属于本批', () => {
  const ok = parseReviewResult('{"decisions":[{"id":1,"action":"keep"},{"id":2,"action":"up","delta":0.05,"reason":"最近常被提到"}]}', [1, 2])
  assert.equal(ok.decisions.length, 2)
  assert.equal(ok.decisions[1].delta, 0.05)

  const fenced = parseReviewResult('```json\n{"decisions":[{"id":1,"action":"down","delta":0.1,"reason":"已不重要"}]}\n```', [1])
  assert.equal(fenced.decisions[0].delta, -0.1)

  assert.equal(parseReviewResult('{"decisions":[{"id":9,"action":"keep"}]}', [1]), null, '未知 id 整批丢弃')
  assert.equal(parseReviewResult('{"decisions":[{"id":1,"action":"up","delta":0.05}]}', [1]), null, 'up 缺 reason')
  assert.equal(parseReviewResult('{"decisions":[{"id":1,"action":"weird"}]}', [1]), null)
  assert.equal(parseReviewResult('', [1]), null)
  assert.equal(parseReviewResult('{"decisions":[]}', [1]), null)
})

test('解析：delta 绝对值超过 0.1 会被 clamp', () => {
  const r = parseReviewResult('{"decisions":[{"id":1,"action":"up","delta":0.9,"reason":"很重要"}]}', [1])
  assert.equal(r.decisions[0].delta, REVIEW_DEFAULTS.deltaLimit)
})

// ---------- 应用 ----------

test('应用：up/down 改权重，review_count 与下一次排期推进', () => {
  const m = mem({ weight: 0.4 })
  const r = applyReviewDecisions([m], [
    { id: 1, action: 'up', delta: 0.05, reason: '仍相关' },
  ], { now: NOW })
  assert.equal(r.applied, 1)
  const patch = r.patches[0]
  // v0.21 E02：补丁字段为 camelCase（与 sqlite.updateMemoryReview 解构一致）
  assert.ok(Math.abs(patch.weight - 0.45) < 1e-9)
  assert.equal(patch.reviewCount, 1)
  assert.equal(patch.weightReason, 'review: 仍相关')
  assert.equal(patch.weightUpdatedAt, NOW)
  assert.ok(Date.parse(patch.nextReviewAt) > Date.parse(NOW))
})

test('应用：受保护记忆不降权，但排期仍推进', () => {
  const m = mem({ weight: 0.9, pinned: 1 })
  const r = applyReviewDecisions([m], [{ id: 1, action: 'down', delta: 0.1, reason: '想降' }], { now: NOW })
  assert.equal(r.patches[0].weight, 0.9, '权重不变')
  assert.equal(r.patches[0].reviewCount, 1, '排期推进（E02 camelCase 契约）')
  assert.ok(r.skipped.some((s) => s.reason.includes('受保护')))
})

test('应用：human 来源跳过；不存在的 id 跳过', () => {
  const r = applyReviewDecisions([mem({ weight_source: 'human' })], [
    { id: 1, action: 'up', delta: 0.1, reason: 'x' },
    { id: 99, action: 'keep' },
  ], { now: NOW })
  assert.equal(r.applied, 0)
  assert.equal(r.skipped.length, 2)
})

test('应用：单批上调总量受 dailyUpCap 限制', () => {
  const list = [mem({ id: 1 }), mem({ id: 2 }), mem({ id: 3 }), mem({ id: 4 })]
  const r = applyReviewDecisions(list, [
    { id: 1, action: 'up', delta: 0.1, reason: 'a' },
    { id: 2, action: 'up', delta: 0.1, reason: 'b' },
    { id: 3, action: 'up', delta: 0.1, reason: 'c' },
    { id: 4, action: 'up', delta: 0.1, reason: 'd' },
  ], { now: NOW })
  assert.ok(r.upTotal <= REVIEW_DEFAULTS.dailyUpCap + 1e-9)
  assert.ok(r.skipped.some((s) => s.reason.includes('额度')))
})

test('应用：权重上限 0.95', () => {
  const r = applyReviewDecisions([mem({ weight: 0.94 })], [{ id: 1, action: 'up', delta: 0.1, reason: 'x' }], { now: NOW })
  assert.ok(r.patches[0].weight <= 0.95)
})
