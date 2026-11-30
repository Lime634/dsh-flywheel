/**
 * WP0 + M0 evidence (WBS T0.1–T0.5, T1.1–T1.8; ARCHITECTURE §15 M0):
 * "100 events ingested, 0 model calls, restart loses nothing".
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { openDb, SCHEMA_VERSION } from '../plugin/src/db.js'
import { createCapture } from '../plugin/src/capture.js'
import { createWriteQueue } from '../plugin/src/write-queue.js'
import { runDoctor, formatDoctor } from '../plugin/src/doctor.js'
import { exportJsonl, importJsonl, purgeSession, sessionSummary } from '../plugin/src/maintenance.js'
import { checkInvariants } from '../plugin/src/invariants.js'
import { mixedLog, session, userMessage, turnStart, assistantMessage } from './fixtures.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const pluginEntry = join(here, '..', 'plugin', 'index.js')

function p95(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)]
}

/** Stub Cordis context: records hooks/commands/effects without a running DSH. */
function stubCtx() {
  const handlers = new Map()
  const registered = []
  const disposers = []
  return {
    handlers,
    registered,
    logger: { warn() {} },
    on(event, handler) {
      handlers.set(event, handler)
      return () => handlers.delete(event)
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    commands: {
      register(definition) {
        registered.push(definition)
        return () => {}
      },
    },
    get() {
      return undefined
    },
  }
}

export const suites = {
  async wp0(t) {
    await t.test('T0.1 doctor: five checks pass on a prepared home', async () => {
      const home = t.tmp('home')
      mkdirSync(join(home, 'sessions', '--proj--', 'session-x'), { recursive: true })
      writeFileSync(join(home, 'sessions', '--proj--', 'session-x', 'session.v4.jsonl.zstd'), 'placeholder')
      const dataDir = join(home, 'flywheel')
      const report = runDoctor({ dbPath: join(dataDir, 'flywheel.db'), dataDir, dshHome: home })
      t.eq(report.checks.length, 5, 'check count')
      t.ok(report.ok, `doctor failed:\n${formatDoctor(report)}`)
    })

    await t.test('T0.1 doctor: broken environment is reported, not thrown', async () => {
      const dataDir = join(t.tmp('broken-home'), 'flywheel')
      const report = runDoctor({ dbPath: join(dataDir, 'flywheel.db'), dataDir, dshHome: join(dataDir, 'missing-home') })
      t.notOk(report.checks[2].ok, 'missing session dir must fail check 3')
      t.eq(report.ok, false, 'overall status')
    })

    await t.test('T0.3 plugin module exposes name/inject/apply and mounts', async () => {
      const plugin = await import(pathToFileURL(pluginEntry).href)
      t.eq(plugin.name, 'dsh-flywheel', 'plugin name')
      t.includes(plugin.inject ?? [], 'commands', 'inject list')
      t.eq(typeof plugin.apply, 'function', 'apply export')
      const root = join(t.tmp('mount'), 'data')
      const ctx = stubCtx()
      plugin.apply(ctx, { root })
      t.eq(ctx.registered.length, 2, 'flywheel + restart commands registered')
      t.eq(JSON.stringify(ctx.registered.map((c) => c.name)), '["flywheel","restart"]', 'command names')
      t.ok(ctx.handlers.has('session/event'), 'session/event hook registered')
      t.ok(existsSync(join(root, 'flywheel.db')), 'database created under configured root')
    })

    await t.test('T0.5 /flywheel doctor reports 5/5 green', async () => {
      const home = t.tmp('home-cmd')
      mkdirSync(join(home, 'sessions', '--proj--', 'session-y'), { recursive: true })
      const root = join(home, 'flywheel')
      process.env.DSH_HOME = home
      try {
        const plugin = await import(pathToFileURL(pluginEntry).href)
        const ctx = stubCtx()
        plugin.apply(ctx, { root })
        const result = await ctx.registered[0].handler({ rawInput: ' doctor' })
        t.eq(result.kind, 'success', `command failed: ${result.text}`)
        t.includes(result.text, '5/5 green', 'doctor summary')
      } finally {
        delete process.env.DSH_HOME
      }
    })

    await t.test('T0.3 /flywheel status and unknown verb behave', async () => {
      const ctx = stubCtx()
      const plugin = await import(pathToFileURL(pluginEntry).href)
      plugin.apply(ctx, { root: join(t.tmp('status'), 'data') })
      const handler = ctx.registered[0].handler
      const status = await handler({ rawInput: '' })
      t.eq(status.kind, 'success', status.text)
      t.includes(status.text, 'events=', 'status counters')
      const unknown = await handler({ rawInput: ' nope' })
      t.eq(unknown.kind, 'error', 'unknown verb')
      t.includes(unknown.text, '未知子命令', 'error message')
    })
  },

  async m0(t) {
    await t.test('T1.1 schema: one pass builds every table; re-running is idempotent', async () => {
      const { db, path } = t.db('schema')
      for (const table of ['meta', 'raw_event_ref', 'observation', 'utterance', 'entity', 'fact', 'episode', 'procedure', 'profile_slot', 'recall_log', 'curation_job', 'dead_job', 'fts_fact_seg', 'fts_fact_raw', 'fts_utt_seg', 'fts_utt_raw']) {
        t.ok(db.hasTable(table), `missing table ${table}`)
      }
      t.eq(db.userVersion(), SCHEMA_VERSION, 'user_version stamped')
      db.close()
      const again = openDb(path)
      t.eq(again.userVersion(), SCHEMA_VERSION, 'user_version after reopen')
      t.eq(again.integrityCheck('quick').ok, true, 'integrity after reopen')
      again.close()
    })

    await t.test('T1.2 db: WAL, busy_timeout, foreign_keys are live', async () => {
      const { db } = t.db('pragmas')
      t.eq(String(db.pragma('journal_mode')).toLowerCase(), 'wal', 'journal_mode')
      t.eq(Number(db.pragma('busy_timeout')), 5000, 'busy_timeout')
      t.eq(Number(db.pragma('foreign_keys')), 1, 'foreign_keys')
      t.eq(Number(db.pragma('synchronous')), 1, 'synchronous=NORMAL')
      db.close()
    })

    await t.test('T1.2 db: a synchronous-only transaction contract is enforced', async () => {
      const { db } = t.db('tx')
      t.throws(() => db.tx(async () => 1), 'tx_async', 'async tx rejected')
      db.tx(() => {
        db.run('INSERT INTO meta(key, value) VALUES (?, ?)', 'k', 'v')
        db.tx(() => db.run('INSERT INTO meta(key, value) VALUES (?, ?)', 'k2', 'v2'))
      })
      t.eq(db.get('SELECT COUNT(*) AS n FROM meta WHERE key IN (?, ?)', 'k', 'k2').n, 2, 'nested tx commits once')
      db.close()
    })

    await t.test('T1.3 migrations: an old database upgrades without losing rows', async () => {
      const dir = t.tmp('migrate')
      const path = join(dir, 'flywheel.db')
      const first = openDb(path)
      first.tx(() => {
        first.run(
          'INSERT INTO fact(id, subject, predicate, object, polarity, confidence, source_kind, source_ref, valid_from, recorded_at, status, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          'f_legacy', '项目X', '使用', 'pnpm', 1, 0.9, 'user_assert', 's:s1:1', 1, 1, 'active', 'h1',
        )
      })
      // Simulate a build that predates migration v2.
      first.exec('ALTER TABLE recall_log DROP COLUMN latency_ms')
      first.setUserVersion(1)
      first.close()

      const upgraded = openDb(path)
      t.eq(upgraded.userVersion(), SCHEMA_VERSION, 'migrated to current')
      t.eq(upgraded.hasColumn('recall_log', 'latency_ms'), true, 'v2 column restored')
      t.eq(upgraded.get('SELECT COUNT(*) AS n FROM fact').n, 1, 'legacy row preserved')
      t.eq(upgraded.get("SELECT object FROM fact WHERE id = 'f_legacy'").object, 'pnpm', 'legacy value preserved')
      upgraded.close()
    })

    await t.test('T1.4 invariants: 5/5 hold on a healthy database', async () => {
      const { db } = t.db('invariants')
      const report = checkInvariants(db)
      t.ok(report.ok, JSON.stringify(report.violations))
      db.close()
    })

    await t.test('T1.5 export → import round trip preserves rows', async () => {
      const { db } = t.db('export-src')
      const capture = createCapture({ db, timer: false })
      for (const event of mixedLog(12)) capture.observe(session(), event)
      await capture.flush()
      db.tx(() => {
        db.run(
          'INSERT INTO fact(id, subject, predicate, object, polarity, confidence, source_kind, source_ref, valid_from, recorded_at, status, hash, seg) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          'f_1', '项目X', '使用', 'pnpm', 1, 0.9, 'user_assert', 's:sess_flywheel_test:2', 1, 1, 'active', 'h1', '项目 X 使用 pnpm',
        )
        db.run('INSERT OR REPLACE INTO profile_slot(slot, content, tokens, version, updated_at, source_fact_ids) VALUES (?, ?, ?, ?, ?, ?)', 'stack', '用 pnpm', 6, 1, 1, '["f_1"]')
      })
      const text = exportJsonl(db)
      const countsBefore = db.stats().counts
      const target = openDb(join(t.tmp('export-dst'), 'flywheel.db'))
      const imported = importJsonl(target, text)
      t.eq(imported.facts, 1, 'facts imported')
      t.gte(imported.observations, 1, 'observations imported')
      t.gte(imported.utterances, 0, 'utterances imported')
      t.eq(target.get('SELECT COUNT(*) AS n FROM raw_event_ref').n, countsBefore.raw_event_ref, 'raw refs imported')
      t.eq(target.get('SELECT object FROM fact WHERE id = ?', 'f_1').object, 'pnpm', 'fact value')
      t.ok(checkInvariants(target).ok, 'invariants hold on the imported copy')
      target.close()
      db.close()
    })

    await t.test('T1.6 benchmark: 100k fact rows insert + index under 3s', async () => {
      const dir = t.tmp('bench')
      const db = openDb(join(dir, 'bench.db'))
      const rows = 100_000
      const started = performance.now()
      db.tx(() => {
        for (let i = 0; i < rows; i += 1) {
          db.run(
            'INSERT INTO fact(id, subject, predicate, object, confidence, source_kind, source_ref, valid_from, recorded_at, status, hash, seg) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            `f_${i}`, `项目${i % 500}`, '使用', `pnpm-${i % 97}`, 0.8, 'tool_output', `s:s:${i}`, i, i, 'active', `h${i}`, `项目 ${i % 500} 使用 pnpm ${i % 97}`,
          )
        }
      })
      const elapsed = performance.now() - started
      const count = db.get('SELECT COUNT(*) AS n FROM fact').n
      t.eq(count, rows, 'row count')
      t.lte(elapsed, 3000, `100k insert took ${elapsed.toFixed(0)}ms`)
      db.close()
    })

    await t.test('T1.7 single writer: 100 duplicate writes of one key produce one row', async () => {
      const { db } = t.db('idempotent')
      const capture = createCapture({ db, timer: false })
      const events = mixedLog(6)
      for (let round = 0; round < 100; round += 1) {
        for (const event of events) capture.observe(session(), event)
      }
      await capture.flush()
      t.eq(db.get('SELECT COUNT(*) AS n FROM raw_event_ref').n, 6, 'raw refs deduped')
      const duplicatedTop = db.get('SELECT seq, COUNT(*) AS n FROM observation GROUP BY seq HAVING COUNT(*) > 3')
      t.eq(duplicatedTop, undefined, 'duplicate observations collapsed')
      db.close()
    })

    await t.test('T1.7 write queue: bounded buffer never exceeds maxBuffer', async () => {
      const written = []
      const queue = createWriteQueue({ flush: async (items) => written.push(...items), maxBuffer: 50, batchSize: 10, flushMs: 60000, timer: false })
      for (let i = 0; i < 500; i += 1) queue.push(i)
      await queue.flush()
      const stats = queue.stats()
      t.lte(stats.maxDepth, 50, `maxDepth ${stats.maxDepth}`)
      t.gte(written.length + stats.dropped, 500, 'every item flushed or counted')
    })

    await t.test('T1.8 crash recovery: SIGKILL loses at most one batch', async () => {
      const dir = t.tmp('crash')
      const dbPath = join(dir, 'flywheel.db')
      const script = `
        import { openDb } from ${JSON.stringify(pathToFileURL(join(here, '..', 'plugin', 'src', 'db.js')).href)}
        import { createCapture } from ${JSON.stringify(pathToFileURL(join(here, '..', 'plugin', 'src', 'capture.js')).href)}
        import { mixedLog, session } from ${JSON.stringify(pathToFileURL(join(here, 'fixtures.mjs')).href)}
        const db = openDb(process.env.FLYWHEEL_DB)
        const capture = createCapture({ db, batchSize: 64, flushMs: 60000, timer: false })
        for (const event of mixedLog(100)) capture.observe(session(), event)
        process.stdout.write('READY\\n')
        setInterval(() => {}, 1000)
      `
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env, FLYWHEEL_DB: dbPath },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let out = ''
      let err = ''
      child.stdout.on('data', (chunk) => { out += chunk })
      child.stderr.on('data', (chunk) => { err += chunk })
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`child did not become ready: ${err}`)), 20000)
        child.stdout.on('data', () => {
          if (out.includes('READY')) {
            clearTimeout(timer)
            resolve()
          }
        })
        child.on('exit', (code) => {
          clearTimeout(timer)
          reject(new Error(`child exited early (${code}): ${err}`))
        })
      })
      child.kill('SIGKILL')
      await new Promise((resolve) => child.on('exit', resolve))

      const db = openDb(dbPath)
      const rows = db.get('SELECT COUNT(*) AS n FROM raw_event_ref').n
      t.lte(100 - rows, 64, `lost ${100 - rows} events (batch=64)`)
      t.eq(db.integrityCheck('quick').ok, true, 'database still valid after SIGKILL')
      db.close()
    })

    await t.test('M0 acceptance: 100 events, 0 model calls, restart loses nothing', async () => {
      const { db, path } = t.db('m0')
      let networkCalls = 0
      const originalFetch = globalThis.fetch
      globalThis.fetch = () => {
        networkCalls += 1
        throw new Error('flywheel must never call the network')
      }
      const latencies = []
      let capture
      try {
        capture = createCapture({ db, timer: false })
        const events = mixedLog(100)
        for (const event of events) {
          const started = performance.now()
          capture.observe(session(), event)
          latencies.push(performance.now() - started)
        }
        await capture.flush()
      } finally {
        globalThis.fetch = originalFetch
      }
      t.eq(networkCalls, 0, 'zero model/network calls during capture')
      t.eq(db.get('SELECT COUNT(*) AS n FROM raw_event_ref').n, 100, '100 events ingested')
      const kinds = db.all('SELECT DISTINCT kind FROM observation').map((row) => row.kind).sort()
      t.gte(kinds.length, 8, `signal kinds present: ${kinds.join(',')}`)
      t.lte(p95(latencies), 5, `capture p95 ${p95(latencies).toFixed(2)}ms`)
      t.eq(db.get('SELECT COUNT(*) AS n FROM session_meta WHERE event_count = 100').n, 1, 'session counters')
      const observationsBefore = db.get('SELECT COUNT(*) AS n FROM observation').n
      db.close()

      const reopened = openDb(path)
      t.eq(reopened.get('SELECT COUNT(*) AS n FROM raw_event_ref').n, 100, 'restart: no loss')
      t.eq(reopened.get('SELECT COUNT(*) AS n FROM observation').n, observationsBefore, 'restart: observations intact')
      t.ok(checkInvariants(reopened).ok, 'restart: invariants hold')
      reopened.close()
    })

    await t.test('M0 purge: session cascade leaves nothing behind', async () => {
      const { db } = t.db('purge')
      const capture = createCapture({ db, timer: false })
      for (const event of mixedLog(20)) capture.observe(session(), event)
      await capture.flush()
      db.tx(() => {
        db.run(
          'INSERT INTO fact(id, subject, predicate, object, polarity, confidence, source_kind, source_ref, valid_from, recorded_at, status, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          'f_purge', '项目X', '使用', 'pnpm', 1, 0.9, 'user_assert', 's:sess_flywheel_test:2', 1, 1, 'active', 'h1',
        )
      })
      const before = sessionSummary(db, 'sess_flywheel_test')
      t.gte(before.refs, 20, 'events before purge')
      const counts = purgeSession(db, 'sess_flywheel_test')
      t.gte(counts.facts, 1, 'facts purged')
      t.eq(db.get('SELECT COUNT(*) AS n FROM raw_event_ref').n, 0, 'raw refs gone')
      t.eq(db.get('SELECT COUNT(*) AS n FROM observation').n, 0, 'observations gone')
      t.eq(db.get('SELECT COUNT(*) AS n FROM fact').n, 0, 'facts gone')
      t.ok(checkInvariants(db).ok, `invariants after purge: ${JSON.stringify(checkInvariants(db).violations)}`)
      db.close()
    })
  },
}
