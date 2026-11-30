/**
 * Confidence calibration — the "打分" stage of offline curation (§11.2 stage 4,
 * §9.3 split-conformal, WBS T5.3).
 *
 * The stored `fact.confidence` is a *proxy* reward: it is built from source kind,
 * evidence count and stance caps, never from observed outcomes. Reward inflation
 * (2608.00017) is exactly the failure mode where a proxy is later mistaken for
 * ground truth, so the proxy is mapped onto measured adoption rate before it may
 * influence anything but retrieval ordering.
 *
 * What this module measures:
 * - `P(adopted | confidence)` as a fixed-bucket curve over the labels we already
 *   have locally;
 * - the bucket calibration error (ECE) and Brier score of the stored proxy;
 * - the abstention quantile q̂, reusing the split-conformal code of
 *   `abstain.js` (§9.3) so recall and calibration cannot drift apart;
 * - an isotonic (pool-adjacent-violators) fitted curve. Precision must be
 *   non-decreasing in confidence by definition, so the fitted values are what a
 *   consumer should map through — raw per-bin precision is reported for audit.
 *
 * Ground truth (deterministic, zero model calls — axiom A1):
 * - a fact is *contradicted* when a later write closed it as `contested` or
 *   `retracted` (§5.1); otherwise it counts as adopted;
 * - a `repair` observation, or a user edit with a negative rating, contradicts
 *   the most recent `assistant_claim` fact of the same session before it — the
 *   user explicitly said that claim was wrong (§6.2 signals).
 *
 * Storage: the whole curve is one JSON document in `meta['calibration.curve']`.
 * No schema change is needed, and a rebuild only re-runs this function (A2).
 */

import { calibrate as conformalCalibrate, DEFAULT_QHAT } from './abstain.js'
import { parseRef } from './refs.js'

/** Fixed bucket edges: 6 bins, wider at the bottom (proxy scores below 0.5 are near-random). */
export const BUCKETS = Object.freeze([0, 0.5, 0.6, 0.7, 0.8, 0.9, 1])

/** Number of bins described by `BUCKETS`. */
export const BUCKET_COUNT = BUCKETS.length - 1

/** `meta` key holding the serialised curve (no schema change). */
export const CURVE_KEY = 'calibration.curve'

/** Curve document version (bump only on incompatible shape changes). */
export const CURVE_VERSION = 1

/** Conformal coverage: keep 90% of facts answerable (§9.3). */
export const DEFAULT_COVERAGE = 0.9

/** Statuses that mean "this claim was later contradicted" (§5.1). */
export const CONTRADICTED_STATUSES = Object.freeze(['contested', 'retracted'])

const CORRECTION_KINDS = Object.freeze(['repair', 'reask', 'user_edit'])
const NEGATIVE_EDIT = /^(?:down|negative|bad|deleted)[:;]/i

function num(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function round6(value) {
  return Math.round(value * 1e6) / 1e6
}

/** Stable JSON: sorted keys, so two runs producing the same curve are byte-equal. */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonical(value[key])
    }
    return out
  }
  return value
}

function stableJson(value) {
  return JSON.stringify(canonical(value))
}

/** Index of the fixed bucket holding `confidence` (last bin is closed on the right). */
export function bucketIndex(confidence) {
  const value = clamp(num(confidence) ?? 0, 0, 1)
  for (let index = 0; index < BUCKET_COUNT - 1; index += 1) {
    if (value < BUCKETS[index + 1]) return index
  }
  return BUCKET_COUNT - 1
}

/** Empty bucket skeleton — always `BUCKET_COUNT` entries, so the shape is fixed. */
function emptyBuckets() {
  const out = []
  for (let index = 0; index < BUCKET_COUNT; index += 1) {
    const lo = BUCKETS[index]
    const hi = BUCKETS[index + 1]
    out.push({ bucket: hi, lo, hi, label: `${lo}-${hi}`, n: 0, precision: null, meanConfidence: null })
  }
  return out
}

/**
 * Bucket labelled samples into the fixed confidence bins.
 *
 * Empty bins are returned with `n: 0, precision: null, meanConfidence: null`
 * instead of being dropped: a caller must be able to see that the top bin has
 * no evidence yet, and the curve length stays stable across runs.
 *
 * @param {Array<{confidence: number, correct: boolean|number}>} samples
 * @returns {Array<{bucket: number, lo: number, hi: number, label: string, n: number,
 *   precision: number|null, meanConfidence: number|null}>}
 */
export function bucketize(samples) {
  const bins = emptyBuckets()
  const counts = bins.map(() => ({ n: 0, correct: 0, confidence: 0 }))
  for (const sample of Array.isArray(samples) ? samples : []) {
    if (sample === null || typeof sample !== 'object') continue
    const confidence = num(sample.confidence)
    if (confidence === undefined) continue
    const value = clamp(confidence, 0, 1)
    const index = bucketIndex(value)
    const tally = counts[index]
    tally.n += 1
    tally.confidence += value
    if (sample.correct === true || Number(sample.correct) === 1) tally.correct += 1
  }
  return bins.map((bin, index) => {
    const tally = counts[index]
    if (tally.n === 0) return bin
    return {
      ...bin,
      n: tally.n,
      precision: round6(tally.correct / tally.n),
      meanConfidence: round6(tally.confidence / tally.n),
    }
  })
}

/**
 * Pool-adjacent-violators isotonic regression, weighted by bin size.
 * Returns a Map<binIndex, fittedPrecision> covering only bins with data; the
 * resulting sequence is non-decreasing by construction.
 */
function isotonic(bins) {
  const blocks = []
  for (let index = 0; index < bins.length; index += 1) {
    const bin = bins[index]
    if (!(Number(bin.n) > 0) || bin.precision === null) continue
    blocks.push({ first: index, last: index, weight: Number(bin.n), sum: Number(bin.precision) * Number(bin.n) })
    while (blocks.length > 1) {
      const previous = blocks[blocks.length - 2]
      const current = blocks[blocks.length - 1]
      if (previous.sum / previous.weight <= current.sum / current.weight + 1e-12) break
      blocks.pop()
      blocks.pop()
      blocks.push({
        first: previous.first,
        last: current.last,
        weight: previous.weight + current.weight,
        sum: previous.sum + current.sum,
      })
    }
  }
  const fitted = new Map()
  for (const block of blocks) {
    const value = round6(block.sum / block.weight)
    for (let index = block.first; index <= block.last; index += 1) fitted.set(index, value)
  }
  return fitted
}

/**
 * Fit the calibration curve.
 *
 * @param {Array<{confidence: number, correct: boolean|number}>} samples
 * @param {{coverage?: number}} [options]
 * @returns {{buckets: Array<object>, brier: number, ece: number, n: number, qhat: number,
 *   coverage: number, contradicted: number, adopted: number, meanConfidence: number}}
 */
export function fit(samples, { coverage = DEFAULT_COVERAGE } = {}) {
  const clean = []
  for (const sample of Array.isArray(samples) ? samples : []) {
    if (sample === null || typeof sample !== 'object') continue
    const confidence = num(sample.confidence)
    if (confidence === undefined) continue
    clean.push({ confidence: clamp(confidence, 0, 1), correct: sample.correct === true || Number(sample.correct) === 1 ? 1 : 0 })
  }
  const buckets = bucketize(clean)
  const n = clean.length
  const contradicted = clean.filter((sample) => sample.correct === 0).length
  let brierSum = 0
  let confidenceSum = 0
  for (const sample of clean) {
    brierSum += (sample.confidence - sample.correct) ** 2
    confidenceSum += sample.confidence
  }
  const brier = n === 0 ? 0 : round6(brierSum / n)
  const meanConfidence = n === 0 ? 0 : round6(confidenceSum / n)
  let ece = 0
  if (n > 0) {
    for (const bin of buckets) {
      if (bin.n === 0) continue
      ece += (bin.n / n) * Math.abs(Number(bin.precision) - Number(bin.meanConfidence))
    }
    ece = round6(ece)
  }
  // q̂ reuses the split-conformal quantile of §9.3: the confidence threshold
  // below which 10% of facts sit, i.e. 90% coverage if we abstain below it.
  const qhat = conformalCalibrate(clean.map((sample) => sample.confidence), { coverage }).qhat
  const fitted = isotonic(buckets)
  return {
    buckets: buckets.map((bin, index) => ({
      ...bin,
      fitted: fitted.has(index) ? fitted.get(index) : null,
    })),
    brier,
    ece,
    n,
    qhat,
    coverage: clamp(num(coverage) ?? DEFAULT_COVERAGE, 0.5, 0.999),
    contradicted,
    adopted: n - contradicted,
    meanConfidence,
  }
}

/**
 * A correction observation that says "the previous claim was wrong".
 * `reask` alone only means "unclear", so it is not a contradiction.
 */
function isCorrection(observation) {
  const kind = String(observation.kind ?? '')
  if (kind === 'repair') return true
  if (kind === 'user_edit') return NEGATIVE_EDIT.test(String(observation.value ?? ''))
  return false
}

/**
 * Collect labelled samples from the database (§11.2 stage 4).
 *
 * Every fact contributes one sample: `correct = 0` when it was later closed as
 * contested/retracted, else `1`. Corrections observed after an assistant claim
 * flip that claim's label to 0 — that is the only local, deterministic evidence
 * that a stored assertion was actually wrong.
 *
 * Quarantined facts (instruction-shaped text, §14.4) are excluded: they were
 * never assertions we would adopt.
 *
 * @param {import('./db.js').Db} db
 * @param {{windowDays?: number, now?: number}} [options]
 */
export function collectSamples(db, { windowDays, now } = {}) {
  const at = num(now) ?? Date.now()
  const window = num(windowDays)
  const useWindow = window !== undefined && window > 0
  const facts = db.all(
    `SELECT id, subject, predicate, object, confidence, source_kind, source_ref, status,
            valid_from, recorded_at, quarantine
       FROM fact
      ORDER BY valid_from, id`,
  )
  const samples = []
  const bySession = new Map()
  let skipped = 0
  let excludedByWindow = 0
  for (const fact of facts) {
    if (Number(fact.quarantine) === 1) {
      skipped += 1
      continue
    }
    if (useWindow && Number(fact.recorded_at ?? fact.valid_from ?? 0) < at - window * 86_400_000) {
      excludedByWindow += 1
      continue
    }
    const confidence = num(fact.confidence)
    if (confidence === undefined) {
      skipped += 1
      continue
    }
    const contradicted = CONTRADICTED_STATUSES.includes(String(fact.status))
    const sample = {
      confidence: clamp(confidence, 0, 1),
      correct: contradicted ? 0 : 1,
      fact_id: fact.id,
      source_kind: String(fact.source_kind ?? ''),
      status: String(fact.status ?? ''),
      source_ref: String(fact.source_ref ?? ''),
    }
    samples.push(sample)
    const ref = parseRef(fact.source_ref)
    if (ref !== undefined && ref.kind === 'session') {
      const list = bySession.get(ref.sessionId) ?? []
      list.push({ seq: ref.seq, source_kind: sample.source_kind, sample })
      bySession.set(ref.sessionId, list)
    }
  }
  let adjusted = 0
  for (const list of bySession.values()) list.sort((a, b) => a.seq - b.seq)

  let observations = 0
  for (const observation of db.all(
    `SELECT session_id, seq, kind, value, weight
       FROM observation
      WHERE kind IN (${CORRECTION_KINDS.map(() => '?').join(',')})
      ORDER BY session_id, seq`,
    ...CORRECTION_KINDS,
  )) {
    if (!isCorrection(observation)) continue
    observations += 1
    const list = bySession.get(observation.session_id)
    if (list === undefined) continue
    let target
    for (const item of list) {
      if (item.seq >= Number(observation.seq)) break
      if (item.source_kind === 'assistant_claim') target = item
    }
    if (target !== undefined && target.sample.correct === 1) {
      target.sample.correct = 0
      adjusted += 1
    }
  }
  return {
    samples,
    meta: {
      facts: facts.length,
      samples: samples.length,
      contradicted: samples.filter((sample) => sample.correct === 0).length,
      adjusted,
      corrections: observations,
      skipped,
      excludedByWindow,
      windowDays: useWindow ? window : null,
    },
  }
}

/** Read the stored curve, or `null` when calibration never ran (or the JSON broke). */
export function readCurve(db) {
  try {
    const raw = db.meta(CURVE_KEY)
    if (raw === undefined || raw === null || raw === '') return null
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * Recompute the calibration curve from the local corpus and store it in
 * `meta['calibration.curve']` (§11.2 stage 4).
 *
 * Idempotent: if the fitted curve is unchanged the stored document (including
 * its `fitted_at` clock) is left untouched, so a re-run cannot churn the meta
 * table or a prompt prefix built from it.
 *
 * @param {import('./db.js').Db} db
 * @param {{now?: number, windowDays?: number, coverage?: number}} [options]
 * @returns {{written: boolean, curve: object}}
 */
export function applyCalibration(db, { now, windowDays, coverage = DEFAULT_COVERAGE } = {}) {
  const at = num(now) ?? Date.now()
  const collected = collectSamples(db, { windowDays, now: at })
  const fitted = fit(collected.samples, { coverage })
  const curve = {
    version: CURVE_VERSION,
    n: fitted.n,
    adopted: fitted.adopted,
    contradicted: fitted.contradicted,
    ece: fitted.ece,
    brier: fitted.brier,
    qhat: fitted.qhat,
    coverage: fitted.coverage,
    mean_confidence: fitted.meanConfidence,
    buckets: fitted.buckets,
    window_days: collected.meta.windowDays,
    source: {
      fact: collected.meta.facts,
      samples: collected.meta.samples,
      adjusted: collected.meta.adjusted,
      corrections: collected.meta.corrections,
      skipped: collected.meta.skipped,
      excluded_by_window: collected.meta.excludedByWindow,
    },
    fitted_at: at,
  }
  const previous = readCurve(db)
  if (previous !== null && stableJson({ ...previous, fitted_at: null }) === stableJson({ ...curve, fitted_at: null })) {
    return { written: false, curve: previous }
  }
  const text = stableJson(curve)
  db.tx(() => {
    db.setMeta(CURVE_KEY, text)
  })
  return { written: true, curve }
}

/**
 * Read the stored curve back and report on it — the evidence surface for
 * `/flywheel status`, the doctor and the T5.3 test.
 *
 * @param {import('./db.js').Db} db
 * @returns {{present: boolean, curve: object|null, n: number, ece: number, brier: number,
 *   qhat: number, coverage: number, monotone: boolean, fittedAt: number|null,
 *   buckets: Array<object>, report: string}}
 */
export function evaluate(db) {
  const curve = readCurve(db)
  if (curve === null) {
    return {
      present: false,
      curve: null,
      n: 0,
      ece: 0,
      brier: 0,
      qhat: DEFAULT_QHAT,
      coverage: DEFAULT_COVERAGE,
      monotone: false,
      fittedAt: null,
      buckets: [],
      report: `no calibration curve yet — confidence is an uncalibrated proxy, q̂ falls back to ${DEFAULT_QHAT}`,
    }
  }
  const buckets = Array.isArray(curve.buckets) ? curve.buckets : []
  const fitted = buckets.filter((bin) => bin.fitted !== null && bin.fitted !== undefined).map((bin) => Number(bin.fitted))
  let monotone = true
  for (let index = 1; index < fitted.length; index += 1) {
    if (fitted[index] + 1e-9 < fitted[index - 1]) monotone = false
  }
  const lines = [
    `n=${curve.n} adopted=${curve.adopted} contradicted=${curve.contradicted}`,
    `ECE=${Number(curve.ece).toFixed(4)} Brier=${Number(curve.brier).toFixed(4)} q̂=${Number(curve.qhat).toFixed(3)} coverage=${curve.coverage}`,
    `buckets: ${buckets.filter((bin) => Number(bin.n) > 0).map((bin) => `${bin.label} n=${bin.n} p=${Number(bin.precision).toFixed(2)} fitted=${bin.fitted === null ? '—' : Number(bin.fitted).toFixed(2)}`).join(' | ')}`,
    `monotone=${monotone} fitted_at=${curve.fitted_at} version=${curve.version}`,
  ]
  return {
    present: true,
    curve,
    n: Number(curve.n ?? 0),
    ece: Number(curve.ece ?? 0),
    brier: Number(curve.brier ?? 0),
    qhat: Number(curve.qhat ?? DEFAULT_QHAT),
    coverage: Number(curve.coverage ?? DEFAULT_COVERAGE),
    monotone,
    fittedAt: curve.fitted_at ?? null,
    buckets,
    report: lines.join('\n'),
  }
}

/**
 * Map a stored proxy confidence through the fitted curve (the §11.2 rule that
 * the stored score orders retrieval but never stands in for measured adoption).
 * Falls back to the input when the bin has no evidence.
 *
 * @param {number} confidence
 * @param {object|null} curve curve document (from `readCurve`/`applyCalibration`)
 */
export function mapConfidence(confidence, curve) {
  const value = clamp(num(confidence) ?? 0, 0, 1)
  if (curve === null || curve === undefined || !Array.isArray(curve.buckets)) return value
  const index = bucketIndex(value)
  const bin = curve.buckets[index]
  if (bin === undefined || bin === null) return value
  for (const candidate of [bin.fitted, bin.precision, bin.meanConfidence]) {
    const mapped = num(candidate)
    if (mapped !== undefined) return clamp(mapped, 0, 1)
  }
  return value
}
