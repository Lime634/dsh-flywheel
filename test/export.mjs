/**
 * WP8 T8.1 / T8.2 + M6 acceptance — dataset export, filtering pipeline, datasheet.
 *
 * Evidence contract:
 *   t8.1  every exported row carries a resolvable source_ref; row counts, split
 *         files, manifest hashes and dry-run behaviour are correct; two runs
 *         with the same seed/now are byte-identical.
 *   t8.2  five-stage pipeline: exact / near / 13-gram contamination / PII /
 *         low-quality each drop rows, per-stage counts are conserved, the final
 *         contamination overlap is 0 and exported text has 0 PII hits.
 *   m6    the shipped CLI runs against a real on-disk database under
 *         `.flywheel-test/`, produces reproducible JSONL + datasheet, and the
 *         gate (overlap 0, PII 0) holds.
 *
 * All scratch data lives under `.flywheel-test/` (t.tmp / t.db); `~/.dsh` is
 * never touched and the export input is opened read-only by the CLI.
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { openDb } from '../plugin/src/db.js'
import { normalize } from '../plugin/src/judge.js'
import { refExists } from '../plugin/src/refs.js'
import { redact } from '../plugin/src/redact.js'
import { exportDataset } from '../train/export.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const NOW = 1_700_000_000_000
const SEED = 7
const SESSION = 'sess_export_t81'
const MISSING_SESSION = 'sess_export_missing'

/* ------------------------------------------------------------- fixtures */

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function sha256File(path) {
  return sha256(readFileSync(path))
}

function readJsonl(path) {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line))
}

/**
 * Find two real eval texts long enough to share a 13-gram: one from `query`,
 * one from an `expected` triple. Derived from `eval/items` at run time so this
 * suite does not hard-code items another work package owns.
 */
function loadContaminationSeeds() {
  const dir = join(ROOT, 'eval', 'items')
  const items = []
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort()) {
    for (const line of readFileSync(join(dir, file), 'utf8').split('\n')) {
      if (line.trim().length === 0) continue
      try {
        items.push(JSON.parse(line))
      } catch {
        /* malformed fixture line: ignore, the eval suite owns validation */
      }
    }
  }
  const tripleText = (expected) =>
    [expected?.subject, expected?.predicate, expected?.object]
      .filter((part) => typeof part === 'string' && part.length > 0)
      .join(' ')
  const queryItem = items.find((item) => typeof item.query === 'string' && normalize(item.query).length >= 13)
  const tripleItem = items.find((item) =>
    (Array.isArray(item.expected) ? item.expected : []).some((expected) => normalize(tripleText(expected)).length >= 13),
  )
  if (queryItem === undefined || tripleItem === undefined) {
    throw new Error('eval/items has no text long enough for a 13-gram seed')
  }
  const expected = tripleItem.expected.find((entry) => normalize(tripleText(entry)).length >= 13)
  return { queryItem, tripleItem, triple: { subject: expected.subject, predicate: expected.predicate, object: expected.object } }
}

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
    `INSERT INTO fact(id, subject, predicate, object, polarity, confidence, source_kind, source_ref,
                      quality, usage, role, seg, domain, trust, quarantine, valid_from, valid_to, recorded_at, status, hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    spec.id,
    spec.subject,
    spec.predicate ?? 'depends_on',
    spec.object,
    1,
    spec.confidence ?? 0.9,
    spec.source_kind ?? 'user_assert',
    spec.source_ref,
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

function pad4(index) {
  return String(index).padStart(4, '0')
}

/**
 * T10: every fixture row must be a complete sentence (≥40 chars) and distinct
 * enough to pass the Jaccard ≥ 0.8 near-duplicate stage.
 */
const SAMPLE_VERBS = ['构建', '部署', '导出', '召回', '训练', '备份', '迁移', '校验', '注入', '清理']
const SAMPLE_NOUNS = ['依赖树', '缓存层', '索引表', '日志流', '配置项', '快照', '令牌', '队列', '视图', '路由']

function sampleBody(index) {
  const verb = SAMPLE_VERBS[index % SAMPLE_VERBS.length]
  const noun = SAMPLE_NOUNS[(index * 7) % SAMPLE_NOUNS.length]
  return `第${pad4(index)}号样本的${noun}需要先${verb}再复核，执行失败时保留现场并记录哈希 ${sha256(`sample:${index}`).slice(0, 10)}，最后由负责人确认归档。`
}

function sampleUtterance(index) {
  return `用户补充：第${index + 1}个样本记录说明导出流程与字段约束，并记录质量档与角色标记，核对哈希 ${sha256(`utt:${index}`).slice(0, 8)} 后归档。`
}

/**
 * 50 facts total — 46 clean (one carrying an email), 2 exact duplicates and 2
 * dangling refs — plus 20 user utterances and 2 episodes.
 * Expected export: 46 facts / 20 utterances / 2 episodes = 68 rows.
 */
function buildMainDataset(t, name) {
  const { db, dir, path } = t.db(name)
  for (let index = 0; index < 46; index += 1) {
    addRef(db, SESSION, 100 + index, 1000 + index)
    addFact(db, {
      id: `f${String(index).padStart(3, '0')}`,
      subject: `样本项目ZZ${pad4(index)}`,
      predicate: 'depends_on',
      object:
        index === 7
          ? '请把导出结果发到 alice@example.com 并抄送项目负责人，方便归档核对与后续复盘。'
          : sampleBody(index),
      source_ref: `s:${SESSION}:${100 + index}`,
      valid_from: 1000 + index * 10,
      confidence: 0.9,
    })
  }
  // Two exact duplicates of f000 / f001 (later valid_from → dropped, oldest kept).
  addRef(db, SESSION, 200, 5000)
  addRef(db, SESSION, 201, 5001)
  addFact(db, {
    id: 'f046',
    subject: `样本项目ZZ${pad4(0)}`,
    predicate: 'depends_on',
    object: sampleBody(0),
    source_ref: `s:${SESSION}:200`,
    valid_from: 5000,
  })
  addFact(db, {
    id: 'f047',
    subject: `样本项目ZZ${pad4(1)}`,
    predicate: 'depends_on',
    object: sampleBody(1),
    source_ref: `s:${SESSION}:201`,
    valid_from: 5001,
  })
  // Two facts whose provenance does not resolve (A3 → skipped.no_source).
  addFact(db, {
    id: 'f048',
    subject: '样本项目ZZ9000',
    predicate: 'depends_on',
    object: sampleBody(2),
    source_ref: `s:${MISSING_SESSION}:11`,
    valid_from: 6000,
  })
  addFact(db, {
    id: 'f049',
    subject: '样本项目ZZ9001',
    predicate: 'depends_on',
    object: sampleBody(3),
    source_ref: `s:${MISSING_SESSION}:12`,
    valid_from: 6001,
  })
  for (let index = 0; index < 20; index += 1) {
    addRef(db, SESSION, 300 + index, 2000 + index)
    addUtterance(db, {
      id: `u${String(index).padStart(3, '0')}`,
      seq: 300 + index,
      role: 'user',
      text: sampleUtterance(index),
      created_at: 2000 + index,
    })
  }
  for (let index = 0; index < 2; index += 1) {
    addRef(db, SESSION, 400 + index, 3000 + index)
    addEpisode(db, {
      id: `e${String(index).padStart(3, '0')}`,
      start_seq: 400 + index,
      summary: `样本记录：整理第${index + 1}批导出数据并核对清单，确认质量档与角色标记完整，批次哈希 ${sha256(`ep:${index}`).slice(0, 8)}。`,
      created_at: 3000 + index,
    })
  }
  return {
    db,
    dir,
    path,
    expected: { facts: 46, utterances: 20, episodes: 2, total: 68, noSource: 2, exact: 2 },
  }
}

function closeDb(db) {
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } catch {
    /* best effort; a clean close still drops the WAL on the last connection */
  }
  db.close()
}

/* ------------------------------------------------------------------ t8.1 */

export const suites = {
  't8.1': async (t) => {
    const fixture = buildMainDataset(t, 'db')
    const { db, path: dbPath } = fixture
    const dirA = t.tmp('out-a')
    const dirB = t.tmp('out-b')

    const first = exportDataset(db, { out: dirA, now: NOW, seed: SEED })
    const manifest = first.manifest

    await t.test('t8.1 manifests row counts by kind and split', () => {
      t.eq(manifest.rows.total, fixture.expected.total, 'exported rows')
      t.eq(manifest.rows.by_kind.fact, fixture.expected.facts, 'facts')
      t.eq(manifest.rows.by_kind.utterance, fixture.expected.utterances, 'utterances')
      t.eq(manifest.rows.by_kind.episode, fixture.expected.episodes, 'episodes')
      t.eq(manifest.rows.train + manifest.rows.val, manifest.rows.total, 'train+val == total')
      t.eq(manifest.skipped.no_source, fixture.expected.noSource, 'dangling refs skipped')
      t.eq(manifest.filters[0].dropped, fixture.expected.exact, 'exact duplicates')
      t.eq(manifest.contamination.overlap, 0, 'contamination overlap')
      t.eq(manifest.pii.leaks, 0, 'pii leaks')
    })

    await t.test('t8.1 every exported row has a resolvable source_ref (A3)', () => {
      const rows = [...first.train, ...first.val]
      t.eq(rows.length, manifest.rows.total, 'row count')
      let dangling = 0
      for (const row of rows) {
        if (!refExists(db, row.source_ref)) {
          dangling += 1
          t.log(`dangling row ${row.id}: ${row.source_ref}`)
        }
      }
      t.eq(dangling, 0, 'dangling source_ref rows')
      for (const id of ['f046', 'f047', 'f048', 'f049']) {
        t.eq(rows.some((row) => row.id === id), false, `${id} must not be exported`)
      }
    })

    await t.test('t8.1 row shape, ordering and split files agree with manifest', () => {
      const train = readJsonl(join(dirA, 'train.jsonl'))
      const dev = readJsonl(join(dirA, 'dev.jsonl'))
      t.eq(train.length, manifest.rows.train, 'train rows on disk')
      t.eq(dev.length, manifest.rows.val, 'dev rows on disk')
      const required = ['id', 'kind', 'text', 'source_ref', 'source_kind', 'trust', 'origin', 'quality', 'role', 'valid_from', 'confidence', 'split']
      for (const row of [...train, ...dev]) {
        for (const key of required) t.ok(key in row, `${row.id} missing ${key}`)
        t.eq(row.split, train.includes(row) ? 'train' : 'val', 'split matches file')
        if (row.kind === 'fact') {
          for (const key of ['subject', 'predicate', 'object']) t.ok(key in row, `${row.id} fact missing ${key}`)
        }
      }
      const ids = [...train, ...dev].map((row) => row.id)
      t.eq(new Set(ids).size, ids.length, 'ids unique across splits')
      for (let index = 1; index < train.length; index += 1) t.ok(train[index - 1].id < train[index].id, 'train sorted by id')
      for (let index = 1; index < dev.length; index += 1) t.ok(dev[index - 1].id < dev[index].id, 'val sorted by id')
    })

    await t.test('t8.1 PII row is masked, not dropped or leaked', () => {
      const rows = [...first.train, ...first.val]
      const row = rows.find((entry) => entry.id === 'f007')
      t.ok(row !== undefined, 'PII fact must be exported in masked form')
      t.includes(row.text, '«redacted:email:', 'masked text marker')
      t.eq(row.text.includes('alice@example.com'), false, 'plain email must be gone')
      t.eq(row.object.includes('alice@example.com'), false, 'object field must be masked too')
      t.eq(manifest.pii.masked_rows, 1, 'one masked row')
      t.ok(manifest.pii.mask_kinds.email >= 1, 'email mask counted')
    })

    await t.test('t8.1 manifest sha256/bytes match the files on disk', () => {
      for (const file of manifest.files) {
        const filePath = join(dirA, file.name)
        t.ok(existsSync(filePath), `${file.name} exists`)
        t.eq(sha256File(filePath), file.sha256, `${file.name} sha256`)
        t.eq(readFileSync(filePath).length, file.bytes, `${file.name} bytes`)
      }
      const manifestOnDisk = JSON.parse(readFileSync(join(dirA, 'manifest.json'), 'utf8'))
      t.eq(manifestOnDisk.rows.total, manifest.rows.total, 'manifest.json rows')
      t.eq(manifestOnDisk.input.fingerprint, manifest.input.fingerprint, 'manifest.json fingerprint')
    })

    await t.test('t8.1 datasheet carries the reproduce command and gate sections', () => {
      const datasheet = readFileSync(join(dirA, 'datasheet.md'), 'utf8')
      t.includes(datasheet, '复现命令', 'datasheet reproduce section')
      t.includes(datasheet, 'node train/export.mjs', 'datasheet command')
      t.includes(datasheet, `--now ${NOW}`, 'datasheet now')
      t.includes(datasheet, '禁止用途', 'datasheet prohibited uses')
      t.includes(datasheet, '13-gram', 'datasheet contamination section')
      t.includes(datasheet, 'PII', 'datasheet privacy section')
    })

    await t.test('t8.1 second run with same seed/now is byte-identical', () => {
      const before = manifest.files.map((file) => sha256File(join(dirA, file.name)))
      const second = exportDataset(db, { out: dirA, now: NOW, seed: SEED })
      const after = second.manifest.files.map((file) => sha256File(join(dirA, file.name)))
      t.eq(JSON.stringify(after), JSON.stringify(before), 'all files identical after re-run')
      t.eq(second.manifest.generated_at, manifest.generated_at, 'generated_at stable')
      t.eq(second.manifest.input.fingerprint, manifest.input.fingerprint, 'input fingerprint stable')
      t.eq(sha256File(join(dirA, 'train.jsonl')), sha256File(join(dirA, 'train.jsonl')), 'train.jsonl stable')
    })

    await t.test('t8.1 different out dir yields identical rows and filter statistics', () => {
      const secondDir = exportDataset(db, { out: dirB, now: NOW, seed: SEED }).manifest
      for (const name of ['train.jsonl', 'dev.jsonl']) {
        t.eq(sha256File(join(dirB, name)), sha256File(join(dirA, name)), `${name} identical across out dirs`)
      }
      // The datasheet embeds the concrete --out path, so its hash (and therefore
      // the manifest file table) legitimately differs between directories; the
      // data, ordering and per-stage counts must not.
      t.eq(JSON.stringify(secondDir.rows), JSON.stringify(manifest.rows), 'row composition identical')
      t.eq(JSON.stringify(secondDir.filters), JSON.stringify(manifest.filters), 'filter counts identical')
      t.eq(JSON.stringify(secondDir.contamination), JSON.stringify(manifest.contamination), 'contamination identical')
      t.eq(secondDir.input.fingerprint, manifest.input.fingerprint, 'input fingerprint identical')
      t.includes(readFileSync(join(dirB, 'datasheet.md'), 'utf8'), 'node train/export.mjs', 'datasheet command in dir B')
      t.includes(readFileSync(join(dirB, 'datasheet.md'), 'utf8'), basename(dirB), 'datasheet names its own out dir')
    })

    await t.test('t8.1 dry-run writes no files (library)', () => {
      const root = t.tmp('dry-library')
      const out = join(root, 'never-created')
      const result = exportDataset(db, { out, now: NOW, seed: SEED, dryRun: true })
      t.eq(result.written, false, 'written flag')
      t.eq(existsSync(out), false, 'out directory must not be created')
      t.eq(result.manifest.rows.total, fixture.expected.total, 'dry run still computes the full row set')
      t.eq(result.manifest.dry_run, true, 'manifest marks dry run')
      t.eq(result.manifest.contamination.overlap, 0, 'dry run gate: overlap')
      t.eq(result.manifest.pii.leaks, 0, 'dry run gate: pii')
    })

    await t.test('t8.1 rejects unsupported format', () => {
      t.throws(() => exportDataset(db, { out: join(t.tmp('fmt'), 'out'), now: NOW, format: 'parquet' }), 'unsupported format')
    })

    await t.test('t8.1 CLI --dry-run creates no output directory', () => {
      closeDb(db)
      const root = t.tmp('dry-cli')
      const out = join(root, 'cli-out')
      const run = spawnSync(
        process.execPath,
        ['train/export.mjs', '--db', relative(ROOT, dbPath), '--out', relative(ROOT, out), '--now', String(NOW), '--dry-run'],
        { cwd: ROOT, encoding: 'utf8' },
      )
      t.eq(run.status, 0, `CLI exit 0 (stderr: ${run.stderr.trim()})`)
      t.includes(run.stdout, 'dry run', 'CLI reports dry run')
      t.eq(existsSync(out), false, 'CLI must not create the out directory')
      t.eq(readdirSync(root).length, 0, 'no files under the temp root')
    })
  },

  /* ---------------------------------------------------------------- t8.2 */

  't8.2': async (t) => {
    const seeds = loadContaminationSeeds()
    const { db } = t.db('db')
    // Clean rows that must survive, plus one planted row per filter stage.
    addRef(db, SESSION, 100, 1000)
    addFact(db, {
      id: 'f001',
      subject: '样本记录ZZ1001',
      predicate: '记录',
      object: '导出流水线在本地运行，只读取数据库中的既有行，不调用任何模型，也不联网，任何一步失败都会留下可复现的记录。',
      source_ref: `s:${SESSION}:100`,
      valid_from: 1000,
    })
    addRef(db, SESSION, 101, 1001)
    addFact(db, {
      id: 'f002',
      subject: '样本记录ZZ1002',
      predicate: '记录',
      object: '导出过程只读取数据库，不修改源库中的任何一行，输出文件的哈希写入清单。',
      source_ref: `s:${SESSION}:101`,
      valid_from: 1001,
    })
    // 1 exact duplicate of f001 (later valid_from → dropped).
    addRef(db, SESSION, 102, 4000)
    addFact(db, {
      id: 'f003',
      subject: '样本记录ZZ1001',
      predicate: '记录',
      object: '导出流水线在本地运行，只读取数据库中的既有行，不调用任何模型，也不联网，任何一步失败都会留下可复现的记录。',
      source_ref: `s:${SESSION}:102`,
      valid_from: 4000,
    })
    // 1 near duplicate of f001 (same long body + short suffix → Jaccard ≥ 0.9).
    addRef(db, SESSION, 103, 4001)
    addFact(db, {
      id: 'f004',
      subject: '样本记录ZZ1001',
      predicate: '记录',
      object: '导出流水线在本地运行，只读取数据库中的既有行，不调用任何模型，也不联网，任何一步失败都会留下可复现的记录。（已确认）',
      source_ref: `s:${SESSION}:103`,
      valid_from: 4001,
    })
    // 1 PII row: email is masked, row survives.
    addRef(db, SESSION, 104, 4002)
    addFact(db, {
      id: 'f005',
      subject: '样本记录ZZ1005',
      predicate: '记录',
      object: '请把核对结果发到 alice@example.com 并抄送项目负责人，方便后续归档与复盘。',
      source_ref: `s:${SESSION}:104`,
      valid_from: 4002,
    })
    // 1 contamination row: reuses the letters/digits of an eval expected triple,
    // so its normalized text shares at least one 13-gram with eval/items.
    addRef(db, SESSION, 105, 4003)
    addFact(db, {
      id: 'f006',
      subject: seeds.triple.subject,
      predicate: seeds.triple.predicate,
      object: seeds.triple.object,
      source_ref: `s:${SESSION}:105`,
      valid_from: 4003,
    })
    // 1 quarantined row (low-quality stage, reason=quarantine).
    addRef(db, SESSION, 106, 4004)
    addFact(db, {
      id: 'f007',
      subject: '样本记录ZZ1007',
      predicate: '记录',
      object: '需要人工复核的隔离样本。',
      source_ref: `s:${SESSION}:106`,
      valid_from: 4004,
      quarantine: 1,
    })
    // 1 dangling ref (skipped.no_source).
    addFact(db, {
      id: 'f008',
      subject: '样本记录ZZ1008',
      predicate: '记录',
      object: '来源已消失的样本。',
      source_ref: `s:${MISSING_SESSION}:11`,
      valid_from: 4005,
    })
    // Utterances: 1 contamination via eval query 13-gram, 5 low-quality reasons,
    // 1 self-generated (assistant), 1 clean survivor.
    addRef(db, SESSION, 200, 5000)
    addUtterance(db, { id: 'u001', seq: 200, text: `${seeds.queryItem.query} 迁移记录`, role: 'user' })
    addRef(db, SESSION, 201, 5001)
    addUtterance(db, { id: 'u002', seq: 201, text: '', role: 'user' })
    addRef(db, SESSION, 202, 5002)
    addUtterance(db, { id: 'u003', seq: 202, text: 'TODO', role: 'user' })
    addRef(db, SESSION, 203, 5003)
    addUtterance(db, { id: 'u004', seq: 203, text: '—— ——', role: 'user' })
    addRef(db, SESSION, 204, 5004)
    addUtterance(db, { id: 'u005', seq: 204, text: 'a'.repeat(4001), role: 'user' })
    addRef(db, SESSION, 205, 5005)
    addUtterance(db, { id: 'u006', seq: 205, text: '```js\nconst x = 1', role: 'user' })
    addRef(db, SESSION, 206, 5006)
    addUtterance(db, { id: 'u007', seq: 206, text: '这是助手生成的文本，没有人类或工具验证。', role: 'assistant', trust: 'T3' })
    addRef(db, SESSION, 207, 5007)
    addUtterance(db, { id: 'u008', seq: 207, text: '正常记录：导出字段核对完成，质量档与角色标记都已写入清单，负责人已确认可以归档，后续按周复核一次。', role: 'user' })

    t.log(`contamination seeds: query=${seeds.queryItem.id} expected=${seeds.tripleItem.id}`)
    const result = exportDataset(db, { out: t.tmp('out'), now: NOW, seed: SEED })
    const manifest = result.manifest

    await t.test('t8.2 each filter stage drops rows and counts are conserved', () => {
      const [exact, near, contamination, pii, lowQuality, quality, role, quota] = manifest.filters
      t.eq(manifest.filters.length, 8, 'eight fixed stages (T8.2 five + T10 quality/role/quota)')
      t.eq(exact.name, 'exact-dedupe', 'stage 1 name')
      t.eq(near.name, 'near-dedupe', 'stage 2 name')
      t.eq(contamination.name, 'eval-13gram', 'stage 3 name')
      t.eq(pii.name, 'pii-rescan', 'stage 4 name')
      t.eq(lowQuality.name, 'low-quality', 'stage 5 name')
      t.eq(quality.name, 'quality-tier', 'stage 6 name')
      t.eq(role.name, 'role', 'stage 7 name')
      t.eq(quota.name, 'quota', 'stage 8 name')
      t.eq(exact.dropped, 1, 'exact duplicates dropped')
      t.eq(near.dropped, 1, 'near duplicates dropped')
      t.eq(near.threshold, 0.8, 'near-duplicate threshold (WBS-T10 §3.2)')
      t.eq(contamination.dropped, 2, '13-gram contaminated rows dropped')
      t.eq(pii.dropped, 0, 'no residual PII after masking')
      t.eq(pii.masked_rows, 1, 'one PII row masked')
      t.eq(lowQuality.dropped, 6, 'low-quality rows dropped')
      t.eq(quality.dropped, 0, 'no C/D rows in this fixture')
      t.eq(role.dropped, 0, 'every surviving row carries a role')
      t.eq(quota.dropped, 0, 'no domain-quota pressure in this fixture')
      t.eq(manifest.counts.candidates, 16, 'candidate rows')
      t.eq(manifest.skipped.no_source, 1, 'no_source skipped')
      t.eq(manifest.skipped.self_generated, 1, 'self-generated skipped')
      const droppedTotal = manifest.filters.reduce((sum, filter) => sum + filter.dropped, 0)
      t.eq(
        manifest.counts.candidates,
        manifest.counts.exported + droppedTotal + manifest.skipped.no_source + manifest.skipped.self_generated + manifest.skipped.inactive,
        'candidate = exported + all drops + skipped',
      )
      t.eq(manifest.counts.dropped, manifest.counts.candidates - manifest.counts.exported, 'dropped total')
    })

    await t.test('t8.2 low-quality reasons are counted individually', () => {
      const reasons = manifest.low_quality.reasons
      for (const reason of ['empty', 'placeholder', 'punctuation', 'too_long', 'unclosed_fence', 'quarantine']) {
        t.eq(reasons[reason], 1, `reason ${reason}`)
      }
      t.eq(manifest.low_quality.dropped, 6, 'low-quality total')
    })

    await t.test('t8.2 13-gram contaminated rows are dropped; final overlap is 0', () => {
      t.eq(manifest.contamination.n, 13, 'n-gram size')
      t.eq(manifest.contamination.dropped, 2, 'rows dropped')
      t.eq(manifest.contamination.overlap, 0, 'overlap of exported rows')
      t.ok(manifest.contamination.dataset.docs > 0, 'eval docs counted')
      t.ok(manifest.contamination.dataset.grams > 0, 'eval 13-grams counted')
      t.ok(manifest.contamination.samples.some((sample) => sample.id === 'f006'), 'expected-triple sample recorded')
      t.ok(manifest.contamination.samples.some((sample) => sample.id === 'u001'), 'query-text sample recorded')
      for (const id of ['f006', 'u001']) {
        t.eq([...result.train, ...result.val].some((row) => row.id === id), false, `${id} must not be exported`)
      }
    })

    await t.test('t8.2 exported text has zero PII hits; survivors are exact', () => {
      const rows = [...result.train, ...result.val]
      t.eq(rows.length, manifest.rows.total, 'row count')
      let hits = 0
      for (const row of rows) {
        for (const field of ['text', 'subject', 'predicate', 'object']) {
          const value = row[field]
          if (typeof value !== 'string' || value.length === 0) continue
          hits += redact(value).hits.length
        }
      }
      t.eq(hits, 0, 'residual PII hits in exported text')
      t.eq(manifest.pii.leaks, 0, 'manifest pii leaks')
      const ids = rows.map((row) => row.id).sort()
      t.eq(JSON.stringify(ids), JSON.stringify(['f001', 'f002', 'f005', 'u008']), 'only clean survivors exported')
      const masked = rows.find((row) => row.id === 'f005')
      t.includes(masked.text, '«redacted:email:', 'masked email marker')
      t.eq(masked.text.includes('alice@example.com'), false, 'no plain email')
    })

    await t.test('t8.2 library items override runs through the same pipeline', () => {
      const out = t.tmp('items-out')
      const overridden = exportDataset(db, {
        out,
        now: NOW,
        seed: SEED,
        items: [
          {
            id: 'inj-1',
            kind: 'fact',
            text: [seeds.triple.subject, seeds.triple.predicate, seeds.triple.object].join(' '),
            subject: seeds.triple.subject,
            predicate: seeds.triple.predicate,
            object: seeds.triple.object,
            source_ref: `s:${SESSION}:100`,
            source_kind: 'user_assert',
            trust: 'T0',
            valid_from: 1000,
            confidence: 0.9,
          },
        ],
      })
      t.eq(overridden.manifest.contamination.dropped, 1, 'injected item dropped')
      t.eq(overridden.manifest.contamination.overlap, 0, 'override overlap')
      t.eq(overridden.manifest.rows.total, 0, 'nothing exported')
      t.eq(overridden.written, true, 'override run writes its (empty) dataset')
      t.eq(readFileSync(join(out, 'train.jsonl'), 'utf8'), '', 'empty train.jsonl')
      t.eq(readFileSync(join(out, 'dev.jsonl'), 'utf8'), '', 'empty dev.jsonl')
    })
  },

  /* ------------------------------------------------------------------ m6 */

  m6: async (t) => {
    const fixture = buildMainDataset(t, 'db')
    closeDb(fixture.db)

    const outDir = t.tmp('export-m6')
    const relDb = relative(ROOT, fixture.path)
    const relOut = relative(ROOT, outDir)
    const args = ['train/export.mjs', '--db', relDb, '--out', relOut, '--now', String(NOW), '--seed', String(SEED)]

    const first = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8' })
    t.eq(first.status, 0, `m6 export exit 0 (stderr: ${first.stderr.trim()})`)
    t.eq(first.stderr.trim(), '', 'm6 export stderr is empty')
    t.includes(first.stdout, 'contamination', 'm6 summary mentions contamination')
    t.includes(first.stdout, 'pii', 'm6 summary mentions pii')

    const files = ['train.jsonl', 'dev.jsonl', 'datasheet.md', 'manifest.json']
    const firstHashes = Object.fromEntries(files.map((name) => [name, sha256File(join(outDir, name))]))

    await t.test('m6 CLI writes the four artifacts and a valid manifest', () => {
      for (const name of files) t.ok(existsSync(join(outDir, name)), `${name} exists`)
      const manifest = JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8'))
      t.eq(manifest.format, 'flywheel-dataset/3', 'format tag')
      t.eq(manifest.now, NOW, 'now recorded')
      t.eq(manifest.seed, SEED, 'seed recorded')
      t.eq(manifest.filters.length, 8, 'eight pipeline stages')
      t.eq(manifest.contamination.overlap, 0, 'overlap 0')
      t.eq(manifest.pii.leaks, 0, 'PII leaks 0')
      t.eq(manifest.rows.total, 68, 'rows total')
      t.eq(manifest.rows.train + manifest.rows.val, 68, 'split sums to total')
      for (const file of manifest.files) {
        t.eq(sha256File(join(outDir, file.name)), file.sha256, `${file.name} sha256`)
      }
    })

    await t.test('m6 datasheet exists and contains the reproduce command', () => {
      const datasheet = readFileSync(join(outDir, 'datasheet.md'), 'utf8')
      t.includes(datasheet, '复现命令', 'reproduce section')
      t.includes(datasheet, 'node train/export.mjs', 'command')
      t.includes(datasheet, '--now 1700000000000', 'now flag')
      t.includes(datasheet, '--seed 7', 'seed flag')
      t.includes(datasheet, '禁止用途', 'prohibited uses')
      t.includes(datasheet, '禁止用于训练安全绕过', 'safety-bypass prohibition')
      t.includes(datasheet, 'sha256', 'hash evidence')
    })

    await t.test('m6 exported JSONL is reproducible (same sha256 twice)', () => {
      rmSync(outDir, { recursive: true, force: true })
      const second = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8' })
      t.eq(second.status, 0, `m6 second export exit 0 (stderr: ${second.stderr.trim()})`)
      for (const name of files) {
        t.eq(sha256File(join(outDir, name)), firstHashes[name], `${name} byte-identical after re-run`)
      }
    })

    await t.test('m6 every row resolves its provenance and is PII-free', () => {
      const db = openDb(fixture.path, { readOnly: true })
      try {
        let rows = 0
        for (const name of ['train.jsonl', 'dev.jsonl']) {
          for (const row of readJsonl(join(outDir, name))) {
            rows += 1
            t.ok(refExists(db, row.source_ref), `${row.id} resolves ${row.source_ref}`)
            for (const field of ['text', 'subject', 'predicate', 'object']) {
              const value = row[field]
              if (typeof value === 'string' && value.length > 0) t.eq(redact(value).hits.length, 0, `${row.id} ${field} PII`)
            }
          }
        }
        t.eq(rows, 68, 'rows across both split files')
      } finally {
        db.close()
      }
    })

    await t.test('m6 export output is deterministic across dry-run vs real run', () => {
      const dry = spawnSync(process.execPath, [...args, '--dry-run'], { cwd: ROOT, encoding: 'utf8' })
      t.eq(dry.status, 0, `dry-run exit 0 (stderr: ${dry.stderr.trim()})`)
      t.includes(dry.stdout, 'overlap 0', 'dry run reports overlap 0')
      t.eq(sha256File(join(outDir, 'train.jsonl')), firstHashes['train.jsonl'], 'dry run did not touch outputs')
    })
  },
}
