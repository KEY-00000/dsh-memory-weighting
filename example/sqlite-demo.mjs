// SQLite 参考 adapter + 权重/复习/曲线全流程演示。
// 运行：node example/sqlite-demo.mjs   （需要 Node >= 22.5 的 node:sqlite）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  applyReviewDecisions,
  curveAlerts,
  dueMemories,
  makeSnapshot,
  parseReviewResult,
  perturbWeight,
  priorWeight,
  rehearse,
  weightAfterDays,
  weightStats,
} from '../src/index.js'
import { SqliteMemoryStore } from './sqlite-store.mjs'

const NOW = '2026-11-28T00:00:00.000Z'
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-sqlite-demo-'))
const store = new SqliteMemoryStore(path.join(dir, 'memory.sqlite'))

try {
  // 1) 编码：先验 + 确定性扰动 → SQLite
  const seeds = [
    { kind: 'fact', content: '用户的名字是「李明」', importance: 1.0, identityHit: true },
    { kind: 'preference', content: '用户偏好先看结论', importance: 0.8 },
    { kind: 'episode', content: '昨天聊了半小时会议安排', importance: 0.4 },
    { kind: 'promise', content: '答应周五前给出报告', importance: 0.9, identityHit: true },
  ]
  for (const s of seeds) {
    const prior = priorWeight(s)
    store.insertMemory({
      kind: s.kind,
      content: s.content,
      weight: perturbWeight(prior.weight, s.kind + '|' + s.content),
      weightReason: prior.reason,
      pinned: prior.pinned,
      weightUpdatedAt: NOW,
      recordedAt: NOW,
    })
  }
  console.log('① 写入', store.allActiveMemories().length, '条记忆')

  // 2) 被想起 → 复习强化，落库
  const rows = store.allActiveMemories()
  const pref = rows.find((r) => r.kind === 'preference')
  store.rehearseMemory(pref.id, rehearse(pref.weight), NOW)
  console.log('② 复习强化：#', pref.id, pref.weight.toFixed(3), '→', store.getMemory(pref.id).weight.toFixed(3))

  // 3) 时间漂移（示例：把 episode 当成 730 天没被访问）
  const ep = rows.find((r) => r.kind === 'episode')
  const drifted = weightAfterDays(ep.weight, 730)
  store.updateMemory(ep.id, { weight: drifted, weight_updated_at: NOW })
  console.log('③ 730 天后 episode 权重：', ep.weight.toFixed(3), '→', drifted.toFixed(3))

  // 4) 到期回顾 → 严格 JSON → 受限应用 → 条件更新
  const due = store.dueForReview(NOW, 4)
  const modelText = JSON.stringify({
    decisions: due.map((m) => (m.kind === 'episode'
      ? { id: m.id, action: 'down', delta: 0.05, reason: '一次性琐事' }
      : { id: m.id, action: 'keep' })),
  })
  const parsed = parseReviewResult(modelText, due.map((m) => m.id))
  const result = applyReviewDecisions(due, parsed.decisions, { now: NOW })
  let applied = 0
  for (const p of result.patches) {
    const fresh = store.getMemory(p.id)
    const res = store.updateMemoryReview({ ...p, expectWeightUpdatedAt: fresh.weight_updated_at })
    if (res.applied) applied++
  }
  store.addReviewLog({ at: NOW, batch: due.map((m) => ({ id: m.id, kind: m.kind, weight: m.weight })), decisions: parsed.decisions, applied, source: 'sqlite-demo' })
  console.log(`④ 到期 ${due.length} 条，应用 ${applied} 条，跳过 ${result.skipped.length} 条`)

  // 5) 曲线快照
  const stats = weightStats(store.allActiveMemories())
  const snap = makeSnapshot(stats, { at: NOW, upTotal: result.upTotal })
  store.insertWeightSnapshot(snap)
  const latest = store.latestWeightSnapshot()
  console.log('⑤ 快照：', { day: latest.day, n: latest.n, mean: latest.mean, p10: latest.p10, p90: latest.p90 })
  console.log('   告警：', curveAlerts(store.weightSnapshots(90, NOW)).map((a) => a.kind).join(', ') || '（无）')
} finally {
  store.close()
  fs.rmSync(dir, { recursive: true, force: true })
}