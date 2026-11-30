#!/usr/bin/env node
/**
 * T10.4 — re-runnable quality migration / audit.
 *
 * `node scripts/migrate-quality.mjs [--db <flywheel.db>] [--dry-run] [--json]`
 *
 * The schema migration v5 already classifies every row once. This script is the
 * operator-facing audit: it re-runs the same deterministic backfill, forces the
 * 503 dsh-stack index rows to C/reference (they stay searchable), reports the
 * tier/usage distribution and the per-row changes, and does not write anything
 * with `--dry-run`. Idempotent: a second real run reports zero updates.
 */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { openDb } from '../plugin/src/db.js'
import { backfillQuality, isImportedIndexRow } from '../plugin/src/migrations.js'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')

export function parseArgs(argv) {
  const args = { dryRun: argv.includes('--dry-run'), json: argv.includes('--json') }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--db') args.db = argv[++index]
    else if (arg === '--dry-run' || arg === '--json') continue
    else if (arg === '--help' || arg === '-h') args.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return args
}

const USAGE = `usage: node scripts/migrate-quality.mjs [--db <flywheel.db>] [--dry-run] [--json]`

function main(argv) {
  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    console.error(`${error.message}\n\n${USAGE}`)
    return 2
  }
  if (args.help) {
    console.log(USAGE)
    return 0
  }
  const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const target = args.db === undefined ? join(dshHome, '.dsh-flywheel', 'flywheel.db') : resolve(args.db)
  if (!existsSync(target)) {
    console.error(`migrate-quality: database not found: ${target}`)
    return 1
  }
  const db = openDb(target)
  try {
    const report = backfillQuality(db, { dryRun: args.dryRun })
    const stackRows = Number(db.get("SELECT COUNT(*) AS n FROM fact WHERE subject LIKE 'stack:%' OR source_ref LIKE '%import-stack.md%'")?.n ?? 0)
    const stackNotC = Number(db.get("SELECT COUNT(*) AS n FROM fact WHERE (subject LIKE 'stack:%' OR source_ref LIKE '%import-stack.md%') AND quality <> 'C'")?.n ?? 0)
    const summary = {
      db: target,
      user_version: db.userVersion(),
      dry_run: args.dryRun,
      stack_rows: stackRows,
      stack_non_c: stackNotC,
      ...report,
    }
    if (args.json) {
      console.log(JSON.stringify(summary, null, 2))
    } else {
      console.log(`migrate-quality${args.dryRun ? ' (dry run)' : ''}: schema v${summary.user_version}, scanned ${report.scanned}`)
      console.log(`  forced index rows C/reference: ${report.forcedIndex}  reclassified: ${report.reclassified}  unchanged: ${report.unchanged}`)
      console.log(`  by quality: ${JSON.stringify(report.byQuality)}`)
      console.log(`  by usage:   ${JSON.stringify(report.byUsage)}`)
      console.log(`  stack rows: ${stackRows} (non-C: ${stackNotC})`)
      if (args.dryRun) console.log('  (dry run: nothing written)')
    }
    return stackNotC === 0 ? 0 : 3
  } finally {
    db.close()
  }
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) process.exitCode = main(process.argv.slice(2))
