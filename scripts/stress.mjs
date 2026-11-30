#!/usr/bin/env node
/**
 * T7.1 — scale regression: build a fact corpus, measure recall latency and
 * index size, and fail when the §7.3 budget is exceeded.
 *
 *   node scripts/stress.mjs            # 100k + 300k
 *   node scripts/stress.mjs --rows 100000 --json
 *
 * Budgets (§7.3, §9.4): p95 < 50 ms at 100k facts; at 300k the documented
 * strategy is df-pruning + 180-day window, so the gate is p95 < 150 ms.
 */

import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../plugin/src/db.js'
import { indexFact, indexUtterance } from '../plugin/src/index.js'
import { search } from '../plugin/src/recall.js'
import { segmentText } from '../plugin/src/text.js'

const TOOLS = ['pnpm', 'npm', 'vite', 'esbuild', 'tsc', 'node', 'python', 'cargo', 'gcc', 'uv']
const VERBS = ['编译', '测试', '部署', '构建', '打包', '发布']
const ERRS = ['linker error', '类型不匹配', '超时', '权限拒绝', '内存溢出', '端口占用', '找不到符号']

const QUERIES = [
  '编译', '使用 pnpm', 'linker error', 'build/12', '项目 42 测试超时',
  '上次那个编译报错', 'dsh-web.service', '不要用 emoji', 'pnpm lockfile', '重启 web 服务',
]

export function corpusRow(i) {
  const subject = `项目${i % 500}`
  const predicate = ['uses', 'depends_on', 'failed_with', 'prefers'][i % 4]
  // Coprime strides so tools/verbs/errors all cycle without collapsing (a
  // generator bug here manufactures a 100% df term and fakes a slow query).
  const object = `${TOOLS[i % TOOLS.length]} ${VERBS[(i * 5) % VERBS.length]} ${ERRS[(i * 3) % ERRS.length]}`
  return { id: `f_${i}`, subject, predicate, object }
}

function build(rows) {
  const dir = mkdtempSync(join(tmpdir(), 'flywheel-stress-'))
  const db = openDb(join(dir, 'stress.db'))
  const started = performance.now()
  db.tx(() => {
    for (let i = 0; i < rows; i += 1) {
      const fact = corpusRow(i)
      const seg = segmentText(`${fact.subject} ${fact.predicate} ${fact.object}`)
      db.run(
        `INSERT INTO fact(id, subject, predicate, object, polarity, confidence, source_kind, source_ref, valid_from, recorded_at, status, hash, seg)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        fact.id, fact.subject, fact.predicate, fact.object, 1, 0.8, 'tool_output', `s:s:${i}`, i * 1000, i * 1000, 'active', `h${i}`, seg,
      )
      indexFact(db, { ...fact, seg })
    }
    for (let i = 0; i < rows; i += 1) {
      const text = `用户说：项目${i % 500} 用 ${TOOLS[(i * 7) % TOOLS.length]} ${VERBS[(i * 5) % VERBS.length]} 时${ERRS[(i * 3) % ERRS.length]}，见 build/${i}.log`
      const seg = segmentText(text)
      db.run(
        `INSERT INTO utterance(id, session_id, seq, role, lang, text, seg, tokens, trust, hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        `u_${i}`, `s${i % 100}`, i, 'user', 'zh', text, seg, 40, 'T0', `uh${i}`, i * 1000,
      )
      indexUtterance(db, { id: `u_${i}`, text, seg })
    }
  })
  const writeMs = performance.now() - started
  return { db, dir, writeMs }
}

function measure(db, rows, now) {
  const timings = []
  const perQuery = []
  for (const query of QUERIES) {
    const samples = []
    let hits = 0
    for (let i = 0; i < 10; i += 1) {
      const t0 = performance.now()
      const result = search(db, query, { k: 5, now, maxTokens: 400 })
      samples.push(performance.now() - t0)
      hits = result.length
    }
    samples.sort((a, b) => a - b)
    perQuery.push({ query, p50: samples[5], p95: samples[9], hits })
    timings.push(...samples)
  }
  timings.sort((a, b) => a - b)
  const p = (q) => timings[Math.min(timings.length - 1, Math.floor(timings.length * q))]
  return {
    rows,
    p50: p(0.5),
    p95: p(0.95),
    p99: p(0.99),
    max: timings[timings.length - 1],
    perQuery,
  }
}

export function runStress({ rowsList = [100_000, 300_000], now = Date.now(), budget = { 100000: 50, 300000: 150 } } = {}) {
  const results = []
  for (const rows of rowsList) {
    const { db, dir, writeMs } = build(rows)
    const stats = db.stats()
    const latency = measure(db, rows, now)
    const result = {
      rows,
      writeMs,
      writeRate: Math.round(rows / (writeMs / 1000)),
      dbBytes: stats.sizeBytes,
      dbMB: Number((stats.sizeBytes / 1024 / 1024).toFixed(1)),
      latency,
      budgetMs: budget[rows] ?? null,
      pass: latency.p95 < (budget[rows] ?? Infinity),
    }
    db.close()
    rmSync(dir, { recursive: true, force: true })
    results.push(result)
  }
  return { at: now, node: process.version, results, pass: results.every((entry) => entry.pass) }
}

const isMain = process.argv[1] !== undefined && import.meta.url.endsWith(process.argv[1].split('/').pop())
if (isMain) {
  const args = process.argv.slice(2)
  const rowsArg = args.indexOf('--rows')
  const rowsList = rowsArg >= 0 ? [Number(args[rowsArg + 1])] : [100_000, 300_000]
  const started = performance.now()
  const report = runStress({ rowsList })
  if (args.includes('--json')) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log('flywheel stress — T7.1')
    console.log('rows\twrite\tsize\tp50\tp95\tp99\tbudget\tverdict')
    for (const entry of report.results) {
      console.log(`${entry.rows}\t${entry.writeMs.toFixed(0)}ms\t${entry.dbMB}MB\t${entry.latency.p50.toFixed(1)}ms\t${entry.latency.p95.toFixed(1)}ms\t${entry.latency.p99.toFixed(1)}ms\t${entry.budgetMs ?? '-'}ms\t${entry.pass ? 'PASS' : 'FAIL'}`)
    }
    console.log(`total ${((performance.now() - started) / 1000).toFixed(1)}s — ${report.pass ? 'PASS' : 'FAIL'}`)
  }
  if (args.includes('--out')) {
    const index = args.indexOf('--out')
    const target = args[index + 1]
    mkdirSync(join(target, '..'), { recursive: true })
    writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  }
  process.exit(report.pass ? 0 : 1)
}
