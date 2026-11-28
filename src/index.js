// dsh-memory-weighting · 入口：三个纯函数模块，无存储、无网络、无模型依赖。
//
//   weight.js       编码先验、复习强化、时间漂移（微分方程）、软遗忘判定、排序加权、有界随机扰动
//   review.js       间隔复习排期、到期批次、prompt 构建、严格 JSON 解析、受限应用（delta/日上限/保护）
//   weight-curve.js 权重分布统计、每日快照、通胀/塌陷/同质化告警、文本与 SVG 展示
//
// 设计契约：所有函数都不读真实时钟（时间由调用方传入）、不写库、不调用模型。
// 具体存储与模型循环由使用方在自己的插件/产品里实现（见 docs/STORAGE-CONTRACT.md）。

export * from './weight.js'
export * from './review.js'
export * from './weight-curve.js'