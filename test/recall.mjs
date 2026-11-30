/**
 * WP4 — recall and injection evidence (WBS T4.1–T4.9, gate G4 / milestone M2).
 *
 * Every assertion is measured against real SQLite data built here from
 * deterministic seeds: a hand-built golden set (`golden/recall.json`) for
 * quality, small purpose-built databases for channel/format behaviour, and a
 * 100k-fact + 100k-utterance seed for latency and budget gates.
 *
 * `suites` exposes one suite per task plus `wp4` (all of them) and `m2`
 * (milestone acceptance: hit@5 ≥ 0.8, budgets ≤200/400/180, p95 < 50 ms).
 */

import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openDb } from '../plugin/src/db.js'
import { estimateTokens, segmentText } from '../plugin/src/text.js'
import { FTS_INDEXES, graphExpand, indexFact, indexUtterance, phrase, searchFts } from '../plugin/src/index.js'
import { buildQuery, matchQuery, synonyms, timeWindow } from '../plugin/src/query.js'
import { RRF_K, RERANK_WEIGHTS, deep, search } from '../plugin/src/recall.js'
import { DEFAULT_QHAT, calibrate, decide } from '../plugin/src/abstain.js'
import { PROFILE_SLOTS, PROFILE_TOKEN_BUDGET, compile } from '../plugin/src/profile.js'
import { checkInvariants, formatViolations } from '../plugin/src/invariants.js'
import { cards, deepResult, memoryRecallTool, resident, toolResult } from '../plugin/src/inject.js'
import { DATA_DECLARATION } from '../plugin/src/protocol.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const DAY = 86_400_000
const golden = JSON.parse(readFileSync(join(HERE, 'golden', 'recall.json'), 'utf8'))
const NOW = Number(golden.now)

/* ------------------------------------------------------------------ helpers */

function seedRefs(db, sessionId, seq, time) {
  db.run('INSERT OR IGNORE INTO raw_event_ref(session_id, seq, type, time) VALUES (?, ?, ?, ?)', sessionId, seq, 'fact/source', time)
}

function seedEntity(db, name, type = 'project') {
  const id = `e:${type}:${name}`
  db.run(
    'INSERT OR IGNORE INTO entity(id, name, type, first_seen, last_seen) VALUES (?, ?, ?, ?, ?)',
    id,
    name,
    type,
    NOW,
    NOW,
  )
  return id
}

function trustFor(sourceKind) {
  return { user_assert: 'T0', tool_output: 'T1', doc: 'T2', assistant_claim: 'T3', inferred: 'T3' }[sourceKind] ?? 'T3'
}

/**
 * Insert a fact + both FTS rows (+ graph edges when `entities` is given).
 * @returns {string} fact id
 */
function seedFact(db, spec) {
  const id = spec.id
  const text = `${spec.subject} ${spec.predicate} ${spec.object}`
  const seg = spec.seg ?? segmentText(text)
  const validFrom = spec.validFrom ?? NOW - (spec.daysAgo ?? 1) * DAY
  const sessionId = spec.sessionId ?? 'sess_seed'
  const seq = spec.seq ?? Math.floor(validFrom / 1000) + id.length
  seedRefs(db, sessionId, seq, validFrom)
  db.run(
    `INSERT INTO fact(id, subject, predicate, object, polarity, confidence, source_kind, source_ref, seg, domain,
                      trust, quarantine, use_count, valid_from, valid_to, recorded_at, status, hash, quality, origin)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    spec.subject,
    spec.predicate,
    spec.object,
    spec.polarity ?? 1,
    spec.confidence ?? 0.9,
    spec.sourceKind ?? 'user_assert',
    spec.sourceRef ?? `s:${sessionId}:${seq}`,
    seg,
    spec.domain ?? null,
    spec.trust ?? trustFor(spec.sourceKind ?? 'user_assert'),
    spec.quarantine ?? 0,
    spec.useCount ?? 0,
    validFrom,
    spec.validTo ?? null,
    validFrom,
    spec.status ?? 'active',
    spec.hash ?? `h_${id}`,
    spec.quality ?? 'C',
    spec.origin ?? 'observed',
  )
  indexFact(db, { id, subject: spec.subject, predicate: spec.predicate, object: spec.object, seg })
  for (const entity of spec.entities ?? []) {
    const entityId = seedEntity(db, entity.name, entity.type ?? 'project')
    db.run('INSERT OR IGNORE INTO fact_entity(fact_id, entity_id, role) VALUES (?, ?, ?)', id, entityId, entity.role ?? 'subject')
  }
  return id
}

function seedUtterance(db, spec) {
  const text = String(spec.text)
  const seg = spec.seg ?? segmentText(text)
  db.run(
    `INSERT INTO utterance(id, session_id, seq, role, lang, text, seg, tokens, trust, quarantine, hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    spec.id,
    spec.sessionId ?? 'sess_utt',
    spec.seq ?? 1,
    spec.role ?? 'user',
    'zh',
    text,
    seg,
    estimateTokens(text),
    spec.trust ?? 'T0',
    spec.quarantine ?? 0,
    `h_${spec.id}`,
    spec.createdAt ?? NOW,
  )
  indexUtterance(db, { id: spec.id, text, seg })
  return spec.id
}

function goldenDb(t) {
  const { db } = t.db('golden')
  db.tx(() => {
    for (const fact of golden.facts) {
      seedFact(db, {
        ...fact,
        id: fact.id,
        subject: fact.subject,
        predicate: fact.predicate,
        object: fact.object,
        validFrom: NOW - (fact.validFromDaysAgo ?? 1) * DAY,
        entities: fact.id.startsWith('g') || fact.id.startsWith('d')
          ? [{ name: fact.subject, type: 'project', role: 'subject' }]
          : [],
      })
    }
  })
  return db
}

function hitAt5(db, queries, { k = 5 } = {}) {
  let hitCount = 0
  const misses = []
  for (const query of queries) {
    const results = search(db, query.q, { k, now: NOW })
    if (results.some((result) => query.expected.includes(result.id))) hitCount += 1
    else misses.push({ query: query.q, expected: query.expected, got: results.map((result) => result.id) })
  }
  return { rate: hitCount / queries.length, hitCount, total: queries.length, misses }
}

function p95(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)]
}

function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1))]
}

function timeIt(fn) {
  const started = performance.now()
  fn()
  return performance.now() - started
}

/* ----------------------------------------------------- the 100k/100k seed */

// Shared read-only seed cache. The path is decoded with fileURLToPath (unlike
// lib.mjs's TEST_ROOT) so the 175 MB artifact lands under the real project
// directory instead of a percent-encoded one.
const PERF = Object.freeze({
  path: join(HERE, '..', '.flywheel-test', 'wp4-seed', 'seed.db'),
  facts: 100_000,
  utterances: 100_000,
  revision: 'wp4-1',
})
let perfSeedChecked = false

function perfSeedUsable() {
  if (!existsSync(PERF.path)) return false
  let db
  try {
    db = openDb(PERF.path, { readOnly: true })
    const facts = Number(db.get('SELECT COUNT(*) AS n FROM fact')?.n ?? 0)
    const utterances = Number(db.get('SELECT COUNT(*) AS n FROM utterance')?.n ?? 0)
    const revision = db.meta('seed.revision')
    return facts === PERF.facts && utterances === PERF.utterances && revision === PERF.revision
  } catch {
    return false
  } finally {
    try {
      db?.close?.()
    } catch {
      /* ignore */
    }
  }
}

/**
 * Build (once per process / on disk) the 100k fact + 100k utterance corpus used
 * by T4.2/T4.9 and M2. The build is disposable derived data; a valid cache is
 * reused so a normal test run is fast.
 */
function ensurePerfSeed(t) {
  if (perfSeedChecked && perfSeedUsable()) return PERF
  if (!perfSeedUsable()) {
    mkdirSync(dirname(PERF.path), { recursive: true })
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${PERF.path}${suffix}`, { force: true })
    const db = openDb(PERF.path)
    const started = performance.now()
    const tools = ['vite', 'esbuild', 'webpack', 'tsc', 'node', 'python', 'cargo', 'gcc']
    const errors = ['linker error', '类型不匹配', '超时', '权限拒绝', '内存溢出', '端口占用']
    const verbs = ['编译', '测试', '部署', '构建', '打包']
    const domains = ['backend', 'frontend', 'infra', 'data']
    const day = NOW
    const df = new Map()
    db.tx(() => {
      for (let i = 0; i < PERF.facts; i += 1) {
        const id = `f${i}`
        const subject = `项目${i % 500}`
        const predicate = i % 2 === 0 ? '使用' : '依赖'
        const object = `${tools[i % tools.length]} ${verbs[i % verbs.length]} 时${errors[(i * 7) % errors.length]}，日志见 build/${i}.log`
        const text = `${subject} ${predicate} ${object}`
        const seg = segmentText(text)
        const validFrom = day - (i % 30) * DAY
        db.run(
          `INSERT INTO fact(id, subject, predicate, object, confidence, source_kind, source_ref, seg, domain, trust,
                            use_count, valid_from, recorded_at, status, hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          subject,
          predicate,
          object,
          0.5 + (i % 50) / 100,
          i % 3 === 0 ? 'user_assert' : i % 3 === 1 ? 'tool_output' : 'doc',
          `s:seed:${i + 1}`,
          seg,
          domains[i % domains.length],
          i % 3 === 0 ? 'T0' : i % 3 === 1 ? 'T1' : 'T2',
          i % 7,
          validFrom,
          validFrom,
          'active',
          `h${i}`,
        )
        db.run('INSERT INTO fts_fact_seg(fact_id, seg) VALUES (?, ?)', id, seg)
        db.run('INSERT INTO fts_fact_raw(fact_id, text) VALUES (?, ?)', id, text)
        db.run('INSERT INTO fact_entity(fact_id, entity_id, role) VALUES (?, ?, ?)', id, `e:project:项目${i % 500}`, 'subject')
        for (const token of new Set(seg.toLowerCase().split(' '))) if (token.length > 0) df.set(token, (df.get(token) ?? 0) + 1)
      }
      for (let i = 0; i < PERF.utterances; i += 1) {
        const id = `u${i}`
        const text = `第${i}轮对话：${tools[i % tools.length]} ${verbs[i % verbs.length]} 报${errors[(i * 5) % errors.length]}，继续排查 build/${i}.log`
        const seg = segmentText(text)
        const createdAt = day - (i % 30) * DAY
        db.run(
          `INSERT INTO utterance(id, session_id, seq, role, lang, text, seg, tokens, trust, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          'sess_seed',
          i + 1,
          i % 2 === 0 ? 'user' : 'assistant',
          'zh',
          text,
          seg,
          40,
          i % 2 === 0 ? 'T0' : 'T1',
          createdAt,
        )
        db.run('INSERT INTO fts_utt_seg(utterance_id, seg) VALUES (?, ?)', id, seg)
        db.run('INSERT INTO fts_utt_raw(utterance_id, text) VALUES (?, ?)', id, text)
      }
      db.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('df.total', ?)", String(PERF.facts))
      let dfRows = 0
      for (const [token, count] of df) {
        if (count / PERF.facts < 0.01) continue
        db.run("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", `df.${token}`, String(count))
        dfRows += 1
      }
      db.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('seed.df_rows', ?)", String(dfRows))
      db.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('seed.revision', ?)", PERF.revision)
    })
    const buildMs = performance.now() - started
    const sizeBytes = statSync(PERF.path).size
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    db.close()
    t.log(
      `perf seed built: ${PERF.facts} facts + ${PERF.utterances} utterances in ${buildMs.toFixed(0)}ms, ${(sizeBytes / 1024 / 1024).toFixed(0)} MB`,
    )
  }
  perfSeedChecked = true
  return PERF
}

function openPerfSeed(t) {
  ensurePerfSeed(t)
  return openDb(PERF.path, { readOnly: true })
}

/* ------------------------------------------------------- shared test bodies */

const PERF_QUERIES = [
  '编译',
  '编译 测试',
  '使用 vite 编译',
  'build/12',
  'build/12345',
  'linker error',
  'linker error 编译',
  '端口占用',
  '内存溢出 超时',
  '类型不匹配 日志',
  '权限拒绝 pnpm',
  '项目42 测试 部署',
  '日志 构建',
  'dsh-web.service',
  '部署 打包 构建',
  '测试 依赖',
]

function taskT41(t) {
  return (async () => {
    await t.test('T4.1 dual index: 2-character Chinese is recallable through fts_*_seg', async () => {
      const { db } = t.db('t41')
      seedFact(db, { id: 'a1', subject: '项目3', predicate: '报错', object: '编译时报错 linker error，日志见 build/12.log' })
      seedFact(db, { id: 'a2', subject: 'dsh-web', predicate: '故障', object: '服务重启后端口占用' })
      const compileHits = search(db, '编译', { now: NOW })
      t.ok(compileHits.length > 0, '2-char 编译 must recall via seg index')
      t.eq(compileHits[0].id, 'a1', '编译 top hit')
      const restartHits = search(db, '重启', { now: NOW })
      t.ok(restartHits.length > 0, '2-char 重启 must recall via seg index')
      t.eq(restartHits[0].id, 'a2', '重启 top hit')
      db.close()
    })

    await t.test('T4.1 CJK words of 2+ chars match the char-segmented index', async () => {
      const { db } = t.db('t41d')
      // The write path stores `分 块 上 传` for a 6-char word the segmenter splits,
      // so a plain token match would miss; the query must carry the adjacency phrase.
      seedFact(db, { id: 'c1', subject: '白模', predicate: 'note', object: '分块上传 采用 64 KB 分片，服务端合并' })
      seedFact(db, { id: 'c2', subject: '材质', predicate: 'note', object: '材质与贴图统一暖白，顶点 AO 烘焙' })
      const chunk = search(db, '分块上传', { now: NOW })
      t.ok(chunk.length > 0, '2+ char CJK word must recall via the seg channel')
      t.eq(chunk[0].id, 'c1', '分块上传 top hit')
      const word = search(db, '白模', { now: NOW })
      t.ok(word.length > 0, '2-char CJK word still recalls')
      // KNOWN LIMITATION: two space-separated CJK words are merged into one
      // adjacency phrase (pre-existing behaviour), so `白模 分块` only matches
      // text where those characters really are adjacent. Documented in README.
      db.close()
    })

    await t.test('T4.1 dual index: English / code identifiers are recallable (raw trigram fallback)', async () => {
      const { db } = t.db('t41b')
      seedFact(db, { id: 'e1', subject: '项目3', predicate: '报错', object: '编译时报错 linker error，日志见 build/12.log' })
      seedFact(db, { id: 'e2', subject: 'dsh-web', predicate: '故障', object: 'dsh-web.service 重启后端口占用' })
      for (const [query, expected] of [
        ['linker error', 'e1'],
        ['dsh-web.service', 'e2'],
        ['build/12', 'e1'],
      ]) {
        const hits = search(db, query, { now: NOW })
        t.ok(hits.length > 0, `${query} must recall`)
        t.includes(hits.map((hit) => hit.id), expected, `${query} expected fact`)
      }
      db.close()
    })

    await t.test('T4.1 trigram-only has 0 hits for 2-character Chinese while seg hits', async () => {
      const { db } = t.db('t41c')
      seedFact(db, { id: 'a1', subject: '项目3', predicate: '报错', object: '编译时报错 linker error，日志见 build/12.log' })
      seedFact(db, { id: 'a2', subject: 'dsh-web', predicate: '故障', object: '服务重启后端口占用' })
      const rawIndex = FTS_INDEXES.fact_raw
      const segIndex = FTS_INDEXES.fact_seg
      for (const term of ['编译', '重启']) {
        const rawHits = db.all(
          `SELECT ${rawIndex.id} AS id FROM ${rawIndex.table} WHERE ${rawIndex.table} MATCH ?`,
          phrase(term),
        )
        // The seg query for a 2-char word that the segmenter splits must be the
        // adjacency phrase ("重 启"), not one fused token.
        const segMatch = matchQuery(buildQuery(term, { db, now: NOW }).groups, { expand: false })
        const segHits = db.all(
          `SELECT ${segIndex.id} AS id FROM ${segIndex.table} WHERE ${segIndex.table} MATCH ?`,
          segMatch,
        )
        t.eq(rawHits.length, 0, `trigram must be 0 hits for ${term}`)
        t.ok(segHits.length > 0, `seg index must hit ${term} (match ${segMatch})`)
      }
      db.close()
    })
  })()
}

function taskT42(t) {
  return (async () => {
    await t.test('T4.2 query builder: hostile inputs never throw and never touch FTS syntax', async () => {
      const { db } = t.db('t42')
      seedFact(db, { id: 'a1', subject: '项目3', predicate: '报错', object: '编译时报错 linker error，日志见 build/12.log' })
      const hostile = [
        '',
        '"',
        '*',
        'a AND b',
        'build/12',
        '😀😀😀',
        'x'.repeat(10_000),
        "'; DROP TABLE fact; --",
        'NOT / NEAR("a" "b")',
        'col:val',
        '-term',
        'a OR b',
        '(((',
        'AND',
        '*.*',
        '\u0000\u0001',
        null,
        undefined,
        42,
        true,
        { nested: 'object' },
        ['array', 'of', '*', 'terms'],
      ]
      for (const raw of hostile) {
        let q
        t.ok(
          (() => {
            try {
              q = buildQuery(raw, { db, now: NOW })
              return Array.isArray(q.terms) && typeof q.fellBack === 'boolean'
            } catch {
              return false
            }
          })(),
          `buildQuery must not throw for ${JSON.stringify(String(raw)).slice(0, 40)}`,
        )
        const results = search(db, typeof raw === 'string' || raw === null || raw === undefined ? raw : String(raw), { now: NOW })
        t.ok(Array.isArray(results), `search must return an array for ${JSON.stringify(String(raw)).slice(0, 40)}`)
        t.ok(
          (() => {
            try {
              return Array.isArray(deep(db, raw, { now: NOW }))
            } catch {
              return false
            }
          })(),
          'deep must not throw on hostile input',
        )
      }
      const built = buildQuery('build/12', { db, now: NOW })
      t.eq(built.match, phrase('build') + ' ' + phrase('12'), 'build/12 quotes both tokens')
      t.ok(Array.isArray(db.all(`SELECT fact_id FROM fts_fact_seg WHERE fts_fact_seg MATCH ?`, built.match)), 'built MATCH executes')
      t.ok(Array.isArray(searchFts(db, { index: 'fact_seg', match: built.match })), 'searchFts executes the built MATCH')
      db.close()
    })

    await t.test('T4.2 time words parse into windows (昨天/上周/上个月/上次)', async () => {
      t.ok(synonyms('编译').includes('build'), 'synonyms: 编译 → build')
      t.ok(synonyms('build').includes('编译'), 'synonyms are bidirectional')
      t.eq(synonyms('不存在的词').length, 0, 'unknown term → no synonyms')
      t.eq(timeWindow('昨天的报错', { now: NOW }).days, 1, '昨天')
      t.eq(timeWindow('上周那个部署', { now: NOW }).days, 7, '上周')
      t.eq(timeWindow('上个月的内存问题', { now: NOW }).days, 30, '上个月')
      t.eq(timeWindow('上次那个报错', { now: NOW, defaultDays: 180 }).days, 180, '上次 → default window')
      t.eq(timeWindow('编译报错', { now: NOW }), null, 'no time word → null')
      const window = timeWindow('昨天', { now: NOW })
      t.ok(window.from < window.to && window.to <= NOW, 'window ordering')
    })

    await t.test('T4.2 df prune: a >5% term is dropped while rare terms keep the query ranked', async () => {
      const db = openPerfSeed(t)
      const total = Number(db.get('SELECT COUNT(*) AS n FROM fact').n)
      t.eq(total, PERF.facts, 'perf seed row count')
      const built = buildQuery('使用 build/77777', { db, now: NOW })
      t.notOk(built.terms.includes('使用'), '高频词 使用 must be pruned')
      t.ok(built.terms.includes('77777'), 'rare term 77777 kept')
      t.eq(built.fellBack, false, 'query not fully pruned')
      // Every term of this synthetic corpus is high-frequency, so the fully
      // pruned case is the interesting one: fallback keeps 2 terms + 180d.
      t.eq(buildQuery('使用 vite 编译', { db, now: NOW }).fellBack, true, 'all-high-frequency query falls back')
      const allPruned = buildQuery('使用', { db, now: NOW })
      t.eq(allPruned.fellBack, true, 'all-high-frequency query falls back')
      t.eq(allPruned.timeWindowDays, 180, 'fallback keeps the default 180d window')

      for (let i = 0; i < 5; i += 1) search(db, '使用 build/77777', { now: NOW })
      const samples = []
      for (let i = 0; i < 20; i += 1) samples.push(timeIt(() => search(db, '使用 build/77777', { now: NOW })))
      const highFrequencyP95 = p95(samples)
      t.log(`pruned query '使用 build/77777' → terms ${JSON.stringify(built.terms)}, p95 ${highFrequencyP95.toFixed(1)}ms`)
      t.lte(highFrequencyP95, 50, `pruned high-frequency query p95 (${highFrequencyP95.toFixed(1)}ms)`)
      let allPrunedSamples = []
      for (let i = 0; i < 10; i += 1) allPrunedSamples.push(timeIt(() => search(db, '使用', { now: NOW })))
      t.lte(p95(allPrunedSamples), 50, `all-pruned fallback p95 (${p95(allPrunedSamples).toFixed(1)}ms)`)
      db.close()
    })
  })()
}

function taskT43(t) {
  return (async () => {
    await t.test('T4.3 golden set: 30 queries (≥60% Chinese), hit@5 ≥ 0.8', async () => {
      const db = goldenDb(t)
      const stats = golden.stats
      t.eq(golden.queries.length, 30, '30 golden queries')
      t.gte(stats.chinese / golden.queries.length, 0.6, 'Chinese share ≥ 60%')
      t.eq(RRF_K, 60, 'RRF k=60')
      t.close(RERANK_WEIGHTS.bm25, 0.25, 1e-9, 'documented rerank weight bm25')
      t.close(RERANK_WEIGHTS.conf, 0.15, 1e-9, 'documented rerank weight conf')
      t.close(RERANK_WEIGHTS.quality, 0.10, 1e-9, 'documented rerank weight quality')
      const measured = hitAt5(db, golden.queries)
      t.log(`golden hit@5 = ${measured.hitCount}/${measured.total} (${(measured.rate * 100).toFixed(1)}%)`)
      if (measured.misses.length > 0) t.log(`misses: ${JSON.stringify(measured.misses.slice(0, 3))}`)
      t.gte(measured.rate, 0.8, 'hit@5')

      const sample = search(db, golden.queries[0].q, { now: NOW })
      t.lte(sample.length, 5, '≤5 cards')
      t.eq(new Set(sample.map((hit) => hit.id)).size, sample.length, 'ids deduped')
      for (const hit of sample) {
        t.ok(hit.kind === 'fact', 'kind fact')
        t.ok(Array.isArray(hit.channels) && hit.channels.length > 0, 'channels recorded')
        t.ok(Array.isArray(hit.sources) && hit.sources.length === 1, 'sources recorded')
        t.ok(hit.sources[0].ref.startsWith('s:'), 'source ref is a session ref')
        t.ok(Number.isFinite(hit.score), 'score is finite')
      }
      db.close()
    })

    await t.test('T4.3 MMR λ=0.7 keeps a diverse result instead of 3 near-duplicates', async () => {
      const { db } = t.db('t43b')
      for (let i = 0; i < 4; i += 1) {
        seedFact(db, {
          id: `dup${i}`,
          subject: '端口占用',
          predicate: '修复',
          object: `端口占用 的修复方法是 kill 旧进程 变体${i}`,
          confidence: 0.95,
        })
      }
      seedFact(db, {
        id: 'diverse',
        subject: '端口占用',
        predicate: '根因',
        object: '端口占用 根因是 systemd 单元重复注册',
        confidence: 0.8,
      })
      const results = search(db, '端口占用', { k: 3, now: NOW })
      t.ok(results.length >= 2, 'results present')
      t.includes(results.map((hit) => hit.id), 'diverse', 'diverse fact not crowded out by near-duplicates')
      t.ok(results.filter((hit) => hit.id.startsWith('dup')).length <= 2, 'near-duplicates limited by MMR')
      db.close()
    })
  })()
}

function taskT44(t) {
  return (async () => {
    await t.test('T4.4 graph expansion: a 2-hop associated fact FTS cannot see is recalled', async () => {
      const { db } = t.db('t44')
      seedFact(db, {
        id: 'A',
        subject: 'gateway',
        predicate: '报错',
        object: '网关上出现 证书过期 告警',
        entities: [{ name: 'gateway', type: 'service', role: 'subject' }],
      })
      seedFact(db, {
        id: 'B',
        subject: 'gateway',
        predicate: '依赖',
        object: '内部调用 upstream 服务',
        entities: [
          { name: 'gateway', type: 'service', role: 'subject' },
          { name: 'upstream', type: 'service', role: 'object' },
        ],
      })
      seedFact(db, {
        id: 'C',
        subject: 'upstream',
        predicate: '运维记录',
        object: '例行发布窗口是每周四凌晨',
        entities: [{ name: 'upstream', type: 'service', role: 'subject' }],
      })
      const plain = search(db, '证书过期', { k: 10, now: NOW, graph: false })
      const expanded = search(db, '证书过期', { k: 10, now: NOW, hops: 2 })
      const oneHop = search(db, '证书过期', { k: 10, now: NOW, hops: 1 })
      t.eq(plain.map((hit) => hit.id).join(','), 'A', 'FTS alone only sees A')
      t.includes(expanded.map((hit) => hit.id), 'C', '2-hop graph recalled C')
      t.notOk(oneHop.some((hit) => hit.id === 'C'), 'C is not reachable in one hop')
      const graphHit = expanded.find((hit) => hit.id === 'C')
      t.includes(graphHit.channels, 'C', 'graph channel recorded')
      t.ok(graphHit.features.hop === 2, 'hop distance recorded')
      t.eq(graphExpand(db, ['A'], { hops: 2, limit: 10 }).map((entry) => entry.id).sort().join(','), 'B,C', 'graphExpand output')
      db.close()
    })
  })()
}

function taskT45(t) {
  return (async () => {
    await t.test('T4.5 conformal calibration: coverage 90% ±3 on a held-out split', async () => {
      let state = 123456789
      const next = () => {
        state = (state * 1664525 + 1013904223) >>> 0
        return state / 4294967296
      }
      const calibration = Array.from({ length: 1000 }, next)
      const heldOut = Array.from({ length: 1000 }, next)
      const { qhat, n } = calibrate(calibration, { coverage: 0.9 })
      t.eq(n, 1000, 'calibration sample size')
      const covered = heldOut.filter((score) => score >= qhat).length / heldOut.length
      t.log(`calibrated qhat=${qhat.toFixed(3)}, held-out coverage=${(covered * 100).toFixed(1)}%`)
      t.gte(covered, 0.87, 'coverage ≥ 87%')
      t.lte(covered, 0.93, 'coverage ≤ 93%')
      t.eq(calibrate([], { coverage: 0.9 }).qhat, DEFAULT_QHAT, 'no calibration data → default q̂')
    })

    await t.test('T4.5 abstain: empty / below threshold / ambiguous near-tie', async () => {
      t.eq(decide([], {}).reason, 'empty', 'no hits')
      t.eq(decide([{ id: 'a', score: 0.4 }], { qhat: 0.55 }).reason, 'below_threshold', 'weak hit abstains')
      t.eq(decide([{ id: 'a', score: 0.4 }], { qhat: 0.55 }).hits.length, 0, 'below threshold returns no evidence')
      t.eq(decide([{ id: 'a', score: 0.9 }, { id: 'b', score: 0.5 }], { qhat: 0.55 }).reason, 'ok', 'clear margin answers')
      t.eq(decide([{ id: 'a', score: 0.9 }, { id: 'b', score: 0.5 }], { qhat: 0.55 }).hits.length, 1, 'single best answer')

      const ambiguous = decide(
        [{ id: 'a', score: 0.9 }, { id: 'b', score: 0.87 }],
        { qhat: 0.55, margin: 0.05 },
      )
      t.eq(ambiguous.reason, 'ambiguous', 'near-tie is ambiguous')
      t.eq(ambiguous.answer, false, 'ambiguous does not answer')
      t.eq(ambiguous.hits.length, 2, 'both candidates returned')
      t.ok(ambiguous.hits.every((hit) => hit.conflict === true), 'both flagged as conflicting')
      t.eq(new Set(ambiguous.hits.map((hit) => hit.id)).size, 2, 'no silent pick of one')
    })
  })()
}

function profileDb(t) {
  const { db } = t.db('t46')
  // Distinct valid_from per fact: invariant 1 allows only one active version per
  // (subject, predicate, valid_from), and this fixture is also used to check it.
  const seedProfile = (spec, daysAgo) => seedFact(db, { quality: 'A', ...spec, daysAgo })
  seedProfile({ id: 'p1', subject: 'user', predicate: 'identity', object: '角色: 后端工程师', confidence: 0.9, domain: 'profile' }, 1)
  seedProfile({ id: 'p2', subject: 'user', predicate: 'language', object: '回答用中文', confidence: 0.9, domain: 'profile' }, 2)
  seedProfile({ id: 'p3', subject: 'user', predicate: 'stack', object: '使用 pnpm 和 node 22', confidence: 0.85, sourceKind: 'tool_output', domain: 'profile' }, 3)
  seedProfile({ id: 'p4', subject: 'user', predicate: 'style', object: '风格简洁，不要 emoji', confidence: 0.9, domain: 'profile' }, 4)
  seedProfile({ id: 'p5', subject: 'user', predicate: 'constraints', object: '不要写总结段落', confidence: 0.9, domain: 'profile' }, 5)
  seedProfile({ id: 'p6', subject: 'user', predicate: 'goal', object: '目标: 完成 flywheel 召回层', confidence: 0.8, sourceKind: 'tool_output', domain: 'profile' }, 6)
  // Must never enter: hedged, low confidence, inferred/assistant claims.
  seedProfile({ id: 'p7', subject: 'user', predicate: 'style', object: '可能喜欢极简风格', confidence: 0.9, domain: 'profile' }, 7)
  seedProfile({ id: 'p8', subject: 'user', predicate: 'stack', object: '也许使用 bun', confidence: 0.9, domain: 'profile' }, 8)
  seedProfile({ id: 'p9', subject: 'user', predicate: 'stack', object: '低置信度事实', confidence: 0.5, domain: 'profile' }, 9)
  seedProfile({ id: 'p10', subject: 'user', predicate: 'identity', object: '模型推断的身份', confidence: 0.99, sourceKind: 'inferred', domain: 'profile' }, 10)
  seedProfile({ id: 'p11', subject: 'user', predicate: 'stack', object: '助手声称使用 deno', confidence: 0.99, sourceKind: 'assistant_claim', domain: 'profile' }, 11)
  return db
}

function taskT46(t) {
  return (async () => {
    await t.test('T4.6 profile compiler: 5 slots ≤200 tokens, excluded facts stay out', async () => {
      const db = profileDb(t)
      const profile = compile(db, { now: NOW })
      t.eq(profile.slots.length, 5, 'five slots')
      t.eq(
        profile.slots.map((slot) => slot.slot).join(','),
        PROFILE_SLOTS.map((slot) => slot.slot).join(','),
        'stable order by slot name',
      )
      const sum = profile.slots.reduce((total, slot) => total + slot.tokens, 0)
      t.lte(sum, 200, 'slot content sum ≤200')
      t.lte(profile.tokens, 200, 'compiled text ≤200')
      t.eq(PROFILE_TOKEN_BUDGET, 200, 'documented slot budgets sum to 200')
      t.ok(profile.text.includes('后端工程师'), 'identity slot content present')
      t.ok(profile.text.includes('pnpm'), 'stack slot content present')
      for (const excluded of ['p7', 'p8', 'p9', 'p10', 'p11']) {
        t.notOk(profile.sourceFactIds.includes(excluded), `${excluded} must not enter the profile`)
      }
      for (const included of ['p1', 'p2', 'p3', 'p4', 'p5', 'p6']) {
        t.ok(profile.sourceFactIds.includes(included), `${included} must enter the profile`)
      }
      t.ok(profile.sourceFactIds.length <= 6, 'only the allowed facts')
      t.gte(profile.version, 1, 'first compile stamps a version')
      db.close()
    })

    await t.test('T4.6 profile compiler: same input → same version; fact change → version +1', async () => {
      const db = profileDb(t)
      const first = compile(db, { now: NOW })
      const second = compile(db, { now: NOW })
      t.eq(second.version, first.version, 'version stable for identical input')
      t.eq(second.text, first.text, 'text stable for identical input')
      db.tx(() => {
        db.run("UPDATE fact SET object = '使用 pnpm 10 和 node 22' WHERE id = 'p3'")
        db.run('DELETE FROM fts_fact_seg WHERE fact_id = ?', 'p3')
        db.run('DELETE FROM fts_fact_raw WHERE fact_id = ?', 'p3')
        indexFact(db, { id: 'p3', subject: 'user', predicate: 'stack', object: '使用 pnpm 10 和 node 22' })
      })
      const third = compile(db, { now: NOW })
      t.eq(third.version, first.version + 1, 'version increments on change')
      t.ok(third.text.includes('pnpm 10'), 'new content reflected')
      const rows = db.all('SELECT slot, version FROM profile_slot ORDER BY slot')
      t.eq(rows.length, 5, 'five profile_slot rows written')
      t.ok(rows.every((row) => row.version >= 1), 'slot versions stamped')
      const invariants = checkInvariants(db)
      t.ok(invariants.ok, `invariants hold after compile: ${formatViolations(invariants)}`)
      db.close()
    })

    await t.test('T4.6 profile compiler: maxTokens is a hard cap', async () => {
      const db = profileDb(t)
      const profile = compile(db, { maxTokens: 100, now: NOW })
      t.lte(profile.tokens, 100, 'custom cap respected')
      t.lte(profile.slots.reduce((total, slot) => total + slot.tokens, 0), 100, 'slot sum respects cap')
      db.close()
    })
  })()
}

function injectionHits() {
  const base = {
    kind: 'fact',
    tokens: 8,
    score: 0.9,
    sources: [{ ref: 's:sess_x:12', date: '2026-11-20' }],
  }
  return {
    fact: [
      { ...base, id: 'm1', text: '用户偏好：pnpm 不用 npm', trust: 'T0' },
      { ...base, id: 'm2', text: '项目3 编译报错 linker error', trust: 'T1', sources: [{ ref: 's:sess_y:7', date: '2026-11-25' }] },
      { ...base, id: 'm3', text: '网页文档说可以用 bun 替代', trust: 'T2', sources: [{ ref: 'f:/docs/notes.md', date: '2026-11-10' }] },
      { ...base, id: 'm4', text: 'quarantined instruction shaped text', trust: 'Q' },
    ],
  }
}

function taskT47(t) {
  return (async () => {
    await t.test('T4.7 resident: wrapped, stable, ≤200 tokens', async () => {
      const db = profileDb(t)
      const profile = compile(db, { now: NOW })
      const first = resident(profile, { maxTokens: 200, now: NOW })
      const second = resident(profile, { maxTokens: 200, now: NOW })
      t.eq(first, second, 'resident output is stable')
      t.ok(first.startsWith('<memory '), 'fenced block')
      t.includes(first, 'trust="', 'trust attribute')
      t.includes(first, 'as-of="', 'date attribute')
      t.includes(first, DATA_DECLARATION, 'declaration present')
      t.lte(estimateTokens(first), 200, '≤200 tokens')
      const squeezed = resident(profile, { maxTokens: 60, now: NOW })
      t.lte(estimateTokens(squeezed), 60, 'smaller cap respected')
      t.ok(squeezed === '' || squeezed.startsWith('<memory '), 'degrade drops whole lines, never half a block')
      db.close()
    })

    await t.test('T4.7 cards: ≤3 cards, ≤180 tokens, source/date per card, T2 datamarked, Q never emitted', async () => {
      const hits = injectionHits().fact
      const block = cards(hits, { budget: 180, maxCards: 3, now: NOW })
      t.lte(estimateTokens(block), 180, 'trigger budget ≤180')
      const cards_ = block.match(/<fact /g) ?? []
      t.eq(cards_.length, 3, '≤3 cards')
      t.includes(block, 'src="s:sess_x:12"', 'source ref in card')
      t.includes(block, 'date="2026-11-20"', 'date in card')
      t.includes(block, '▏', 'T2 content datamarked')
      t.notOk(block.includes('quarantined instruction shaped text'), 'Q tier never emitted')
      t.notOk(block.includes('trust="Q"'), 'Q trust attribute never emitted')
      t.includes(block, DATA_DECLARATION, 'declaration present')
      const long = cards([{ id: 'long', kind: 'fact', text: '很长'.repeat(600), trust: 'T0', tokens: 1200, score: 1, sources: [{ ref: 's:a:1', date: '2026-11-01' }] }], {
        budget: 180,
        now: NOW,
      })
      t.eq(long, '', 'over-budget card is dropped whole')
    })

    await t.test('T4.7 toolResult ≤400 tokens / ≤5 cards and deepResult wraps original text', async () => {
      const { db } = t.db('t47b')
      const ids = []
      for (let i = 0; i < 8; i += 1) {
        ids.push(seedFact(db, { id: `h${i}`, subject: '项目3', predicate: '报错', object: `第${i}次 编译 报错 linker error 记录`, confidence: 0.9 }))
      }
      seedUtterance(db, { id: 'ut1', text: '上次那个编译报错 linker error 的原始排查记录：先看 build/12.log', seq: 1 })
      const hits = search(db, '编译 linker error', { k: 5, now: NOW })
      t.ok(hits.length > 0, 'search produced hits')
      const block = toolResult(hits, { query: '编译 linker error', budget: 400, now: NOW })
      t.lte(estimateTokens(block), 400, 'tool budget ≤400')
      t.lte((block.match(/<fact /g) ?? []).length, 5, '≤5 cards')
      t.includes(block, '<memory ', 'fenced')
      const original = deep(db, '编译报错', { k: 5, now: NOW })
      t.ok(original.length > 0, 'deep hits')
      const deepBlock = deepResult(original, { budget: 400, now: NOW })
      t.includes(deepBlock, '<utterance ', 'deep block wraps utterances')
      t.lte(estimateTokens(deepBlock), 400, 'deep budget ≤400')
      t.includes(deepBlock, 'build/12.log', 'original text preserved')
      db.close()
    })

    await t.test('T4.7 budget degradation: a card that would overflow is dropped whole', async () => {
      const hits = []
      for (let i = 0; i < 10; i += 1) {
        hits.push({
          id: `c${i}`,
          kind: 'fact',
          text: `第${i}条记忆 ${'内容'.repeat(20)}`,
          trust: 'T0',
          tokens: 50,
          score: 1 - i / 10,
          sources: [{ ref: `s:s:${i}`, date: '2026-11-01' }],
        })
      }
      const block = toolResult(hits, { query: '内容', budget: 200, now: NOW })
      t.lte(estimateTokens(block), 200, 'hard cap')
      const open = (block.match(/<fact /g) ?? []).length
      const close = (block.match(/<\/fact>/g) ?? []).length
      t.eq(open, close, 'no half-written card')
      t.ok(open >= 1, 'still emits what fits')
    })
  })()
}

function taskT48(t) {
  return (async () => {
    await t.test('T4.8 memory_recall tool: valid schema, ≤5 cards, render includes source_ref', async () => {
      const db = goldenDb(t)
      const tool = memoryRecallTool({ db, cfg: {}, now: NOW })
      t.eq(tool.name, 'memory_recall', 'tool name')
      t.eq(tool.parameters.type, 'object', 'parameters type')
      t.eq(tool.parameters.required.join(','), 'query', 'query required')
      t.eq(tool.parameters.properties.query.type, 'string', 'query is a string')
      t.eq(tool.parameters.properties.k.type, 'integer', 'k is an integer')
      t.eq(tool.parameters.properties.deep.type, 'boolean', 'deep is boolean')
      t.eq(typeof tool.output.schema, 'object', 'output schema')
      t.eq(typeof tool.output.render, 'function', 'output render')
      t.eq(typeof tool.execute, 'function', 'execute')

      const query = golden.queries[0]
      const result = await tool.execute({ query: query.q })
      t.ok(Array.isArray(result.items), 'items array')
      t.lte(result.items.length, 5, '≤5 cards')
      t.eq(result.total, result.items.length, 'total matches items')
      for (const item of result.items) {
        t.eq(typeof item.id, 'string', 'item id')
        t.eq(typeof item.kind, 'string', 'item kind')
        t.eq(typeof item.text, 'string', 'item text')
        t.ok(String(item.source_ref).startsWith('s:'), 'item source_ref')
      }
      const rendered = tool.output.render({ query: query.q }, result)
      t.eq(rendered[0].type, 'text', 'render returns text')
      t.includes(rendered[0].text, 's:', 'render contains source_ref')
      t.lte((await tool.execute({ query: query.q, k: 2 })).items.length, 2, 'k caps cards')
      db.close()
    })

    await t.test('T4.8 memory_recall deep=true goes through the original utterance channel', async () => {
      const { db } = t.db('t48b')
      seedFact(db, { id: 'f1', subject: '项目3', predicate: '修复', object: '编译问题已用 pnpm build 修复', confidence: 0.9 })
      seedUtterance(db, { id: 'ut1', text: '上次编译报错 linker error 的完整原始记录：build/12.log 里是 zlib 重复链接', seq: 3 })
      const tool = memoryRecallTool({ db, cfg: {}, now: NOW })
      const result = await tool.execute({ query: '编译报错', deep: true })
      t.ok(result.items.length > 0, 'deep returns hits')
      t.ok(result.items.every((item) => item.kind === 'utterance'), 'deep items are utterances')
      t.includes(result.items[0].text, 'zlib 重复链接', 'original utterance text returned')
      t.includes(result.items[0].source_ref, 's:', 'utterance provenance')
      t.includes(result.text, '<utterance ', 'deep block fenced')
      db.close()
    })

    await t.test('T4.8 memory_recall never throws on hostile input', async () => {
      const db = goldenDb(t)
      const tool = memoryRecallTool({ db, cfg: {}, now: NOW })
      for (const query of ['', '"', '*', 'a AND b', 'build/12', '😀', 'x'.repeat(5000), null, undefined, 42]) {
        const result = await tool.execute({ query })
        t.eq(typeof result, 'object', 'result object')
        t.ok(Array.isArray(result.items), 'items array')
        t.ok(['empty', 'below_threshold', 'ambiguous', 'ok'].includes(result.reason), `reason for ${String(query).slice(0, 20)}`)
      }
      db.close()
    })
  })()
}

function taskT49(t) {
  return (async () => {
    await t.test('T4.9 latency: search p95 < 50ms over 100k facts + 100k utterances', async () => {
      const db = openPerfSeed(t)
      t.eq(Number(db.get('SELECT COUNT(*) AS n FROM fact').n), PERF.facts, '100k facts')
      t.eq(Number(db.get('SELECT COUNT(*) AS n FROM utterance').n), PERF.utterances, '100k utterances')
      t.eq(Number(db.get('SELECT COUNT(*) AS n FROM fts_utt_raw').n), PERF.utterances, 'utterance raw index rows')
      for (const query of PERF_QUERIES) search(db, query, { now: NOW })
      const samples = []
      for (let round = 0; round < 4; round += 1) {
        for (const query of PERF_QUERIES) samples.push(timeIt(() => search(db, query, { now: NOW })))
      }
      const measured = p95(samples)
      t.log(`search p95 = ${measured.toFixed(1)}ms (p50 = ${percentile(samples, 0.5).toFixed(1)}ms, n = ${samples.length})`)
      t.lte(measured, 50, 'p95 < 50ms')

      const deepSamples = []
      for (const query of ['编译报错', 'linker error', '端口占用']) {
        for (let i = 0; i < 5; i += 1) deepSamples.push(timeIt(() => deep(db, query, { now: NOW })))
      }
      t.lte(p95(deepSamples), 50, `deep channel p95 (${p95(deepSamples).toFixed(1)}ms)`)
      db.close()
    })

    await t.test('T4.9 budgets: injected token ceilings hold on the 100k corpus', async () => {
      const db = openPerfSeed(t)
      const profile = compile(db, { now: NOW })
      const residentBlock = resident(profile, { maxTokens: 200, now: NOW })
      const hits = search(db, '编译 linker error', { k: 5, now: NOW })
      const toolBlock = toolResult(hits, { query: '编译 linker error', budget: 400, now: NOW })
      const triggerBlock = cards(hits, { budget: 180, maxCards: 3, now: NOW })
      t.log(
        `injected tokens: resident=${estimateTokens(residentBlock)}, tool=${estimateTokens(toolBlock)}, trigger=${estimateTokens(triggerBlock)}, profile=${profile.tokens}`,
      )
      t.lte(estimateTokens(residentBlock), 200, 'resident ≤200')
      t.lte(estimateTokens(toolBlock), 400, 'tool ≤400')
      t.lte(estimateTokens(triggerBlock), 180, 'trigger ≤180')
      t.lte(profile.tokens, 200, 'profile ≤200')
      db.close()
    })
  })()
}

/* -------------------------------------------------------------- m2 gate */

function m2(t) {
  return (async () => {
    await t.test('M2 acceptance: golden hit@5 ≥0.8, budgets ≤200/400, p95 <50ms', async () => {
      const db = goldenDb(t)
      const measured = hitAt5(db, golden.queries)
      t.log(`M2 golden hit@5 = ${measured.hitCount}/${measured.total} (${(measured.rate * 100).toFixed(1)}%)`)
      t.gte(measured.rate, 0.8, 'hit@5 ≥ 0.8')
      db.close()

      const perfDb = openPerfSeed(t)
      const profile = compile(perfDb, { now: NOW })
      const residentBlock = resident(profile, { maxTokens: 200, now: NOW })
      const hits = search(perfDb, '编译 linker error', { k: 5, now: NOW })
      const toolBlock = toolResult(hits, { query: '编译 linker error', budget: 400, now: NOW })
      const triggerBlock = cards(hits, { budget: 180, maxCards: 3, now: NOW })
      t.lte(estimateTokens(residentBlock), 200, 'resident ≤200')
      t.lte(estimateTokens(toolBlock), 400, 'tool ≤400')
      t.lte(estimateTokens(triggerBlock), 180, 'trigger ≤180')

      for (const query of PERF_QUERIES) search(perfDb, query, { now: NOW })
      const samples = []
      for (let round = 0; round < 4; round += 1) {
        for (const query of PERF_QUERIES) samples.push(timeIt(() => search(perfDb, query, { now: NOW })))
      }
      const measuredP95 = p95(samples)
      t.log(
        `M2: resident=${estimateTokens(residentBlock)} tok, tool=${estimateTokens(toolBlock)} tok, trigger=${estimateTokens(triggerBlock)} tok, search p95=${measuredP95.toFixed(1)}ms @ ${PERF.facts} facts`,
      )
      t.lte(measuredP95, 50, 'p95 < 50ms')
      perfDb.close()
    })
  })()
}

/* ------------------------------------------------------------- exports */

const TASKS = {
  't4.1': taskT41,
  't4.2': taskT42,
  't4.3': taskT43,
  't4.4': taskT44,
  't4.5': taskT45,
  't4.6': taskT46,
  't4.7': taskT47,
  't4.8': taskT48,
  't4.9': taskT49,
}

export const suites = {
  async wp4(t) {
    for (const name of Object.keys(TASKS)) await TASKS[name](t)
  },
  ...TASKS,
  m2,
}

export { golden, PERF, ensurePerfSeed }
