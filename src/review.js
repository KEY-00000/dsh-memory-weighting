// 自我回顾（v0.9，规格 §3.9）：排期 → 小批量 → 模型判定 keep/up/down → 应用权重。
//
// 约束（§3.9）：
// - 调度是系统的职责，不是模型「自由决定何时反省」；
// - 权重微调与叙事汇总分开，这一步只改权重与一句理由；
// - 严格 JSON，无效整批丢弃；受保护记忆不得降权；human 来源不动；
// - 单日上调总量有上限（防权重通胀）；
// - 输出只是建议，落库由 applyReviewDecisions 做（纯函数，可测）。

// v0.15 常量审计：minDue / batchSize / dailyTokens 已走 config（review.*）；
// 其余是回顾排期公式（base × 2^review_count × (0.5 + weight)）的常数，以及
// deltaLimit / dailyUpCap 这类「防权重通胀」的安全上限——属机制内部不变量，刻意不开放。
export const REVIEW_DEFAULTS = {
  baseDays: 7,
  minIntervalDays: 1,
  maxIntervalDays: 365,
  minDue: 3, // 到期 ≥ 3 条才跑
  batchSize: 4, // 每次 3–5 条
  maxBatchSize: 5,
  deltaLimit: 0.1,
  dailyUpCap: 0.3,
  dailyTokens: 100000,
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
const clamp01 = (v) => clamp(Number(v) || 0, 0, 1)

/** 下次回顾间隔：base × 2^review_count × (0.5 + weight)，clamp 1–365 天 */
export function reviewIntervalDays(reviewCount, weight, def = REVIEW_DEFAULTS) {
  const days = def.baseDays * Math.pow(2, Math.max(0, Number(reviewCount) || 0)) * (0.5 + clamp01(weight))
  return Math.round(clamp(days, def.minIntervalDays, def.maxIntervalDays))
}

export function nextReviewAt(now, reviewCount, weight, def = REVIEW_DEFAULTS) {
  const days = reviewIntervalDays(reviewCount, weight, def)
  return new Date(new Date(now).getTime() + days * 86400000).toISOString()
}

/** 这条记忆能不能被自我回顾（human 来源不动；其他都可以，包括受保护的） */
export function isReviewable(m) {
  return !!m && m.status !== 'forgotten' && m.weight_source !== 'human'
}

/** 到期批次：按 next_review_at 升序（null 视为到期），只取可回顾的 */
export function dueMemories(memories = [], now = new Date().toISOString(), limit = REVIEW_DEFAULTS.batchSize) {
  const t = new Date(now).getTime()
  return (memories || [])
    .filter(isReviewable)
    .filter((m) => {
      if (!m.next_review_at) return true
      const at = new Date(m.next_review_at).getTime()
      return !Number.isFinite(at) || at <= t
    })
    .sort((a, b) => {
      const am = new Date(a.next_review_at || a.recorded_at || 0).getTime()
      const bm = new Date(b.next_review_at || b.recorded_at || 0).getTime()
      return am - bm
    })
    .slice(0, Math.max(1, Number(limit) || REVIEW_DEFAULTS.batchSize))
}

// ---------- prompt ----------

/**
 * 单行记忆（回顾 prompt 用）。v0.15 P1-9：nowMs 由调用方注入（默认 Date.now()），
 * 长测/回放注入固定时钟时「N 天前」不再随真实时间漂移。
 */
function line(m, nowMs = Date.now()) {
  const recorded = m.recorded_at ? new Date(m.recorded_at).getTime() : NaN
  const age = Number.isFinite(recorded) && Number.isFinite(nowMs) ? Math.round((nowMs - recorded) / 86400000) : null
  return `- #${m.id} [${m.kind} w=${Number(m.weight || 0).toFixed(2)}${age !== null ? ` ${age}天前` : ''}] ${String(m.content).slice(0, 160)}`
}

/**
 * 构建回顾 prompt。context：{ memories, aspiration, threads, tension }
 * 输出要求严格 JSON；不做叙事汇总（§3.9 把两者分开）。
 */
export function buildReviewPrompt(batch, context = {}) {
  const nowIso = context.now || new Date().toISOString()
  const nowMs = new Date(nowIso).getTime()
  const aspiration = context.aspiration && context.aspiration.content ? String(context.aspiration.content).slice(0, 120) : '（没有明确构想）'
  const threads = (context.threads || []).slice(0, 3).map((t) => `- ${String(t.content).slice(0, 80)}`)
  const tension = (context.tension || []).slice(0, 3).map((t) => `- ${t.channel}: ${Number(t.value || 0).toFixed(2)}`)
  const system = [
    '你是 dsh-self 的自我层，正在做「自我回顾」。',
    '任务：判断这几条记忆现在对你意味着什么，只调整权重，不改写内容、不新建事实。',
    '只输出一个 JSON 对象，不要解释、不要 markdown 代码块。',
  ].join('\n')
  const user = [
    `现在：${nowIso}`,
    '自我构想：' + aspiration,
    '没闭合的事：',
    ...(threads.length ? threads : ['- （无）']),
    '当前张力（只作上下文，不要求你输出情绪）：',
    ...(tension.length ? tension : ['- （无）']),
    '',
    '待回顾的记忆：',
    ...batch.map((m) => line(m, nowMs)),
    '',
    '输出格式：',
    '{"decisions":[{"id":1,"action":"keep"},{"id":2,"action":"up","delta":0.05,"reason":"一句话"},{"id":3,"action":"down","delta":0.05,"reason":"一句话"}]}',
    '规则：',
    '- action 只能是 keep/up/down；全部 keep 也允许；',
    '- up/down 必须给一句 reason（「我就是觉得重要」不算），delta 在 -0.1..0.1；',
    '- 伤害/边界/自己犯的错不能 down（保持或 up）；',
    '- 不要输出 JSON 以外的任何内容。',
  ].join('\n')
  return { system, user }
}

// ---------- 解析 ----------

function jsonObject(text) {
  const raw = String(text || '').trim()
  if (!raw) return null
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1].trim() : raw
  try {
    return JSON.parse(candidate)
  } catch {
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try { return JSON.parse(candidate.slice(start, end + 1)) } catch { return null }
    }
    return null
  }
}

/**
 * 解析并校验模型输出。任何一条无效就整批丢弃（返回 null），避免「部分应用」造成不可解释。
 * 返回：{ decisions: [{id, action, delta, reason}], raw }
 */
export function parseReviewResult(text, batchIds = [], def = REVIEW_DEFAULTS) {
  const obj = jsonObject(text)
  if (!obj || !Array.isArray(obj.decisions)) return null
  const allowed = new Set((batchIds || []).map(Number))
  const out = []
  for (const d of obj.decisions) {
    const id = Number(d && d.id)
    if (!allowed.has(id)) return null
    const action = String((d && d.action) || 'keep').toLowerCase()
    if (!['keep', 'up', 'down'].includes(action)) return null
    if (action === 'keep') {
      out.push({ id, action, delta: 0, reason: String(d.reason || '').slice(0, 200) })
      continue
    }
    const reason = String(d.reason || '').trim()
    if (!reason) return null
    const delta = Number(d.delta)
    if (!Number.isFinite(delta)) return null
    const magnitude = clamp(Math.abs(delta), 0, def.deltaLimit)
    out.push({ id, action, delta: action === 'up' ? magnitude : -magnitude, reason: reason.slice(0, 200) })
  }
  if (!out.length) return null
  return { decisions: out, raw: String(text || '') }
}

// ---------- 应用 ----------

/**
 * 把 decisions 应用到 memories 上。
 * 返回 { patches, applied, skipped, upTotal }；patches 交给 store 落库。
 * 规则：pinned 不降权；human 来源跳过；down 也要 reason（parse 已保证）；
 *      当日上调总量 clamp 到 dailyUpCap（v0.21 E18：dayUp 传入当日已用额度，跨批扣减）；
 *      被 cap/保护跳过的条目不生成补丁、不推进 review_count/next_review_at。
 * v0.21 E02：补丁字段与 sqlite.updateMemoryReview 的 camelCase 解构显式对齐
 *      { id, weight, weightUpdatedAt, weightReason, nextReviewAt, reviewCount }。
 */
export function applyReviewDecisions(memories = [], decisions = [], { now = new Date().toISOString(), def = REVIEW_DEFAULTS, dayUp = 0 } = {}) {
  const byId = new Map((memories || []).map((m) => [Number(m.id), m]))
  const patches = []
  const skipped = []
  let upTotal = 0
  const usedToday = Math.min(Math.max(0, Number(dayUp) || 0), Number(def.dailyUpCap) || 0)
  for (const d of decisions || []) {
    const m = byId.get(Number(d.id))
    if (!m) {
      skipped.push({ id: d.id, reason: '不存在' })
      continue
    }
    if (m.weight_source === 'human') {
      skipped.push({ id: d.id, reason: 'human 来源不动' })
      continue
    }
    const count = (Number(m.review_count) || 0) + 1
    let weight = Number(m.weight) || 0
    let reason = m.weight_reason || ''
    let advanced = false
    if (d.action === 'up') {
      const delta = Math.min(def.deltaLimit, Math.max(0, Number(d.delta) || 0))
      if (usedToday + upTotal + delta <= def.dailyUpCap + 1e-9) {
        weight = clamp(weight + delta, 1e-6, 0.95)
        upTotal += delta
        reason = `review: ${d.reason}`
        advanced = true
      } else {
        skipped.push({ id: d.id, reason: '当日上调额度用尽' })
      }
    } else if (d.action === 'down') {
      if (m.pinned) {
        skipped.push({ id: d.id, reason: '受保护记忆不降权' })
        advanced = true // §3.9 只禁降权：本轮仍算回顾过，排期推进、权重不动
      } else {
        const delta = Math.min(def.deltaLimit, Math.max(0, Math.abs(Number(d.delta) || 0)))
        weight = clamp(weight - delta, 1e-6, 0.95)
        reason = `review: ${d.reason}`
        advanced = true
      }
    } else {
      advanced = true // keep
    }
    // v0.21 E18：被当日额度用尽 / 受保护跳过的条目不生成补丁——不推进排期、不计 applied
    if (!advanced) continue
    patches.push({
      id: m.id,
      weight,
      weightUpdatedAt: now,
      weightReason: reason || m.weight_reason || null,
      reviewCount: count,
      nextReviewAt: nextReviewAt(now, count, weight, def),
    })
  }
  return { patches, applied: patches.length, skipped, upTotal: Number(upTotal.toFixed(4)) }
}