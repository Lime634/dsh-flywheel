/**
 * Bitemporal persistence (ARCHITECTURE §5.1, WBS T3.6).
 *
 * The only place that writes `fact` rows. The rules are deliberately narrow:
 * - update = close the old row (`valid_to`, `superseded_by`) and insert a new
 *   one; old *content* columns are never touched (asserted by the tests);
 * - retraction = old row `status='retracted'`;
 * - conflict = loser row `status='contested'`;
 * - `recorded_at` is transaction time (`now`), `valid_from/to` are world time.
 *
 * Every insert also writes the entity graph edges (`fact_entity`) and both FTS
 * indexes, so a fact row and its derived layers cannot diverge.
 */

import { segmentText, sha256 } from './text.js'
import { trustOf } from './protocol.js'
import { normalizeOrigin, originForSourceKind } from './origin.js'
import { evaluateFact, normalizeQuality, normalizeUsage, usageForTier } from './quality.js'
import { normalizeRole, roleForSourceKind } from './role.js'
import { indexFact } from './index.js'
import {
  classifyEntity,
  decideDraft,
  factId,
  resolveEntity,
} from './resolve.js'

const INSERT_FACT = `INSERT INTO fact(
  id, subject, predicate, object, polarity, confidence, source_kind, source_ref, origin,
  quality, quality_score, provenance, usage, role,
  seg, domain, trust, quarantine, valid_from, valid_to, recorded_at, superseded_by, status, hash
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function round3(value) {
  return Math.round(value * 1000) / 1000
}

function normalizeDraft(draft, now) {
  const subject = String(draft.subject ?? '').trim()
  const predicate = String(draft.predicate ?? '').trim()
  const object = String(draft.object ?? '').trim()
  if (subject.length === 0 || predicate.length === 0 || object.length === 0) {
    throw new TypeError('temporal.applyDraft: subject/predicate/object are required')
  }
  const sourceKind = String(draft.source_kind ?? 'inferred')
  const sourceRef = String(draft.source_ref ?? '')
  const validFrom = Number(draft.valid_from ?? now)
  // T10.1: the write path is the one place that assigns quality/usage/role, so
  // no caller can insert a fact that silently bypasses the Brief/Dataset gates.
  // An explicit tier wins (migrations, imported notes); otherwise the
  // deterministic classifier decides.
  const explicitQuality = draft.quality === undefined || draft.quality === null
    ? undefined
    : normalizeQuality(draft.quality)
  const origin = normalizeOrigin(draft.origin, originForSourceKind(sourceKind))
  const confidence = round3(clamp(Number(draft.confidence ?? 0.5), 0, 0.95))
  const profile = evaluateFact(object, {
    subject,
    source_kind: sourceKind,
    source_ref: sourceRef,
    origin,
    confidence,
    valid_from: validFrom,
  })
  const quality = explicitQuality ?? profile.tier
  const qScore = quality === 'A' ? Math.max(profile.score, 0.9) : quality === 'B' ? Math.max(profile.score, 0.65) : profile.score
  const provenance = draft.provenance ?? profile.provenance
  const usage = draft.usage === undefined || draft.usage === null
    ? usageForTier(quality)
    : normalizeUsage(draft.usage)
  return {
    ...draft,
    subject,
    predicate,
    object,
    polarity: Number(draft.polarity ?? 1) === 0 ? 0 : 1,
    confidence,
    source_kind: sourceKind,
    source_ref: sourceRef,
    // T9.1: `doc` facts are authored by construction; everything else observed
    // unless the caller says otherwise (`/flywheel note` passes 'authored').
    origin,
    quality,
    quality_score: Math.round(qScore * 1000) / 1000,
    provenance,
    usage,
    role: normalizeRole(draft.role ?? roleForSourceKind(sourceKind)),
    valid_from: validFrom,
  }
}

function insertFact(db, draft, { now, status }) {
  const id = factId(draft)
  if (db.get('SELECT 1 AS ok FROM fact WHERE id = ?', id) !== undefined) return undefined
  const seg = segmentText(`${draft.subject} ${draft.predicate} ${draft.object}`)
  db.run(
    INSERT_FACT,
    id,
    draft.subject,
    draft.predicate,
    draft.object,
    draft.polarity,
    draft.confidence,
    draft.source_kind,
    draft.source_ref,
    draft.origin,
    draft.quality,
    draft.quality_score,
    draft.provenance,
    draft.usage,
    draft.role,
    seg,
    draft.domain === undefined ? null : String(draft.domain),
    trustOf(draft.source_kind),
    draft.quarantine === true || Number(draft.quarantine) === 1 ? 1 : 0,
    draft.valid_from,
    null,
    now,
    null,
    status,
    sha256(`${draft.subject}\u0000${draft.predicate}\u0000${draft.object}\u0000${draft.polarity}`),
  )
  // Entity graph edges (§9.2 channel C) and search indexes.
  const subjectEntity = resolveEntity(db, draft.subject, classifyEntity(draft.subject), { now })
  const objectEntity = resolveEntity(db, draft.object, classifyEntity(draft.object), { now })
  if (subjectEntity !== undefined) {
    db.run('INSERT OR IGNORE INTO fact_entity(fact_id, entity_id, role) VALUES (?, ?, ?)', id, subjectEntity.id, 'subject')
  }
  if (objectEntity !== undefined) {
    db.run('INSERT OR IGNORE INTO fact_entity(fact_id, entity_id, role) VALUES (?, ?, ?)', id, objectEntity.id, 'object')
  }
  indexFact(db, { id, subject: draft.subject, predicate: draft.predicate, object: draft.object, seg })
  return id
}

function activeRows(db, draft) {
  return db.all(
    "SELECT * FROM fact WHERE subject = ? AND predicate = ? AND status = 'active' AND valid_to IS NULL ORDER BY valid_from, id",
    draft.subject,
    draft.predicate,
  )
}

/**
 * Persist one draft using the §5.1 rules.
 * @param {import('./db.js').Db} db
 * @param {Record<string, any>} draft
 * @param {{now?: number}} [options]
 * @returns {{action: string, created: number, closed: number, contested: number, retracted: number,
 *   factId?: string, reason: string}}
 */
export function applyDraft(db, draft, { now = Date.now() } = {}) {
  const normalized = normalizeDraft(draft, now)
  const rows = activeRows(db, normalized)
  const decision = decideDraft(rows, normalized, { now })
  const result = {
    action: decision.action,
    created: 0,
    closed: 0,
    contested: 0,
    retracted: 0,
    reason: decision.reason,
  }

  if (decision.action === 'noop') return result

  for (const close of decision.closed) {
    db.run(
      `UPDATE fact
          SET valid_to = ?, superseded_by = ?, status = ?,
              retracted_ref = CASE WHEN ? = 'retracted' THEN COALESCE(?, retracted_ref) ELSE retracted_ref END
        WHERE id = ?`,
      close.valid_to,
      close.superseded_by,
      close.status,
      close.status,
      normalized.source_ref,
      close.id,
    )
    result.closed += 1
    if (close.status === 'retracted') result.retracted += 1
  }

  if (decision.action === 'retract') return result

  const insertedId = insertFact(db, { ...normalized, valid_from: decision.insert?.valid_from ?? normalized.valid_from }, {
    now,
    status: decision.status ?? 'active',
  })
  if (insertedId === undefined) return { ...result, action: 'noop', reason: 'fact id already exists' }
  result.created += 1
  result.factId = insertedId
  if (decision.action === 'contest') result.contested += 1
  return result
}

/**
 * Apply a batch of drafts in one transaction.
 * @returns {{created: number, closed: number, contested: number, retracted: number, skipped: number}}
 */
export function applyMerge(db, drafts, { now = Date.now() } = {}) {
  const counts = { created: 0, closed: 0, contested: 0, retracted: 0, skipped: 0 }
  db.tx(() => {
    for (const draft of Array.isArray(drafts) ? drafts : []) {
      if (draft === null || typeof draft !== 'object') continue
      const result = applyDraft(db, draft, { now })
      counts.created += result.created
      counts.closed += result.closed
      counts.contested += result.contested
      counts.retracted += result.retracted
      if (result.action === 'noop') counts.skipped += 1
    }
  })
  return counts
}
