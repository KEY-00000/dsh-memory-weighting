// 记忆权重与衰减单测（规格 §3.8）
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DAY_MS,
  DECAY_FLOOR,
  DEFAULT_WEIGHT,
  MAX_WEIGHT,
  MIN_WEIGHT,
  PIN_WEIGHT,
  PROTECTED_DECAY_FACTOR,
  STALE_RETENTION,
  TAU_MID_DAYS,
  TAU_MIN_DAYS,
  isIdentityRelevant,
  isStale,
  memoryAgeDays,
  priorWeight,
  rankBoost,
  rankByWeight,
  rehearse,
  retention,
  reviseWeight,
  tauDays,
  weightAfterDays,
  weightHalfLifeDays,
  weightLabel,
} from '../src/weight.js'

const now = '2026-11-25T00:00:00.000Z'
const daysAgo = (n) => new Date(new Date(now).getTime() - n * 86400000).toISOString()
const near = (a, b, eps = 1e-9) => Math.abs(a - b) < eps

test('时间常数：权重越高衰减越慢，w=0.5 时约 30 天', () => {
  assert.ok(near(tauDays(0), TAU_MIN_DAYS, 1e-9))
  assert.ok(near(tauDays(0.5), TAU_MID_DAYS, 1e-6))
  assert.ok(tauDays(0.2) < tauDays(0.5))
  assert.ok(tauDays(0.5) < tauDays(0.8))
  assert.equal(tauDays(PIN_WEIGHT), Infinity)
  assert.equal(tauDays(1), Infinity)
})

test('存留率：刚写下时是 1，越老越低；权重越高留得越久', () => {
  assert.ok(near(retention(0.5, 0), 1))
  const r30 = retention(0.5, 30)
  assert.ok(near(r30, Math.exp(-1), 1e-6), `w=0.5/30d 应约 e^-1，实际 ${r30}`)
  assert.ok(retention(0.5, 30) > retention(0.5, 120))
  assert.ok(retention(0.8, 30) > retention(0.2, 30))
})

test('存留率：pinned 记忆不衰减（不可忘却）', () => {
  assert.equal(retention(PIN_WEIGHT, 0), 1)
  assert.equal(retention(PIN_WEIGHT, 3650), 1)
  assert.equal(retention(0.95, 9999), 1)
})

test('记忆年龄：天为单位，异常输入归零', () => {
  assert.ok(near(memoryAgeDays(daysAgo(3), now), 3, 1e-9))
  assert.equal(memoryAgeDays('bad-date', now), 0)
  assert.equal(memoryAgeDays(now, 'bad-date'), 0)
  assert.equal(memoryAgeDays('2030-01-01T00:00:00.000Z', now), 0, '未来时间按 0 天算')
})

test('软遗忘判定：低权重 + 老 → 遗忘；pinned / 高权重 / 新记忆都不算', () => {
  assert.equal(isStale(0.1, 365), true)
  assert.equal(isStale(PIN_WEIGHT, 3650), false)
  assert.equal(isStale(0.8, 365), false)
  assert.equal(isStale(0.1, 0), false)
  assert.ok(isStale(0.05, 100))
  assert.ok(retention(0.05, 100) < STALE_RETENTION)
})

test('复习强化：边际递减，越重越难升，有上限', () => {
  const a = rehearse(0.2)
  const b = rehearse(0.8)
  assert.ok(a > 0.2)
  assert.ok(a - 0.2 > b - 0.8, '轻的记忆提升幅度应更大')
  assert.ok(b <= MAX_WEIGHT)
  assert.equal(rehearse(MAX_WEIGHT), MAX_WEIGHT)
  assert.equal(rehearse(undefined), rehearse(DEFAULT_WEIGHT))
  assert.ok(rehearse(0.99) <= MAX_WEIGHT)
})

test('权重修订：受保护事件不允许自我单方面降权', () => {
  assert.equal(reviseWeight(0.8, 0.3, { protected: true }), 0.8)
  assert.equal(reviseWeight(0.8, 0.3), 0.3)
  assert.equal(reviseWeight(0.5, 1.5), MAX_WEIGHT)
  assert.equal(reviseWeight(0.5, -1), MIN_WEIGHT)
})

test('编码权重：名字/项目这类事实天然更重，情景最轻', () => {
  const name = priorWeight({ kind: 'fact', importance: 1.0 })
  const episode = priorWeight({ kind: 'episode', importance: 0.4 })
  assert.ok(name.weight > episode.weight)
  assert.ok(name.weight >= 0.7)
  assert.ok(episode.weight >= MIN_WEIGHT && episode.weight < 0.5)
})

test('编码权重：承诺加成、身份相关加成、编码时张力加成', () => {
  const base = priorWeight({ kind: 'fact', importance: 0.5 })
  const promise = priorWeight({ kind: 'promise', importance: 0.5 })
  const identity = priorWeight({ kind: 'fact', importance: 0.5, identityHit: true })
  const tense = priorWeight({ kind: 'fact', importance: 0.5, tension: 0.8 })
  assert.ok(promise.weight > base.weight)
  assert.ok(identity.weight > base.weight)
  assert.ok(tense.weight > base.weight)
  assert.match(base.reason, /规则重要性/)
  assert.match(promise.reason, /规则重要性/)
})

test('编码权重：边界/伤害事件直接不可忘却', () => {
  const p = priorWeight({ kind: 'episode', importance: 0.2, boundary: true })
  assert.equal(p.pinned, true)
  assert.ok(p.weight >= PIN_WEIGHT)
  assert.match(p.reason, /受保护/)
})

test('编码权重：始终在合法区间内且有理由（没有理由的权重不生效）', () => {
  for (const input of [{}, { importance: 5 }, { importance: -3 }, { kind: 'unknown', tension: 2 }]) {
    const p = priorWeight(input)
    assert.ok(p.weight >= MIN_WEIGHT && p.weight <= MAX_WEIGHT)
    assert.ok(p.reason.length > 0)
    assert.equal(typeof p.pinned, 'boolean')
  }
})

test('排序加权：retention × (0.5 + weight)，范围 0–1.5', () => {
  assert.ok(near(rankBoost(0.5, 0), 1))
  assert.ok(rankBoost(PIN_WEIGHT, 3650) > 1.3)
  for (const [w, age] of [[0.1, 100], [0.5, 30], [0.9, 0], [0.3, 7]]) {
    const b = rankBoost(w, age)
    assert.ok(b >= 0 && b <= 1.5, `boost 越界：${b}`)
  }
})

test('排序：单条不变', () => {
  const rows = [{ content: 'a', weight: 0.5, recorded_at: now }]
  assert.deepEqual(rankByWeight(rows, now), rows)
  assert.deepEqual(rankByWeight(null, now), [])
})

test('排序：旧但重要的记忆可以压过新的琐事（纯权重排序）', () => {
  const rows = [
    { content: '新琐事', weight: 0.2, recorded_at: daysAgo(1) },
    { content: '旧重要事', weight: 0.95, recorded_at: daysAgo(3650) },
  ]
  const sorted = rankByWeight(rows, now, { relevance: 0 })
  assert.equal(sorted[0].content, '旧重要事')
})

test('排序：相关性仍占主导（默认 0.55）', () => {
  const rows = [
    { content: '最相关', weight: 0.3, recorded_at: daysAgo(1) },
    { content: '次相关但很重', weight: 0.6, recorded_at: daysAgo(1) },
  ]
  const sorted = rankByWeight(rows, now)
  assert.equal(sorted[0].content, '最相关')
})

test('身份相关判定：名字/偏好/原则算，普通情景不算', () => {
  assert.equal(isIdentityRelevant({ kind: 'fact', content: '用户的名字是「李明」' }), true)
  assert.equal(isIdentityRelevant({ kind: 'preference', content: '用户更偏好先看结论' }), true)
  assert.equal(isIdentityRelevant({ kind: 'episode', content: '用户说：今天下雨了' }), false)
})

test('权重漂移：所有记忆的权重都会随时间下降（时间为 0 不变）', () => {
  assert.ok(near(weightAfterDays(0.5, 0), 0.5))
  assert.ok(weightAfterDays(0.5, 30) < 0.5)
  assert.ok(weightAfterDays(0.5, 365) < weightAfterDays(0.5, 30))
  assert.ok(weightAfterDays(0.1, 30) < weightAfterDays(0.5, 30), '低权重掉得更快')
})

test('权重漂移：永远不会到 0，可以无限趋近（高权重百年后仍在）', () => {
  for (const w of [0.05, 0.1, 0.4, 0.9]) {
    const after = weightAfterDays(w, 36500) // 100 年
    assert.ok(after > 0, `${w} 漂移后不能为 0`)
    assert.ok(after >= DECAY_FLOOR)
  }
  assert.ok(weightAfterDays(0.4, 36500) < 0.4)
  assert.ok(weightAfterDays(0.9, 3650) > 0.8, '高权重十年几乎不变')
  assert.ok(weightAfterDays(0.9, 100 * 365) > 0, '高权重百年后仍大于 0')
})

test('权重漂移：高权重降幅远小于普通权重', () => {
  const normal = weightAfterDays(0.4, 365)
  const heavy = weightAfterDays(0.9, 365)
  assert.ok(0.9 - heavy < (0.4 - normal) / 3, '0.9 的年降幅应远小于 0.4')
  assert.ok(heavy > 0.85)
})

test('权重漂移：受保护记忆再慢 10 倍', () => {
  const normal = weightAfterDays(0.6, 365)
  const prot = weightAfterDays(0.6, 365, { protected: true })
  assert.ok(prot > normal)
  assert.ok(Math.abs(0.6 - prot) < Math.abs(0.6 - normal) / 3)
  assert.equal(PROTECTED_DECAY_FACTOR < 1, true)
})

test('半衰期：普通权重约半年，高权重上百年，受保护更久', () => {
  const h40 = weightHalfLifeDays(0.4)
  assert.ok(h40 > 550 && h40 < 950, `w=0.4 半衰期约 2 年，实际 ${h40}`)
  assert.ok(weightHalfLifeDays(0.9) > 15000, 'w=0.9 半衰期应约 59 年')
  assert.ok(weightHalfLifeDays(0.6, { protected: true }) > weightHalfLifeDays(0.6))
  const half = weightAfterDays(0.4, h40)
  assert.ok(Math.abs(half - (0.4 + DECAY_FLOOR) / 2) < 0.02, `半衰期后应约一半：${half}`)
})

test('权重标签', () => {
  assert.equal(weightLabel(PIN_WEIGHT), '受保护（极慢衰减）')
  assert.equal(weightLabel(0.8), '很重')
  assert.equal(weightLabel(0.5), '一般')
  assert.equal(weightLabel(0.3), '轻')
  assert.equal(weightLabel(0.1), '很轻')
  assert.equal(weightLabel(0.005), '快淡出')
})