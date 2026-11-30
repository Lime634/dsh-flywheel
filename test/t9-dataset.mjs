/**
 * T9.7 — the exported Dataset carries `origin` (ARCHITECTURE §1.5 two outputs).
 *
 * Evidence contract (T9-CONTRACT.md §T9.7):
 *   - `collectItems` reads `fact.origin`; utterances/episodes are always
 *     `observed`; `normalizeCandidate` falls back to `originForSourceKind`
 *     (`doc` → authored) only when the candidate has no explicit origin.
 *   - every exported row has `origin ∈ {authored, observed}`, fixed between
 *     `trust` and `valid_from`.
 *   - `manifest.rows` carries `by_origin` / `train_by_origin` / `val_by_origin`
 *     and `authored_ratio` (round3); the datasheet appendix repeats the two
 *     counts and percentages and states that the Brief reads authored only.
 *   - authored rows are never filtered out by the default `both` mode; the
 *     optional `--origin` narrowing is explicit and recorded in the manifest.
 *   - two exports with the same seed/now are byte-identical (train/dev/
 *     datasheet/manifest), and every authored row's `source_ref` resolves (A3).
 *
 * Fixture: 2 authored facts (`source_kind='doc'`, `origin='authored'`, file
 * refs), 6 observed facts (one of them explicitly observed despite `doc`),
 * 2 observed utterances and 1 observed episode → 11 exported rows. Everything is synthetic and local;
 * no model calls, no network.
 */

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { ORIGINS } from '../plugin/src/origin.js'
import { refExists } from '../plugin/src/refs.js'
import { exportDataset, parseArgs } from '../train/export.mjs'

const NOW = 1_700_000_000_000
const SEED = 7
const SESSION = 'sess_t97_origin'
const AUTHORED_FACTS = 2
const OBSERVED_FACTS = 6
const UTTERANCES = 2
const EPISODES = 1
const OBSERVED_TOTAL = OBSERVED_FACTS + UTTERANCES + EPISODES
const TOTAL = AUTHORED_FACTS + OBSERVED_TOTAL

/* ------------------------------------------------------------- fixtures */

function addRef(db, session, seq, time = 1000) {
  db.run(
    'INSERT OR REPLACE INTO raw_event_ref(session_id, seq, type, time, turn) VALUES (?, ?, ?, ?, ?)',
    session,
    seq,
    'user/message',
    time,
    1,
  )
}

function addFact(db, spec) {
  db.run(
    `INSERT INTO fact(id, subject, predicate, object, polarity, confidence, source_kind, source_ref, origin,
                      quality, usage, role, seg, domain, trust, quarantine, valid_from, valid_to, recorded_at, status, hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    spec.id,
    spec.subject,
    spec.predicate ?? '记录',
    spec.object,
    1,
    spec.confidence ?? 0.9,
    spec.source_kind ?? 'user_assert',
    spec.source_ref,
    spec.origin ?? 'observed',
    spec.quality ?? 'B',
    spec.usage ?? 'brief+dataset',
    spec.role ?? 'user',
    '',
    null,
    spec.trust ?? 'T0',
    spec.quarantine ?? 0,
    spec.valid_from ?? 1000,
    spec.valid_to ?? null,
    spec.recorded_at ?? spec.valid_from ?? 1000,
    spec.status ?? 'active',
    spec.hash ?? `h_${spec.id}`,
  )
}

function addUtterance(db, spec) {
  db.run(
    `INSERT INTO utterance(id, session_id, seq, role, lang, text, seg, tokens, act, stance, turn,
                           trust, quarantine, hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    spec.id,
    spec.session_id ?? SESSION,
    spec.seq,
    spec.role ?? 'user',
    'zh',
    spec.text,
    '',
    null,
    null,
    null,
    1,
    spec.trust ?? 'T0',
    spec.quarantine ?? 0,
    '',
    spec.created_at ?? 2000,
  )
}

function addEpisode(db, spec) {
  db.run(
    `INSERT INTO episode(id, title, session_id, start_seq, end_seq, summary, outcome, salience, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    spec.id,
    spec.title ?? spec.id,
    spec.session_id ?? SESSION,
    spec.start_seq,
    spec.start_seq + 1,
    spec.summary,
    null,
    spec.salience ?? 0.6,
    spec.created_at ?? 3000,
  )
}

/**
 * 2 authored (file-backed, `doc`) + 6 observed facts (one `doc` explicitly
 * observed) + 2 observed utterances. Text is synthetic and topically distinct so
 * the near-duplicate stage leaves every row alone.
 */
function buildFixture(t) {
  const { db, path } = t.db('db')
  const docsDir = t.tmp('docs')
  const notesPath = join(docsDir, 'notes.md')
  writeFileSync(notesPath, '# 手工笔记\n\n- 统一用 uv 管理 Python 依赖\n- 导出必须带 origin 标记\n', 'utf8')
  const fileRef = `f:${notesPath}`

  // --- authored: human-written notes, provenance points at a real file.
  const authored = [
    { id: 'f_authored_1', subject: '交付记录T97甲', object: '统一用 uv 管理 Python 依赖并由人工确认，变更后先在本地跑一遍完整测试再提交归档。' },
    { id: 'f_authored_2', subject: '交付记录T97乙', object: '导出必须保留 origin、quality 与 role 标记并分别统计占比，方便按用途拆分训练配比。' },
  ]
  authored.forEach((spec, index) => {
    addFact(db, {
      ...spec,
      source_kind: 'doc',
      origin: 'authored',
      source_ref: fileRef,
      trust: 'T2',
      confidence: 0.8,
      valid_from: 1000 + index,
    })
  })

  // --- observed: session-captured facts (every one keeps a resolvable ref).
  const observed = [
    '会话采集记录一：本地导出只读数据库并记录 manifest 指纹，确认产物可逐字节复现后再归档。',
    '会话采集记录二：过滤流水线包含精确去重与近似去重两个去重阶段，近似阈值按五元组 Jaccard 判定。',
    '会话采集记录三：隐私闸门在残留命中时会中止整个导出流程，并把命中字段写入清单供复核。',
    '会话采集记录四：评测污染检查使用字符十三元组重叠判定，任一共享元组即丢弃整行样本。',
    '会话采集记录五：数据集按 id 哈希固定划分训练集与验证集，同一份输入永远得到同一划分。',
  ]
  observed.forEach((object, index) => {
    const seq = 100 + index
    addRef(db, SESSION, seq, 1000 + index)
    addFact(db, {
      id: `f_observed_${index + 1}`,
      subject: `采集记录T97O${index + 1}`,
      object,
      source_kind: 'user_assert',
      source_ref: `s:${SESSION}:${seq}`,
      valid_from: 1100 + index,
    })
  })
  // Explicit origin wins over the source_kind fallback: a doc-typed fact that
  // the caller marked observed must stay observed in the export.
  addRef(db, SESSION, 200, 2000)
  addFact(db, {
    id: 'f_doc_explicit_observed',
    subject: '采集记录T97X1',
    object: '文档来源但被调用方显式标为 observed 的边界样本，用于验证显式 origin 覆盖 source_kind 的默认回退。',
    source_kind: 'doc',
    origin: 'observed',
    source_ref: `s:${SESSION}:200`,
    trust: 'T1',
    valid_from: 1200,
  })

  // --- observed utterances (always observed by construction).
  const utterances = [
    '用户补充：origin 区分人工写作与会话采集两种来源，quality 再决定能否进入两个输出。',
    '用户补充：交接包只收录 quality A/B 且 authored 的行，训练集默认也只收 A/B 并额外做去重与配额。',
  ]
  utterances.forEach((text, index) => {
    const seq = 300 + index
    addRef(db, SESSION, seq, 3000 + index)
    addUtterance(db, { id: `u_t97_${index + 1}`, seq, text, created_at: 3000 + index })
  })

  // --- observed episode (session-derived like utterances, §1.5).
  addRef(db, SESSION, 400, 4000)
  addEpisode(db, {
    id: 'e_t97_1',
    start_seq: 400,
    summary: '会话小结：整理 origin、quality 与 role 标注导出与交接包的区别，确认 C/D 只留在 Reference。',
    created_at: 4000,
  })

  return { db, path, notesPath }
}

/** Deterministic fingerprint over the four artifacts a real run would write. */
function artifactBytes(result) {
  return JSON.stringify({
    train: result.train,
    val: result.val,
    datasheet: result.datasheet,
    manifest: `${JSON.stringify(result.manifest, null, 2)}\n`,
  })
}

function fileDigests(result) {
  return result.files.map((file) => `${file.name}:${file.sha256}`).join('\n')
}

/* ------------------------------------------------------------------ t9.7 */

export const suites = {
  't9.7': async (t) => {
    const { db, notesPath } = buildFixture(t)
    const out = join(t.tmp('out'), 'dataset')
    const first = exportDataset(db, { out, now: NOW, seed: SEED, dryRun: true })
    const manifest = first.manifest
    const rows = [...first.train, ...first.val]

    await t.test('t9.7 manifest counts rows by origin and authored_ratio', () => {
      t.eq(manifest.format, 'flywheel-dataset/3', 'format tag')
      t.eq(manifest.generator.version, 't10.1-1', 'generator version')
      t.eq(manifest.rows.total, TOTAL, 'exported rows')
      t.eq(manifest.rows.by_origin.authored, AUTHORED_FACTS, 'authored rows')
      t.eq(manifest.rows.by_origin.observed, OBSERVED_TOTAL, 'observed rows')
      t.eq(
        (manifest.rows.train_by_origin.authored ?? 0) + (manifest.rows.val_by_origin.authored ?? 0),
        AUTHORED_FACTS,
        'authored splits sum',
      )
      t.eq(
        (manifest.rows.train_by_origin.observed ?? 0) + (manifest.rows.val_by_origin.observed ?? 0),
        OBSERVED_TOTAL,
        'observed splits sum',
      )
      t.eq(manifest.rows.train + manifest.rows.val, TOTAL, 'train+val == total')
      t.eq(manifest.rows.authored_ratio, 0.182, 'authored_ratio round3 (2/11)')
      t.eq(manifest.origin_filter, 'both', 'default origin filter recorded')
      t.eq(manifest.counts.origin_filtered, 0, 'both filters nothing')
    })

    await t.test('t9.7 every exported row has a legal origin in the fixed key slot', () => {
      t.eq(rows.length, TOTAL, 'row count')
      for (const row of rows) {
        t.ok(ORIGINS.includes(row.origin), `${row.id} origin ${JSON.stringify(row.origin)} not in ${ORIGINS.join('|')}`)
        const keys = Object.keys(row)
        t.eq(keys.indexOf('origin'), keys.indexOf('trust') + 1, `${row.id}: origin follows trust`)
        t.eq(keys.indexOf('quality'), keys.indexOf('origin') + 1, `${row.id}: quality follows origin`)
        t.eq(keys.indexOf('role'), keys.indexOf('quality') + 1, `${row.id}: role follows quality`)
        t.ok(keys.indexOf('role') < keys.indexOf('valid_from'), `${row.id}: role precedes valid_from`)
        t.ok(['A', 'B'].includes(row.quality), `${row.id}: quality ${row.quality} is A/B`)
        t.ok(['user', 'tool'].includes(row.role), `${row.id}: role ${row.role} is exported by default`)
      }
      const authoredIds = rows.filter((row) => row.origin === 'authored').map((row) => row.id).sort()
      t.eq(JSON.stringify(authoredIds), JSON.stringify(['f_authored_1', 'f_authored_2']), 'authored rows survived the pipeline')
    })

    await t.test('t9.7 origin follows explicit value then source_kind fallback; utterances observed', () => {
      const explicitObserved = rows.find((row) => row.id === 'f_doc_explicit_observed')
      t.ok(explicitObserved !== undefined, 'doc-typed explicitly-observed fact exported')
      t.eq(explicitObserved.source_kind, 'doc', 'source_kind preserved')
      t.eq(explicitObserved.origin, 'observed', 'explicit origin beats the doc→authored fallback')
      for (const row of rows.filter((entry) => entry.kind === 'fact' && entry.source_kind === 'doc' && entry.id !== 'f_doc_explicit_observed')) {
        t.eq(row.origin, 'authored', `${row.id}: doc facts default to authored`)
      }
      for (const row of rows.filter((entry) => entry.kind === 'utterance')) {
        t.eq(row.origin, 'observed', `${row.id}: utterances are observed`)
      }
      for (const row of rows.filter((entry) => entry.kind === 'episode')) {
        t.eq(row.origin, 'observed', `${row.id}: episodes are observed`)
      }
    })

    await t.test('t9.7 datasheet appendix states both counts, ratios and the Brief/Dataset split', () => {
      const datasheet = first.datasheet
      t.includes(datasheet, '三态：Brief / Dataset / Reference', 'datasheet three-state subsection')
      t.includes(datasheet, '**2** 行（占比 **18.2%**）', 'authored count + ratio')
      t.includes(datasheet, '**9** 行（占比 **81.8%**）', 'observed count + ratio')
      t.includes(datasheet, '| `authored` |', 'origin table authored row')
      t.includes(datasheet, '| `observed` |', 'origin table observed row')
      t.includes(datasheet, 'Brief 只取 quality A/B 且 origin=authored', 'Brief reads A/B authored only')
      t.includes(datasheet, 'Dataset（本文件）默认只收 quality A/B', 'Dataset takes A/B by default')
    })

    await t.test('t9.7 two dry-run exports with the same seed/now are byte-identical', () => {
      const second = exportDataset(db, { out, now: NOW, seed: SEED, dryRun: true })
      t.eq(artifactBytes(second), artifactBytes(first), 'train/dev/datasheet/manifest bytes')
      t.eq(fileDigests(second), fileDigests(first), 'per-file sha256 stable')
      t.eq(
        first.files.map((file) => file.name).join(','),
        'train.jsonl,dev.jsonl,datasheet.md,manifest.json',
        'four artifact hashes computed',
      )
      t.eq(first.written, false, 'dry run writes nothing')
    })

    await t.test('t9.7 every authored row resolves its source_ref (A3)', () => {
      const authoredRows = rows.filter((row) => row.origin === 'authored')
      t.eq(authoredRows.length, AUTHORED_FACTS, 'authored row count')
      for (const row of authoredRows) {
        t.ok(refExists(db, row.source_ref), `${row.id} source_ref resolves: ${row.source_ref}`)
        t.eq(row.source_ref, `f:${notesPath}`, `${row.id} keeps its file provenance`)
        t.eq(row.source_kind, 'doc', `${row.id} source_kind doc`)
      }
    })

    await t.test('t9.7 --origin narrowing is explicit and recorded in the manifest', () => {
      const authoredOnly = exportDataset(db, { out, now: NOW, seed: SEED, dryRun: true, origin: 'authored' })
      t.eq(authoredOnly.manifest.origin_filter, 'authored', 'filter recorded')
      t.eq(authoredOnly.manifest.counts.origin_filtered, OBSERVED_TOTAL, 'observed rows filtered out')
      t.eq(authoredOnly.manifest.rows.total, AUTHORED_FACTS, 'authored-only rows')
      t.eq(authoredOnly.manifest.rows.by_origin.authored, AUTHORED_FACTS, 'authored count')
      t.eq(authoredOnly.manifest.rows.by_origin.observed, undefined, 'no observed rows')
      t.eq(authoredOnly.manifest.rows.authored_ratio, 1, 'ratio 1 for authored-only')
      t.includes(authoredOnly.datasheet, '--origin authored', 'reproduce command records the filter')

      const observedOnly = exportDataset(db, { out, now: NOW, seed: SEED, dryRun: true, origin: 'observed' })
      t.eq(observedOnly.manifest.rows.by_origin.observed, OBSERVED_TOTAL, 'observed-only rows')
      t.eq(observedOnly.manifest.rows.authored_ratio, 0, 'ratio 0 for observed-only')

      t.eq(parseArgs(['--db', 'x', '--out', 'y', '--origin', 'authored']).origin, 'authored', 'CLI parses --origin')
      t.throws(() => parseArgs(['--origin', 'mixed']), '--origin', 'CLI rejects an unknown origin')
    })
  },
}
