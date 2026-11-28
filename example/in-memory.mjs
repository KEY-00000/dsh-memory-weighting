// 零依赖示例：内存数组模拟记忆库，跑通「编码 → 复习 → 衰减 → 到期回顾 → 应用 → 统计 → 快照」。
// 运行：node example/in-memory.mjs
import {
  applyReviewDecisions,
  curveAlerts,
  dueMemories,
  makeSnapshot,
  memoryAgeDays,
  parseReviewResult,
  isStale,
  priorWeight,
  perturbWeight,
  rehearse,
  retention,
  weightAfterDays,
  weightStats,
} from '../src/index.js'

const NOW = '2026-11-28T00:00:00.000Z'
let nextId = 1
const memories = []

/** 1) 编码：规则先验 + 确定性扰动；边界/伤害自动 pinned */
function encode({ kind, content, importance, tension = 0, identityHit = false, boundary = false }) {
  const prior = priorWeight({ kind, importance, tension, identityHit, boundary })
  const row = {
    id: nextId++,
    kind,
    content,
    weight: perturbWeight(prior.weight, `${kind}|${content}|${NOW}`),
    weight_reason: prior.reason,
    weight_source: 'derived',
    pinned: prior.pinned ? 1 : 0,
    recorded_at: NOW,
    weight_updated_at: NOW,
    next_review_at: null,
    review_count: 0,
    status: 'active',
  }
  memories.push(row)
  return row
}

const m1 = encode({ kind: 'fact', content: '用户的名字是「李明」', importance: 1.0, identityHit: true })
const m2 = encode({ kind: 'preference', content: '用户偏好先看结论再看解释', importance: 0.8 })
const m3 = encode({ kind: 'episode', content: '昨天聊了半个小时的会议安排', importance: 0.4 })
const m4 = encode({ kind: 'promise', content: '答应周五前给出长测报告', importance: 0.9, identityHit: true })
encode({ kind: 'fact', content: '用户说了一句越界的话', importance: 0.5, boundary: true })

console.log('① 编码后的权重：')
for (const m of memories) {
  console.log(`   #${m.id} [${m.kind}] w=${m.weight.toFixed(3)} pinned=${m.pinned ? '是' : '否'}  ${m.content}`)
}

// 2) 被想起：检索命中 → 复习强化（真实系统在 turn/end 批处理）
const before = m2.weight
m2.weight = rehearse(m2.weight)
m2.weight_updated_at = NOW
console.log(`\n② 被想起一次：#2 ${before.toFixed(3)} → ${m2.weight.toFixed(3)}`)

// 3) 时间漂移：假设 730 天没被想起（用同源函数算，真实系统在维护时批量落库）
const LATER = '2028-11-27T00:00:00.000Z' // NOW + 730 天
const drifted = weightAfterDays(m2.weight, 730, { protected: false })
const age = memoryAgeDays(m2.recorded_at, LATER)
console.log(`③ 730 天后权重：#2 ${m2.weight.toFixed(3)} → ${drifted.toFixed(3)}（永远不会到 0）`)
console.log(`   软遗忘判断：age=${age.toFixed(1)} 天，retention=${retention(drifted, age).toFixed(4)}，isStale=${isStale(drifted, age)}`)

// 4) 到期回顾：取批次 → 构造 prompt（真实系统把 prompt 交给模型）
const batch = dueMemories(memories, NOW, 3)
console.log(`\n④ 到期批次 ${batch.length} 条：#${batch.map((m) => m.id).join(', #')}`)

// 5) 模型输出（这里手写模拟严格 JSON）→ 解析 → 受限应用
const fakeModelOutput = JSON.stringify({
  decisions: [
    { id: m1.id, action: 'keep' },
    { id: m2.id, action: 'up', delta: 0.05, reason: '反复确认过，很重要' },
    { id: m3.id, action: 'down', delta: 0.05, reason: '一次性琐事' },
  ],
})
const parsed = parseReviewResult(fakeModelOutput, batch.map((m) => m.id))
const result = applyReviewDecisions(batch, parsed.decisions, { now: NOW })
console.log(`⑤ 应用回顾：${result.applied} 条，上调合计 ${result.upTotal}，跳过 ${result.skipped.length} 条`)
for (const p of result.patches) {
  const old = batch.find((m) => m.id === p.id)
  console.log(`   #${p.id} ${old.weight.toFixed(3)} → ${p.weight.toFixed(3)}；下次回顾 ${p.nextReviewAt.slice(0, 10)}`)
}
// 落到存储（示例：直接覆盖行）
for (const p of result.patches) {
  const row = memories.find((m) => m.id === p.id)
  Object.assign(row, { weight: p.weight, weight_updated_at: p.weightUpdatedAt, weight_reason: p.weightReason, next_review_at: p.nextReviewAt, review_count: p.reviewCount })
}

// 6) 分布统计 → 快照 → 告警
const stats = weightStats(memories)
const snapshot = makeSnapshot(stats, { at: NOW, upTotal: result.upTotal })
console.log('\n⑥ 权重分布：', JSON.stringify(snapshot, null, 0))
console.log('   告警：', curveAlerts([snapshot]).map((a) => a.kind).join(', ') || '（无）')