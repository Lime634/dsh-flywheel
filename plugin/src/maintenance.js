/**
 * Backup / export / purge (ARCHITECTURE §7.4, §14.4, WBS T1.5).
 *
 * - `exportJsonl` writes facts + utterances + observations + profile slots with
 *   provenance intact, and `importJsonl` reads the same stream back, so the
 *   round trip is a real migration path, not a pretty-print.
 * - `purgeSession` / `purgeAll` cascade in one transaction and rewrite the FTS
 *   index, because a delete that leaves index rows still recalls (§14.4).
 */

import { unindexFact, unindexUtterance } from './index.js'
import { parseRef } from './refs.js'
import { classifyQuality, normalizeQuality, normalizeUsage, usageForTier } from './quality.js'
import { normalizeRole, roleForSourceKind } from './role.js'

export const EXPORT_FORMAT = 'flywheel-jsonl/1'

function jsonLine(type, row) {
  return JSON.stringify({ t: type, ...row })
}

const FACT_COLUMNS = [
  'id', 'subject', 'predicate', 'object', 'polarity', 'confidence', 'source_kind', 'source_ref',
  'origin',
  'quality', 'usage', 'role',
  'seg', 'domain', 'trust', 'quarantine', 'use_count', 'last_used', 'valid_from', 'valid_to',
  'recorded_at', 'superseded_by', 'status', 'hash',
]

const UTTERANCE_COLUMNS = [
  'id', 'session_id', 'seq', 'role', 'lang', 'text', 'seg', 'tokens', 'act', 'stance', 'turn',
  'trust', 'quarantine', 'hash', 'created_at',
]

export function exportJsonl(db) {
  const lines = []
  lines.push(JSON.stringify({ t: 'header', format: EXPORT_FORMAT, exportedAt: Date.now(), userVersion: db.userVersion() }))
  for (const row of db.all('SELECT * FROM session_meta ORDER BY session_id')) {
    lines.push(jsonLine('session_meta', pick(row, ['session_id', 'title', 'cwd', 'started_at', 'last_seq', 'last_event_at', 'event_count', 'purged_at'])))
  }
  for (const row of db.all('SELECT * FROM raw_event_ref ORDER BY session_id, seq')) {
    lines.push(jsonLine('raw_event_ref', pick(row, ['session_id', 'seq', 'type', 'time', 'turn'])))
  }
  for (const row of db.all('SELECT * FROM fact ORDER BY valid_from, id')) lines.push(jsonLine('fact', pick(row, FACT_COLUMNS)))
  for (const row of db.all('SELECT * FROM utterance ORDER BY session_id, seq')) lines.push(jsonLine('utterance', pick(row, UTTERANCE_COLUMNS)))
  for (const row of db.all('SELECT * FROM observation ORDER BY created_at, id')) {
    lines.push(jsonLine('observation', pick(row, ['id', 'session_id', 'seq', 'turn', 'kind', 'value', 'weight', 'created_at'])))
  }
  for (const row of db.all('SELECT * FROM profile_slot ORDER BY slot')) {
    lines.push(jsonLine('profile_slot', pick(row, ['slot', 'content', 'tokens', 'version', 'updated_at', 'source_fact_ids'])))
  }
  for (const row of db.all('SELECT * FROM episode ORDER BY created_at, id')) {
    lines.push(jsonLine('episode', pick(row, ['id', 'title', 'session_id', 'start_seq', 'end_seq', 'summary', 'outcome', 'salience', 'created_at'])))
  }
  for (const row of db.all('SELECT * FROM procedure ORDER BY id')) {
    lines.push(jsonLine('procedure', pick(row, ['id', 'trigger', 'steps', 'success_count', 'fail_count', 'last_used', 'source_ref'])))
  }
  return `${lines.join('\n')}\n`
}

function pick(row, columns) {
  const out = {}
  for (const column of columns) out[column] = row[column] ?? null
  return out
}

/**
 * Import an export stream into a (possibly non-empty) database.
 * @returns {{facts: number, utterances: number, observations: number, profile: number, skipped: number}}
 */
export function importJsonl(db, text) {
  const counts = { facts: 0, utterances: 0, observations: 0, profile: 0, rawRefs: 0, sessions: 0, skipped: 0 }
  const rows = []
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      rows.push(JSON.parse(trimmed))
    } catch {
      counts.skipped += 1
    }
  }
  db.tx(() => {
    for (const row of rows) {
      if (row.t === 'fact') {
        // v5 dumps carry quality/usage/role; older dumps get the deterministic
        // tier for their text and the role inferred from source_kind, so a
        // round trip never resurrects a row that bypasses the T10 gates.
        const quality = row.quality === undefined || row.quality === null
          ? classifyQuality(row.object ?? '', {
              source_kind: row.source_kind,
              source_ref: row.source_ref,
              valid_from: row.valid_from,
            }).tier
          : normalizeQuality(row.quality)
        const usage = row.usage === undefined || row.usage === null ? usageForTier(quality) : normalizeUsage(row.usage)
        const role = row.role === undefined || row.role === null ? roleForSourceKind(row.source_kind) : normalizeRole(row.role)
        db.run(
          `INSERT OR REPLACE INTO fact(${FACT_COLUMNS.join(',')}) VALUES (${FACT_COLUMNS.map(() => '?').join(',')})`,
          // `origin` is NOT NULL: v4 dumps carry it, pre-v4 dumps default to
          // observed (the conservative side, §1.5).
          ...FACT_COLUMNS.map((column) => {
            if (column === 'origin') return row.origin ?? 'observed'
            if (column === 'quality') return quality
            if (column === 'usage') return usage
            if (column === 'role') return role
            return row[column] ?? null
          }),
        )
        counts.facts += 1
      } else if (row.t === 'utterance') {
        db.run(
          `INSERT OR REPLACE INTO utterance(${UTTERANCE_COLUMNS.join(',')}) VALUES (${UTTERANCE_COLUMNS.map(() => '?').join(',')})`,
          ...UTTERANCE_COLUMNS.map((column) => row[column] ?? null),
        )
        counts.utterances += 1
      } else if (row.t === 'observation') {
        db.run(
          'INSERT OR REPLACE INTO observation(id, session_id, seq, turn, kind, value, weight, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          row.id, row.session_id, row.seq, row.turn ?? null, row.kind, row.value ?? null, row.weight ?? 1, row.created_at ?? Date.now(),
        )
        counts.observations += 1
      } else if (row.t === 'profile_slot') {
        db.run(
          'INSERT OR REPLACE INTO profile_slot(slot, content, tokens, version, updated_at, source_fact_ids) VALUES (?, ?, ?, ?, ?, ?)',
          row.slot, row.content ?? '', row.tokens ?? 0, row.version ?? 1, row.updated_at ?? Date.now(), row.source_fact_ids ?? null,
        )
        counts.profile += 1
      } else if (row.t === 'raw_event_ref') {
        db.run(
          'INSERT OR REPLACE INTO raw_event_ref(session_id, seq, type, time, turn) VALUES (?, ?, ?, ?, ?)',
          row.session_id, row.seq, row.type ?? 'unknown', row.time ?? Date.now(), row.turn ?? null,
        )
        counts.rawRefs += 1
      } else if (row.t === 'session_meta') {
        db.run(
          'INSERT OR REPLACE INTO session_meta(session_id, title, cwd, started_at, last_seq, last_event_at, event_count, purged_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          row.session_id, row.title ?? null, row.cwd ?? null, row.started_at ?? null, row.last_seq ?? null,
          row.last_event_at ?? null, row.event_count ?? 0, row.purged_at ?? null,
        )
        counts.sessions += 1
      } else if (row.t !== 'header') {
        counts.skipped += 1
      }
    }
  })
  return counts
}

/** Delete one session and everything derived from it. */
export function purgeSession(db, sessionId) {
  const id = String(sessionId)
  const pattern = `s:${id}:%`
  const counts = db.tx(() => {
    const factIds = db.all('SELECT id FROM fact WHERE source_ref LIKE ?', pattern).map((row) => row.id)
    for (const factId of factIds) unindexFact(db, factId)
    const facts = db.run('DELETE FROM fact WHERE source_ref LIKE ?', pattern).changes
    const utterances = db.all('SELECT id FROM utterance WHERE session_id = ?', id).map((row) => row.id)
    for (const uttId of utterances) unindexUtterance(db, uttId)
    const uttDeleted = db.run('DELETE FROM utterance WHERE session_id = ?', id).changes
    const obsDeleted = db.run('DELETE FROM observation WHERE session_id = ?', id).changes
    const episodes = db.run('DELETE FROM episode WHERE session_id = ?', id).changes
    const refs = db.run('DELETE FROM raw_event_ref WHERE session_id = ?', id).changes
    db.run(
      'UPDATE session_meta SET purged_at = ?, event_count = 0, last_seq = NULL WHERE session_id = ?',
      Date.now(),
      id,
    )
    db.run('DELETE FROM fact_entity WHERE fact_id NOT IN (SELECT id FROM fact)')
    db.run('DELETE FROM recall_log WHERE session_id = ?', id)
    return { facts, utterances: uttDeleted, observations: obsDeleted, episodes, rawRefs: refs }
  })
  db.rebuild('facts')
  return counts
}

/** Delete every session and all derived rows (fresh start, same file). */
export function purgeAll(db) {
  const counts = db.tx(() => {
    const tables = ['fts_fact_seg', 'fts_fact_raw', 'fts_utt_seg', 'fts_utt_raw', 'fact_entity', 'fact', 'utterance', 'observation', 'episode', 'procedure', 'raw_event_ref', 'recall_log', 'session_meta', 'curation_job', 'dead_job', 'profile_slot']
    const out = {}
    for (const table of tables) out[table] = db.run(`DELETE FROM ${table}`).changes
    db.run("DELETE FROM meta WHERE key LIKE 'df.%'")
    return out
  })
  db.setMeta('last_curated_at', '')
  db.setMeta('last_normalized_seq', '')
  return counts
}

export function backup(db, target) {
  return db.vacuumInto(target)
}

export function vacuum(db) {
  db.exec('VACUUM')
  return true
}

/** Human summary of one session used by `/flywheel status` and purge reports. */
export function sessionSummary(db, sessionId) {
  const row = db.get('SELECT * FROM session_meta WHERE session_id = ?', String(sessionId))
  const refs = db.get('SELECT COUNT(*) AS n FROM raw_event_ref WHERE session_id = ?', String(sessionId))?.n ?? 0
  const utts = db.get('SELECT COUNT(*) AS n FROM utterance WHERE session_id = ?', String(sessionId))?.n ?? 0
  const facts = db.all('SELECT source_ref FROM fact').filter((fact) => parseRef(fact.source_ref)?.sessionId === String(sessionId)).length
  return { ...(row ?? {}), refs, utterances: utts, facts }
}
