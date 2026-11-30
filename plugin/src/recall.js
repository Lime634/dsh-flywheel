/**
 * Hybrid recall: channel A (two FTS indexes) + channel C (graph) → RRF → feature
 * rerank → MMR → budget packing (§9.1–§9.4, WBS T4.3/T4.4/T4.9).
 *
 * There is no channel B (vectors) by design: embeddings are disabled and A1
 * forbids online model calls, so the rerank formula's `cos` term is absent and
 * its weight is redistributed to `bm25norm` (documented in ARCHITECTURE §9.2.3
 * "未启用时以 FTS + 图扩展兜底"). Fusion itself is rank-only RRF (k=60): no
 * fixed per-channel weights, because DAT (2503.23013) shows they do not
 * transfer across queries (§2.7).
 *
 * Zero model calls. Pure reads on the handle it is given; never throws.
 */

import { buildQuery, matchQuery, cjkPhrases } from './query.js'
import { detectLang, estimateTokens, segment } from './text.js'
import { corpusSize, dfOf, graphExpand, searchFts } from './index.js'
import { trustOf } from './protocol.js'

export const RRF_K = 60
const DAY_MS = 86_400_000
const MAX_CARD_TOKENS = 60
const DEFAULT_TAU = { preference: 90, decision: Infinity, fact: 365 }

/** Rerank weights (ARCHITECTURE §9.2 initial values; offline grid-search tunes them in M4). */
export const RERANK_WEIGHTS = Object.freeze({
  bm25: 0.25,
  cos: 0.20,
  conf: 0.15,
  recency: 0.10,
  use: 0.10,
  penalty: 0.10,
  quality: 0.10,
})

/** Quality/provenance prior for rerank: authored A > observed B > reference C > junk D. */
function qualityWeight(row) {
  const tier = String(row?.quality ?? 'C')
  const provenance = String(row?.provenance ?? '')
  if (provenance === 'junk' || tier === 'D') return 0
  if (provenance === 'reference') return 0.2
  if (tier === 'A') return 1
  if (tier === 'B') return 0.75
  return 0.3
}

const PREFERENCE_PREDICATE = /(prefer|preference|prefers|like|likes|style|tone|习惯|偏好|喜欢|倾向)/i
const DECISION_PREDICATE = /(decide|decided|decision|chose|choose|chosen|adopt|采用|决定|选定|定为|确定)/i

function num(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function clampInt(value, min, max, fallback) {
  const number = num(value)
  if (number === undefined) return fallback
  return clamp(Math.floor(number), min, max)
}

export function isoDate(ms) {
  const number = num(ms)
  if (number === undefined) return ''
  try {
    return new Date(number).toISOString().slice(0, 10)
  } catch {
    return ''
  }
}

/** τ class used by the recency feature (§9.2: preference 90d, fact 365d, decision ∞). */
export function predicateClass(predicate) {
  const text = String(predicate ?? '')
  if (PREFERENCE_PREDICATE.test(text)) return 'preference'
  if (DECISION_PREDICATE.test(text)) return 'decision'
  return 'fact'
}

export function recencyScore(validFrom, predicate, now) {
  const tau = DEFAULT_TAU[predicateClass(predicate)]
  if (!Number.isFinite(tau)) return 1
  const start = num(validFrom)
  if (start === undefined) return 0.5
  const delta = Math.max(0, (num(now) ?? Date.now()) - start) / DAY_MS
  return Math.exp(-delta / tau)
}

function placeholderList(count) {
  return Array.from({ length: count }, () => '?').join(',')
}

function factText(row) {
  const parts = [row.subject, row.predicate, row.object].map((value) => String(value ?? '').trim()).filter(Boolean)
  const text = parts.join(' ')
  return row.polarity === 0 ? `否定 ${text}` : text
}

function tokenSet(text) {
  return new Set(segment(String(text ?? '')).map((token) => token.toLowerCase()))
}

function jaccard(a, b) {
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  const [small, large] = a.size <= b.size ? [a, b] : [b, a]
  for (const token of small) if (large.has(token)) shared += 1
  return shared / (a.size + b.size - shared)
}

function idOf(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Load fact rows for a candidate id set; missing rows are simply absent. */
function loadFacts(db, ids, now, { historical = false } = {}) {
  const out = new Map()
  if (ids.length === 0) return out
  let rows = []
  try {
    rows = db.all(
      `SELECT id, subject, predicate, object, polarity, confidence, source_kind, source_ref,
              valid_from, valid_to, recorded_at, status, trust, domain, use_count, quarantine, seg
         FROM fact
        WHERE id IN (${placeholderList(ids.length)})`,
      ...ids,
    )
  } catch {
    return out
  }
  for (const row of rows) {
    if (row.quarantine === 1) continue
    const status = String(row.status ?? 'active')
    if (!historical && status !== 'active') continue
    if (historical && status !== 'active' && status !== 'contested') continue
    const validTo = row.valid_to === null || row.valid_to === undefined ? undefined : Number(row.valid_to)
    if (validTo !== undefined && Number.isFinite(validTo) && validTo <= now) continue
    out.set(row.id, row)
  }
  return out
}

function loadUtterances(db, ids, now) {
  const out = new Map()
  if (ids.length === 0) return out
  try {
    const rows = db.all(
      `SELECT id, session_id, seq, role, text, tokens, trust, quarantine, created_at
         FROM utterance
        WHERE id IN (${placeholderList(ids.length)})`,
      ...ids,
    )
    for (const row of rows) {
      if (row.quarantine === 1) continue
      out.set(row.id, row)
    }
  } catch {
    return out
  }
  return out
}

/** Rank fusion over channel result lists (Cormack 2009, k=60). */
function fuse(lists) {
  const scores = new Map()
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    list.forEach((item, position) => {
      const id = idOf(item?.id)
      if (id === undefined) return
      const entry = scores.get(id) ?? { id, rrf: 0, channels: new Set(), bm25: undefined, hop: 0, shared: 0 }
      entry.rrf += 1 / (RRF_K + position + 1)
      if (typeof item.channel === 'string') entry.channels.add(item.channel)
      const bm25 = num(item.bm25)
      if (bm25 !== undefined && (entry.bm25 === undefined || bm25 < entry.bm25)) entry.bm25 = bm25
      if (typeof item.hop === 'number' && item.hop > entry.hop) entry.hop = item.hop
      if (typeof item.shared === 'number' && item.shared > entry.shared) entry.shared = item.shared
      scores.set(id, entry)
    })
  }
  return scores
}

function majorityDomain(items) {
  const counts = new Map()
  for (const item of items.slice(0, 10)) {
    const domain = item.domain
    if (typeof domain !== 'string' || domain.length === 0) continue
    counts.set(domain, (counts.get(domain) ?? 0) + 1)
  }
  if (counts.size === 0) return undefined
  let best
  let bestCount = 0
  for (const [domain, count] of counts) {
    if (count > bestCount) {
      best = domain
      bestCount = count
    }
  }
  const total = Math.min(items.length, 10)
  return bestCount / total >= 0.6 ? best : undefined
}

function maxSimilarity(item, chosen) {
  let best = 0
  for (const other of chosen) best = Math.max(best, jaccard(item.tokensSet, other.tokensSet))
  return best
}

/** Greedy MMR (Carbonell & Goldstein 1998), λ=0.7 (§9.2). */
function mmrSelect(items, { k, lambda = 0.7 }) {
  const remaining = [...items]
  const chosen = []
  while (chosen.length < k && remaining.length > 0) {
    let bestIndex = 0
    let bestValue = -Infinity
    for (let index = 0; index < remaining.length; index += 1) {
      const item = remaining[index]
      const value = lambda * item.score - (1 - lambda) * maxSimilarity(item, chosen)
      if (value > bestValue) {
        bestValue = value
        bestIndex = index
      }
    }
    chosen.push(remaining.splice(bestIndex, 1)[0])
  }
  return chosen
}

/**
 * Synonyms are OR-ed into every term, so a synonym that is itself a >5%
 * corpus term would turn a precise query into a full scan (the exact failure
 * mode measured in FEASIBILITY §2.2). Such synonyms are dropped; the original
 * term stays.
 */
function synonymFilter(db, corpus, ratioOption) {
  const ratio = num(ratioOption) ?? 0.05
  let total = 0
  try {
    total = Math.max(1, corpusSize(db, corpus === 'utt' ? 'utt' : 'fact'))
  } catch {
    total = 0
  }
  if (total === 0) return undefined
  return (synonym) => {
    try {
      return dfOf(db, synonym) / total <= ratio
    } catch {
      return true
    }
  }
}

function normaliseQuery(q, opts, { corpus = 'fact' } = {}) {
  if (q !== null && typeof q === 'object' && Array.isArray(q.groups)) return q
  return buildQuery(q, {
    db: opts.db,
    corpus,
    ratio: opts.dfPruneRatio,
    defaultDays: opts.windowDays,
    now: opts.now,
  })
}

/**
 * @param {any} db open Flywheel database
 * @param {string|object} q query text or a buildQuery() result
 * @param {{db?: any, k?: number, maxTokens?: number, now?: number, candidates?: number,
 *          graph?: boolean, hops?: number, mmr?: number, windowDays?: number,
 *          domain?: string, historical?: boolean, synonyms?: boolean,
 *          dfPruneRatio?: number}} [opts]
 * @returns {Array<{id: string, kind: 'fact', text: string, score: number, tokens: number,
 *                  trust: string, sources: Array<{ref: string, date: string}>,
 *                  channels: string[], features: object}>}
 */
export function search(db, q, opts = {}) {
  const now = num(opts.now) ?? Date.now()
  const k = clampInt(opts.k, 1, 20, 5)
  const maxTokens = num(opts.maxTokens) ?? 400
  const candidateLimit = clampInt(opts.candidates, 10, 500, 200)
  const query = normaliseQuery(q, { ...opts, db: opts.db ?? db, now })
  if (!Array.isArray(query.groups) || query.groups.length === 0) return []

  const expand = opts.synonyms !== false
  const allowSynonym = synonymFilter(db, 'fact', opts.dfPruneRatio)
  const segMatch = matchQuery(query.groups, { expand, allowSynonym })
  const rawMatch = matchQuery(query.groups, { expand, allowSynonym, minLength: 3, requireAll: true })
  const retrievalLimit = query.fellBack ? Math.min(500, candidateLimit * 2) : candidateLimit
  const order = query.fellBack ? 'none' : 'rank'

  let channelSeg = searchFts(db, { index: 'fact_seg', match: segMatch, limit: retrievalLimit, order })
  let channelRaw = rawMatch === undefined ? [] : searchFts(db, { index: 'fact_raw', match: rawMatch, limit: candidateLimit, order })
  // Channel A3: whole-CJK-run adjacency. The query tokenizer may drop filler
  // characters (so `分块上传` becomes `分 块 传` and no longer matches the
  // char-indexed `分 块 上 传`); this channel keeps every character of the run.
  const cjk = (opts.cjk === false ? [] : cjkPhrases(q))
    .map((phrase) => `"${phrase.replace(/"/g, '""')}"`)
    .slice(0, 4)
  const cjkMatch = cjk.length === 0 ? undefined : cjk.join(' AND ')
  let channelCjk = cjkMatch === undefined ? [] : searchFts(db, { index: 'fact_seg', match: cjkMatch, limit: candidateLimit, order: 'rank' })
  if (channelSeg.length === 0 && channelRaw.length === 0 && channelCjk.length === 0) return []

  for (const hit of channelSeg) hit.channel = 'A'
  for (const hit of channelRaw) hit.channel = 'A2'
  for (const hit of channelCjk) hit.channel = 'A3'

  let channelGraph = []
  if (opts.graph !== false) {
    const seeds = [...channelSeg.slice(0, 20), ...channelRaw.slice(0, 10)].map((hit) => hit.id)
    channelGraph = graphExpand(db, seeds, { hops: opts.hops === undefined ? 2 : opts.hops, limit: 100 }).map((entry) => ({
      ...entry,
      channel: 'C',
    }))
    for (const hit of channelGraph) hit.channel = 'C'
  }

  const fused = fuse([channelSeg, channelRaw, channelCjk, channelGraph])
  if (fused.size === 0) return []

  const rows = loadFacts(db, [...fused.keys()], now, { historical: opts.historical === true })
  const candidates = []
  for (const [id, entry] of fused) {
    const row = rows.get(id)
    if (row === undefined) continue
    // Junk never reaches injection: it is extraction residue, not evidence.
    if (String(row.provenance) === 'junk' || String(row.quality) === 'D') continue
    candidates.push({
      id,
      row,
      rrf: entry.rrf,
      channels: entry.channels,
      bm25: entry.bm25,
      hop: entry.hop,
      shared: entry.shared,
      text: factText(row),
    })
  }
  if (candidates.length === 0) return []
  // Time window: explicit time words always filter; a df-pruned (all-high-
  // frequency) query gets the default window (§9.2.2). If the filter would
  // erase every candidate we keep the unfiltered set — empty recall is a
  // quality bug, not a correctness win.
  const windowDays = num(opts.windowDays) !== undefined
    ? num(opts.windowDays)
    : query.days !== undefined
      ? query.timeWindowDays
      : query.fellBack
        ? query.timeWindowDays
        : undefined
  let windowed = candidates
  if (windowDays !== undefined) {
    const from = now - Math.max(1, windowDays) * DAY_MS
    const filtered = candidates.filter((candidate) => Number(candidate.row.valid_from ?? 0) >= from)
    if (filtered.length > 0) windowed = filtered
  }

  // bm25 normalisation (min-max; best bm25 is the most negative). Graph-only
  // candidates inherit a discounted share of the best direct match so an
  // associated fact is not structurally unable to enter the rerank.
  const directValues = windowed.filter((candidate) => candidate.bm25 !== undefined).map((candidate) => candidate.bm25)
  const bestBm25 = directValues.length > 0 ? Math.min(...directValues) : undefined
  const worstBm25 = directValues.length > 0 ? Math.max(...directValues) : undefined
  const directNorm = (value) => {
    if (bestBm25 === undefined || worstBm25 === undefined) return 0
    if (bestBm25 === worstBm25) return 1
    return (worstBm25 - value) / (worstBm25 - bestBm25)
  }

  const queryLang = query.lang ?? detectLang(String(typeof q === 'string' ? q : ''))
  const direct = windowed.filter((candidate) => candidate.bm25 !== undefined).sort((a, b) => a.bm25 - b.bm25)
  const inferredDomain = typeof opts.domain === 'string' ? opts.domain : majorityDomain(direct.map((candidate) => ({
    domain: candidate.row.domain,
  })))

  // Source conflicts inside the candidate set (same subject+predicate, different object).
  const spObjects = new Map()
  for (const candidate of windowed) {
    const key = `${String(candidate.row.subject)}\u0000${String(candidate.row.predicate)}`
    const set = spObjects.get(key) ?? new Set()
    set.add(String(candidate.row.object))
    spObjects.set(key, set)
  }

  const scored = []
  for (const candidate of windowed) {
    const row = candidate.row
    let bm25norm
    if (candidate.bm25 !== undefined) bm25norm = directNorm(candidate.bm25)
    else bm25norm = Math.pow(0.5, Math.max(1, candidate.hop)) * (directValues.length > 0 ? 1 : 0)

    const confidence = clamp(num(row.confidence) ?? 0.5, 0, 1)
    const recency = recencyScore(row.valid_from, row.predicate, now)
    const use = 1 - Math.exp(-Math.max(0, num(row.use_count) ?? 0))

    const factTokens = estimateTokens(candidate.text)
    const penalties = []
    if (String(row.status) === 'contested') penalties.push(['contested', 1])
    if (String(row.trust) === 'T3') penalties.push(['low_trust', 0.35])
    const key = `${String(row.subject)}\u0000${String(row.predicate)}`
    if ((spObjects.get(key)?.size ?? 0) > 1) penalties.push(['source_conflict', 0.5])
    const factLang = detectLang(`${row.subject} ${row.object}`)
    if ((queryLang === 'zh' || queryLang === 'en') && (factLang === 'zh' || factLang === 'en') && factLang !== queryLang) {
      penalties.push(['language', 0.3])
    }
    if (factTokens > MAX_CARD_TOKENS) penalties.push(['too_long', 0.3])
    if (inferredDomain !== undefined && typeof row.domain === 'string' && row.domain.length > 0 && row.domain !== inferredDomain) {
      penalties.push(['cross_domain', 0.4])
    }
    const penalty = clamp(penalties.reduce((sum, [, value]) => sum + value, 0), 0, 1)

    // cos is absent (no vectors): its 0.25 moves onto bm25 → 0.55 · bm25norm.
    const score = clamp(
      (RERANK_WEIGHTS.bm25 + RERANK_WEIGHTS.cos) * bm25norm
        + RERANK_WEIGHTS.conf * confidence
        + RERANK_WEIGHTS.recency * recency
        + RERANK_WEIGHTS.use * use
        + RERANK_WEIGHTS.quality * qualityWeight(row)
        - RERANK_WEIGHTS.penalty * penalty,
      0,
      1,
    )
    scored.push({
      id: candidate.id,
      row,
      text: candidate.text,
      tokens: factTokens,
      score,
      rrf: candidate.rrf,
      channels: candidate.channels,
      hop: candidate.hop,
      features: { bm25Norm: bm25norm, confidence, recency, use, penalty, penalties: penalties.map(([name]) => name) },
    })
  }

  // Deterministic ordering: score desc, then fused rank, then id.
  scored.sort((a, b) => b.score - a.score || b.rrf - a.rrf || a.id.localeCompare(b.id))

  // Dedupe by id and by meaning (identical subject+predicate+object).
  const seenIds = new Set()
  const seenMeaning = new Map()
  const unique = []
  for (const item of scored) {
    if (seenIds.has(item.id)) continue
    seenIds.add(item.id)
    const meaning = `${String(item.row.subject).trim().toLowerCase()}\u0000${String(item.row.predicate).trim().toLowerCase()}\u0000${String(item.row.object).trim().toLowerCase()}`
    const existing = seenMeaning.get(meaning)
    if (existing !== undefined) {
      for (const channel of item.channels) existing.channels.add(channel)
      continue
    }
    seenMeaning.set(meaning, item)
    unique.push(item)
  }

  for (const item of unique) item.tokensSet = tokenSet(item.text)

  const lambda = clamp(num(opts.mmr) ?? 0.7, 0, 1)
  const chosen = mmrSelect(unique, { k, lambda })
  chosen.sort((a, b) => b.score - a.score || b.rrf - a.rrf || a.id.localeCompare(b.id))

  const results = []
  let used = 0
  for (const item of chosen) {
    if (item.tokens > MAX_CARD_TOKENS) continue
    if (used + item.tokens > maxTokens) continue
    results.push({
      id: item.id,
      kind: 'fact',
      text: item.text,
      score: Number(item.score.toFixed(6)),
      tokens: item.tokens,
      trust: typeof item.row.trust === 'string' && item.row.trust.length > 0 ? item.row.trust : trustOf(item.row.source_kind),
      sources: [{ ref: String(item.row.source_ref ?? ''), date: isoDate(item.row.valid_from) }],
      channels: [...item.channels].sort(),
      features: { ...item.features, rrf: Number(item.rrf.toFixed(6)), hop: item.hop },
    })
    used += item.tokens
    if (results.length >= k) break
  }
  return results
}

/**
 * Deep recall channel D (JIT original utterances, §9.1): ≤5 hits, 2k chars each.
 * Bypasses the 60-token card shape because the point of this channel is fidelity.
 *
 * @returns {Array<{id: string, kind: 'utterance', text: string, score: number,
 *                  tokens: number, trust: string, sources: Array<{ref: string, date: string}>,
 *                  channels: string[], sessionId: string, seq: number, role: string}>}
 */
export function deep(db, q, opts = {}) {
  const now = num(opts.now) ?? Date.now()
  const limit = clampInt(opts.k, 1, 5, 5)
  const maxChars = clampInt(opts.maxChars, 64, 20_000, 2000)
  const query = normaliseQuery(q, { ...opts, db: opts.db ?? db, now }, { corpus: 'utt' })
  if (!Array.isArray(query.groups) || query.groups.length === 0) return []

  const allowSynonym = synonymFilter(db, 'utt', opts.dfPruneRatio)
  const segMatch = matchQuery(query.groups, { expand: opts.synonyms !== false, allowSynonym })
  const rawMatch = matchQuery(query.groups, { expand: opts.synonyms !== false, allowSynonym, minLength: 3, requireAll: true })
  const order = query.fellBack ? 'none' : 'rank'
  const seg = searchFts(db, { index: 'utt_seg', match: segMatch, limit: limit * 6, order })
  const raw = rawMatch === undefined ? [] : searchFts(db, { index: 'utt_raw', match: rawMatch, limit: limit * 6 })
  for (const hit of seg) hit.channel = 'D'
  for (const hit of raw) hit.channel = 'D'
  const fused = fuse([seg, raw])
  if (fused.size === 0) return []

  const rows = loadUtterances(db, [...fused.keys()], now)
  const ranked = [...fused.entries()]
    .filter(([id]) => rows.has(id))
    .map(([id, entry]) => ({ id, entry, row: rows.get(id) }))
    .sort((a, b) => b.entry.rrf - a.entry.rrf || a.id.localeCompare(b.id))
    .slice(0, limit)

  const topRrf = ranked.length > 0 ? ranked[0].entry.rrf : 1
  return ranked.map(({ id, entry, row }) => {
    const rawText = String(row.text ?? '')
    const text = rawText.length > maxChars ? `${rawText.slice(0, maxChars)}` : rawText
    return {
      id,
      kind: 'utterance',
      text,
      score: Number(clamp(entry.rrf / (topRrf || 1), 0, 1).toFixed(6)),
      tokens: estimateTokens(text),
      trust: typeof row.trust === 'string' && row.trust.length > 0 ? row.trust : 'T0',
      sources: [{ ref: `s:${String(row.session_id)}:${Number(row.seq)}`, date: isoDate(row.created_at) }],
      channels: ['D'],
      sessionId: String(row.session_id),
      seq: Number(row.seq),
      role: String(row.role ?? ''),
      truncated: rawText.length > maxChars,
    }
  })
}
