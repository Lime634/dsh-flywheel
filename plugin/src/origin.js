/**
 * `origin` — the axis that separates the two outputs (ARCHITECTURE §1.5, T9.1).
 *
 *   authored  human-written or human-reviewed: `/flywheel note`, docs sources,
 *             migrated dsh-stack rows. Brief reads *only* these.
 *   observed  everything the capture/curation pipeline derived from sessions.
 *             Dataset reads both, but always labels which one a row came from.
 *
 * The column lives on `fact` (schema v4). Any code that inserts a fact must go
 * through `originForSourceKind()` or pass an explicit origin, so a new caller
 * cannot silently publish observed data into the Brief.
 */

export const ORIGINS = Object.freeze(['authored', 'observed'])

export const ORIGIN = Object.freeze({ AUTHORED: 'authored', OBSERVED: 'observed' })

/**
 * Human surfaces are authored by construction: docs/paragraph facts, the 503
 * migrated stack rows (`doc`) and the 4 real notes (`note`, T10.2). Everything
 * the capture/curation pipeline derives stays observed.
 */
const AUTHORED_SOURCE_KINDS = new Set(['doc', 'note'])

export function originForSourceKind(sourceKind) {
  return AUTHORED_SOURCE_KINDS.has(String(sourceKind ?? '')) ? ORIGIN.AUTHORED : ORIGIN.OBSERVED
}

/**
 * Coerce an arbitrary value to a legal origin.
 * @param {unknown} value
 * @param {'authored'|'observed'} [fallback]
 */
export function normalizeOrigin(value, fallback = ORIGIN.OBSERVED) {
  const text = String(value ?? '').trim().toLowerCase()
  if (text === ORIGIN.AUTHORED || text === ORIGIN.OBSERVED) return text
  return fallback === ORIGIN.AUTHORED ? ORIGIN.AUTHORED : ORIGIN.OBSERVED
}

export function isAuthored(value) {
  return normalizeOrigin(value) === ORIGIN.AUTHORED
}
