// 权重曲线单测（v0.10，规格 §3.8.2）：分布统计、每日快照、通胀/塌陷/同质化告警、文本与内联 SVG。
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  WEIGHT_CURVE_DEFAULTS,
  curveAlerts,
  makeSnapshot,
  renderCurveSvg,
  renderCurveText,
  weightStats,
} from '../src/weight-curve.js'

const near = (a, b, eps = 1e-9) => Math.abs(a - b) < eps

/** 造一条快照：默认 10 条记忆、分布拉得开，避免误触同质化 */
const snap = (day, extra = {}) => ({ day, n: 10, mean: 0.6, p10: 0.3, p90: 0.9, ...extra })

test('默认阈值：与规格 §3.8.2 完全一致', () => {
  assert.deepEqual(WEIGHT_CURVE_DEFAULTS, {
    highThreshold: 0.7,
    lowThreshold: 0.2,
    inflationMean: 0.6,
    collapseMean: 0.2,
    homogenizationSpread: 0.15,
    inflationDays: 3,
    windowDays: 90,
    maxPoints: 365,
  })
})

test('统计：已知分布 [0.1,0.3,0.5,0.7,0.9] 的均值/中位/P10/P90/占比', () => {
  const stats = weightStats([0.1, 0.3, 0.5, 0.7, 0.9].map((weight) => ({ weight })))
  assert.equal(stats.n, 5)
  assert.equal(stats.mean, 0.5)
  assert.equal(stats.median, 0.5)
  assert.equal(stats.p10, 0.18) // idx=(5-1)*0.1=0.4：0.1+0.4*(0.3-0.1)
  assert.equal(stats.p90, 0.82) // idx=(5-1)*0.9=3.6：0.7+0.6*(0.9-0.7)
  assert.equal(stats.shareHigh, 0.4) // 0.7 / 0.9
  assert.equal(stats.shareLow, 0.2) // 0.1
  assert.equal(stats.humanCount, 0)
  assert.equal(stats.pinnedCount, 0)
})

test('统计：偶数条用线性插值（相邻两点之间按比例）', () => {
  const stats = weightStats([{ weight: 0.2 }, { weight: 0.8 }])
  assert.equal(stats.median, 0.5)
  assert.equal(stats.p10, 0.26) // 0.2 + 0.1*(0.8-0.2)
  assert.equal(stats.p90, 0.74) // 0.2 + 0.9*(0.8-0.2)
})

test('统计：只统计活跃记忆（status 空 / undefined / active）', () => {
  const stats = weightStats([
    { weight: 0.2 }, // status undefined → 活跃
    { weight: 0.4, status: 'active' }, // 活跃
    { weight: 0.8, status: 'dormant' }, // 排除
    { weight: 0.9, status: 'forgotten' }, // 排除
    null,
    { weight: 0.6, status: '' }, // 空字符串 → 活跃
  ])
  assert.equal(stats.n, 3)
  assert.equal(stats.mean, 0.4) // (0.2+0.4+0.6)/3 = 0.4
})

test('统计：脏数据不污染曲线（weight 非数字按 0，结果保留 4 位小数）', () => {
  assert.equal(weightStats([{ weight: '0.9' }, { weight: NaN }, { weight: Infinity }]).mean, 0)
  assert.equal(weightStats([{ weight: 0.123456 }]).mean, 0.1235)
  const stats = weightStats([{ weight: 0.1 }, { weight: 0.2 }, { weight: 0.3 }])
  assert.ok(String(stats.mean).split('.')[1].length <= 4)
  assert.equal(Number.isInteger(stats.n), true)
})

test('统计：human 来源与 pinned 计数', () => {
  const stats = weightStats([
    { weight: 0.5, weight_source: 'human', pinned: true },
    { weight: 0.3, weight_source: 'self' },
    { weight: 0.1, pinned: 1 },
    { weight: 0.9, weight_source: 'human', pinned: false, status: 'dormant' }, // 非活跃，不计入
  ])
  assert.equal(stats.n, 3)
  assert.equal(stats.humanCount, 1)
  assert.equal(stats.pinnedCount, 2) // pinned 为真即算（含 1）
})

test('统计：空输入全部为 0', () => {
  const empty = {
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
  assert.deepEqual(weightStats([]), empty)
  assert.deepEqual(weightStats(), empty)
  assert.deepEqual(weightStats(null), empty)
})

test('快照：day 取 at 前 10 位，字段齐全', () => {
  const stats = weightStats([{ weight: 0.1 }, { weight: 0.9 }])
  const row = makeSnapshot(stats, {
    at: '2026-11-25T12:34:56.789Z',
    upTotal: 2,
    downTotal: 1,
    reviewBatches: 3,
  })
  assert.equal(row.at, '2026-11-25T12:34:56.789Z')
  assert.equal(row.day, '2026-11-25')
  assert.deepEqual(Object.keys(row), [
    'at',
    'day',
    'n',
    'mean',
    'median',
    'p10',
    'p90',
    'shareHigh',
    'shareLow',
    'humanCount',
    'pinnedCount',
    'upTotal',
    'downTotal',
    'reviewBatches',
  ])
  assert.equal(row.n, 2)
  assert.equal(row.mean, 0.5)
  assert.equal(row.p10, 0.18)
  assert.equal(row.p90, 0.82)
  assert.equal(row.shareHigh, 0.5)
  assert.equal(row.upTotal, 2)
  assert.equal(row.downTotal, 1)
  assert.equal(row.reviewBatches, 3)
})

test('快照：stats 缺字段补 0，超长小数收敛到 6 位', () => {
  const row = makeSnapshot({ mean: 0.123456789, p90: 0.987654321 }, { at: '2026-12-01T00:00:00.000Z' })
  assert.equal(row.n, 0)
  assert.equal(row.median, 0)
  assert.equal(row.mean, 0.123457)
  assert.equal(row.p90, 0.987654)
  assert.equal(row.upTotal, 0)
  assert.equal(row.downTotal, 0)
  assert.equal(row.reviewBatches, 0)
})

test('快照：at 默认当前时间（只校验格式）、也接受 Date 注入', () => {
  const row = makeSnapshot(weightStats([]))
  assert.equal(row.at.length >= 20, true)
  assert.equal(row.day, row.at.slice(0, 10))
  assert.equal(Number.isFinite(new Date(row.at).getTime()), true)
  const dated = makeSnapshot({}, { at: new Date('2026-11-25T08:00:00.000Z') })
  assert.equal(dated.day, '2026-11-25')
})

test('告警：末尾连续 3 天 mean > 0.6 触发通胀', () => {
  const rows = [
    snap('2026-11-01', { mean: 0.62 }),
    snap('2026-11-02', { mean: 0.68 }),
    snap('2026-11-03', { mean: 0.72 }),
  ]
  const alerts = curveAlerts(rows)
  assert.equal(alerts.length, 1)
  assert.equal(alerts[0].kind, 'inflation')
  assert.equal(alerts[0].days, 3)
  assert.match(alerts[0].message, /通胀/)
  assert.match(alerts[0].message, /2026-11-01/)
})

test('告警：只有 2 天超阈不算通胀', () => {
  const rows = [
    snap('2026-11-01', { mean: 0.5 }),
    snap('2026-11-02', { mean: 0.7 }),
    snap('2026-11-03', { mean: 0.75 }),
  ]
  assert.deepEqual(curveAlerts(rows), [])
})

test('告警：单条快照不误报通胀（即使把 inflationDays 调成 1）', () => {
  const def = { ...WEIGHT_CURVE_DEFAULTS, inflationDays: 1 }
  const rows = [snap('2026-11-01', { mean: 0.9 })]
  const inflation = curveAlerts(rows, def).filter((a) => a.kind === 'inflation')
  assert.deepEqual(inflation, [])
})

test('告警：最新 mean < 0.2 报塌陷', () => {
  const rows = [snap('2026-11-01', { mean: 0.5 }), snap('2026-11-02', { mean: 0.12, p10: 0.05, p90: 0.3 })]
  const alerts = curveAlerts(rows)
  assert.equal(alerts.length, 1)
  assert.equal(alerts[0].kind, 'collapse')
  assert.equal(alerts[0].days, 1)
  assert.match(alerts[0].message, /塌陷/)
})

test('告警：最新 P90−P10 < 0.15 报同质化', () => {
  const rows = [snap('2026-11-01', { mean: 0.45, p10: 0.42, p90: 0.5 })]
  const alerts = curveAlerts(rows)
  assert.equal(alerts.length, 1)
  assert.equal(alerts[0].kind, 'homogenization')
  assert.match(alerts[0].message, /同质化/)
})

test('告警：同一快照可同时触发塌陷与同质化', () => {
  const alerts = curveAlerts([snap('2026-11-01', { mean: 0.1, p10: 0.08, p90: 0.12 })])
  assert.deepEqual(alerts.map((a) => a.kind).sort(), ['collapse', 'homogenization'])
})

test('告警：分布正常时什么都不报，空/异常输入也安静', () => {
  assert.deepEqual(curveAlerts([]), [])
  assert.deepEqual(curveAlerts(), [])
  assert.deepEqual(curveAlerts(null), [])
  const rows = [
    snap('2026-11-01', { mean: 0.45, p10: 0.2, p90: 0.7 }),
    snap('2026-11-02', { mean: 0.48, p10: 0.22, p90: 0.72 }),
  ]
  assert.deepEqual(curveAlerts(rows), [])
})

test('告警：没有记忆的快照（n=0）不误报塌陷/同质化', () => {
  const row = { day: '2026-11-01', n: 0, mean: 0, p10: 0, p90: 0 }
  assert.deepEqual(curveAlerts([row]), [])
})

const ROWS = [
  {
    at: '2026-11-01T08:00:00.000Z',
    day: '2026-11-01',
    n: 5,
    mean: 0.4,
    median: 0.4,
    p10: 0.2,
    p90: 0.7,
    shareHigh: 0.2,
    shareLow: 0.4,
    upTotal: 2,
    downTotal: 1,
  },
  {
    at: '2026-11-02T08:00:00.000Z',
    day: '2026-11-02',
    n: 6,
    mean: 0.5,
    median: 0.5,
    p10: 0.3,
    p90: 0.8,
    shareHigh: 0.5,
    shareLow: 0.17,
    upTotal: 3,
    downTotal: 0,
  },
]

test('文本：表头 + 每行两位小数，旧→新', () => {
  const lines = renderCurveText(ROWS).split('\n')
  assert.equal(lines[0], '日期 条数 均值 中位 P10 P90 高占比 低占比 上调 下调')
  assert.equal(lines.length, 3)
  assert.equal(lines[1], '2026-11-01 5.00 0.40 0.40 0.20 0.70 0.20 0.40 2.00 1.00')
  assert.equal(lines[2], '2026-11-02 6.00 0.50 0.50 0.30 0.80 0.50 0.17 3.00 0.00')
})

test('文本：空数据给中文提示', () => {
  assert.equal(renderCurveText([]), '（还没有权重快照）')
  assert.equal(renderCurveText(), '（还没有权重快照）')
})

test('文本：只保留最近 maxPoints 行（仍是旧→新）', () => {
  const rows = Array.from({ length: 5 }, (_, i) => ({
    at: '2026-11-0' + (i + 1) + 'T00:00:00.000Z',
    day: '2026-11-0' + (i + 1),
    n: i + 1,
    mean: 0.2 + i * 0.1,
    median: 0.3,
    p10: 0.1,
    p90: 0.9,
    shareHigh: 0.2,
    shareLow: 0.4,
    upTotal: 0,
    downTotal: 0,
  }))
  const lines = renderCurveText(rows, { maxPoints: 3 }).split('\n')
  assert.equal(lines.length, 4)
  assert.match(lines[1], /^2026-11-03 /)
  assert.match(lines[3], /^2026-11-05 /)
})

test('文本：windowDays 只取最近窗口（以最后一条为锚，不读真实时钟）', () => {
  const rows = [
    { at: '2026-01-01T00:00:00.000Z', day: '2026-01-01', n: 1, mean: 0.4 },
    { at: '2026-11-01T00:00:00.000Z', day: '2026-11-01', n: 1, mean: 0.5 },
  ]
  const recent = renderCurveText(rows, { windowDays: 30 }).split('\n')
  assert.equal(recent.length, 2)
  assert.match(recent[1], /^2026-11-01 /)
  const all = renderCurveText(rows, { windowDays: 400 }).split('\n')
  assert.equal(all.length, 3)
})

test('SVG：无数据返回空串', () => {
  assert.equal(renderCurveSvg([]), '')
  assert.equal(renderCurveSvg(), '')
})

test('SVG：根元素带 class="weight-curve"，含 P10–P90 阴影带与均值折线', () => {
  const svg = renderCurveSvg(ROWS)
  assert.equal(svg.startsWith('<svg class="weight-curve"'), true)
  assert.equal(svg.includes('viewBox="0 0 720 180"'), true)
  assert.equal(svg.includes('width="720"'), true)
  assert.equal(svg.includes('height="180"'), true)
  assert.equal(svg.includes('<path '), true, 'P10–P90 阴影带')
  assert.equal(svg.includes('<polyline '), true, '均值折线')
})

test('SVG：无 script、无外链、无 on* 事件属性（可安全内联）', () => {
  const svg = renderCurveSvg(ROWS)
  assert.equal(/<script/i.test(svg), false)
  assert.equal(svg.toLowerCase().includes('http'), false)
  assert.equal(svg.toLowerCase().includes('href'), false)
  assert.equal(/[ >]on[a-z]+=/i.test(svg), false)
})

test('SVG：来自数据的日期文本被转义（不接受注入标记）', () => {
  const evil = '<script>alert(1)</script>'
  const svg = renderCurveSvg([
    { day: evil, n: 5, mean: 0.5, p10: 0.2, p90: 0.8 },
    { day: evil, n: 5, mean: 0.6, p10: 0.3, p90: 0.9 },
  ])
  assert.equal(svg.includes('<script'), false)
  assert.equal(svg.includes('</script>'), false)
  assert.equal(svg.includes('&lt;script&gt;'), true)
})

test('SVG：尺寸可注入，days 窗口外的旧快照不画', () => {
  const svg = renderCurveSvg(
    [
      { day: '2026-01-01', n: 5, mean: 0.9, p10: 0.8, p90: 1 },
      { day: '2026-11-01', n: 5, mean: 0.4, p10: 0.2, p90: 0.6 },
    ],
    { days: 30, width: 480, height: 120 },
  )
  assert.equal(svg.includes('viewBox="0 0 480 120"'), true)
  assert.equal(svg.includes('2026-01-01'), false)
  assert.equal(svg.includes('2026-11-01'), true)
})

test('SVG：单条快照也能画（一个点）', () => {
  const svg = renderCurveSvg([{ day: '2026-11-01', n: 3, mean: 0.5, p10: 0.3, p90: 0.7 }])
  assert.equal(svg.includes('class="weight-curve"'), true)
  assert.equal(svg.includes('<circle '), true)
})

test('端到端：统计 → 快照 → 告警/文本/SVG 串起来', () => {
  const rows = [0.62, 0.68, 0.72].map((mean, i) => {
    const stats = weightStats([{ weight: mean - 0.1 }, { weight: mean }, { weight: mean + 0.1 }])
    return makeSnapshot(stats, { at: '2026-11-0' + (i + 1) + 'T00:00:00.000Z', upTotal: i + 1 })
  })
  const alerts = curveAlerts(rows)
  assert.equal(alerts.length, 1)
  assert.equal(alerts[0].kind, 'inflation')
  assert.equal(alerts[0].days, 3)
  assert.equal(renderCurveText(rows).split('\n').length, 4)
  assert.equal(renderCurveSvg(rows).includes('class="weight-curve"'), true)
  assert.ok(near(rows[0].mean, 0.62, 1e-9))
})
