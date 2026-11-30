/**
 * Dead letter queue for capture batches (ARCHITECTURE §14.2, WBS T2.4).
 *
 * A batch that cannot be written after `MAX_FLUSH_ATTEMPTS` consecutive tries is
 * parked in `dead_job` instead of being retried forever or blocking the agent
 * loop. The payload is **pointers only** (A2): session id, seq, type, time —
 * never the event body, which stays in the DSH session log.
 *
 * Idempotent: the row id is derived from `(kind, session_id, seq)`, so a
 * replayed failing event replaces the same row rather than duplicating it.
 */

import { sha256 } from './text.js'

/** Three consecutive failures move an event to the dead-letter table (§14.2). */
export const MAX_FLUSH_ATTEMPTS = 3

/** Stable dead-letter id for one capture item (content-addressed, no clock). */
export function deadLetterId(kind, { sessionId, session_id: sessionIdSnake, seq }) {
  const session = String(sessionId ?? sessionIdSnake ?? 'unknown')
  return `dl_${sha256(`${kind}:${session}:${seq}`).slice(0, 16)}`
}

/** The reference we keep instead of the event body. */
export function capturePointer(item) {
  const event = item?.event ?? {}
  const sessionId = String(item?.sessionId ?? item?.session?.id ?? 'unknown')
  return {
    session_id: sessionId,
    seq: Number.isInteger(event.seq) ? event.seq : null,
    type: typeof event.type === 'string' ? event.type : 'unknown',
    time: Number.isFinite(event.time) ? Number(event.time) : null,
    turn: typeof event.data?.turn === 'number' ? event.data.turn : null,
  }
}

/**
 * Park failed capture items in `dead_job`, one row per event.
 *
 * @param {object} db          open Flywheel database handle
 * @param {Array<object>} items capture items ({session, sessionId, event})
 * @param {{error?: any, now?: () => number, attempts?: number, kind?: string}} options
 * @returns {number} rows written
 */
export function recordCaptureDeadJobs(db, items, { error, now = () => Date.now(), attempts = MAX_FLUSH_ATTEMPTS, kind = 'capture' } = {}) {
  if (!Array.isArray(items) || items.length === 0) return 0
  const message = String(error?.message ?? error ?? 'unknown error').slice(0, 500)
  let written = 0
  db.tx(() => {
    for (const item of items) {
      const pointer = capturePointer(item)
      const id = deadLetterId(kind, { sessionId: pointer.session_id, seq: pointer.seq })
      db.run(
        `INSERT INTO dead_job(id, kind, payload, attempts, last_error, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           attempts = excluded.attempts,
           last_error = excluded.last_error,
           payload = excluded.payload`,
        id,
        kind,
        JSON.stringify(pointer),
        Number(attempts),
        message,
        Number(now()),
      )
      written += 1
    }
  })
  return written
}

/** Rows currently parked (used by `/flywheel status`, doctor and tests). */
export function deadJobCount(db) {
  try {
    return Number(db.get('SELECT COUNT(*) AS n FROM dead_job')?.n ?? 0)
  } catch {
    return 0
  }
}

/**
 * Inspect the dead-letter table.
 * @returns {Array<{id: string, kind: string, payload: any, attempts: number, last_error: string, created_at: number}>}
 */
export function listDeadJobs(db, { limit = 50 } = {}) {
  const rows = db.all('SELECT id, kind, payload, attempts, last_error, created_at FROM dead_job ORDER BY created_at DESC, id LIMIT ?', limit)
  return rows.map((row) => {
    let payload = row.payload
    try {
      payload = row.payload == null ? null : JSON.parse(row.payload)
    } catch {
      /* keep the raw text; a malformed payload is itself diagnostic */
    }
    return { ...row, payload }
  })
}

/** Drop one dead letter after manual recovery (the event is normally replayed from the log). */
export function forgetDeadJob(db, id) {
  return db.run('DELETE FROM dead_job WHERE id = ?', String(id)).changes
}
