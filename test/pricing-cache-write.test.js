// 「缓存写入独立价」维度（2026-10-23，MiniMax-M3.1-Flash 补录时引入）。
//
// 背景：历史口径是「缓存写入按基础输入价计费」（costCache = cr*p[2] + cw*p[0]）。
// MiniMax 官方把缓存写入**单列成一档**：输入 ¥1.00/M、缓存写入 ¥1.25/M —— 两者不等。
// 因此定价 CSV 增加了可选的第 6 列「缓存写入(¥/M)」：
//   * 填了值 → 该模型按这个价计缓存写入；
//   * 留空   → 沿用历史口径（按输入价），**不是「免费」**。
//
// 关键不变量：
//   1. 「表里没有」≠ 0 —— priceFor().cacheWrite 为 null，计费回退到输入价；
//   2. 显式 0 与留空语义不同（显式 0 = 官方确认免费）；
//   3. 缓存读取价未知（CSV 第 5 列为空）与缓存写入价无关，两者互不影响。
import test from 'node:test'
import assert from 'node:assert/strict'

import { priceFor, priceForAt, foldSession, queryUsage } from '../src/core/rollup.js'
import { CACHE_WRITE_PRICES, CACHE_PRICE_UNKNOWN } from '../src/core/pricing.js'

const HOUR = 3600000
const t0 = Date.UTC(2026, 9, 14, 2) // 北京时间 2026-10-14 10:00

test('CSV 第 6 列生成出 CACHE_WRITE_PRICES，且只含显式填值的模型', () => {
  assert.ok(CACHE_WRITE_PRICES && typeof CACHE_WRITE_PRICES === 'object')
  // MiniMax M3.1 Flash：官方把缓存写入单列成一档（¥1.25/M ≠ 输入价 ¥1/M）
  assert.equal(CACHE_WRITE_PRICES['minimax-m3.1-flash'], 1.25)
  // space-bunny 是 M3.1 Flash 的路由别名 → 同一价目
  assert.equal(CACHE_WRITE_PRICES['space-bunny'], 1.25)
  // 没有第 6 列的模型绝不能出现在表里（「沿用输入价」≠「登记了一个价」）
  for (const m of ['gpt-5', 'claude-3-haiku', 'deepseek-v4-flash', 'minimax-m3']) {
    assert.equal(m in CACHE_WRITE_PRICES, false, m + ' 没有独立缓存写入价，不该出现在表里')
  }
})

test('priceFor().cacheWrite：有独立价时是它，没有时是 null（绝不是 0）', () => {
  const m31 = priceFor('minimax-m3.1-flash')
  assert.equal(m31.cacheWrite, 1.25)
  // 大小写不敏感 + provider 作用域都要命中同一行
  assert.equal(priceFor('MiniMax-M3.1-Flash').cacheWrite, 1.25)
  assert.equal(priceFor('cn:minimax-m3.1-flash').cacheWrite, 1.25)

  // 没有独立价 → null。null 的含义是「按输入价计」，不是「免费」。
  assert.equal(priceFor('gpt-5').cacheWrite, null)
  assert.equal(priceFor('deepseek-v4-flash').cacheWrite, null)
  // 峰谷价路径与 CSV 回退路径同样携带该字段
  assert.equal(priceForAt('deepseek-flash', t0).cacheWrite, null)
})

test('MiniMax-M3.1-Flash 官方价目：输入 1 / 输出 4 / 缓存读 0.1 / 缓存写 1.25', () => {
  assert.deepEqual(priceFor('minimax-m3.1-flash').p, [1, 4, 0.1])
  assert.equal(priceFor('minimax-m3.1-flash').cacheUnknown, false)
  // space-bunny 与它同价（别名）
  assert.deepEqual(priceFor('space-bunny').p, [1, 4, 0.1])
  assert.equal(priceFor('space-bunny').cacheWrite, 1.25)
})

test('缓存写入按独立价计费，而不是按输入价', () => {
  const mk = (model, inp, out, cr, cw) => {
    const r = foldSession([
      { type: 'user/message', time: t0, data: { source: { kind: 'user' } } },
      {
        type: 'assistant/message', time: t0 + 1000,
        data: {
          turn: 0, step: 0,
          usage: { inputTokens: inp, outputTokens: out, cacheReadTokens: cr, cacheWriteTokens: cw },
          message: { id: 'm', source: { model } }
        }
      }
    ])
    r.id = 's'; r.cwd = 'D:/fixture'; r.projectTitle = 'fixture'
    return r
  }
  const win = { range: 'custom', from: t0 - HOUR, to: t0 + HOUR }

  // MiniMax：1M 写缓存按 ¥1.25/M（= 1.25），不是按输入价 ¥1/M（= 1）
  const u = queryUsage([mk('minimax-m3.1-flash', 0, 0, 0, 1e6)], win, {})
  assert.equal(u.totals.cost, 1.25, '缓存写入必须按独立价 1.25 计')

  // 回归点：若仍按输入价计，这里会是 1.0 —— 断言必须能区分两者
  assert.notEqual(u.totals.cost, 1)

  // 没有独立价的模型 → 回退到输入价（gpt-5 输入 ¥8.75/M）
  const u2 = queryUsage([mk('gpt-5', 0, 0, 0, 1e6)], win, {})
  assert.equal(u2.totals.cost, 8.75)

  // 混合：缓存读按缓存价、缓存写按独立价，两者互不串味
  const u3 = queryUsage([mk('minimax-m3.1-flash', 0, 0, 1e6, 1e6)], win, {})
  assert.equal(u3.totals.cost, 0.1 + 1.25)
})

test('定价行带上 cacheWrite，供前端展示这一维度', () => {
  const r = foldSession([
    { type: 'assistant/message', time: t0, data: { turn: 0, step: 0, usage: { inputTokens: 1e6, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 1e6 }, message: { source: { model: 'minimax-m3.1-flash' } } } }
  ])
  r.id = 's'; r.cwd = 'D:/fixture'; r.projectTitle = 'fixture'
  const u = queryUsage([r], { range: 'custom', from: t0 - HOUR, to: t0 + HOUR }, {})
  const row = u.meta.pricing.rows.find((x) => x.model === 'minimax-m3.1-flash')
  assert.equal(row.cacheWrite, 1.25)

  // 没有独立价的模型该字段是 null（前端据此显示「按输入价计」）
  const r2 = foldSession([
    { type: 'assistant/message', time: t0, data: { turn: 0, step: 0, usage: { inputTokens: 1e6, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 1e6 }, message: { source: { model: 'gpt-5' } } } }
  ])
  r2.id = 's2'; r2.cwd = 'D:/fixture'; r2.projectTitle = 'fixture'
  const u2 = queryUsage([r2], { range: 'custom', from: t0 - HOUR, to: t0 + HOUR }, {})
  const row2 = u2.meta.pricing.rows.find((x) => x.model === 'gpt-5')
  assert.equal(row2.cacheWrite, null)
})

test('缓存读取价「未知」的模型不受缓存写入维度影响', () => {
  // 两者是独立的列：缓存读未知（CSV 第 5 列空）不该影响缓存写的取价
  const unknownModels = [...CACHE_PRICE_UNKNOWN].sort()
  const m = unknownModels[0]
  const r = priceFor(m)
  assert.equal(r.cacheUnknown, true)
  assert.equal(r.cacheWrite, null, '未知的缓存读价模型不应凭空有缓存写价')
})
