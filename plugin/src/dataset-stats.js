/**
 * Panel-side Dataset ledger (WBS-T10.7, ARCHITECTURE §1.5 / §12).
 *
 * The panel must show the same quality split the exporter enforces without
 * importing `train/export.mjs` (the plugin package does not ship `train/`).
 * This module therefore reuses the one classifier (`quality.js`) and the one
 * split function (`split.js`), and applies the same tier + role gates; the
 * pipeline-only stages (13-gram, PII, dedupe, quota) are reported by the export
 * manifest, not duplicated here. Numbers are labelled as "eligible", never as
 * "exported".
 *
 * Pure read: no writes, no FTS rebuild, no model.
 */

import { classifyQuality, normalizeQuality, QUALITY_TIERS, averageLength, headingRatio, provenanceFor } from './quality.js'
import { normalizeRole, roleForSourceKind } from './role.js'
import { normalizeOrigin, originForSourceKind } from './origin.js'
import { splitOf } from './split.js'

const EXPORTABLE_ROLES = new Set(['user', 'tool'])
const QUALITY = new Set(['A', 'B'])

function qualityOf(row, text) {
  if (row.quality !== undefined && row.quality !== null) return normalizeQuality(row.quality)
  return classifyQuality(text, {
    source_kind: row.source_kind,
    source_ref: row.source_ref,
    valid_from: row.valid_from,
  }).tier
}

/**
 * @param {any} db
 * @param {{now?: number, seed?: number}} [options]
 */
export function datasetStats(db, { now = Date.now(), seed = 7 } = {}) {
  const candidates = []
  for (const row of db.all(
    `SELECT id, subject, predicate, object, source_kind, source_ref, origin, quality, role,
            quality_score, provenance, confidence, status, valid_to, quarantine, valid_from
       FROM fact ORDER BY id`,
  )) {
    const live =
      row.status === 'active' &&
      (row.valid_to === null || row.valid_to === undefined || Number(row.valid_to) > now) &&
      Number(row.quarantine ?? 0) !== 1
    const text = [row.subject, row.predicate, row.object].filter((part) => typeof part === 'string').join(' ')
    candidates.push({
      id: row.id,
      kind: 'fact',
      text,
      origin: normalizeOrigin(row.origin, originForSourceKind(row.source_kind)),
      quality: qualityOf(row, row.object ?? text),
      quality_score: row.quality_score === undefined || row.quality_score === null
        ? undefined
        : Number(row.quality_score),
      provenance: row.provenance ?? provenanceFor(row),
      role: normalizeRole(row.role ?? roleForSourceKind(row.source_kind)),
      live,
      valid_from: Number(row.valid_from ?? 0),
    })
  }
  for (const row of db.all('SELECT id, role, text, quarantine, created_at FROM utterance ORDER BY id')) {
    const text = String(row.text ?? '')
    candidates.push({
      id: row.id,
      kind: 'utterance',
      text,
      origin: 'observed',
      quality: classifyQuality(text, { source_kind: 'user_assert', source_ref: 's:x:1', valid_from: row.created_at }).tier,
      role: normalizeRole(row.role),
      live: Number(row.quarantine ?? 0) !== 1,
      valid_from: Number(row.created_at ?? 0),
    })
  }
  for (const row of db.all('SELECT id, summary, created_at FROM episode ORDER BY id')) {
    const text = String(row.summary ?? '')
    candidates.push({
      id: row.id,
      kind: 'episode',
      text,
      origin: 'observed',
      quality: classifyQuality(text, { source_kind: 'episode', source_ref: 's:x:1', valid_from: row.created_at }).tier,
      role: 'tool',
      live: true,
      valid_from: Number(row.created_at ?? 0),
    })
  }

  // v6: the stored tier is derived from score + provenance (shorter usable
  // facts become B), so keep the same A/B + role gate as the exporter.
  const eligible = candidates.filter(
    (row) => row.live && QUALITY.has(row.quality) && EXPORTABLE_ROLES.has(row.role),
  )
  const byQuality = emptyQualityCounts()
  const byOrigin = { authored: 0, observed: 0 }
  const byRole = {}
  for (const row of eligible) {
    byQuality[row.quality] = (byQuality[row.quality] ?? 0) + 1
    byOrigin[row.origin] = (byOrigin[row.origin] ?? 0) + 1
    byRole[row.role] = (byRole[row.role] ?? 0) + 1
  }
  let train = 0
  let val = 0
  for (const row of eligible) {
    if (splitOf(row.id, seed) === 'val') val += 1
    else train += 1
  }
  const lowQuality = candidates.filter((row) => row.quality === 'C' || row.quality === 'D' || row.provenance === 'reference' || row.provenance === 'junk')
  const texts = eligible.map((row) => row.text)
  return {
    candidates: candidates.length,
    rows: eligible.length,
    eligible: eligible.length,
    by_origin: byOrigin,
    by_quality: byQuality,
    by_role: Object.fromEntries(Object.keys(byRole).sort().map((role) => [role, byRole[role]])),
    authored_ratio: eligible.length === 0 ? 0 : Math.round((byOrigin.authored / eligible.length) * 1000) / 1000,
    low_quality_count: lowQuality.length,
    avg_len: averageLength(texts),
    heading_ratio: headingRatio(texts),
    train,
    val,
    generated_at: new Date(now).toISOString(),
  }
}

function emptyQualityCounts() {
  return Object.fromEntries(QUALITY_TIERS.map((tier) => [tier, 0]))
}
