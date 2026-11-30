/**
 * SQLite boundary — the only module that opens a database (ARCHITECTURE §4.1).
 *
 * - WAL + synchronous=NORMAL + busy_timeout + foreign_keys (§5.2)
 * - one serialized writer: callers share `tx()` which issues BEGIN IMMEDIATE
 * - derived data (fts/facts) rebuilds from raw pointers (§7.4, A2)
 * - a corrupt database never blocks the agent: open failure raises a typed
 *   error and the caller degrades to no-op (§14.2)
 */

import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { FlywheelError } from './errors.js'
import { migrate, SCHEMA_VERSION } from './migrations.js'
import { segmentText } from './text.js'

const DEFAULT_PAGE_SIZE = 4096

export class Db {
  constructor(path, raw, { readOnly = false } = {}) {
    this.path = path
    this.raw = raw
    this.readOnly = readOnly
    this.depth = 0
    this.statements = new Map()
    this.closed = false
  }

  get sqliteVersion() {
    return this.get('SELECT sqlite_version() AS v')?.v
  }

  exec(sql) {
    this.raw.exec(sql)
    return this
  }

  prepare(sql) {
    let statement = this.statements.get(sql)
    if (statement === undefined) {
      statement = this.raw.prepare(sql)
      this.statements.set(sql, statement)
    }
    return statement
  }

  run(sql, ...params) {
    return this.prepare(sql).run(...params)
  }

  get(sql, ...params) {
    return this.prepare(sql).get(...params)
  }

  all(sql, ...params) {
    return this.prepare(sql).all(...params)
  }

  /** BEGIN IMMEDIATE transaction; nested calls join the outer transaction. */
  tx(fn) {
    if (this.readOnly) throw new FlywheelError('database is read-only', { code: 'db_readonly' })
    if (this.depth > 0) {
      this.depth += 1
      try {
        return fn()
      } finally {
        this.depth -= 1
      }
    }
    this.raw.exec('BEGIN IMMEDIATE')
    this.depth = 1
    try {
      const result = fn()
      if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
        throw new FlywheelError('db.tx() callback must be synchronous (no await inside a transaction)', {
          code: 'tx_async',
        })
      }
      this.raw.exec('COMMIT')
      return result
    } catch (error) {
      try {
        this.raw.exec('ROLLBACK')
      } catch {
        /* the connection may already be unusable; the original error wins */
      }
      throw error
    } finally {
      this.depth = 0
    }
  }

  pragma(name, value) {
    if (value === undefined) {
      const row = this.raw.prepare(`PRAGMA ${name}`).get()
      return row === undefined ? undefined : Object.values(row)[0]
    }
    this.raw.exec(`PRAGMA ${name}=${value}`)
    return value
  }

  userVersion() {
    return Number(this.pragma('user_version') ?? 0)
  }

  setUserVersion(version) {
    this.raw.exec(`PRAGMA user_version=${Number(version)}`)
  }

  hasTable(name) {
    return this.get("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?", name) !== undefined
  }

  hasColumn(table, column) {
    return this.all(`PRAGMA table_info(${table})`).some((row) => row.name === column)
  }

  integrityCheck(mode = 'quick') {
    const rows = this.all(`PRAGMA ${mode === 'quick' ? 'quick_check' : 'integrity_check'}`)
    const messages = rows.map((row) => Object.values(row)[0]).filter((value) => value !== 'ok')
    return { ok: messages.length === 0, messages }
  }

  /** Online backup of the single file (ARCHITECTURE §7.4). */
  vacuumInto(target) {
    const file = resolve(target)
    mkdirSync(dirname(file), { recursive: true })
    if (existsSync(file)) throw new FlywheelError(`backup target already exists: ${file}`, { code: 'backup_exists' })
    this.raw.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`)
    return file
  }

  /** Rebuild a derived layer from raw pointers. */
  rebuild(which = 'all') {
    if (which === 'fts' || which === 'all') {
      if (this.readOnly) throw new FlywheelError('database is read-only', { code: 'db_readonly' })
      this.tx(() => {
        this.exec('DELETE FROM fts_fact_seg')
        this.exec('DELETE FROM fts_fact_raw')
        this.exec('DELETE FROM fts_utt_seg')
        this.exec('DELETE FROM fts_utt_raw')
        for (const row of this.all('SELECT id, subject, predicate, object, seg FROM fact')) {
          const raw = `${row.subject} ${row.predicate} ${row.object}`
          const seg = row.seg && row.seg.length > 0 ? row.seg : segmentText(raw)
          this.run('INSERT INTO fts_fact_seg(fact_id, seg) VALUES (?, ?)', row.id, seg)
          this.run('INSERT INTO fts_fact_raw(fact_id, text) VALUES (?, ?)', row.id, raw)
        }
        for (const row of this.all('SELECT id, text, seg FROM utterance')) {
          const seg = row.seg && row.seg.length > 0 ? row.seg : segmentText(row.text)
          this.run('INSERT INTO fts_utt_seg(utterance_id, seg) VALUES (?, ?)', row.id, seg)
          this.run('INSERT INTO fts_utt_raw(utterance_id, text) VALUES (?, ?)', row.id, row.text)
        }
      })
    }
    if (which === 'facts' || which === 'all') {
      this.tx(() => {
        this.exec("DELETE FROM meta WHERE key LIKE 'df.%'")
        const rows = this.all('SELECT seg FROM fact')
        const df = new Map()
        let total = 0
        for (const row of rows) {
          total += 1
          for (const token of new Set(String(row.seg ?? '').split(' ').filter(Boolean))) {
            df.set(token, (df.get(token) ?? 0) + 1)
          }
        }
        for (const [token, count] of df) {
          this.run("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", `df.${token}`, String(count))
        }
        this.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('df.total', ?)", String(total))
      })
    }
    return this
  }

  stats() {
    const tables = ['raw_event_ref', 'observation', 'utterance', 'entity', 'fact', 'episode', 'procedure', 'profile_slot', 'recall_log', 'curation_job']
    const counts = {}
    for (const table of tables) {
      try {
        counts[table] = Number(this.get(`SELECT COUNT(*) AS n FROM ${table}`)?.n ?? 0)
      } catch {
        counts[table] = -1
      }
    }
    let sizeBytes = 0
    try {
      sizeBytes = statSync(this.path).size
    } catch {
      sizeBytes = 0
    }
    let pageCount = 0
    let pageSize = DEFAULT_PAGE_SIZE
    try {
      pageCount = Number(this.pragma('page_count') ?? 0)
      pageSize = Number(this.pragma('page_size') ?? DEFAULT_PAGE_SIZE)
    } catch {
      /* in-memory databases report nothing useful */
    }
    return {
      path: this.path,
      sizeBytes,
      pageCount,
      pageSize,
      effectiveSize: pageCount * pageSize,
      userVersion: this.safeUserVersion(),
      counts,
      lastCuratedAt: this.meta('last_curated_at'),
      lastNormalizedSeq: this.meta('last_normalized_seq'),
    }
  }

  safeUserVersion() {
    try {
      return this.userVersion()
    } catch {
      return -1
    }
  }

  meta(key) {
    try {
      return this.get('SELECT value FROM meta WHERE key = ?', key)?.value
    } catch {
      return undefined
    }
  }

  setMeta(key, value) {
    this.run('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)', key, String(value))
    return value
  }

  incrMeta(key, delta = 1) {
    const current = Number(this.meta(key) ?? 0)
    const next = current + delta
    this.setMeta(key, next)
    return next
  }

  close() {
    if (this.closed) return
    this.closed = true
    try {
      this.statements.clear()
      this.raw.close()
    } catch {
      /* an already-closed handle is not an error worth surfacing */
    }
  }
}

/**
 * Open (and optionally migrate) a Flywheel database.
 * @param {string} path
 * @param {{migrate?: boolean, readOnly?: boolean}} options
 */
export function openDb(path, { migrate: runMigrations = true, readOnly = false } = {}) {
  const file = resolve(path)
  if (!readOnly) mkdirSync(dirname(file), { recursive: true })
  let raw
  try {
    raw = new DatabaseSync(file, { readOnly })
  } catch (error) {
    throw new FlywheelError(`cannot open database ${file}: ${error.message}`, { code: 'db_open_failed', cause: error })
  }
  const db = new Db(file, raw, { readOnly })
  try {
    if (!readOnly) {
      raw.exec('PRAGMA journal_mode=WAL')
      raw.exec('PRAGMA synchronous=NORMAL')
      raw.exec('PRAGMA busy_timeout=5000')
      raw.exec('PRAGMA foreign_keys=ON')
      raw.exec('PRAGMA temp_store=MEMORY')
      raw.exec('PRAGMA wal_autocheckpoint=1000')
    } else {
      raw.exec('PRAGMA busy_timeout=5000')
    }
    if (runMigrations && !readOnly) db.migrations = migrate(db)
    return db
  } catch (error) {
    db.close()
    if (error instanceof FlywheelError) throw error
    throw new FlywheelError(`database setup failed: ${error.message}`, { code: 'db_setup_failed', cause: error })
  }
}

export { SCHEMA_VERSION }
