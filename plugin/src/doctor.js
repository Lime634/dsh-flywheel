/**
 * Startup self-check (ARCHITECTURE 附录 B, WBS T0.1).
 *
 * Five checks, each independently informative:
 *   1. node:sqlite + FTS5 (unicode61 and trigram both buildable)
 *   2. data directory writable and ≥1 GB free
 *   3. DSH session log directory readable
 *   4. dsh-stack mutual-exclusion status (two injecting plugins is a design bug)
 *   5. database opens, passes `quick_check`, and reports live counters
 */

import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, readdirSync, readFileSync, statfsSync, statSync, writeFileSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { openDb } from './db.js'

const GB = 1024 * 1024 * 1024

export function checkSqlite() {
  try {
    const db = new DatabaseSync(':memory:')
    db.exec("CREATE VIRTUAL TABLE t_seg USING fts5(x, tokenize='unicode61')")
    db.exec("CREATE VIRTUAL TABLE t_raw USING fts5(x, tokenize='trigram')")
    db.prepare("INSERT INTO t_seg(x) VALUES ('记忆 飞轮')").run()
    db.prepare("INSERT INTO t_raw(x) VALUES ('linker error')").run()
    const a = db.prepare("SELECT count(*) AS n FROM t_seg WHERE x MATCH '\"记忆\"'").get().n
    const b = db.prepare("SELECT count(*) AS n FROM t_raw WHERE x MATCH '\"linker\"'").get().n
    const version = db.prepare('SELECT sqlite_version() AS v').get().v
    db.close()
    return { name: 'node:sqlite + FTS5', ok: a === 1 && b === 1, detail: `sqlite ${version}, seg+trigram ok` }
  } catch (error) {
    return { name: 'node:sqlite + FTS5', ok: false, detail: `FTS5 unavailable: ${error.message}` }
  }
}

export function checkDisk(dataDir) {
  try {
    mkdirSync(dataDir, { recursive: true })
    const probe = join(dataDir, `.doctor-${process.pid}.tmp`)
    writeFileSync(probe, 'ok')
    unlinkSync(probe)
    const info = statfsSync(dataDir)
    const freeBytes = Number(info.bavail) * Number(info.bsize)
    return {
      name: 'data dir writable + disk',
      ok: freeBytes >= GB,
      detail: `${dataDir} writable, free ${(freeBytes / GB).toFixed(1)} GB`,
      freeBytes,
      dataDir,
    }
  } catch (error) {
    return { name: 'data dir writable + disk', ok: false, detail: `${dataDir}: ${error.message}` }
  }
}

export function checkSessions(dshHome) {
  const dir = join(dshHome, 'sessions')
  try {
    if (!existsSync(dir)) return { name: 'session log readable', ok: false, detail: `${dir} missing` }
    statSync(dir)
    let count = 0
    for (const project of readdirSync(dir, { withFileTypes: true })) {
      if (!project.isDirectory()) continue
      const projectDir = join(dir, project.name)
      for (const session of readdirSync(projectDir, { withFileTypes: true })) {
        if (!session.isDirectory()) continue
        count += 1
      }
    }
    return { name: 'session log readable', ok: true, detail: `${dir} readable, ${count} session dir(s)` }
  } catch (error) {
    return { name: 'session log readable', ok: false, detail: `${dir}: ${error.message}` }
  }
}

/** Detect the superseded dsh-stack plugin being enabled alongside flywheel (§14.6). */
export function checkStackConflict(dshHome, profileName = 'web') {
  const patchFile = join(dshHome, 'profiles', profileName, 'cordis.patch.yml')
  const stackDb = join(homedir(), '.dsh-stack', 'memory.db')
  try {
    if (!existsSync(patchFile)) {
      return { name: 'dsh-stack exclusion', ok: true, detail: `no ${patchFile}; nothing to conflict with` }
    }
    const text = readFileSync(patchFile, 'utf8')
    const enabled = /id:\s*stack\b/.test(text) && !/name:\s*['"]@local\/dsh-stack['"]\s*\n\s*disabled:\s*true/.test(text)
    const hasDb = existsSync(stackDb)
    if (enabled) {
      return {
        name: 'dsh-stack exclusion',
        ok: true,
        detail: `dsh-stack is enabled in profile '${profileName}'${hasDb ? ' (db present)' : ''} → flywheel must run resident=off until migration (§14.6)`,
        conflict: true,
      }
    }
    return { name: 'dsh-stack exclusion', ok: true, detail: 'dsh-stack not enabled' }
  } catch (error) {
    return { name: 'dsh-stack exclusion', ok: false, detail: `${patchFile}: ${error.message}` }
  }
}

export function checkDatabase(dbPath) {
  try {
    const db = openDb(dbPath)
    try {
      const integrity = db.integrityCheck('quick')
      const stats = db.stats()
      return {
        name: 'database',
        ok: integrity.ok,
        detail: integrity.ok
          ? `v${stats.userVersion}, ${(stats.sizeBytes / 1024).toFixed(0)} KB, events=${stats.counts.raw_event_ref}, facts=${stats.counts.fact}, utterances=${stats.counts.utterance}`
          : `integrity: ${integrity.messages.join('; ')}`,
        stats,
      }
    } finally {
      db.close()
    }
  } catch (error) {
    return { name: 'database', ok: false, detail: `cannot open ${dbPath}: ${error.message}` }
  }
}

/**
 * @param {{dbPath: string, dataDir: string, dshHome?: string, profileName?: string}} options
 */
export function runDoctor({ dbPath, dataDir, dshHome, profileName } = {}) {
  const home = dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const dir = dataDir ?? join(home, 'flywheel')
  const checks = [
    checkSqlite(),
    checkDisk(dir),
    checkSessions(home),
    checkStackConflict(home, profileName),
    checkDatabase(dbPath ?? join(dir, 'flywheel.db')),
  ]
  return { ok: checks.every((check) => check.ok), checks, dataDir: dir, dbPath: dbPath ?? join(dir, 'flywheel.db') }
}

/** Render doctor output for `/flywheel doctor` (ASCII, no colour dependency). */
export function formatDoctor(report) {
  const lines = report.checks.map((check, index) => {
    const mark = check.ok ? 'PASS' : 'FAIL'
    return `${index + 1}. [${mark}] ${check.name} — ${check.detail}`
  })
  const failed = report.checks.filter((check) => !check.ok).length
  lines.push(failed === 0 ? '5/5 green' : `${failed} check(s) failed`)
  return lines.join('\n')
}
