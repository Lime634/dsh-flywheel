/**
 * Abstention by split-conformal calibration (§9.3, WBS T4.5).
 *
 * Thresholds are measured, not guessed: `calibrate()` turns labelled recall
 * scores into the 90% coverage quantile q̂ (2502.19110). With no calibration
 * data the conservative default 0.55 is used. Near-ties inside `margin` are
 * returned as two conflicting pieces of evidence instead of silently picking
 * one (2310.00935 / 2402.14409).
 *
 * Pure functions; never throw.
 */

export const DEFAULT_QHAT = 0.55
export const DEFAULT_MARGIN = 0.05

function num(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function scoreOf(hit) {
  if (typeof hit === 'number') return num(hit)
  if (hit === null || typeof hit !== 'object') return undefined
  return num(hit.score)
}

/**
 * Split-conformal quantile: the score threshold such that `coverage` of
 * calibration cases are answered (score ≥ q̂). Finite-sample correction uses
 * ceil((n+1)·(1−coverage)); with no data it returns the conservative default.
 *
 * @param {number[]} scores calibration scores (higher = more confident)
 * @param {{coverage?: number}} [options]
 * @returns {{qhat: number, n: number, coverage: number}}
 */
export function calibrate(scores, { coverage = 0.9 } = {}) {
  const cov = clamp(num(coverage) ?? 0.9, 0.5, 0.999)
  const values = (Array.isArray(scores) ? scores : [])
    .map((value) => num(value))
    .filter((value) => value !== undefined)
    .sort((a, b) => a - b)
  const n = values.length
  if (n === 0) return { qhat: DEFAULT_QHAT, n: 0, coverage: cov }
  const index = clamp(Math.ceil((n + 1) * (1 - cov)) - 1, 0, n - 1)
  return { qhat: Number(values[index].toFixed(6)), n, coverage: cov }
}

/**
 * Decide whether the retrieved evidence is answerable.
 *
 * - no hits → `empty`
 * - best score below q̂ → `below_threshold` (abstain: no evidence returned)
 * - two hits within `margin` of the best → `ambiguous`, both returned with
 *   `conflict: true`; the caller must present both, never one.
 * - otherwise → `ok` with the single best hit.
 *
 * @param {Array<{score: number}|number>} hits
 * @param {{qhat?: number, margin?: number}} [options]
 * @returns {{answer: boolean, reason: 'empty'|'below_threshold'|'ambiguous'|'ok', hits: any[]}}
 */
export function decide(hits, { qhat = DEFAULT_QHAT, margin = DEFAULT_MARGIN } = {}) {
  const threshold = num(qhat) ?? DEFAULT_QHAT
  const window = Math.max(0, num(margin) ?? DEFAULT_MARGIN)
  const list = []
  const seen = new Set()
  for (const hit of Array.isArray(hits) ? hits : []) {
    const score = scoreOf(hit)
    if (score === undefined) continue
    const id = hit !== null && typeof hit === 'object' ? hit.id : undefined
    if (id !== undefined && seen.has(id)) continue
    if (id !== undefined) seen.add(id)
    list.push({ hit, score })
  }
  if (list.length === 0) return { answer: false, reason: 'empty', hits: [] }

  list.sort((a, b) => b.score - a.score)
  const best = list[0].score
  if (best < threshold) return { answer: false, reason: 'below_threshold', hits: [] }

  const tied = list.filter((entry) => best - entry.score <= window + 1e-9)
  if (tied.length > 1) {
    return {
      answer: false,
      reason: 'ambiguous',
      hits: tied.map(({ hit, score }) => {
        const value = typeof hit === 'object' && hit !== null ? { ...hit } : { score }
        value.score = score
        value.conflict = true
        return value
      }),
    }
  }
  return { answer: true, reason: 'ok', hits: [typeof list[0].hit === 'object' && list[0].hit !== null ? list[0].hit : { score: best }] }
}
