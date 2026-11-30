/**
 * Flywheel 可行性基准：SQLite FTS5 中文检索 + 规模 + 重排成本。
 * 运行：node bench/fts-bench.mjs
 */
import { DatabaseSync } from 'node:sqlite'
import { rmSync, mkdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const root = join(process.cwd(), '.flywheel-bench')
rmSync(root, { recursive: true, force: true })
mkdirSync(root, { recursive: true })

const seg = new Intl.Segmenter('zh', { granularity: 'word' })
const segment = (text) => [...seg.segment(text)].map((s) => s.segment).filter((s) => s.trim()).join(' ')

const tools = ['vite', 'esbuild', 'webpack', 'tsc', 'node', 'python', 'cargo', 'gcc']
const errs = ['linker error', '类型不匹配', '超时', '权限拒绝', '内存溢出', '端口占用']
const subs = ['编译', '测试', '部署', '构建', '打包']

function sentence(i) {
  const t = tools[i % tools.length]
  const e = errs[(i * 7) % errs.length]
  const s = subs[(i * 3) % subs.length]
  return `项目${i % 500} 使用 ${t} ${s} 时${e}，日志见 build/${i}.log`
}

const N = Number(process.env.N ?? 100_000)
const dbPath = join(root, 'bench.db')
const db = new DatabaseSync(dbPath)
db.exec(`
  PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
  CREATE TABLE fact(id INTEGER PRIMARY KEY, text TEXT NOT NULL, seg TEXT NOT NULL);
  CREATE VIRTUAL TABLE fts_tri USING fts5(text, content='fact', content_rowid='id', tokenize='trigram');
  CREATE VIRTUAL TABLE fts_seg USING fts5(seg, content='fact', content_rowid='id', tokenize='unicode61');
`)

const ins = db.prepare('INSERT INTO fact(id, text, seg) VALUES (?, ?, ?)')
const t0 = performance.now()
db.exec('BEGIN')
for (let i = 0; i < N; i++) {
  const text = sentence(i)
  ins.run(i + 1, text, segment(text))
  if ((i + 1) % 10_000 === 0) { db.exec('COMMIT'); db.exec('BEGIN') }
}
db.exec('COMMIT')
const insertMs = performance.now() - t0
db.exec(`INSERT INTO fts_tri(fts_tri) VALUES('rebuild'); INSERT INTO fts_seg(fts_seg) VALUES('rebuild');`)
const sizeMB = statSync(dbPath).size / 1024 / 1024

function timed(fn, runs = 60) {
  const xs = []
  for (let i = 0; i < runs; i++) {
    const s = performance.now(); fn(); xs.push(performance.now() - s)
  }
  xs.sort((a, b) => a - b)
  const p = (q) => xs[Math.min(xs.length - 1, Math.floor(q * xs.length))]
  return { p50: p(0.5).toFixed(2), p95: p(0.95).toFixed(2), max: xs.at(-1).toFixed(2) }
}

const qTri = db.prepare(`SELECT rowid, bm25(fts_tri) AS s FROM fts_tri WHERE fts_tri MATCH ? ORDER BY s LIMIT 20`)
const qSeg = db.prepare(`SELECT rowid, bm25(fts_seg) AS s FROM fts_seg WHERE fts_seg MATCH ? ORDER BY s LIMIT 20`)
const qJoin = db.prepare(`SELECT f.id, f.text FROM fts_seg JOIN fact f ON f.id = fts_seg.rowid WHERE fts_seg MATCH ? ORDER BY bm25(fts_seg) LIMIT 5`)

const phrase = (q) => '"' + q.replace(/"/g, '""') + '"'
const cases = [
  ['trigram', '编译', qTri],
  ['trigram', '使用 vite', qTri],
  ['trigram', 'build/12', qTri],
  ['trigram', 'linker', qTri],
  ['segment', '编译', qSeg],
  ['segment', '使用', qSeg],
  ['segment', 'linker', qSeg],
  ['segment', '项目', qSeg],
]
console.log(`insert ${N} rows: ${(insertMs / 1000).toFixed(1)}s (${Math.round(N / (insertMs / 1000))}/s), db ${sizeMB.toFixed(1)} MB`)
for (const [name, q, stmt] of cases) {
  let hits = 0
  try { hits = stmt.all(phrase(q)).length } catch (e) { hits = `ERR ${e.message.slice(0, 40)}` }
  const t = timed(() => stmt.all(phrase(q)))
  console.log(`${name.padEnd(8)} q=${JSON.stringify(q).padEnd(18)} hits=${String(hits).padEnd(4)} p50=${t.p50}ms p95=${t.p95}ms`)
}
const j = timed(() => qJoin.all(phrase('编译')))
console.log(`join+bm25 top5: p50=${j.p50}ms p95=${j.p95}ms`)

// 重排成本：2000 候选 × 384 维余弦
const dim = 384, cand = 2000
const vecs = new Float32Array(cand * dim)
for (let i = 0; i < vecs.length; i++) vecs[i] = Math.random() - 0.5
const qv = new Float32Array(dim).map(() => Math.random() - 0.5)
const t2 = performance.now()
for (let r = 0; r < 20; r++) {
  const scores = new Float32Array(cand)
  for (let c = 0; c < cand; c++) {
    let dot = 0
    for (let d = 0; d < dim; d++) dot += vecs[c * dim + d] * qv[d]
    scores[c] = dot
  }
}
console.log(`cosine rerank ${cand}×${dim}: ${((performance.now() - t2) / 20).toFixed(2)}ms/次`)
db.close()
