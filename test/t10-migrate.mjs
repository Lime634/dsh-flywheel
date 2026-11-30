/**
 * T10.1/T10.4 — schema v6 backfill + operator audit script.
 *
 * The 503 migrated dsh-stack rows must be forced to quality C / usage reference
 * and stay indexed (searchable), never deleted. A second run is a no-op.
 * `--dry-run` must not write. The CLI reports `stack_non_c` and exits 0 only
 * when every index row is C.
 */

import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

import { openDb } from '../plugin/src/db.js'
import { indexFact } from '../plugin/src/index.js'
import { SCHEMA_VERSION, backfillQuality, isImportedIndexRow } from '../plugin/src/migrations.js'

const NOW = Date.UTC(2026, 11, 2)
const COUNT = 503

function seed(db) {
  db.tx(() => {
    for (let index = 0; index < COUNT; index += 1) {
      const id = `stack_${String(index).padStart(3, '0')}`
      db.run(
        `INSERT INTO fact(id, subject, predicate, object, polarity, confidence, source_kind, source_ref,
                          origin, quality, usage, role, trust, quarantine, valid_from, recorded_at, status, hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        `stack:${index}`,
        'heading',
        `${index % 12}.${index % 7} 观察清单：${['工具观察', '迁移记录', '组件表', '风险清单'][index % 4]}`,
        1,
        0.7,
        'doc',
        `f:import-stack.md#L${index + 3}`,
        'authored',
        'B',
        'brief+dataset',
        'user',
        'T2',
        0,
        NOW - 10_000,
        NOW - 10_000,
        'active',
        `h_stack_${index}`,
      )
    }
    db.run(
      `INSERT INTO fact(id, subject, predicate, object, polarity, confidence, source_kind, source_ref,
                        origin, quality, usage, role, trust, quarantine, valid_from, recorded_at, status, hash)
       VALUES ('note_1', 'notes:1', 'note', ?, 1, 1, 'note', 'f:notes.md#L3', 'authored', 'A', 'brief+dataset', 'user', 'T2', 0, ?, ?, 'active', 'h_note_1')`,
      '当出站网络请求被阻断时，通过 ClashVerge 的本地控制接口调整系统代理设置，禁止模拟点击。',
      NOW - 5000,
      NOW - 5000,
    )
    db.run(
      `INSERT INTO fact(id, subject, predicate, object, polarity, confidence, source_kind, source_ref,
                        origin, quality, usage, role, trust, quarantine, valid_from, recorded_at, status, hash)
       VALUES ('obs_1', '项目', 'failed_with', ?, 1, 0.9, 'user_assert', 's:sess:1', 'observed', 'B', 'brief+dataset', 'user', 'T0', 0, ?, ?, 'active', 'h_obs_1')`,
      '会话里自动提取的观察：编译报错出现在 build/12，需要先清理缓存再重跑完整构建并记录失败日志。',
      NOW - 4000,
      NOW - 4000,
    )
  })
}

export const suites = {
  async 't10.1'(t) {
    await t.test('isImportedIndexRow: stack subject or import-stack provenance', () => {
      t.eq(isImportedIndexRow({ subject: 'stack:1', source_ref: 'f:x.md#L1' }), true, 'stack subject')
      t.eq(isImportedIndexRow({ subject: 'notes:1', source_ref: 'f:import-stack.md#L9' }), true, 'import-stack ref')
      t.eq(isImportedIndexRow({ subject: 'notes:1', source_ref: 'f:notes.md#L3' }), false, 'real note not index')
      t.eq(isImportedIndexRow({ subject: undefined, source_ref: undefined }), false, 'missing fields')
      t.eq(SCHEMA_VERSION, 6, 'schema v6')
    })

    await t.test('backfillQuality: force 503 index rows C/reference, keep notes A', () => {
      const { db } = t.db('migrate-t10')
      seed(db)
      const before = db.all('SELECT quality, usage, COUNT(*) AS n FROM fact GROUP BY quality, usage ORDER BY quality')
      t.eq(before.find((row) => row.quality === 'C'), undefined, 'no C before backfill')
      const report = backfillQuality(db)
      t.eq(report.scanned, COUNT + 2, 'scanned every fact')
      t.eq(report.forcedIndex, COUNT, 'all 503 index rows forced')
      t.eq(report.byQuality.A, 1, 'note stays A')
      t.eq(report.byQuality.B, 1, 'observed stays B')
      t.eq(report.byQuality.C, COUNT, 'index rows are C')
      t.eq(report.byUsage.reference, COUNT, 'index rows are reference')
      t.eq(report.byUsage['brief+dataset'], 2, 'A/B rows retain dataset usage')
      const indexRows = db.all("SELECT quality, usage FROM fact WHERE subject LIKE 'stack:%'")
      t.eq(indexRows.length, COUNT, 'no index row deleted')
      t.ok(indexRows.every((row) => row.quality === 'C' && row.usage === 'reference'), 'all C/reference')
      t.eq(db.get("SELECT quality FROM fact WHERE id = 'note_1'").quality, 'A', 'note untouched')
      t.eq(db.get("SELECT role FROM fact WHERE id = 'obs_1'").role, 'user', 'role filled')

      const second = backfillQuality(db)
      t.eq(second.forcedIndex, 0, 'second run forces nothing')
      t.eq(second.reclassified, 0, 'second run reclassifies nothing')
      t.eq(second.unchanged, COUNT + 2, 'second run is a no-op')
      db.close()
    })

    await t.test('index rows remain searchable after the backfill', () => {
      const { db } = t.db('migrate-search')
      seed(db)
      backfillQuality(db)
      const row = db.get("SELECT * FROM fact WHERE id = 'stack_007'")
      indexFact(db, {
        id: row.id,
        subject: row.subject,
        predicate: row.predicate,
        object: row.object,
        seg: `${row.subject} ${row.predicate} ${row.object}`,
      })
      const hits = db.all("SELECT rowid FROM fts_fact_raw WHERE fts_fact_raw MATCH ?", '"观察清单"')
      t.ok(hits.length > 0, 'C rows stay in the full-text index')
      const recallable = db.get(
        "SELECT id FROM fact WHERE id = 'stack_007' AND status = 'active' AND quality = 'C'",
      )
      t.ok(recallable, 'C row is still a live retrievable fact')
      db.close()
    })

    await t.test('CLI: dry-run writes nothing; real run reports 503 → all C', () => {
      const dir = t.tmp('migrate-cli')
      const path = join(dir, 'flywheel.db')
      const db = openDb(path)
      seed(db)
      db.close()
      const args = ['scripts/migrate-quality.mjs', '--db', path, '--json']
      const dry = spawnSync(process.execPath, [...args, '--dry-run'], { cwd: process.cwd(), encoding: 'utf8' })
      t.eq(dry.status, 3, 'dry run audits: 503 non-C is an exit-3 finding')
      const dryReport = JSON.parse(dry.stdout)
      t.eq(dryReport.dry_run, true, 'dry run flag')
      t.eq(dryReport.stack_rows, COUNT, '503 stack rows')
      t.eq(dryReport.stack_non_c, COUNT, 'all 503 still non-C in dry run')
      t.eq(dryReport.forcedIndex, COUNT, 'would force 503')
      const still = openDb(path)
      t.eq(still.get("SELECT COUNT(*) AS n FROM fact WHERE subject LIKE 'stack:%' AND quality = 'B'").n, COUNT, 'dry run wrote nothing')
      still.close()

      const real = spawnSync(process.execPath, args, { cwd: process.cwd(), encoding: 'utf8' })
      t.eq(real.status, 0, real.stderr)
      const report = JSON.parse(real.stdout)
      t.eq(report.dry_run, false, 'real run flag')
      t.eq(report.user_version, 6, 'schema v6')
      t.eq(report.stack_rows, COUNT, '503 stack rows still present')
      t.eq(report.stack_non_c, 0, 'none remain non-C')
      t.eq(report.forcedIndex, COUNT, 'forced 503')

      const second = spawnSync(process.execPath, args, { cwd: process.cwd(), encoding: 'utf8' })
      t.eq(second.status, 0, second.stderr)
      const again = JSON.parse(second.stdout)
      t.eq(again.forcedIndex, 0, 'second CLI run forces nothing')
      t.eq(again.stack_non_c, 0, 'still all C')
      const check = openDb(path)
      t.eq(check.get("SELECT COUNT(*) AS n FROM fact WHERE subject LIKE 'stack:%'").n, COUNT, 'no deletion')
      t.eq(check.get("SELECT COUNT(*) AS n FROM fact WHERE subject LIKE 'stack:%' AND usage = 'reference'").n, COUNT, 'all reference')
      check.close()
    })
  },
}
