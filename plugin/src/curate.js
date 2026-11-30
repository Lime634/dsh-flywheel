/**
 * Offline curation pipeline and its durable job queue (§11, WBS T5.1–T5.2).
 *
 * Three runnable stages cover the four phases of §11.2:
 *
 *   normalize  — §11.2 stage 1's precondition: every captured pointer that can
 *                produce an utterance has one. Capture already writes utterances
 *                inline; this stage scans `raw_event_ref` past
 *                `meta['norm.last_seq.<sid>']`, enqueues a healing job for every
 *                missing utterance and advances the cursor in the same
 *                transaction (outbox pattern, D1).
 *   extract    — §11.2 stages 1–3: dedupe → rule extraction → entity resolution
 *                → bitemporal merge (all inside `runExtraction`, which owns the
 *                `extract.last_seq.<sid>` watermark). Batched at ≤200 utterances
 *                per job.
 *   calibrate  — §11.2 stage 4: re-fit the confidence→adoption curve, then
 *                refresh the five resident profile slots and stamp
 *                `meta['calibrate.at']`.
 *
 * Invariants every stage keeps:
 * - **replay-safe**: every job key is content-addressed and `curation_job.key` is
 *   UNIQUE, so re-enqueueing is a no-op; utterance/fact ids are content-derived,
 *   so re-executing a job writes nothing new.
 * - **independent transactions**: discovery (enqueues + cursor advance) commits
 *   as one unit; every job executes in *its own* BEGIN IMMEDIATE together with
 *   its `complete`, so one failing job can never roll back its siblings.
 * - **≤200 per batch**: `BATCH_LIMIT` bounds a lease/scan; larger backlogs are
 *   drained by repeated batches.
 * - **crash recovery**: a job left `running` by a dead process goes back to
 *   `pending` (and its attempt is refunded, because an interruption is not an
 *   attempt at the work).
 * - **budget gate**: `runCuration({budget: {modelCalls: 0}})` never pauses a
 *   deterministic stage. Only a stage that declares `needsModel`/`modelCalls > 0`
 *   can pause, with `reason = 'model-budget'`. In this build every stage is
 *   deterministic (axiom A1, `curation.allowApi` is rejected by config), so the
 *   mechanism exists and is tested but can never actually call a model.
 *
 * Failure policy mirrors the dead-letter table: `fail()` retries up to
 * `maxAttempts` (3) leases and then marks the job `dead`, records `last_error`
 * and parks a pointer-only row in `dead_job` (§7.2, §14.2).
 */

import { FlywheelError } from './errors.js'
import { sha256 } from './text.js'
import { toUtterance } from './normalize.js'
import { redact } from './redact.js'
import { indexUtterance } from './index.js'
import { runExtraction } from './extract.js'
import { applyCalibration } from './calibrate.js'
import { compile as compileProfile } from './profile.js'

/** Runnable stages, in pipeline order (§11.2 folded into three). */
export const STAGES = Object.freeze(['normalize', 'extract', 'calibrate'])

/** Transaction/batch ceiling per stage batch (§7.2: batches of 200). */
export const BATCH_LIMIT = 200

/** A job becomes `dead` after this many lease attempts (§7.2). */
export const MAX_ATTEMPTS = 3

/** Event types that can become an utterance (`normalize.toUtterance`). */
export const UTTERANCE_TYPES = Object.freeze(['user/message', 'assistant/message', 'tool/result'])

const PAUSED_KEY = 'curation.paused'
// `curation.paused_reason` is what the right-panel snapshot reads; the shorter
// alias is kept so both spellings resolve.
const REASON_KEY = 'curation.paused_reason'
const REASON_ALIAS_KEY = 'curation.pause_reason'
const PAUSED_AT_KEY = 'curation.paused_at'
const RESUMED_AT_KEY = 'curation.resumed_at'
const CALIBRATED_AT_KEY = 'calibrate.at'
const CURSOR_PREFIX = Object.freeze({ normalize: 'norm.last_seq.', extract: 'extract.last_seq.' })

const CRASH_REFUND_NOTE = 'recovered from an interrupted runner (attempt refunded)'

function num(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function nowOf(value) {
  return num(value) ?? Date.now()
}

/** Stable job id: same (stage, key) always names the same job. */
export function jobId(stage, key) {
  return `cj_${sha256(`${String(stage)}\u0000${String(key)}`).slice(0, 16)}`
}

function payloadText(payload) {
  if (payload === undefined || payload === null) return null
  if (typeof payload === 'string') return payload
  return JSON.stringify(payload)
}

function parsePayload(text) {
  if (text === null || text === undefined) return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/**
 * Enqueue one job (insert-or-ignore). Idempotent by `(stage, key)`.
 *
 * `curation_job.key` is UNIQUE across the table, so the stored key is namespaced
 * as `stage:key`; the caller keeps passing the bare key.
 *
 * @param {import('./db.js').Db} db
 * @param {{stage: string, key: string, payload?: any, now?: number}} job
 * @returns {string} job id (existing one when the key was already queued)
 */
export function enqueue(db, { stage, key, payload, now } = {}) {
  return enqueueInTx(db, { stage, key, payload, now })
}

function enqueueInTx(db, { stage, key, payload, now } = {}) {
  const stageName = typeof stage === 'string' ? stage.trim() : ''
  const jobKey = typeof key === 'string' ? key.trim() : ''
  if (stageName.length === 0) throw new FlywheelError('curation.enqueue: stage is required', { code: 'curation_invalid' })
  if (jobKey.length === 0) throw new FlywheelError('curation.enqueue: key is required', { code: 'curation_invalid' })
  const at = nowOf(now)
  const id = jobId(stageName, jobKey)
  db.run(
    `INSERT OR IGNORE INTO curation_job(id, stage, status, key, payload, attempts, created_at, updated_at)
     VALUES (?, ?, 'pending', ?, ?, 0, ?, ?)`,
    id,
    stageName,
    `${stageName}:${jobKey}`,
    payloadText(payload),
    at,
    at,
  )
  return id
}

/**
 * Claim pending jobs: `pending → running`, `attempts += 1` (§7.2).
 *
 * @param {import('./db.js').Db} db
 * @param {{stage: string, limit?: number, now?: number, exclude?: string[]}} options
 * @returns {Array<{id: string, stage: string, status: string, key: string, payload: any,
 *   attempts: number, created_at: number, updated_at: number}>}
 */
export function lease(db, { stage, limit = BATCH_LIMIT, now, exclude } = {}) {
  const stageName = String(stage ?? '')
  if (stageName.length === 0) throw new FlywheelError('curation.lease: stage is required', { code: 'curation_invalid' })
  const at = nowOf(now)
  const cap = clamp(Math.floor(Number(limit) || BATCH_LIMIT), 1, 10_000)
  const skip = Array.isArray(exclude) ? exclude.filter((id) => typeof id === 'string' && id.length > 0) : []
  const where = skip.length === 0 ? '' : ` AND id NOT IN (${skip.map(() => '?').join(',')})`
  return db.tx(() => {
    const rows = db.all(
      `SELECT id, stage, status, key, payload, attempts, created_at, updated_at
         FROM curation_job
        WHERE stage = ? AND status = 'pending'${where}
        ORDER BY created_at, id
        LIMIT ?`,
      stageName,
      ...skip,
      cap,
    )
    const claimed = []
    for (const row of rows) {
      const attempts = Number(row.attempts) + 1
      db.run(`UPDATE curation_job SET status = 'running', attempts = ?, updated_at = ? WHERE id = ?`, attempts, at, row.id)
      claimed.push({ ...row, status: 'running', attempts, payload: parsePayload(row.payload), updated_at: at })
    }
    return claimed
  })
}

/**
 * `running → done`. Returns true when a row was updated.
 * Allowed from `pending` too, so a caller may execute a job it leased itself.
 */
export function complete(db, jobIdValue, { now } = {}) {
  const at = nowOf(now)
  const result = db.run(
    `UPDATE curation_job SET status = 'done', last_error = NULL, updated_at = ?
      WHERE id = ? AND status IN ('pending', 'running')`,
    at,
    String(jobIdValue),
  )
  return Number(result.changes) > 0
}

/**
 * Record a job failure. Mirrors `dead_job` semantics (§14.2): retry while
 * `attempts < maxAttempts`, then mark `dead`, keep `last_error` and park a
 * pointer-only row in `dead_job` so the loss is visible in `/flywheel status`.
 *
 * @returns {{status: 'pending'|'dead'|'missing', attempts: number, dead: boolean, error?: string}}
 */
export function fail(db, jobIdValue, error, { now, maxAttempts = MAX_ATTEMPTS } = {}) {
  const at = nowOf(now)
  const id = String(jobIdValue)
  const message = String(error?.message ?? error ?? 'unknown error').slice(0, 500)
  const row = db.get('SELECT id, stage, status, payload, attempts FROM curation_job WHERE id = ?', id)
  if (row === undefined) return { status: 'missing', attempts: 0, dead: false, error: message }
  // Failing a finished job must not resurrect it.
  if (row.status === 'done' || row.status === 'dead') {
    return { status: row.status, attempts: Number(row.attempts ?? 0), dead: row.status === 'dead', error: message }
  }
  const attempts = Number(row.attempts ?? 0)
  const limit = Math.max(1, Math.floor(Number(maxAttempts) || MAX_ATTEMPTS))
  const dead = attempts >= limit
  db.tx(() => {
    db.run(
      `UPDATE curation_job SET status = ?, last_error = ?, updated_at = ? WHERE id = ?`,
      dead ? 'dead' : 'pending',
      message,
      at,
      id,
    )
    if (!dead) return
    const deadId = `dl_${sha256(`curation:${row.stage}:${id}`).slice(0, 16)}`
    db.run(
      `INSERT INTO dead_job(id, kind, payload, attempts, last_error, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         attempts = excluded.attempts,
         last_error = excluded.last_error,
         payload = excluded.payload`,
      deadId,
      `curation:${row.stage}`,
      row.payload ?? null,
      attempts,
      message,
      at,
    )
  })
  return { status: dead ? 'dead' : 'pending', attempts, dead, error: message }
}

function readCursors(db, prefix) {
  const out = {}
  for (const row of db.all('SELECT key, value FROM meta WHERE key LIKE ? ORDER BY key', `${prefix}%`)) {
    const sessionId = String(row.key).slice(prefix.length)
    if (sessionId.length === 0) continue
    out[sessionId] = Number(row.value)
  }
  return out
}

/** Read-only view of every watermark and every job count. */
export function checkpoint(db) {
  const jobs = { pending: 0, running: 0, done: 0, dead: 0 }
  for (const row of db.all('SELECT status, COUNT(*) AS n FROM curation_job GROUP BY status')) {
    if (Object.prototype.hasOwnProperty.call(jobs, row.status)) jobs[row.status] = Number(row.n)
  }
  return {
    cursors: {
      normalize: readCursors(db, CURSOR_PREFIX.normalize),
      extract: readCursors(db, CURSOR_PREFIX.extract),
    },
    jobs,
  }
}

/** Durable pause flag + reason (§11.3 "超预算暂停并记录"). */
export function pause(db, reason) {
  const text = reason === undefined || reason === null || String(reason).trim().length === 0 ? 'manual' : String(reason).trim()
  const at = Date.now()
  db.tx(() => {
    db.setMeta(PAUSED_KEY, '1')
    db.setMeta(REASON_KEY, text)
    db.setMeta(REASON_ALIAS_KEY, text)
    db.setMeta(PAUSED_AT_KEY, String(at))
  })
  return true
}

/** Clear the pause flag (the cursors/jobs themselves are the resume point). */
export function resume(db) {
  const at = Date.now()
  db.tx(() => {
    db.setMeta(PAUSED_KEY, '0')
    db.setMeta(REASON_KEY, '')
    db.setMeta(REASON_ALIAS_KEY, '')
    db.setMeta(RESUMED_AT_KEY, String(at))
  })
  return true
}

/** `{paused, reason, cursors, jobs}` — the one shape status/doctor/UI read. */
export function state(db) {
  const paused = String(db.meta(PAUSED_KEY) ?? '0') === '1'
  const snapshot = checkpoint(db)
  const reason = db.meta(REASON_KEY) ?? db.meta(REASON_ALIAS_KEY)
  return {
    paused,
    reason: paused ? String(reason ?? '') || null : null,
    cursors: snapshot.cursors,
    jobs: snapshot.jobs,
  }
}

// ---------------------------------------------------------------------------
// Job execution
// ---------------------------------------------------------------------------

/** Rebuild the event shape `toUtterance` expects from a job payload. */
function eventFromPayload(payload, sessionId, seq) {
  const candidate = payload?.event
  if (candidate !== null && typeof candidate === 'object' && typeof candidate.type === 'string') {
    return { ...candidate, seq: Number.isInteger(candidate.seq) ? candidate.seq : seq }
  }
  const text = typeof payload?.text === 'string' ? payload.text : undefined
  if (text === undefined) return undefined
  const type = UTTERANCE_TYPES.includes(String(payload?.type)) ? String(payload.type) : 'user/message'
  const time = num(payload?.time) ?? Date.now()
  const turn = Number.isInteger(payload?.turn) ? payload.turn : null
  if (type === 'assistant/message') {
    return { type, seq, time, data: { turn, message: { role: 'assistant', content: [{ type: 'text', text }] } } }
  }
  if (type === 'tool/result') {
    return { type, seq, time, data: { turn, message: { role: 'tool', isError: false, content: [{ type: 'text', text }] } } }
  }
  return { type, seq, time, data: { turn, role: 'user', content: [{ type: 'text', text }] } }
}

/**
 * `normalize` job: materialise one missing utterance.
 *
 * A2 keeps event bodies in the DSH session log and stores only pointers, so a
 * gap is only healable when the payload carries the body (`event` or `text`).
 * A pointer-only gap is *accounted for* (`skipped: 1, healed: false`) rather
 * than retried forever, and shows up in the stage summary — the cursor has
 * already advanced, so the same gap is not re-enqueued on every run.
 */
function runNormalizeJob(db, job) {
  const payload = job.payload !== null && typeof job.payload === 'object' ? job.payload : {}
  const sessionId = String(payload.session_id ?? payload.sessionId ?? '')
  const seq = Number(payload.seq)
  if (sessionId.length === 0 || !Number.isInteger(seq) || seq <= 0) {
    throw new FlywheelError('normalize job needs session_id and integer seq', { code: 'curation_bad_payload' })
  }
  if (db.get('SELECT 1 AS ok FROM utterance WHERE session_id = ? AND seq = ?', sessionId, seq) !== undefined) {
    return { created: 0, skipped: 1, healed: false, reason: 'already-present' }
  }
  const event = eventFromPayload(payload, sessionId, seq)
  if (event === undefined) return { created: 0, skipped: 1, healed: false, reason: 'body-unavailable' }
  const utterance = toUtterance(event, {
    sessionId,
    now: num(event.time) ?? num(payload.time) ?? job.updated_at ?? Date.now(),
    redact: (text) => redact(text),
  })
  if (utterance === null) return { created: 0, skipped: 1, healed: false, reason: 'not-an-utterance' }
  const inserted = db.run(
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
  if (Number(inserted.changes) === 0) return { created: 0, skipped: 1, healed: false, reason: 'replayed' }
  indexUtterance(db, utterance)
  if (utterance.quarantine === 1) db.incrMeta('quarantined_utterances', 1)
  db.incrMeta('utterances_created', 1)
  return { created: 1, skipped: 0, healed: true }
}

/** `extract` job: one ≤200-utterance window of one session (§7.2, §11.2 1–3). */
function runExtractJob(db, job, { now }) {
  const payload = job.payload !== null && typeof job.payload === 'object' ? job.payload : {}
  const sessionId = payload.session_id ?? payload.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new FlywheelError('extract job needs session_id', { code: 'curation_bad_payload' })
  }
  const limit = clamp(Math.floor(Number(payload.limit) || BATCH_LIMIT), 1, 5000)
  const counts = runExtraction(db, { sessionId, limit, now: num(now) })
  return {
    created: counts.facts,
    closed: counts.closed,
    skipped: counts.skipped,
    scanned: counts.scanned,
    contested: counts.contested,
  }
}

/** `calibrate` stage: one global re-fit + profile refresh (§11.2 stage 4). */
function runCalibrateStage(db, _job, { now }) {
  const calibration = applyCalibration(db, { now })
  const profile = compileProfile(db, { now })
  db.setMeta(CALIBRATED_AT_KEY, num(now) ?? Date.now())
  db.setMeta('last_curated_at', num(now) ?? Date.now())
  return {
    created: 0,
    closed: 0,
    skipped: 0,
    calibration: {
      written: calibration.written,
      n: calibration.curve.n,
      ece: calibration.curve.ece,
      brier: calibration.curve.brier,
      qhat: calibration.curve.qhat,
    },
    slots: profile.slots.length,
    tokens: profile.tokens,
  }
}

// ---------------------------------------------------------------------------
// Discovery (the "scan" half of a batch)
// ---------------------------------------------------------------------------

/**
 * Sessions where `raw_event_ref` has utterance-capable events past the
 * normalize watermark. Missing utterances become healing jobs; the watermark
 * advances in the same transaction (outbox, D1).
 */
function discoverNormalize(db, { limit }) {
  const jobs = []
  const advanced = []
  let scanned = 0
  for (const row of db.all('SELECT DISTINCT session_id FROM raw_event_ref ORDER BY session_id')) {
    if (scanned >= limit) break
    const sessionId = String(row.session_id)
    const cursorKey = `${CURSOR_PREFIX.normalize}${sessionId}`
    const cursor = Number(db.meta(cursorKey) ?? 0)
    const remaining = limit - scanned
    if (remaining <= 0) break
    const rows = db.all(
      `SELECT seq, type, time, turn
         FROM raw_event_ref
        WHERE session_id = ? AND seq > ? AND type IN (?, ?, ?)
        ORDER BY seq
        LIMIT ?`,
      sessionId,
      cursor,
      ...UTTERANCE_TYPES,
      remaining,
    )
    if (rows.length === 0) continue
    for (const event of rows) {
      scanned += 1
      if (db.get('SELECT 1 AS ok FROM utterance WHERE session_id = ? AND seq = ?', sessionId, event.seq) !== undefined) continue
      jobs.push({
        stage: 'normalize',
        key: `utterance:${sessionId}:${event.seq}`,
        payload: { session_id: sessionId, seq: event.seq, type: event.type, time: event.time, turn: event.turn, reason: 'missing-utterance' },
      })
    }
    advanced.push([cursorKey, rows[rows.length - 1].seq])
  }
  return { jobs, scanned, advanced }
}

/** Utterances past the extract watermark, one job per session chunk of ≤limit. */
function discoverExtract(db, { limit }) {
  const jobs = []
  let scanned = 0
  for (const row of db.all('SELECT session_id, MAX(seq) AS max_seq FROM utterance GROUP BY session_id ORDER BY session_id')) {
    if (jobs.length >= limit) break
    const sessionId = String(row.session_id)
    const cursorKey = `${CURSOR_PREFIX.extract}${sessionId}`
    const cursor = Number(db.meta(cursorKey) ?? 0)
    if (Number(row.max_seq) <= cursor) continue
    const rows = db.all(
      'SELECT seq FROM utterance WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT ?',
      sessionId,
      cursor,
      limit,
    )
    if (rows.length === 0) continue
    const from = Number(rows[0].seq)
    const to = Number(rows[rows.length - 1].seq)
    jobs.push({
      stage: 'extract',
      key: `chunk:${sessionId}:${from}-${to}`,
      payload: { session_id: sessionId, sessionId, from, to, limit: rows.length },
    })
    scanned += 1
  }
  return { jobs, scanned, advanced: [] }
}

/** Stage registry. `discover: null` marks a stage that runs once per batch (no jobs). */
export const STAGE_SPECS = Object.freeze({
  normalize: Object.freeze({
    name: 'normalize',
    needsModel: false,
    modelCalls: 0,
    discover: discoverNormalize,
    runJob: runNormalizeJob,
  }),
  extract: Object.freeze({
    name: 'extract',
    needsModel: false,
    modelCalls: 0,
    discover: discoverExtract,
    runJob: runExtractJob,
  }),
  calibrate: Object.freeze({
    name: 'calibrate',
    needsModel: false,
    modelCalls: 0,
    discover: null,
    runJob: runCalibrateStage,
  }),
})

/** Accept a stage name or an explicit stage descriptor (used to inject a needsModel stage in tests). */
function resolveStage(stage) {
  if (typeof stage === 'string') {
    const spec = STAGE_SPECS[stage]
    if (spec === undefined) {
      throw new FlywheelError(`unknown curation stage: ${stage}`, { code: 'curation_unknown_stage' })
    }
    return spec
  }
  if (stage !== null && typeof stage === 'object' && typeof stage.name === 'string' && stage.name.length > 0) {
    const base = STAGE_SPECS[stage.name]
    const merged = base === undefined ? { needsModel: false, modelCalls: 0 } : { ...base }
    return { ...merged, ...stage }
  }
  throw new FlywheelError('curation stage must be a name or {name, ...}', { code: 'curation_unknown_stage' })
}

/** Declared model calls for one stage (0 for every stage in this build). */
export function stageCost(stage) {
  const spec = resolveStage(stage)
  const declared = num(spec.modelCalls)
  if (declared !== undefined) return Math.max(0, declared)
  return spec.needsModel === true ? 1 : 0
}

function budgetRemaining(budget, spent = 0) {
  const total = budget === undefined ? 0 : num(budget?.modelCalls)
  if (total === undefined) return 0
  if (total === Infinity) return Infinity
  return Math.max(0, total - Math.max(0, num(spent) ?? 0))
}

function pendingCount(db, stage) {
  return Number(db.get("SELECT COUNT(*) AS n FROM curation_job WHERE stage = ? AND status = 'pending'", stage)?.n ?? 0)
}

function runningCount(db, stage) {
  return Number(db.get("SELECT COUNT(*) AS n FROM curation_job WHERE stage = ? AND status = 'running'", stage)?.n ?? 0)
}

/**
 * Return jobs abandoned by an interrupted runner to `pending`.
 * An interruption is not an attempt, so the attempt counter is refunded (§7.2).
 * Safe because curation is single-writer (§14.3) and every job is idempotent.
 */
function recoverStale(db, { stage, now }) {
  const at = nowOf(now)
  const rows = db.all("SELECT id FROM curation_job WHERE stage = ? AND status = 'running'", stage)
  if (rows.length === 0) return 0
  db.tx(() => {
    for (const row of rows) {
      db.run(
        `UPDATE curation_job
            SET status = 'pending', attempts = MAX(0, attempts - 1), updated_at = ?, last_error = COALESCE(last_error, ?)
          WHERE id = ? AND status = 'running'`,
        at,
        CRASH_REFUND_NOTE,
        row.id,
      )
    }
  })
  return rows.length
}

/** Explicit recovery entry point (crash restart, `/flywheel curate --recover`). */
export function recover(db, { stages = STAGES, now } = {}) {
  let recovered = 0
  for (const entry of stages) recovered += recoverStale(db, { stage: resolveStage(entry).name, now })
  return recovered
}

function emptySummary(name) {
  return { stage: name, processed: 0, created: 0, closed: 0, failed: 0, enqueued: 0, skipped: 0, pending: 0, errors: [] }
}

function absorb(summary, output) {
  summary.created += Number(output?.created ?? 0)
  summary.closed += Number(output?.closed ?? 0)
  summary.skipped += Number(output?.skipped ?? 0)
  for (const key of ['calibration', 'slots', 'tokens']) {
    if (output !== null && output !== undefined && output[key] !== undefined) summary[key] = output[key]
  }
}

function recordSpend(db, calls, now) {
  if (!(calls > 0)) return
  const day = new Date(nowOf(now)).toISOString().slice(0, 10).replace(/-/g, '')
  db.incrMeta(`curation_spend_${day}`, calls)
}

/**
 * Run one batch of a stage: discovery + one ≤`limit` job batch.
 *
 * @param {import('./db.js').Db} db
 * @param {string|object} stage stage name or descriptor
 * @param {{limit?: number, maxJobs?: number, now?: number, budget?: {modelCalls?: number},
 *   signal?: AbortSignal, maxAttempts?: number, scan?: boolean}} [options]
 * @returns {{stage: string, processed: number, created: number, closed: number,
 *   failed: number, enqueued: number, skipped: number, pending: number,
 *   errors: Array<{id: string, error: string, dead: boolean}>, paused?: boolean,
 *   reason?: string, calibration?: any, slots?: number, tokens?: number}}
 */
export function runStage(db, stage, options = {}) {
  const spec = resolveStage(stage)
  const at = nowOf(options.now)
  const limit = clamp(Math.floor(Number(options.limit) || BATCH_LIMIT), 1, 10_000)
  const maxAttempts = clamp(Math.floor(Number(options.maxAttempts) || MAX_ATTEMPTS), 1, 100)
  const scan = options.scan !== false
  const summary = emptySummary(spec.name)

  // Budget gate before any work: a stage that would need a model call pauses
  // instead of spending, and never runs anything (§11.3, A1).
  const cost = stageCost(spec)
  if (cost > budgetRemaining(options.budget, 0)) {
    return { ...summary, pending: pendingCount(db, spec.name), paused: true, reason: 'model-budget' }
  }

  // Stage-level executor (no job queue): one transaction for the whole batch.
  if (spec.discover === null) {
    if (options.signal?.aborted) return { ...summary, pending: 0, paused: false, reason: 'aborted' }
    const output = db.tx(() => spec.runJob(db, null, { now: at, budget: options.budget }))
    summary.processed = 1
    absorb(summary, output)
    recordSpend(db, cost, at)
    return summary
  }

  // Discovery: enqueues + watermark advance commit atomically (outbox, D1).
  if (scan && typeof spec.discover === 'function') {
    const found = db.tx(() => {
      const result = spec.discover(db, { now: at, limit }) ?? {}
      let created = 0
      for (const item of Array.isArray(result.jobs) ? result.jobs : []) {
        const before = db.get('SELECT 1 AS ok FROM curation_job WHERE id = ?', jobId(item.stage ?? spec.name, item.key))
        enqueueInTx(db, { stage: item.stage ?? spec.name, key: item.key, payload: item.payload, now: at })
        if (before === undefined) created += 1
      }
      for (const [key, value] of Array.isArray(result.advanced) ? result.advanced : []) db.setMeta(key, value)
      return { ...result, created }
    })
    summary.enqueued += Number(found.created ?? 0)
  }

  const cap = options.maxJobs === undefined ? limit : clamp(Math.floor(Number(options.maxJobs) || 0), 0, limit)
  if (cap === 0) return { ...summary, pending: pendingCount(db, spec.name) }

  for (const job of lease(db, { stage: spec.name, limit: cap, now: at })) {
    if (options.signal?.aborted) {
      // Hand the unfinished job back instead of leaving it `running`.
      db.run("UPDATE curation_job SET status = 'pending', attempts = MAX(0, attempts - 1) WHERE id = ? AND status = 'running'", job.id)
      return { ...summary, pending: pendingCount(db, spec.name), paused: false, reason: 'aborted' }
    }
    try {
      const output = db.tx(() => {
        const result = spec.runJob(db, job, { now: at, budget: options.budget }) ?? {}
        complete(db, job.id, { now: at })
        return result
      })
      summary.processed += 1
      absorb(summary, output)
      recordSpend(db, cost, at)
    } catch (error) {
      const outcome = fail(db, job.id, error, { now: at, maxAttempts })
      summary.failed += 1
      summary.errors.push({ id: job.id, error: outcome.error ?? String(error), dead: outcome.dead === true })
    }
  }
  summary.pending = pendingCount(db, spec.name)
  return summary
}

/**
 * Run the pipeline: every stage in order, each drained in ≤`limit` batches.
 *
 * @param {import('./db.js').Db} db
 * @param {{stages?: Array<string|object>, maxJobs?: number, now?: number,
 *   budget?: {modelCalls?: number}, signal?: AbortSignal, limit?: number,
 *   maxAttempts?: number, scan?: boolean, recover?: boolean}} [options]
 * @returns {{ran: Array<object>, paused: boolean, reason: string|null,
 *   resumeFrom: {cursors: object, jobs: object, stage: string|null}}}
 */
export function runCuration(db, options = {}) {
  const at = nowOf(options.now)
  const stages = Array.isArray(options.stages) && options.stages.length > 0 ? options.stages : STAGES
  const limit = clamp(Math.floor(Number(options.limit) || BATCH_LIMIT), 1, 10_000)
  const maxAttempts = clamp(Math.floor(Number(options.maxAttempts) || MAX_ATTEMPTS), 1, 100)
  const budget = options.budget === undefined ? { modelCalls: 0 } : options.budget
  const ran = []
  const specList = stages.map((entry) => resolveStage(entry))

  const current = state(db)
  if (current.paused) {
    return {
      ran,
      paused: true,
      reason: current.reason ?? 'paused',
      resumeFrom: { ...checkpoint(db), stage: specList[0]?.name ?? null },
    }
  }

  if (options.recover !== false) {
    for (const spec of specList) recoverStale(db, { stage: spec.name, now: at })
  }

  let executed = 0
  let spent = 0
  let paused = false
  let reason = null
  let stopStage = null
  let aborted = false

  outer: for (const spec of specList) {
    if (options.maxJobs !== undefined && executed >= options.maxJobs) {
      stopStage = spec.name
      break outer
    }
    const cost = stageCost(spec)
    if (cost > budgetRemaining(budget, spent)) {
      paused = true
      reason = 'model-budget'
      stopStage = spec.name
      pause(db, 'model-budget')
      break outer
    }
    const stageBudget = { modelCalls: budgetRemaining(budget, spent) }
    const entry = emptySummary(spec.name)
    if (spec.discover === null) {
      const result = runStage(db, spec, { now: at, budget: stageBudget, maxAttempts, scan: false, signal: options.signal })
      if (result.reason === 'aborted') {
        aborted = true
        stopStage = spec.name
        break outer
      }
      mergeSummary(entry, result)
      executed += result.processed + result.failed
      if (cost > 0 && result.processed + result.failed > 0) spent += cost
      ran.push(entry)
      if (options.maxJobs !== undefined && executed >= options.maxJobs) {
        stopStage = spec.name
        break outer
      }
      continue
    }
    let stop = false
    for (;;) {
      if (options.signal?.aborted) {
        aborted = true
        stopStage = spec.name
        stop = true
        break
      }
      if (options.maxJobs !== undefined && executed >= options.maxJobs) {
        stopStage = spec.name
        stop = true
        break
      }
      const cap = options.maxJobs === undefined ? undefined : Math.max(0, options.maxJobs - executed)
      const result = runStage(db, spec, {
        limit,
        now: at,
        budget: { modelCalls: budgetRemaining(budget, spent) },
        signal: options.signal,
        maxAttempts,
        scan: options.scan,
        maxJobs: cap,
      })
      if (result.paused === true) {
        paused = true
        reason = result.reason ?? 'model-budget'
        stopStage = spec.name
        stop = true
        break
      }
      if (result.reason === 'aborted') {
        aborted = true
        stopStage = spec.name
        stop = true
        break
      }
      mergeSummary(entry, result)
      executed += result.processed + result.failed
      if (cost > 0 && result.processed + result.failed > 0) spent += cost
      if (result.processed === 0 && result.failed === 0) break
      if (Number(result.pending) === 0) break
    }
    ran.push(entry)
    if (stop) break outer
  }

  if (options.maxJobs === undefined && !paused && !aborted && executed > 0) db.setMeta('last_curated_at', at)

  const resume = checkpoint(db)
  return {
    ran,
    paused,
    reason,
    resumeFrom: { ...resume, stage: stopStage ?? null },
  }
}

function mergeSummary(entry, result) {
  for (const key of ['processed', 'created', 'closed', 'failed', 'enqueued', 'skipped']) {
    entry[key] += Number(result[key] ?? 0)
  }
  if (Array.isArray(result.errors) && result.errors.length > 0) entry.errors.push(...result.errors)
  for (const key of ['calibration', 'slots', 'tokens', 'healed']) {
    if (result[key] !== undefined) entry[key] = result[key]
  }
}

/** Debug helper: jobs of one stage with parsed payloads (most recent first). */
export function listJobs(db, { stage, status, limit = 50 } = {}) {
  const clauses = []
  const params = []
  if (typeof stage === 'string') {
    clauses.push('stage = ?')
    params.push(stage)
  }
  if (typeof status === 'string') {
    clauses.push('status = ?')
    params.push(status)
  }
  const where = clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`
  const rows = db.all(
    `SELECT id, stage, status, key, payload, attempts, last_error, created_at, updated_at
       FROM curation_job${where}
      ORDER BY created_at DESC, id
      LIMIT ?`,
    ...params,
    clamp(Math.floor(Number(limit) || 50), 1, 1000),
  )
  return rows.map((row) => ({ ...row, payload: parsePayload(row.payload) }))
}

export { runningCount }
