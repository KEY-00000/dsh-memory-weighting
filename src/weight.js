// 记忆权重与衰减（纯函数，规格 §3.8）
// 核心命题：记忆不是等权重的。与自我定义相关、反复被想起、伤害或被背叛的事衰减慢；
// 一次性琐事衰减快。忘不掉的事对人格影响尤其显著，所以权重由「自我」判定。
//
// 三条不可动摇的约束（规格 §3.8）：
// 1. 权重调整必须有理由（weight_reason），否则不生效。
// 2. 受保护事件（伤害/边界/自己犯的错）不允许自我单方面降权。
// 3. 降权 ≠ 删除；硬删除只按 §3.7 由用户明确要求。

// ---------- 常量说明（v0.15 常量审计结论）----------
// 【刻意保留为常量，不开放人类/自我调整】用户明确要求（§34.4）：
// 「权重由自我设定、公式不需人知晓/修改，可加随机算法更像人」。
// - DEFAULT_WEIGHT / MAX_WEIGHT / MIN_WEIGHT / PIN_WEIGHT：权重语义边界（PIN = 不可忘却的安全下界）；
// - TAU_MIN_DAYS / TAU_MID_DAYS：衰减时间常数校准锚点（改它 = 改「忘得多快」的人格曲线）；
// - STALE_RETENTION / REHEARSE_LR / RELEVANCE_WEIGHT：软遗忘与排序公式系数（0.55 是规格 §3.6 值）；
// - WEIGHT_DECAY_* / PROTECTED_DECAY_FACTOR / DECAY_FLOOR：漂移微分方程数值参数与浮点下限。
// 人类唯一可调的是「有界随机扰动」的幅度/开关（config weight.perturbAmp / perturbEnabled），
// 它只改幅度、不改公式本身。
export const DEFAULT_WEIGHT = 0.4
export const PIN_WEIGHT = 0.9 // ≥ 此权重：受保护（检索不遗忘；权重仍极慢漂移）
export const MAX_WEIGHT = 0.95
export const MIN_WEIGHT = 0.05 // 新记忆 / 人类输入的权重下限
export const TAU_MIN_DAYS = 1 // w=0 时的时间常数
export const TAU_MID_DAYS = 30 // w=0.5 时的时间常数
export const STALE_RETENTION = 0.05 // 软遗忘阈值
export const REHEARSE_LR = 0.1 // 复习强化学习率（边际递减）
export const RELEVANCE_WEIGHT = 0.55 // 排序里相关性占的比重（对齐 §3.6 的 0.55）
export const DAY_MS = 86400000

// ---- 权重自身的时间漂移（§3.8.1）----
// 所有记忆的权重都会随时间下降，但永远不会到 0：
//   dw/dt = -r0 * w * (1-w)^γ
// 含义：低权重衰减快（很快趋近 0）；高权重衰减极慢（(1-w)^γ 把它压住）；永远不会穿过 0。
export const WEIGHT_DECAY_RATE = 0.00275 // 校准：w=0.4 半衰约 2 年，w=0.9 约 59 年
export const WEIGHT_DECAY_GAMMA = 3
export const PROTECTED_DECAY_FACTOR = 0.1 // 受保护记忆（pinned）：漂移再慢 10 倍
export const DECAY_FLOOR = 1e-6 // 浮点下限：语义上是「无限趋近 0」，但不等于 0

const TAU_K = Math.log(TAU_MID_DAYS / TAU_MIN_DAYS) / 0.5
const clamp = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, Number(v) || 0))

/** 权重 → 衰减时间常数（天）。pinned 返回 Infinity。 */
export function tauDays(weight) {
  const w = clamp(weight)
  if (w >= PIN_WEIGHT) return Infinity
  return TAU_MIN_DAYS * Math.exp(TAU_K * w)
}

/** 存留率：retention = exp(-age / τ(weight))；pinned 恒为 1 */
export function retention(weight, age) {
  const w = clamp(weight)
  if (w >= PIN_WEIGHT) return 1
  const days = Math.max(0, Number(age) || 0)
  return Math.min(1, Math.exp(-days / tauDays(w)))
}

/** 记忆年龄（天）；时间可注入，便于测试「一年后」 */
export function memoryAgeDays(recordedAt, nowIso = new Date().toISOString()) {
  const at = new Date(recordedAt).getTime()
  const now = new Date(nowIso).getTime()
  if (!Number.isFinite(at) || !Number.isFinite(now)) return 0
  return Math.max(0, (now - at) / DAY_MS)
}

/** 是否软遗忘候选：存留率低于阈值，且没被 pin */
export function isStale(weight, age) {
  return Number(weight) < PIN_WEIGHT && retention(weight, age) < STALE_RETENTION
}

/** 复习强化：w' = w + lr*(1-w)，边际递减，越重越难再升 */
export function rehearse(weight, lr = REHEARSE_LR) {
  const w = clamp(weight ?? DEFAULT_WEIGHT, MIN_WEIGHT, MAX_WEIGHT)
  return clamp(w + clamp(lr, 0, 1) * (1 - w), MIN_WEIGHT, MAX_WEIGHT)
}

/** 自我修订权重：受保护事件不允许单方面降权（规格 §3.8 防自我欺骗） */
export function reviseWeight(current, next, { protected: isProtected = false } = {}) {
  const cur = clamp(current, MIN_WEIGHT, MAX_WEIGHT)
  const want = clamp(next, MIN_WEIGHT, MAX_WEIGHT)
  if (isProtected && want < cur) return cur
  return want
}

/**
 * 权重自身的时间漂移（§3.8.1）：dw/dt = -r0·w·(1-w)^γ。
 * - 永远 > 0：低权重时退化为指数衰减，只趋近 0 不穿过 0；
 * - 高权重衰减极慢：(1-w)^γ 让 w→1 时漂移趋于 0（0.9 的半衰约 105 年）；
 * - 受保护记忆再慢 10 倍。
 * 长间隔积分按 30 天分段，避免大跨度离线后算法失真。
 */
export function weightAfterDays(weight, days, { protected: isProtected = false } = {}) {
  let w = clamp(weight ?? DEFAULT_WEIGHT, DECAY_FLOOR, MAX_WEIGHT)
  let left = Math.max(0, Number(days) || 0)
  if (left <= 0) return w
  const factor = isProtected ? PROTECTED_DECAY_FACTOR : 1
  while (left > 0 && w > DECAY_FLOOR) {
    const step = Math.min(30, left)
    const rate = WEIGHT_DECAY_RATE * factor * Math.pow(Math.max(0, 1 - w), WEIGHT_DECAY_GAMMA)
    const perDay = Math.max(0, 1 - rate)
    w = DECAY_FLOOR + (w - DECAY_FLOOR) * Math.pow(perDay, step)
    left -= step
  }
  return Math.max(DECAY_FLOOR, w)
}

/** 当前权重对应的「半衰期」（天）：与 weightAfterDays 同源的数值二分，受保护按慢 10 倍算 */
export function weightHalfLifeDays(weight, { protected: isProtected = false } = {}) {
  const w = clamp(weight ?? DEFAULT_WEIGHT, DECAY_FLOOR, MAX_WEIGHT)
  if (w <= DECAY_FLOOR) return 0
  const target = DECAY_FLOOR + (w - DECAY_FLOOR) / 2
  let hi = 1
  while (hi < 1e7 && weightAfterDays(w, hi, { protected: isProtected }) > target) hi *= 2
  let lo = 0
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2
    if (weightAfterDays(w, mid, { protected: isProtected }) > target) lo = mid
    else hi = mid
  }
  return (lo + hi) / 2
}

export const KIND_BONUS = {
  fact: 0.05,
  preference: 0.03,
  project: 0.05,
  promise: 0.1,
  episode: 0,
}

/**
 * 编码时的权重先验（零 token，规则版）。
 * 权重 = 基础重要性 + 类型加成 + 编码时张力 + 身份相关；边界/伤害直接 pinned。
 */
export function priorWeight(input = {}) {
  const kind = String(input.kind || 'episode')
  const importance = input.importance == null ? 0.5 : clamp(input.importance)
  const reasons = [`规则重要性 ${importance.toFixed(2)}`]
  let weight = 0.2 + 0.5 * importance + (KIND_BONUS[kind] ?? 0)

  const tension = clamp(input.tension || 0)
  if (tension > 0.02) {
    weight += 0.25 * tension
    reasons.push(`编码时张力 ${tension.toFixed(2)}`)
  }
  if (input.identityHit) {
    weight += 0.1
    reasons.push('与身份/原则相关')
  }

  let pinned = false
  if (input.boundary) {
    weight = Math.max(weight, PIN_WEIGHT)
    pinned = true
    reasons.push('边界/伤害事件：受保护（极慢衰减）')
  }

  weight = clamp(weight < MIN_WEIGHT ? MIN_WEIGHT : weight, MIN_WEIGHT, MAX_WEIGHT)
  return { weight: Number(weight.toFixed(3)), reason: reasons.join('；'), pinned }
}

/** 排序加权：retention × (0.5 + weight)，范围 0–1.5 */
export function rankBoost(weight, age) {
  const w = clamp(weight)
  return retention(w, age) * (0.5 + w)
}

/**
 * 检索结果重排：相关性（原始顺序是 SQL 的相关性）与「权重×存留率」各占一部分。
 * 相关性 0.55 / 权重 0.45，对齐规格 §3.6 的打分思路。
 */
export function rankByWeight(rows = [], nowIso = new Date().toISOString(), { relevance = RELEVANCE_WEIGHT } = {}) {
  const list = (rows || []).filter(Boolean)
  if (list.length <= 1) return list.slice()
  // v0.21 E12：缺列输入拒绝静默等权——SQL 投影丢了 weight/recorded_at 时调用方必须回表取整行
  // （否则 rankBoost(undefined) 恒为 0.5、memoryAgeDays(undefined)=0，重排退化为稳定排序空操作）。
  for (const row of list) {
    const w = Number(row.weight)
    const at = row.recorded_at === undefined || row.recorded_at === null ? row.ts : row.recorded_at
    if (!Number.isFinite(w) || at === undefined || at === null) {
      throw new Error('rankByWeight: 输入行缺少 weight / recorded_at 列（检索 SQL 投影不完整），拒绝静默等权')
    }
  }
  const n = list.length
  const rel = clamp(relevance, 0, 1)
  return list
    .map((row, i) => {
      const age = memoryAgeDays(row.recorded_at || row.ts, nowIso)
      const boost = rankBoost(row.weight, age) / 1.5
      const relScore = 1 - i / Math.max(1, n - 1)
      return { row, score: rel * relScore + (1 - rel) * boost }
    })
    .sort((a, b) => b.score - a.score)
    .map((x) => x.row)
}

/** 人类可读的权重标签 */
export function weightLabel(weight) {
  const w = clamp(weight)
  if (w >= PIN_WEIGHT) return '受保护（极慢衰减）'
  if (w >= 0.7) return '很重'
  if (w >= 0.45) return '一般'
  if (w >= 0.2) return '轻'
  if (w >= 0.01) return '很轻'
  return '快淡出'
}

/** 是否与身份/原则相关：这类记忆编码时加权（§3.8） */
export function isIdentityRelevant(item = {}) {
  const text = `${item.kind || ''} ${item.content || ''}`
  return /名字是|叫我|偏好|讨厌|原则|底线|价值|答应|承诺|自我|在做|项目/.test(text)
}

// ---------- v0.15：权重的有界随机扰动（§34.4）----------
//
// 用户要求：「权重由自我设定、公式不需人知晓/修改，可加随机算法更像人」。
// 实现原则：
// 1. 有界：默认 ±0.01（config weight.perturbAmp 可调 0–0.05），不会让权重乱跳。
// 2. 确定性：种子来自事件 hash / memory id+时刻，同一事件永远得到同一个偏移（可复现、可审计）。
// 3. 受保护优先：w >= PIN_WEIGHT 的权重只允许向上扰动，随机性不能绕过「不可忘却」约束。
// 4. 不暴露公式：面板只显示开关与幅度，不显示算法。

/** 扰动参数默认值（内部量） */
export const PERTURB_DEFAULTS = {
  amp: 0.01,
  enabled: true,
  protectAt: PIN_WEIGHT,
}

/** FNV-1a 32 位哈希：确定性、零依赖、跨平台一致 */
export function hash32(text) {
  let h = 0x811c9dc5
  const s = String(text ?? '')
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/**
 * 把种子映射到 [-amp, +amp] 的确定性偏移。
 * 同一 seed 永远得到同一偏移（可复现/可审计），不同 seed 分布近似均匀。
 */
export function perturbOf(seed, { amp = PERTURB_DEFAULTS.amp } = {}) {
  const a = Number(amp)
  if (!Number.isFinite(a) || a <= 0) return 0
  const unit = (hash32(seed) % 1000003) / 1000003 // [0,1)
  return (unit * 2 - 1) * a
}

/**
 * 给权重加有界随机扰动。
 * @param {number} weight 当前权重
 * @param {string} seed   确定性种子（事件 hash / memory id + 时刻）
 * @param {object} [opts] { amp, enabled, protectAt }
 * @returns {number} 扰动后的权重（钳在 [0,1]，保留 6 位小数便于审计对比）
 */
export function perturbWeight(weight, seed, opts = {}) {
  const w = Number(weight)
  const { amp = PERTURB_DEFAULTS.amp, enabled = PERTURB_DEFAULTS.enabled, protectAt = PERTURB_DEFAULTS.protectAt } = opts || {}
  if (!Number.isFinite(w) || enabled === false) return w
  let delta = perturbOf(seed, { amp })
  // 受保护权重（伤害/边界/人类指定）不能被随机噪声压低——硬约束优先于随机性
  if (w >= Number(protectAt)) delta = Math.abs(delta)
  const next = Math.min(1, Math.max(0, w + delta))
  return Number(next.toFixed(6))
}