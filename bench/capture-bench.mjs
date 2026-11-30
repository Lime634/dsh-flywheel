/**
 * Flywheel 采集钩子延迟基准 — WP2 T2.6，质量门 G2（p95 < 5 ms）。
 * 运行：node bench/capture-bench.mjs
 *
 * 与 fts-bench 一样零依赖、只用工作区目录（.flywheel-bench/capture/）。
 * 测的是 hook 路径：`capture.observe(session, event)` 的同步耗时，含每
 * batchSize 条触发的同步 SQLite 提交（真实主循环的最坏形态）。
 */

import { mkdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../plugin/src/db.js'
import { createCapture } from '../plugin/src/capture.js'
import { mixedLog, session } from '../test/fixtures.mjs'

const N = Number(process.env.N ?? 1000)
const BATCH = Number(process.env.BATCH ?? 64)
const THRESHOLD_MS = 5
const root = join(process.cwd(), '.flywheel-bench', 'capture')
rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })

const dbPath = join(root, 'capture.db')
const db = openDb(dbPath)
const now = () => 1_700_000_000_000
const capture = createCapture({ db, batchSize: BATCH, flushMs: 60_000, timer: false, now })

function percentile(values, q) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1))]
}

// Warm-up on a throwaway session so the measured run is not dominated by
// first-touch setup, and so replay accounting cannot skew the numbers.
const warm = createCapture({ db, batchSize: BATCH, flushMs: 60_000, timer: false, now })
const WARMUP_SESSION = 'sess_bench_warmup'
for (const event of mixedLog(100)) warm.observe({ id: WARMUP_SESSION }, event)
await warm.flush()
await warm.close()
// Drop the warm-up rows so the reported counts describe the measured run only.
for (const table of ['raw_event_ref', 'observation', 'session_meta']) {
  db.run(`DELETE FROM ${table} WHERE session_id = ?`, WARMUP_SESSION)
}

const events = mixedLog(N)
const latencies = []
const started = performance.now()
for (const event of events) {
  const t0 = performance.now()
  capture.observe(session(), event)
  latencies.push(performance.now() - t0)
}
await capture.flush()
const totalMs = performance.now() - started

const p50 = percentile(latencies, 0.5)
const p95 = percentile(latencies, 0.95)
const p99 = percentile(latencies, 0.99)
const max = Math.max(...latencies)
const mean = latencies.reduce((sum, value) => sum + value, 0) / latencies.length
const rows = {
  raw_event_ref: Number(db.get('SELECT COUNT(*) AS n FROM raw_event_ref')?.n ?? 0),
  observation: Number(db.get('SELECT COUNT(*) AS n FROM observation')?.n ?? 0),
}
const stats = capture.stats()
const dbKb = statSync(dbPath).size / 1024
const rssMb = process.memoryUsage().rss / 1024 / 1024
const pass = p95 < THRESHOLD_MS

console.log('Flywheel capture bench — WP2 T2.6 / 门 G2')
console.log(`node ${process.version}, N=${N} events, batchSize=${BATCH}, timer=off (explicit flush)`)
console.log(`warm-up: 100 events on a throwaway session (not measured)`)
console.log(`measured: ${latencies.length} observe() calls, ${totalMs.toFixed(1)} ms wall (${Math.round(latencies.length / (totalMs / 1000)).toLocaleString('en-US')} events/s)`)
console.log(`  p50 ${p50.toFixed(3)} ms`)
console.log(`  p95 ${p95.toFixed(3)} ms  (gate < ${THRESHOLD_MS} ms)`)
console.log(`  p99 ${p99.toFixed(3)} ms`)
console.log(`  max ${max.toFixed(3)} ms, mean ${mean.toFixed(3)} ms`)
console.log(`db rows: raw_event_ref=${rows.raw_event_ref} observation=${rows.observation}, file ${dbKb.toFixed(0)} KB`)
console.log(`queue: maxDepth=${stats.queue.maxDepth} batchSize=${BATCH} dropped=${stats.dropped} replayed=${stats.replayed}`)
console.log(`dead letters: ${stats.deadLettered}, flush failures: ${stats.flushFailures}`)
console.log(`rss ${rssMb.toFixed(1)} MB`)
console.log(`G2 gate p95 < ${THRESHOLD_MS} ms: ${pass ? 'PASS' : 'FAIL'} (${p95.toFixed(3)} ms)`)

await capture.close()
db.close()
rmSync(root, { recursive: true, force: true })
process.exit(pass ? 0 : 1)
