/**
 * T9.1 + T9.6 — the `origin` axis and the resident-off default.
 *
 * T9.1: schema v4 adds `fact.origin` (authored|observed). The migration must
 * upgrade a pre-v4 database without losing rows, and the 503 imported stack
 * rows (source_kind='doc') become authored so the Brief keeps them.
 * T9.6: resident injection is off by default, both in config and in the
 * settings row the plugin migrates on open.
 */

import { join } from 'node:path'
import { openDb } from '../plugin/src/db.js'
import { applyDraft } from '../plugin/src/temporal.js'
import { exportJsonl, importJsonl } from '../plugin/src/maintenance.js'
import { DEFAULTS, normalizeConfig, describeConfig } from '../plugin/src/config.js'
import { ORIGINS, normalizeOrigin, originForSourceKind } from '../plugin/src/origin.js'
import { SCHEMA_VERSION } from '../plugin/src/migrations.js'

const NOW = 1_700_000_000_000

function draft(overrides = {}) {
  return {
    subject: '用户',
    predicate: 'prefers',
    object: 'uv 管理 Python 依赖',
    source_kind: 'user_assert',
    source_ref: 's:sess_t9:3',
    valid_from: NOW,
    confidence: 0.9,
    ...overrides,
  }
}

export const suites = {
  async 't9.1'(t) {
    await t.test('origin module: legal values, doc→authored, everything else observed', async () => {
      t.eq(ORIGINS.join(','), 'authored,observed', 'two origins')
      t.eq(originForSourceKind('doc'), 'authored', 'doc facts are authored')
      t.eq(originForSourceKind('user_assert'), 'observed', 'session facts are observed')
      t.eq(originForSourceKind(undefined), 'observed', 'missing source kind → observed')
      t.eq(normalizeOrigin('AUTHORED'), 'authored', 'case insensitive')
      t.eq(normalizeOrigin('bogus'), 'observed', 'unknown → observed')
      t.eq(normalizeOrigin('bogus', 'authored'), 'authored', 'explicit fallback honoured')
    })

    await t.test('fresh database is schema v6 with origin/quality/usage/role', async () => {
      const { db } = t.db('fresh-v5')
      t.eq(db.userVersion(), SCHEMA_VERSION, `user_version = ${SCHEMA_VERSION}`)
      t.eq(SCHEMA_VERSION, 6, 'v6 is the quality-provenance migration')
      const columns = db.all('PRAGMA table_info(fact)').map((row) => row.name)
      for (const column of ['origin', 'quality', 'usage', 'role']) t.ok(columns.includes(column), `fact.${column} exists`)
      const indexes = db.all('PRAGMA index_list(fact)').map((row) => row.name)
      t.ok(indexes.includes('fact_origin'), 'fact_origin index exists')
      t.ok(indexes.includes('fact_quality'), 'fact_quality index exists')
      db.close()
    })

    await t.test('applyDraft: observed by default, authored for notes, explicit wins', async () => {
      const { db } = t.db('apply-draft-origin')
      const observed = applyDraft(db, draft(), { now: NOW })
      const observedRow = db.get('SELECT origin FROM fact WHERE id = ?', observed.factId)
      t.eq(observedRow.origin, 'observed', 'session extraction is observed')

      const note = applyDraft(db, draft({ subject: '手工笔记', predicate: 'note', object: '用 uv', source_kind: 'doc' }), { now: NOW })
      t.eq(db.get('SELECT origin FROM fact WHERE id = ?', note.factId).origin, 'authored', 'doc → authored')

      const explicit = applyDraft(db, draft({ subject: '手工笔记', predicate: 'note', object: '审校过的条目', origin: 'authored' }), { now: NOW })
      t.eq(db.get('SELECT origin FROM fact WHERE id = ?', explicit.factId).origin, 'authored', 'explicit authored honoured')

      const counts = db.all('SELECT origin, COUNT(*) AS n FROM fact GROUP BY origin ORDER BY origin')
      t.eq(counts.length, 2, 'both origins present')
      db.close()
    })

    await t.test('old v3 database upgrades to v5: rows kept, stack rows are C/reference', async () => {
      const dir = t.tmp('upgrade-v3')
      const path = join(dir, 'flywheel.db')
      const first = openDb(path)
      // Simulate a pre-v4/pre-v5 file: drop the indexes + columns, stamp v3.
      first.exec('DROP INDEX IF EXISTS fact_origin')
      first.exec('DROP INDEX IF EXISTS fact_quality')
      for (const column of ['origin', 'quality', 'usage', 'role']) {
        first.exec(`ALTER TABLE fact DROP COLUMN ${column}`)
      }
      first.setUserVersion(3)
      first.run(
        `INSERT INTO fact(id, subject, predicate, object, polarity, confidence, source_kind, source_ref, seg, domain, trust, valid_from, recorded_at, status, hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        'f_old_doc', 'stack:notes.md:1', 'note', '旧库导入的一条经验', 1, 0.8, 'doc', 'f:import-stack.md#L1', '旧库 导入 经验', 'stack:note', 'T2', NOW, NOW, 'active', 'h_old_doc',
      )
      first.run(
        `INSERT INTO fact(id, subject, predicate, object, polarity, confidence, source_kind, source_ref, seg, domain, trust, valid_from, recorded_at, status, hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        'f_old_obs', '项目', 'uses', 'pnpm', 1, 0.9, 'user_assert', 's:sess_old:2', '项目 uses pnpm', null, 'T1', NOW, NOW, 'active', 'h_old_obs',
      )
      const before = first.get('SELECT COUNT(*) AS n FROM fact')
      first.close()

      const upgraded = openDb(path)
      t.eq(upgraded.userVersion(), 6, 'stamped v6')
      t.eq(upgraded.get('SELECT COUNT(*) AS n FROM fact').n, before.n, 'no fact lost')
      const rows = upgraded.all('SELECT id, origin, quality, usage, role, object FROM fact ORDER BY id')
      const doc = rows.find((row) => row.id === 'f_old_doc')
      const obs = rows.find((row) => row.id === 'f_old_obs')
      t.eq(doc.origin, 'authored', 'pre-v4 doc fact becomes authored')
      t.eq(doc.quality, 'C', 'imported stack index row is C')
      t.eq(doc.usage, 'reference', 'imported stack index row is reference')
      t.eq(doc.role, 'user', 'doc role is user')
      t.eq(obs.origin, 'observed', 'session fact stays observed')
      t.eq(obs.role, 'user', 'session fact role inferred')
      t.eq(doc.object, '旧库导入的一条经验', 'content untouched')
      upgraded.close()

      // Re-open: the v4/v5 migrations are idempotent.
      const again = openDb(path)
      t.eq(again.userVersion(), 6, 'still v6')
      t.eq(again.all("SELECT COUNT(*) AS n FROM fact WHERE origin = 'authored'")[0].n, 1, 'no double backfill')
      t.eq(again.all("SELECT COUNT(*) AS n FROM fact WHERE quality = 'C' AND usage = 'reference'")[0].n, 1, 'quality stable')
      again.close()
    })

    await t.test('exportJsonl/importJsonl round trip carries origin; pre-v4 dumps default observed', async () => {
      const { db } = t.db('roundtrip-origin')
      applyDraft(db, draft({ subject: '手工笔记', predicate: 'note', object: 'authored A', source_kind: 'doc' }), { now: NOW })
      applyDraft(db, draft({ object: 'observed B' }), { now: NOW })
      const text = exportJsonl(db)
      const lines = text.trim().split('\n').map((line) => JSON.parse(line))
      const factLines = lines.filter((line) => line.t === 'fact')
      t.eq(factLines.length, 2, 'two facts exported')
      t.ok(factLines.every((line) => line.origin !== undefined), 'every exported fact carries origin')
      t.ok(factLines.every((line) => line.quality !== undefined && line.role !== undefined), 'every exported fact carries quality/role')

      const target = t.db('roundtrip-target').db
      const counts = importJsonl(target, text)
      t.eq(counts.facts, 2, 'both facts imported')
      t.eq(target.all("SELECT COUNT(*) AS n FROM fact WHERE origin = 'authored'")[0].n, 1, 'authored preserved')
      target.close()

      // A pre-v4 dump has no origin key: import must not throw on NOT NULL.
      const legacy = text.split('\n').filter((line) => line.trim().length > 0 && !line.startsWith('{"t":"header"'))
        .map((line) => JSON.parse(line))
        .filter((row) => row.t !== 'header')
      for (const row of legacy) delete row.origin
      const legacyText = legacy.map((row) => JSON.stringify(row)).join('\n')
      const target2 = t.db('roundtrip-legacy').db
      const legacyCounts = importJsonl(target2, legacyText)
      t.eq(legacyCounts.facts, 2, 'legacy dump still imports')
      t.eq(target2.all("SELECT COUNT(*) AS n FROM fact WHERE origin = 'observed'")[0].n, 2, 'legacy rows become observed')
      target2.close()
      db.close()
    })
  },

  async 't9.6'(t) {
    await t.test('config defaults: resident off, inject.resident off', async () => {
      t.eq(DEFAULTS.recall.resident.enabled, false, 'DEFAULTS.recall.resident.enabled = false')
      t.eq(DEFAULTS.inject.resident, false, 'DEFAULTS.inject.resident = false')
      const cfg = normalizeConfig({})
      t.eq(cfg.recall.resident.enabled, false, 'normalized default off')
      t.includes(describeConfig(cfg), 'resident=off', 'status line reports resident=off')
    })

    await t.test('explicit opt-in still works (config is the only switch)', async () => {
      const cfg = normalizeConfig({ recall: { resident: { enabled: true } }, inject: { resident: true } })
      t.eq(cfg.recall.resident.enabled, true, 'explicit true survives normalisation')
      t.includes(describeConfig(cfg), 'resident=200tok', 'status shows the budget')
    })

    await t.test('plugin open migrates settings row to false on a fresh database', async () => {
      const dir = t.tmp('settings-migration')
      const originalHome = process.env.DSH_HOME
      process.env.DSH_HOME = dir
      const { apply } = await import('../plugin/index.js')
      const { stubCtx } = await import('./fixtures.mjs')
      // fixtures.mjs does not export a stub ctx; build the minimal shape here.
      const ctx = {
        logger: { warn() {}, info() {}, error() {} },
        hooks: new Map(),
        disposers: [],
        services: new Map(),
        get(name) {
          return ctx.services.get(name)
        },
        effect(fn) {
          const disposer = fn()
          if (typeof disposer === 'function') ctx.disposers.push(disposer)
        },
        on(event, handler, options) {
          const list = ctx.hooks.get(event) ?? []
          list.push({ handler, options })
          ctx.hooks.set(event, list)
          return () => ctx.hooks.set(event, list.filter((entry) => entry.handler !== handler))
        },
        commands: { register() { return () => {} } },
        tools: { register() { return () => {} } },
      }
      ctx.services.set('workingDirectory', { get: () => join(dir, 'ws') })
      const api = apply(ctx, { root: join(dir, 'data') })
      t.eq(api.db.get("SELECT value FROM meta WHERE key = 'settings.recall.resident.enabled'").value, 'false', 'settings migrated off')
      t.eq(api.cfg.recall.resident.enabled, false, 'runtime config off')
      api.db.close()
      process.env.DSH_HOME = originalHome
    })
  },
}
