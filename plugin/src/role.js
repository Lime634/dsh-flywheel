/**
 * Role labels for Dataset rows (WBS-T10.1 / T10.6, ARCHITECTURE §12.1).
 *
 * Training corpora carry a `role` per row so the pipeline can (a) reject
 * model-generated targets by default (Curse of Recursion) and (b) report the
 * role mix in the datasheet. Facts made by a human, a tool, or the assistant
 * are distinguishable from their `source_kind`/`role`; the Dataset gate never
 * exports a row whose role is unknown.
 *
 * Pure module: no db, no fs.
 */

export const ROLES = Object.freeze(['user', 'assistant', 'tool'])

export const ROLE_BY_SOURCE_KIND = Object.freeze({
  user_assert: 'user',
  doc: 'user',
  note: 'user',
  inferred: 'user',
  tool_output: 'tool',
  assistant_claim: 'assistant',
  episode: 'tool',
})

/** Coerce an arbitrary value; `system` is assistant-generated, everything else unknown. */
export function normalizeRole(value, fallback = undefined) {
  const text = String(value ?? '').trim().toLowerCase()
  if (text === 'user' || text === 'assistant' || text === 'tool') return text
  if (text === 'system') return 'assistant'
  // A caller-supplied fallback lets a migration keep the inferred role for a
  // legacy NULL column without treating the NULL as an unknown label.
  const fallbackText = String(fallback ?? '').trim().toLowerCase()
  if (fallbackText === 'user' || fallbackText === 'assistant' || fallbackText === 'tool') return fallbackText
  if (fallbackText === 'system') return 'assistant'
  return 'unknown'
}

/** Infer the role of a fact from its source kind; never guessed beyond that map. */
export function roleForSourceKind(sourceKind) {
  return ROLE_BY_SOURCE_KIND[String(sourceKind ?? '').trim().toLowerCase()] ?? 'unknown'
}

/** Roles the exporter ships by default (assistant needs an explicit opt-in). */
export const DEFAULT_EXPORT_ROLES = Object.freeze(['user', 'tool'])
