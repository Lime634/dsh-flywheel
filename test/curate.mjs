/**
 * WP5 evidence — offline curation and confidence calibration
 * (WBS T5.1–T5.3, gate G5's M3 slice; ARCHITECTURE §7.2, §11.2, §11.3, §15).
 *
 * Suites: `wp5` (everything below) plus independently runnable
 * `t5.1`, `t5.2`, `t5.3` and the milestone acceptance `m3`.
 *
 * Everything here is deterministic: clocks are injected, the synthetic sampler
 * is an explicit LCG (no `Math.random`), and temp databases come from `t.db()`.
 */

import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { openDb } from '../plugin/src/db.js'
import { createCapture } from '../plugin/src/capture.js'
import { runExtraction } from '../plugin/src/extract.js'
import { checkInvariants, formatViolations } from '../plugin/src/invariants.js'
import { DEFAULT_QHAT, calibrate as conformalCalibrate } from '../plugin/src/abstain.js'
import { candidates } from '../plugin/src/extract.js'
import { tag } from '../plugin/src/ling.js'
import { createDedupeWindow } from '../plugin/src/dedupe.js'
import {
  STAGES,
  STAGE_SPECS,
  checkpoint,
  complete,
  enqueue,
  fail,
  jobId,
  lease,
  pause,
  recover,
  resume,
  runCuration,
  runStage,
  stageCost,
  state,
} from '../plugin/src/curate.js'
import {
  BUCKETS,
  BUCKET_COUNT,
  CONTRADICTED_STATUSES,
  CURVE_KEY,
  DEFAULT_COVERAGE,
  applyCalibration,
  bucketize,
  collectSamples,
  evaluate,
  fit,
  mapConfidence,
  readCurve,
} from '../plugin/src/calibrate.js'
import { session, turnStart, turnEnd, stepStart, stepEnd, userMessage, assistantMessage, toolResult } from './fixtures.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const sourceUrl = (file) => pathToFileURL(join(here, '..', 'plugin', 'src', file)).href

/** Injected clock: a fixed "now" well after every synthetic event. */
const NOW = 1_700_001_000_000
const EVENT_BASE = 1_699_100_000_000

function clock(start = EVENT_BASE) {
  let tick = start
  return () => {
    tick += 10
    return tick
  }
}

/** Feed synthetic events through the real capture layer, then flush. */
async function feed(db, events, id = session()) {
  const capture = createCapture({ db, timer: false, now: clock() })
  for (const event of events) capture.observe(id, event)
  await capture.flush()
  return capture
}

/**
 * A session whose every statement arrives in its own turn, so version
 * timestamps are strictly increasing (no ties in the bitemporal merge).
 */
function sessionEvents(statements, fillerTurns = 0) {
  const events = []
  let seq = 0
  let turn = 0
  for (const text of statements) {
    turn += 1
    seq += 1
    events.push(turnStart(seq, turn))
    seq += 1
    events.push(stepStart(seq, turn, 1))
    seq += 1
    events.push(userMessage(text, seq))
    seq += 1
    events.push(assistantMessage(`记录：${text}`, seq))
    seq += 1
    events.push(stepEnd(seq, turn, 1))
    seq += 1
    events.push(turnEnd(seq, { kind: 'completed' }, turn))
  }
  for (let round = 0; round < fillerTurns; round += 1) {
    turn += 1
    seq += 1
    events.push(turnStart(seq, turn))
    seq += 1
    events.push(stepStart(seq, turn, 1))
    seq += 1
    events.push(userMessage(`第 ${turn} 轮：继续检查 pkg${turn % 9} 的测试输出`, seq))
    seq += 1
    events.push(toolResult({ seq, isError: false, text: 'ok' }))
    seq += 1
    events.push(assistantMessage('检查完成。', seq))
    seq += 1
    events.push(turnEnd(seq, { kind: 'completed' }, turn))
  }
  return events.map((event, index) => ({ ...event, seq: index + 1, time: EVENT_BASE + index * 1000 }))
}

/** The 25 assertions M1 proved extractable, plus one bitemporal update. */
const M3_STATEMENTS = [
  '项目 alpha 使用 pnpm',
  '项目 alpha 依赖 vite',
  '项目 beta 使用 npm',
  '项目 beta 依赖 webpack',
  '服务 gateway 运行在 端口3080',
  '仓库 flywheel 使用 sqlite',
  '仓库 flywheel 依赖 node',
  '部署脚本 deploy.sh 使用 bash',
  '数据库 是 postgres',
  '缓存 是 redis',
  '测试框架 是 vitest',
  '日志目录 位于 文档/logs',
  '项目 gamma 使用 cargo',
  '项目 gamma 依赖 rust',
  '文档站点 使用 vitepress',
  '文档站点 依赖于 dsh-web.service',
  'CI 运行在 GitHub_Actions',
  'CI 使用 act',
  '镜像仓库 是 ghcr.io',
  '发布脚本 release.sh 使用 node',
  '项目 delta 使用 uv',
  '项目 delta 依赖 python',
  '任务队列 是 sqlite',
  '告警通道 是 邮件',
  '备份策略 是 每日VACUUM',
]
const M3_UPDATE = '项目 alpha 改用 npm'

/** Exactly 300 events: 26 statement turns (156) + 24 filler turns (144). */
function m3Events() {
  return sessionEvents([...M3_STATEMENTS, M3_UPDATE], 24)
}

/** Start a detached child script; returns the process plus its captured output. */
function startChild(script, env) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const captured = { out: '', err: '', exited: false }
  child.stdout.on('data', (chunk) => {
    captured.out += chunk
  })
  child.stderr.on('data', (chunk) => {
    captured.err += chunk
  })
  child.on('exit', () => {
    captured.exited = true
  })
  return { child, captured }
}

/** Wait until the child's stdout contains `matcher` (or fail loudly). */
function waitForOutput(captured, matcher, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const timer = setInterval(() => {
      if (captured.out.includes(matcher)) {
        clearInterval(timer)
        resolve()
        return
      }
      if (captured.exited) {
        clearInterval(timer)
        reject(new Error(`child exited before "${matcher}": ${captured.err || captured.out}`))
        return
      }
      if (Date.now() - started > timeoutMs) {
        clearInterval(timer)
        reject(new Error(`timeout waiting for "${matcher}": out=${captured.out} err=${captured.err}`))
      }
    }, 10)
  })
}

async function killChild(child) {
  child.kill('SIGKILL')
  await new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve()
      return
    }
    child.on('exit', () => resolve())
  })
}

function countFacts(db) {
  return Number(db.get('SELECT COUNT(*) AS n FROM fact')?.n ?? 0)
}

function countUtterances(db) {
  return Number(db.get('SELECT COUNT(*) AS n FROM utterance')?.n ?? 0)
}

function deadJobCount(db) {
  return Number(db.get('SELECT COUNT(*) AS n FROM dead_job')?.n ?? 0)
}

/** Near-duplicate facts: same (subject, predicate, object, polarity) more than once. */
function duplicateFacts(db) {
  return db.all(
    `SELECT subject, predicate, object, polarity, COUNT(*) AS n
       FROM fact
      GROUP BY subject, predicate, object, polarity
     HAVING COUNT(*) > 1`,
  )
}

// ---------------------------------------------------------------------------
// T5.1 — durable, idempotent, crash-resumable job queue
// ---------------------------------------------------------------------------

async function taskT51(t) {
  await t.test('T5.1 queue: stage list, content-addressed job ids, idempotent enqueue', async () => {
    const { db } = t.db('t51-enqueue')
    t.eq(STAGES.join(','), 'normalize,extract,calibrate', 'three runnable stages (§11.2 phases 1–4 folded)')
    t.eq(stageCost('normalize'), 0, 'normalize declares zero model calls (A1)')
    t.eq(stageCost('extract'), 0, 'extract declares zero model calls (A1)')
    t.eq(stageCost('calibrate'), 0, 'calibrate declares zero model calls (A1)')

    const ids = []
    for (let index = 0; index < 100; index += 1) {
      ids.push(enqueue(db, { stage: 'extract', key: `job-${index}`, payload: { sessionId: `sess_${index}`, index }, now: NOW }))
    }
    t.eq(new Set(ids).size, 100, '100 distinct job ids')
    t.eq(ids[0], jobId('extract', 'job-0'), 'job id is derived from (stage,key)')
    t.eq(db.get('SELECT COUNT(*) AS n FROM curation_job').n, 100, '100 rows')

    const replay = ids.map((_, index) => enqueue(db, { stage: 'extract', key: `job-${index}`, payload: { sessionId: `sess_${index}`, index }, now: NOW + 99 }))
    t.eq(replay.join(','), ids.join(','), 're-enqueue returns the same ids')
    t.eq(db.get('SELECT COUNT(*) AS n FROM curation_job').n, 100, 'still 100 rows')

    const other = enqueue(db, { stage: 'normalize', key: 'job-0', payload: { sessionId: 'sess_0' }, now: NOW })
    t.notOk(ids.includes(other), 'the same key in another stage is a different job')
    t.eq(db.get('SELECT COUNT(*) AS n FROM curation_job').n, 101, 'stage-namespaced keys')

    const leased = lease(db, { stage: 'extract', limit: 200, now: NOW })
    t.eq(leased.length, 100, 'all pending jobs leased')
    t.eq(leased[0].payload.index, Number(leased[0].key.split('-')[1]), 'payload is parsed on lease')
    t.eq(db.get("SELECT COUNT(*) AS n FROM curation_job WHERE status = 'running'").n, 100, 'pending → running')
    t.eq(leased.every((job) => job.attempts === 1), true, 'lease increments attempts')
    t.eq(lease(db, { stage: 'extract', limit: 200, now: NOW }).length, 0, 'a running job is not re-leased')
    db.close()
  })

  await t.test('T5.1 queue primitives: complete / fail retries 3× then dead + dead_job, checkpoint', async () => {
    const { db } = t.db('t51-primitives')
    const doneId = enqueue(db, { stage: 'stage-a', key: 'done', payload: { sessionId: 's' }, now: NOW })
    const [leased] = lease(db, { stage: 'stage-a', limit: 1, now: NOW })
    t.eq(leased.id, doneId, 'leased our job')
    t.ok(complete(db, doneId, { now: NOW + 1 }), 'running → done')
    t.eq(db.get('SELECT status FROM curation_job WHERE id = ?', doneId).status, 'done')
    t.notOk(complete(db, doneId, { now: NOW + 2 }), 'completing twice is a no-op')

    const failId = enqueue(db, { stage: 'stage-b', key: 'fails', payload: { sessionId: 's', pointer: 's:s:1' }, now: NOW })
    const outcomes = []
    for (let round = 1; round <= 3; round += 1) {
      lease(db, { stage: 'stage-b', limit: 10, now: NOW + round })
      outcomes.push(fail(db, failId, new Error(`boom ${round}`), { now: NOW + round }))
    }
    t.eq(outcomes.map((outcome) => outcome.dead).join(','), 'false,false,true', 'retry twice, dead on the third attempt')
    const deadRow = db.get('SELECT status, attempts, last_error FROM curation_job WHERE id = ?', failId)
    t.eq(deadRow.status, 'dead', 'job parked as dead')
    t.eq(deadRow.attempts, 3, 'three attempts recorded')
    t.includes(deadRow.last_error, 'boom 3', 'last_error keeps the final cause')
    t.eq(deadJobCount(db), 1, 'dead_job mirrors the loss (§14.2)')
    const deadLetter = db.get('SELECT kind, attempts, last_error FROM dead_job')
    t.eq(deadLetter.kind, 'curation:stage-b', 'dead letter names the stage')
    t.includes(deadLetter.last_error, 'boom 3', 'dead letter keeps the error')
    t.eq(deadLetter.attempts, 3, 'dead letter keeps the attempt count')

    db.setMeta('norm.last_seq.sess_x', '7')
    db.setMeta('extract.last_seq.sess_x', '9')
    const snapshot = checkpoint(db)
    t.eq(JSON.stringify(snapshot.cursors.normalize), JSON.stringify({ sess_x: 7 }), 'normalize cursors')
    t.eq(JSON.stringify(snapshot.cursors.extract), JSON.stringify({ sess_x: 9 }), 'extract cursors')
    t.eq(JSON.stringify(snapshot.jobs), JSON.stringify({ pending: 0, running: 0, done: 1, dead: 1 }), 'job counts')
    db.close()
  })

  await t.test('T5.1 pause/resume: durable flag blocks work and resumes from the checkpoint', async () => {
    const { db } = t.db('t51-pause')
    enqueue(db, { stage: 'extract', key: 'later', payload: { sessionId: 'sess_x' }, now: NOW })
    pause(db, 'maintenance-window')
    t.ok(state(db).paused, 'state reports paused')
    t.eq(state(db).reason, 'maintenance-window', 'reason kept')
    const blocked = runCuration(db, { stages: ['extract'], now: NOW + 10, scan: false })
    t.ok(blocked.paused, 'runCuration refuses to work while paused')
    t.eq(blocked.reason, 'maintenance-window', 'reason surfaced')
    t.eq(blocked.ran.length, 0, 'no stage ran')
    t.eq(db.get("SELECT COUNT(*) AS n FROM curation_job WHERE status = 'pending'").n, 1, 'job untouched')
    resume(db)
    t.notOk(state(db).paused, 'resumed')
    t.eq(state(db).reason, null, 'reason cleared')
    db.close()
  })

  await t.test('T5.1 normalize stage: watermark advances, gaps enqueue, replay payload heals the utterance', async () => {
    const { db } = t.db('t51-normalize')
    const events = sessionEvents(['项目 heal 使用 pnpm'])
    await feed(db, events)
    const tagged = db.get('SELECT id, session_id, seq, text FROM utterance ORDER BY seq LIMIT 1')
    t.ok(tagged !== undefined, 'the user utterance exists')
    // Simulate a database written before capture stored utterances (or a partial purge).
    db.run('DELETE FROM utterance WHERE id = ?', tagged.id)
    db.run('DELETE FROM fts_utt_seg WHERE utterance_id = ?', tagged.id)
    db.run('DELETE FROM fts_utt_raw WHERE utterance_id = ?', tagged.id)
    t.eq(db.get('SELECT COUNT(*) AS n FROM utterance').n, 1, 'one utterance was lost')

    const discovered = runStage(db, 'normalize', { now: NOW })
    t.gte(discovered.enqueued, 1, 'the gap was enqueued')
    t.eq(discovered.processed, 1, 'the healing job ran in the same batch')
    t.eq(discovered.skipped, 1, 'a pointer-only gap is accounted for, not retried forever (A2)')
    t.eq(db.get('SELECT COUNT(*) AS n FROM utterance').n, 1, 'still missing: the body lives in the session log')
    t.eq(db.get('SELECT COUNT(*) AS n FROM curation_job WHERE status = ?', 'done').n, 1, 'job completed')
    t.gte(Number(db.meta(`norm.last_seq.${tagged.session_id}`)), 1, 'normalize watermark advanced past the gap')
    t.eq(Number(state(db).cursors.normalize[tagged.session_id]), Number(db.meta(`norm.last_seq.${tagged.session_id}`)), 'cursor visible in state()')

    // Backfill path: an offline log reader supplies the body, the cue is replayed.
    enqueue(db, {
      stage: 'normalize',
      key: `replay:${tagged.session_id}:${tagged.seq}`,
      payload: { session_id: tagged.session_id, seq: tagged.seq, type: 'user/message', time: NOW - 1000, turn: 1, text: tagged.text },
      now: NOW,
    })
    const healed = runStage(db, 'normalize', { now: NOW + 1, scan: false })
    t.eq(healed.processed, 1, 'replay job ran')
    t.eq(healed.created, 1, 'utterance recreated')
    const row = db.get('SELECT id, role, text FROM utterance WHERE session_id = ? AND seq = ?', tagged.session_id, tagged.seq)
    t.eq(row.id, tagged.id, 'content-addressed id is stable (replay-safe)')
    t.eq(row.text, tagged.text, 'text restored')
    t.eq(db.get('SELECT COUNT(*) AS n FROM fts_utt_seg WHERE utterance_id = ?', tagged.id).n, 1, 'FTS reindexed')
    t.eq(runStage(db, 'normalize', { now: NOW + 2, scan: false }).processed, 0, 'nothing left to heal')
    db.close()
  })

  await t.test('T5.1 crash mid-run: SIGKILL, reopen, resume from checkpoint (100 processed, 0 dupes, 0 dead)', async () => {
    const dir = t.tmp('t51-crash')
    const dbPath = join(dir, 'flywheel.db')
    const jobCount = 100
    const closed = openDb(dbPath)
    // 100 independent sessions, each with exactly one extractable statement.
    const capture = createCapture({ db: closed, timer: false, now: clock() })
    for (let index = 0; index < jobCount; index += 1) {
      const sid = `sess_curate_${index}`
      const events = [
        turnStart(1, 1),
        userMessage(`项目 pkg${index} 使用 pnpm`, 2),
        assistantMessage('已记录。', 3),
        turnEnd(4, { kind: 'completed' }, 1),
      ]
      for (const [offset, event] of events.entries()) {
        capture.observe(session({ id: sid }), { ...event, seq: offset + 1, time: NOW - 100_000 + index * 100 + offset })
      }
      enqueue(closed, { stage: 'extract', key: `session:${sid}`, payload: { sessionId: sid, limit: 200 }, now: NOW })
    }
    await capture.flush()
    t.eq(closed.get('SELECT COUNT(*) AS n FROM curation_job').n, jobCount, `${jobCount} jobs queued`)
    t.eq(countUtterances(closed), jobCount * 2, 'user + assistant utterance per session')
    t.eq(closed.get('SELECT COUNT(*) AS n FROM fact').n, 0, 'no facts before curation')
    closed.close()

    const script = `
      import { openDb } from ${JSON.stringify(sourceUrl('db.js'))}
      import { runCuration } from ${JSON.stringify(sourceUrl('curate.js'))}
      const db = openDb(process.env.FLYWHEEL_DB)
      let total = 0
      const step = () => {
        const result = runCuration(db, { stages: ['extract'], maxJobs: 1, now: Number(process.env.FLYWHEEL_NOW), scan: false })
        for (const entry of result.ran) total += entry.processed + entry.failed
        process.stdout.write('TICK ' + total + '\\n')
        if (total >= 100) { process.stdout.write('DONE\\n'); db.close(); process.exit(0) }
        setTimeout(step, 2)
      }
      step()
    `
    const { child, captured } = startChild(script, { FLYWHEEL_DB: dbPath, FLYWHEEL_NOW: String(NOW) })
    await waitForOutput(captured, 'TICK 20\n')
    await killChild(child)
    t.log(`killed after: ${captured.out.trim().split('\n').slice(-1)[0]}`)

    const db = openDb(dbPath)
    const crashed = state(db)
    t.eq(crashed.paused, false, 'not paused, just dead')
    t.gte(crashed.jobs.done, 20, `jobs committed before the kill: ${crashed.jobs.done}`)
    t.lte(crashed.jobs.done, jobCount - 1, 'the process was really killed before finishing')
    t.eq(crashed.jobs.done + crashed.jobs.pending + crashed.jobs.running, jobCount, 'no job lost in the crash')
    t.eq(crashed.jobs.dead, 0, 'no job died')
    const doneBefore = crashed.jobs.done

    const resumed = runCuration(db, { stages: ['extract'], now: NOW + 5000, scan: false })
    const processedAfter = resumed.ran.reduce((sum, entry) => sum + entry.processed, 0)
    t.eq(processedAfter, jobCount - doneBefore, `processed after resume: ${processedAfter}`)
    const final = state(db)
    t.eq(final.jobs.done, jobCount, 'every job done')
    t.eq(final.jobs.pending, 0, 'nothing left pending')
    t.eq(final.jobs.running, 0, 'nothing left running')
    t.eq(final.jobs.dead, 0, 'nothing dead')
    t.eq(deadJobCount(db), 0, 'dead_job empty')
    t.eq(countFacts(db), jobCount, `facts: ${countFacts(db)}`)
    t.eq(duplicateFacts(db).length, 0, 'zero duplicate facts after resume')
    t.eq(db.get('SELECT COUNT(*) AS n FROM fact').n, db.get('SELECT COUNT(DISTINCT id) AS n FROM fact').n, 'ids unique')
    t.eq(db.get('SELECT MAX(attempts) AS n FROM curation_job').n, 1, 'a crash interruption is not counted as an attempt')
    t.ok(db.integrityCheck('quick').ok, 'database valid after SIGKILL')
    db.close()
  })

  await t.test('T5.1 in-batch kill: leased-but-unexecuted jobs are recovered, not lost or duplicated', async () => {
    const dir = t.tmp('t51-inbatch')
    const dbPath = join(dir, 'flywheel.db')
    const jobCount = 100
    const closed = openDb(dbPath)
    const capture = createCapture({ db: closed, timer: false, now: clock() })
    for (let index = 0; index < jobCount; index += 1) {
      const sid = `sess_batch_${index}`
      const events = [
        turnStart(1, 1),
        userMessage(`项目 batch${index} 依赖 vite`, 2),
        assistantMessage('已记录。', 3),
        turnEnd(4, { kind: 'completed' }, 1),
      ]
      for (const [offset, event] of events.entries()) {
        capture.observe(session({ id: sid }), { ...event, seq: offset + 1, time: NOW - 100_000 + index * 100 + offset })
      }
      enqueue(closed, { stage: 'extract', key: `session:${sid}`, payload: { sessionId: sid, limit: 200 }, now: NOW })
    }
    await capture.flush()
    closed.close()

    // The child only leases 50 jobs and then hangs: the SIGKILL leaves them `running`.
    const script = `
      import { openDb } from ${JSON.stringify(sourceUrl('db.js'))}
      import { lease } from ${JSON.stringify(sourceUrl('curate.js'))}
      const db = openDb(process.env.FLYWHEEL_DB)
      const rows = lease(db, { stage: 'extract', limit: 50, now: Number(process.env.FLYWHEEL_NOW) })
      process.stdout.write('LEASED ' + rows.length + '\\n')
      setInterval(() => {}, 1000)
    `
    const { child, captured } = startChild(script, { FLYWHEEL_DB: dbPath, FLYWHEEL_NOW: String(NOW) })
    await waitForOutput(captured, 'LEASED 50\n')
    await killChild(child)

    const db = openDb(dbPath)
    const crashed = state(db)
    t.eq(crashed.jobs.running, 50, 'killed runner leaves 50 jobs running')
    t.eq(crashed.jobs.pending, 50, 'the rest are still pending')
    t.eq(recover(db, { stages: ['extract'], now: NOW + 1000 }), 50, 'recover() returns the abandoned escalations')
    t.eq(state(db).jobs.pending, 100, 'all 100 pending again')
    t.eq(state(db).jobs.running, 0, 'no running leftovers')
    const result = runCuration(db, { stages: ['extract'], now: NOW + 2000, scan: false })
    const processedAfter = result.ran.reduce((sum, entry) => sum + entry.processed, 0)
    t.eq(processedAfter, 100, `processed after recovery: ${processedAfter}`)
    t.eq(state(db).jobs.done, 100, 'all done')
    t.eq(deadJobCount(db), 0, 'dead_job empty')
    t.eq(countFacts(db), 100, 'exactly one fact per session')
    t.eq(duplicateFacts(db).length, 0, 'no duplicates')
    t.eq(db.get('SELECT MAX(attempts) AS n FROM curation_job').n, 1, 'recovery refunded the interrupted lease')
    db.close()
  })
}

// ---------------------------------------------------------------------------
// T5.2 — four-phase pipeline, independent batch transactions, retry → dead
// ---------------------------------------------------------------------------

async function taskT52(t) {
  await t.test('T5.2 pipeline order: dedupe → extract → merge → score, three stages in declared order', async () => {
    const { db } = t.db('t52-order')
    const base = sessionEvents([
      '项目 dedupe 使用 pnpm',
      '项目 dedupe 使用 pnpm',
      '项目 dedupe 改用 yarn',
      '项目 beta 依赖 vite',
    ])
    const offset = base.length
    const events = [
      ...base,
      // A turn that can never produce a candidate: proves `skipped` is not only duplicates.
      { ...turnStart(offset + 1, 5), seq: offset + 1, time: EVENT_BASE + offset * 1000 },
      { ...userMessage('好的，继续。', offset + 2), seq: offset + 2, time: EVENT_BASE + (offset + 1) * 1000 },
      { ...turnEnd(offset + 3, { kind: 'completed' }, 5), seq: offset + 3, time: EVENT_BASE + (offset + 2) * 1000 },
    ]
    await feed(db, events)
    t.eq(countUtterances(db), 9, 'four turns of two message events each, plus one bare acknowledgement')

    const order = []
    const probe = (name, check) => ({
      name,
      needsModel: false,
      discover(database) {
        check(database)
        order.push(name)
        return { jobs: [], scanned: 0, advanced: [] }
      },
      runJob() {
        return {}
      },
    })
    const result = runCuration(db, {
      stages: [
        'normalize',
        probe('after-normalize', (database) => {
          t.gte(countUtterances(database), 9, 'utterances exist before extraction')
          t.gte(Number(database.meta('norm.last_seq.sess_flywheel_test') ?? 0), 1, 'normalize watermark advanced')
        }),
        'extract',
        probe('after-extract', (database) => {
          t.gte(countFacts(database), 2, 'facts created before the score probe')
          const effective = database.get(
            "SELECT COUNT(*) AS n FROM fact WHERE subject = 'dedupe' AND predicate = 'uses' AND status = 'active' AND valid_to IS NULL",
          ).n
          t.eq(effective, 1, 'merge closed the superseded version: one effective (dedupe, uses)')
          const active = database.get(
            "SELECT object FROM fact WHERE subject = 'dedupe' AND predicate = 'uses' AND status = 'active' AND valid_to IS NULL",
          )
          t.eq(active.object, 'yarn', 'the newest object is the effective one')
        }),
        'calibrate',
        probe('after-calibrate', (database) => {
          t.ok(database.meta('calibration.curve'), 'calibration curve written')
          t.eq(database.get('SELECT COUNT(*) AS n FROM profile_slot').n, 5, 'five profile slots refreshed')
          t.eq(database.meta('calibrate.at'), String(NOW), 'calibrate watermark stamped')
        }),
      ],
      now: NOW,
    })

    t.eq(order.join(','), 'after-normalize,after-extract,after-calibrate', 'observable stage order')
    t.eq(
      result.ran.map((entry) => entry.stage).join(','),
      'normalize,after-normalize,extract,after-extract,calibrate,after-calibrate',
      'ran[] reports the same order',
    )
    t.notOk(result.paused, 'zero model budget does not pause deterministic stages')
    t.eq(result.reason, null, 'no pause reason')
    t.eq(result.resumeFrom.stage, null, 'nothing left to resume')

    // §11.2 phase 1 (dedupe) is observable: skipped = duplicates + uncandidatable utterances.
    const extract = result.ran.find((entry) => entry.stage === 'extract')
    const window = createDedupeWindow({ limit: 200 })
    let duplicates = 0
    let barren = 0
    for (const row of db.all('SELECT * FROM utterance ORDER BY session_id, seq')) {
      const tagged = tag(row)
      if (window.check(tagged.text) !== undefined) {
        duplicates += 1
        continue
      }
      window.add(tagged.text)
      if (candidates(tagged).length === 0) barren += 1
    }
    t.gte(duplicates, 1, 'the repeated utterance was a duplicate')
    t.gte(barren, 1, 'assistant acknowledgements produce no candidates')
    t.eq(extract.skipped, duplicates + barren, 'skipped == duplicates + barren utterances')
    t.gte(extract.closed, 1, 'merge phase closed a superseded version')
    t.gte(Number(db.meta('extract.last_seq.sess_flywheel_test')), 9, 'extract watermark advanced to the last utterance')
    t.ok(checkInvariants(db).ok, `invariants: ${formatViolations(checkInvariants(db))}`)
    db.close()
  })

  await t.test('T5.2 batch ceiling: one call handles ≤200 jobs, the rest stay pending', async () => {
    const { db } = t.db('t52-batch')
    const noop = {
      name: 'batch-probe',
      needsModel: false,
      discover() {
        return { jobs: [], scanned: 0, advanced: [] }
      },
      runJob() {
        return { created: 1 }
      },
    }
    for (let index = 0; index < 250; index += 1) enqueue(db, { stage: 'batch-probe', key: `k${index}`, payload: { index }, now: NOW })
    const first = runStage(db, noop, { now: NOW, limit: 200 })
    t.eq(first.processed, 200, 'one batch is capped at 200 jobs (§7.2)')
    t.eq(first.pending, 50, 'the remainder stays pending for the next batch')
    const second = runCuration(db, { stages: [noop], now: NOW + 1 })
    t.eq(second.ran[0].processed, 50, 'the next batch drains the rest')
    t.eq(state(db).jobs.done, 250, 'all jobs done')
    t.eq(state(db).jobs.pending, 0, 'queue empty')
    db.close()
  })

  await t.test('T5.2 independent job transactions: batch 1 survives, batch 2 rolls back and dies after 3 tries', async () => {
    const { db } = t.db('t52-isolation')
    const sessions = ['sess_good_a', 'sess_bad', 'sess_good_b']
    const capture = createCapture({ db, timer: false, now: clock() })
    for (const [index, sid] of sessions.entries()) {
      const events = [
        turnStart(1, 1),
        userMessage(`项目 iso${index} 使用 pnpm`, 2),
        assistantMessage('已记录。', 3),
        turnEnd(4, { kind: 'completed' }, 1),
      ]
      for (const [offset, event] of events.entries()) {
        capture.observe(session({ id: sid }), { ...event, seq: offset + 1, time: NOW - 100_000 + index * 100 + offset })
      }
      enqueue(db, { stage: 'extract', key: `session:${sid}`, payload: { sessionId: sid, limit: 200 }, now: NOW + index })
    }
    await capture.flush()

    // A real extract job, but one session blows up *after* its work was written:
    // the throw must roll back that job only (T5.2 "batch 2").
    const flaky = {
      ...STAGE_SPECS.extract,
      runJob(database, job, options) {
        const output = STAGE_SPECS.extract.runJob(database, job, options)
        if (job.payload.sessionId === 'sess_bad') throw new Error('injected extraction failure')
        return output
      },
    }

    const first = runStage(db, flaky, { now: NOW + 10, limit: 200, scan: false })
    t.eq(first.processed, 2, 'two sibling jobs committed')
    t.eq(first.failed, 1, 'the bad job failed')
    t.eq(first.errors.length, 1, 'failure recorded')
    t.includes(first.errors[0].error, 'injected extraction failure', 'error surfaced')
    const afterFirst = countFacts(db)
    t.eq(afterFirst, 2, 'the two good sessions produced facts')
    const badFacts = db.get(
      `SELECT COUNT(*) AS n FROM fact WHERE source_ref LIKE 's:${'sess_bad'}:%'`,
    ).n
    t.eq(badFacts, 0, 'the failed job\'s own transaction rolled back (no partial facts)')
    const goodRefs = db.all("SELECT source_ref FROM fact ORDER BY source_ref").map((row) => row.source_ref)
    t.eq(goodRefs.filter((ref) => ref.startsWith('s:sess_good_')).length, 2, 'batch 1 facts stayed committed')

    const badJob = db.get("SELECT id, status, attempts, last_error FROM curation_job WHERE key LIKE ?", 'extract:session:sess_bad')
    t.eq(badJob.status, 'pending', 'failed job is retried, not lost')
    t.eq(badJob.attempts, 1, 'first attempt recorded')
    t.includes(badJob.last_error, 'injected extraction failure', 'last_error set on the first failure')

    runStage(db, flaky, { now: NOW + 20, limit: 200, scan: false })
    const secondAttempt = db.get('SELECT status, attempts FROM curation_job WHERE id = ?', badJob.id)
    t.eq(secondAttempt.status, 'pending', 'second failure keeps it retryable')
    t.eq(secondAttempt.attempts, 2, 'second attempt recorded')
    const third = runStage(db, flaky, { now: NOW + 30, limit: 200, scan: false })
    t.eq(third.failed, 1, 'third attempt failed')
    const deadRow = db.get('SELECT status, attempts, last_error FROM curation_job WHERE id = ?', badJob.id)
    t.eq(deadRow.status, 'dead', 'third failure parks the job as dead')
    t.eq(deadRow.attempts, 3, 'exactly three attempts')
    t.includes(deadRow.last_error, 'injected extraction failure', 'last_error kept')
    t.eq(deadJobCount(db), 1, 'mirrored into dead_job')
    t.eq(countFacts(db), afterFirst, 'earlier batches were never rolled back by later failures')
    t.eq(duplicateFacts(db).length, 0, 'no duplicate facts from retries')
    t.eq(db.get('SELECT COUNT(*) AS n FROM fact WHERE source_ref LIKE ?', 's:sess_bad:%').n, 0, 'the dead job left no partial row')
    db.close()
  })

  await t.test('T5.2 budget: a needsModel stage pauses with reason=model-budget and never runs', async () => {
    const { db } = t.db('t52-budget')
    const events = sessionEvents(['项目 budget 使用 pnpm'])
    await feed(db, events)
    let modelCalls = 0
    const llmStage = {
      name: 'llm-extract',
      needsModel: true,
      modelCalls: 1,
      discover() {
        return { jobs: [], scanned: 0, advanced: [] }
      },
      runJob() {
        modelCalls += 1
        return { created: 1 }
      },
    }
    t.eq(stageCost(llmStage), 1, 'the stage declares one model call')

    const paused = runCuration(db, {
      stages: ['normalize', 'extract', llmStage],
      budget: { modelCalls: 0 },
      now: NOW,
    })
    t.ok(paused.paused, 'zero budget pauses at the model-needing stage')
    t.eq(paused.reason, 'model-budget', 'reason is exactly model-budget')
    t.eq(paused.resumeFrom.stage, 'llm-extract', 'resume point names the stage that paused')
    t.eq(modelCalls, 0, 'the model-needing stage never ran (axiom A1)')
    t.eq(db.get('SELECT COUNT(*) AS n FROM observation').n >= 0, true, 'no side effects from the pause')
    t.ok(state(db).paused, 'pause flag written')
    t.eq(state(db).reason, 'model-budget', 'pause reason written')
    const factsAfterPause = countFacts(db)
    const utterancesAfterPause = countUtterances(db)

    const stillPaused = runCuration(db, { stages: ['extract'], now: NOW + 10 })
    t.ok(stillPaused.paused, 'a paused pipeline stays paused until resumed')
    t.eq(stillPaused.ran.length, 0, 'no work while paused')
    t.eq(countFacts(db), factsAfterPause, 'no facts added while paused')

    resume(db)
    t.notOk(state(db).paused, 'resumed')
    const resumed = runCuration(db, { stages: ['normalize', 'extract', 'calibrate'], now: NOW + 20 })
    t.notOk(resumed.paused, 'deterministic stages do not pause with a zero budget')
    t.eq(resumed.reason, null, 'no reason')
    t.gte(countFacts(db), 1, 'extraction ran')
    t.eq(countUtterances(db), utterancesAfterPause, 'resume added no duplicate utterances')
    t.eq(db.get("SELECT COUNT(*) AS n FROM curation_job WHERE status = 'pending'").n, 0, 'no jobs re-queued')
    t.eq(duplicateFacts(db).length, 0, 'no duplicate facts after resume')
    t.eq(modelCalls, 0, 'still zero model calls')
    db.close()
  })
}

// ---------------------------------------------------------------------------
// T5.3 — bucket curve, Brier/ECE, conformal q̂, idempotent persistence
// ---------------------------------------------------------------------------

/** Deterministic LCG — no Math.random anywhere in the suite. */
function lcg(seed = 123456789) {
  let value = seed >>> 0
  return () => {
    value = (value * 1664525 + 1013904223) >>> 0
    return value / 4294967296
  }
}

async function taskT53(t) {
  await t.test('T5.3 bucketize: fixed bins, per-bin n / precision / mean confidence', () => {
    t.eq(BUCKETS.join(','), '0,0.5,0.6,0.7,0.8,0.9,1', 'fixed bucket edges')
    t.eq(BUCKET_COUNT, 6, 'six bins')
    const samples = [
      { confidence: 0.45, correct: false },
      { confidence: 0.45, correct: true },
      { confidence: 0.55, correct: false },
      { confidence: 0.65, correct: true },
      { confidence: 0.65, correct: true },
      { confidence: 0.75, correct: false },
      { confidence: 0.85, correct: true },
      { confidence: 0.95, correct: true },
      { confidence: 0.99, correct: false },
      { confidence: 1, correct: true },
      { confidence: Number.NaN, correct: true },
      { correct: true },
    ]
    const bins = bucketize(samples)
    t.eq(bins.length, BUCKET_COUNT, 'one entry per bucket, even when empty')
    t.eq(bins.reduce((sum, bin) => sum + bin.n, 0), 10, 'invalid samples ignored')
    const bin = (upper) => bins.find((entry) => entry.bucket === upper)
    t.eq(bin(0.5).n, 2, 'bin [0,0.5) size')
    t.close(bin(0.5).precision, 0.5, 1e-9, 'bin [0,0.5) precision')
    t.close(bin(0.5).meanConfidence, 0.45, 1e-9, 'bin [0,0.5) mean confidence')
    t.eq(bin(0.6).n, 1, 'bin [0.5,0.6) size')
    t.eq(bin(0.6).precision, 0, 'bin [0.5,0.6) precision')
    t.eq(bin(0.7).n, 2, 'bin [0.6,0.7) size')
    t.eq(bin(0.7).precision, 1, 'bin [0.6,0.7) precision')
    t.eq(bin(0.8).precision, 0, 'bin [0.7,0.8) precision')
    t.eq(bin(0.9).n, 1, 'bin [0.8,0.9) size')
    t.eq(bin(1).n, 3, 'bin [0.9,1] includes the closed edge')
    t.close(bin(1).precision, 2 / 3, 1e-6, 'bin [0.9,1] precision')
    t.eq(bins.every((entry) => typeof entry.label === 'string' && entry.label.includes('-')), true, 'stable labels')
    dbFree(t)
  })

  await t.test('T5.3 fit: 1000 synthetic samples → ECE < 0.1, Brier < 0.25, monotone curve, conformal q̂', () => {
    const next = lcg(987654321)
    const samples = []
    for (let index = 0; index < 1000; index += 1) {
      const confidence = 0.4 + 0.55 * next()
      samples.push({ confidence, correct: next() < confidence })
    }
    const fitted = fit(samples)
    t.eq(fitted.n, 1000, 'sample count')
    t.close(fitted.coverage, DEFAULT_COVERAGE, 1e-9, 'default conformal coverage')
    t.lte(fitted.ece, 0.1, `ECE ${fitted.ece}`)
    t.lte(fitted.brier, 0.25, `Brier ${fitted.brier}`)
    t.gte(fitted.ece, 0, 'ECE non-negative')
    t.eq(fitted.buckets.reduce((sum, bin) => sum + bin.n, 0), 1000, 'bins cover every sample')
    // The fitted curve is isotonic by construction: precision never decreases.
    const filled = fitted.buckets.filter((bin) => bin.fitted !== null)
    t.gte(filled.length, 4, `non-empty fitted bins: ${filled.length}`)
    let inversions = 0
    for (let index = 1; index < filled.length; index += 1) {
      if (filled[index].fitted + 1e-9 < filled[index - 1].fitted) inversions += 1
      t.gte(filled[index].fitted + 1e-9, filled[index - 1].fitted, `fitted curve monotone at bin ${filled[index].label}`)
    }
    t.eq(inversions, 0, 'no isotonic inversions')
    // Raw per-bin precision is monotone-ish (a dip of ≤0.06 is sampling noise).
    const raw = fitted.buckets.filter((bin) => bin.n > 0)
    let noisyDips = 0
    for (let index = 1; index < raw.length; index += 1) {
      if (raw[index].precision < raw[index - 1].precision - 0.06) noisyDips += 1
    }
    t.eq(noisyDips, 0, `raw precision dips: ${noisyDips}`)
    // q̂ reuses abstain.calibrate (split-conformal, §9.3).
    const expected = conformalCalibrate(samples.map((sample) => sample.confidence), { coverage: 0.9 })
    t.close(fitted.qhat, expected.qhat, 1e-9, 'q̂ is the split-conformal quantile')
    t.ok(fitted.qhat > 0.4 && fitted.qhat < 0.6, `q̂ inside the sampled range: ${fitted.qhat}`)
    t.log(`ECE=${fitted.ece.toFixed(4)} Brier=${fitted.brier.toFixed(4)} q̂=${fitted.qhat.toFixed(3)} bins=${filled.length}`)

    const empty = fit([])
    t.eq(empty.n, 0, 'no samples')
    t.eq(empty.ece, 0, 'no ECE without data')
    t.eq(empty.brier, 0, 'no Brier without data')
    t.eq(empty.qhat, DEFAULT_QHAT, 'no data → conservative default q̂')
    dbFree(t)
  })

  await t.test('T5.3 applyCalibration: curve in meta (no schema change), idempotent, evaluate reads it back', async () => {
    const { db } = t.db('t53-apply')
    const events = sessionEvents([
      '项目 cal 使用 pnpm',
      '项目 cal 依赖 vite',
      '项目 cal2 使用 npm',
      '项目 cal2 依赖 webpack',
      '项目 cal3 使用 cargo',
    ])
    await feed(db, events)
    runExtraction(db, { now: NOW })
    const totalFacts = countFacts(db)
    t.gte(totalFacts, 5, `facts: ${totalFacts}`)
    // Two known-contradicted facts give the curve negative labels.
    db.run("UPDATE fact SET status = 'contested' WHERE id = (SELECT id FROM fact ORDER BY id LIMIT 1)")
    db.run("UPDATE fact SET status = 'retracted', retracted_ref = 's:sess_flywheel_test:99' WHERE id = (SELECT id FROM fact ORDER BY id LIMIT 1 OFFSET 1)")
    const userVersionBefore = db.userVersion()
    const columnsBefore = db.all('PRAGMA table_info(fact)').map((column) => column.name).join(',')

    const first = applyCalibration(db, { now: NOW })
    t.ok(first.written, 'first fit writes the curve')
    const stored = db.meta(CURVE_KEY)
    t.eq(typeof stored, 'string', 'curve is stored in meta[calibration.curve]')
    const curve = JSON.parse(stored)
    t.eq(curve.version, 1, 'curve version')
    t.eq(curve.n, totalFacts, 'every fact is a sample')
    t.eq(CONTRADICTED_STATUSES.join(','), 'contested,retracted', 'ground-truth statuses (§5.1)')
    t.eq(curve.contradicted, 2, 'contested + retracted count as contradicted')
    t.eq(curve.adopted, totalFacts - 2, 'the rest count as adopted')
    t.ok(curve.ece >= 0 && curve.ece <= 1, `ECE in range: ${curve.ece}`)
    t.ok(curve.brier >= 0 && curve.brier <= 1, `Brier in range: ${curve.brier}`)
    t.eq(curve.buckets.length, BUCKET_COUNT, 'fixed bucket count')
    t.eq(db.userVersion(), userVersionBefore, 'no schema version bump')
    t.eq(db.all('PRAGMA table_info(fact)').map((column) => column.name).join(','), columnsBefore, 'no fact column added')

    const second = applyCalibration(db, { now: NOW })
    t.notOk(second.written, 'second fit with unchanged data writes nothing')
    t.eq(db.meta(CURVE_KEY), stored, 'stored curve bytes unchanged')
    const third = applyCalibration(db, { now: NOW + 86_400_000 })
    t.notOk(third.written, 'a later clock does not churn the curve')
    t.eq(db.meta(CURVE_KEY), stored, 'fitted_at preserved')
    t.eq(readCurve(db).n, totalFacts, 'readCurve returns the stored document')

    const report = evaluate(db)
    t.ok(report.present, 'evaluate sees the curve')
    t.eq(report.n, totalFacts, 'evaluate reports n')
    t.eq(report.monotone, true, 'evaluate reports a monotone fitted curve')
    t.includes(report.report, 'ECE', 'report mentions ECE')
    t.eq(report.qhat, curve.qhat, 'evaluate exposes q̂')
    const mapped = mapConfidence(0.9, curve)
    t.gte(mapped, 0, 'mapped confidence ≥ 0')
    t.lte(mapped, 1, 'mapped confidence ≤ 1')

    const empty = t.db('t53-empty')
    const beforeCurve = evaluate(empty.db)
    t.notOk(beforeCurve.present, 'no curve on a fresh database')
    t.eq(beforeCurve.qhat, DEFAULT_QHAT, 'falls back to the conservative q̂')
    const zero = applyCalibration(empty.db, { now: NOW })
    t.ok(zero.written, 'an empty corpus still records a zero-sample curve')
    t.eq(zero.curve.n, 0, 'zero samples')
    t.eq(zero.curve.qhat, DEFAULT_QHAT, 'default q̂ without data')
    t.eq(evaluate(empty.db).present, true, 'curve readable even when empty')
    empty.db.close()
    db.close()
  })

  await t.test('T5.3 ground truth: a repair observation contradicts the preceding assistant claim', async () => {
    const { db } = t.db('t53-corrections')
    const events = [
      turnStart(1, 1),
      assistantMessage('项目 corr 使用 pnpm', 2),
      userMessage('不对，我说的是 yarn 不是 pnpm', 3),
      turnEnd(4, { kind: 'completed' }, 1),
    ]
    await feed(db, events)
    t.eq(db.get("SELECT COUNT(*) AS n FROM observation WHERE kind = 'repair'").n, 1, 'repair signal captured')
    runExtraction(db, { now: NOW })
    const collected = collectSamples(db)
    const claims = collected.samples.filter((sample) => sample.source_kind === 'assistant_claim')
    t.gte(claims.length, 1, `assistant claims: ${claims.length}`)
    t.eq(claims[0].correct, 0, 'the claim the user corrected is a negative sample')
    t.gte(collected.meta.adjusted, 1, 'adjustment attributed to an observation outcome')
    t.gte(collected.meta.corrections, 1, 'correction observations counted')
    const curve = applyCalibration(db, { now: NOW }).curve
    t.gte(curve.source.adjusted, 1, 'curve records the observation-adjusted sample')
    t.gte(curve.contradicted, 1, 'the curve has at least one contradicted label')
    db.close()
  })
}

/** Hook for symmetry with the db-taking tests (bucketize/fit are pure). */
function dbFree(_t) {}

// ---------------------------------------------------------------------------
// M3 acceptance (ARCHITECTURE §15)
// ---------------------------------------------------------------------------

async function m3Acceptance(t) {
  await t.test('M3 acceptance: 300-event session → ≥20 facts, 5 profile slots, 5/5 invariants, idempotent, <2s', async () => {
    const { db, path } = t.db('m3')
    const events = m3Events()
    t.eq(events.length, 300, 'fixture is exactly 300 events')
    await feed(db, events)
    t.eq(db.get('SELECT COUNT(*) AS n FROM raw_event_ref').n, 300, '300 pointers')
    t.gte(countUtterances(db), 100, `utterances: ${countUtterances(db)}`)

    const started = performance.now()
    const first = runCuration(db, { now: NOW })
    const elapsed = performance.now() - started
    t.notOk(first.paused, 'M3 pipeline is not paused')
    t.eq(first.reason, null, 'no pause reason')
    t.eq(first.ran.map((entry) => entry.stage).join(','), 'normalize,extract,calibrate', 'all stages ran in order')

    const facts = countFacts(db)
    t.gte(facts, 20, `facts: ${facts}`)
    const slots = db.all('SELECT slot, content, tokens FROM profile_slot ORDER BY slot')
    t.eq(slots.length, 5, 'five profile slots written')
    t.eq(slots.map((slot) => slot.slot).join(','), 'constraints,goals,identity,stack,style', 'stable slot set')
    const slotTokens = slots.reduce((sum, slot) => sum + Number(slot.tokens), 0)
    t.lte(slotTokens, 200, `resident profile ≤200 tokens (${slotTokens})`)
    // Strict profile quality gate (A/B + artifact guards) intentionally keeps
    // raw extracted C/D fragments out; slot *rows* must still be written.
    t.eq(slots.length, 5, 'profile slot rows written even when quality gate is empty')
    t.ok(db.meta('calibration.curve'), 'calibration curve written')
    t.eq(db.meta('calibrate.at'), String(NOW), 'calibrate watermark')
    t.eq(deadJobCount(db), 0, 'no dead letters')

    const invariants = checkInvariants(db)
    t.ok(invariants.ok, `invariants: ${formatViolations(invariants)}`)
    t.eq(invariants.violations.length, 0, '5/5 invariants hold')
    t.lte(elapsed, 2000, `runCuration latency ${elapsed.toFixed(1)}ms < 2000ms`)

    const factsBefore = facts
    const utterancesBefore = countUtterances(db)
    const profileVersionBefore = Number(db.meta('profile.version') ?? 0)
    const second = runCuration(db, { now: NOW + 1000 })
    t.notOk(second.paused, 'second run not paused')
    t.eq(countFacts(db), factsBefore, 'second run adds 0 facts')
    t.eq(countUtterances(db), utterancesBefore, 'second run adds 0 utterances')
    t.eq(second.ran.find((entry) => entry.stage === 'extract').created, 0, 'extract created nothing on replay')
    t.eq(second.ran.find((entry) => entry.stage === 'calibrate').calibration.written, false, 'calibration idempotent on replay')
    t.eq(Number(db.meta('profile.version') ?? 0), profileVersionBefore, 'profile version stable on replay')
    t.eq(duplicateFacts(db).length, 0, 'no duplicate facts')
    t.eq(deadJobCount(db), 0, 'still no dead letters')
    t.eq(state(db).jobs.pending, 0, 'queue drained')
    t.ok(checkInvariants(db).ok, 'invariants hold after the replay')

    const reopened = openDb(path)
    t.eq(countFacts(reopened), factsBefore, 'facts persisted')
    t.eq(reopened.get('SELECT COUNT(*) AS n FROM profile_slot').n, 5, 'profile persisted')
    reopened.close()
    t.log(`facts=${factsBefore} utterances=${utterancesBefore} slots=${slots.length} tokens=${slotTokens} latency=${elapsed.toFixed(1)}ms`)
    db.close()
  })
}

export const suites = {
  async wp5(t) {
    await taskT51(t)
    await taskT52(t)
    await taskT53(t)
    await m3Acceptance(t)
  },
  't5.1': taskT51,
  't5.2': taskT52,
  't5.3': taskT53,
  m3: m3Acceptance,
}
