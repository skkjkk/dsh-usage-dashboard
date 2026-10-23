// dsh-usage-dashboard core — pure aggregation engine (no ctx, no IO, no DOM).
//
// Architecture (v0.2 performance pass):
//   1. foldSession(events) materializes ONE compact per-session rollup:
//      sparse hourly buckets (tokens/cost per model, message counts,
//      durations), model metadata and the session time span. All events are
//      folded exactly once per session revision; the result is cached by the
//      host layer keyed on the persistence revision token.
//   2. queryUsage / queryDetail / queryCalendar answer ANY time window,
//      granularity and model/project filter purely in memory from the
//      rollups — no disk reads after the first fold. Hourly buckets are
//      up-rolled to day/week on demand; heatmaps are re-derived from buckets
//      per query so window filters stay correct.
//
// All functions are pure: deterministic input → deterministic output.

// 定价表：由 scripts/regenerate.cjs 从 pricing/vibe-usage-model-pricing.csv 生成（USD × 7 → ¥/M tokens），见 ./pricing.js
import { PRICES, VENDORS, CACHE_PRICE_UNKNOWN, CACHE_WRITE_PRICES } from './pricing.js'
import { BusinessException } from './errors.js'

const hasOwn = (table, key) => Object.prototype.hasOwnProperty.call(table, key)

// ---- named constants (replace scattered magic numbers) ----
const HOUR = 3600000
const DAY = 86400000
const WEEK = 7 * DAY
const BJ_OFFSET = 8 * HOUR
const INTER_MSG_GAP_MS = 600000 // ≤ 10 min inter-message gap
const MAX_SERIES_BUCKETS = 50000
const BUCKET_MSG_TYPES = 5 // [user, injected, assistant, tool_call, tool_result]
const EVT_FIELD_LENGTH = 15
// per-model aggregate indices
const PER_INPUT = 0
const PER_OUTPUT = 1
const PER_CACHE = 2
const PER_COST_IN = 3
const PER_COST_OUT = 4
const PER_COST_CACHE = 5
const PER_CALLS = 6
const PER_RESP_MS_SUM = 7
const PER_MATCHED = 8
const PER_CACHE_READ = 9
const PER_LATENCY_BINS = 10
const PER_BILLED_INPUT_TOTAL = 11
const PER_OBSERVED_BILLED = 12
const PER_OBSERVED_INPUT = 13
// calls whose generation interval was actually measured (a closed step/chunk
// interval). avgResponseMs divides by THIS, not by all calls — otherwise
// un-timed calls silently dilute the average toward zero.
const PER_TIMED_CALLS = 14
// per-bucket msg-count indices
const MSG_USER = 0
const MSG_INJECTED = 1
const MSG_ASSISTANT = 2
const MSG_TOOL_CALL = 3
const MSG_TOOL_RESULT = 4
const EVT_IDX_T = 0
const EVT_IDX_TYPE = 1
const EVT_IDX_MODEL = 2
const EVT_IDX_IN = 3
const EVT_IDX_OUT = 4
const EVT_IDX_CACHE = 5
const EVT_IDX_COST_IN = 6
const EVT_IDX_COST_OUT = 7
const EVT_IDX_COST_CACHE = 8
const EVT_IDX_DUR_UA = 9
const EVT_IDX_ACT_MS = 10
const EVT_IDX_END_T = 11
const EVT_IDX_CACHE_READ = 12
const EVT_IDX_CACHE_KNOWN = 13
const EVT_IDX_LATENCY_KNOWN = 14

// ---- 大小写不敏感的定价兜底索引 ----
// CSV 规范名全是小写（qwen3.8-flash），但事件里的 model id 来自 provider 目录，
// 大小写不受约束：qoder provider 报的是 Qwen3.8-Flash / MiniMax-M3。此前只做
// 精确匹配，这类 id 在表里明明有价却按「未匹配」计 ¥0（静默漏计）。除精确匹配外
// 再按小写形式兜底一次；若某个小写形式对应多个规范名（歧义），该形式不进入兜底
// 索引（精确名仍可命中），避免把不同型号的价格张冠李戴。
function buildLowerIndex(table) {
  const idx = new Map()
  const ambiguous = new Set()
  for (const key of Object.keys(table)) {
    const lc = key.toLowerCase()
    if (idx.has(lc)) { ambiguous.add(lc); continue }
    idx.set(lc, key)
  }
  for (const lc of ambiguous) idx.delete(lc)
  return idx
}

const PRICES_LC = buildLowerIndex(PRICES)
const VENDORS_LC = buildLowerIndex(VENDORS)
const CACHE_WRITE_LC = buildLowerIndex(CACHE_WRITE_PRICES)

// 长上下文阶梯价：qwen3-coder / doubao-seed-pro / gemini-* 等系列超出阈值后换档计价，
// 但 CSV 只给基础档，事件也带不出 prompt 长度分布——按基础档计价会低估大上下文调用，
// 按换档计价会高估小请求。**当前结论：不换档**，价格一律取 CSV 基础档，系列归一交给
// priceFor 的日期后缀剥离。
// 阶梯计价尚未实现，且无法在现有事件结构上实现（缺 prompt 长度分布）：要接入必须先在
// 折叠阶段记录 usage 级长度分档，届时把分档价表加在这里。此前这里有一个从未被引用的
// LONG_CONTEXT_MODELS 正则（审计 F25 的死代码），已删除——留一个死常量比留一段说明更糟，
// 它会让人误以为阶梯计价已经生效。

// 表内查找：精确优先，其次大小写不敏感兜底。返回规范名（表里的 key）或 null。
// id 一律先 String() 归一：mergeModel 的键来自事件字段，可能不是字符串
// （旧日志 / 测试注入的数字或对象），直接 toLowerCase 会抛 TypeError。
function tableKey(table, index, id) {
  const key = typeof id === 'string' ? id : String(id == null ? '' : id)
  if (hasOwn(table, key)) return key
  const canon = index.get(key.toLowerCase())
  return canon !== undefined && hasOwn(table, canon) ? canon : null
}

// 市场/区域挂牌后缀白名单：同一模型在不同市场的别名，价格按基础型号计。
// 只列真实存在的市场标签——`-lite` / `-plus` / `-luna` / `-pro` / `-flash` 等是
// 模型名本身，绝不能进这个表（否则 gpt-5-pro 会被错按 gpt-5 计价）。
const MARKET_SUFFIXES = ['-sg', '-cn', '-us', '-eu', '-jp', '-hk', '-tw', '-kr', '-global', '-intl', '-oversea']

function stripProviderScope(id) {
  let s = id
  // provider:model（global:gpt-6-luna、cn:hy4-preview）
  const colon = s.indexOf(':')
  if (colon > 0 && colon < s.length - 1) s = s.slice(colon + 1)
  // provider/model（deepseek-ai/DeepSeek-V4-Flash-0731）
  const slash = s.lastIndexOf('/')
  if (slash >= 0 && slash < s.length - 1) s = s.slice(slash + 1)
  return s
}

function stripMarketSuffix(id) {
  const lower = id.toLowerCase()
  for (const suf of MARKET_SUFFIXES) {
    if (lower.endsWith(suf) && id.length > suf.length) return id.slice(0, -suf.length)
  }
  return id
}

// 把 provider 作用域与市场后缀剥掉，产出按优先级排列的候选名。
// 只产出候选；是否计价仍由调用方按「必须精确命中」决定——绝不猜测。
// 例：global:deepseek-v4.1-flash-sg → [原样, deepseek-v4.1-flash-sg,
//     global:deepseek-v4.1-flash, deepseek-v4.1-flash]
function modelIdCandidates(id) {
  const out = []
  const push = (s) => { if (s && out.indexOf(s) === -1) out.push(s) }
  push(id)
  const scoped = stripProviderScope(id)
  push(scoped)
  for (const c of [id, scoped]) push(stripMarketSuffix(c))
  for (const c of out.slice()) push(stripProviderScope(c))
  return out
}

// 单个候选名的取价链：精确（大小写不敏感）→ 剥 -free → 剥 2-8 位日期/批次后缀。
// 任一步骤剥出的名字必须精确命中才计价。
function priceForExact(id) {
  const exact = tableKey(PRICES, PRICES_LC, id)
  if (exact !== null) return exact
  const stripped = id.replace(/-free$/i, '')
  if (stripped !== id) {
    const viaStripped = tableKey(PRICES, PRICES_LC, stripped)
    if (viaStripped !== null) return viaStripped
  }
  // 日期/批次后缀剥离：provider 报的 gemini-3-pro-002、qwen3.8-flash-20260101
  // 等（2-8 位纯数字后缀）CSV 里没有，但对应基础型号有价。仅在剥出的基础名
  // 确实命中时才计价——命中不了的 id 仍返回 null（显示未匹配），绝不猜测。
  const dated = id.replace(/-\d{2,8}$/, '')
  if (dated !== id) {
    const viaDated = tableKey(PRICES, PRICES_LC, dated)
    if (viaDated !== null) return viaDated
  }
  return null
}

// 缓存**写入**价（¥/M）：官方把缓存写入单列成一档的模型（CSV 第 6 列）才有独立价，
// 其余沿用历史口径「按基础输入价计费」。注意「表里没有」≠「免费」。
// 返回 null 表示没有独立价（调用方回退到输入价）。
function cacheWritePriceFor(matchedId) {
  const key = tableKey(CACHE_WRITE_PRICES, CACHE_WRITE_LC, matchedId)
  return key === null ? null : CACHE_WRITE_PRICES[key]
}

// 模型 → 定价；未匹配返回 null（不计费）。
// 依次尝试 modelIdCandidates 的每个候选（原样 → 剥 provider 作用域 → 剥市场后缀）。
// `cacheUnknown` 表示该模型在 CSV 里没有缓存读取价（第 5 列为空）：PRICES 里仍是 0
// 参与计费，但调用方必须能把它与「官方价确实是 ¥0」区分开（审计 F23）。
// `cacheWrite` 是缓存写入价（¥/M）：CSV 第 6 列有值时用它，否则为 null（调用方按输入价计）。
export function priceFor(model) {
  const id = String(model || '')
  if (!id) return null
  for (const cand of modelIdCandidates(id)) {
    const hit = priceForExact(cand)
    if (hit !== null) {
      return {
        matched: hit,
        p: PRICES[hit],
        cacheUnknown: CACHE_PRICE_UNKNOWN.has(hit),
        cacheWrite: cacheWritePriceFor(hit)
      }
    }
  }
  return null
}

// ---------- DeepSeek 峰谷定价 ----------
// 官方现行模型名只有两个，且都不带版本后缀：
//   deepseek-flash   → DeepSeek-V4.1-Flash（原生多模态，2026-09-10 发布）
//   deepseek-v4-pro  → DeepSeek-V4-Pro-0813
// 旧名 deepseek-v4-flash / deepseek-v4-flash-vision-exp 已下线，但仍被路由到
// V4.1 Flash 并按 Flash 单价计费；deepseek-v4-pro 自 2026-09-14 12:00（北京时间）
// 起同样路由到 V4.1 Flash 并按 Flash 计费。第三方转售商的 provider 前缀
// （deepseek-ai/…、deepseek/…）与日期后缀（-0731/-0813/-latest）在解析时剥离。
//
// 官方口径（UTC+8）：高峰时段 = 周一至周五 9:00-12:00 与 14:00-18:00，其余（含周末）
// 为空闲时段；空闲价格为高峰时段的一半（元/百万 tokens）。生效前的事件按 CSV 静态价计。
const DS_PEAK_SINCE = Date.UTC(2026, 7, 16, 16) // 2026-08-16T16:00Z = 08-17 00:00 +08:00
const DS_FLASH_V41_SINCE = Date.UTC(2026, 8, 10, 4) // 2026-09-09T04:00Z = 09-10 12:00 +08:00（V4.1 Flash 新价）
const DS_PRO_ROUTE_SINCE = Date.UTC(2026, 8, 14, 4) // 2026-09-13T04:00Z = 09-14 12:00 +08:00（Pro 路由到 Flash）

const DS_FLASH = 'deepseek-flash'
const DS_PRO = 'deepseek-v4-pro'

// 规范名 → 价目。V4.1 Flash 新价自 2026-09-10 12:00 起生效（旧名 v4-flash /
// v4-flash-vision-exp 同样按此价）；V4 Pro 在 2026-09-14 12:00 路由前价格始终不变
// （官方原话「V4 Pro 服务期间价格保持不变」），路由后按 V4.1 Flash 单价计费。
const DS_PEAK = {
  [DS_FLASH]: {
    legacy: { in: [1.5, 3.0], out: [4.5, 9.0], cache: [0.05, 0.10] },
    v41: { in: [1.0, 2.0], out: [4.0, 8.0], cache: [0.02, 0.04] }
  },
  [DS_PRO]: {
    legacy: { in: [4.5, 9.0], out: [13.5, 27.0], cache: [0.15, 0.30] }
  }
}

// 规范名 → CSV 中的历史模型名（仅在峰谷价生效前回退使用）
const DS_CSV_LEGACY = { [DS_FLASH]: 'deepseek-v4-flash', [DS_PRO]: 'deepseek-v4-pro' }

// 任意模型名 → 规范 DeepSeek 名（非 DeepSeek V4 两型号返回 null）。
// 剥离 provider 前缀与 -free/-latest/日期后缀后**必须精确命中已知别名**，
// 因此第三方转售商的变体名（deepseek-ai/DeepSeek-V4-Flash-0731 等）能命中同一价目。
// 绝不能用前缀正则：`deepseek-v4-prototype` / `deepseek-flash-bogus` 会被前缀匹配
// 错按现行峰谷价计费（priceFor 对它们返回 null，两边必须一致地「未匹配」）。
const DS_FLASH_ALIASES = new Set([
  DS_FLASH, 'deepseek-v4-flash', 'deepseek-v4.1-flash', 'deepseek-v4-flash-vision-exp'
])
const DS_PRO_ALIASES = new Set([DS_PRO, 'deepseek-pro'])

export function resolveDSModel(model) {
  const raw = String(model || '').toLowerCase()
  if (!raw) return null
  // 与 priceFor 共用同一套候选归一（provider 作用域 / 市场后缀 / -free / -latest），
  // 因此 global:deepseek-v4.1-flash、deepseek-ai/DeepSeek-V4-Flash-0731 等
  // 转售商与多市场变体名都能命中同一价目。
  for (const cand of modelIdCandidates(raw)) {
    const base = cand.replace(/-(?:free|latest)$/, '').replace(/-\d{2,8}$/, '')
    if (DS_FLASH_ALIASES.has(base)) return DS_FLASH
    if (DS_PRO_ALIASES.has(base)) return DS_PRO
  }
  return null
}

// 北京时间（UTC+8）小时数 0-23
export function bjHour(t) {
  return new Date(t + BJ_OFFSET).getUTCHours()
}

// t 是否处于高峰时段（工作日 9:00-12:00、14:00-18:00，北京时间）
export function isDSPeak(t) {
  const bj = new Date(t + BJ_OFFSET)
  const day = bj.getUTCDay()
  if (day === 0 || day === 6) return false
  const h = bj.getUTCHours()
  return (h >= 9 && h < 12) || (h >= 14 && h < 18)
}

// 按事件时间取价：DeepSeek 两个现行型号按峰谷价计费（V4.1 Flash 新价自
// 2026-09-10 12:00 北京时间起；V4 Pro 自 2026-09-14 12:00 起路由到 Flash 并按 Flash 计费）；
// 其余模型与更早的事件一律使用静态价（CSV）。返回 { matched, p, peak?, off?, ds? }。
export function priceForAt(model, t) {
  const id = String(model || '')
  if (!id) return null
  const dsKey = resolveDSModel(id)
  if (dsKey && typeof t === 'number' && t >= DS_PEAK_SINCE) {
    // Pro 在路由生效前仍按自己的价目；路由后与所有 flash 名一样按 V4.1 Flash 计费
    const era = dsKey === DS_PRO
      ? (t >= DS_PRO_ROUTE_SINCE ? 'v41' : 'legacy')
      : (t >= DS_FLASH_V41_SINCE ? 'v41' : 'legacy')
    const rateKey = DS_PEAK[dsKey][era] ? dsKey : DS_FLASH
    const ds = DS_PEAK[rateKey][era]
    const pk = isDSPeak(t) ? 1 : 0
    return {
      matched: id,
      p: [ds.in[pk], ds.out[pk], ds.cache[pk]],
      peak: [ds.in[1], ds.out[1], ds.cache[1]],
      off: [ds.in[0], ds.out[0], ds.cache[0]],
      ds: true,
      cacheUnknown: false,
      // DeepSeek 两个型号没有独立的缓存写入价 → 沿用「按输入价计」的历史口径
      cacheWrite: null
    }
  }
  // 峰谷价生效前：回退到该型号对应的历史 CSV 行（保证旧事件不被新价重算）
  if (dsKey) {
    const legacyId = DS_CSV_LEGACY[dsKey]
    if (hasOwn(PRICES, legacyId)) {
      return {
        matched: legacyId,
        p: PRICES[legacyId],
        cacheUnknown: CACHE_PRICE_UNKNOWN.has(legacyId),
        cacheWrite: cacheWritePriceFor(legacyId)
      }
    }
  }
  return priceFor(id)
}

// 事件字段 → 非负有限数。契约（bench [0m] 钉住，审计 F29）：
//   数字且 > 0 → 原值；0 / 负数 / NaN / ±Infinity / 字符串 / null / undefined → 0。
// 负数归 0 是刻意的：token 计数为负只可能来自损坏日志，累加进去会污染总量与成本；
// 归 0 后该事件仍按 (id|seq, time, route) 参与去重，因此不会误吞真实用量。
// 注意 usageSignature 也用 num()：缺失字段与显式 0 折叠为同一签名是有意为之（两者都
// 表示「无 token」），审计 F11 提出的「签名区分缺失与显式 0」会改变已持久化缓存里的
// 签名语义、直接损伤重放去重的成本准确性，已明确拒绝。
export function num(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0
}

// Response-latency histogram
const LATENCY_BIN_UPPER = [250, 500, 1000, 2000, 3000, 5000, 8000, 12000, 20000, 30000, 60000, 120000, 300000, 600000, 1800000, 3600000]
function newLatencyBins() { return new Array(LATENCY_BIN_UPPER.length + 1).fill(0) }
function latencyBin(ms) {
  for (let i = 0; i < LATENCY_BIN_UPPER.length; i++) {
    if (ms <= LATENCY_BIN_UPPER[i]) return i
  }
  return LATENCY_BIN_UPPER.length
}
function mergeLatencyBins(target, source) {
  if (!source) return
  for (let i = 0; i < target.length; i++) target[i] += source[i] || 0
}
function quantileFromBins(bins, q) {
  if (!bins) return null
  const total = bins.reduce((sum, n) => sum + (Number(n) || 0), 0)
  if (!(total > 0)) return null
  const wanted = Math.max(1, Math.ceil(total * q))
  let seen = 0
  for (let i = 0; i < bins.length; i++) {
    seen += Number(bins[i]) || 0
    if (seen >= wanted) return LATENCY_BIN_UPPER[Math.min(i, LATENCY_BIN_UPPER.length - 1)]
  }
  return LATENCY_BIN_UPPER[LATENCY_BIN_UPPER.length - 1]
}
function cacheRate(read, observed) {
  return observed > 0 ? read / observed * 100 : null
}
function cacheCoverage(observed, billed) {
  return billed > 0 ? observed / billed * 100 : 0
}
function pad2(n) { return n < 10 ? '0' + n : String(n) }

// All dashboard buckets use the fixed UTC+8 business timezone. Bucket keys are
// still absolute timestamps: a Beijing midnight is represented by its UTC time.
function bjDate(t) { return new Date(t + BJ_OFFSET) }

// Date.UTC(year, …) 把 0–99 年**映射成 1900+年**（ECMA-262 的遗留行为，Date 构造器同理）：
// 一个 `from` 落在公元 1–99 年的 custom 窗口会被静默截到 1901 年，桶键全错却不报错
// （审计遗留项 F1 / AGENTS tripwire）。年份 ≥ 100 走 Date.UTC 快路径——hourOf 在折叠
// 每个事件时都会被调用，热路径不能为每次取桶多付一次对象分配；更早（含负数）年份才用
// setUTCFullYear 显式构造（Date 支持 -271821..275760 年，构造出来的键是正确的）。
function utcKey(y, m, d, h) {
  if (y >= 100) return Date.UTC(y, m, d, h || 0)
  const dt = new Date(0)
  dt.setUTCFullYear(y, m, d)
  dt.setUTCHours(h || 0, 0, 0, 0)
  return dt.getTime()
}

function bjDayStart(t) {
  const d = bjDate(t)
  return utcKey(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - BJ_OFFSET
}
function bjSundayStart(t) {
  const d = bjDate(t)
  return bjDayStart(t) - d.getUTCDay() * DAY
}
export function mondayOf(t) {
  const d = bjDate(t)
  const day = (d.getUTCDay() + 6) % 7
  return utcKey(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day) - BJ_OFFSET
}
export function cellOf(t) {
  const d = bjDate(t)
  return d.getUTCDay() * 24 + d.getUTCHours()
}
function weekLabel(monday) {
  const s = bjDate(monday)
  const e = bjDate(monday + 6 * DAY)
  return (s.getUTCMonth() + 1) + '/' + s.getUTCDate() + '-' + (e.getUTCMonth() + 1) + '/' + e.getUTCDate()
}
export function hourOf(t) {
  const d = bjDate(t)
  return utcKey(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours()) - BJ_OFFSET
}
export function rangeBounds(req) {
  const input = req || {}
  const now = typeof input.now === 'number' && Number.isFinite(input.now) ? input.now : Date.now()
  if (!input.range) return [0, now]
  const sod = bjDayStart(now)
  switch (input.range) {
    case 'today': return [sod, now]
    case '24h': return [now - DAY, now]
    case '7d': return [now - 7 * DAY, now]
    case '30d': return [now - 30 * DAY, now]
    case '90d': return [now - 90 * DAY, now]
    case 'custom': {
      const from = typeof input.from === 'number' && Number.isFinite(input.from) ? input.from : 0
      const to = typeof input.to === 'number' && Number.isFinite(input.to) ? input.to : now
      return from <= to ? [from, to] : [to, from]
    }
    default: return [0, now]
  }
}
export function prevWindow(range, lo, hi) {
  if (range === 'today') return [lo - DAY, lo - 1]
  // Windows use inclusive event endpoints but a continuous duration of hi-lo;
  // keep the previous window adjacent without adding a phantom millisecond.
  const span = Math.max(0, hi - lo)
  return [lo - span, lo - 1]
}
export function pickGranularity(req, lo, hi) {
  if (req.range === 'today' || req.range === '24h') return 'hour'
  if (req.range === '7d' || req.range === '30d') return 'day'
  if (req.range === '90d') return 'week'
  const span = hi - lo
  if (span <= 48 * HOUR) return 'hour'
  if (span <= 62 * DAY) return 'day'
  return 'week'
}
export function bucketKey(t, gran) {
  if (gran === 'hour') return hourOf(t)
  if (gran === 'day') return bjDayStart(t)
  return mondayOf(t)
}
export function bucketLabel(key, gran) {
  const d = bjDate(key)
  if (gran === 'hour') return pad2(d.getUTCHours())
  if (gran === 'day') return (d.getUTCMonth() + 1) + '/' + d.getUTCDate()
  return weekLabel(key)
}
// Return all calendar buckets touched by [lo, hi]. Preset counts are a minimum:
// a rolling window whose lower edge is mid-bucket needs one extra leading bucket
// so its KPI data is still represented in the trend.
export function bucketSeries(lo, hi, gran, count) {
  const keys = []
  const step = gran === 'hour' ? HOUR : gran === 'day' ? DAY : WEEK
  const end = bucketKey(hi, gran)
  const naturalStart = end - step * (count - 1)
  let k = Number.isInteger(count) && count > 0
    ? Math.min(naturalStart, bucketKey(lo, gran))
    : bucketKey(lo, gran)
  while (k <= end) {
    if (keys.length >= MAX_SERIES_BUCKETS) {
      throw new RangeError('trend range exceeds ' + MAX_SERIES_BUCKETS + ' buckets')
    }
    keys.push(k)
    k += step
  }
  return keys
}

export function presetBucketCount(range, gran) {
  if (range === '24h' && gran === 'hour') return 24
  if (range === '7d' && gran === 'day') return 7
  if (range === '30d' && gran === 'day') return 30
  if (range === '90d' && gran === 'week') return 13
  return null
}

// ---------- fold: events → one session rollup ----------
// Bucket layout (sparse hourly):
//   per:    Map<model, [in, out, cache, costIn, costOut, costCache, calls, durUA]>
//   msg:    [user, injected, assistant, toolCalls, toolResults]
//   durGap: sum of ≤10min inter-message gaps starting in this hour (usage durMs)
//   first/last/hasMsg: bucket message span (trend totalMs / sessions)
//   evts:   lightweight per-event detail [t, type, model|null, in, out, cache,
//           costIn, costOut, costCache, durUA, actMs, endT, cacheRead] — used
//           to make window EDGE buckets exact (windows rarely align on the
//           hour). Non-edge buckets use the aggregates. type: 0 user, 1 injected,
//           2 assistant, 3 toolCall, 4 toolResult, 5 step/start, 6 generation.
//           On type-2 events actMs carries the model interval (or user→assistant
//           fallback) that fed per[].responseMsSum, so edge and aggregate
//           latency stats agree. Generation intervals live in type-6 events
//           (actMs + endT) and are the single source of activeMs.
//
// foldSession folds a FULL event list; foldAppend applies ONE new event to an
// existing rollup. The host keeps rollups live via DSH's "session/event"
// stream (foldAppend per event), so it never re-parses full session logs on
// refresh. The rollup carries internal state (_lastMsgT / _lastUserT /
// _openSteps) so appends bridge generation intervals across event batches.
// exactly like a full fold.

// Fork-seed handling: the LAST inherited marker owns the cut, even when a
// cached prefix is resumed later or a fork-of-fork carries multiple markers.
// Speculatively fold the suffix while counting its events. A later marker
// invalidates ALL speculative contributions since the preceding cut, so reset
// the aggregate and keep the stable diagnostics. No full log or second copy of
// every event is retained; the result stays equivalent to a fresh full fold.
function applySeedCut(r, ev) {
  const marker = ev.type === 'session/end-seed' && ev.data && ev.data.inherited === true
    && typeof ev.seq === 'number'
  if (r._seedCut === null) {
    const d = ev.data
    if (marker) {
      r._seedCut = { kind: 'pending', seq: ev.seq, seen: 0 }
      return true
    }
    if (ev.type === 'session' && d && typeof d.seedLength === 'number' && d.seedLength > 0) {
      r._seedCut = { kind: 'count', n: d.seedLength }
      return true
    }
    if (ev.type === 'session' && d && d.isSeeded === true) {
      r._seedCut = { kind: 'pending', seen: 0 }
      r.seededWithoutMarker = true
      return true
    }
    return ev.type === 'session/end-seed' && ev.data && ev.data.inherited === true
  }
  const cut = r._seedCut
  if (cut.kind === 'pending') {
    if (marker) {
      if (typeof cut.seq !== 'number' || ev.seq > cut.seq) {
        const skipped = r.skippedSeedEvents + cut.seen
        // This marker supersedes the previous cut; reset the speculative
        // suffix, preserving this rollup object's identity and metadata.
        const { id, cwd, title, projectTitle } = r
        Object.assign(r, emptyRollup(), { id, cwd, title, projectTitle })
        r._seedCut = { kind: 'pending', seq: ev.seq, seen: 0 }
        r.skippedSeedEvents = skipped
      }
      return true
    }
    if (ev.type === 'session/end-seed' && ev.data && ev.data.inherited === true) return true
    if (typeof cut.seq === 'number' && typeof ev.seq === 'number' && ev.seq <= cut.seq) {
      r.skippedSeedEvents += 1
      return true
    }
    cut.seen += 1
    return false
  }
  if (cut.kind === 'count') {
    if (r._seedSkip < cut.n) { r._seedSkip += 1; r.skippedSeedEvents += 1; return true }
    return false
  }
  return false
}

export function foldSession(events) {
  const r = emptyRollup()
  for (let i = 0; i < events.length; i++) foldAppend(r, events[i])
  return r
}

// usage 事件签名：消息身份 + 时间 + 路由 + 六元 token 值。持久层重放已 flush
// 的记录时签名完全一致；不同消息即使 token 相同也因消息 id/时间不同而区分。
function usageSig(ev) {
  const d = ev.data
  const msg = d.message
  const source = msg && msg.source
  const u = d.usage
  const id = (msg && msg.id) || (typeof ev.seq === 'number' ? 'seq:' + ev.seq : '')
  return (id || 'anon') + '|' + ev.time + '|' + (source && source.provider || '')
    + '|' + (source && source.model || '')
    + '|' + num(u.inputTokens) + '|' + num(u.outputTokens)
    + '|' + num(u.cacheReadTokens) + '|' + num(u.cacheWriteTokens)
    + '|' + num(u.reasoningTokens)
}

export function emptyRollup() {
  return {
    first: null,
    last: null,
    buckets: new Map(),
    modelMeta: new Map(),
    _lastMsgT: null,
    _lastUserT: null,
    _lastClosed: null,
    // turn:step → { start, generation | null, lastGenDur }
    // A generation starts at the first real assistant output chunk, not at
    // step/start (which includes queueing and TTFT). When a log carries no
    // chunks (DSH v2+ persistence drops them), the assistant message measures
    // from step/start instead; a chunk 'finish' parks its span in lastGenDur
    // so the message that follows reports the same exact interval.
    _openSteps: new Map(),
    // fork-seed 状态（见 applySeedCut）：pending{seq?,seen} 会在较晚的
    // inherited 标记出现时回滚 speculative suffix；legacy count 按位置跳过。
    _seedCut: null,
    _seedSkip: 0,
    // isSeeded 已声明但尚未出现 inherited 标记：暂以全量折叠值展示。
    // 标记若随后到达，撤销此前的种子用量并清除此状态。
    seededWithoutMarker: false,
    // usage 事件去重（v8）：DSH 持久层在写端崩溃/重试时可能把已 flush 的
    // 记录重放回日志；reader 不去重，fold 端按「消息身份 + 时间 + 路由 + 六元 token
    // 签名」跳过重复行（对齐外部 DSH 解析器的做法）。签名是完整拼接串（不是 hash），
    // 总量与事件数同阶且远小于 evts。
    // 注意：不要「按时间窗淘汰」这些签名，也不要让签名区分「字段缺失」与「显式 0」——
    // 前者会让淘汰后重放的旧记录再次计入，后者会让重放副本（字段缺失）与原记录
    // （显式 0）签名不同而双计。两者都会直接破坏成本准确性，收益只是几 MB 内存。
    _seenUsage: new Set(),
    // fold 端 seed 切断的派生量：被跳过的种子事件 token 已随主会话计过一次。
    // 报表展示用，不参与总额。
    skippedSeedEvents: 0
  }
}

// ---------- 磁盘缓存序列化契约 ----------
// 这两个函数是纯数据变换（无 IO / 无 ctx），放在引擎里以便 bench 直接做往返断言；
// 宿主只负责读写文件。任何折叠语义变化都必须同步 bump 宿主的 CACHE_FORMAT_VERSION。
export function serializeRollup(r) {
  const buckets = []
  for (const [hk, b] of r.buckets) {
    const per = []
    for (const [model, arr] of b.per) per.push([model, arr])
    buckets.push([hk, [per, b.msg, b.durGap, b.first, b.last, b.hasMsg ? 1 : 0, b.evts]])
  }
  // fold 状态随缓存持久化：_seenUsage 保证 foldAppend 续算去重一致；
  // _seedCut / _seedSkip 保留迟到标记与 legacy seedLength 的切断位置。
  // v13 起再带上 generation 折叠状态：此前 _openSteps/_lastClosed/_lastMsgT/_lastUserT
  // 不落盘，于是「日志被崩溃截断在某个 generation 中间 → 跨启动命中磁盘缓存 →
  // 之后才收到闭合事件」这条路径上 closeStep 会因 _openSteps 为空直接 return 0，
  // 静默丢掉该 generation 的 activeMs 与延迟样本，并少一个 durGap（审计 F5）。
  return {
    first: r.first, last: r.last, buckets, modelMeta: Array.from(r.modelMeta || []),
    seenUsage: Array.from(r._seenUsage || []),
    skippedSeedEvents: r.skippedSeedEvents || 0,
    seedCut: r._seedCut,
    seedSkip: r._seedSkip,
    seededWithoutMarker: r.seededWithoutMarker === true,
    // generation 里的 bucketEvts 是指向桶 evts 数组的活引用，只存 (t, hk, evtIdx)，
    // 反序列化时重新绑定到重建后的桶数组。
    openSteps: Array.from(r._openSteps || [], ([k, s]) => [
      k,
      s.start === undefined ? null : s.start,
      s.generation ? [s.generation.t, s.generation.hk, s.generation.evtIdx] : null,
      s.lastGenDur === undefined ? null : s.lastGenDur
    ]),
    lastClosed: r._lastClosed
      ? { dur: r._lastClosed.dur, endT: r._lastClosed.endT, claimed: !!r._lastClosed.claimed }
      : null,
    lastMsgT: r._lastMsgT === undefined ? null : r._lastMsgT,
    lastUserT: r._lastUserT === undefined ? null : r._lastUserT
  }
}

export function deserializeRollup(o) {
  const r = emptyRollup()
  r.first = o.first === null || typeof o.first === 'number' ? o.first : null
  r.last = o.last === null || typeof o.last === 'number' ? o.last : null
  for (const entry of o.buckets || []) {
    const hk = entry[0]
    const arr = entry[1]
    const per = new Map(arr[0])
    r.buckets.set(hk, { per, msg: arr[1], durGap: arr[2], first: arr[3], last: arr[4], hasMsg: !!arr[5], evts: arr[6] })
  }
  r.modelMeta = new Map(o.modelMeta || [])
  r._seenUsage = new Set(o.seenUsage || [])
  r.skippedSeedEvents = o.skippedSeedEvents || 0
  // Seed cut is resumable: a later inherited marker may invalidate every
  // event folded after the previous cut. Never default a new-format cache to
  // "no seed" when its parent-prefix is still incomplete.
  r._seedCut = o.seedCut && (o.seedCut.kind === 'pending' || o.seedCut.kind === 'count') ? o.seedCut : null
  r._seedSkip = typeof o.seedSkip === 'number' ? o.seedSkip : 0
  r.seededWithoutMarker = o.seededWithoutMarker === true
  // v13：恢复 generation 折叠状态，并把 bucketEvts 重新绑回对应桶的 evts 数组。
  r._openSteps = new Map()
  for (const e of o.openSteps || []) {
    if (!Array.isArray(e) || typeof e[0] !== 'string') continue
    let generation = null
    const g = e[2]
    if (Array.isArray(g) && typeof g[0] === 'number' && typeof g[1] === 'number') {
      const b = r.buckets.get(g[1])
      // 桶可能已被 pruneRollup 丢弃：此时无法恢复该 generation 的落点，
      // 退化为「无 generation」（与旧行为一致），而不是留一个悬空引用。
      if (b && Array.isArray(b.evts) && b.evts[g[2]] !== undefined) {
        generation = { t: g[0], hk: g[1], evtIdx: g[2], bucketEvts: b.evts }
      }
    }
    const step = { generation, start: typeof e[1] === 'number' ? e[1] : null }
    if (typeof e[3] === 'number') step.lastGenDur = e[3]
    r._openSteps.set(e[0], step)
  }
  r._lastClosed = o.lastClosed && typeof o.lastClosed === 'object' &&
    typeof o.lastClosed.dur === 'number' && typeof o.lastClosed.endT === 'number'
    ? { dur: o.lastClosed.dur, endT: o.lastClosed.endT, claimed: !!o.lastClosed.claimed }
    : null
  r._lastMsgT = typeof o.lastMsgT === 'number' ? o.lastMsgT : null
  r._lastUserT = typeof o.lastUserT === 'number' ? o.lastUserT : null
  return r
}

function bucketAt(r, t) {
  const hk = hourOf(t)
  let b = r.buckets.get(hk)
  if (!b) {
    b = { per: new Map(), msg: new Array(BUCKET_MSG_TYPES).fill(0), durGap: 0, first: 0, last: 0, hasMsg: false, evts: [] }
    r.buckets.set(hk, b)
  }
  return b
}

function stepKey(data) {
  return data && data.turn + ':' + data.step
}

function openGeneration(r, data, t) {
  const key = stepKey(data)
  if (key === undefined || key === 'undefined:undefined') return null
  let step = r._openSteps.get(key)
  if (!step) {
    step = { generation: null, start: null }
    r._openSteps.set(key, step)
  }
  if (!step.generation) {
    const b = bucketAt(r, t)
    const evt = new Array(EVT_FIELD_LENGTH).fill(0)
    evt[EVT_IDX_T] = t
    evt[EVT_IDX_TYPE] = 6
    b.evts.push(evt)
    step.generation = { t, hk: hourOf(t), evtIdx: b.evts.length - 1, bucketEvts: b.evts }
  }
  return step
}

function closeGeneration(step, end) {
  const gen = step && step.generation
  if (!gen) return
  if (typeof end === 'number' && end > gen.t) {
    gen.bucketEvts[gen.evtIdx][EVT_IDX_ACT_MS] = end - gen.t
    gen.bucketEvts[gen.evtIdx][EVT_IDX_END_T] = end
  }
  step.generation = null
}

// Close the step's generation interval and return its measured duration.
// Three callers, three roles:
//   'finish'  — a chunk finish closes the interval; the step record is KEPT
//               with lastGenDur so the later assistant/message sees the true
//               chunk span instead of falling back to a wider guess.
//   'message' — assistant/message completion: close an open (chunk) interval,
//               reuse the recorded finish interval, or — when the log carries
//               no chunks (DSH v2+ persistence drops them) — measure the step
//               interval [step/start, message]. Tool execution happens after
//               the message, so tool wait stays excluded.
//   'end'     — step/end: only closes a still-open (chunk) interval; a step
//               that never produced a message was interrupted or queued, not
//               generating, so it contributes NO interval.
function closeStep(r, data, end, role) {
  const key = stepKey(data)
  if (key === undefined || key === 'undefined:undefined') return 0
  const step = r._openSteps.get(key)
  if (!step) return 0
  let dur = 0
  if (step.generation) {
    // Capture the open generation BEFORE closeGeneration clears it.
    const gen = step.generation
    closeGeneration(step, end)
    if (Array.isArray(gen.bucketEvts[gen.evtIdx]) && typeof gen.bucketEvts[gen.evtIdx][EVT_IDX_ACT_MS] === 'number') {
      dur = gen.bucketEvts[gen.evtIdx][EVT_IDX_ACT_MS] || 0
    }
  } else if (role === 'message') {
    if (typeof step.lastGenDur === 'number' && step.lastGenDur > 0) {
      dur = step.lastGenDur
    } else if (typeof step.start === 'number' && step.start < end) {
      openGeneration(r, { turn: data.turn, step: data.step }, step.start)
      const gen = step.generation
      closeGeneration(step, end)
      dur = gen.bucketEvts[gen.evtIdx][EVT_IDX_ACT_MS] || 0
    }
  }
  if (role === 'finish') {
    step.lastGenDur = dur
    rememberClosedInterval(r, dur, end)
  } else r._openSteps.delete(key)
  return dur
}

// inter-message gap ≤ 10min → attributed to the hour of the EARLIER message.
function trackInterMsgGap(r, t) {
  const lastT = r._lastMsgT
  r._lastMsgT = t
  if (lastT !== null) {
    const gap = t - lastT
    if (gap > 0 && gap <= INTER_MSG_GAP_MS) bucketAt(r, lastT).durGap += gap
  }
}

// A chunk 'finish' parks its measured span here so a following assistant
// message can credit it even when session migration rewrote the message's
// turn/step envelope (observed on real v0 logs read through the v3 chain:
// intervals carry keys, messages do not match them).
const LAST_CLOSED_JOIN_MS = 120000
function rememberClosedInterval(r, dur, endT) {
  if (dur > 0) r._lastClosed = { dur, endT, claimed: false }
}

function newPerAggregate() {
  // [in, out, cache, costIn, costOut, costCache, calls, responseMsSum,
  //  matched, cacheRead, latencyBins, billedInputTotal, observedBilled,
  //  observedInput, timedCalls]
  return [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, null, 0, 0, 0, 0]
}

function newZeroBucket() {
  return {
    input: 0, output: 0, cache: 0,
    cacheRead: 0, cacheWrite: 0,
    billedInput: 0, cacheObserved: 0,
    costIn: 0, costOut: 0, costCache: 0,
    durMs: 0, totalMs: 0, sessions: 0, activeMs: 0
  }
}

// foldAppend: public entry — seed gate + usage dedup, then the fold body.
// 'replay' return from the seed gate means the parked events are being
// resolved inside applySeedCut's helper; the caller event is consumed.
export function foldAppend(r, ev) {
  const gate = applySeedCut(r, ev)
  if (gate === true) return r
  // usage 事件去重（v8）：同一条 assistant 消息重放时 token/成本只计一次
  if (ev.type === 'assistant/message' && ev.data && ev.data.usage) {
    const sig = usageSig(ev)
    if (r._seenUsage.has(sig)) return r
    r._seenUsage.add(sig)
  }
  return foldAppendBody(r, ev)
}

function foldAppendBody(r, ev) {
  const t = ev.time
  switch (ev.type) {
    case 'user/message':
    case 'assistant/message':
    case 'tool/call':
    case 'tool/result': {
      // 会话跨度只统计消息事件；step/start 不是消息，不得拉长跨度
      if (r.first === null || t < r.first) r.first = t
      if (r.last === null || t > r.last) r.last = t
      break
    }
    default:
      break
  }
  switch (ev.type) {
    case 'user/message': {
      const src = ev.data && ev.data.source
      const b = bucketAt(r, t)
      if (src && src.kind === 'user') b.msg[MSG_USER] += 1
      else b.msg[MSG_INJECTED] += 1
      r._lastUserT = t
      b.hasMsg = true
      if (t < b.first || !b.first) b.first = t
      if (t > b.last) b.last = t
      const evt = new Array(EVT_FIELD_LENGTH).fill(0)
      evt[EVT_IDX_T] = t
      evt[EVT_IDX_TYPE] = src && src.kind === 'user' ? 0 : 1
      b.evts.push(evt)
      trackInterMsgGap(r, t)
      break
    }
    case 'assistant/message': {
      const b = bucketAt(r, t)
      b.msg[MSG_ASSISTANT] += 1
      b.hasMsg = true
      if (t < b.first || !b.first) b.first = t
      if (t > b.last) b.last = t
      // assistant/message is the completion fallback for providers that do not
      // emit a finish chunk. When chunks are present, closeGeneration already
      // closed at the finish timestamp and the message reuses that exact span.
      // Without any chunk evidence (DSH v2+ logs), this measures step/start→now.
      let genDurMs = closeStep(r, ev.data, t, 'message')
      if (genDurMs === 0) {
        // Key-based pairing failed (migrated envelopes): credit the most
        // recent unclaimed closed interval when temporally adjacent, then
        // consume it either way so it can never be double-credited.
        const lc = r._lastClosed
        if (lc && !lc.claimed && t >= lc.endT && t - lc.endT <= LAST_CLOSED_JOIN_MS) {
          genDurMs = lc.dur
        }
        r._lastClosed = null
      } else if (r._lastClosed && t >= r._lastClosed.endT && t - r._lastClosed.endT <= LAST_CLOSED_JOIN_MS) {
        // measured via the key path — the parked interval IS this message's;
        // drop it so a later keyless message cannot join the same span twice
        r._lastClosed = null
      }
      const usage = ev.data && ev.data.usage
      // Detect cache telemetry with own-property checks
      const hasOwnCacheRead = usage && Object.prototype.hasOwnProperty.call(usage, 'cacheReadTokens')
      const hasOwnCacheWrite = usage && Object.prototype.hasOwnProperty.call(usage, 'cacheWriteTokens')
      const cacheKnown = hasOwnCacheRead || hasOwnCacheWrite
      let latencyKnown = genDurMs > 0
      if (!usage) {
        // 保留 message-only 边缘明细；不造 token/cost 行。
        // 型号位必须显式为 null：evts 用 fill(0) 初始化，而边缘累加只判 `!== null`，
        // 留 0 会让无 usage 的消息在边缘窗口里变成一个 id=0 的幽灵模型行。
        const evt = new Array(EVT_FIELD_LENGTH).fill(0)
        evt[EVT_IDX_T] = t
        evt[EVT_IDX_TYPE] = 2
        evt[EVT_IDX_MODEL] = null
        evt[EVT_IDX_ACT_MS] = genDurMs || 0
        evt[EVT_IDX_CACHE_KNOWN] = cacheKnown ? 1 : 0
        evt[EVT_IDX_LATENCY_KNOWN] = latencyKnown ? 1 : 0
        b.evts.push(evt)
      }
      if (usage) {
        const msg = ev.data.message
        const model = msg && msg.source ? String(msg.source.model || '') : ''
        const pr = priceForAt(model, t)
        const inp = num(usage.inputTokens)
        const otp = num(usage.outputTokens)
        const cr = cacheKnown ? num(usage.cacheReadTokens) : 0
        const cw = cacheKnown ? num(usage.cacheWriteTokens) : 0
        let costIn = 0, costOut = 0, costCache = 0
        if (pr) {
          costIn = inp * pr.p[0] / 1e6
          costOut = otp * pr.p[1] / 1e6
          // 缓存写入价：官方单列成一档的模型（CSV 第 6 列）用自己的价，否则沿用输入价。
          // 「表里没有」≠「免费」——绝不能把缺失当成 0。
          const cwPrice = pr.cacheWrite !== null && pr.cacheWrite !== undefined ? pr.cacheWrite : pr.p[0]
          costCache = (cr * pr.p[2] + cw * cwPrice) / 1e6
        }
        // Response-time evidence is ONLY a closed generation interval (chunk
        // finish or step pairing). The old user→assistant fallback spanned
        // multi-step agent turns (tool execution included) and inflated the
        // latency histogram by 1–2 orders of magnitude on real logs; a
        // message without a paired interval now stays un-timed (the average
        // excludes it via PER_TIMED_CALLS) instead of polluting the stats.
        latencyKnown = genDurMs > 0
        const durUA = r._lastUserT !== null ? Math.max(0, t - r._lastUserT) : 0
        // evt: [t, type, model, inp, otp, cache, costIn, costOut, costCache,
        //       durUA, genDurMs, endT, cacheRead, cacheKnown, latencyKnown]
        //       (actMs carries the value that feeds per[].responseMsSum so the
        //       edge-bucket path reproduces aggregate latency stats exactly)
        const evt = new Array(EVT_FIELD_LENGTH).fill(0)
        evt[EVT_IDX_T] = t
        evt[EVT_IDX_TYPE] = 2
        evt[EVT_IDX_MODEL] = model
        evt[EVT_IDX_IN] = inp
        evt[EVT_IDX_OUT] = otp
        evt[EVT_IDX_CACHE] = cr + cw
        evt[EVT_IDX_COST_IN] = costIn
        evt[EVT_IDX_COST_OUT] = costOut
        evt[EVT_IDX_COST_CACHE] = costCache
        evt[EVT_IDX_DUR_UA] = durUA
        evt[EVT_IDX_ACT_MS] = genDurMs || 0
        evt[EVT_IDX_CACHE_READ] = cr
        evt[EVT_IDX_CACHE_KNOWN] = cacheKnown ? 1 : 0
        evt[EVT_IDX_LATENCY_KNOWN] = latencyKnown ? 1 : 0
        b.evts.push(evt)
        let per = b.per.get(model)
        if (!per) {
          per = newPerAggregate()
          b.per.set(model, per)
        }
        const modelMatched = !!pr
        per[PER_INPUT] += inp
        per[PER_OUTPUT] += otp
        per[PER_CACHE] += cr + cw
        per[PER_COST_IN] += costIn
        per[PER_COST_OUT] += costOut
        per[PER_COST_CACHE] += costCache
        per[PER_CALLS] += 1
        per[PER_RESP_MS_SUM] += genDurMs || 0
        if (genDurMs > 0) per[PER_TIMED_CALLS] += 1
        per[PER_MATCHED] = modelMatched ? 1 : per[PER_MATCHED]
        per[PER_CACHE_READ] += cr
        per[PER_BILLED_INPUT_TOTAL] += inp + cr + cw
        if (cacheKnown) {
          per[PER_OBSERVED_BILLED] += inp + cr + cw
          per[PER_OBSERVED_INPUT] += inp
        }
        if (genDurMs > 0) {
          const bin = latencyBin(genDurMs)
          if (!per[PER_LATENCY_BINS]) per[PER_LATENCY_BINS] = newLatencyBins()
          per[PER_LATENCY_BINS][bin] += 1
        }
        // 元数据总是更新为「最近一条事件」的取价结果（DeepSeek 峰谷价随事件时间变化）
        if (pr) {
          r.modelMeta.set(model, {
            matched: pr.matched,
            p: pr.p,
            peak: pr.peak || null,
            off: pr.off || null,
            ds: !!pr.ds,
            cu: pr.cacheUnknown === true,
            // 缓存写入价（¥/M）：null = 没有独立价，沿用输入价口径
            cw: pr.cacheWrite !== null && pr.cacheWrite !== undefined ? pr.cacheWrite : null
          })
        }
      }
      trackInterMsgGap(r, t)
      break
    }
    case 'tool/call': {
      const b = bucketAt(r, t)
      b.msg[MSG_TOOL_CALL] += 1
      b.hasMsg = true
      if (t < b.first || !b.first) b.first = t
      if (t > b.last) b.last = t
      // Tool execution is part of the session span, but never active generation.
      const evt = new Array(EVT_FIELD_LENGTH).fill(0)
      evt[EVT_IDX_T] = t
      evt[EVT_IDX_TYPE] = 3
      b.evts.push(evt)
      trackInterMsgGap(r, t)
      break
    }
    case 'tool/result': {
      const b = bucketAt(r, t)
      b.msg[MSG_TOOL_RESULT] += 1
      b.hasMsg = true
      if (t < b.first || !b.first) b.first = t
      if (t > b.last) b.last = t
      const evt = new Array(EVT_FIELD_LENGTH).fill(0)
      evt[EVT_IDX_T] = t
      evt[EVT_IDX_TYPE] = 4
      b.evts.push(evt)
      trackInterMsgGap(r, t)
      break
    }
    case 'assistant/chunk': {
      const data = ev.data || {}
      const chunk = data.chunk || {}
      if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta') {
        openGeneration(r, data, t)
      } else if (chunk.type === 'finish') {
        closeStep(r, data, t, 'finish')
      }
      break
    }
    case 'step/start': {
      const key = stepKey(ev.data)
      if (key !== undefined && key !== 'undefined:undefined' && !r._openSteps.has(key)) {
        r._openSteps.set(key, { generation: null, start: t })
      }
      break
    }
    case 'step/end': {
      closeStep(r, ev.data, t, 'end')
      break
    }
    default:
      break
  }
  return r
}

// ---------- rollup 修剪：控制磁盘缓存与常驻内存的增长 ----------
// evts 是窗口边缘精确性的数据源，但只为「可能成为窗口边缘」的桶服务：
//   - type 5/6（step/start、generation 区间）：只服务 activeMs 与延迟——
//     都能被 any-window 查询从 recent 桶精确重建，陈旧桶不需要；
//   - type 3/4（工具事件）：只贡献工具计数，陈旧桶的计数已在 msg[] 聚合里。
// 丢弃它们后，陈旧桶（早于 cutoffHours 的整个小时）只剩 type 0/1/2 明细，
// 仍支持边缘精确的 token/成本/消息统计；查询不会再把这些小时选作 custom
// 大窗口的下边缘之外——即便选了，损失也只是那些小时的 activeMs（已在
// 聚合的 durMs 之外独立记录，陈旧桶的 activeMs 归零是 documented 近似）。
// 内存/磁盘上这把长会话的 evts 从 O(全部事件) 压到 O(近期事件)。
export function pruneRollup(r, cutoffTime) {
  for (const [hk, b] of r.buckets) {
    if (hk + HOUR > cutoffTime) continue // 尚在保留期，不动
    if (!b.evts || b.evts.length === 0) continue
    const kept = []
    for (let i = 0; i < b.evts.length; i++) {
      const e = b.evts[i]
      if (e[1] >= 3) continue // 工具/step/generation 明细丢弃（type 3-6）
      kept.push(e)
    }
    b.evts = kept
  }
}

// ---------- query: usage (totals + trend + heat + distributions) ----------
// Single pass over the rollups; the current window and the previous
// (comparison) window are accumulated in the same traversal.
export function queryUsage(rollups, req, opts) {
  if (!req || !req.range) {
    return {
      totals: {
        cost: 0, inputTokens: 0, outputTokens: 0, cacheTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
        billedInputTokens: 0, cacheObservedTokens: 0, totalTokens: 0,
        activeMs: 0, totalMs: 0, sessions: 0,
        userMessages: 0, injectedMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0, totalMessages: 0,
        cacheRead: 0, cacheWrite: 0, billedInput: 0, cacheObserved: 0,
        cacheHitRate: null, cacheCoverage: null, previousCacheHitRate: null, cacheHitRateDeltaPp: null
      },
      buckets: [],
      granularity: 'hour',
      heat: { token: new Array(168).fill(0), cost: new Array(168).fill(0), dur: new Array(168).fill(0), active: new Array(168).fill(0) },
      meta: { models: [], projects: [], vendors: {}, pricing: { coverage: 0, rows: [], cacheUnknownUsed: [], cacheUnknownTokens: 0 }, dist: { models: [], projects: [] } }
    }
  }
  const [lo, hi] = rangeBounds(req)
  const gran = pickGranularity(req, lo, hi)
  const [plo, phi] = prevWindow(req.range, lo, hi)
  const modelSet = opts && opts.modelSet ? opts.modelSet : (Array.isArray(req.models) && req.models.length ? new Set(req.models) : null)
  const projectSet = opts && opts.projectSet ? opts.projectSet : (Array.isArray(req.projects) && req.projects.length ? new Set(req.projects) : null)
  const pathTitle = (opts && opts.pathTitle) || new Map()

  const mk = () => ({
    totals: {
      cost: 0, inputTokens: 0, outputTokens: 0, cacheTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
      billedInputTokens: 0, cacheObservedTokens: 0, totalTokens: 0,
      activeMs: 0, totalMs: 0, sessions: 0,
      userMessages: 0, injectedMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0, totalMessages: 0,
      cacheRead: 0, cacheWrite: 0, billedInput: 0, cacheObserved: 0,
      cacheHitRate: null, cacheCoverage: null, previousCacheHitRate: null, cacheHitRateDeltaPp: null
    },
    matchedTokens: 0, totalUsageTokens: 0
  })
  const cur = mk()
  const prev = mk()
  const curInts = []              // per-session [start,end] spans inside the window
  const prevInts = []             // (union-merged → totals.totalMs)
  const bucketMap = new Map()     // granKey → agg bucket
  const gkInts = new Map()        // granKey → [[start,end], ...] trend intervals
  const heatToken = new Array(168).fill(0)
  const heatCost = new Array(168).fill(0)
  const heatDur = new Array(168).fill(0)
  const activeHeat = new Array(168).fill(0)
  const modelAgg = new Map()      // model → { id, calls, input, output, cache, cost, matched, p }
  const projectAgg = new Map()    // cwd → { input, output, cache, cost }
  const projectList = new Map()   // cwd → { id, title, sessions } (all rollups)

  function accumulatePer(agg, per) {
    agg.totals.cost += per[PER_COST_IN] + per[PER_COST_OUT] + per[PER_COST_CACHE]
    agg.totals.inputTokens += per[PER_INPUT]
    agg.totals.outputTokens += per[PER_OUTPUT]
    agg.totals.cacheTokens += per[PER_CACHE]
    agg.totals.cacheReadTokens += per[PER_CACHE_READ]
    agg.totals.cacheWriteTokens += Math.max(0, per[PER_CACHE] - per[PER_CACHE_READ])
    if (per[PER_BILLED_INPUT_TOTAL]) {
      const observed = per[PER_OBSERVED_BILLED]
      const cacheWrite = observed
        ? Math.max(0, observed - per[PER_CACHE_READ] - (per[PER_OBSERVED_INPUT] || 0))
        : Math.max(0, per[PER_BILLED_INPUT_TOTAL] - per[PER_CACHE_READ] - per[PER_INPUT])
      if (observed) agg.totals.cacheObserved += observed
      agg.totals.billedInput += per[PER_BILLED_INPUT_TOTAL]
      agg.totals.cacheRead += per[PER_CACHE_READ]
      agg.totals.cacheWrite += cacheWrite
      agg.totals.billedInputTokens = agg.totals.billedInput
      agg.totals.cacheObservedTokens = agg.totals.cacheObserved
      agg.totals.cacheReadTokens = agg.totals.cacheRead
      agg.totals.cacheWriteTokens = agg.totals.cacheWrite
    }
    if (per[PER_MATCHED]) agg.matchedTokens += per[PER_INPUT] + per[PER_OUTPUT] + per[PER_CACHE]
    agg.totalUsageTokens += per[PER_INPUT] + per[PER_OUTPUT] + per[PER_CACHE]
  }

  function newZeroBucket() {
    return {
      input: 0, output: 0, cache: 0,
      cacheRead: 0, cacheWrite: 0, billedInput: 0, cacheObserved: 0,
      costIn: 0, costOut: 0, costCache: 0,
      durMs: 0, totalMs: 0, sessions: 0, activeMs: 0
    }
  }

  function addPerBucket(g, pg, per) {
    g.input += per[PER_INPUT]; g.output += per[PER_OUTPUT]; g.cache += per[PER_CACHE]
    g.cacheRead += per[PER_CACHE_READ]
    g.cacheWrite += Math.max(0, per[PER_CACHE] - per[PER_CACHE_READ])
    g.billedInput += per[PER_BILLED_INPUT_TOTAL]
    g.cacheObserved += per[PER_OBSERVED_BILLED]
    g.costIn += per[PER_COST_IN]; g.costOut += per[PER_COST_OUT]; g.costCache += per[PER_COST_CACHE]
    if (pg) {
      pg.input += per[PER_INPUT]; pg.output += per[PER_OUTPUT]; pg.cache += per[PER_CACHE]
      pg.cost += per[PER_COST_IN] + per[PER_COST_OUT] + per[PER_COST_CACHE]
    }
  }

  for (let i = 0; i < rollups.length; i++) {
    const r = rollups[i]
    // project dropdown entry (every rollup, independent of window); use cwd ||
    // '__none__' as the canonical key so the filter below is consistent across
    // queryUsage/queryDetail/queryCalendar.
    const cwdKey = r.cwd || '__none__'
    let pl = projectList.get(cwdKey)
    if (!pl) {
      const base = (r.cwd || '').split(/[\\/]/).filter(Boolean).pop() || ''
      pl = { id: cwdKey, title: pathTitle.get(r.cwd) || base || '未分组', sessions: 0 }
      projectList.set(cwdKey, pl)
    }
    pl.sessions += 1

    // project filter: skip aggregation for non-selected projects (dropdown
    // still lists every project, matching the previous behavior)
    if (projectSet !== null && !projectSet.has(cwdKey)) continue

    let inCur = false
    let inPrev = false
    if (r.first !== null && r.last !== null) {
      inCur = r.last >= lo && r.first <= hi
      inPrev = r.last >= plo && r.first <= phi
    }
    if (!inCur && !inPrev) continue

    if (inCur) {
      cur.totals.sessions += 1
      const s = Math.max(r.first, lo)
      const e = Math.min(r.last, hi)
      if (e > s) curInts.push([s, e])
    }
    if (inPrev) {
      prev.totals.sessions += 1
      const s = Math.max(r.first, plo)
      const e = Math.min(r.last, phi)
      if (e > s) prevInts.push([s, e])
    }

    // Compute active Ms by scanning generation interval events (type 6), which
    // keeps TTFT/tool execution out of the metric. isCurrent=true writes to
    // totals/activeHeat/bucketMap; isCurrent=false writes to totals only.
    if (inCur) {
      const sinkCur = {
        totals: cur.totals,
        activeHeat: activeHeat,
        bucketMap: bucketMap
      }
      computeRollupActiveMs(r, lo, hi, gran, sinkCur, true)
    }
    if (inPrev) {
      const sinkPrev = { totals: prev.totals }
      computeRollupActiveMs(r, plo, phi, gran, sinkPrev, false)
    }

    const gkSpan = new Map() // per-rollup gran-key spans → trend totalMs/sessions
    let edgeLastCur = null // { hk, t }: last in-window msg of the lower-edge bucket
    for (const [hk, b] of r.buckets) {
      // bridge the cross-bucket gap pair (lower-edge bucket → THIS bucket):
      // the gap between the edge bucket's last in-window message and this
      // bucket's first in-window message belongs to the edge bucket
      if (edgeLastCur !== null && hk === edgeLastCur.hk + HOUR) {
        const last = edgeLastCur
        edgeLastCur = null
        if (inCur) {
          const firstT = firstInWindow(b, lo, hi)
          if (firstT !== null) {
            const gap = firstT - last.t
            if (gap > 0 && gap <= INTER_MSG_GAP_MS) {
              heatDur[cellOf(last.t)] += gap
              const gk = bucketKey(last.t, gran)
              let g = bucketMap.get(gk)
              if (!g) {
                g = newZeroBucket()
                bucketMap.set(gk, g)
              }
              g.durMs += gap
            }
          }
        }
      }
      const inCurB = inCur && hk + HOUR > lo && hk <= hi
      const inPrevB = inPrev && hk + HOUR > plo && hk <= phi
      if (!inCurB && !inPrevB) continue
      const cell = cellOf(hk)
      // window EDGE buckets (bounds off the hour) are accumulated exactly from
      // per-event detail; all other buckets use the aggregates
      const curEdge = inCurB && isEdgeBucket(hk, lo, hi)
      const prevEdge = inPrevB && isEdgeBucket(hk, plo, phi)

      if (curEdge) {
        const lastT = edgeAccumulate(lo, hi, modelSet, b.evts, cell, {
          totals: cur.totals, heatToken, heatCost, heatDur,
          bucketMap, gran, modelAgg, projectAgg, cwd: cwdKey, gkSpan
        })
        if (lastT !== null) edgeLastCur = { hk, t: lastT }
      } else if (inCurB && b.per.size > 0) {
        if (modelSet === null) {
          for (const [model, per] of b.per) {
            accumulatePer(cur, per)
            heatToken[cell] += per[PER_INPUT] + per[PER_OUTPUT] + per[PER_CACHE]
            heatCost[cell] += per[PER_COST_IN] + per[PER_COST_OUT] + per[PER_COST_CACHE]
            mergeModel(modelAgg, model, per)
          }
        } else {
          for (const [model, per] of b.per) {
            // dropdown / pricing rows list EVERY model in the window
            mergeModel(modelAgg, model, per)
            if (!modelSet.has(model)) continue
            accumulatePer(cur, per)
            heatToken[cell] += per[PER_INPUT] + per[PER_OUTPUT] + per[PER_CACHE]
            heatCost[cell] += per[PER_COST_IN] + per[PER_COST_OUT] + per[PER_COST_CACHE]
          }
        }
      }
      if (prevEdge) {
        edgeAccumulate(plo, phi, modelSet, b.evts, cellOf(plo), {
          totals: prev.totals, heatToken: null, heatCost: null, heatDur: null,
          bucketMap: null, gran, modelAgg: null, projectAgg: null, cwd: null, gkSpan: null
        })
      } else if (inPrevB) {
        if (b.per.size > 0) {
          if (modelSet === null) {
            for (const [model, per] of b.per) accumulatePer(prev, per)
          } else {
            for (const [model, per] of b.per) {
              if (modelSet.has(model)) accumulatePer(prev, per)
            }
          }
        }
        prev.totals.userMessages += b.msg[MSG_USER]
        prev.totals.injectedMessages += b.msg[MSG_INJECTED]
        prev.totals.assistantMessages += b.msg[MSG_ASSISTANT]
        prev.totals.toolCalls += b.msg[MSG_TOOL_CALL]
        prev.totals.toolResults += b.msg[MSG_TOOL_RESULT]
      }

      if (inCurB) {
        if (!curEdge) {
          cur.totals.userMessages += b.msg[MSG_USER]
          cur.totals.injectedMessages += b.msg[MSG_INJECTED]
          cur.totals.assistantMessages += b.msg[MSG_ASSISTANT]
          cur.totals.toolCalls += b.msg[MSG_TOOL_CALL]
          cur.totals.toolResults += b.msg[MSG_TOOL_RESULT]
          heatDur[cell] += b.durGap
          const gk = bucketKey(hk, gran)
          let g = bucketMap.get(gk)
          if (!g) { g = newZeroBucket(); bucketMap.set(gk, g) }
          g.durMs += b.durGap
          if (b.hasMsg) {
            let sp = gkSpan.get(gk)
            if (!sp) { sp = { first: b.first, last: b.last }; gkSpan.set(gk, sp) }
            else {
              if (b.first < sp.first) sp.first = b.first
              if (b.last > sp.last) sp.last = b.last
            }
          }
          if (b.per.size > 0) {
            let pg = projectAgg.get(cwdKey)
            if (!pg) { pg = { input: 0, output: 0, cache: 0, cost: 0 }; projectAgg.set(cwdKey, pg) }
            for (const [model, per] of b.per) {
              if (modelSet !== null && !modelSet.has(model)) continue
              addPerBucket(g, pg, per)
            }
          }
        }
      }
    }
    // one interval per rollup per gran key; the trend totalMs merges them below
    for (const [gk, sp] of gkSpan) {
      let arr = gkInts.get(gk)
      if (!arr) { arr = []; gkInts.set(gk, arr) }
      arr.push([sp.first, sp.last])
    }
  }

  // 总时长 = 窗口内每个会话「首条消息→末条消息」时间跨度的并集：
  // 重叠（并行）会话只计一次，会话之间的间隔不计入，结果不会超过所选
  // 时间范围本身（今天/24H ≤ 24 小时，7D ≤ 7 天……）。
  cur.totals.totalMs = mergeIntervals(curInts)
  prev.totals.totalMs = mergeIntervals(prevInts)
  // 趋势桶采用同样的并集口径（每小时/天去重叠）
  for (const [gk, ints] of gkInts) {
    let g = bucketMap.get(gk)
    if (!g) { g = newZeroBucket(); bucketMap.set(gk, g) }
    g.totalMs = mergeIntervals(ints)
    g.sessions = ints.length
  }

  cur.totals.totalTokens = cur.totals.inputTokens + cur.totals.outputTokens + cur.totals.cacheTokens
  cur.totals.totalMessages = cur.totals.userMessages + cur.totals.injectedMessages + cur.totals.assistantMessages + cur.totals.toolCalls + cur.totals.toolResults
  prev.totals.totalTokens = prev.totals.inputTokens + prev.totals.outputTokens + prev.totals.cacheTokens
  prev.totals.totalMessages = prev.totals.userMessages + prev.totals.injectedMessages + prev.totals.assistantMessages + prev.totals.toolCalls + prev.totals.toolResults
  // Cache metric aliases for totals — use direct fields (set by edgeAccumulate)
  // when available, falling back to token aliases (set by acc()).
  for (const tag of ['cur', 'prev']) {
    const t = tag === 'cur' ? cur.totals : prev.totals
    t.cacheRead ??= t.cacheReadTokens
    t.cacheWrite ??= t.cacheWriteTokens
    t.billedInput ??= t.billedInputTokens
    t.cacheObserved ??= t.cacheObservedTokens
  }
  cur.totals.cacheHitRate = cacheRate(cur.totals.cacheRead, cur.totals.cacheObserved)
  cur.totals.cacheCoverage = cacheCoverage(cur.totals.cacheObserved, cur.totals.billedInput)
  prev.totals.cacheHitRate = cacheRate(prev.totals.cacheRead, prev.totals.cacheObserved)
  prev.totals.cacheCoverage = cacheCoverage(prev.totals.cacheObserved, prev.totals.billedInput)
  cur.totals.previousCacheHitRate = prev.totals.cacheHitRate
  cur.totals.cacheHitRateDeltaPp = cur.totals.cacheHitRate !== null && prev.totals.cacheHitRate !== null
    ? cur.totals.cacheHitRate - prev.totals.cacheHitRate : null

  function pct(c, p) {
    // 以零为基线时百分比没有有限定义；隐藏该项比伪造 +100% 更准确。
    if (!(p > 0)) return null
    return (c - p) / p * 100
  }
  cur.totals.pct = {
    cost: pct(cur.totals.cost, prev.totals.cost),
    totalTokens: pct(cur.totals.totalTokens, prev.totals.totalTokens),
    inputTokens: pct(cur.totals.inputTokens, prev.totals.inputTokens),
    outputTokens: pct(cur.totals.outputTokens, prev.totals.outputTokens),
    cacheTokens: pct(cur.totals.cacheTokens, prev.totals.cacheTokens),
    activeMs: pct(cur.totals.activeMs, prev.totals.activeMs),
    totalMs: pct(cur.totals.totalMs, prev.totals.totalMs),
    sessions: pct(cur.totals.sessions, prev.totals.sessions),
    totalMessages: pct(cur.totals.totalMessages, prev.totals.totalMessages),
    userMessages: pct(cur.totals.userMessages, prev.totals.userMessages)
  }

  // patch window-less pricing metadata (matched / price) onto the model aggregate
  patchModelMeta(modelAgg, rollups)
  finalizeModelAggStats(modelAgg)

  const keys = bucketSeries(lo, hi, gran, presetBucketCount(req.range, gran))
  const buckets = keys.map((bk) => {
    const b = bucketMap.get(bk)
    if (!b) {
      return {
        label: bucketLabel(bk, gran),
        input: 0, output: 0, cache: 0, cacheRead: 0, cacheWrite: 0, billedInput: 0, cacheObserved: 0,
        cacheHitRate: null, cacheCoverage: 0,
        costIn: 0, costOut: 0, costCache: 0,
        durMs: 0, totalMs: 0, sessions: 0, activeMs: 0
      }
    }
    return {
      label: bucketLabel(bk, gran),
      input: b.input, output: b.output, cache: b.cache,
      cacheRead: b.cacheRead, cacheWrite: b.cacheWrite,
      billedInput: b.billedInput, cacheObserved: b.cacheObserved,
      cacheHitRate: b.cacheObserved > 0 ? cacheRate(b.cacheRead, b.cacheObserved) : null,
      cacheCoverage: cacheCoverage(b.cacheObserved, b.billedInput),
      costIn: b.costIn, costOut: b.costOut, costCache: b.costCache,
      durMs: b.durMs, totalMs: b.totalMs, sessions: b.sessions, activeMs: b.activeMs
    }
  })

  // coverage is a FULL-corpus ratio (independent of the model filter, like v0.1)
  let matchedTokensTotal = 0
  let totalUsageTokensTotal = 0
  for (const m of modelAgg.values()) {
    totalUsageTokensTotal += m.input + m.output + m.cache
    if (m.matched !== null) matchedTokensTotal += m.input + m.output + m.cache
  }
  const coverage = totalUsageTokensTotal > 0 ? Math.round(matchedTokensTotal / totalUsageTokensTotal * 100) : 0
  const pricingRows = Array.from(modelAgg.values()).map((m) => ({
    model: m.id,
    matched: m.matched,
    p: m.p,
    peak: m.peak || null,
    off: m.off || null,
    ds: !!m.ds,
    // 缓存写入价（¥/M）：null = 没有独立价，沿用输入价口径
    cacheWrite: m.cacheWritePrice !== undefined ? m.cacheWritePrice : null,
    // 该模型的缓存读取价在 CSV 里是空的：p[2] 是 0，但那是「未知」而不是「官方价 0」
    cacheUnknown: !!m.cacheUnknown
  }))
  // 只有「窗口内确实有缓存 token 且缓存价未知」的模型才真的低估了费用；覆盖率不变
  // （模型本身已匹配输入/输出价），但前端要能提示而不是静默按 ¥0 计（审计 F23）。
  const cacheUnknownUsed = pricingRows
    .filter((r) => r.cacheUnknown && r.matched)
    .map((r) => ({ model: r.model, cacheTokens: (modelAgg.get(r.model) || {}).cache || 0 }))
    .filter((r) => r.cacheTokens > 0)
  const cacheUnknownTokens = cacheUnknownUsed.reduce((s, r) => s + r.cacheTokens, 0)
  const models = Array.from(modelAgg.values()).sort((a, b) => b.cost - a.cost)
  const distModels = (modelSet ? models.filter((m) => modelSet.has(m.id)) : models)
    .map((m) => ({ id: m.id, tokens: m.input + m.output + m.cache, cost: m.cost }))
    .sort((a, b) => (b.tokens + b.cost) - (a.tokens + a.cost))
  // every project appears in the distribution (zero-value rows included,
  // matching the legacy behavior; the client filters zeros)
  const distProjects = Array.from(projectList.values())
    .map((p) => {
      const agg = projectAgg.get(p.id)
      return { id: p.id, label: p.title, tokens: agg ? agg.input + agg.output + agg.cache : 0, cost: agg ? agg.cost : 0 }
    })
    .sort((a, b) => (b.tokens + b.cost) - (a.tokens + a.cost))
  const projects = Array.from(projectList.values()).sort((a, b) => a.title.localeCompare(b.title, 'zh'))
  // 模型 → 厂商（系列分组，来自 pricing CSV）；DeepSeek 现行两型号与第三方变体名
  // 不在 CSV 中，按系列归到 DeepSeek；其余未收录模型归「其他」
  const vendors = {}
  for (const m of models) {
    // 与 priceFor 同一套大小写兜底：qoder 报的 Qwen3.8-Flash 也要归到 Alibaba
    const vendorKey = tableKey(VENDORS, VENDORS_LC, m.id)
    vendors[m.id] = vendorKey !== null ? VENDORS[vendorKey] : (resolveDSModel(m.id) ? 'DeepSeek' : '其他')
  }

  return {
    totals: cur.totals,
    buckets,
    granularity: gran,
    heat: { token: heatToken, cost: heatCost, dur: heatDur, active: activeHeat },
    meta: { models, projects, vendors, pricing: { coverage, rows: pricingRows, cacheUnknownUsed, cacheUnknownTokens }, dist: { models: distModels, projects: distProjects } }
  }
}

// Merge overlapping [start,end] intervals and return their total length
// (sorting mutates the caller-owned scratch array).
function mergeIntervals(ints) {
  if (ints.length === 0) return 0
  ints.sort((a, b) => a[0] - b[0])
  let total = 0
  let cs = ints[0][0]
  let ce = ints[0][1]
  for (let i = 1; i < ints.length; i++) {
    const s = ints[i][0]
    const e = ints[i][1]
    if (s <= ce) {
      if (e > ce) ce = e
    } else {
      total += ce - cs
      cs = s
      ce = e
    }
  }
  return total + (ce - cs)
}

function mergeModel(map, model, per) {
  let g = map.get(model)
  if (!g) {
    g = { id: model, calls: 0, input: 0, output: 0, cache: 0, cost: 0, matched: null, p: null,
      cacheRead: 0, cacheWrite: 0, billedInput: 0, cacheObserved: 0,
      cacheWritePrice: null,
      responseMsSum: 0, timedCalls: 0, latencyBins: null }
    map.set(model, g)
  }
  g.calls += per[PER_CALLS]
  g.input += per[PER_INPUT]
  g.output += per[PER_OUTPUT]
  g.cache += per[PER_CACHE]
  g.cost += per[PER_COST_IN] + per[PER_COST_OUT] + per[PER_COST_CACHE]
  g.cacheRead += per[PER_CACHE_READ]
  g.cacheWrite += Math.max(0, per[PER_CACHE] - per[PER_CACHE_READ])
  g.billedInput += per[PER_BILLED_INPUT_TOTAL]
  g.cacheObserved += per[PER_OBSERVED_BILLED]
  g.responseMsSum += per[PER_RESP_MS_SUM]
  g.timedCalls += per[PER_TIMED_CALLS] || 0
  if (per[PER_LATENCY_BINS]) {
    if (!g.latencyBins) g.latencyBins = newLatencyBins()
    mergeLatencyBins(g.latencyBins, per[PER_LATENCY_BINS])
  }
  // matched/p/ds/peak/off come from the rollup-level modelMeta; mergeModel receives per only,
  // so the caller patches them afterwards (see queryUsage model patching below)
  return g
}

// Finalize per-model stats: cache hit rate, coverage, latency percentiles
function finalizeModelAggStats(modelAgg) {
  for (const m of modelAgg.values()) {
    m.cacheHitRate = cacheRate(m.cacheRead, m.cacheObserved)
    m.cacheCoverage = cacheCoverage(m.cacheObserved, m.billedInput)
    if (m.latencyBins) {
      m.avgResponseMs = m.timedCalls > 0 && m.responseMsSum > 0 ? m.responseMsSum / m.timedCalls : null
      m.p50ResponseMs = quantileFromBins(m.latencyBins, 0.5)
      m.p95ResponseMs = quantileFromBins(m.latencyBins, 0.95)
    }
  }
}

// Exact accumulation of one window EDGE bucket (window bounds rarely align
// with the hour). Iterates the bucket's per-event detail and adds only events
// within [tLo, tHi] to the sink. Non-edge buckets use the aggregates instead.
// evts entry: [t, type, model|null, in, out, cache, costIn, costOut, costCache,
//              durUA, actMs, endT, cacheRead] — type: 0 user, 1 injected, 2 assistant,
//              3 toolCall, 4 toolResult, 5 step/start, 6 generation interval.
//              cache is still cacheRead + cacheWrite; cacheRead is kept separately at index 12.
function edgeAccumulate(tLo, tHi, modelSet, evts, cell, sink) {
  let any = false
  let prevT = null
  let lastT = null
  for (let i = 0; i < evts.length; i++) {
    const e = evts[i]
    const t = e[0]
    if (t < tLo || t > tHi) continue
    any = true
    const type = e[1]
    if (type === 5 || type === 6) {
      // step/start and generation intervals never count as messages or gaps.
      continue
    }
    lastT = t
    if (sink.gkSpan) {
      const gk = bucketKey(t, sink.gran)
      let sp = sink.gkSpan.get(gk)
      if (!sp) { sp = { first: t, last: t }; sink.gkSpan.set(gk, sp) }
      else {
        if (t < sp.first) sp.first = t
        if (t > sp.last) sp.last = t
      }
    }
    if (type <= 1) {
      if (type === 0) sink.totals.userMessages += 1
      else sink.totals.injectedMessages += 1
    } else if (type === 2) {
      sink.totals.assistantMessages += 1
      const model = e[2]
      if (model !== null) {
        const inp = e[3], otp = e[4], cache = e[5], costIn = e[6], costOut = e[7], costCache = e[8]
        const cacheRead = Number(e[12]) || 0
        const cacheKnown = !!e[13]
        const latencyKnown = !!e[14]
        const cacheWrite = Math.max(0, cache - cacheRead)
        // billedInput is always the full charged input; only observed portion counts toward cacheHitRate denominator.
        const billedInput = inp + cache
        const observedBilled = cacheKnown ? billedInput : 0
        const observedInput = cacheKnown ? inp : 0
        // dropdown / pricing rows carry the FULL model aggregate (unfiltered).
        // per: [in,out,cache,costIn,costOut,costCache,calls,responseMsSum,matched,cacheRead,latencyBins,billedInputTotal,observedBilled,observedInput,timedCalls]
        // actMs (e[10]) carries the fold-time model interval that fed
        // per[].responseMsSum — the single honest latency source (durUA is kept
        // for reference only and must not pollute response stats).
        const genDurMs = e[10] || 0
        if (sink.modelAgg) mergeModel(sink.modelAgg, model, [inp, otp, cache, costIn, costOut, costCache, 1, genDurMs, 1, cacheRead, null, billedInput, observedBilled, observedInput, latencyKnown ? 1 : 0])
        if (sink.modelAgg && latencyKnown) {
          const g = sink.modelAgg.get(model)
          if (g) {
            if (!g.latencyBins) g.latencyBins = newLatencyBins()
            g.latencyBins[latencyBin(genDurMs)] += 1
          }
        }
        if (modelSet === null || modelSet.has(model)) {
          sink.totals.cost += costIn + costOut + costCache
          sink.totals.inputTokens += inp
          sink.totals.outputTokens += otp
          sink.totals.cacheTokens += cache
          sink.totals.billedInput += billedInput
          sink.totals.billedInputTokens = sink.totals.billedInput
          sink.totals.cacheReadTokens += cacheRead
          sink.totals.cacheWriteTokens += cacheWrite
          if (cacheKnown) {
            sink.totals.cacheRead += cacheRead
            sink.totals.cacheWrite += cacheWrite
            sink.totals.cacheObserved += observedBilled
          }
          sink.totals.billedInputTokens = sink.totals.billedInput
          sink.totals.cacheObservedTokens = sink.totals.cacheObserved
          if (sink.heatToken) sink.heatToken[cell] += inp + otp + cache
          if (sink.heatCost) sink.heatCost[cell] += costIn + costOut + costCache
          if (sink.bucketMap) {
            const gk = bucketKey(t, sink.gran)
            let g = sink.bucketMap.get(gk)
            if (!g) {
              g = newZeroBucket()
              sink.bucketMap.set(gk, g)
            }
            g.input += inp; g.output += otp; g.cache += cache
            g.costIn += costIn; g.costOut += costOut; g.costCache += costCache
            g.billedInput += billedInput
            if (cacheKnown) {
              g.cacheRead += cacheRead
              g.cacheWrite += cacheWrite
              g.cacheObserved += observedBilled
            }
            if (sink.projectAgg) {
              let pg = sink.projectAgg.get(sink.cwd)
              if (!pg) { pg = { input: 0, output: 0, cache: 0, cost: 0 }; sink.projectAgg.set(sink.cwd, pg) }
              pg.input += inp; pg.output += otp; pg.cache += cache
              pg.cost += costIn + costOut + costCache
            }
          }
        }
      }
    } else if (type === 3) {
      sink.totals.toolCalls += 1
      // activeMs handled in queryUsage loop via computeBucketActiveMs; no double-count here
    } else {
      sink.totals.toolResults += 1
    }
    if (prevT !== null) {
      const gap = t - prevT
      if (gap > 0 && gap <= 600000) {
        if (sink.heatDur) sink.heatDur[cell] += gap
        if (sink.bucketMap) {
          // the gap belongs to the bucket of the EARLIER message
          const gk = bucketKey(prevT, sink.gran)
          let g = sink.bucketMap.get(gk)
          if (!g) {
            g = { input: 0, output: 0, cache: 0, cacheRead: 0, cacheWrite: 0, billedInput: 0, cacheObserved: 0, costIn: 0, costOut: 0, costCache: 0, durMs: 0, totalMs: 0, sessions: 0, activeMs: 0 }
            sink.bucketMap.set(gk, g)
          }
          g.durMs += gap
        }
      }
    }
    prevT = t
  }
  // last in-window message time (null when nothing fell in the window) —
  // lets the caller bridge the cross-bucket gap into the NEXT bucket
  return lastT
}

// Pure helper: compute activeMs from generation interval events (type 6).
// Intersects each event's [start, end] with [lo, hi], accumulates to totals/heat/bucketMap.
// isCurrent=true: write to totals.activeMs, activeHeat[cellOf(clipped start)],
//               bucketMap[gk].activeMs += dur
// isCurrent=false: write to totals.activeMs only (previous window, no heat/buckets)
function computeRollupActiveMs(r, lo, hi, gran, sink, isCurrent) {
  for (const [hk, b] of r.buckets) {
    // Buckets are inserted in event order, which a pending-event drain can
    // break — skip out-of-range hours instead of assuming sorted keys.
    if (hk > hi) continue
    // A generation interval is stored in the bucket where it STARTED, but it can
    // end after that hour. When a window opens in the middle of a generation,
    // the interval's own bucket can lie entirely below `lo`, and a plain
    // `hk + HOUR <= lo` skip would silently drop the overlap (the intersection
    // clipping below already handles the partial span). Look one extra hour
    // back: recorded generations are minutes long, so this is ample.
    if (hk + 2 * HOUR <= lo) continue
    for (let i = 0; i < b.evts.length; i++) {
      const e = b.evts[i]
      const type = e[1]
      if (type !== 6) continue // only AI generation intervals
      if (!(typeof e[11] === 'number' && Number.isFinite(e[11]))) continue // skip unclosed interval; require finite end
      const start = e[0]
      const end = e[11]
      if (end <= start) continue
      const isectStart = Math.max(start, lo)
      const isectEnd = Math.min(end, hi)
      if (isectStart >= isectEnd) continue
      const dur = isectEnd - isectStart
      sink.totals.activeMs += dur
      if (!isCurrent) continue // previous window: totals only, no heat/buckets
      // Attribute the interval to the (clipped) hour it starts in.
      sink.activeHeat[cellOf(isectStart)] += dur
      const gk = bucketKey(isectStart, gran)
      let g = sink.bucketMap.get(gk)
      if (!g) {
        g = newZeroBucket()
        sink.bucketMap.set(gk, g)
      }
      g.activeMs = (g.activeMs || 0) + dur
    }
  }
}

// First event time within [tLo, tHi] in a bucket's detail, or null.
function firstInWindow(b, tLo, tHi) {
  const evts = b.evts
  for (let i = 0; i < evts.length; i++) {
    const t = evts[i][0]
    if (evts[i][1] === 5 || evts[i][1] === 6) continue // ignore non-message timing events
    if (t >= tLo && t <= tHi) return t
  }
  return null
}

// Is this bucket an edge bucket for window [tLo, tHi]?
//   - lower bound: only when it does not fall on the hour (a whole-hour lower
//     bound never cuts through its bucket)
//   - upper bound: ALWAYS — the bound's hour bucket may contain events past
//     tHi even when tHi is a whole hour (events of the next hour)
export function isEdgeBucket(hk, tLo, tHi) {
  const loH = hourOf(tLo)
  return (hk === loH && loH !== tLo) || hk === hourOf(tHi)
}

// patch matched/p onto modelAgg from rollup modelMeta (window-less pricing info)
export function patchModelMeta(modelAgg, rollups) {
  for (const r of rollups) {
    for (const [model, mm] of r.modelMeta) {
      const g = modelAgg.get(model)
      if (g) {
        if (mm.matched !== null) g.matched = mm.matched
        if (mm.p !== null) g.p = mm.p
        if (mm.peak) g.peak = mm.peak
        if (mm.off) g.off = mm.off
        if (mm.ds) g.ds = true
        // 任一事件算出的「缓存价未知」都保留：不同事件的取价可能落到不同行
        if (mm.cu) g.cacheUnknown = true
        // 缓存写入价（¥/M）：null = 没有独立价，沿用输入价口径
        if (mm.cw !== null && mm.cw !== undefined) g.cacheWritePrice = mm.cw
      }
    }
  }
}

// ---------- query: detail records ----------
// 聚合主体：产出过滤后的「全部」明细行（未分页）。queryDetail 与 queryDetailAll 共用，
// 保证「交互分页查询」与「全量导出」逐字段一致。
//
// 形态是「可分批」的两阶段聚合器（审计 F2）：宿主导出时按批 addRange 并在批间
// `await` 让出事件循环，长导出不再把宿主线程一口气占满；分页查询与 bench 仍可
// 用一次性的 queryDetailAll（= 一批加到底），两条路径共用同一份聚合代码，
// 不会漂移（bench/单测断言「任意分批 == 一次取全」）。
export function createDetailAggregator(req) {
  if (!req || !req.range) {
    return { addRange() {}, finish: () => ({ gran: 'hour', rows: [] }) }
  }
  const [lo, hi] = rangeBounds(req)
  let gran = req.range === 'today' || req.range === '24h' ? 'hour' : 'day'
  if (req.range === 'custom') gran = (hi - lo) <= 48 * HOUR ? 'hour' : 'day'
  const modelSet = Array.isArray(req.models) && req.models.length ? new Set(req.models) : null
  const projectSet = Array.isArray(req.projects) && req.projects.length ? new Set(req.projects) : null
  const bucketMap = new Map() // key: gk \u0000 model \u0000 cwd

  function foldRollup(r) {
    if (projectSet !== null && !projectSet.has(r.cwd || '__none__')) return
    if (r.first === null || r.last === null || r.last < lo || r.first > hi) return
    const project = r.projectTitle || '未分组'
    const cwdKey = r.cwd || '__none__'
    for (const [hk, b] of r.buckets) {
      if (hk + HOUR <= lo || hk > hi) continue
      if (isEdgeBucket(hk, lo, hi)) {
        // exact: per-event detail
        for (const e of b.evts) {
          const t = e[0]
          if (t < lo || t > hi) continue
          if (e[1] !== 2) continue
          // Skip assistant events with null model from detail rows;
          // totals assistantMessages still count separately (managed by queryUsage)
          if (e[2] === null) continue
          const model = e[2] || ''
          if (modelSet !== null && !modelSet.has(model)) continue
          const gk = bucketKey(t, gran)
          const key = gk + '\u0000' + model + '\u0000' + cwdKey
          let row = bucketMap.get(key)
          if (!row) {
            row = { t: gk, project, model, input: 0, output: 0, cache: 0, cost: 0 }
            bucketMap.set(key, row)
          }
          row.input += e[3]
          row.output += e[4]
          row.cache += e[5]
          row.cost += e[6] + e[7] + e[8]
        }
        continue
      }
      // aggregate path: skip buckets with no filtered-model contribution
      let hit = false
      if (modelSet === null) {
        hit = b.per.size > 0
      } else {
        for (const model of b.per.keys()) {
          if (modelSet.has(model)) { hit = true; break }
        }
      }
      if (!hit) continue
      const gk = bucketKey(hk, gran)
      for (const [model, per] of b.per) {
        if (modelSet !== null && !modelSet.has(model)) continue
        const key = gk + '\u0000' + (model || '') + '\u0000' + cwdKey
        let row = bucketMap.get(key)
        if (!row) {
          row = { t: gk, project, model: model || '', input: 0, output: 0, cache: 0, cost: 0 }
          bucketMap.set(key, row)
        }
        row.input += per[PER_INPUT]
        row.output += per[PER_OUTPUT]
        row.cache += per[PER_CACHE]
        row.cost += per[PER_COST_IN] + per[PER_COST_OUT] + per[PER_COST_CACHE]
      }
    }
  }

  return {
    // 折叠 rollups[from, to) 这一段；跨批的状态只有 bucketMap（无顺序依赖），
    // 因此任意分批都等价于一次性遍历。
    addRange(rollups, from, to) {
      const start = Math.max(0, Number(from) || 0)
      const end = Math.min(rollups.length, to == null ? rollups.length : Math.max(start, Number(to) || 0))
      for (let i = start; i < end; i++) foldRollup(rollups[i])
    },
    finish() {
      const rows = Array.from(bucketMap.values())
      rows.sort((a, b) => b.t - a.t || a.project.localeCompare(b.project, 'zh') || a.model.localeCompare(b.model))
      return { gran, rows }
    }
  }
}

function buildDetailRows(rollups, req) {
  const agg = createDetailAggregator(req)
  agg.addRange(rollups, 0, rollups.length)
  return agg.finish()
}

export function queryDetail(rollups, req) {
  if (!req || !req.range) return { gran: 'hour', total: 0, rows: [] }
  const { gran, rows } = buildDetailRows(rollups, req)
  const offset = Math.max(0, Number(req.offset) || 0)
  const limit = Math.min(200, Math.max(1, Number(req.limit) || 100))
  return { gran, total: rows.length, rows: rows.slice(offset, offset + limit) }
}

// 全量导出专用：一次聚合产出全部行，不设 200 行上限。
// 旧实现靠「每页 200 行、循环 offset 直到取尽」反复调用 queryDetail，每次都要
// 全库聚合再 slice，代价 O(页数 × 库大小）且循环内无 await（审计 F2）。
// 宿主现在用 createDetailAggregator 分批 + 批间让出事件循环；本函数保留为
// 「一批加到底」的等价入口（bench/单测据此断言任意分批结果一致）。
export function queryDetailAll(rollups, req) {
  if (!req || !req.range) return { gran: 'hour', total: 0, rows: [] }
  const { gran, rows } = buildDetailRows(rollups, req)
  return { gran, total: rows.length, rows }
}

// 全量导出的行数上限（安全阀，不是分页）：CSV 是一次性拼成字符串整块返回的，
// 行数失控会同时吃掉宿主内存与响应体。真实用途（记账/报销）是几千行量级，
// 上限远高于此；超过时按「可由 URL 触发的输入错误」抛 RangeError → 路由回
// 400 bad_request，让调用方收窄窗口，而不是静默截断——导出丢行比报错更糟。
export const EXPORT_MAX_ROWS = 100000
export function assertExportRows(rows) {
  const n = Array.isArray(rows) ? rows.length : 0
  if (n > EXPORT_MAX_ROWS) {
    throw new RangeError('export exceeds ' + EXPORT_MAX_ROWS + ' rows; narrow the range or filters')
  }
  return n
}

// ---------- query: calendar (53-week daily activity) ----------
export function queryCalendar(rollups, req) {
  const input = req || {}
  const now = typeof input.now === 'number' && Number.isFinite(input.now) ? input.now : Date.now()
  const thisSunday = bjSundayStart(now)
  const start = thisSunday - 52 * 7 * DAY
  const end = now  // use now instead of fixed Saturday 00:00 (old bug)
  const modelSet = Array.isArray(input.models) && input.models.length ? new Set(input.models) : null
  const projectSet = Array.isArray(input.projects) && input.projects.length ? new Set(input.projects) : null
  const dayMap = new Map()
  const endHour = hourOf(now)  // use now instead of hourOf(end) which was always midnight
  for (let i = 0; i < rollups.length; i++) {
    const r = rollups[i]
    if (projectSet !== null && !projectSet.has(r.cwd || '__none__')) continue
    if (r.first === null || r.last === null || r.last < start || r.first > end) continue
    for (const [hk, b] of r.buckets) {
      if (hk < start || hk > end) continue
      const dk = bucketKey(hk, 'day')
      let total = 0
      if (hk === endHour) {
        // upper edge (whole-hour bound but the bucket may hold later events):
        // exact per-event filter
        for (const e of b.evts) {
          if (e[1] !== 2) continue
          const t = e[0]
          if (t > now) continue  // use now instead of end (which is now)
          const model = e[2]
          if (modelSet !== null && !modelSet.has(model)) continue
          total += e[3] + e[4] + e[5]
        }
      } else if (modelSet === null) {
        for (const per of b.per.values()) total += per[PER_INPUT] + per[PER_OUTPUT] + per[PER_CACHE]
      } else {
        for (const [model, per] of b.per) {
          if (modelSet.has(model)) total += per[PER_INPUT] + per[PER_OUTPUT] + per[PER_CACHE]
        }
      }
      if (total > 0) dayMap.set(dk, (dayMap.get(dk) || 0) + total)
    }
  }
  return {
    start,
    end,
    days: Array.from(dayMap.entries()).map(([t, tokens]) => ({ t, tokens }))
  }
}

// ---------- derived helpers for the host layer ----------
// Build the display string for a session record (title fallback chain).
export function sessionTitle(rec, pathTitle) {
  const hdr = rec.header || {}
  const cwd = hdr.cwd || ''
  const base = cwd.split(/[\\/]/).filter(Boolean).pop() || ''
  return hdr.title || (hdr.meta && hdr.meta.title) || rec.title || pathTitle.get(cwd) || base || hdr.id || '未知会话'
}





