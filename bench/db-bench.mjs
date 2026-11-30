#!/usr/bin/env node
/**
 * T1.6 benchmark: 100k-row write path + index + query cost inside one file.
 * `node bench/db-bench.mjs [rows]`
 *
 * Prints the numbers quoted by PROGRESS.md. Uses the real schema and the real
 * FTS write path (`plugin/src/index.js`), not a synthetic table.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../plugin/src/db.js'
import { indexFact, indexUtterance, segMatchQuery } from '../plugin/src/index.js'
import { segmentText } from '../plugin/src/text.js'

const rows = Number(process.argv[2] ?? 100_000)
const dir = mkdtempSync(join(tmpdir(), 'flywheel-db-bench-'))
const db = openDb(join(dir, 'bench.db'))

const tools = ['pnpm', 'vite', 'esbuild', 'tsc', 'node', 'python', 'cargo', 'gcc']
const errs = ['linker error', '类型不匹配', '超时', '权限拒绝', '内存溢出', '端口占用']
const verbs = ['编译', '测试', '部署', '构建', '打包']

function factAt(i) {
  const subject = `项目${i % 500}`
  const predicate = ['使用', '偏好', '避免', '决定'][i % 4]
  const object = `${tools[i % tools.length]}${verbs[(i * 3) % verbs.length]}${errs[(i * 7) % errs.length]}`
  return { id: `f_${i}`, subject, predicate, object }
}

const started = performance.now()
db.tx(() => {
  for (let i = 0; i < rows; i += 1) {
    const fact = factAt(i)
    const seg = segmentText(`${fact.subject} ${fact.predicate} ${fact.object}`)
    db.run(
      'INSERT INTO fact(id, subject, predicate, object, confidence, source_kind, source_ref, valid_from, recorded_at, status, hash, seg) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      fact.id, fact.subject, fact.predicate, fact.object, 0.8, 'tool_output', `s:s:${i}`, i, i, 'active', `h${i}`, seg,
    )
    indexFact(db, { ...fact, seg })
  }
})
const writeMs = performance.now() - started
db.rebuild('facts')
const dbSize = db.get('PRAGMA page_count') && db.stats().sizeBytes

const queries = ['编译', '使用 pnpm', 'linker error', 'build/12', '项目 42 测试超时']
const timings = {}
for (const query of queries) {
  const terms = query.split(/\s+/).filter(Boolean)
  const match = segMatchQuery(terms)
  const samples = []
  for (let i = 0; i < 20; i += 1) {
    const t0 = performance.now()
    db.all('SELECT fact_id, bm25(fts_fact_seg) AS rank FROM fts_fact_seg WHERE seg MATCH ? ORDER BY rank LIMIT 200', match)
    samples.push(performance.now() - t0)
  }
  samples.sort((a, b) => a - b)
  timings[query] = { p50: samples[10], p95: samples[18] }
}

const trigramTimings = {}
for (const query of ['编译', 'linker error']) {
  const samples = []
  for (let i = 0; i < 10; i += 1) {
    const t0 = performance.now()
    db.all('SELECT fact_id FROM fts_fact_raw WHERE text MATCH ? LIMIT 200', `"${query.replace(/"/g, '""')}"`)
    samples.push(performance.now() - t0)
  }
  samples.sort((a, b) => a - b)
  trigramTimings[query] = { p50: samples[5], p95: samples[9] }
}

// Utterance corpus with the same write path (used by the deep-recall channel).
const uttStart = performance.now()
db.tx(() => {
  for (let i = 0; i < rows; i += 1) {
    const text = `用户说：项目${i % 500} 用 ${tools[i % tools.length]} ${verbs[i % verbs.length]} 时${errs[(i * 7) % errs.length]}，见 build/${i}.log`
    const seg = segmentText(text)
    db.run(
      'INSERT INTO utterance(id, session_id, seq, role, lang, text, seg, tokens, trust, hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      `u_${i}`, `s${i % 100}`, i, 'user', 'zh', text, seg, 40, 'T0', `h${i}`, i,
    )
    indexUtterance(db, { id: `u_${i}`, text, seg })
  }
})
const uttMs = performance.now() - uttStart

const stats = db.stats()
console.log(`rows: ${rows}`)
console.log(`fact write+index: ${writeMs.toFixed(0)}ms (${Math.round(rows / (writeMs / 1000)).toLocaleString()}/s)`)
console.log(`utterance write+index: ${uttMs.toFixed(0)}ms (${Math.round(rows / (uttMs / 1000)).toLocaleString()}/s)`)
console.log(`db size: ${(stats.sizeBytes / 1024 / 1024).toFixed(1)} MB`)
for (const [query, t] of Object.entries(timings)) {
  console.log(`seg  q=${JSON.stringify(query).padEnd(28)} p50=${t.p50.toFixed(2)}ms p95=${t.p95.toFixed(2)}ms`)
}
for (const [query, t] of Object.entries(trigramTimings)) {
  console.log(`tri  q=${JSON.stringify(query).padEnd(28)} p50=${t.p50.toFixed(2)}ms p95=${t.p95.toFixed(2)}ms`)
}
db.close()
rmSync(dir, { recursive: true, force: true })
