// dsh-usage-dashboard benchmark & correctness harness.
//
// Compares the v0.2 materialized-rollup engine (src/core/rollup.js) against a
// faithful re-implementation of the v0.1 full-scan algorithm on synthesized
// session data, then asserts field-level equality of every dashboard payload.
//
// Usage: npm run bench   (node scripts/bench.js)
import { execFileSync } from 'node:child_process'
import { foldSession, foldAppend, emptyRollup, queryUsage, queryDetail, queryCalendar, priceFor, priceForAt, resolveDSModel, num, rangeBounds, prevWindow, pickGranularity, bucketKey, bucketLabel, bucketSeries, presetBucketCount, cellOf, pruneRollup, serializeRollup, deserializeRollup } from '../src/core/rollup.js'

const HOUR = 3600000
const DAY = 86400000

// ---------- deterministic RNG ----------
function mulberry32(seed) {
  let a = seed >>> 0
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// DS_PEAK_SINCE: 2026-08-17 00:00 北京时间 = 2026-08-16 16:00 UTC
// Before this timestamp, priceForAt falls back to priceFor (static CSV pricing).
// Used for fairness comparison against the v0.1 legacy algorithm.
const DS_PEAK_SINCE = Date.UTC(2026, 7, 16, 16)
const fixedNow = DS_PEAK_SINCE - 1 // one ms before the threshold ensures CSV pricing

// ---------- synthetic data ----------
const MODELS = ['deepseek-v4-flash', 'deepseek-chat', 'gpt-5', 'gemini-3-pro', 'unknown-model-x']
const CWDS = ['D:/a/alpha', 'D:/b/beta', 'C:/dev/gamma', 'D:/a/delta', 'E:/misc']

function genSession(rnd, idx, now) {
  const msgs = 40 + Math.floor(rnd() * 40)
  const events = []
  // Keep a few deterministic sessions inside today's window so the today
  // edge path is exercised, while leaving enough historical sessions for all
  // rolling-window comparisons. The 8h recent offset is larger than the
  // generated session duration, so no event lands in the future.
  const start = idx < 8
    ? now - 8 * HOUR - Math.floor(rnd() * 2 * HOUR)
    : now - DAY - Math.floor(rnd() * 85) * DAY - Math.floor(rnd() * DAY * 0.5)
  const cwd = CWDS[idx % CWDS.length]
  let t = start
  let turn = 0
  let step = 0
  let callSeq = 0
  for (let m = 0; m < msgs; m++) {
    const gap = 2000 + Math.floor(rnd() * 240000) // 2s..4min mostly, some >10min
    t += gap
    if (rnd() < 0.12) t += 700000 // occasional >10min gap (duration boundary)
    const model = MODELS[Math.floor(rnd() * MODELS.length)]
    if (rnd() < 0.42) {
      turn += 1; step = 0
      events.push({ type: 'user/message', time: t, data: { source: { kind: 'user' } } })
      events.push({ type: 'step/start', time: t + 1, data: { turn, step } })
      t += 1
      const inp = Math.floor(rnd() * 4000)
      const otp = Math.floor(rnd() * 3000)
      const cr = Math.floor(rnd() * 8000)
      const cw = Math.floor(rnd() * 200)
      const outputStart = t + 800 + Math.floor(rnd() * 1200) // TTFT (excluded)
      const outputEnd = outputStart + 100 + Math.floor(rnd() * 900) // generation only
      events.push({ type: 'assistant/chunk', time: outputStart, data: { turn, step, chunk: { type: 'text-delta', index: 0, text: 'x' } } })
      events.push({ type: 'assistant/chunk', time: outputEnd, data: { turn, step, chunk: { type: 'finish', reason: 'stop' } } })
      t = outputEnd
      events.push({
        type: 'assistant/message', time: t,
        data: {
          turn, step,
          usage: { inputTokens: inp, outputTokens: otp, cacheReadTokens: cr, cacheWriteTokens: cw },
          message: { source: { model } }
        }
      })
      step += 1
      if (rnd() < 0.5) {
        const callId = 'c' + (callSeq++)
        t += 1000
        events.push({ type: 'tool/call', time: t, data: { callId } })
        t += 5000
        events.push({ type: 'tool/result', time: t, data: { message: { source: { callId } } } })
      }
    } else {
      // assistant-only continuation (no user message in between)
      const inp = Math.floor(rnd() * 2000)
      const otp = Math.floor(rnd() * 2500)
      const outputStart = t + 500 + Math.floor(rnd() * 1000)
      const outputEnd = outputStart + 100 + Math.floor(rnd() * 700)
      events.push({ type: 'assistant/chunk', time: outputStart, data: { turn, step, chunk: { type: 'text-delta', index: 0, text: 'x' } } })
      events.push({ type: 'assistant/chunk', time: outputEnd, data: { turn, step, chunk: { type: 'finish', reason: 'stop' } } })
      t = outputEnd
      events.push({
        type: 'assistant/message', time: t,
        data: {
          turn, step,
          usage: { inputTokens: inp, outputTokens: otp, cacheReadTokens: 0, cacheWriteTokens: 0 },
          message: { source: { model } }
        }
      })
      step += 1
    }
  }
  events.sort((a, b) => a.time - b.time)
  return { id: 'sess-' + idx, header: { id: 'sess-' + idx, cwd, title: '会话' + idx, meta: {} }, events }
}

// =====================================================================
// v0.1 legacy full-scan algorithm (faithful port of the old src/host.js)
// =====================================================================
function legacyProcessSession(events, lo, hi, modelSet, gran) {
  const out = {
    cost: 0, inputTokens: 0, outputTokens: 0, cacheTokens: 0, activeMs: 0,
    matchedTokens: 0, totalUsageTokens: 0,
    inRange: false,
    userMessages: 0, injectedMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0,
    buckets: new Map(), bucketSpan: new Map(),
    heatToken: new Array(168).fill(0), heatCost: new Array(168).fill(0), heatDur: new Array(168).fill(0),
    times: [], models: new Map()
  }
  const openGenerations = new Map()
  for (const ev of events) {
    const t = ev.time
    if (t < lo || t > hi) continue
    out.inRange = true
    switch (ev.type) {
      case 'user/message': {
        const src = ev.data && ev.data.source
        if (src && src.kind === 'user') out.userMessages += 1
        else out.injectedMessages += 1
        out.times.push(t)
        break
      }
      case 'assistant/message': {
        out.assistantMessages += 1
        out.times.push(t)
        const stepKey = ev.data.turn + ':' + ev.data.step
        if (openGenerations.has(stepKey)) {
          out.activeMs += Math.max(0, t - openGenerations.get(stepKey))
          openGenerations.delete(stepKey)
        }
        const usage = ev.data.usage
        if (usage) {
          const msg = ev.data.message
          const model = msg && msg.source ? String(msg.source.model || '') : ''
          // 与 v0.3 引擎共享同一取价函数（含 DeepSeek 峰谷按事件时间定价）
          const pr = priceForAt(model, t)
          const inp = num(usage.inputTokens)
          const otp = num(usage.outputTokens)
          const cr = num(usage.cacheReadTokens)
          const cw = num(usage.cacheWriteTokens)
          let costIn = 0, costOut = 0, costCache = 0
          if (pr) {
            costIn = inp * pr.p[0] / 1e6
            costOut = otp * pr.p[1] / 1e6
            // 缓存写入价：有独立价（CSV 第 6 列）就用它，否则沿用输入价口径
            const cwPrice = pr.cacheWrite !== null && pr.cacheWrite !== undefined ? pr.cacheWrite : pr.p[0]
            costCache = (cr * pr.p[2] + cw * cwPrice) / 1e6
          }
          let mm = out.models.get(model)
          if (!mm) {
            mm = { id: model, calls: 0, input: 0, output: 0, cache: 0, cost: 0, matched: pr ? pr.matched : null, p: pr ? pr.p : null }
            out.models.set(model, mm)
          }
          mm.calls += 1
          mm.input += inp
          mm.output += otp
          mm.cache += cr + cw
          mm.cost += costIn + costOut + costCache
          out.totalUsageTokens += inp + otp + cr + cw
          if (pr) out.matchedTokens += inp + otp + cr + cw
          if (modelSet !== null && !modelSet.has(model)) break
          out.cost += costIn + costOut + costCache
          out.inputTokens += inp
          out.outputTokens += otp
          out.cacheTokens += cr + cw
          const bk = bucketKey(t, gran)
          let b = out.buckets.get(bk)
          if (!b) {
            b = { input: 0, output: 0, cache: 0, costIn: 0, costOut: 0, costCache: 0, durMs: 0, totalMs: 0, sessions: 0 }
            out.buckets.set(bk, b)
          }
          b.input += inp
          b.output += otp
          b.cache += cr + cw
          b.costIn += costIn
          b.costOut += costOut
          b.costCache += costCache
          const c = cellOf(t)
          out.heatToken[c] += inp + otp + cr + cw
          out.heatCost[c] += costIn + costOut + costCache
        }
        break
      }
      case 'tool/call': {
        out.toolCalls += 1
        out.times.push(t)
        break
      }
      case 'tool/result': {
        out.toolResults += 1
        out.times.push(t)
        break
      }
      case 'assistant/chunk': {
        const data = ev.data || {}
        const chunk = data.chunk || {}
        const stepKey = data.turn + ':' + data.step
        if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta') {
          if (!openGenerations.has(stepKey)) openGenerations.set(stepKey, t)
        } else if (chunk.type === 'finish' && openGenerations.has(stepKey)) {
          out.activeMs += Math.max(0, t - openGenerations.get(stepKey))
          openGenerations.delete(stepKey)
        }
        break
      }
      case 'step/end': {
        const stepKey = ev.data.turn + ':' + ev.data.step
        if (openGenerations.has(stepKey)) {
          out.activeMs += Math.max(0, t - openGenerations.get(stepKey))
          openGenerations.delete(stepKey)
        }
        break
      }
      case 'step/start':
        break
      default:
        break
    }
  }
  out.times.sort((a, b) => a - b)
  for (let k = 0; k < out.times.length; k++) {
    const t = out.times[k]
    const bk = bucketKey(t, gran)
    let sp = out.bucketSpan.get(bk)
    if (!sp) { sp = { first: t, last: t }; out.bucketSpan.set(bk, sp) }
    if (t < sp.first) sp.first = t
    if (t > sp.last) sp.last = t
    if (k < out.times.length - 1) {
      const gap = out.times[k + 1] - t
      if (gap > 0 && gap <= 600000) {
        out.heatDur[cellOf(t)] += gap
        let b = out.buckets.get(bk)
        if (!b) {
          b = { input: 0, output: 0, cache: 0, costIn: 0, costOut: 0, costCache: 0, durMs: 0, totalMs: 0, sessions: 0 }
          out.buckets.set(bk, b)
        }
        b.durMs += gap
      }
    }
  }
  for (const [bk, sp] of out.bucketSpan) {
    let b = out.buckets.get(bk)
    if (!b) {
      b = { input: 0, output: 0, cache: 0, costIn: 0, costOut: 0, costCache: 0, durMs: 0, totalMs: 0, sessions: 0 }
      out.buckets.set(bk, b)
    }
    b.totalMs = Math.max(0, sp.last - sp.first)
    b.sessions = 1
  }
  return out
}

function legacyComputeWindow(loaded, targets, lo, hi, modelSet, gran, range) {
  const totals = {
    cost: 0, inputTokens: 0, outputTokens: 0, cacheTokens: 0, totalTokens: 0,
    activeMs: 0, totalMs: 0, sessions: 0,
    userMessages: 0, injectedMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0, totalMessages: 0
  }
  const bucketMap = new Map()
  const heatToken = new Array(168).fill(0)
  const heatCost = new Array(168).fill(0)
  const heatDur = new Array(168).fill(0)
  const modelAgg = new Map()
  const projectAgg = new Map()
  let matchedTokens = 0
  let totalUsageTokens = 0
  for (let i = 0; i < loaded.length; i++) {
    const events = loaded[i]
    if (!events) continue
    const r = legacyProcessSession(events, lo, hi, modelSet, gran)
    if (r.inRange) {
      totals.sessions += 1
    }
    totals.cost += r.cost
    totals.inputTokens += r.inputTokens
    totals.outputTokens += r.outputTokens
    totals.cacheTokens += r.cacheTokens
    totals.activeMs += r.activeMs
    totals.userMessages += r.userMessages
    totals.injectedMessages += r.injectedMessages
    totals.assistantMessages += r.assistantMessages
    totals.toolCalls += r.toolCalls
    totals.toolResults += r.toolResults
    matchedTokens += r.matchedTokens
    totalUsageTokens += r.totalUsageTokens
    {
      const cwd = (targets[i].header && targets[i].header.cwd) || ''
      let pg = projectAgg.get(cwd)
      if (!pg) { pg = { input: 0, output: 0, cache: 0, cost: 0 }; projectAgg.set(cwd, pg) }
      pg.input += r.inputTokens
      pg.output += r.outputTokens
      pg.cache += r.cacheTokens
      pg.cost += r.cost
    }
    for (const [model, mm] of r.models) {
      let g = modelAgg.get(model)
      if (!g) { g = { id: model, calls: 0, input: 0, output: 0, cache: 0, cost: 0, matched: mm.matched, p: mm.p }; modelAgg.set(model, g) }
      g.calls += mm.calls
      g.input += mm.input
      g.output += mm.output
      g.cache += mm.cache
      g.cost += mm.cost
    }
    for (const [bk, b] of r.buckets) {
      let g = bucketMap.get(bk)
      if (!g) {
        g = { input: 0, output: 0, cache: 0, costIn: 0, costOut: 0, costCache: 0, durMs: 0, totalMs: 0, sessions: 0 }
        bucketMap.set(bk, g)
      }
      g.input += b.input
      g.output += b.output
      g.cache += b.cache
      g.costIn += b.costIn
      g.costOut += b.costOut
      g.costCache += b.costCache
      g.durMs += b.durMs
      g.totalMs += b.totalMs
      g.sessions += b.sessions
    }
    for (let k = 0; k < 168; k++) {
      heatToken[k] += r.heatToken[k]
      heatCost[k] += r.heatCost[k]
      heatDur[k] += r.heatDur[k]
    }
  }
  totals.totalTokens = totals.inputTokens + totals.outputTokens + totals.cacheTokens
  totals.totalMessages = totals.userMessages + totals.injectedMessages + totals.assistantMessages + totals.toolCalls + totals.toolResults
  const keys = bucketSeries(lo, hi, gran, presetBucketCount(range, gran))
  const buckets = keys.map((bk) => {
    const b = bucketMap.get(bk)
    return {
      label: bucketLabel(bk, gran),
      input: b ? b.input : 0, output: b ? b.output : 0, cache: b ? b.cache : 0,
      costIn: b ? b.costIn : 0, costOut: b ? b.costOut : 0, costCache: b ? b.costCache : 0,
      durMs: b ? b.durMs : 0, totalMs: b ? b.totalMs : 0, sessions: b ? b.sessions : 0
    }
  })
  return {
    totals, buckets, heat: { token: heatToken, cost: heatCost, dur: heatDur },
    models: Array.from(modelAgg.values()).sort((a, b) => b.cost - a.cost),
    projectAgg, matchedTokens, totalUsageTokens
  }
}

function legacyUsage(sessions, req) {
  const [lo, hi] = rangeBounds(req)
  const gran = pickGranularity(req, lo, hi)
  const modelSet = Array.isArray(req.models) && req.models.length ? new Set(req.models) : null
  const loaded = sessions.map((s) => s.events)
  const targets = sessions.map((s) => ({ header: s.header }))
  const [plo, phi] = prevWindow(req.range, lo, hi)
  const cur = legacyComputeWindow(loaded, targets, lo, hi, modelSet, gran, req.range)
  const prev = legacyComputeWindow(loaded, targets, plo, phi, modelSet, gran, req.range)
  const t = cur.totals
  const pt = prev.totals
  const pct = (c, p) => (!(p > 0) ? null : (c - p) / p * 100)
  t.pct = {
    cost: pct(t.cost, pt.cost), totalTokens: pct(t.totalTokens, pt.totalTokens),
    inputTokens: pct(t.inputTokens, pt.inputTokens), outputTokens: pct(t.outputTokens, pt.outputTokens),
    cacheTokens: pct(t.cacheTokens, pt.cacheTokens), activeMs: pct(t.activeMs, pt.activeMs),
    totalMs: pct(t.totalMs, pt.totalMs), sessions: pct(t.sessions, pt.sessions),
    totalMessages: pct(t.totalMessages, pt.totalMessages), userMessages: pct(t.userMessages, pt.userMessages)
  }
  const coverage = cur.totalUsageTokens > 0 ? Math.round(cur.matchedTokens / cur.totalUsageTokens * 100) : 0
  const pricingRows = cur.models.map((m) => ({ model: m.id, matched: m.matched, p: m.p }))
  const distModels = (modelSet ? cur.models.filter((m) => modelSet.has(m.id)) : cur.models)
    .map((m) => ({ id: m.id, tokens: m.input + m.output + m.cache, cost: m.cost }))
    .sort((a, b) => (b.tokens + b.cost) - (a.tokens + a.cost))
  const distProjects = Array.from(cur.projectAgg.entries())
    .map(([cwd, p]) => {
      const base = cwd.split(/[\\/]/).filter(Boolean).pop() || ''
      return { id: cwd || '__none__', label: base || '未分组', tokens: p.input + p.output + p.cache, cost: p.cost }
    })
    .sort((a, b) => (b.tokens + b.cost) - (a.tokens + a.cost))
  const projects = []
  for (const s of sessions) {
    const cwd = s.header.cwd || ''
    const id = cwd || '__none__'
    let p = projects.find((x) => x.id === id)
    if (!p) {
      const base = cwd.split(/[\\/]/).filter(Boolean).pop() || ''
      projects.push({ id, title: base || '未分组', sessions: 0 })
      p = projects[projects.length - 1]
    }
    p.sessions += 1
  }
  projects.sort((a, b) => a.title.localeCompare(b.title, 'zh'))
  return {
    totals: t, buckets: cur.buckets, granularity: gran, heat: cur.heat,
    meta: { models: cur.models, projects, pricing: { coverage, rows: pricingRows }, dist: { models: distModels, projects: distProjects } }
  }
}

function legacyDetail(sessions, req) {
  const [lo, hi] = rangeBounds(req)
  let gran = req.range === 'today' || req.range === '24h' ? 'hour' : 'day'
  if (req.range === 'custom') gran = (hi - lo) <= 48 * 3600000 ? 'hour' : 'day'
  const modelSet = Array.isArray(req.models) && req.models.length ? new Set(req.models) : null
  // rows grouped by (time bucket, model, project), matching queryDetail
  const bucketMap = new Map()
  for (const s of sessions) {
    const hdr = s.header || {}
    const cwd = hdr.cwd || ''
    const base = cwd.split(/[\\/]/).filter(Boolean).pop() || ''
    const project = base || '未分组'
    for (const ev of s.events) {
      const t = ev.time
      if (t < lo || t > hi) continue
      if (ev.type !== 'assistant/message') continue
      const usage = ev.data && ev.data.usage
      if (!usage) continue
      const msg = ev.data.message
      const model = msg && msg.source ? String(msg.source.model || '') : ''
      if (modelSet !== null && !modelSet.has(model)) continue
      const pr = priceFor(model)
      const inp = num(usage.inputTokens)
      const otp = num(usage.outputTokens)
      const cr = num(usage.cacheReadTokens)
      const cw = num(usage.cacheWriteTokens)
      let cost = 0
      if (pr) {
        // 缓存写入价：有独立价（CSV 第 6 列）就用它，否则沿用输入价口径
        const cwPrice = pr.cacheWrite !== null && pr.cacheWrite !== undefined ? pr.cacheWrite : pr.p[0]
        cost = (inp * pr.p[0] + otp * pr.p[1] + cr * pr.p[2] + cw * cwPrice) / 1e6
      }
      const gk = bucketKey(t, gran)
      const key = gk + '|' + model + '|' + cwd
      let b = bucketMap.get(key)
      if (!b) {
        b = { t: gk, project, model, input: 0, output: 0, cache: 0, cost: 0 }
        bucketMap.set(key, b)
      }
      b.input += inp
      b.output += otp
      b.cache += cr + cw
      b.cost += cost
    }
  }
  const rows = Array.from(bucketMap.values())
  rows.sort((a, b) => b.t - a.t || a.project.localeCompare(b.project, 'zh') || a.model.localeCompare(b.model))
  // same pagination as queryDetail (offset 0, limit capped at 200)
  return { gran, total: rows.length, rows: rows.slice(0, 200) }
}

function legacyCalendar(sessions, req) {
  const input = req || {}
  const now = typeof input.now === 'number' ? input.now : Date.now()
  const thisSunday = bucketKey(now, 'day') - Math.floor(cellOf(now) / 24) * DAY
  const start = thisSunday - 52 * 7 * 86400000
  const end = now
  const modelSet = Array.isArray(input.models) && input.models.length ? new Set(input.models) : null
  const dayMap = new Map()
  for (const s of sessions) {
    for (const ev of s.events) {
      const t = ev.time
      if (t < start || t > end) continue
      if (ev.type !== 'assistant/message') continue
      const usage = ev.data && ev.data.usage
      if (!usage) continue
      const msg = ev.data.message
      const model = msg && msg.source ? String(msg.source.model || '') : ''
      if (modelSet !== null && !modelSet.has(model)) continue
      const k = bucketKey(t, 'day')
      dayMap.set(k, (dayMap.get(k) || 0) + num(usage.inputTokens) + num(usage.outputTokens) + num(usage.cacheReadTokens) + num(usage.cacheWriteTokens))
    }
  }
  return {
    start, end,
    days: Array.from(dayMap.entries()).map(([t, tokens]) => ({ t, tokens }))
  }
}

// ---------- comparison helpers ----------
function near(a, b, tol = 1e-9) {
  if (a === b) return true
  if (a === null || b === null) return false
  return Math.abs(a - b) <= Math.max(Math.abs(a), Math.abs(b), 1) * tol
}
function assertEq(label, a, b, tol) {
  if (!near(a, b, tol)) throw new Error(label + ': ' + a + ' != ' + b)
}

function compareUsage(label, l, n) {
  const lt = l.totals
  const nt = n.totals
  for (const k of ['cost', 'inputTokens', 'outputTokens', 'cacheTokens', 'totalTokens', 'sessions', 'userMessages', 'injectedMessages', 'assistantMessages', 'toolCalls', 'toolResults', 'totalMessages']) {
    assertEq(label + '.totals.' + k, lt[k], nt[k], 1e-6)
  }
  // activeMs: the only retained approximation — a step STARTING inside the
  // edge hour but before the window bound (legacy drops it, v0.2 counts it).
  // Bounded by one hour per window; assert with a relative tolerance.
  assertEq(label + '.totals.activeMs', lt.activeMs, nt.activeMs, 0.02)
  // totalMs intentionally differs (v0.2 fixes the v0.1 always-zero bug)
  for (const k of Object.keys(lt.pct || {})) {
    // totalMs: v0.2 fixes the v0.1 always-zero bug (legacy pct is null)
    if (k === 'totalMs') continue
    // activeMs tolerance inherits the edge-hour approximation
    const tol = k === 'activeMs' ? 0.1 : 1e-6
    assertEq(label + '.pct.' + k, lt.pct[k], nt.pct[k], tol)
  }
  assertEq(label + '.buckets.length', l.buckets.length, n.buckets.length)
  for (let i = 0; i < l.buckets.length; i++) {
    for (const k of ['input', 'output', 'cache', 'costIn', 'costOut', 'costCache', 'durMs', 'sessions']) {
      assertEq(label + '.buckets[' + i + '].' + k, l.buckets[i][k], n.buckets[i][k], 1e-6)
    }
  }
  // 热力图逐格比对。旧实现对 token/cost/dur 统一用 0.5 相对容差——而 near() 是相对
  // 容差，0.5 等于「允许 50% 偏差」，足以掩盖整块定价回归（审计 F26）。按序列收紧：
  // token 是整数计数（应完全相等），cost 与 totals 用同一档 1e-6，dur 是毫秒整数。
  const heatTol = { token: 1e-9, cost: 1e-6, dur: 1e-6 }
  for (const h of ['token', 'cost', 'dur']) {
    for (let i = 0; i < 168; i++) assertEq(label + '.heat.' + h + '[' + i + ']', l.heat[h][i], n.heat[h][i], heatTol[h])
  }
  assertEq(label + '.meta.models.length', l.meta.models.length, n.meta.models.length)
  for (let i = 0; i < l.meta.models.length; i++) {
    const lm = l.meta.models[i]
    const nm = n.meta.models[i]
    assertEq(label + '.models[' + i + '].id', lm.id, nm.id)
    for (const k of ['calls', 'input', 'output', 'cache', 'cost']) assertEq(label + '.models[' + i + '].' + k, lm[k], nm[k], 1e-6)
    assertEq(label + '.models[' + i + '].matched', lm.matched, nm.matched)
  }
  assertEq(label + '.meta.projects.length', l.meta.projects.length, n.meta.projects.length)
  assertEq(label + '.meta.pricing.coverage', l.meta.pricing.coverage, n.meta.pricing.coverage)
  assertEq(label + '.meta.dist.models.length', l.meta.dist.models.length, n.meta.dist.models.length)
  assertEq(label + '.meta.dist.projects.length', l.meta.dist.projects.length, n.meta.dist.projects.length)
  const projectTokens = n.meta.dist.projects.reduce((sum, p) => sum + p.tokens, 0)
  const projectCost = n.meta.dist.projects.reduce((sum, p) => sum + p.cost, 0)
  assertEq(label + '.meta.dist.projects.tokens', projectTokens, nt.totalTokens, 1e-6)
  assertEq(label + '.meta.dist.projects.cost', projectCost, nt.cost, 1e-6)
}

function assertUsageMeaningful(label, req, result) {
  const [lo, hi] = rangeBounds(req)
  if (!(result.totals.sessions > 0 && result.totals.totalTokens > 0)) {
    throw new Error(label + ': synthetic window unexpectedly empty')
  }
  if (result.totals.totalMs < 0 || result.totals.totalMs > hi - lo) {
    throw new Error(label + ': totalMs outside window bounds: ' + result.totals.totalMs)
  }
}

function compareDetail(label, l, n) {
  assertEq(label + '.gran', l.gran, n.gran)
  assertEq(label + '.total', l.total, n.total)
  assertEq(label + '.rows.length', l.rows.length, n.rows.length)
  for (let i = 0; i < l.rows.length; i++) {
    const lr = l.rows[i]
    const nr = n.rows[i]
    assertEq(label + '.rows[' + i + '].t', lr.t, nr.t)
    assertEq(label + '.rows[' + i + '].project', lr.project, nr.project)
    assertEq(label + '.rows[' + i + '].model', lr.model, nr.model)
    for (const k of ['input', 'output', 'cache', 'cost']) assertEq(label + '.rows[' + i + '].' + k, lr[k], nr[k], 1e-6)
  }
}

function compareCalendar(label, l, n) {
  assertEq(label + '.start', l.start, n.start)
  assertEq(label + '.end', l.end, n.end)
  assertEq(label + '.days.length', l.days.length, n.days.length)
  const lm = new Map(l.days.map((d) => [d.t, d.tokens]))
  const nm = new Map(n.days.map((d) => [d.t, d.tokens]))
  for (const [t, v] of lm) assertEq(label + '.days[' + t + ']', v, nm.get(t) || 0, 1e-6)
}

function time(label, fn) {
  const t0 = process.hrtime.bigint()
  const r = fn()
  const t1 = process.hrtime.bigint()
  const ms = Number(t1 - t0) / 1e6
  console.log('  ' + label.padEnd(44) + ms.toFixed(2).padStart(10) + ' ms')
  return { ms, r }
}

// ---------- main ----------
const SESSIONS = Number(process.env.BENCH_SESSIONS || 300)
const REPEAT = Number(process.env.BENCH_REPEAT || 50)

const rnd = mulberry32(20260815)
const now = fixedNow
const sessions = []
for (let i = 0; i < SESSIONS; i++) sessions.push(genSession(rnd, i, now))
const totalEvents = sessions.reduce((s, x) => s + x.events.length, 0)
console.log('sessions=' + SESSIONS + ' events=' + totalEvents)

// new engine: fold once (cold materialization), then query repeatedly
const rollups = sessions.map((s) => {
  const r = foldSession(s.events)
  r.id = s.id
  r.cwd = s.header.cwd
  r.title = s.header.title
  const base = (r.cwd || '').split(/[\\/]/).filter(Boolean).pop() || ''
  r.projectTitle = base || '未分组'
  return r
})

// Regenerate sessions with fixedNow (before DS_PEAK_SINCE) so that priceForAt
// falls back to priceFor (static CSV pricing), making costs match between the
// v0.2 engine and the v0.1 legacy algorithm. The peak-val pricing semantics are
// verified separately in [4].
const fixedSessions = []
const rndFixed = mulberry32(20260815) // same seed for reproducibility
for (let i = 0; i < SESSIONS; i++) {
  fixedSessions.push(genSession(rndFixed, i, fixedNow))
}
const fixedTotalEvents = fixedSessions.reduce((s, x) => s + x.events.length, 0)
console.log('fixed sessions=' + SESSIONS + ' events=' + fixedTotalEvents)

// new engine: fold once (cold materialization), then query repeatedly
const fixedRollups = fixedSessions.map((s) => {
  const r = foldSession(s.events)
  r.id = s.id
  r.cwd = s.header.cwd
  r.title = s.header.title
  const base = (r.cwd || '').split(/[\\/]/).filter(Boolean).pop() || ''
  r.projectTitle = base || '未分组'
  return r
})

const REQS = [
  { name: 'today', req: { range: 'today', now } },
  { name: '7d', req: { range: '7d', now } },
  { name: '30d', req: { range: '30d', now } },
  { name: '90d', req: { range: '90d', now } },
  { name: 'custom', req: { range: 'custom', now, from: now - 45 * DAY, to: now } },
  { name: '7d+model', req: { range: '7d', now, models: ['deepseek-v4-flash'] } }
]

console.log('\n[0a] activeMs generation semantics (TTFT/tool wait excluded)')
{
  const t0 = Date.now() - 600000
  const events = [
    { type: 'user/message', time: t0, data: { source: { kind: 'user' } } },
    { type: 'step/start', time: t0 + 100, data: { turn: 0, step: 0 } },
    { type: 'assistant/chunk', time: t0 + 2000, data: { turn: 0, step: 0, chunk: { type: 'text-delta', index: 0, text: 'hello' } } },
    { type: 'assistant/chunk', time: t0 + 2500, data: { turn: 0, step: 0, chunk: { type: 'text-delta', index: 0, text: ' world' } } },
    { type: 'assistant/chunk', time: t0 + 3000, data: { turn: 0, step: 0, chunk: { type: 'finish', reason: 'stop' } } },
    { type: 'assistant/message', time: t0 + 3001, data: { turn: 0, step: 0, usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 }, message: { source: { model: 'deepseek-v4-flash' } } } },
    { type: 'tool/call', time: t0 + 4000, data: { callId: 'tool-0' } },
    { type: 'tool/result', time: t0 + 14000, data: { message: { source: { callId: 'tool-0' } } } }
  ]
  const r = foldSession(events)
  r.id = 'active-semantics'
  r.cwd = 'D:/u'
  r.projectTitle = 'u'
  const q = queryUsage([r], { range: 'custom', from: t0, to: t0 + 20000 }, {})
  assertEq('activeMs.generationOnly', q.totals.activeMs, 1000)
  assertEq('totalMs.messageSpan', q.totals.totalMs, 14000)
  console.log('  activeMs generation   OK (TTFT and 10s tool wait excluded)')
}

console.log('\n[0a2] activeMs step-interval fallback (chunkless DSH v2+ logs)')
{
  const t0 = fixedNow - 1200000
  const asst = (time, turn, step) => ({
    type: 'assistant/message', time,
    data: { turn, step, usage: { inputTokens: 10, outputTokens: 5 }, message: { source: { model: 'qwen3.8-flash' } } }
  })
  const events = [
    { type: 'user/message', time: t0, data: { source: { kind: 'user' } } },
    // step 0: DSH v2+ persistence (no chunks) → interval [step/start, assistant/message]
    { type: 'step/start', time: t0 + 100, data: { turn: 0, step: 0 } },
    asst(t0 + 5100, 0, 0),
    { type: 'tool/call', time: t0 + 5200, data: { callId: 'c0' } },
    { type: 'tool/result', time: t0 + 15200, data: { message: { source: { callId: 'c0' } } } },
    { type: 'step/end', time: t0 + 15300, data: { turn: 0, step: 0 } },
    // step 1: interrupted without any message → contributes nothing
    { type: 'step/start', time: t0 + 16000, data: { turn: 1, step: 0 } },
    { type: 'step/end', time: t0 + 40000, data: { turn: 1, step: 0 } },
    // step 2: legacy chunked log → chunk interval wins; the message close is a no-op
    { type: 'step/start', time: t0 + 50000, data: { turn: 2, step: 0 } },
    { type: 'assistant/chunk', time: t0 + 52000, data: { turn: 2, step: 0, chunk: { type: 'reasoning-delta', index: 0 } } },
    { type: 'assistant/chunk', time: t0 + 55000, data: { turn: 2, step: 0, chunk: { type: 'finish', reason: 'stop' } } },
    asst(t0 + 55001, 2, 0)
  ]
  const r = foldSession(events)
  r.id = 'active-step-fallback'
  r.cwd = 'D:/u'
  r.projectTitle = 'u'
  const q = queryUsage([r], { range: 'custom', from: t0 - 1, to: t0 + 60000 }, {})
  // step0: 5000ms + step1: 0 + step2: 3000ms (chunk) — no double-count at the message close
  assertEq('activeMs.stepFallback', q.totals.activeMs, 8000)
  // the live event stream (foldAppend per event) must produce the identical result
  const r2 = emptyRollup()
  for (const ev of events) foldAppend(r2, ev)
  r2.id = r.id; r2.cwd = r.cwd; r2.projectTitle = r.projectTitle
  const q2 = queryUsage([r2], { range: 'custom', from: t0 - 1, to: t0 + 60000 }, {})
  assertEq('activeMs.stepFallback.append', q2.totals.activeMs, q.totals.activeMs)
  // qwen3.8-flash must be priced (CSV row 127; cost 0 regression guard)
  const pr = priceFor('qwen3.8-flash')
  if (!pr) throw new Error('qwen3.8-flash missing from the generated PRICES table')
  assertEq('pricing.qwen38flash.in', pr.p[0], 0.8)
  assertEq('pricing.qwen38flash.out', pr.p[1], 2.7)
  assertEq('pricing.qwen38flash.cache', pr.p[2], 0.1)
  console.log('  activeMs step fallback OK (message close 5s + chunk 3s, abort excluded; qwen3.8-flash priced)')
}

console.log('\n[0a3] proximity join: interval credited to a keyless (migrated) message')
{
  const t0 = fixedNow - 3 * HOUR
  const mkMsg = (time) => ({
    type: 'assistant/message', time,
    data: { usage: { inputTokens: 10, outputTokens: 5 }, message: { source: { model: 'deepseek-chat' } } }
  })
  const events = [
    { type: 'user/message', time: t0, data: { source: { kind: 'user' } } },
    { type: 'step/start', time: t0 + 50, data: { turn: 1, step: 1 } },
    { type: 'assistant/chunk', time: t0 + 1500, data: { turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: 'x' } } },
    { type: 'assistant/chunk', time: t0 + 4200, data: { turn: 1, step: 1, chunk: { type: 'finish', reason: 'stop' } } },
    // message envelope lost turn/step in migration — key pairing impossible
    mkMsg(t0 + 4205),
    // no new finish before this one → must NOT be timed (no double-credit)
    mkMsg(t0 + 5000)
  ]
  const r = foldSession(events)
  r.id = 'join'; r.cwd = 'D:/u'; r.projectTitle = 'u'
  const q = queryUsage([r], { range: 'custom', from: t0 - 1, to: t0 + 60000 }, {})
  const m = q.meta.models.find((x) => x.id === 'deepseek-chat')
  assertEq('join.activeMs', q.totals.activeMs, 2700)
  assertEq('join.avg', m.avgResponseMs, 2700)
  assertEq('join.timedCalls', m.timedCalls, 1)
  assertEq('join.calls', m.calls, 2)
  console.log('  proximity join       OK (adjacent interval credited once; keyless strays stay un-timed)')
}

console.log('\n[0b] range and percentage boundaries')
{
  const bounds = rangeBounds({ range: 'custom', now: 1000, from: 0, to: 100 })
  assertEq('range.custom.zeroFrom', bounds[0], 0)
  assertEq('range.custom.explicitTo', bounds[1], 100)
  const reversed = rangeBounds({ range: 'custom', now: 1000, from: 900, to: 100 })
  assertEq('range.custom.reverse.from', reversed[0], 100)
  assertEq('range.custom.reverse.to', reversed[1], 900)
  const r = foldSession([
    { type: 'user/message', time: fixedNow, data: { source: { kind: 'user' } } },
    { type: 'assistant/chunk', time: fixedNow + 1000, data: { turn: 0, step: 0, chunk: { type: 'text-delta', index: 0, text: 'x' } } },
    { type: 'assistant/chunk', time: fixedNow + 2000, data: { turn: 0, step: 0, chunk: { type: 'finish', reason: 'stop' } } },
    { type: 'assistant/message', time: fixedNow + 2000, data: { turn: 0, step: 0, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, message: { source: { model: 'deepseek-v4-flash' } } } }
  ])
  const q = queryUsage([r], { range: 'custom', from: fixedNow, to: fixedNow + 3000 }, {})
  assertEq('pct.zeroBaseline', q.totals.pct.totalTokens, null)
  console.log('  boundaries             OK (explicit zero, reverse custom, zero-baseline pct)')
}

console.log('\n[0c] preset trend bucket counts')
{
  const probeNow = Date.UTC(2026, 7, 19, 5, 30, 0, 0) // 13:30 Beijing time
  const minimum = { today: 14, '24h': 24, '7d': 7, '30d': 30, '90d': 13 }
  for (const range of Object.keys(minimum)) {
    const [lo, hi] = rangeBounds({ range, now: probeNow })
    const gran = pickGranularity({ range }, lo, hi)
    const count = presetBucketCount(range, gran)
    const step = gran === 'hour' ? 3600000 : gran === 'day' ? DAY : 7 * DAY
    const end = bucketKey(hi, gran)
    const naturalStart = count ? end - step * (count - 1) : bucketKey(lo, gran)
    const expectedStart = Math.min(naturalStart, bucketKey(lo, gran))
    const expectedCount = Math.floor((end - expectedStart) / step) + 1
    const keys = bucketSeries(lo, hi, gran, count)
    assertEq('preset.' + range + '.minimum', keys.length >= minimum[range], true)
    assertEq('preset.' + range + '.bucketCount', keys.length, expectedCount)
  }
  console.log('  preset counts           OK (minimum preset span plus any partial lower-edge bucket)')
}

console.log('\n[0d] targeted edge and boundary regressions')
{
  const H = 3600000
  const MIN = 60000
  const probeNow = Date.UTC(2026, 7, 19, 7, 30) // 15:30 Beijing time
  const hour = bucketKey(probeNow, 'hour')
  const day = bucketKey(probeNow, 'day')
  const assistant = (time, model = 'deepseek-v4-flash', cr = 0, cw = 0) => ({
    type: 'assistant/message', time,
    data: {
      message: { source: { model } },
      usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: cr, cacheWriteTokens: cw }
    }
  })
  const noUsage = (time) => ({
    type: 'assistant/message', time,
    data: { message: { source: { model: 'deepseek-v4-flash' } } }
  })
  const user = (time) => ({ type: 'user/message', time, data: { source: { kind: 'user' } } })

  const edge = hour + 10 * MIN
  const edgeUsage = queryUsage([foldSession([assistant(edge, 'deepseek-v4-flash', 100)])], { range: 'today', now: probeNow })
  assertEq('edgeHeat.eventCell', edgeUsage.heat.token[cellOf(edge)], 103)
  assertEq('edgeHeat.beijingMidnight', edgeUsage.heat.token[cellOf(day)], 0)

  const filtered = queryUsage([foldSession([
    assistant(hour + 5 * MIN, 'deepseek-v4-flash', 123),
    assistant(hour + 10 * MIN, 'deepseek-v4-pro', 456)
  ])], { range: 'custom', from: hour, to: probeNow, models: ['deepseek-v4-flash'] })
  assertEq('edgeFilter.cacheRead', filtered.totals.cacheReadTokens, 123)
  assertEq('edgeFilter.cache', filtered.totals.cacheTokens, 123)

  const messageUsage = queryUsage([foldSession([user(hour + MIN), noUsage(hour + 5 * MIN)])], { range: 'custom', from: hour, to: probeNow })
  assertEq('messageOnly.user', messageUsage.totals.userMessages, 1)
  assertEq('messageOnly.assistant', messageUsage.totals.assistantMessages, 1)
  assertEq('messageOnly.total', messageUsage.totals.totalMessages, 2)
  const isolatedUsage = queryUsage([foldSession([noUsage(edge)])], { range: 'custom', from: hour, to: probeNow })
  const isolatedBucket = isolatedUsage.buckets.find((b) => b.sessions === 1)
  if (!isolatedBucket) throw new Error('messageOnly.isolated trend bucket missing')
  assertEq('messageOnly.isolated.totalMs', isolatedBucket.totalMs, 0)

  const comparisonLo = day + 10 * H
  const comparisonHi = comparisonLo + 5 * H - 1
  const comparisonTimes = [
    comparisonLo - 4 * H + 10 * MIN,
    comparisonLo - 3 * H + 10 * MIN,
    comparisonLo - 2 * H + 10 * MIN,
    comparisonLo + H + 10 * MIN,
    comparisonLo + 2 * H + 10 * MIN
  ]
  const comparison = queryUsage([foldSession(comparisonTimes.map(user))], { range: 'custom', from: comparisonLo, to: comparisonHi })
  assertEq('previousMessages.current', comparison.totals.userMessages, 2)
  assertEq('previousMessages.pct', comparison.totals.pct.userMessages, -33.33333333333333, 1e-9)

  const rollingLo = probeNow - DAY
  const lowerEdge = bucketKey(rollingLo, 'hour') + 40 * MIN
  const rolling = queryUsage([foldSession([assistant(lowerEdge)])], { range: '24h', now: probeNow })
  const trendTokens = rolling.buckets.reduce((sum, b) => sum + b.input + b.output + b.cache, 0)
  assertEq('rollingTrend.coverage', trendTokens, rolling.totals.totalTokens)

  assertEq('longSeries.bucketCount', bucketSeries(0, 1000 * DAY, 'day').length, 1001)
  const [previousLo, previousHi] = prevWindow('custom', 100, 200)
  assertEq('previousWindow.start', previousLo, 0)
  assertEq('previousWindow.end', previousHi, 99)
  const [zeroLo, zeroHi] = prevWindow('custom', 100, 100)
  if (!(zeroHi < zeroLo)) throw new Error('previousWindow.zeroRange overlaps current range')

  const prototypeRollup = foldSession([assistant(Date.UTC(2026, 8, 1), 'toString')])
  const prototypeUsage = queryUsage([prototypeRollup], { range: 'custom', from: Date.UTC(2026, 8, 1) - 1, to: Date.UTC(2026, 8, 1) + 1 })
  assertEq('prototype.priceFor', priceFor('toString'), null)
  assertEq('prototype.priceForAt', priceForAt('toString', Date.UTC(2026, 8, 1)), null)
  assertEq('prototype.cost', prototypeUsage.totals.cost, 0)

  assertEq('timezone.todayStart', rangeBounds({ range: 'today', now: probeNow })[0], day)
  assertEq('timezone.hourCell', cellOf(probeNow), 3 * 24 + 15)
  assertEq('timezone.hourLabel', bucketLabel(hour, 'hour'), '15')
  console.log('  targeted regressions     OK (edge heat/filter/message, rolling coverage, long series, comparison span, prototype keys, UTC+8)')
}

console.log('\n[0d] UTC+8 calendar buckets across DST')
{
  const code = [
    "import { bucketSeries } from './src/core/rollup.js'",
    "const now = new Date(2024, 2, 11, 12, 0, 0, 0).getTime()",
    "const day = 86400000",
    "const bjOffset = 8 * 3600000",
    "const expected = Array.from({ length: 8 }, (_, i) => Date.UTC(2024, 2, 5 + i) - bjOffset)",
    "const actual = bucketSeries(now - 7 * day, now, 'day', 7)",
    "if (actual.length !== expected.length || actual.some((v, i) => v !== expected[i])) throw new Error(JSON.stringify({ actual, expected }))"
  ].join('\n')
  execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: process.cwd(),
    env: { ...process.env, TZ: 'America/New_York' },
    stdio: 'inherit'
  })
  console.log('  UTC+8 calendar buckets OK (America/New_York spring transition)')
}

console.log('\n[0e] deterministic cache-metric regression assertions')
{
  const T0 = Date.UTC(2026, 7, 16, 10, 0, 0, 0) - 8 * HOUR // 2026-08-16 18:00 UTC (before peak threshold, static pricing)
  const H = 3600000
  const msg = (t, model, inp, otp, cr, cw) => ({
    type: 'assistant/message', time: t,
    data: {
      turn: 0, step: 0,
      usage: { inputTokens: inp, outputTokens: otp, cacheReadTokens: cr, cacheWriteTokens: cw },
      message: { source: { model } }
    }
  })
  const user = (t) => ({ type: 'user/message', time: t, data: { source: { kind: 'user' } } })

  // --- (a) input=100, cacheRead=800, cacheWrite=100 → expected totals ---
  // billedInput = input + cacheRead + cacheWrite = 100 + 800 + 100 = 1000
  // cacheHitRate = cacheRead / cacheObserved * 100 = 800 / 1000 * 100 = 80
  // cacheCoverage = cacheObserved / billedInput * 100 = 1000 / 1000 * 100 = 100
  const evtsA = [
    user(T0),
    msg(T0 + HOUR, 'deepseek-v4-flash', 100, 50, 800, 100)
  ]
  const rollA = foldSession(evtsA)
  rollA.id = 'cache-a'
  rollA.cwd = 'D:/u'
  rollA.projectTitle = 'u'
  const qA = queryUsage([rollA], { range: 'custom', from: T0, to: T0 + 2 * HOUR }, {})
  const tA = qA.totals
  assertEq('cache.a.cacheRead', tA.cacheRead, 800)
  assertEq('cache.a.cacheWrite', tA.cacheWrite, 100)
  assertEq('cache.a.billedInput', tA.billedInput, 1000)
  assertEq('cache.a.cacheObserved', tA.cacheObserved, 1000)
  assertEq('cache.a.cacheHitRate', tA.cacheHitRate, 80)
  assertEq('cache.a.cacheCoverage', tA.cacheCoverage, 100)
  assertEq('cache.a.billedInputTokens alias', tA.billedInputTokens, 1000)
  assertEq('cache.a.cacheObservedTokens alias', tA.cacheObservedTokens, 1000)
  assertEq('cache.a.cacheReadTokens alias', tA.cacheReadTokens, 800)
  assertEq('cache.a.cacheWriteTokens alias', tA.cacheWriteTokens, 100)
  console.log('  cache basic totals           OK (input=100, cr=800, cw=100 → hitRate=80, coverage=100)')

  // --- (b) weighted rate across two buckets/sessions uses sums not average ---
  // Session 1: input=200, cr=400, cw=0 → billedInput=600, hitRate=400/600*100≈66.67
  // Session 2: input=100, cr=100, cw=0  → billedInput=200, hitRate=100/200*100=50
  // Sum-based: totalCr=500, totalObserved=800 → hitRate=500/800*100=62.5
  // Average-of-rates would give (66.67+50)/2=58.33 — MUST NOT be this value
  const s1T = T0 + 2 * HOUR
  const evtsB = [
    user(s1T),
    msg(s1T + HOUR, 'deepseek-v4-flash', 200, 50, 400, 0),
    user(s1T + 2 * HOUR),
    msg(s1T + 3 * HOUR, 'deepseek-v4-flash', 100, 50, 100, 0)
  ]
  const rollB = foldSession(evtsB)
  rollB.id = 'cache-b'
  rollB.cwd = 'D:/u'
  rollB.projectTitle = 'u'
  const qB = queryUsage([rollB], { range: 'custom', from: s1T, to: s1T + 4 * HOUR }, {})
  const tB = qB.totals
  assertEq('cache.b.cacheRead', tB.cacheRead, 500)
  assertEq('cache.b.billedInput', tB.billedInput, 800)
  assertEq('cache.b.cacheObserved', tB.cacheObserved, 800)
  assertEq('cache.b.cacheHitRate (sum-based)', tB.cacheHitRate, 62.5)
  // Verify it's NOT the naive average-of-rates
  if (Math.abs(tB.cacheHitRate - 58.333333333333336) < 0.01) throw new Error('cacheHitRate is average-of-rates, not sum-based')
  console.log('  cache weighted rate          OK (two-session sum, not average of rates)')

  // --- (c) missing cache fields: cacheObserved=0, cacheHitRate=null, coverage=0 ---
  // An assistant/message without cache fields (cacheReadTokens/cacheWriteTokens absent)
  // produces billedInput=inputTokens (10), cacheObserved=0, cacheHitRate=null,
  // and cacheCoverage=0% (core coverage refactor: unknown-input coverage is 0%).
  const noCacheMsg = (t) => ({
    type: 'assistant/message', time: t,
    data: {
      turn: 0, step: 0,
      usage: { inputTokens: 10, outputTokens: 5 }, // no cache fields at all
      message: { source: { model: 'deepseek-v4-flash' } }
    }
  })
  const evtsC = [
    user(T0),
    noCacheMsg(T0 + HOUR)
  ]
  const rollC = foldSession(evtsC)
  rollC.id = 'cache-c'
  rollC.cwd = 'D:/u'
  rollC.projectTitle = 'u'
  const qC = queryUsage([rollC], { range: 'custom', from: T0, to: T0 + 2 * HOUR }, {})
  const tC = qC.totals
  assertEq('cache.c.billedInput (no fields)', tC.billedInput, 10)
  assertEq('cache.c.cacheObserved (no fields)', tC.cacheObserved, 0)
  assertEq('cache.c.cacheHitRate (no fields)', tC.cacheHitRate, null)
  assertEq('cache.c.cacheCoverage (no fields)', tC.cacheCoverage, 0)
  // Also verify the totalTokens is just input+output (no cache contribution)
  assertEq('cache.c.totalTokens', tC.totalTokens, 15)
  console.log('  cache missing fields         OK (billedInput=10, cacheObserved=0, hitRate=null, coverage=0%)')

  // --- (d) edge-window result matches full-window result for in-window events ---
  // Use unaligned bounds (offset by 12345ms) so the lower-edge bucket is
  // definitely an edge bucket, forcing edgeAccumulate to process the event
  // per-entry rather than relying on the aggregate path.
  const OFFSET = 12345
  const evtsD = [
    user(T0 + HOUR),
    msg(T0 + HOUR + 1800000, 'deepseek-v4-flash', 100, 50, 800, 100)
  ]
  const rollD = foldSession(evtsD)
  rollD.id = 'cache-d'
  rollD.cwd = 'D:/u'
  rollD.projectTitle = 'u'
  const qFull = queryUsage([rollD], { range: 'custom', from: T0, to: T0 + 3 * HOUR }, {})
  const qEdge = queryUsage([rollD], { range: 'custom', from: T0 + HOUR + OFFSET, to: T0 + 2 * HOUR + OFFSET }, {})
  assertEq('cache.edge.cacheRead', qEdge.totals.cacheRead, qFull.totals.cacheRead)
  assertEq('cache.edge.cacheWrite', qEdge.totals.cacheWrite, qFull.totals.cacheWrite)
  assertEq('cache.edge.billedInput', qEdge.totals.billedInput, qFull.totals.billedInput)
  assertEq('cache.edge.cacheObserved', qEdge.totals.cacheObserved, qFull.totals.cacheObserved)
  assertEq('cache.edge.cacheHitRate', qEdge.totals.cacheHitRate, qFull.totals.cacheHitRate)
  assertEq('cache.edge.cacheCoverage', qEdge.totals.cacheCoverage, qFull.totals.cacheCoverage)
  // Also verify per-bucket consistency for the narrow window
  const edgeBuckets = qEdge.buckets.filter((b) => b.cacheRead > 0 || b.billedInput > 0)
  if (edgeBuckets.length === 0) throw new Error('edge-window: no bucket with cache data')
  const edgeTotalCache = edgeBuckets.reduce((s, b) => s + b.cacheRead, 0)
  const edgeTotalBilled = edgeBuckets.reduce((s, b) => s + b.billedInput, 0)
  assertEq('cache.edge.bucketCacheSum', edgeTotalCache, qFull.totals.cacheRead)
  assertEq('cache.edge.bucketBilledSum', edgeTotalBilled, qFull.totals.billedInput)
  console.log('  cache edge-window            OK (unaligned bounds, edgeAccumulate preserves cache metrics)')

  // --- (e) model meta exposes cacheHitRate, avgResponseMs, p50ResponseMs, p95ResponseMs, calls ---
  // Build 3 messages with known generation durations via step/start+chunk+finish pattern.
  // Durations: 500ms, 1500ms, 3000ms — all captured by the latency histogram
  // (latencyHistAdd now correctly creates a histogram when starting from null).
  const genDur = (baseT, dur) => {
    const t = baseT
    return [
      user(t),
      { type: 'step/start', time: t + 100, data: { turn: 0, step: 0 } },
      { type: 'assistant/chunk', time: t + 200, data: { turn: 0, step: 0, chunk: { type: 'text-delta', index: 0, text: 'x' } } },
      { type: 'assistant/chunk', time: t + 200 + dur, data: { turn: 0, step: 0, chunk: { type: 'finish', reason: 'stop' } } },
      msg(t + 200 + dur + 1, 'deepseek-v4-flash', 100, 50, 800, 100)
    ]
  }
  const evtsE = [
    ...genDur(T0, 500),     // 500ms
    ...genDur(T0 + 2 * HOUR, 1500), // 1500ms
    ...genDur(T0 + 4 * HOUR, 3000)  // 3000ms
  ]
  const rollE = foldSession(evtsE)
  rollE.id = 'cache-e'
  rollE.cwd = 'D:/u'
  rollE.projectTitle = 'u'
  const qE = queryUsage([rollE], { range: 'custom', from: T0, to: T0 + 6 * HOUR }, {})
  const models = qE.meta.models
  const flash = models.find((m) => m.id === 'deepseek-v4-flash')
  if (!flash) throw new Error('model meta missing deepseek-v4-flash')
  assertEq('cache.meta.calls', flash.calls, 3)
  if (flash.cacheHitRate == null) throw new Error('model cacheHitRate missing')
  if (flash.avgResponseMs == null) throw new Error('model avgResponseMs missing')
  if (flash.p50ResponseMs == null) throw new Error('model p50ResponseMs missing')
  if (flash.p95ResponseMs == null) throw new Error('model p95ResponseMs missing')
  assertEq('cache.meta.cacheHitRate', flash.cacheHitRate, 80)
  // avgResponseMs = mean of the MEASURED chunk spans [500, 1500, 3000] — the
  // finish-recorded span is reused by the message (the old user→assistant
  // fallback span is gone), so the mean is exactly 5000/3.
  assertEq('cache.meta.avgResponseMs', flash.avgResponseMs, 5000 / 3, 1e-6)
  // bins: 500→upper500, 1500→upper2000, 3000→upper3000.
  // p50: target=ceil(0.5*3)=2 → 2nd sample (1500) → bin upper 2000
  assertEq('cache.meta.p50ResponseMs', flash.p50ResponseMs, 2000, 1e-6)
  // p95: target=ceil(0.95*3)=3 → 3rd sample (3000) → bin upper 3000
  assertEq('cache.meta.p95ResponseMs', flash.p95ResponseMs, 3000, 1e-6)
  assertEq('cache.meta.timedCalls', flash.timedCalls, 3)
  console.log('  cache meta row fields      OK (cacheHitRate=' + flash.cacheHitRate + ', calls=' + flash.calls + ', avgResponseMs=' + flash.avgResponseMs.toFixed(2) + ', p50=' + flash.p50ResponseMs + ', p95=' + flash.p95ResponseMs + ')')
}

console.log('\n[0f] malformed events fold without throwing')
{
  // The live event stream feeds foldAppend directly; a single malformed event
  // must never crash the host process or poison the whole session.
  const junk = [
    { type: 'user/message', time: fixedNow }, // no data
    { type: 'assistant/message', time: fixedNow + 1000 }, // no data at all
    { type: 'assistant/message', time: fixedNow + 2000, data: {} }, // no usage/turn/step
    { type: 'tool/call', time: fixedNow + 3000 },
    { type: 'tool/result', time: fixedNow + 4000 },
    { type: 'step/start', time: fixedNow + 4500 }, // no data
    { type: 'step/end', time: fixedNow + 5000 },
    { type: 'assistant/chunk', time: fixedNow + 5500 }, // no data
    { type: 'assistant/chunk', time: fixedNow + 6000, data: { turn: 9, step: 9, chunk: { type: 'finish' } } }, // never opened
    { type: 'assistant/message', time: fixedNow + 7000, data: { turn: 0, step: 0, usage: null, message: null } },
    { type: 'unknown/event', time: fixedNow + 8000, data: { x: 1 } }
  ]
  const r = foldSession(junk) // must not throw
  r.id = 'junk'
  r.cwd = 'D:/u'
  r.projectTitle = 'u'
  const q = queryUsage([r], { range: 'custom', from: fixedNow - 1, to: fixedNow + 9000 }, {})
  assertEq('junk.injected', q.totals.injectedMessages, 1) // user/message without data reads as injected (existing semantics)
  assertEq('junk.assistant', q.totals.assistantMessages, 3)
  assertEq('junk.toolCalls', q.totals.toolCalls, 1)
  assertEq('junk.activeMs', q.totals.activeMs, 0)
  assertEq('junk.cost', q.totals.cost, 0)
  console.log('  malformed events       OK (no throw, sane totals)')
}

console.log('\n[0g] edge-bucket latency stats match the aggregate path')
{
  // actMs is carried on type-2 detail events so a window that cuts through
  // the hour (edge path) reports the same per-model response stats as an
  // hour-aligned window reading the aggregates.
  const H = 3600000
  const hour = fixedNow - (fixedNow % H)
  const stepMsg = (turn, step, start, dur) => ([
    { type: 'step/start', time: start, data: { turn, step } },
    { type: 'assistant/message', time: start + dur, data: { turn, step, usage: { inputTokens: 10, outputTokens: 5 }, message: { source: { model: 'deepseek-chat' } } } }
  ])
  const events = [
    { type: 'user/message', time: hour + 60000, data: { source: { kind: 'user' } } },
    ...stepMsg(0, 0, hour + 61000, 5000),
    ...stepMsg(0, 1, hour + 70000, 6000),
    ...stepMsg(0, 2, hour + 80000, 9000)
  ]
  const r = foldSession(events)
  r.id = 'latency-consistency'
  r.cwd = 'D:/u'
  r.projectTitle = 'u'
  const agg = queryUsage([r], { range: 'custom', from: hour, to: hour + 2 * H }, {})
  const edge = queryUsage([r], { range: 'custom', from: hour, to: hour + 30 * 60000 }, {})
  const am = agg.meta.models.find((m) => m.id === 'deepseek-chat')
  const em = edge.meta.models.find((m) => m.id === 'deepseek-chat')
  if (!am || !em) throw new Error('latency model row missing')
  assertEq('latency.calls.agree', em.calls, am.calls)
  assertEq('latency.avg.agree', em.avgResponseMs, am.avgResponseMs, 1e-6)
  assertEq('latency.p50.agree', em.p50ResponseMs, am.p50ResponseMs)
  assertEq('latency.p95.agree', em.p95ResponseMs, am.p95ResponseMs)
  assertEq('latency.avg.value', am.avgResponseMs, 20000 / 3, 1e-6)
  console.log('  latency edge/aggregate OK (avg=' + am.avgResponseMs.toFixed(1) + 'ms on both paths)')
}

console.log('\n[0m] num() 与 bucketSeries 的输入契约（审计 F29）')
{
  // num()：正有限数原样返回，其余（0 / 负数 / NaN / ±Infinity / 字符串 / null /
  // undefined / 对象）一律归 0。负数归 0 是刻意行为——损坏日志里的负 token 不能
  // 污染总量与成本；此处把它钉成契约，免得日后被当成 bug「修」成放行负值。
  const numCases = [
    ['positive', 5, 5],
    ['fractional', 0.25, 0.25],
    ['zero', 0, 0],
    ['negative', -1, 0],
    ['negative-big', -1e9, 0],
    ['nan', NaN, 0],
    ['infinity', Infinity, 0],
    ['neg-infinity', -Infinity, 0],
    ['numeric-string', '5', 0],
    ['null', null, 0],
    ['undefined', undefined, 0],
    ['object', {}, 0]
  ]
  for (const [name, input, expected] of numCases) assertEq('num.' + name, num(input), expected)

  // bucketSeries 的桶上限是硬契约：超出即抛 RangeError（HTTP 层据此回 400 而不是
  // 500，见 scripts/regenerate.cjs 的 registerJsonRoute）。用 1200 年窗口构造超限
  // ——注意 pickGranularity 对宽窗口选 week，所以这正是真实可达路径（约 6.2 万周）。
  // 不能用 year 1：Date.UTC 把 0-99 年映射成 1900+年，mondayOf(year 1) 实际落在
  // 1901，桶数被截到 6563 而不会触发上限（该年份映射问题是独立缺陷，另记）。
  let overCap = null
  try {
    bucketSeries(Date.now() - 1200 * 365 * DAY, Date.now(), 'week', null)
  } catch (e) {
    overCap = e
  }
  if (!(overCap instanceof RangeError)) {
    throw new Error('bucketSeries over-cap must throw RangeError, got ' + overCap)
  }
  // 反向断言：上限内的窗口必须正常返回，别把守卫写成「总是抛」
  const withinCap = bucketSeries(Date.now() - 365 * DAY, Date.now(), 'week', null)
  if (!Array.isArray(withinCap) || withinCap.length < 52 || withinCap.length > 54) {
    throw new Error('bucketSeries within cap returned ' + (withinCap && withinCap.length) + ' buckets')
  }
  console.log('  num()/bucketSeries contract OK (' + numCases.length + ' num cases + over-cap RangeError + within-cap return)')
}

console.log('\n[0n] 窗口下边界与 message-only 明细（审计遗留）')
{
  const H = 3600000
  const hour = bucketKey(Date.now(), 'hour')
  // A generation that starts in the PREVIOUS hour and ends inside the window:
  // the interval event lives in its start bucket, so a `hk + HOUR <= lo` skip
  // used to drop the whole overlap and report activeMs = 0.
  {
    const events = [
      { type: 'user/message', time: hour - 10000, data: { source: { kind: 'user' } } },
      { type: 'step/start', time: hour - 5000, data: { turn: 0, step: 0 } },
      { type: 'assistant/message', time: hour + 15000, data: { turn: 0, step: 0, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, message: { source: { model: 'gpt-5' } } } }
    ]
    const lo = hour + 10000
    const hi = hour + 20000
    const q = queryUsage([foldSession(events)], { range: 'custom', from: lo, to: hi }, {})
    assertEq('lowerEdge.activeMs', q.totals.activeMs, 5000)
    // The window also starts mid-bucket for the model aggregate: still counted.
    assertEq('lowerEdge.inputTokens', q.totals.inputTokens, 1)
  }
  // A message-only assistant/message (no usage) must not appear as a phantom
  // model row with id 0 in an edge window.
  {
    const lo = hour + 1000
    const hi = hour + 2000
    const r = foldSession([
      { type: 'user/message', time: hour, data: { source: { kind: 'user' } } },
      { type: 'assistant/message', time: hour + 1500, data: { turn: 0, step: 0 } }
    ])
    const q = queryUsage([r], { range: 'custom', from: lo, to: hi }, {})
    assertEq('phantomMsg.assistantMessages', q.totals.assistantMessages, 1)
    const phantom = (q.meta.models || []).filter((m) => m.id === 0 || m.id === '0' || m.id === '')
    if (phantom.length) throw new Error('edge window produced a phantom model row: ' + JSON.stringify(phantom))
    const detail = queryDetail([r], { range: 'custom', from: lo, to: hi, limit: 50 })
    if (detail.rows.some((row) => row.model === 0 || row.model === '' || row.model === '0')) {
      throw new Error('edge detail produced a phantom model row: ' + JSON.stringify(detail.rows))
    }
  }
  console.log('  window lower edge + message-only detail OK (cross-hour activeMs, no phantom model 0)')
}

console.log('\n[0] totalMs union semantics (parallel sessions counted once)')
{
  const H = 3600000
  const todayMidnight = bucketKey(Date.now(), 'day')
  const mk = (id, ts) => {
    const events = []
    let turn = 0
    for (const t of ts) {
      events.push({ type: 'user/message', time: t, data: { source: { kind: 'user' } } })
      events.push({ type: 'assistant/message', time: t, data: { turn, step: 0, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, message: { source: { model: 'deepseek-v4-flash' } } } })
      turn += 1
    }
    const r = foldSession(events)
    r.id = id
    r.cwd = 'D:/u'
    r.projectTitle = 'u'
    return r
  }
  const unrolls = [
    mk('A', [todayMidnight, todayMidnight + 0.5 * H, todayMidnight + H, todayMidnight + 1.5 * H, todayMidnight + 2 * H, todayMidnight + 2.5 * H]), // 00:00–02:30
    mk('B', [todayMidnight + H, todayMidnight + 1.5 * H, todayMidnight + 2 * H, todayMidnight + 2.5 * H]), // 01:00–02:30, inside A
    mk('C', [todayMidnight + 5 * H, todayMidnight + 5.5 * H]), // 05:00–05:30, gap after A
    mk('D', [todayMidnight - 2 * H, todayMidnight - H, todayMidnight, todayMidnight + 0.5 * H]) // yesterday 22:00 → today 00:30 (cross-day)
  ]
  const q = queryUsage(unrolls, { range: 'custom', from: todayMidnight, to: todayMidnight + 8 * H }, {})
  // naive sum would be 2.5 + 1.5 + 0.5 + 0.5 = 5h; union = A∪B∪D∩today (2.5h) + C (0.5h) → 3h
  assertEq('totalMs.union', q.totals.totalMs, 3 * H)
  assertEq('totalMs.sessions', q.totals.sessions, 4)
  const byLabel = {}
  for (const b of q.buckets) byLabel[b.label] = b
  assertEq('bucket[00].totalMs', byLabel['00'].totalMs, 0.5 * H)
  assertEq('bucket[01].totalMs', byLabel['01'].totalMs, 0.5 * H)
  assertEq('bucket[02].totalMs', byLabel['02'].totalMs, 0.5 * H)
  assertEq('bucket[05].totalMs', byLabel['05'].totalMs, 0.5 * H)
  // a trailing step/start (interrupted generation) must NOT extend the span
  const tail = foldSession([
    { type: 'user/message', time: todayMidnight, data: { source: { kind: 'user' } } },
    { type: 'assistant/message', time: todayMidnight, data: { turn: 0, step: 0, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, message: { source: { model: 'deepseek-v4-flash' } } } },
    { type: 'step/start', time: todayMidnight + 30 * 60000, data: { turn: 1, step: 0 } }
  ])
  assertEq('firstLast.stepTailExcluded', tail.last, todayMidnight)
  console.log('  totalMs union           OK (5h sum → 3h union, cross-day clipped, step tail excluded)')
}

console.log('\n[3] incremental fold equivalence (foldAppend == foldSession)')
{
  let checked = 0
  for (const s of sessions.slice(0, 12)) {
    const evs = s.events
    const full = foldSession(evs)
    for (const split of [1, 3, 7]) {
      const k = Math.max(1, Math.floor(evs.length * split / 10))
      const inc = foldSession(evs.slice(0, k))
      for (let i = k; i < evs.length; i++) foldAppend(inc, evs[i])
      const eq = (a, b) => { if (a !== b) throw new Error('inc-fold mismatch: ' + a + ' != ' + b) }
      eq(full.first, inc.first)
      eq(full.last, inc.last)
      eq(full.buckets.size, inc.buckets.size)
      for (const [hk, b] of full.buckets) {
        const ib = inc.buckets.get(hk)
        if (!ib) throw new Error('inc-fold missing bucket ' + hk)
        eq(JSON.stringify(b.msg), JSON.stringify(ib.msg))
        eq(b.durGap, ib.durGap)
        eq(b.activeMs, ib.activeMs)
        eq(b.first, ib.first)
        eq(b.last, ib.last)
        eq(b.evts.length, ib.evts.length)
        for (let i = 0; i < b.evts.length; i++) {
          eq(b.evts[i].length, ib.evts[i].length)
          for (let j = 0; j < b.evts[i].length; j++) eq(b.evts[i][j], ib.evts[i][j])
        }
        eq(b.per.size, ib.per.size)
        for (const [model, per] of b.per) {
          const ip = ib.per.get(model)
          if (!ip) throw new Error('inc-fold missing model ' + model)
          // per arrays may contain histogram objects (index 10) that are
          // structurally identical but not reference-equal; compare via JSON.
          eq(JSON.stringify(per), JSON.stringify(ip))
        }
      }
      eq(full.modelMeta.size, inc.modelMeta.size)
      checked++
    }
  }
  console.log('  incremental fold         OK (' + checked + ' split cases, byte-identical rollups)')
}

console.log('\n[1] correctness (field-level, 1e-9 tolerance)')
// Use fixedSessions / fixedRollups (before DS_PEAK_SINCE) so that priceForAt
// falls back to priceFor (static CSV pricing), making costs match between the
// v0.2 engine and the v0.1 legacy algorithm. The peak-val pricing semantics are
// verified separately in [4].
for (const { name, req } of REQS) {
  const l = legacyUsage(fixedSessions, req)
  const n = queryUsage(fixedRollups, req, {})
  assertUsageMeaningful('usage:' + name, req, n)
  compareUsage('usage:' + name, l, n)
  console.log('  usage:' + name.padEnd(12) + ' OK')
}
{
  // Detail comparison using fixedSessions / fixedRollups (before threshold,
  // so priceForAt uses CSV pricing and costs match the legacy algorithm).
  const l = legacyDetail(fixedSessions, { range: '30d', now: fixedNow })
  const n = queryDetail(fixedRollups, { range: '30d', now: fixedNow, limit: 200 })
  compareDetail('detail:30d', l, n)
  console.log('  detail:30d              OK')
  const l2 = legacyDetail(fixedSessions, { range: '7d', now: fixedNow, models: ['gpt-5', 'deepseek-chat'] })
  const n2 = queryDetail(fixedRollups, { range: '7d', now: fixedNow, models: ['gpt-5', 'deepseek-chat'], limit: 200 })
  compareDetail('detail:7d+model', l2, n2)
  console.log('  detail:7d+model         OK')
  const l3 = legacyDetail(fixedSessions, { range: 'today', now: fixedNow })
  const n3 = queryDetail(fixedRollups, { range: 'today', now: fixedNow, limit: 200 })
  compareDetail('detail:today', l3, n3)
  console.log('  detail:today            OK')
}
// Calendar comparison using fixedSessions / fixedRollups (before threshold)
// so that end timestamps are consistent. The current-now semantics are verified
// separately in [4].
{
  const calendarNow = fixedNow
  const l = legacyCalendar(fixedSessions, { now: calendarNow })
  const n = queryCalendar(fixedRollups, { now: calendarNow })
  compareCalendar('calendar', l, n)
  console.log('  calendar                OK')
  const l2 = legacyCalendar(fixedSessions, {
    models: ['deepseek-v4-flash'],
    now: calendarNow
  })
  const n2 = queryCalendar(fixedRollups, { models: ['deepseek-v4-flash'], now: calendarNow })
  compareCalendar('calendar+model', l2, n2)
  console.log('  calendar+model          OK')
}

console.log('\n[2] performance (sessions=' + SESSIONS + ', events=' + totalEvents + ')')
// legacy full scan (both windows)
time('legacy usage 7d (cur+prev full scan)', () => legacyUsage(sessions, { range: '7d' }))
// new: fold once (cold) — the only disk-bound phase, amortized across all queries
time('new fold all sessions (cold)', () => {
  for (const s of sessions) foldSession(s.events)
  return null
})
// new: repeated queries from materialized rollups
let qms = 0
for (let i = 0; i < REPEAT; i++) {
  const t0 = process.hrtime.bigint()
  queryUsage(rollups, { range: '7d' }, {})
  const t1 = process.hrtime.bigint()
  qms += Number(t1 - t0) / 1e6
}
console.log('  new queryUsage 7d (avg of ' + REPEAT + ' runs)'.padEnd(44) + (qms / REPEAT).toFixed(3).padStart(10) + ' ms')

// incremental: touch K sessions → new engine folds only the delta
const K = 10
const touched = new Set()
for (let i = 0; i < K; i++) touched.add(sessions[i].id)
const t0 = process.hrtime.bigint()
for (const s of sessions) {
  if (touched.has(s.id)) foldSession(s.events)
}
const t1 = process.hrtime.bigint()
console.log('  new incremental refold (' + K + ' changed)'.padEnd(44) + ((Number(t1 - t0) / 1e6)).toFixed(2).padStart(10) + ' ms')
console.log('  legacy would rescan all ' + SESSIONS + ' sessions on every refresh')

console.log('\n[4] DeepSeek 峰谷定价（现行两型号：deepseek-flash / deepseek-v4-pro）')
{
  // 北京时间构造函数：月/日/时 → UTC。星期：2026-08-17 周一、08-22 周六。
  const bj8 = (d, h, m = 0) => Date.UTC(2026, 7, d, h - 8, m)   // 8 月（legacy 价）
  const bj9 = (d, h, m = 0) => Date.UTC(2026, 8, d, h - 8, m)   // 9 月（V4.1 Flash 新价）
  const flash = 'deepseek-flash'
  const pro = 'deepseek-v4-pro'
  // legacy（V4.1 Flash 新价生效前）
  const oldFlashPeak = [3.0, 9.0, 0.10], oldFlashOff = [1.5, 4.5, 0.05]
  const oldProPeak = [9.0, 27.0, 0.30], oldProOff = [4.5, 13.5, 0.15]
  // v41（2026-09-10 12:00 起）
  const newPeak = [2.0, 8.0, 0.04], newOff = [1.0, 4.0, 0.02]
  const cases = [
    // ---- 生效前（2026-08-17 周一）：feish 旧价 / pro 自身价 ----
    [flash, bj8(17, 10), oldFlashPeak, flash],
    [flash, bj8(17, 13), oldFlashOff, flash],
    [pro, bj8(17, 10), oldProPeak, pro],
    [pro, bj8(17, 13), oldProOff, pro],
    // 峰谷边界：12:00/18:00 高峰结束；8:59、13:59 空闲；19:00 空闲
    [flash, bj8(17, 11, 59), oldFlashPeak, flash],
    [flash, bj8(17, 12), oldFlashOff, flash],
    [flash, bj8(17, 14), oldFlashPeak, flash],
    [flash, bj8(17, 17, 59), oldFlashPeak, flash],
    [flash, bj8(17, 18), oldFlashOff, flash],
    [flash, bj8(17, 8, 59), oldFlashOff, flash],
    [flash, bj8(17, 0), oldFlashOff, flash],
    // 周末全天空闲（08-22 周六 10:00 本是高峰时段）
    [flash, bj8(22, 10), oldFlashOff, flash],
    // ---- 比生效日更早（2026-08-16 23:00）：仍按 CSV 静态价 ----
    [flash, bj8(16, 23), priceFor('deepseek-v4-flash').p, 'deepseek-v4-flash'],
    [pro, bj8(16, 23), priceFor('deepseek-v4-pro').p, 'deepseek-v4-pro'],
    // ---- V4.1 Flash 新价生效后（2026-09-10 12:00 起），周一 09-14 ----
    [flash, bj9(14, 10), newPeak, flash],
    [flash, bj9(14, 13), newOff, flash],
    [flash, bj9(14, 15), newPeak, flash],
    [flash, bj9(14, 19), newOff, flash],
    // 生效瞬间前 1ms 仍是 legacy 价，生效后恰好 12:00 是新价
    [flash, bj9(10, 11, 59) + 999, oldFlashPeak, flash],
    [flash, bj9(10, 12), newOff, flash],
    // Pro 在 09-14 12:00 前仍按自身价目（空闲 4.5/13.5/0.15）
    [pro, bj9(10, 13), oldProOff, pro],
    [pro, bj9(14, 11, 59), oldProPeak, pro],
    // Pro 路由到 Flash 后：按 Flash 计费（周一 09-14 15:00 高峰）
    [pro, bj9(14, 15), newPeak, pro],
    [pro, bj9(14, 19), newOff, pro],
    // ---- 旧名与第三方变体名：一律路由到 V4.1 Flash 并按 Flash 计费 ----
    ['deepseek-v4-flash', bj9(14, 10), newPeak, 'deepseek-v4-flash'],
    ['deepseek-v4-flash-vision-exp', bj9(14, 10), newPeak, 'deepseek-v4-flash-vision-exp'],
    ['deepseek-ai/DeepSeek-V4-Flash-0731', bj9(14, 10), newPeak, 'deepseek-ai/DeepSeek-V4-Flash-0731'],
    ['deepseek/deepseek-v4-pro', bj9(14, 15), newPeak, 'deepseek/deepseek-v4-pro'],
    ['deepseek-v4.1-flash', bj9(14, 10), newPeak, 'deepseek-v4.1-flash'],
    ['deepseek-v4-pro-0813', bj9(14, 15), newPeak, 'deepseek-v4-pro-0813'],
    // Pro 变体名在路由生效前（09-14 10:00）仍按 Pro 自身价
    ['deepseek/deepseek-v4-pro', bj9(14, 10), oldProPeak, 'deepseek/deepseek-v4-pro'],
    // 非 DeepSeek 模型不受影响
    ['gpt-5', bj8(17, 10), priceFor('gpt-5').p, 'gpt-5']
  ]
  for (const [model, t, expect, matched] of cases) {
    const r = priceForAt(model, t)
    if (!r || r.matched !== matched) throw new Error('peak matched: ' + model + ' @ ' + t + ' -> ' + JSON.stringify(r))
    for (let i = 0; i < 3; i++) assertEq('peak ' + model + ' @' + t + ' p[' + i + ']', r.p[i], expect[i], 1e-9)
  }
  // 峰谷标记与区间价随行返回
  const pk = priceForAt(flash, bj9(14, 10))
  if (!pk.ds || pk.peak[0] !== 2.0 || pk.off[0] !== 1.0) throw new Error('peak flag/range missing: ' + JSON.stringify(pk))
  // 规范名归类：两型号名 + 变体名都能归一，无关模型为 null
  const canon = [
    ['deepseek-flash', flash], ['deepseek-v4.1-flash', flash],
    ['deepseek-ai/DeepSeek-V4-Flash-0731', flash], ['deepseek-v4-flash-vision-exp', flash],
    ['deepseek-v4-pro', pro], ['deepseek-v4-pro-0813', pro], ['deepseek/deepseek-v4-pro', pro],
    ['gpt-5', null], ['deepseek-chat', null], ['deepseek-v3.2', null], ['', null]
  ]
  for (const [id, want] of canon) {
    const got = resolveDSModel(id)
    if (got !== want) throw new Error('resolveDSModel(' + id + ') = ' + got + ', want ' + want)
  }
  // 反向断言：未知的 deepseek-* 名字绝不能被前缀正则误判为现行型号。
  // 这些名字 priceFor 返回 null（未匹配），resolveDSModel / priceForAt 必须一致。
  for (const bogus of ['deepseek-flash-bogus', 'deepseek-v4-prototype', 'deepseek-v4-pro-max', 'deepseek-flash-x']) {
    if (resolveDSModel(bogus) !== null) throw new Error('resolveDSModel(' + bogus + ') should be null, got ' + resolveDSModel(bogus))
    if (priceForAt(bogus, bj9(14, 10)) !== null) throw new Error('priceForAt(' + bogus + ') should be unmatched, got ' + JSON.stringify(priceForAt(bogus, bj9(14, 10))))
    if (priceFor(bogus) !== null) throw new Error('priceFor(' + bogus + ') should be unmatched')
  }
  // 折叠计费与手工验算一致：V4.1 Flash 高峰 1M 输入 + 1M 输出 + 1M 缓存读取 = 2 + 8 + 0.04
  const evts = [
    { type: 'user/message', time: bj9(14, 10), data: { source: { kind: 'user' } } },
    { type: 'assistant/message', time: bj9(14, 10), data: { turn: 0, step: 0, usage: { inputTokens: 1e6, outputTokens: 1e6, cacheReadTokens: 1e6, cacheWriteTokens: 0 }, message: { source: { model: flash } } } }
  ]
  const roll = foldSession(evts)
  const u = queryUsage([roll], { range: 'custom', from: bj9(14, 0), to: bj9(14, 23) }, {})
  assertEq('peak fold cost', u.totals.cost, (2.0 + 8.0 + 0.04), 1e-9)
  // 已下线的旧名同样计费（此前为 ¥0 的回归点）
  const rollOld = foldSession([
    { type: 'user/message', time: bj9(14, 10), data: { source: { kind: 'user' } } },
    { type: 'assistant/message', time: bj9(14, 10), data: { turn: 0, step: 0, usage: { inputTokens: 1e6, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, message: { source: { model: 'deepseek-v4-flash' } } } }
  ])
  const uOld = queryUsage([rollOld], { range: 'custom', from: bj9(14, 0), to: bj9(14, 23) }, {})
  assertEq('retired name still billed', uOld.totals.cost, 2.0, 1e-9)
  // 厂商分组：现行两型号与第三方变体名归到 DeepSeek（CSV 中已无这些行）
  const vRoll = foldSession([
    { type: 'assistant/message', time: bj9(14, 15), data: { turn: 0, step: 0, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, message: { source: { model: flash } } } },
    { type: 'assistant/message', time: bj9(14, 15), data: { turn: 0, step: 0, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, message: { source: { model: 'deepseek-ai/DeepSeek-V4-Flash-0731' } } } },
    { type: 'assistant/message', time: bj9(14, 15), data: { turn: 0, step: 0, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, message: { source: { model: 'some-unknown-model' } } } }
  ])
  vRoll.id = 'v'; vRoll.cwd = 'D:/v'; vRoll.projectTitle = 'v'
  const uV = queryUsage([vRoll], { range: 'custom', from: bj9(14, 0), to: bj9(14, 23) }, {})
  const vv = uV.meta.vendors
  if (vv[flash] !== 'DeepSeek') throw new Error('vendor(deepseek-flash) = ' + vv[flash])
  if (vv['deepseek-ai/DeepSeek-V4-Flash-0731'] !== 'DeepSeek') throw new Error('vendor(variant) = ' + vv['deepseek-ai/DeepSeek-V4-Flash-0731'])
  if (vv['some-unknown-model'] !== '其他') throw new Error('vendor(unknown) = ' + vv['some-unknown-model'])
  console.log('  峰谷取价/边界/生效日/变体名归一/厂商分组/折叠计费 OK (' + cases.length + ' cases)')
}

console.log('\n[0k] case-insensitive pricing fallback (provider-cased model ids)')
{
  // 事件里的 model id 取自 provider 目录，大小写不受 CSV 约束：qoder provider 报
  // Qwen3.8-Flash / MiniMax-M3。修复前只做精确匹配，这类 id 表里有价却计 ¥0。
  const bj = (d, h, m) => Date.UTC(2026, 8, d, h - 8, m || 0)
  const variants = [
    ['qwen3.8-flash', 'qwen3.8-flash', [0.8, 2.7, 0.1]],
    ['Qwen3.8-Flash', 'qwen3.8-flash', [0.8, 2.7, 0.1]],
    ['QWEN3.8-FLASH', 'qwen3.8-flash', [0.8, 2.7, 0.1]],
    ['Qwen3.8-Max', 'qwen3.8-max', [12, 36, 1.8]],
    ['MiniMax-M3', 'minimax-m3', [2.1, 8.4, 0.42]],
    ['Kimi-K3', 'kimi-k3', [20, 100, 2]],
    ['GLM-5.3-Flash', 'glm-5.3-flash', [0.8, 2.8, 0.23]],
    ['GPT-5', 'gpt-5', [8.75, 70, 0.875]]
  ]
  for (const [id, want, price] of variants) {
    const r = priceFor(id)
    if (!r || r.matched !== want) throw new Error('priceFor(' + id + ') = ' + JSON.stringify(r) + ', want matched ' + want)
    for (let i = 0; i < 3; i++) assertEq('casePrice ' + id + ' p[' + i + ']', r.p[i], price[i], 1e-9)
    // priceForAt 在非 DeepSeek 路径上必须与 priceFor 一致（不得退回精确匹配）
    const at = priceForAt(id, bj(14, 10))
    if (!at || at.matched !== want) throw new Error('priceForAt(' + id + ') = ' + JSON.stringify(at) + ', want ' + want)
    assertEq('casePriceAt ' + id + ' p[0]', at.p[0], price[0], 1e-9)
  }
  // 精确匹配优先，且不得让原型键通过兜底索引泄漏成「已定价」
  for (const proto of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf']) {
    assertEq('casePrice.proto.' + proto, priceFor(proto), null)
    assertEq('casePriceAt.proto.' + proto, priceForAt(proto, bj(14, 10)), null)
  }
  assertEq('casePrice.empty', priceFor(''), null)
  assertEq('casePrice.absent', priceFor('definitely-not-a-model'), null)
  // -free 后缀剥离同样大小写不敏感
  assertEq('casePrice.freeSuffix', priceFor('Qwen3.8-Flash-free').matched, 'qwen3.8-flash')
  assertEq('casePrice.freeSuffixUpper', priceFor('MiniMax-M3-FREE').matched, 'minimax-m3')
  // 端到端：Qwen3.8-Flash 1M 输入 + 1M 输出 + 1M 缓存 = 0.8 + 2.7 + 0.1（回归点此前为 ¥0）
  const roll = foldSession([
    { type: 'user/message', time: bj(14, 10), data: { source: { kind: 'user' } } },
    { type: 'assistant/message', time: bj(14, 10), data: { turn: 0, step: 0, usage: { inputTokens: 1e6, outputTokens: 1e6, cacheReadTokens: 1e6, cacheWriteTokens: 0 }, message: { source: { model: 'Qwen3.8-Flash' } } } }
  ])
  const u = queryUsage([roll], { range: 'custom', from: bj(14, 0), to: bj(14, 23) }, {})
  assertEq('casePrice.foldCost', u.totals.cost, 0.8 + 2.7 + 0.1, 1e-9)
  assertEq('casePrice.coverage', u.meta.pricing.coverage, 100)
  // 厂商分组同样大小写不敏感：Qwen3.8-Flash 必须归到 Alibaba，不是「其他」
  const vRoll = foldSession([
    { type: 'assistant/message', time: bj(14, 15), data: { turn: 0, step: 0, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, message: { source: { model: 'Qwen3.8-Flash' } } } },
    { type: 'assistant/message', time: bj(14, 15), data: { turn: 0, step: 0, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, message: { source: { model: 'MiniMax-M3' } } } }
  ])
  vRoll.id = 'vc'; vRoll.cwd = 'D:/vc'; vRoll.projectTitle = 'vc'
  const uV = queryUsage([vRoll], { range: 'custom', from: bj(14, 0), to: bj(14, 23) }, {})
  assertEq('casePrice.vendorQwen', uV.meta.vendors['Qwen3.8-Flash'], 'Alibaba')
  assertEq('casePrice.vendorMinimax', uV.meta.vendors['MiniMax-M3'], 'MiniMax')
  // 增量折叠（事件流）与整段折叠结果一致
  const r2 = emptyRollup()
  for (const ev of [
    { type: 'assistant/message', time: bj(14, 10), data: { turn: 0, step: 0, usage: { inputTokens: 1e6, outputTokens: 1e6, cacheReadTokens: 1e6, cacheWriteTokens: 0 }, message: { source: { model: 'Qwen3.8-Flash' } } } }
  ]) foldAppend(r2, ev)
  r2.id = 'vc2'; r2.cwd = 'D:/vc'; r2.projectTitle = 'vc'
  const u2 = queryUsage([r2], { range: 'custom', from: bj(14, 0), to: bj(14, 23) }, {})
  assertEq('casePrice.foldAppendCost', u2.totals.cost, u.totals.cost, 1e-9)
  console.log('  case-insensitive pricing OK (' + variants.length + ' provider-cased ids + prototype/free-suffix/fold/vendor guards)')
}

console.log('\n[0l] provider 作用域 / 市场后缀归一（global: · cn: · provider/model · -sg）')
{
  // 事件里的 model id 会带 provider 作用域与市场后缀：qoder 报 `cn:hy4-preview`，
  // 聚合路由报 `global:deepseek-v4.1-flash` / `global:deepseek-v4.1-flash-sg`，
  // 第三方转售报 `deepseek-ai/DeepSeek-V4-Flash-0731`。这些**是同一个模型**，
  // 修复前全部落空为 ¥0。
  const scoped = [
    ['global:gpt-6-luna', 'gpt-6-luna', [0.7, 3.5, 0.07]],
    ['cn:hy3', 'hy3', [1, 4, 0.25]],
    ['CN:HY3', 'hy3', [1, 4, 0.25]],
    ['global:GPT-6-Luna', 'gpt-6-luna', [0.7, 3.5, 0.07]]
  ]
  for (const [id, want, price] of scoped) {
    const r = priceFor(id)
    if (!r || r.matched !== want) throw new Error('scopedPrice(' + id + ') = ' + JSON.stringify(r) + ', want ' + want)
    for (let i = 0; i < 3; i++) assertEq('scopedPrice ' + id + ' p[' + i + ']', r.p[i], price[i], 1e-9)
    const at = priceForAt(id, Date.UTC(2026, 8, 14, 2, 0))
    if (!at || at.matched !== want) throw new Error('scopedPriceAt(' + id + ') = ' + JSON.stringify(at) + ', want ' + want)
  }

  // DeepSeek 特判路径：带作用域/市场后缀必须与裸名解析到同一型号、同一价
  const t0 = Date.UTC(2026, 8, 14, 2, 0) // 北京时间 10:00 → 高峰
  for (const id of ['deepseek-v4.1-flash', 'global:deepseek-v4.1-flash', 'global:deepseek-v4.1-flash-sg', 'deepseek-ai/DeepSeek-V4-Flash-0731']) {
    const bare = resolveDSModel('deepseek-v4.1-flash')
    if (resolveDSModel(id) !== bare || bare === null) {
      throw new Error('resolveDSModel(' + id + ') = ' + resolveDSModel(id) + ', want ' + bare)
    }
    const a = priceForAt(id, t0)
    const b = priceForAt('deepseek-v4.1-flash', t0)
    if (!a || !b) throw new Error('priceForAt(' + id + ') resolved to nothing')
    for (let i = 0; i < 3; i++) assertEq('scopedDS ' + id + ' p[' + i + ']', a.p[i], b.p[i], 1e-9)
  }

  // ---- 正向：补表后，带作用域/后缀的 id 必须落到新行 ----
  // （这些 id 在补表前全部计 ¥0；bench 断言随表变化同步更新，避免变成"永远为真"的空守卫）
  assertEq('scopedPos.cnStep5', priceFor('cn:step-5-preview').matched, 'step-5-preview')
  assertEq('scopedPos.step5', priceFor('step-5-preview').p[0], 7, 1e-9)
  assertEq('scopedPos.cnHy4', priceFor('cn:hy4-preview').matched, 'hy4-preview')
  assertEq('scopedPos.hy4', priceFor('hy4-preview').p[0], 5.838, 1e-9)
  // `-free` 剥离后落到基座行（口径：按去掉 -free 的模型计价）。
  // 基座是收费的（space-bunny = MiniMax M3.1 Flash 的路由别名）还是免费的
  // （ling-3.1-flash）都走同一条规则，两种情形都要有断言。
  assertEq('scopedPos.spaceBunnyFree', priceFor('space-bunny-free').matched, 'space-bunny')
  assertEq('scopedPos.spaceBunnyFreePaid', priceFor('space-bunny-free').p[0], 1, 1e-9)
  assertEq('scopedPos.lingFreeZero', priceFor('ling-3.1-flash-free').p[0], 0, 1e-9)
  // C3：agnes-3.0-flash 改为官方**当前价**（免费）——显式 0 表示「已知为 ¥0」，
  // 与同一 CSV 里 agnes-2.0/2.5-flash 的口径一致（`-free` 基座那条规则另算）。
  assertEq('scopedPos.agnes3', priceFor('agnes-3.0-flash').p[2], 0, 1e-9)
  assertEq('scopedPos.agnes3in', priceFor('agnes-3.0-flash').p[0], 0, 1e-9)

  // ---- 反向断言：绝不能过度剥离 ----
  // `-pro` / `-lite` / `-plus` 是模型名本身，不在市场后缀白名单里。
  // gpt-5-pro 不在表中，就必须是未匹配，而不是被错按 gpt-5（¥8.75/¥70）计价。
  assertEq('scopedNeg.gpt5pro', priceFor('gpt-5-pro'), null)
  assertEq('scopedNeg.flashLite', priceFor('gemini-2.5-flash-lite').matched, 'gemini-2.5-flash-lite')
  assertEq('scopedNeg.plus', priceFor('qwen3.7-plus').matched, 'qwen3.7-plus')
  // 剥完仍不在表里 → 依旧未匹配（数据缺失由补表解决，不靠猜价兜底）
  assertEq('scopedNeg.bigPickle', priceFor('big-pickle-free'), null)
  assertEq('scopedNeg.stepExplore', priceFor('step-explore'), null)
  // `-cn` 剥出 `qoder`（不存在）→ 仍未匹配；且不因剥后缀而误命中任何行
  assertEq('scopedNeg.qoderCn', priceFor('qoder-cn'), null)
  assertEq('scopedNeg.bogusScope', priceFor('definitely-not-a-provider:foo'), null)

  // 端到端：global:gpt-6-luna 1M 输入 + 1M 输出 + 1M 缓存 = 0.7 + 3.5 + 0.07（回归点此前为 ¥0）
  const bj = (d, h) => Date.UTC(2026, 8, d, h - 8, 0)
  const roll = foldSession([
    { type: 'assistant/message', time: bj(14, 10), data: { turn: 0, step: 0, usage: { inputTokens: 1e6, outputTokens: 1e6, cacheReadTokens: 1e6, cacheWriteTokens: 0 }, message: { source: { model: 'global:gpt-6-luna' } } } }
  ])
  roll.id = 'sc'; roll.cwd = 'D:/sc'; roll.projectTitle = 'sc'
  const u = queryUsage([roll], { range: 'custom', from: bj(14, 0), to: bj(14, 23) }, {})
  assertEq('scoped.foldCost', u.totals.cost, 0.7 + 3.5 + 0.07, 1e-9)
  assertEq('scoped.coverage', u.meta.pricing.coverage, 100)
  console.log('  provider-scope / market-suffix pricing OK (' + scoped.length + ' scoped ids + DeepSeek path + 7 negative guards + fold)')
}

console.log('\n[4b] MiniMax-M3.1-Flash / space-bunny 价目与「缓存写入独立价」')
{
  // 官方价（platform.minimax.cn/docs/pricing/overview，2026-10-23 核）：
  //   输入 ¥1.00/M、输出 ¥4.00/M、缓存读取 ¥0.10/M、缓存写入 ¥1.25/M
  // space-bunny 是 M3.1 Flash 的路由别名（workbuddy / workbuddy2api-cn 都在报它）。
  for (const id of ['minimax-m3.1-flash', 'MiniMax-M3.1-Flash', 'minimax-m3.1-flash-free']) {
    const r = priceFor(id)
    assertEq('m31.' + id + '.matched', r && r.matched, id === 'minimax-m3.1-flash' ? 'minimax-m3.1-flash' : 'minimax-m3.1-flash')
    assertEq('m31.' + id + '.in', r.p[0], 1, 1e-9)
    assertEq('m31.' + id + '.out', r.p[1], 4, 1e-9)
    assertEq('m31.' + id + '.cacheRead', r.p[2], 0.1, 1e-9)
    assertEq('m31.' + id + '.cacheWrite', r.cacheWrite, 1.25, 1e-9)
    assertEq('m31.' + id + '.cacheUnknown', r.cacheUnknown, false)
  }
  // provider 作用域：cn:minimax-m3.1-flash / cn:space-bunny 必须命中同一价目
  assertEq('m31.scoped.cn', priceFor('cn:minimax-m3.1-flash').matched, 'minimax-m3.1-flash')
  assertEq('m31.scoped.spaceBunny', priceFor('cn:space-bunny').matched, 'space-bunny')
  // space-bunny 与 M3.1 Flash 同价（它是别名，不是独立型号）
  assertEq('m31.spaceBunny.in', priceFor('space-bunny').p[0], 1, 1e-9)
  assertEq('m31.spaceBunny.cacheWrite', priceFor('space-bunny').cacheWrite, 1.25, 1e-9)
  // 厂商归类不再是「未知」
  assertEq('m31.vendor', priceFor('space-bunny').matched, 'space-bunny')

  // 没有独立缓存写入价的模型 → cacheWrite 为 null（**不是 0**），计费回退到输入价
  assertEq('m31.fallback.null', priceFor('gpt-5').cacheWrite, null)
  assertEq('m31.fallback.input', priceFor('gpt-5').p[0], 8.75, 1e-9)

  // 端到端：缓存写入按**独立价**计，而不是输入价
  //   1M 输入 + 1M 输出 + 1M 缓存读 + 1M 缓存写
  //   = 1×1 + 1×4 + 1×0.1 + 1×1.25 = 6.35
  const bj = (d, h) => Date.UTC(2026, 8, d, h - 8, 0)
  const roll = foldSession([
    { type: 'assistant/message', time: bj(14, 10), data: { turn: 0, step: 0, usage: { inputTokens: 1e6, outputTokens: 1e6, cacheReadTokens: 1e6, cacheWriteTokens: 1e6 }, message: { source: { model: 'minimax-m3.1-flash' } } } }
  ])
  roll.id = 'm31'; roll.cwd = 'D:/m31'; roll.projectTitle = 'm31'
  const u = queryUsage([roll], { range: 'custom', from: bj(14, 0), to: bj(14, 23) }, {})
  assertEq('m31.foldCost', u.totals.cost, 1 + 4 + 0.1 + 1.25, 1e-9)
  assertEq('m31.coverage', u.meta.pricing.coverage, 100)
  // 定价行必须带上缓存写入价，前端才能显示这一维度
  const row = u.meta.pricing.rows.find((r) => r.model === 'minimax-m3.1-flash')
  assertEq('m31.row.cacheWrite', row.cacheWrite, 1.25, 1e-9)
  // 反向断言：按**输入价**计的旧口径会算成 6.1（1+4+0.1+1）→ 必须是 6.35
  if (Math.abs(u.totals.cost - 6.35) < 1e-9) { /* expected */ } else {
    throw new Error('cache-write must use the independent price (1.25), got ' + u.totals.cost)
  }
  console.log('  MiniMax-M3.1-Flash / space-bunny pricing + cache-write price OK')
}

console.log('\n[5] fork-seed 切断与 usage 重放去重（token-monitor 对照修复）')
{
  const bj = (d, h, m) => Date.UTC(2026, 8, d, h - 8, m || 0)
  const t0 = bj(14, 10)
  const mkMsg = (id, time, turn, inp, otp, seq) => ({
    type: 'assistant/message', time, seq,
    data: { turn, step: 0, usage: { inputTokens: inp, outputTokens: otp, cacheReadTokens: 0, cacheWriteTokens: 0 }, message: { id, source: { model: 'gpt-5' } } }
  })
  // ---- 用例 A：seq 切断（isSeeded + 最后一个 inherited:true 标记）----
  // 父会话 2 条消息被重放进子会话，标记 seq=3；子会话自己的消息 seq=4 起。
  // 修复前子会话把父的 2M 全部重计；修复后只计自己的 1M。
  {
    const events = [
      { type: 'session', time: t0 - 5000, seq: 0, data: { id: 'child', isSeeded: true } },
      { type: 'user/message', time: t0 - 4000, seq: 1, data: { source: { kind: 'user' } } },
      mkMsg('p1', t0 - 3000, 0, 2e6, 0, 2),         // seq 2：父会话种子消息
      { type: 'session/end-seed', time: t0 - 2000, seq: 3, data: { inherited: true } },
      { type: 'user/message', time: t0, seq: 4, data: { source: { kind: 'user' } } },
      mkMsg('c1', t0 + 1000, 5, 1e6, 0, 5)          // seq 5：子会话自己的消息
    ]
    const r = foldSession(events)
    assertEq('seedA.skipCount', r.skippedSeedEvents, 2) // user1+p1（标记与 session 头被消费不计数）
    const u = queryUsage([r], { range: 'custom', from: t0 - DAY, to: t0 + DAY }, {})
    assertEq('seedA.inputTokens', u.totals.inputTokens, 1e6) // 只计 c1，父的 2M 不计
  }
  // ---- 用例 A2：最后一个标记生效（多个标记取 seq 最大者）----
  {
    const events = [
      { type: 'session', time: t0 - 5000, seq: 0, data: { id: 'gchild', isSeeded: true } },
      { type: 'user/message', time: t0 - 4000, seq: 1, data: { source: { kind: 'user' } } },
      { type: 'session/end-seed', time: t0 - 3500, seq: 2, data: { inherited: true } }, // 祖先遗留标记
      { type: 'user/message', time: t0 - 3000, seq: 3, data: { source: { kind: 'user' } } },
      mkMsg('p2', t0 - 2000, 9, 5e6, 0, 4),         // seq 4
      { type: 'session/end-seed', time: t0 - 1000, seq: 5, data: { inherited: true } }, // 本会话真实切断
      { type: 'user/message', time: t0, seq: 6, data: { source: { kind: 'user' } } },
      mkMsg('c2', t0 + 1000, 10, 7e5, 0, 7)         // seq 7
    ]
    const r = foldSession(events)
    // 标记本身不计入 skipped（是被消费的控制事件），种子事件 seq 1/3/4 跳过
    assertEq('seedA2.skipCount', r.skippedSeedEvents, 3)
    const u = queryUsage([r], { range: 'custom', from: t0 - DAY, to: t0 + DAY }, {})
    assertEq('seedA2.inputTokens', u.totals.inputTokens, 7e5)
  }
  // ---- 用例 B：legacy seedLength（v0 头按条数切断）----
  {
    const events = [
      { type: 'session', time: t0 - 5000, data: { id: 'legacy', seedLength: 2 } },
      { type: 'user/message', time: t0 - 4000, data: { source: { kind: 'user' } } }, // 种子 1
      mkMsg('p3', t0 - 3000, 0, 9e5, 0),                                             // 种子 2
      { type: 'user/message', time: t0, data: { source: { kind: 'user' } } },
      mkMsg('c3', t0 + 1000, 1, 3e5, 0)
    ]
    const r = foldSession(events)
    assertEq('seedB.skipCount', r.skippedSeedEvents, 2)
    const u = queryUsage([r], { range: 'custom', from: t0 - DAY, to: t0 + DAY }, {})
    assertEq('seedB.inputTokens', u.totals.inputTokens, 3e5)
  }
  // ---- 用例 C：isSeeded 但无标记 → 全量折叠 + seededWithoutMarker 标记 ----
  // （pending 语义：只有标记出现才切断；无标记时宿主自行决定排除与否）
  {
    const events = [
      { type: 'session', time: t0 - 5000, data: { id: 'noMark', isSeeded: true } },
      { type: 'user/message', time: t0 - 4000, data: { source: { kind: 'user' } } },
      mkMsg('p4', t0 - 3000, 0, 9e5, 0),
      mkMsg('c4', t0 + 1000, 1, 4e5, 0)
    ]
    const r = foldSession(events)
    assertEq('seedC.seededWithoutMarker', r.seededWithoutMarker, true)
    const u = queryUsage([r], { range: 'custom', from: t0 - DAY, to: t0 + DAY }, {})
    assertEq('seedC.inputTokens', u.totals.inputTokens, 13e5) // pending：全部折叠（9e5+4e5）
  }
  // ---- 用例 C2：isSeeded 后标记迟到 → 标记之后的正常折叠 ----
  {
    const events = [
      { type: 'session', time: t0 - 5000, data: { id: 'lateMark', isSeeded: true } },
      { type: 'user/message', time: t0 - 4000, seq: 1, data: { source: { kind: 'user' } } },
      mkMsg('p5', t0 - 3000, 0, 8e5, 0, 2),         // seq 2：种子
      { type: 'session/end-seed', time: t0 - 1000, seq: 3, data: { inherited: true } },
      { type: 'user/message', time: t0, seq: 4, data: { source: { kind: 'user' } } },
      mkMsg('c5', t0 + 1000, 1, 2e5, 0, 5)          // seq 5
    ]
    const r = foldSession(events)
    assertEq('seedC2.seededWithoutMarker', r.seededWithoutMarker, false)
    assertEq('seedC2.skipCount', r.skippedSeedEvents, 2) // user(1) + p5(2)
    const u = queryUsage([r], { range: 'custom', from: t0 - DAY, to: t0 + DAY }, {})
    assertEq('seedC2.inputTokens', u.totals.inputTokens, 2e5)
  }
  // ---- 用例 D：usage 重放去重（同一消息出现两次只计一次）----
  {
    const dup = mkMsg('r1', t0, 0, 2.5e6, 0)
    const r = foldSession([
      { type: 'user/message', time: t0 - 1000, data: { source: { kind: 'user' } } },
      dup,
      // 持久层重放：同 id 同时间同 token，仅 seq 缺失（老日志形态）
      mkMsg('r1', t0, 0, 2.5e6, 0),
      // 不同消息相同 token：不得被误伤
      mkMsg('r2', t0 + 1000, 1, 2.5e6, 0)
    ])
    const u = queryUsage([r], { range: 'custom', from: t0 - DAY, to: t0 + DAY }, {})
    assertEq('dedup.inputTokens', u.totals.inputTokens, 5e6) // 2.5M + 2.5M，重放不计
    assertEq('dedup.assistantMessages', u.totals.assistantMessages, 2) // 重放整条事件被跳过，计数也正确地不重复
    // 增量路径（事件流逐条 foldAppend）与整段折叠一致
    const inc = emptyRollup()
    for (const ev of [
      { type: 'user/message', time: t0 - 1000, data: { source: { kind: 'user' } } },
      mkMsg('r1', t0, 0, 2.5e6, 0),
      mkMsg('r1', t0, 0, 2.5e6, 0),
      mkMsg('r2', t0 + 1000, 1, 2.5e6, 0)
    ]) foldAppend(inc, ev)
    const u2 = queryUsage([inc], { range: 'custom', from: t0 - DAY, to: t0 + DAY }, {})
    assertEq('dedup.appendEqualsFold', u2.totals.inputTokens, 5e6)
  }
  // ---- 用例 E：无 id 无 seq 的消息不因去重丢失（签名退化为 time+token）----
  {
    const anon = { type: 'assistant/message', time: t0 + 5000, data: { turn: 0, step: 0, usage: { inputTokens: 1e5, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, message: { source: { model: 'gpt-5' } } } }
    const r = foldSession([anon, Object.assign({}, anon)])
    const u = queryUsage([r], { range: 'custom', from: t0 - DAY, to: t0 + DAY }, {})
    // 相同时间+token 的匿名消息视为重放，只计一次（保守正确：宁可少计不可双计）
    assertEq('dedup.anonInput', u.totals.inputTokens, 1e5)
  }
  // Delayed marker after a full-fold checkpoint, and a fork-of-fork marker
  // following already streamed messages, must both agree with a fresh refold.
  // Include a disk JSON round-trip because the host resumes cached rollups.
  {
    const header = { type: 'session', time: t0 - 6000, seq: 0, data: { id: 'late-seed', isSeeded: true } }
    const inherited = mkMsg('inherited', t0 - 5000, 0, 200, 0, 1)
    const mark = (seq, at) => ({ type: 'session/end-seed', time: at, seq, data: { inherited: true } })
    const own = mkMsg('own', t0 - 2000, 1, 10, 0, 3)
    const late = [header, inherited, mark(2, t0 - 3000), own]
    const full = foldSession(late)
    const truncated = foldSession(late.slice(0, 2))
    const continued = deserializeRollup(JSON.parse(JSON.stringify(serializeRollup(truncated))))
    for (const ev of late.slice(2)) foldAppend(continued, ev)
    const stream = emptyRollup()
    for (const ev of late) foldAppend(stream, ev)
    const win = { range: 'custom', from: t0 - DAY, to: t0 + DAY }
    const tok = (r) => queryUsage([r], win, {}).totals.inputTokens
    assertEq('seedLate.fixture', tok(full), 10)
    assertEq('seedLate.resumed', tok(continued), tok(full))
    assertEq('seedLate.stream', tok(stream), tok(full))
    const twice = [header, inherited, mark(2, t0 - 4000), own, mark(4, t0 - 1000), mkMsg('child', t0 + 1000, 2, 7, 0, 5)]
    const twiceFull = foldSession(twice)
    const twiceStream = emptyRollup()
    for (const ev of twice) foldAppend(twiceStream, ev)
    assertEq('seedTwice.fixture', tok(twiceFull), 7)
    assertEq('seedTwice.stream', tok(twiceStream), tok(twiceFull))
    // Every possible disk checkpoint must resume identically, including a
    // provisional first marker, a second marker and a legacy count header.
    const legacy = [{ type: 'session', time: t0 - 5000, data: { seedLength: 2 } }, inherited,
      mkMsg('legacy-parent', t0 - 3000, 0, 13, 0), own]
    for (const [label, series] of [['late', late], ['twice', twice], ['legacy', legacy]]) {
      const expected = foldSession(series)
      for (let split = 0; split <= series.length; split++) {
        const cached = deserializeRollup(JSON.parse(JSON.stringify(serializeRollup(foldSession(series.slice(0, split))))))
        for (const ev of series.slice(split)) foldAppend(cached, ev)
        assertEq('seedCheckpoints.' + label + '.' + split + '.tokens', tok(cached), tok(expected))
        assertEq('seedCheckpoints.' + label + '.' + split + '.skipped', cached.skippedSeedEvents, expected.skippedSeedEvents)
        assertEq('seedCheckpoints.' + label + '.' + split + '.marker', cached.seededWithoutMarker, expected.seededWithoutMarker)
      }
    }
  }
  console.log('  fork-seed 切断 + usage 去重 OK (A/A2/B/C/C2/D/E + all checkpoint splits)')
}

console.log('\n[6] 日期后缀取价')
{
  // 日期后缀取价：gemini-3-pro-002 / qwen3.8-flash-20260101 剥后缀命中基础型号
  const dated = priceFor('gemini-3-pro-002')
  const base = priceFor('gemini-3-pro')
  if (!base) throw new Error('pricing CSV lacks gemini-3-pro baseline for suffix test')
  if (!dated || dated.matched !== 'gemini-3-pro') throw new Error('dated suffix not stripped: ' + JSON.stringify(dated))
  assertEq('datedSuffix.p0', dated.p[0], base.p[0], 1e-9)
  const cn = priceFor('Qwen3.8-Flash-20260101')
  if (!cn || cn.matched !== 'qwen3.8-flash') throw new Error('cased dated suffix failed: ' + JSON.stringify(cn))
  // 命中不了的剥后缀 id 仍是 null（不猜测）
  assertEq('datedSuffix.absent', priceFor('made-up-model-20260101'), null)
  assertEq('datedSuffix.absentBase', priceFor('some-model-123456'), null)
  console.log('  日期后缀取价 OK')
}

console.log('\n[7] pruneRollup（evts 修剪）与序列化往返')
{
  const bj = (d, h, m) => Date.UTC(2026, 8, d, h - 8, m || 0)
  const t0 = bj(14, 10)
  const events = [
    { type: 'user/message', time: t0, data: { source: { kind: 'user' } } },
    { type: 'step/start', time: t0 + 1, data: { turn: 0, step: 0 } },
    { type: 'assistant/chunk', time: t0 + 2000, data: { turn: 0, step: 0, chunk: { type: 'text-delta', index: 0, text: 'x' } } },
    { type: 'assistant/chunk', time: t0 + 3000, data: { turn: 0, step: 0, chunk: { type: 'finish', reason: 'stop' } } },
    { type: 'assistant/message', time: t0 + 3000, data: { turn: 0, step: 0, usage: { inputTokens: 1e5, outputTokens: 2e5, cacheReadTokens: 0, cacheWriteTokens: 0 }, message: { source: { model: 'gpt-5' } } } },
    { type: 'tool/call', time: t0 + 4000, data: { callId: 'c1' } },
    { type: 'tool/result', time: t0 + 5000, data: {} }
  ]
  const r = foldSession(events)
  const beforeTypes = new Set()
  for (const b of r.buckets.values()) for (const e of b.evts) beforeTypes.add(e[1])
  if (!beforeTypes.has(6) || !beforeTypes.has(3)) throw new Error('fixture lacks generation/tool events')
  // 修剪 30 天后的桶：type 3-6 明细丢弃，token/成本聚合不动
  pruneRollup(r, t0 + 31 * DAY)
  for (const b of r.buckets.values()) {
    for (const e of b.evts) {
      if (e[1] >= 3) throw new Error('prune left stale detail type ' + e[1])
    }
  }
  const u = queryUsage([r], { range: 'custom', from: t0 - DAY, to: t0 + DAY }, {})
  assertEq('prune.tokensSurvive', u.totals.inputTokens, 1e5)
  assertEq('prune.assistantMessages', u.totals.assistantMessages, 1)
  // 近期桶不动：cutoff 之前的桶保留全部明细
  const r2 = foldSession(events)
  pruneRollup(r2, t0 - DAY)
  const types2 = new Set()
  for (const b of r2.buckets.values()) for (const e of b.evts) types2.add(e[1])
  if (!types2.has(6)) throw new Error('prune dropped recent generation events')
  console.log('  pruneRollup OK (stale detail dropped, aggregates survive, recent intact)')

  // ---- 序列化往返（审计 F5 / F26）----
  // 真实故障路径：日志被崩溃截断在某个 generation 中间 → 跨启动命中磁盘缓存
  // → 之后才收到闭合事件。缓存若不带折叠状态（_openSteps 等），closeStep 会因
  // 找不到 step 直接 return 0，静默丢掉 activeMs 与延迟样本。这里断言「重启后
  // 继续折叠」与「一口气折叠」得到相同结果。
  {
    const trunc = [
      { type: 'user/message', time: t0, data: { source: { kind: 'user' } } },
      { type: 'step/start', time: t0 + 1, data: { turn: 0, step: 0 } },
      { type: 'assistant/chunk', time: t0 + 2000, data: { turn: 0, step: 0, chunk: { type: 'text-delta', index: 0, text: 'x' } } }
    ]
    const rest = [
      { type: 'assistant/chunk', time: t0 + 5000, data: { turn: 0, step: 0, chunk: { type: 'finish', reason: 'stop' } } },
      { type: 'assistant/message', time: t0 + 5001, data: { turn: 0, step: 0, usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 }, message: { source: { model: 'gpt-5' } } } }
    ]
    const continuous = foldSession(trunc.concat(rest))
    // 磁盘缓存就是 JSON 文件：必须经过真实的 JSON 往返
    const resumed = deserializeRollup(JSON.parse(JSON.stringify(serializeRollup(foldSession(trunc)))))
    for (const ev of rest) foldAppend(resumed, ev)

    const win = { range: 'custom', from: t0 - DAY, to: t0 + DAY }
    const a = queryUsage([continuous], win, {})
    const b = queryUsage([resumed], win, {})
    // 夹具本身必须产生非零 activeMs，否则「两边都是 0」也会通过比较
    if (!(a.totals.activeMs > 0)) throw new Error('round-trip fixture produced no activeMs')
    assertEq('roundTrip.activeMs', b.totals.activeMs, a.totals.activeMs)
    assertEq('roundTrip.inputTokens', b.totals.inputTokens, a.totals.inputTokens)
    assertEq('roundTrip.outputTokens', b.totals.outputTokens, a.totals.outputTokens)
    assertEq('roundTrip.assistantMessages', b.totals.assistantMessages, a.totals.assistantMessages)
    assertEq('roundTrip.totalMs', b.totals.totalMs, a.totals.totalMs)
    // 折叠状态确实进了 wire（旧缓存格式没有这些字段）
    const wire = JSON.parse(JSON.stringify(serializeRollup(continuous)))
    if (!Array.isArray(wire.openSteps)) throw new Error('serialized rollup lacks openSteps')
    if (!('lastMsgT' in wire) || !('lastUserT' in wire) || !('lastClosed' in wire)) {
      throw new Error('serialized rollup lacks fold state (lastMsgT/lastUserT/lastClosed)')
    }
    // 截断点必须真的留下未闭合的 generation —— 否则上面的 activeMs 比较会退化成
    // 「两边都没东西」，测不到 F5。
    const truncWire = serializeRollup(foldSession(trunc))
    if (!truncWire.openSteps.some((e) => Array.isArray(e[2]))) {
      throw new Error('truncation fixture did not leave an open generation to resume')
    }
    console.log('  serialize/deserialize round-trip OK (resumed fold matches continuous fold)')
  }
}

console.log('\nall checks passed ✔')
