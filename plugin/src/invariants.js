/**
 * The five invariants as executable checks (ARCHITECTURE §5.3, WBS T1.4).
 *
 * Used by the test suite, by `/flywheel doctor`, and after any maintenance
 * operation. Each invariant returns the offending rows, not just a boolean, so
 * a failure is diagnosable without mutating the database again.
 */

import { refExists } from './refs.js'
import { observationId } from './signals.js'
import { parseRef } from './refs.js'

export const INVARIANT_DEFINITIONS = [
  { id: 1, name: 'at most one active fact version per (subject,predicate,valid_from)' },
  { id: 2, name: 'every fact.source_ref resolves to a raw event or a file' },
  { id: 3, name: 'profile_slot.source_fact_ids exist and are explainable' },
  { id: 4, name: 'observation.id is content-determined (idempotent)' },
  { id: 5, name: 'a purged session leaves no observation/utterance/episode/fact' },
]

function check1(db) {
  return db.all(
    `SELECT subject, predicate, valid_from, COUNT(*) AS n, GROUP_CONCAT(id) AS ids
       FROM fact
      WHERE status = 'active' AND valid_to IS NULL
      GROUP BY subject, predicate, valid_from
     HAVING COUNT(*) > 1`,
  )
}

function check2(db) {
  const out = []
  for (const row of db.all('SELECT id, source_ref FROM fact')) {
    if (!refExists(db, row.source_ref)) out.push(row)
  }
  return out
}

function check3(db) {
  const out = []
  for (const slot of db.all('SELECT slot, source_fact_ids FROM profile_slot')) {
    let ids = []
    try {
      ids = JSON.parse(slot.source_fact_ids ?? '[]')
    } catch {
      out.push({ slot: slot.slot, reason: 'source_fact_ids is not JSON' })
      continue
    }
    for (const id of ids) {
      const row = db.get('SELECT id, status, superseded_by FROM fact WHERE id = ?', id)
      if (row === undefined) {
        out.push({ slot: slot.slot, fact: id, reason: 'missing' })
        continue
      }
      // §5.3: active, or explainable as history — contested/expired/retracted all
      // carry a reason, so only a missing row (or an unknown status) violates.
      const explainable = ['active', 'contested', 'expired', 'retracted'].includes(row.status) || row.superseded_by !== null
      if (!explainable) out.push({ slot: slot.slot, fact: id, reason: `status=${row.status}` })
    }
  }
  return out
}

function check4(db) {
  const out = []
  for (const row of db.all('SELECT id, session_id, seq, kind, value FROM observation')) {
    const expected = observationId(row.session_id, row.seq, { kind: row.kind, value: row.value })
    if (row.id !== expected) out.push({ id: row.id, expected })
  }
  return out
}

function check5(db) {
  const out = []
  for (const session of db.all('SELECT session_id FROM session_meta WHERE purged_at IS NOT NULL')) {
    const id = session.session_id
    const counts = {
      observation: db.get('SELECT COUNT(*) AS n FROM observation WHERE session_id = ?', id).n,
      utterance: db.get('SELECT COUNT(*) AS n FROM utterance WHERE session_id = ?', id).n,
      episode: db.get('SELECT COUNT(*) AS n FROM episode WHERE session_id = ?', id).n,
    }
    if (Object.values(counts).some((n) => n > 0)) out.push({ session_id: id, counts })
    const facts = db.all('SELECT source_ref FROM fact').filter((fact) => parseRef(fact.source_ref)?.sessionId === id)
    if (facts.length > 0) out.push({ session_id: id, facts: facts.length })
  }
  return out
}

const CHECKS = { 1: check1, 2: check2, 3: check3, 4: check4, 5: check5 }

/**
 * @returns {{ok: boolean, violations: Array<{id: number, name: string, rows: any[]}>}}
 */
export function checkInvariants(db) {
  const violations = []
  for (const definition of INVARIANT_DEFINITIONS) {
    let rows = []
    try {
      rows = CHECKS[definition.id](db) ?? []
    } catch (error) {
      rows = [{ error: error.message }]
    }
    if (rows.length > 0) violations.push({ id: definition.id, name: definition.name, rows: rows.slice(0, 20) })
  }
  return { ok: violations.length === 0, violations }
}

export function formatViolations(report) {
  if (report.ok) return '5/5 invariants hold'
  return report.violations
    .map((violation) => `invariant ${violation.id} (${violation.name}): ${violation.rows.length} row(s), e.g. ${JSON.stringify(violation.rows[0])}`)
    .join('\n')
}
