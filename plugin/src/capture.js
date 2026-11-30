/**
 * Capture layer: `session/event` → pointers + observations (ARCHITECTURE §6).
 *
 * Hard rules honoured here:
 * - read-only: never appends to or mutates a session (§6.1)
 * - synchronous and fast: one buffer push, no await, no network
 * - idempotent on (session_id, seq): replaying a log writes nothing new
 * - all failures swallowed exactly once: a broken memory must never break the
 *   agent loop (§14.2)
 * - a batch that fails three consecutive flushes is parked in `dead_job`
 *   (pointers only) instead of blocking or retrying forever (§14.2, T2.4)
 */

import { fromEvent, observationId } from './signals.js'
import { createWriteQueue } from './write-queue.js'
import { messageText } from './text.js'
import { MAX_FLUSH_ATTEMPTS, recordCaptureDeadJobs } from './dead-letter.js'
import { toUtterance } from './normalize.js'
import { indexUtterance } from './index.js'
import { redact as redactText } from './redact.js'

const RECENT_LIMIT = 8

export function createCapture({
  db,
  enabled = true,
  batchSize = 64,
  flushMs = 1000,
  maxBuffer = 10000,
  maxFlushAttempts = MAX_FLUSH_ATTEMPTS,
  redact = true,
  now = () => Date.now(),
  logger,
  timer = true,
} = {}) {
  if (db === undefined) throw new TypeError('createCapture: db is required')
  const stats = {
    events: 0,
    observations: 0,
    utterances: 0,
    errors: 0,
    dropped: 0,
    replayed: 0,
    flushFailures: 0,
    flushAttempts: 0,
    deadLettered: 0,
    lastError: undefined,
    lastFlushAt: undefined,
    lastDeadLetterAt: undefined,
  }
  const recent = new Map()

  /** One write attempt: pointers + observations + session bookkeeping in one tx. */
  const attemptWrite = (items) => {
    let observations = 0
    let utterances = 0
    let replayed = 0
    db.tx(() => {
      for (const item of items) {
        const { session, event } = item
        const sessionId = String(session?.id ?? item.sessionId ?? 'unknown')
        const turn = typeof event.data?.turn === 'number' ? event.data.turn : null
        const inserted = db.run(
          'INSERT OR IGNORE INTO raw_event_ref(session_id, seq, type, time, turn) VALUES (?, ?, ?, ?, ?)',
          sessionId,
          event.seq,
          String(event.type ?? 'unknown'),
          Number(event.time ?? now()),
          turn,
        )
        if (inserted.changes === 0) {
          replayed += 1
          continue
        }
        db.run(
          `INSERT INTO session_meta(session_id, title, cwd, started_at, last_seq, last_event_at, event_count)
           VALUES (?, ?, ?, ?, ?, ?, 1)
           ON CONFLICT(session_id) DO UPDATE SET
             last_seq = MAX(COALESCE(last_seq, 0), excluded.last_seq),
             last_event_at = MAX(COALESCE(last_event_at, 0), excluded.last_event_at),
             event_count = event_count + 1,
             title = COALESCE(excluded.title, title),
             cwd = COALESCE(excluded.cwd, cwd)`,
          sessionId,
          typeof session?.title === 'string' ? session.title : null,
          typeof session?.cwd === 'string' ? session.cwd : null,
          Number(session?.startedAt ?? event.time ?? now()),
          event.seq,
          Number(event.time ?? now()),
        )
        // Utterance (ARCHITECTURE §8.1): stored redacted, segmented and tagged.
        // The write is inside the pointer's transaction, so a row and its FTS
        // entry can never diverge (A2).
        // created_at follows the event clock, not the flush clock: a batch of
        // events written in one millisecond must still keep their real order,
        // because bitemporal version ordering uses this timestamp.
        const utterance = toUtterance(event, {
          sessionId,
          now: Number.isFinite(Number(event.time)) ? Number(event.time) : now(),
          redact: redact ? (text) => redactText(text) : undefined,
        })
        if (utterance !== null) {
          const insertedUtterance = db.run(
            `INSERT OR IGNORE INTO utterance(id, session_id, seq, role, lang, text, seg, tokens, act, stance, turn, trust, quarantine, hash, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            utterance.id,
            utterance.session_id,
            utterance.seq,
            utterance.role,
            utterance.lang,
            utterance.text,
            utterance.seg,
            utterance.tokens,
            utterance.act,
            utterance.stance,
            utterance.turn,
            utterance.trust,
            utterance.quarantine,
            utterance.hash,
            utterance.created_at,
          )
          if (insertedUtterance.changes === 1) {
            indexUtterance(db, utterance)
            utterances += 1
          }
        }
        // Signals see the context captured at arrival time, not whatever the
        // flush happens to find later (`item.context`), so batching cannot
        // change what a signal means.
        const items2 = fromEvent(event, item.context ?? { recent: [] })
        for (const item2 of items2) {
          const id = observationId(sessionId, event.seq, item2)
          const res = db.run(
            'INSERT OR IGNORE INTO observation(id, session_id, seq, turn, kind, value, weight, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            id,
            sessionId,
            event.seq,
            item2.turn ?? turn,
            item2.kind,
            item2.value ?? null,
            item2.weight,
            now(),
          )
          observations += res.changes
        }
      }
      // Counters describe *new* data only: replaying a log must leave the
      // whole database (meta included) untouched, not just the row tables.
      const fresh = items.length - replayed
      if (fresh > 0) {
        db.incrMeta('events_captured', fresh)
        db.setMeta('last_event_at', now())
      }
      if (observations > 0) db.incrMeta('observations_created', observations)
      if (utterances > 0) db.incrMeta('utterances_created', utterances)
    })
    return { observations, utterances, replayed }
  }

  /**
   * The queue sink: retry a failed batch, then park it in `dead_job` (pointers
   * only). Returns normally once the batch has been accounted for, so the
   * bounded queue can move on; the alternative would silently grow the buffer.
   */
  const writeBatch = (items) => {
    let lastError
    for (let attempt = 1; attempt <= maxFlushAttempts; attempt += 1) {
      stats.flushAttempts += 1
      try {
        const result = attemptWrite(items)
        // Counters move only after a committed transaction (a retried batch
        // must not double-count its replayed events).
        stats.observations += result.observations
        stats.utterances += result.utterances
        stats.replayed += result.replayed
        stats.lastFlushAt = now()
        return items.length
      } catch (error) {
        lastError = error
        stats.flushFailures += 1
        stats.lastError = error?.message ?? String(error)
        if (stats.flushFailures === 1) logger?.warn?.('flywheel: capture flush failed (will retry)', error)
      }
    }
    stats.deadLettered += recordCaptureDeadJobs(db, items, { error: lastError, now, attempts: maxFlushAttempts })
    stats.lastDeadLetterAt = now()
    if (stats.deadLettered > 0 && logger?.warn !== undefined) {
      logger.warn?.(`flywheel: ${items.length} event(s) moved to dead_job after ${maxFlushAttempts} failed flushes`)
    }
    return items.length
  }

  const queue = createWriteQueue({ flush: (items) => writeBatch(items), maxBuffer, batchSize, flushMs, now, timer })

  const remember = (sessionId, event) => {
    const list = recent.get(sessionId) ?? []
    let text
    if (event.type === 'assistant/message') text = messageText(event.data?.message)
    else if (event.type === 'user/message') text = messageText(event.data)
    list.push({ type: event.type, text, seq: event.seq })
    while (list.length > RECENT_LIMIT) list.shift()
    recent.set(sessionId, list)
  }

  return {
    /** Synchronous, idempotent, never throws (ARCHITECTURE §4.1). */
    observe(session, event) {
      if (!enabled) return
      stats.events += 1
      try {
        if (event === null || typeof event !== 'object' || !Number.isInteger(event.seq) || typeof event.type !== 'string') {
          stats.errors += 1
          return
        }
        const sessionId = String(session?.id ?? 'unknown')
        // Snapshot the prior-event window per event: the writer flushes whole
        // batches later, and neighbour-based signals must not see the future
        // (nor their own event). This keeps labels independent of batching.
        const context = { recent: (recent.get(sessionId) ?? []).slice() }
        remember(sessionId, event)
        const accepted = queue.push({ session, sessionId, event, context })
        if (!accepted) stats.dropped += 1
      } catch (error) {
        stats.errors += 1
        stats.lastError = error?.message ?? String(error)
        if (stats.errors === 1) logger?.warn?.('flywheel: capture failed (continuing)', error)
      }
    },
    async flush() {
      await queue.flush()
      return stats
    },
    async close() {
      await queue.close()
    },
    stats() {
      return { ...stats, queue: queue.stats() }
    },
    queue,
  }
}
