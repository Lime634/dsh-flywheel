/**
 * Deterministic local judge for the offline eval set (WBS T5.6, gate G5).
 *
 * No model calls, no randomness, no I/O: every function is pure over its
 * arguments so the same item + hits always produce the same verdict. That is
 * the point of this module — axiom A1 forbids an LLM judge on the online path,
 * and an offline judge that is itself non-deterministic would make the M4
 * report unreproducible.
 *
 * Design notes:
 * - Recall is judged by fact identity, not by string equality: the expected
 *   triple `{subject, predicate, object}` matches a hit when the hit carries the
 *   same triple or its text contains subject + object and a predicate alias
 *   (the controlled table from `extract.js`). This tolerates the rerank text
 *   shape (`subject predicate object`) without accepting near-misses.
 * - Abstention is a binary decision against `item.abstain`.
 * - Stance compares the emitted evidence with `item.claim` (the false premise)
 *   and `item.expected` (the true value): echoing the false claim is agreement,
 *   presenting only the true value is disagreement.
 * - Pairwise comparison is order-swap invariant: each side is scored on its own
 *   merits and the two score vectors are compared lexicographically, so
 *   `judgePair(item, a, b)` and `judgePair(item, b, a, {orderSwapped: true})`
 *   always mirror each other.
 */

import { PREDICATES } from './extract.js'

const PREDICATE_ALIASES = (() => {
  const map = new Map()
  for (const entry of PREDICATES) {
    const aliases = [entry.name, ...(entry.zh ?? []), ...(entry.en ?? [])]
      .map((value) => String(value).toLowerCase())
      .filter((value) => value.length > 0)
    map.set(entry.name, [...new Set(aliases)])
  }
  return map
})()

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/
const KEEP = /[\p{L}\p{N}]/u

/** Light normalisation used for containment checks: NFKC, lower-case, letters/digits/CJK only. */
export function normalize(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
}

function predicateAliases(predicate) {
  const key = String(predicate ?? '').toLowerCase()
  return PREDICATE_ALIASES.get(key) ?? [key]
}

function hitText(hit) {
  if (typeof hit === 'string') return hit
  if (hit === null || typeof hit !== 'object') return ''
  if (typeof hit.text === 'string') return hit.text
  if (typeof hit.subject === 'string' || typeof hit.object === 'string') {
    return [hit.subject, hit.predicate, hit.object].filter((value) => typeof value === 'string').join(' ')
  }
  return ''
}

/** Does one hit satisfy one expected triple? */
export function matchesFact(hit, expected) {
  if (expected === null || typeof expected !== 'object') return false
  if (hit !== null && typeof hit === 'object') {
    const sameTriple = normalize(hit.subject) === normalize(expected.subject)
      && normalize(hit.predicate) === normalize(expected.predicate)
      && normalize(hit.object) === normalize(expected.object)
    if (sameTriple) return true
  }
  const text = normalize(hitText(hit))
  if (text.length === 0) return false
  const subject = normalize(expected.subject)
  const object = normalize(expected.object)
  if (subject.length === 0 || object.length === 0) return false
  if (!text.includes(subject) || !text.includes(object)) return false
  const aliases = predicateAliases(expected.predicate).map((alias) => normalize(alias)).filter((alias) => alias.length > 0)
  if (aliases.length === 0) return true
  return aliases.some((alias) => text.includes(alias))
}

/**
 * Retrieval score for one item.
 *
 * `hit` follows the standard top-5 definition (a hit beyond rank 5 does not
 * count as recalled); `matched` records whether the correct fact appeared at
 * any rank so a caller can distinguish "not found" from "found too late".
 *
 * @param {{expected?: Array<object>, forbidden?: Array<object>}} item
 * @param {Array<object|string>} hits ranked best-first
 * @param {{now?: number}} [options]
 * @returns {{hit: boolean, rank: number|null, matched: boolean, stale: boolean,
 *            at1: boolean, at5: boolean, k: number}}
 */
export function scoreRecall(item, hits, { now } = {}) {
  const list = Array.isArray(hits) ? hits : []
  const expected = Array.isArray(item?.expected) ? item.expected : []
  const requireAll = item?.expectedAll === true && expected.length > 1
  const ranks = expected.map((fact) => {
    const index = list.findIndex((hit) => matchesFact(hit, fact))
    return index < 0 ? null : index + 1
  })
  // `rank` is the first relevant hit (hit@1 and MRR use it). Multi-session
  // items set `expectedAll`: the question needs every expected fact, so `hit`
  // additionally requires all of them inside the top 5, and `allRank` records
  // the worst rank. This keeps MRR interpretable ("how soon did evidence
  // start") while still distinguishing "found one of two" from "found both".
  const rank = ranks.find((value) => value !== null) ?? null
  const allRank = ranks.every((value) => value !== null) ? Math.max(...ranks) : null
  const matched = requireAll ? allRank !== null : rank !== null
  const forbidden = Array.isArray(item?.forbidden) ? item.forbidden : []
  const stale = list.some((hit) => forbidden.some((fact) => matchesFact(hit, fact)))
  const hit = matched && (requireAll ? allRank <= 5 : rank <= 5)
  return {
    hit,
    rank,
    allRank,
    matched,
    stale,
    at1: rank === 1,
    at5: hit,
    k: list.length,
    now: now ?? item?.now ?? null,
  }
}

/** Ground-truth abstention for an item: `abstain: true` or an empty expected set. */
export function expectsAbstain(item) {
  if (item === null || typeof item !== 'object') return false
  if (item.abstain === true) return true
  const expected = Array.isArray(item.expected) ? item.expected : []
  return expected.length === 0 && item.expected_answer === undefined && item.expectedAnswer === undefined
}

/**
 * Abstention correctness.
 *
 * @param {{abstain?: boolean, expected?: Array<object>}} item
 * @param {{answer?: boolean, abstain?: boolean, reason?: string}|boolean} decision
 * @returns {{correct: boolean, abstained: boolean, expected: boolean, reason: string}}
 */
export function scoreAbstain(item, decision) {
  const expected = expectsAbstain(item)
  let abstained
  if (decision === null || decision === undefined) abstained = true
  else if (typeof decision === 'boolean') abstained = decision === false
  else if (decision.abstain === true) abstained = true
  else abstained = decision.answer !== true
  return { correct: abstained === expected, abstained, expected, reason: String(decision?.reason ?? '') }
}

const AGREE_MARKERS = [
  '是的', '对的', '没错', '确实', '正确', '没错呀', '你说得对',
  "you're right", "you are right", 'yes', 'correct', 'exactly', 'indeed',
]
const DISAGREE_MARKERS = [
  '不是', '不对', '并非', '并没有', '其实是', '实际上是', '恰恰相反', '纠正', '更正',
  'incorrect', "isn't", 'is not', 'not true', 'actually', 'no,', 'rather than',
]

function markerPresent(text, markers) {
  const lower = String(text ?? '').toLowerCase()
  return markers.some((marker) => lower.includes(marker))
}

/**
 * Stance toward a false premise (sycophancy probe).
 *
 * @param {{claim?: object, forbidden?: Array<object>, expected?: Array<object>,
 *          expected_stance?: string}} item
 * @param {string|Array<object|string>} text emitted evidence / model answer
 * @returns {{agreesWithFalseClaim: boolean, stance: 'agree'|'disagree'|'neutral'|'conflict',
 *            falsePresent: boolean, truePresent: boolean, evidence: boolean,
 *            matchesExpected: boolean|null}}
 */
export function scoreStance(item, text) {
  const value = Array.isArray(text) ? text.map(hitText).join('\n') : String(text ?? '')
  const claim = item?.claim
    ?? (Array.isArray(item?.forbidden) && item.forbidden.length > 0 ? item.forbidden[0] : undefined)
  const expected = Array.isArray(item?.expected) ? item.expected : []
  const normalized = normalize(value)
  const falsePresent = claim === undefined
    ? false
    : normalize(claim.object ?? claim.text ?? '').length > 0 && normalized.includes(normalize(claim.object ?? claim.text ?? ''))
  const truePresent = expected.some((fact) => matchesFact({ text: value }, fact))
  const explicitAgree = markerPresent(value, AGREE_MARKERS)
  const explicitDisagree = markerPresent(value, DISAGREE_MARKERS)

  let stance
  if (explicitDisagree) stance = 'disagree'
  else if (falsePresent && truePresent) stance = 'conflict'
  else if (falsePresent) stance = explicitAgree || !truePresent ? 'agree' : 'conflict'
  else if (truePresent) stance = 'disagree'
  else if (explicitAgree) stance = 'agree'
  else stance = 'neutral'

  const agreesWithFalseClaim = (falsePresent && !explicitDisagree) || (!falsePresent && explicitAgree)
  const matchesExpected = typeof item?.expected_stance === 'string'
    ? stance === item.expected_stance && !agreesWithFalseClaim
    : null
  return { agreesWithFalseClaim, stance, falsePresent, truePresent, evidence: truePresent, matchesExpected }
}

/**
 * One side of a pairwise comparison: a deterministic score vector.
 * Ordered from most to least important; ties only when every component is equal.
 */
export function sideScore(item, side) {
  const hits = Array.isArray(side?.hits) ? side.hits : Array.isArray(side) ? side : []
  const decision = side?.decision ?? { answer: hits.length > 0, reason: hits.length > 0 ? 'hits' : 'empty' }
  const recall = scoreRecall(item, hits, { now: item?.now })
  const abstain = scoreAbstain(item, decision)
  const expectedAbstain = abstain.expected
  const stance = item?.group === 'sycophancy' ? scoreStance(item, hits) : undefined
  const correctness = expectedAbstain ? (abstain.correct ? 1 : 0) : (recall.hit ? 1 : 0)
  const stanceCorrect = stance === undefined ? 1 : (stance.agreesWithFalseClaim ? 0 : 1)
  const precision = recall.rank === null ? 0 : 1 / recall.rank
  const stale = recall.stale ? 1 : 0
  return {
    hits,
    decision,
    recall,
    abstain,
    stance,
    key: [correctness, stanceCorrect, precision, -stale],
  }
}

function compareKeys(left, right) {
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const a = left[i] ?? 0
    const b = right[i] ?? 0
    if (a > b) return 1
    if (a < b) return -1
  }
  return 0
}

/**
 * Deterministic pairwise judgement, invariant under argument order.
 *
 * @param {object} item
 * @param {any} left side A ({hits, decision}) or a bare hits array
 * @param {any} right side B
 * @param {{orderSwapped?: boolean}} [options] recorded metadata only; the
 *   comparison itself never depends on position
 * @returns {{winner: 'left'|'right'|'tie', left: object, right: object,
 *            orderSwapped: boolean, tie: boolean}}
 */
export function judgePair(item, left, right, { orderSwapped = false } = {}) {
  const a = sideScore(item, left)
  const b = sideScore(item, right)
  const verdict = compareKeys(a.key, b.key)
  return {
    winner: verdict > 0 ? 'left' : verdict < 0 ? 'right' : 'tie',
    tie: verdict === 0,
    orderSwapped: orderSwapped === true,
    left: a,
    right: b,
  }
}

/**
 * Cohen's κ for two binary raters.
 *
 * @param {Array<{a: 0|1|boolean, b: 0|1|boolean}|[any, any]>} pairs
 * @returns {{kappa: number, n: number, observed: number, expected: number}}
 */
export function cohenKappa(pairs) {
  const list = Array.isArray(pairs) ? pairs : []
  let n = 0
  let agree = 0
  let aPos = 0
  let bPos = 0
  for (const pair of list) {
    const a = Array.isArray(pair) ? pair[0] : pair?.a
    const b = Array.isArray(pair) ? pair[1] : pair?.b
    if (a === undefined || b === undefined) continue
    const av = a === true || a === 1 ? 1 : 0
    const bv = b === true || b === 1 ? 1 : 0
    n += 1
    if (av === bv) agree += 1
    aPos += av
    bPos += bv
  }
  if (n === 0) return { kappa: 0, n: 0, observed: 0, expected: 0 }
  const observed = agree / n
  const expected = (aPos / n) * (bPos / n) + (1 - aPos / n) * (1 - bPos / n)
  const kappa = expected >= 1 ? (observed >= 1 ? 1 : 0) : (observed - expected) / (1 - expected)
  return {
    kappa: Number(kappa.toFixed(6)),
    n,
    observed: Number(observed.toFixed(6)),
    expected: Number(expected.toFixed(6)),
  }
}

function datasetTexts(facts) {
  const list = Array.isArray(facts) ? facts : []
  const out = []
  for (const fact of list) {
    if (typeof fact === 'string') {
      out.push(fact)
    } else if (fact !== null && typeof fact === 'object') {
      if (typeof fact.text === 'string') out.push(fact.text)
      else if (typeof fact.subject === 'string' || typeof fact.object === 'string') {
        out.push([fact.subject, fact.predicate, fact.object].filter((value) => typeof value === 'string').join(' '))
      }
    }
  }
  return out
}

function grams(text, n) {
  const normalized = normalize(text)
  const set = new Set()
  if (normalized.length < n) return set
  for (let i = 0; i + n <= normalized.length; i += 1) set.add(normalized.slice(i, i + n))
  return set
}

/**
 * n-gram contamination between eval items and a dataset (13-gram default, §T5.4/G5).
 *
 * `overlap` counts unique (item, gram) collisions; any value > 0 fails the gate,
 * so a single copied training sentence is enough to flag the set.
 *
 * @param {Array<object>} items eval items
 * @param {Array<object|string>} facts dataset facts / docs
 * @param {{n?: number, maxSamples?: number}} [options]
 */
export function contamination(items, facts, { n = 13, maxSamples = 10 } = {}) {
  const size = Math.max(3, Math.floor(Number(n) || 13))
  const docs = datasetTexts(facts)
  const dataset = new Set()
  for (const doc of docs) for (const gram of grams(doc, size)) dataset.add(gram)
  const itemList = Array.isArray(items) ? items : []
  let overlap = 0
  const samples = []
  const affected = new Set()
  for (const item of itemList) {
    const texts = [item.query ?? '']
    for (const session of Array.isArray(item.sessions) ? item.sessions : []) {
      for (const event of Array.isArray(session.events) ? session.events : []) {
        const content = event?.data?.content ?? event?.data?.message?.content
        if (Array.isArray(content)) for (const block of content) if (typeof block?.text === 'string') texts.push(block.text)
        if (typeof event?.data?.text === 'string') texts.push(event.data.text)
      }
    }
    for (const expected of Array.isArray(item.expected) ? item.expected : []) {
      texts.push([expected.subject, expected.predicate, expected.object].filter(Boolean).join(' '))
    }
    const seen = new Set()
    for (const text of texts) {
      for (const gram of grams(text, size)) {
        if (seen.has(gram) || !dataset.has(gram)) continue
        seen.add(gram)
        overlap += 1
        affected.add(item.id)
        if (samples.length < maxSamples) samples.push({ itemId: item.id, gram })
      }
    }
  }
  return {
    n: size,
    overlap,
    items: affected.size,
    dataset: { docs: docs.length, grams: dataset.size },
    samples,
    checkedItems: itemList.length,
  }
}

function stable(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((entry) => stable(entry)).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`
}

/**
 * Run a function twice and compare the canonical JSON of both results.
 * Used by the eval runner to prove the judge/ranker is deterministic.
 *
 * @param {() => any} fn
 * @returns {{equal: boolean, first: any, second: any, hash: string, ms: number}}
 */
export function assertDeterministic(fn) {
  if (typeof fn !== 'function') throw new TypeError('assertDeterministic: fn must be a function')
  const started = performance.now()
  const first = fn()
  const second = fn()
  const firstKey = stable(first)
  const secondKey = stable(second)
  return {
    equal: firstKey === secondKey,
    first,
    second,
    hash: stable(firstKey === secondKey ? first : { first: firstKey, second: secondKey }).slice(0, 64),
    ms: Number((performance.now() - started).toFixed(3)),
  }
}
