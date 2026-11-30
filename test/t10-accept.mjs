/**
 * T10.10 — end-to-end acceptance on a live-like database snapshot.
 *
 * One database, four projections: the migrate script (503 index → C), the Brief
 * (A/B only, bans first, 0 headings, ≤2000 tok), the Dataset (A/B only by
 * default, role + quota, datasheet stats) and the panel ledger (same numbers).
 * The Reference rows must stay searchable even though neither output sees them.
 */

import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { compileBrief } from '../plugin/src/brief.js'
import { openDb } from '../plugin/src/db.js'
import { datasetStats } from '../plugin/src/dataset-stats.js'
import { indexFact } from '../plugin/src/index.js'
import { importNotes } from '../scripts/import-notes.mjs'
import { syncSources } from '../plugin/src/sources.js'
import { exportDataset } from '../train/export.mjs'

const NOW = Date.UTC(2026, 11, 2)
const COUNT = 503

function seedStack(db) {
  db.tx(() => {
    for (let index = 0; index < COUNT; index += 1) {
      db.run(
        `INSERT INTO fact(id, subject, predicate, object, polarity, confidence, source_kind, source_ref,
                          origin, quality, usage, role, trust, quarantine, valid_from, recorded_at, status, hash)
         VALUES (?, ?, ?, ?, 1, 0.7, 'doc', ?, 'authored', 'B', 'brief+dataset', 'user', 'T2', 0, ?, ?, 'active', ?)`,
        `stack_${index}`,
        `stack:${index}`,
        'heading',
        `${index % 12}.${index % 7} 观察清单：${['工具观察', '迁移记录', '组件表', '风险清单'][index % 4]}`,
        `f:import-stack.md#L${index + 3}`,
        NOW - 20_000,
        NOW - 20_000,
        `h_stack_${index}`,
      )
    }
  })
}

const NOTES = `# 经验

- [2026-11-24] 当出站网络请求被阻断时，通过 ClashVerge 的本地控制接口调整系统代理设置，禁止模拟点击。
- [2026-11-24] 导出流水线在本地运行，只读取数据库中的既有行，不调用任何模型，也不联网。
- [2026-11-30] 迁移前先把旧库只读打开并核对行数，迁移后保留原库三十天，确认召回质量不降再删除。
- [2026-11-30] 训练集默认只导出 role=user 或 tool 的行，assistant 输出需要显式开关，防止递归退化。
`

const DOCS = `# 运维手册

## 部署

部署到 staging 前先运行 node scripts/apply-migration.sh，确认迁移输出没有错误再继续。

## 回滚

回滚时先还原备份，再重启服务，最后核对健康检查结果并记录时间，确认无异常后再恢复流量。
`

function seedObserved(db) {
  db.tx(() => {
    for (let index = 0; index < 10; index += 1) {
      db.run(
        `INSERT INTO raw_event_ref(session_id, seq, type, time, turn) VALUES ('sess_accept', ?, 'user/message', ?, 1)`,
        500 + index,
        NOW - 5000,
      )
      db.run(
        `INSERT INTO fact(id, subject, predicate, object, polarity, confidence, source_kind, source_ref,
                          origin, quality, usage, role, trust, quarantine, valid_from, recorded_at, status, hash)
         VALUES (?, ?, ?, ?, 1, 0.9, 'user_assert', ?, 'observed', 'B', 'brief+dataset', 'user', 'T0', 0, ?, ?, 'active', ?)`,
        `obs_${index}`,
        `样本${index}`,
        '记录',
        `第${index}号会话样本记录导出流程与字段约束，并核对质量档与角色标记，确认后归档。`,
        `s:sess_accept:${500 + index}`,
        NOW - 5000,
        NOW - 5000,
        `h_obs_${index}`,
      )
    }
  })
}

export const suites = {
  async 't10.10'(t) {
    await t.test('one database → migrate → Brief/Dataset/panel agree, Reference searchable', () => {
      const dir = t.tmp('accept-t10')
      const dbPath = join(dir, 'flywheel.db')
      const notesPath = join(dir, 'notes.md')
      writeFileSync(notesPath, NOTES, 'utf8')
      mkdirSync(join(dir, 'docs'), { recursive: true })
      writeFileSync(join(dir, 'docs', 'OPS.md'), DOCS, 'utf8')
      const db = openDb(dbPath)
      seedStack(db)
      seedObserved(db)
      syncSources(db, process.cwd(), [{ name: 'docs', path: join(dir, 'docs') }], { now: NOW })
      importNotes({ db, notesPath, now: NOW })

      // The 503 migrated index rows are still searchable (Reference), even
      // though neither output will contain them.
      const stackRow = db.get("SELECT * FROM fact WHERE id = 'stack_42'")
      indexFact(db, {
        id: stackRow.id,
        subject: stackRow.subject,
        predicate: stackRow.predicate,
        object: stackRow.object,
        seg: `${stackRow.subject} ${stackRow.predicate} ${stackRow.object}`,
      })
      t.ok(db.all("SELECT rowid FROM fts_fact_raw WHERE fts_fact_raw MATCH ?", '"观察清单"').length > 0, 'Reference rows indexed')
      db.close()

      const migrate = spawnSync(
        process.execPath,
        ['scripts/migrate-quality.mjs', '--db', dbPath, '--json'],
        { cwd: process.cwd(), encoding: 'utf8' },
      )
      t.eq(migrate.status, 0, migrate.stderr)
      const migration = JSON.parse(migrate.stdout)
      t.eq(migration.stack_rows, COUNT, '503 stack rows')
      t.eq(migration.stack_non_c, 0, 'all index rows C')
      t.eq(migration.forcedIndex, COUNT, 'all forced')

      const reopened = openDb(dbPath)
      const brief = compileBrief(reopened, { now: NOW, maxTokens: 2000 })
      t.lte(brief.tokens, 2000, 'Brief budget')
      t.eq(brief.headings, 0, '0 heading lines')
      t.eq(brief.counts.authored_ab, 6, '4 notes + 2 doc paragraphs')
      t.eq(brief.counts.excluded_quality, COUNT, '503 index rows excluded from Brief')
      t.includes(brief.markdown, 'ClashVerge', 'real note present')
      t.includes(brief.markdown, 'apply-migration', 'docs paragraph present')
      t.ok(!brief.markdown.includes('观察清单'), 'no index titles in Brief')
      t.eq(brief.sections[0].title, '禁项', 'bans first')

      const dataset = exportDataset(reopened, { now: NOW, seed: 7, dryRun: true })
      const rows = [...dataset.train, ...dataset.val]
      t.eq(rows.length, 16, '6 authored + 10 observed exported')
      t.eq(dataset.manifest.rows.by_quality.A, 4, 'four A notes')
      t.eq(dataset.manifest.rows.by_quality.B, 12, 'two docs + ten observed B')
      t.eq(rows.filter((row) => row.quality === 'C').length, 0, 'no C in default Dataset')
      t.eq(dataset.manifest.rows.heading_ratio, 0, 'no headings in Dataset')
      t.gte(dataset.manifest.rows.avg_len, 40, 'average length ≥ 40')
      t.eq(dataset.manifest.rows.by_origin.authored, 6, 'six authored rows')
      t.eq(dataset.manifest.rows.by_origin.observed, 10, 'ten observed rows')
      t.includes(dataset.datasheet, 'quality', 'datasheet exposes quality')
      t.includes(dataset.datasheet, '检查', 'datasheet has the eval/contamination section')

      const ledger = datasetStats(reopened, { now: NOW, seed: 7 })
      t.eq(ledger.rows, 16, 'panel ledger rows == eligible Dataset rows')
      t.eq(ledger.by_quality.A, 4, 'panel A count')
      t.eq(ledger.by_quality.B, 12, 'panel B count')
      t.eq(ledger.low_quality_count, COUNT, 'panel shows 503 C/D as Reference-only')
      t.eq(ledger.heading_ratio, 0, 'panel heading ratio')
      t.gte(ledger.avg_len, 40, 'panel average length')

      // The index rows survive every projection: count + searchability.
      t.eq(reopened.get("SELECT COUNT(*) AS n FROM fact WHERE subject LIKE 'stack:%'").n, COUNT, '503 rows not deleted')
      t.ok(reopened.all("SELECT rowid FROM fts_fact_raw WHERE fts_fact_raw MATCH ?", '"观察清单"').length > 0, 'Reference still searchable')
      reopened.close()
    })
  },
}
