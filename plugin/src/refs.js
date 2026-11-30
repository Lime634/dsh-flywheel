/**
 * Provenance references — pure string helpers (A3: every conclusion carries
 * "who, when, which session, which seq").
 *
 * Canonical forms:
 *   s:<session_id>:<seq>   a session event (resolves to raw_event_ref)
 *   f:<path>               a file on disk (docs / notes)
 *   f:<path>#L<line>       the same file at a known line (imports keep line provenance)
 */

import { existsSync } from 'node:fs'

export function sessionRef(sessionId, seq) {
  return `s:${String(sessionId)}:${Number(seq)}`
}

export function fileRef(path) {
  return `f:${String(path)}`
}

export function parseRef(ref) {
  const value = String(ref ?? '')
  if (value.startsWith('s:')) {
    const rest = value.slice(2)
    const cut = rest.lastIndexOf(':')
    if (cut <= 0) return undefined
    const seq = Number(rest.slice(cut + 1))
    if (!Number.isInteger(seq) || seq <= 0) return undefined
    return { kind: 'session', sessionId: rest.slice(0, cut), seq }
  }
  if (value.startsWith('f:')) {
    let path = value.slice(2)
    if (path.length === 0) return undefined
    let line
    const cut = /#L(\d+)$/.exec(path)
    if (cut !== null) {
      line = Number(cut[1])
      path = path.slice(0, cut.index)
    }
    return { kind: 'file', path, line }
  }
  return undefined
}

/** Resolve a reference against the database (invariant 2). */
export function refExists(db, ref) {
  const parsed = parseRef(ref)
  if (parsed === undefined) return false
  if (parsed.kind === 'file') return fileExists(parsed.path)
  const row = db.get('SELECT 1 AS ok FROM raw_event_ref WHERE session_id = ? AND seq = ?', parsed.sessionId, parsed.seq)
  return row !== undefined
}

export function fileExists(path) {
  try {
    return existsSync(path)
  } catch {
    return false
  }
}

/** Rows whose provenance no longer resolves (used by invariant tests / doctor). */
export function danglingRefs(db, limit = 20) {
  const rows = db.all('SELECT id, source_ref FROM fact')
  const out = []
  for (const row of rows) {
    if (!refExists(db, row.source_ref)) out.push(row)
    if (out.length >= limit) break
  }
  return out
}
