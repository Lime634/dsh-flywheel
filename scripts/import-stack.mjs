#!/usr/bin/env node
/**
 * T6.3 — migrate the superseded dsh-stack memory into Flywheel (ARCHITECTURE §14.6).
 *
 * Mapping (per §14.6):
 *   memory row  → fact(subject='stack:<source_path>:<line>', predicate='note',
 *                      object=text, source_kind='doc', confidence=reliability)
 *   playbook    → procedure(trigger, steps)
 *   keys column → merged into `seg`, preserving the old index's recall surface
 *
 * Provenance: every imported row points at one immutable dump file
 * (`<dataDir>/import-stack.md#L<n>`), so A3 holds even when the original repo
 * paths no longer exist.
 *
 * Idempotent: fact ids are derived from the source id, so re-running migrates 0.
 *
 * Usage: node scripts/import-stack.mjs [--db <stack.db>] [--to <flywheel.db>] [--dry-run] [--json]
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { openDb } from '../plugin/src/db.js'
import { indexFact } from '../plugin/src/index.js'
import { segmentText, sha256 } from '../plugin/src/text.js'
import { findStackDb } from './lib-stack.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')

export const STACK_SOURCE_KIND = 'doc'
export const STACK_PREDICATE = 'note'

/**
 * @param {{db: import('../plugin/src/db.js').Db, stackDbPath: string, dataDir: string, now?: number, dryRun?: boolean}} options
 */
export function importStack({ db, stackDbPath, dataDir, now = Date.now(), dryRun = false }) {
  const stack = new DatabaseSync(stackDbPath, { readOnly: true })
  let rows
  try {
    rows = stack.prepare('SELECT * FROM memory WHERE hidden = 0 ORDER BY id').all()
  } finally {
    stack.close()
  }

  const dumpPath = join(dataDir, 'import-stack.md')
  const dumpLines = ['# dsh-stack import snapshot', '']
  const facts = []
  const procedures = []
  const lineById = new Map()

  for (const row of rows) {
    dumpLines.push(`- [${row.kind}] ${String(row.text).replace(/\n/g, ' ')}`)
    lineById.set(row.id, dumpLines.length)
    const seg = `${segmentText(row.text)} ${String(row.keys ?? '')}`.trim()
    const factId = `fs_${sha256(`stack:${row.id}`).slice(0, 20)}`
    facts.push({
      id: factId,
      subject: `stack:${row.source_path}:${row.source_line}`,
      // §1.5/T9.1: migrated stack rows are human-authored.
      origin: 'authored',
      // T10.4: they are Markdown *index* titles, not prose. Keep them searchable
      // as Reference (C/reference) but out of both Brief and Dataset.
      quality: 'C',
      usage: 'reference',
      role: 'user',
      predicate: STACK_PREDICATE,
      object: String(row.text),
      polarity: 1,
      confidence: Number(row.reliability ?? 0.5),
      source_kind: STACK_SOURCE_KIND,
      source_ref: `f:${dumpPath}#L${dumpLines.length}`,
      seg,
      domain: `stack:${row.kind}`,
      trust: 'T2',
      valid_from: Number(row.updated_at || row.source_mtime || now),
      recorded_at: now,
      status: 'active',
      hash: sha256(`${row.text}`),
    })
    if (/触发|playbook|步骤/.test(String(row.text))) {
      procedures.push({
        id: `pr_${sha256(`stack:${row.id}`).slice(0, 20)}`,
        trigger: String(row.text).slice(0, 200),
        steps: String(row.text),
        source_ref: `f:${dumpPath}#L${dumpLines.length}`,
      })
    }
  }

  if (!dryRun) mkdirSync(dirname(dumpPath), { recursive: true })
  const before = db.get("SELECT COUNT(*) AS n FROM fact WHERE domain LIKE 'stack:%'")?.n ?? 0
  const counts = { stackRows: rows.length, imported: 0, skipped: 0, procedures: 0, dumpPath }
  if (!dryRun) {
    writeFileSync(dumpPath, `${dumpLines.join('\n')}\n`, 'utf8')
    db.tx(() => {
      for (const fact of facts) {
        const result = db.run(
          `INSERT OR IGNORE INTO fact(id, subject, predicate, object, polarity, confidence, source_kind, source_ref, origin, quality, usage, role, seg, domain, trust, valid_from, recorded_at, status, hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          fact.id, fact.subject, fact.predicate, fact.object, fact.polarity, fact.confidence,
          fact.source_kind, fact.source_ref, fact.origin, fact.quality, fact.usage, fact.role,
          fact.seg, fact.domain, fact.trust, fact.valid_from,
          fact.recorded_at, fact.status, fact.hash,
        )
        if (result.changes === 1) {
          counts.imported += 1
          indexFact(db, fact)
        } else {
          counts.skipped += 1
        }
      }
      for (const procedure of procedures) {
        const result = db.run(
          'INSERT OR IGNORE INTO procedure(id, trigger, steps, source_ref) VALUES (?, ?, ?, ?)',
          procedure.id, procedure.trigger, procedure.steps, procedure.source_ref,
        )
        counts.procedures += result.changes
      }
      db.setMeta('stack_import_at', now)
      db.setMeta('stack_import_source', stackDbPath)
      db.setMeta('stack_import_rows', rows.length)
    })
  }
  const after = dryRun ? before : db.get("SELECT COUNT(*) AS n FROM fact WHERE domain LIKE 'stack:%'")?.n ?? 0
  return { ...counts, factsBefore: before, factsAfter: after, dryRun }
}

function parseArgs(argv) {
  const args = { json: argv.includes('--json'), dryRun: argv.includes('--dry-run') }
  const dbIndex = argv.indexOf('--db')
  if (dbIndex >= 0) args.stackDb = argv[dbIndex + 1]
  const toIndex = argv.indexOf('--to')
  if (toIndex >= 0) args.to = argv[toIndex + 1]
  return args
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const args = parseArgs(process.argv.slice(2))
  const stackDbPath = args.stackDb ?? findStackDb()?.path
  if (stackDbPath === undefined || !existsSync(stackDbPath)) {
    console.error('import-stack: no readable dsh-stack database; pass --db <path>')
    process.exit(1)
  }
  const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const dataDir = resolve(dshHome, '.dsh-flywheel')
  const target = args.to ?? join(dataDir, 'flywheel.db')
  mkdirSync(dataDir, { recursive: true })
  const db = openDb(target)
  try {
    const result = importStack({ db, stackDbPath, dataDir, dryRun: args.dryRun })
    if (args.json) {
      console.log(JSON.stringify(result, null, 2))
    } else {
      console.log(`import-stack: ${result.stackRows} stack rows from ${stackDbPath}`)
      console.log(`  imported=${result.imported} skipped=${result.skipped} procedures=${result.procedures}`)
      console.log(`  facts ${result.factsBefore} → ${result.factsAfter}; provenance ${result.dumpPath}`)
      if (result.dryRun) console.log('  (dry run: nothing written)')
    }
  } finally {
    db.close()
  }
}
