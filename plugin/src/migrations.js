/**
 * Versioned migrations (`PRAGMA user_version`) — ARCHITECTURE §5.2, WBS T1.3.
 *
 * Every `up` must be idempotent: a database created by an older build can carry
 * tables without a matching user_version, so re-stamping from 0 must not fail.
 * Migrations run inside one transaction each; a failed migration rolls back and
 * leaves user_version untouched.
 *
 * v5 (T10.1) adds the three-use axis: `fact.quality` / `fact.usage` /
 * `fact.role`. The 503 rows migrated from dsh-stack are *index titles*, so they
 * are forced to C/reference and stay searchable (WBS-T10 §4); every other
 * legacy row is classified with the deterministic rules in `quality.js`.
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FlywheelError } from './errors.js'
import { classifyQuality, evaluateFact, usageForTier } from './quality.js'
import { normalizeRole, roleForSourceKind } from './role.js'

const here = dirname(fileURLToPath(import.meta.url))
export const SCHEMA_SQL_PATH = join(here, 'schema.sql')

export function schemaSql() {
  return readFileSync(SCHEMA_SQL_PATH, 'utf8')
}

export const SCHEMA_VERSION = 6

function hasColumn(db, table, column) {
  const rows = db.all(`PRAGMA table_info(${table})`)
  return rows.some((row) => row.name === column)
}

/**
 * The 503 imported index rows are identified by their import provenance, not by
 * their text: some are long enough to look like prose, but they are still
 * Markdown index lines. `scripts/import-stack.mjs` writes `subject=stack:<...>`
 * and `source_ref=f:<dataDir>/import-stack.md#L<n>`.
 */
export function isImportedIndexRow(row) {
  const subject = String(row?.subject ?? '')
  const ref = String(row?.source_ref ?? '')
  return subject.startsWith('stack:') || /(?:^|[/:])import-stack\.md(?:#L\d+)?$/.test(ref)
}

/**
 * Backfill quality/usage/role for every fact row that still lacks a meaningful
 * tier. Exported so `scripts/migrate-quality.mjs` can re-run it with a dry-run.
 */
export function backfillQuality(db, { dryRun = false } = {}) {
  const rows = db.all(
    'SELECT id, subject, predicate, object, source_kind, source_ref, origin, valid_from, quality, usage, role FROM fact ORDER BY id',
  )
  const report = { scanned: rows.length, forcedIndex: 0, reclassified: 0, unchanged: 0, byQuality: {}, byUsage: {}, updates: [] }
  for (const row of rows) {
    const importedIndex = isImportedIndexRow(row)
    let quality
    let reason
    if (importedIndex) {
      quality = 'C'
      reason = 'imported_index'
    } else if (row.quality === 'A' || row.quality === 'B') {
      // A/B is an explicit curation decision (notes import, prose projection).
      // The audit script must never demote it on a later run.
      quality = row.quality
      reason = 'explicit'
    } else {
      const result = classifyQuality(row.object, {
        source_kind: row.source_kind,
        source_ref: row.source_ref,
        valid_from: row.valid_from,
      })
      quality = result.tier
      reason = result.reason
    }
    const usage = usageForTier(quality)
    const role = normalizeRole(row.role, roleForSourceKind(row.source_kind))
    report.byQuality[quality] = (report.byQuality[quality] ?? 0) + 1
    report.byUsage[usage] = (report.byUsage[usage] ?? 0) + 1
    if (row.quality === quality && row.usage === usage && row.role === role) {
      report.unchanged += 1
      continue
    }
    if (importedIndex) report.forcedIndex += 1
    else report.reclassified += 1
    report.updates.push({ id: row.id, from: row.quality, to: quality, usage, role, reason })
    if (!dryRun) {
      db.run('UPDATE fact SET quality = ?, usage = ?, role = ? WHERE id = ?', quality, usage, role, row.id)
    }
  }
  return report
}

export const migrations = [
  {
    version: 1,
    name: 'core-schema',
    up(db) {
      db.exec(schemaSql())
    },
  },
  {
    version: 2,
    name: 'curation-retry-bookkeeping',
    up(db) {
      if (!hasColumn(db, 'curation_job', 'last_error')) {
        db.exec('ALTER TABLE curation_job ADD COLUMN last_error TEXT')
      }
      if (!hasColumn(db, 'recall_log', 'latency_ms')) {
        db.exec('ALTER TABLE recall_log ADD COLUMN latency_ms INTEGER')
      }
      db.exec(`CREATE TABLE IF NOT EXISTS dead_job(
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload TEXT,
        attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,
        created_at INTEGER NOT NULL)`)
    },
  },
  {
    version: 3,
    name: 'fact-retraction-source',
    up(db) {
      // §5.1: a retraction records *which* claim retracted the fact.
      if (!hasColumn(db, 'fact', 'retracted_ref')) {
        db.exec('ALTER TABLE fact ADD COLUMN retracted_ref TEXT')
      }
      db.exec('CREATE INDEX IF NOT EXISTS fact_retracted_ref ON fact(retracted_ref)')
    },
  },
  {
    version: 4,
    name: 'fact-origin-two-outputs',
    up(db) {
      // §1.5: `origin` separates the Brief (authored, human-written/reviewed)
      // from the Dataset (observed, machine-captured). Default 'observed' is
      // the safe side: a row can only enter the Brief by an explicit authored
      // write or by this migration's backfill.
      if (!hasColumn(db, 'fact', 'origin')) {
        db.exec("ALTER TABLE fact ADD COLUMN origin TEXT NOT NULL DEFAULT 'observed'")
      }
      // Every pre-v4 `doc` fact came from a human surface: the dsh-stack
      // migration (`/stack +` notes) or the docs index (§14.6, T9.5). Those
      // are authored by construction; the 503 imported rows must stay in the
      // Brief after the upgrade, so the backfill is part of the migration.
      db.exec("UPDATE fact SET origin = 'authored' WHERE source_kind = 'doc'")
      db.exec('CREATE INDEX IF NOT EXISTS fact_origin ON fact(origin, status, valid_from)')
    },
  },
  {
    version: 5,
    name: 'fact-quality-three-uses',
    up(db) {
      // T10 §0: one library, three uses. `quality` gates Brief + Dataset,
      // `usage` records which outputs a row may serve, `role` labels the
      // training role and is consumed by the Dataset exporter.
      if (!hasColumn(db, 'fact', 'quality')) {
        db.exec("ALTER TABLE fact ADD COLUMN quality TEXT NOT NULL DEFAULT 'C'")
      }
      if (!hasColumn(db, 'fact', 'usage')) {
        db.exec("ALTER TABLE fact ADD COLUMN usage TEXT NOT NULL DEFAULT 'reference'")
      }
      if (!hasColumn(db, 'fact', 'role')) {
        db.exec('ALTER TABLE fact ADD COLUMN role TEXT')
      }
      db.exec('CREATE INDEX IF NOT EXISTS fact_quality ON fact(quality, status, valid_from)')
      // The 503 imported index titles are C/reference; other legacy rows get the
      // deterministic tier for their text (doc paragraphs → B, observed → B/C).
      backfillQuality(db, { dryRun: false })
    },
  },
  {
    version: 6,
    name: 'fact-quality-provenance-score',
    up(db) {
      if (!hasColumn(db, 'fact', 'quality_score')) {
        db.exec('ALTER TABLE fact ADD COLUMN quality_score REAL NOT NULL DEFAULT 0.5')
      }
      if (!hasColumn(db, 'fact', 'provenance')) {
        db.exec("ALTER TABLE fact ADD COLUMN provenance TEXT NOT NULL DEFAULT 'observed'")
      }
      db.exec('CREATE INDEX IF NOT EXISTS fact_provenance ON fact(provenance, quality_score, status)')
      const rows = db.all(
        'SELECT id, subject, predicate, object, source_kind, source_ref, origin, confidence, quality FROM fact ORDER BY id',
      )
      for (const row of rows) {
        const importedIndex = isImportedIndexRow(row)
        const profile = importedIndex
          ? { tier: 'C', score: 0.2, provenance: 'reference' }
          : evaluateFact(row.object, {
            subject: row.subject,
            source_kind: row.source_kind,
            source_ref: row.source_ref,
            origin: row.origin,
            confidence: Number(row.confidence ?? 0.8),
          })
        db.run(
          'UPDATE fact SET quality = ?, quality_score = ?, provenance = ?, usage = ? WHERE id = ?',
          profile.tier, Math.round(Number(profile.score) * 1000) / 1000, profile.provenance, usageForTier(profile.tier), row.id,
        )
      }
    },
  },
]

/**
 * Apply pending migrations. Returns the from/to versions for logging.
 * @param {import('./db.js').Db} db
 */
export function migrate(db) {
  const from = db.userVersion()
  let current = from
  for (const migration of migrations) {
    if (migration.version <= current) continue
    try {
      db.tx(() => {
        migration.up(db)
        db.setUserVersion(migration.version)
      })
    } catch (error) {
      throw new FlywheelError(`migration ${migration.version} (${migration.name}) failed: ${error.message}`, {
        code: 'migration_failed',
        cause: error,
      })
    }
    current = migration.version
  }
  if (current > SCHEMA_VERSION) {
    throw new FlywheelError(`database schema v${current} is newer than this build (v${SCHEMA_VERSION})`, {
      code: 'schema_too_new',
    })
  }
  return { from, to: current }
}
