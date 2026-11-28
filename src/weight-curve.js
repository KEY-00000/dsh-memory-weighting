// 权重曲线（v0.10，规格 §3.8.2）：给记忆权重定期拍快照，再看长期趋势。
// 目的：发现「权重通胀」（什么都重要）、「整体塌陷」（重要的事被慢慢忘掉）与
// 「同质化」（权重都挤在一起，个性被磨平），并验证自我回顾是否真的在起作用。
//
// 纯函数模块：不读文件、不写库、不自己取当前时间（at 由调用方传入，默认 new Date() 可注入）。
// 只负责「统计 → 快照 → 告警 → 展示（CLI 文本 / 内联 SVG）」这一段；
// 采样时机与落库交给 adapters / host。

// v0.15 常量审计：这些是「权重曲线怎么判断异常」的统计口径（高/低占比阈值、
// 通胀/坍缩/同质化窗口）。当前只有 dashboard / CLI 读，没有引擎写路径，
// 因此 v0.15 保持为常量（列为 v0.16 参数化候选），不在本轮硬接。
export const WEIGHT_CURVE_DEFAULTS = {
  highThreshold: 0.7,
  lowThreshold: 0.2,
  inflationMean: 0.6,
  collapseMean: 0.2,
  homogenizationSpread: 0.15,
  inflationDays: 3,
  windowDays: 90,
  maxPoints: 365,
}

const DAY_MS = 86400000

/** 数字兜底：非有限数字按 0（脏权重不能污染曲线） */
function num(v, d = 0) {
  const n = Number(v)
  return Number.isFinite(n) ? n : d
}

/** 保留 digits 位小数并转回数字，避免浮点尾巴写进快照 */
function round(v, digits = 4) {
  return Number(num(v).toFixed(digits))
}

/** 是否活跃记忆：status 为空 / undefined / 'active'（与 dashboard、维护流程口径一致） */
function isActive(m) {
  return !!m && (!m.status || m.status === 'active')
}

/** 记忆权重：非数字按 0（快照统计口径） */
function weightOf(m) {
  return Number.isFinite(m.weight) ? m.weight : 0
}

/** 线性插值分位：idx = (n-1)·p，落在相邻两点之间按小数部分插值（与 numpy 默认一致） */
function quantile(sorted, p) {
  const n = sorted.length
  if (n === 0) return 0
  const idx = (n - 1) * p
  const lo = Math.floor(idx)
  const hi = Math.ceil(idx)
  if (lo === hi) return sorted[lo]
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo)
}

/** 归一化快照时间：字符串原样保留（day 按契约取 at 前 10 位），Date / 时间戳转 ISO */
function isoAt(at) {
  if (at instanceof Date) return Number.isFinite(at.getTime()) ? at.toISOString() : ''
  if (typeof at === 'number' && Number.isFinite(at)) return new Date(at).toISOString()
  return String(at ?? '')
}

/** 快照时间戳（毫秒）：day 优先，其次 at；解析不了返回 null（当作「没有时间」） */
function snapshotTime(s) {
  const raw = s && (s.day || s.at)
  if (!raw) return null
  const text = String(raw)
  // 纯日期按 UTC 零点解析，避免本地时区把日子挪一天
  const iso = text.length === 10 && text[4] === '-' && text[7] === '-' ? text + 'T00:00:00.000Z' : text
  const t = new Date(iso).getTime()
  return Number.isFinite(t) ? t : null
}

/** 快照日期：day 的前 10 位（YYYY-MM-DD），没有就退到 at */
function snapshotDay(s) {
  const raw = s && (s.day || s.at)
  return raw ? String(raw).slice(0, 10) : ''
}

/**
 * 取最近 days 天的快照（旧→新）。
 * 纯函数不依赖真实时钟：以「最后一条可解析时间」为锚，因此测试可完全复现。
 * 没有时间字段的行无法判断窗口，原样保留，避免静默丢数据。
 */
function withinWindow(snapshots, days) {
  const list = (Array.isArray(snapshots) ? snapshots : []).filter((s) => s && typeof s === 'object')
  if (list.length === 0) return []
  let anchor = null
  for (let i = list.length - 1; i >= 0; i--) {
    const t = snapshotTime(list[i])
    if (t !== null) {
      anchor = t
      break
    }
  }
  if (anchor === null) return list
  const from = anchor - Math.max(0, num(days, WEIGHT_CURVE_DEFAULTS.windowDays)) * DAY_MS
  return list.filter((s) => {
    const t = snapshotTime(s)
    return t === null || t >= from
  })
}

/** 从最新一条往回数，连续满足 predicate 的条数（「连续 N 天」判据） */
function trailingRun(list, predicate) {
  let run = 0
  for (let i = list.length - 1; i >= 0 && predicate(list[i]); i--) run++
  return run
}

/** 告警文案里的数字：最多两位小数、去掉多余的 0 */
function fmtNum(v) {
  return String(round(v, 2))
}

/** CLI 文本里的数字：统一两位小数，列宽稳定 */
function fmt2(v) {
  return num(v).toFixed(2)
}

/** HTML / SVG 文本转义（数据一律当文本，不允许注入标记） */
function esc(s) {
  return String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/**
 * 权重分布统计（只统计活跃记忆，规格 §3.8.2）。
 * - n：活跃记忆条数；
 * - mean / median / p10 / p90：均值与线性插值分位；
 * - shareHigh：weight ≥ highThreshold 占比；shareLow：weight < lowThreshold 占比；
 * - humanCount / pinnedCount：人类来源与受保护条数。
 * 空输入全 0；比例与分位保留 4 位小数，n 为整数。
 */
export function weightStats(memories = []) {
  const list = (Array.isArray(memories) ? memories : []).filter(isActive)
  const n = list.length
  if (n === 0) {
    return {
      n: 0,
      mean: 0,
      median: 0,
      p10: 0,
      p90: 0,
      shareHigh: 0,
      shareLow: 0,
      humanCount: 0,
      pinnedCount: 0,
    }
  }
  const weights = list.map(weightOf).sort((a, b) => a - b)
  const sum = weights.reduce((acc, w) => acc + w, 0)
  return {
    n,
    mean: round(sum / n, 4),
    median: round(quantile(weights, 0.5), 4),
    p10: round(quantile(weights, 0.1), 4),
    p90: round(quantile(weights, 0.9), 4),
    shareHigh: round(weights.filter((w) => w >= WEIGHT_CURVE_DEFAULTS.highThreshold).length / n, 4),
    shareLow: round(weights.filter((w) => w < WEIGHT_CURVE_DEFAULTS.lowThreshold).length / n, 4),
    humanCount: list.filter((m) => m.weight_source === 'human').length,
    pinnedCount: list.filter((m) => !!m.pinned).length,
  }
}

/**
 * 生成一条每日快照行（字段与 weight_snapshots 表同构）。
 * at 由调用方传入（默认当前时间，可注入，便于测试「某一天」）；day 取 at 前 10 位。
 * 统计数字保留 6 位以内小数；stats 缺字段按 0 补齐，保证写入时列完整。
 */
export function makeSnapshot(
  stats,
  { at = new Date().toISOString(), upTotal = 0, downTotal = 0, reviewBatches = 0 } = {},
) {
  const s = stats || {}
  const atIso = isoAt(at)
  return {
    at: atIso,
    day: atIso.slice(0, 10),
    n: round(s.n, 6),
    mean: round(s.mean, 6),
    median: round(s.median, 6),
    p10: round(s.p10, 6),
    p90: round(s.p90, 6),
    shareHigh: round(s.shareHigh, 6),
    shareLow: round(s.shareLow, 6),
    humanCount: round(s.humanCount, 6),
    pinnedCount: round(s.pinnedCount, 6),
    upTotal: round(upTotal, 6),
    downTotal: round(downTotal, 6),
    reviewBatches: round(reviewBatches, 6),
  }
}

/**
 * 曲线告警（规格 §3.8.2）：
 * - inflation：末尾连续 inflationDays 条快照 mean > inflationMean（至少 2 条才判，单条不误报）；
 * - collapse：最新 mean < collapseMean；
 * - homogenization：最新 p90 - p10 < homogenizationSpread。
 * 同一快照可同时触发多条；kind 固定为 inflation / collapse / homogenization。
 * days 表示该条件已连续多少条快照（inflation 即连续超阈天数）。
 */
export function curveAlerts(snapshots = [], def = WEIGHT_CURVE_DEFAULTS) {
  const d = { ...WEIGHT_CURVE_DEFAULTS, ...(def || {}) }
  const list = (Array.isArray(snapshots) ? snapshots : []).filter((s) => s && typeof s === 'object')
  const alerts = []
  if (list.length === 0) return alerts

  const meanOf = (s) => num(s.mean)
  const spreadOf = (s) => num(s.p90) - num(s.p10)

  // 通胀：需要「连续」证据，不足 inflationDays 天不报（单条快照永远只可能是 1 天）
  if (list.length >= 2) {
    const run = trailingRun(list, (s) => meanOf(s) > d.inflationMean)
    if (run >= Math.max(1, Math.floor(num(d.inflationDays, 3)))) {
      const first = snapshotDay(list[list.length - run])
      const from = first ? '（自 ' + first + ' 起）' : ''
      alerts.push({
        kind: 'inflation',
        days: run,
        message:
          '连续 ' + run + ' 天平均权重高于 ' + fmtNum(d.inflationMean) + from +
          '：疑似权重通胀——什么都重要，等于什么都不重要。',
      })
    }
  }

  const last = list[list.length - 1]
  // 没有记忆的快照（明确 n=0）不判塌陷/同质化，避免空库制造噪音
  const noData = last.n !== undefined && last.n !== null && num(last.n) <= 0

  if (!noData && meanOf(last) < d.collapseMean) {
    const run = trailingRun(list, (s) => meanOf(s) < d.collapseMean)
    alerts.push({
      kind: 'collapse',
      days: run,
      message:
        '最新平均权重 ' + fmtNum(meanOf(last)) + ' 低于 ' + fmtNum(d.collapseMean) +
        '：权重整体塌陷，重要的事正在被忘掉。',
    })
  }

  if (!noData && spreadOf(last) < d.homogenizationSpread) {
    const run = trailingRun(list, (s) => spreadOf(s) < d.homogenizationSpread)
    alerts.push({
      kind: 'homogenization',
      days: run,
      message:
        '最新 P90−P10 仅 ' + fmtNum(spreadOf(last)) + '（低于 ' + fmtNum(d.homogenizationSpread) +
        '）：权重分布同质化，风格可能被磨平。',
    })
  }

  return alerts
}

const CURVE_TEXT_HEADER = '日期 条数 均值 中位 P10 P90 高占比 低占比 上调 下调'

/**
 * 权重曲线的 CLI 文本（规格 §3.8.2，对应 weights curve --days=90）。
 * 表头固定，随后最近 maxPoints 行（旧→新）；数字统一两位小数，列宽稳定。
 * 窗口以「最后一条快照」为锚（纯函数不读真实时钟）。无数据返回中文提示。
 */
export function renderCurveText(snapshots = [], { windowDays = 90, maxPoints = 30 } = {}) {
  const rows = withinWindow(snapshots, windowDays)
  if (rows.length === 0) return '（还没有权重快照）'
  const limit = Math.max(1, Math.floor(num(maxPoints, 30)))
  const shown = rows.length > limit ? rows.slice(rows.length - limit) : rows
  const lines = [CURVE_TEXT_HEADER]
  for (const s of shown) {
    lines.push(
      [
        snapshotDay(s) || '-',
        fmt2(s.n),
        fmt2(s.mean),
        fmt2(s.median),
        fmt2(s.p10),
        fmt2(s.p90),
        fmt2(s.shareHigh),
        fmt2(s.shareLow),
        fmt2(s.upTotal),
        fmt2(s.downTotal),
      ].join(' '),
    )
  }
  return lines.join('\n')
}

/** 图表里的水平参考线（class 由调用方拼；这里只产出单个 <line>） */
function svgLine(x1, y1, x2, y2) {
  return (
    '<line x1="' + x1 + '" y1="' + y1 + '" x2="' + x2 + '" y2="' + y2 +
    '" stroke="#e5e5e5" stroke-width="1"/>'
  )
}

/** 图表里的文本（内容由调用方先转义） */
function svgText(x, y, anchor, content) {
  return (
    '<text x="' + x + '" y="' + y + '" font-size="9" fill="#888" text-anchor="' + anchor + '">' +
    content + '</text>'
  )
}

/**
 * 权重曲线的内联 SVG（规格 §3.8.2：dashboard 内联曲线，无脚本、无外链，可离线打开）。
 * 图形：P10–P90 阴影带 + mean 折线；纵轴固定 0–1，便于不同时期直接比较。
 * 只把「首尾日期」作为文本画进图里，且一律转义；无数据返回空字符串。
 */
export function renderCurveSvg(snapshots = [], { days = 90, width = 720, height = 180 } = {}) {
  const list = withinWindow(snapshots, days)
  if (list.length === 0) return ''

  const W = Math.max(120, Math.floor(num(width, 720)))
  const H = Math.max(80, Math.floor(num(height, 180)))
  const left = 34
  const right = 10
  const top = 10
  const bottom = 22
  const plotW = W - left - right
  const plotH = H - top - bottom
  const xs = list.map((_, i) =>
    list.length === 1 ? left + plotW / 2 : left + (i * plotW) / (list.length - 1),
  )
  const yOf = (v) => top + (1 - Math.min(1, Math.max(0, num(v)))) * plotH
  const pos = (x, y) => x.toFixed(1) + ',' + y.toFixed(1)

  // y 轴 0 / 0.5 / 1 三条参考线
  const grid = [0, 0.5, 1]
    .map((v) => {
      const y = yOf(v).toFixed(1)
      const label = svgText(left - 4, (Number(y) + 3).toFixed(1), 'end', v.toFixed(2))
      return svgLine(left, y, W - right, y) + label
    })
    .join('')

  // P10–P90 阴影带：沿 P10 向右，再沿 P90 折回（P90 在上方，y 更小）
  const lower = list.map((s, i) => pos(xs[i], yOf(s.p10)))
  const upper = list.map((s, i) => pos(xs[i], yOf(s.p90))).reverse()
  const band = 'M ' + lower.join(' L ') + ' L ' + upper.join(' L ') + ' Z'

  const meanLine = list.map((s, i) => pos(xs[i], yOf(s.mean))).join(' ')
  const dot =
    list.length === 1
      ? '<circle cx="' + xs[0].toFixed(1) + '" cy="' + yOf(list[0].mean).toFixed(1) +
        '" r="2.5" fill="#2b6cb0"/>'
      : ''

  // 首尾日期：数据文本一律转义后才进 SVG
  const labels = []
  const firstDay = snapshotDay(list[0])
  const lastDay = snapshotDay(list[list.length - 1])
  if (firstDay) {
    const anchor = list.length === 1 ? 'middle' : 'start'
    labels.push(svgText(xs[0].toFixed(1), H - 6, anchor, esc(firstDay)))
  }
  if (list.length > 1 && lastDay) {
    labels.push(svgText(xs[xs.length - 1].toFixed(1), H - 6, 'end', esc(lastDay)))
  }

  // 内联 SVG：不写 xmlns / href / on* 事件属性，保证可安全嵌进 dashboard 且离线自包含
  return (
    '<svg class="weight-curve" viewBox="0 0 ' + W + ' ' + H + '" width="' + W + '" height="' + H +
    '" role="img" aria-label="权重曲线：P10–P90 区间与均值">' +
    grid +
    '<path d="' + band + '" fill="#2b6cb0" fill-opacity="0.16" stroke="none"/>' +
    '<polyline points="' + meanLine + '" fill="none" stroke="#2b6cb0" stroke-width="2"/>' +
    dot +
    labels.join('') +
    '</svg>'
  )
}
