/**
 * T10.6 — Dataset: A/B only, role gate, near-dup 0.8, quotas, datasheet stats.
 *
 * Gate G10.2: the 503-row dsh-stack index (C) is excluded by default, average
 * exported length ≥ 40 and heading ratio = 0; C is only reachable through the
 * explicit `--include-reference`, D never; assistant output needs
 * `--include-assistant`; quota caps only trim, never add.
 */

import { createHash } from 'node:crypto'

import { DEFAULT_AUTHORED_RATIO, DEFAULT_DOMAIN_RATIO, exportDataset } from '../train/export.mjs'

const NOW = Date.UTC(2026, 11, 2)
const SESSION = 'sess_t10_dataset'

function sha(value) {
  return createHash('sha256').update(value).digest('hex')
}

function addRef(db, seq) {
  db.run(
    'INSERT OR REPLACE INTO raw_event_ref(session_id, seq, type, time, turn) VALUES (?, ?, ?, ?, ?)',
    SESSION,
    seq,
    'user/message',
    NOW - 10_000,
    1,
  )
}

function addFact(db, spec) {
  addRef(db, spec.seq)
  db.run(
    `INSERT INTO fact(id, subject, predicate, object, polarity, confidence, source_kind, source_ref,
                      origin, quality, usage, role, domain, trust, quarantine, valid_from, valid_to,
                      recorded_at, status, hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    spec.id,
    spec.subject ?? `样本${spec.id}`,
    spec.predicate ?? 'note',
    spec.object,
    1,
    spec.confidence ?? 0.9,
    spec.source_kind ?? 'user_assert',
    `s:${SESSION}:${spec.seq}`,
    spec.origin ?? 'observed',
    spec.quality ?? 'B',
    spec.usage ?? 'brief+dataset',
    spec.role ?? 'user',
    spec.domain ?? null,
    'T0',
    0,
    spec.valid_from ?? NOW - 5000,
    null,
    spec.valid_from ?? NOW - 5000,
    'active',
    `h_${spec.id}`,
  )
}

const VERBS = ['构建', '部署', '导出', '召回', '训练', '备份', '迁移', '校验', '注入', '清理']
const NOUNS = ['依赖树', '缓存层', '索引表', '日志流', '配置项', '快照', '令牌', '队列', '视图', '路由']

function pad4(index) {
  return String(index).padStart(4, '0')
}

/** Structurally similar but lexically distinct: max Jaccard well below 0.8. */
function distinct(index) {
  const verb = VERBS[index % VERBS.length]
  const noun = NOUNS[(index * 7) % NOUNS.length]
  return `第${pad4(index)}号样本的${noun}需要先${verb}再复核，执行失败时保留现场并记录哈希 ${sha(`t10:${index}`).slice(0, 10)}，最后由负责人确认归档。`
}

function buildGateFixture(db) {
  for (let index = 0; index < 4; index += 1) {
    addFact(db, {
      id: `n${index}`,
      seq: 100 + index,
      origin: 'authored',
      source_kind: 'note',
      quality: 'A',
      object: distinct(index),
    })
  }
  for (let index = 0; index < 2; index += 1) {
    addFact(db, {
      id: `d${index}`,
      seq: 110 + index,
      origin: 'authored',
      source_kind: 'doc',
      quality: 'B',
      object: distinct(10 + index),
    })
  }
  addFact(db, {
    id: 'c1',
    seq: 120,
    origin: 'authored',
    source_kind: 'doc',
    quality: 'C',
    usage: 'reference',
    object: '1.1 观察清单：这一节记录工具观察、迁移记录、组件表与风险清单，内容均为索引标题而非完整经验。',
  })
  addFact(db, {
    id: 'junk1',
    seq: 121,
    quality: 'D',
    object: '这是一条垃圾占位内容，尽管长度足够但被显式标记为 D 档，绝不进入任何导出结果。',
  })
  addFact(db, { id: 'short1', seq: 122, object: '短句。' })
  addFact(db, {
    id: 'pii1',
    seq: 123,
    object: '请把导出结果发到 alice@example.com 并抄送项目负责人，方便归档核对与后续复盘。',
  })
  for (let index = 0; index < 2; index += 1) {
    addFact(db, {
      id: `asst${index}`,
      seq: 130 + index,
      role: 'assistant',
      object: `这是模型自产的助手文本，没有人类或工具验证，编号 ${index}，根据设计不应默认进入训练集。`,
    })
  }
  const exact = distinct(1)
  addFact(db, { id: 'exact1', seq: 140, subject: '重复样本', object: exact })
  addFact(db, { id: 'exact2', seq: 141, subject: '重复样本', object: exact })
  addFact(db, { id: 'near1', seq: 150, object: distinct(30) })
  addFact(db, {
    id: 'near2',
    seq: 151,
    object: distinct(30).replace('。', '，方便事后核对与复盘。'),
  })
  for (let index = 0; index < 6; index += 1) {
    addFact(db, { id: `obs${index}`, seq: 200 + index, object: distinct(20 + index) })
  }
}

export const suites = {
  async 't10.6'(t) {
    await t.test('default export: A/B only, roles user/tool, 0 headings, ≥40 chars', () => {
      const { db } = t.db('dataset-t10-gate')
      buildGateFixture(db)
      const result = exportDataset(db, {
        now: NOW,
        seed: 7,
        dryRun: true,
        authoredRatio: 1,
        domainRatio: 1,
      })
      const manifest = result.manifest
      const rows = [...result.train, ...result.val]
      t.eq(manifest.format, 'flywheel-dataset/3', 'format v3')
      t.eq(rows.length, 15, 'fifteen rows survive the default gates')
      for (const row of rows) {
        t.ok(['A', 'B'].includes(row.quality), `${row.id} quality ${row.quality}`)
        t.ok(['user', 'tool'].includes(row.role), `${row.id} role ${row.role}`)
        t.ok([...row.text].length >= 40, `${row.id} text ≥ 40 chars`)
      }
      t.eq(manifest.rows.by_quality.A, 4, 'four A notes')
      t.eq(manifest.rows.by_quality.B, 11, 'eleven B rows')
      t.eq(manifest.rows.heading_ratio, 0, 'no headings exported')
      t.gte(manifest.rows.avg_len, 40, 'average length ≥ 40')
      t.eq(manifest.rows.by_role.user, 15, 'all user role')
      t.eq(manifest.skipped.self_generated, 2, 'assistant rows skipped before the pipeline')
      t.eq(manifest.filters[0].dropped, 1, 'exact duplicate dropped')
      t.eq(manifest.filters[1].dropped, 1, 'near duplicate dropped')
      t.eq(manifest.filters[1].threshold, 0.8, 'near-dup threshold 0.8')
      t.eq(manifest.filters[5].dropped, 2, 'C + D dropped at quality tier')
      t.eq(manifest.dropped_by_reason['quality:C'], 1, 'C reason counted')
      t.eq(manifest.dropped_by_reason['quality:D'], 1, 'D reason counted')
      t.eq(manifest.dropped_by_reason.too_short, 1, 'too-short reason counted')
      t.eq(manifest.dropped_by_reason.exact_duplicate, 1, 'exact reason counted')
      t.eq(manifest.dropped_by_reason.near_duplicate, 1, 'near reason counted')
      t.eq(manifest.options.include_reference, false, 'reference off by default')
      t.eq(manifest.options.include_assistant, false, 'assistant off by default')
      t.eq(manifest.filters.length, 8, 'eight stages')
      t.includes(result.datasheet, 'quality', 'datasheet has a quality table')
      t.includes(result.datasheet, 'A/B', 'datasheet states the default gate')
      t.includes(result.datasheet, '平均长度', 'datasheet reports average length')
      t.includes(result.datasheet, '丢弃原因合计', 'datasheet reports drop reasons')
      db.close()
    })

    await t.test('opt-ins: C only with reference, assistant only with its flag, D never', () => {
      const { db } = t.db('dataset-t10-flags')
      buildGateFixture(db)
      const reference = exportDataset(db, {
        now: NOW,
        seed: 7,
        dryRun: true,
        includeReference: true,
        authoredRatio: 1,
        domainRatio: 1,
      })
      const rows = [...reference.train, ...reference.val]
      t.eq(rows.length, 16, 'reference adds the C row')
      t.eq(reference.manifest.rows.by_quality.C, 1, 'one C row')
      t.eq(rows.filter((row) => row.quality === 'D').length, 0, 'D never exported')
      t.ok(reference.manifest.rows.heading_ratio > 0, 'reference rows may be headings')
      t.eq(reference.manifest.dropped_by_reason['quality:D'], 1, 'D still dropped')

      const assistant = exportDataset(db, {
        now: NOW,
        seed: 7,
        dryRun: true,
        includeAssistant: true,
        authoredRatio: 1,
        domainRatio: 1,
      })
      const assistantRows = [...assistant.train, ...assistant.val]
      t.eq(assistantRows.length, 17, 'assistant opt-in adds two rows')
      t.eq(assistant.manifest.rows.by_role.assistant, 2, 'assistant role counted')
      t.eq(assistant.manifest.skipped.self_generated, 0, 'self-generated skip bypassed')
      t.ok(assistantRows.filter((row) => row.role === 'assistant').every((row) => row.quality === 'B'), 'assistant rows are B')

      const both = exportDataset(db, {
        now: NOW,
        seed: 7,
        dryRun: true,
        includeReference: true,
        includeAssistant: true,
        authoredRatio: 1,
        domainRatio: 1,
      })
      t.eq([...both.train, ...both.val].length, 18, 'both flags add C + assistant')
      t.eq([...both.train, ...both.val].filter((row) => row.quality === 'D').length, 0, 'still no D')
      db.close()
    })

    await t.test('quota: authored ratio caps only with a counterweight', () => {
      const { db } = t.db('dataset-t10-authored')
      for (let index = 0; index < 10; index += 1) {
        addFact(db, { id: `obs${index}`, seq: 300 + index, origin: 'observed', quality: 'B', object: distinct(index) })
      }
      for (let index = 0; index < 10; index += 1) {
        addFact(db, {
          id: `auth${index}`,
          seq: 320 + index,
          origin: 'authored',
          source_kind: 'note',
          quality: 'A',
          object: `人工笔记第${index}条：${distinct(index)}`,
        })
      }
      const result = exportDataset(db, {
        now: NOW,
        seed: 7,
        dryRun: true,
        authoredRatio: 0.3,
        domainRatio: 1,
      })
      const quota = result.manifest.filters[7]
      t.eq(quota.dropped, 6, 'authored capped to 4 when observed=10 and ratio=0.3')
      t.eq(quota.reasons.authored, 6, 'authored reason counted')
      t.eq(result.manifest.rows.total, 14, '10 observed + 4 authored')
      t.eq(result.manifest.rows.by_origin.observed, 10, 'observed untouched')
      t.eq(result.manifest.rows.by_origin.authored, 4, 'authored capped')

      const onlyAuthored = t.db('dataset-t10-authored-only')
      for (let index = 0; index < 6; index += 1) {
        addFact(onlyAuthored.db, {
          id: `only${index}`,
          seq: 400 + index,
          origin: 'authored',
          source_kind: 'note',
          quality: 'A',
          object: distinct(index),
        })
      }
      const solo = exportDataset(onlyAuthored.db, {
        now: NOW,
        seed: 7,
        dryRun: true,
        authoredRatio: 0.3,
        domainRatio: 1,
      })
      t.eq(solo.manifest.rows.total, 6, 'authored-only corpus is never capped to zero')
      t.eq(solo.manifest.filters[7].dropped, 0, 'no authored drop without observed rows')
      onlyAuthored.db.close()
      db.close()
    })

    await t.test('quota: one domain is capped at 40%, undomained rows untouched', () => {
      const { db } = t.db('dataset-t10-domain')
      for (let index = 0; index < 12; index += 1) {
        addFact(db, { id: `sales${index}`, seq: 500 + index, domain: 'sales', object: distinct(index) })
      }
      for (let index = 0; index < 4; index += 1) {
        addFact(db, { id: `eng${index}`, seq: 520 + index, domain: 'eng', object: distinct(20 + index) })
      }
      for (let index = 0; index < 4; index += 1) {
        addFact(db, { id: `none${index}`, seq: 530 + index, object: distinct(30 + index) })
      }
      const result = exportDataset(db, {
        now: NOW,
        seed: 7,
        dryRun: true,
        authoredRatio: 1,
        domainRatio: 0.4,
      })
      const quota = result.manifest.filters[7]
      t.eq(quota.dropped, 7, 'sales trimmed from 12 to 5')
      t.eq(quota.reasons['domain:sales'], 7, 'domain reason counted')
      t.eq(result.manifest.rows.total, 13, '20 - 7')
      t.eq(result.manifest.rows.by_origin.observed, 13, 'all observed')
      t.eq(DEFAULT_AUTHORED_RATIO, 0.6, 'default authored ratio')
      t.eq(DEFAULT_DOMAIN_RATIO, 0.4, 'default domain ratio')
      db.close()
    })

    await t.test('invalid ratios are rejected; dry-run is byte-identical', () => {
      const { db } = t.db('dataset-t10-args')
      buildGateFixture(db)
      t.throws(() => exportDataset(db, { dryRun: true, authoredRatio: 0 }), 'authoredRatio', '0 rejected')
      t.throws(() => exportDataset(db, { dryRun: true, domainRatio: 2 }), 'domainRatio', '>1 rejected')
      const first = exportDataset(db, { now: NOW, seed: 7, dryRun: true, authoredRatio: 1, domainRatio: 1 })
      const second = exportDataset(db, { now: NOW, seed: 7, dryRun: true, authoredRatio: 1, domainRatio: 1 })
      t.eq(JSON.stringify(first.train) + JSON.stringify(first.val), JSON.stringify(second.train) + JSON.stringify(second.val), 'same rows')
      t.eq(first.datasheet, second.datasheet, 'same datasheet')
      db.close()
    })
  },
}
