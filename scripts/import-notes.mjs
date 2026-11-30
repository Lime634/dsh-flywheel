#!/usr/bin/env node
/**
 * T10.2 — import `notes.md` experience entries as quality=A facts.
 *
 * The migrated dsh-stack index (503 rows) is a table of contents, not knowledge;
 * `notes.md` is where the real experience lives. Each line of the form
 *
 *   - [YYYY-MM-DD] <sentence>
 *
 * becomes one `source_kind='note'`, `origin='authored'`, `quality='A'`,
 * `usage='brief+dataset'` fact, so it enters the Brief and the Dataset instead
 * of the Reference projection. Provenance is `f:<notes.md>#L<n>` and the date is
 * parsed from the bracket, never invented.
 *
 * Idempotent by content hash: `fact.id` is derived from subject/predicate/
 * object/valid_from, and `applyDraft` versions instead of duplicating, so a
 * second run imports 0 rows. `--dry-run` parses and reports without writing.
 *
 *   node scripts/import-notes.mjs [--notes <notes.md>] [--to <flywheel.db>]
 *                                 [--dry-run] [--json]
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { openDb } from '../plugin/src/db.js'
import { applyDraft } from '../plugin/src/temporal.js'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')

export const NOTE_LINE = /^\s*-\s*\[(\d{4})-(\d{2})-(\d{2})\]\s+(.+?)\s*$/
export const NOTE_SOURCE_KIND = 'note'
export const NOTE_QUALITY = 'A'

/** Default notes.md: the dsh-stack data dir, then the workspace copy. */
export function findNotesFile(cwd = process.cwd(), dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')) {
  const candidates = [
    join(dshHome, '.dsh-stack', 'notes.md'),
    join(cwd, 'dsh-workspace', '.dsh-stack', 'notes.md'),
    join(cwd, '.dsh-stack', 'notes.md'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/** Parse `- [date] text` lines; malformed dates are skipped, not guessed. */
export function parseNotes(text) {
  const lines = String(text ?? '').split('\n')
  const notes = []
  for (let index = 0; index < lines.length; index += 1) {
    const match = NOTE_LINE.exec(lines[index])
    if (match === null) continue
    const [, year, month, day, body] = match
    const y = Number(year)
    const m = Number(month)
    const d = Number(day)
    const validFrom = Date.UTC(y, m - 1, d)
    // Date.UTC normalises 2026-13-40; reject anything that does not round-trip.
    const roundTrip = new Date(validFrom)
    if (
      !Number.isFinite(validFrom) ||
      roundTrip.getUTCFullYear() !== y ||
      roundTrip.getUTCMonth() !== m - 1 ||
      roundTrip.getUTCDate() !== d
    ) {
      continue
    }
    const note = body.replace(/\s+/g, ' ').trim()
    if (note.length === 0) continue
    notes.push({
      line: index + 1,
      date: `${year}-${month}-${day}`,
      validFrom,
      text: note,
    })
  }
  return notes
}

/** Path shown in `source_ref`: repo/cwd-relative when possible, else absolute. */
function displayPath(path, cwd) {
  try {
    const rel = relative(resolve(cwd), resolve(path))
    return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel) ? rel.split('\\').join('/') : resolve(path)
  } catch {
    return resolve(path)
  }
}

/**
 * Import every parsed note into the database.
 *
 * @param {{db: any, notesPath: string, cwd?: string, now?: number, dryRun?: boolean}} options
 * @returns {{notesPath: string, parsed: number, imported: number, skipped: number,
 *   byQuality: Record<string, number>, factsBefore: number, factsAfter: number, dryRun: boolean}}
 */
export function importNotes({ db, notesPath, cwd = process.cwd(), now = Date.now(), dryRun = false }) {
  const text = readFileSync(notesPath, 'utf8')
  const notes = parseNotes(text)
  const shown = displayPath(notesPath, cwd)
  const before = Number(db.get('SELECT COUNT(*) AS n FROM fact')?.n ?? 0)
  const report = {
    notesPath,
    parsed: notes.length,
    imported: 0,
    skipped: 0,
    byQuality: {},
    factsBefore: before,
    factsAfter: before,
    dryRun,
  }
  if (dryRun) return report

  db.tx(() => {
    for (const note of notes) {
      const draft = {
        // Content-addressed subject: idempotent across cwd, path and line shifts.
        subject: `notes:${createHash('sha256').update(note.text).digest('hex').slice(0, 16)}`,
        predicate: 'note',
        object: note.text,
        polarity: 1,
        confidence: 1,
        source_kind: NOTE_SOURCE_KIND,
        origin: 'authored',
        quality: NOTE_QUALITY,
        usage: 'brief+dataset',
        role: 'user',
        source_ref: `f:${shown}#L${note.line}`,
        // A note dated today is valid from today, not from 08:00 UTC (UTC midnight
        // can be in the future for UTC+8 users); clamp future dates to now.
        valid_from: Math.min(note.validFrom, now),
      }
      const result = applyDraft(db, draft, { now })
      if (result.created > 0) {
        report.imported += 1
        report.byQuality[NOTE_QUALITY] = (report.byQuality[NOTE_QUALITY] ?? 0) + 1
      } else {
        report.skipped += 1
      }
    }
    db.setMeta('notes_import_at', now)
    db.setMeta('notes_import_source', shown)
    db.setMeta('notes_import_count', notes.length)
  })
  report.factsAfter = Number(db.get('SELECT COUNT(*) AS n FROM fact')?.n ?? 0)
  return report
}

export function parseArgs(argv) {
  const args = { dryRun: argv.includes('--dry-run'), json: argv.includes('--json') }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--notes') args.notes = argv[++index]
    else if (arg === '--to') args.to = argv[++index]
    else if (arg === '--dry-run' || arg === '--json') continue
    else if (arg === '--help' || arg === '-h') args.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return args
}

const USAGE = `usage: node scripts/import-notes.mjs [--notes <notes.md>] [--to <flywheel.db>] [--dry-run] [--json]`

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
  const notesPath = args.notes === undefined ? findNotesFile() : resolve(args.notes)
  if (notesPath === undefined || !existsSync(notesPath)) {
    console.error('import-notes: notes.md not found; pass --notes <path>')
    return 1
  }
  const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const target = args.to === undefined ? join(dshHome, '.dsh-flywheel', 'flywheel.db') : resolve(args.to)
  const db = openDb(target)
  try {
    const report = importNotes({ db, notesPath, now: Date.now(), dryRun: args.dryRun })
    if (args.json) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      console.log(`import-notes: ${report.parsed} note(s) from ${notesPath}`)
      console.log(`  imported=${report.imported} skipped=${report.skipped} quality=${JSON.stringify(report.byQuality)}`)
      console.log(`  facts ${report.factsBefore} → ${report.factsAfter}; provenance f:${displayPath(notesPath, process.cwd())}#L<n>`)
      if (report.dryRun) console.log('  (dry run: nothing written)')
    }
    return 0
  } finally {
    db.close()
  }
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) process.exitCode = main(process.argv.slice(2))
