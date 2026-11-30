/**
 * T6.3 / T6.4 evidence: dsh-stack migration and double-injection detection.
 * Uses the real (read-only) dsh-stack database when present; otherwise the
 * migration assertions run against a synthetic copy of its schema.
 */

import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDb } from '../plugin/src/db.js'
import { checkInvariants } from '../plugin/src/invariants.js'
import { importStack } from '../scripts/import-stack.mjs'
import { findStackDb } from '../scripts/lib-stack.mjs'
import { checkStackConflict } from '../plugin/src/doctor.js'

function syntheticStack(dir) {
  const path = join(dir, 'memory.db')
  const db = new DatabaseSync(path)
  db.exec(`CREATE TABLE memory (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, text TEXT NOT NULL,
    keys TEXT NOT NULL DEFAULT '', source_kind TEXT NOT NULL, source_ref TEXT NOT NULL,
    source_path TEXT NOT NULL, source_line INTEGER NOT NULL, source_mtime INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0, reliability REAL NOT NULL DEFAULT 0.5,
    pinned INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0, hits INTEGER NOT NULL DEFAULT 0)`)
  const insert = db.prepare('INSERT INTO memory(id,kind,text,keys,source_kind,source_ref,source_path,source_line,updated_at,reliability) VALUES (?,?,?,?,?,?,?,?,?,?)')
  insert.run('m1', 'note', '生产数据库只读，禁止直接改表；触发：需要修数据', '生产 数据库 只读 禁止 直接 改表', 'note', 'notes.md:3', '.dsh-stack/notes.md', 3, 1_700_000_000_000, 1)
  insert.run('m2', 'docs', '3. 目录与职责', '目录 职责', 'docs', 'docs/a.md:10', 'docs/a.md', 10, 1_700_000_001_000, 0.8)
  insert.run('m3', 'change', '修复 FTS 中文召回', '修复 FTS 中文 召回', 'change', 'CHANGE.md:1', 'CHANGE.md', 1, 1_700_000_002_000, 0.7)
  insert.run('m4', 'note', '隐藏条目不应迁移', '', 'note', 'notes.md:9', '.dsh-stack/notes.md', 9, 1_700_000_003_000, 1)
  db.prepare('UPDATE memory SET hidden = 1 WHERE id = ?').run('m4')
  db.close()
  return path
}

export const suites = {
  async 't6.3'(t) {
    await t.test('T6.3 import maps rows, preserves provenance, is idempotent', async () => {
      const real = findStackDb()
      const dir = t.tmp('stack-import')
      const stackPath = real?.path ?? syntheticStack(dir)
      const { db, dir: dataDir } = t.db('stack-target')
      const first = importStack({ db, stackDbPath: stackPath, dataDir, now: 1_700_000_100_000 })
      t.gte(first.stackRows, 4, `stack rows: ${first.stackRows}`)
      t.eq(first.imported, first.stackRows, 'every row imported on first run')
      t.eq(first.factsAfter, first.stackRows, 'fact count matches source rows')
      const fact = db.get("SELECT * FROM fact WHERE domain = 'stack:note' LIMIT 1")
      t.eq(fact.source_kind, 'doc', 'source_kind per §14.6')
      t.eq(fact.predicate, 'note', 'predicate per §14.6')
      t.eq(fact.quarantine, 0, 'not quarantined')
      t.includes(fact.source_ref, 'import-stack.md#L', 'provenance points at the dump line')
      const second = importStack({ db, stackDbPath: stackPath, dataDir, now: 1_700_000_200_000 })
      t.eq(second.factsAfter, first.factsAfter, 'second run adds nothing')
      t.eq(second.imported, 0, 'second run imports 0')
      t.ok(checkInvariants(db).ok, `invariants: ${JSON.stringify(checkInvariants(db).violations)}`)
      db.close()
    })

    await t.test('T6.3 hidden stack rows are not migrated', async () => {
      const dir = t.tmp('stack-hidden')
      const stackPath = syntheticStack(dir)
      const { db, dir: dataDir } = t.db('stack-hidden-target')
      const result = importStack({ db, stackDbPath: stackPath, dataDir })
      t.eq(result.stackRows, 3, 'hidden row excluded')
      t.eq(db.get("SELECT COUNT(*) AS n FROM fact WHERE object LIKE '%隐藏条目%'").n, 0, 'hidden text absent')
      db.close()
    })

    await t.test('T6.3 --dry-run writes nothing', async () => {
      const dir = t.tmp('stack-dry')
      const stackPath = syntheticStack(dir)
      const { db, dir: dataDir } = t.db('stack-dry-target')
      const result = importStack({ db, stackDbPath: stackPath, dataDir, dryRun: true })
      t.eq(result.imported, 0, 'dry run imports 0')
      t.eq(db.get('SELECT COUNT(*) AS n FROM fact').n, 0, 'no fact rows written')
      db.close()
    })
  },

  async 't6.4'(t) {
    await t.test('T6.4 stack conflict is detected with and without an enabled stack entry', async () => {
      const home = t.tmp('conflict')
      const { mkdirSync, writeFileSync } = await import('node:fs')
      mkdirSync(join(home, 'profiles', 'web'), { recursive: true })
      const patch = join(home, 'profiles', 'web', 'cordis.patch.yml')
      writeFileSync(patch, "- insert:\n    - id: stack\n      name: '@local/dsh-stack'\n")
      const conflict = checkStackConflict(home, 'web')
      t.ok(conflict.ok, 'report is informational, not a failure')
      t.eq(conflict.conflict, true, 'conflict flagged')

      writeFileSync(patch, "- insert:\n    - id: stack\n      name: '@local/dsh-stack'\n      disabled: true\n")
      const disabled = checkStackConflict(home, 'web')
      t.eq(disabled.conflict, undefined, 'disabled stack is not a conflict')
    })
  },
}
