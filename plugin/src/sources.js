/**
 * T9.5 — docs sources: index headings / bullet entries as *authored* facts.
 *
 * The Markdown files stay the truth; this module only projects them into
 * `fact` (zero model calls, zero network). Every row it writes is
 * `source_kind='doc'`, `origin='authored'`, `trust='T2'` (derived by
 * `applyDraft` from the source kind) and `domain='source:<name>'`, so the
 * Brief (T9.3, authored only) can read docs while the Dataset labels them.
 *
 * Incremental model (§T9.5 contract):
 *   meta['sources.<name>'] = sourceSignature(files)
 *   - unchanged + !force        → zero writes, `kept` = active rows for the source
 *   - changed                   → per `source_ref` diff: same text is kept,
 *                                 changed/deleted refs are retracted
 *                                 (status='retracted', valid_to=now,
 *                                 retracted_ref=<ref>, FTS unindexed), new
 *                                 refs are inserted through `applyDraft`
 *   - path missing              → every active row for that source is retracted
 *
 * Identity: `subject=docs:<path>:<line>` + `predicate='note'`. Line numbers are
 * part of the subject, so a changed line can never close an unrelated line
 * (applyDraft versions by subject+predicate).
 *
 * Pure of ctx/env: fs + the passed db only.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { applyDraft } from './temporal.js'
import { unindexFact } from './index.js'
import { factId } from './resolve.js'
import { ORIGIN } from './origin.js'
import { classifyQuality, isCompleteSentence, isHeading, usageForTier } from './quality.js'
import { sha256 } from './text.js'

/**
 * T10.4: the default projection is now `paragraphs` — a docs source contributes
 * complete prose paragraphs (quality B), never headings. `headings` and
 * `entries` remain as explicit legacy kinds for callers that want an index.
 */
export const SOURCE_KINDS = Object.freeze(['paragraphs', 'headings', 'entries'])
export const DEFAULT_SOURCE_KIND = 'paragraphs'
export const MIN_PARAGRAPH_CHARS = 40

/** Prefixed meta key that stores one source signature (`sources.<name>`). */
export const SOURCE_META_PREFIX = 'sources.'

/** Directory scans ignore files larger than this (bytes). */
export const MAX_SOURCE_FILE_BYTES = 512 * 1024

/** `fact.object` cap from the contract; also caps the scanned line text. */
export const MAX_SOURCE_OBJECT_CHARS = 1000

const MAX_BODY_CHARS = 4000
const HEADING_PATTERN = /^#{1,6}\s+/
const ENTRY_PATTERN = /^[-*]\s+/
const DOC_EXTENSIONS = ['.md', '.markdown', '.txt']
const SKIPPED_NAMES = new Set(['node_modules', '.git'])

/** Skip directories (and files) that are noise or hold DSH state. */
function skippedName(name) {
  return SKIPPED_NAMES.has(name) || name.startsWith('.dsh-')
}

function isDocFile(name) {
  const lower = name.toLowerCase()
  return DOC_EXTENSIONS.some((extension) => lower.endsWith(extension))
}

function toPosix(path) {
  return String(path).split(sep).join('/')
}

/**
 * Validate/normalize the `sources` config array. Invalid entries are filtered
 * out (never thrown): an entry needs non-empty string `name` and `path`; `kind`
 * falls back to `headings`; duplicate names keep their first definition because
 * they share one `meta['sources.<name>']` signature.
 *
 * @param {unknown} raw
 * @returns {Array<{name: string, path: string, match?: string, kind: 'headings'|'entries'}>}
 */
export function normalizeSources(raw) {
  const items = Array.isArray(raw) ? raw : []
  const out = []
  const seen = new Set()
  for (const item of items) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    const path = typeof item.path === 'string' ? item.path.trim() : ''
    if (name.length === 0 || path.length === 0) continue
    if (seen.has(name)) continue
    seen.add(name)
    const kind = SOURCE_KINDS.includes(item.kind) ? item.kind : DEFAULT_SOURCE_KIND
    const match = typeof item.match === 'string' && item.match.length > 0 ? item.match : undefined
    out.push({ name, path, match, kind })
  }
  return out
}

/** Recursively collect readable docs files under `dir` (sorted, filtered). */
function walkDocs(dir, out) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const entry of entries) {
    if (skippedName(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walkDocs(full, out)
      continue
    }
    if (!entry.isFile() || !isDocFile(entry.name)) continue
    try {
      if (statSync(full).size > MAX_SOURCE_FILE_BYTES) continue
    } catch {
      continue
    }
    out.push(full)
  }
}

function buildPattern(source, kind) {
  if (typeof source?.match === 'string' && source.match.length > 0) return new RegExp(source.match)
  return kind === 'entries' ? ENTRY_PATTERN : HEADING_PATTERN
}

/** Lines that are not prose: bullets, tables, quotes, fences, raw HTML, refs. */
const NON_PROSE = /^\s*(?:>|[-*+]\s|\d+[.)]\s|\||<!--|<|\[.+?\]:)/

function normalizeLine(line) {
  return String(line ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_SOURCE_OBJECT_CHARS)
}

/** The `fact.object` text: the line with its Markdown marker removed. */
function objectText(match) {
  const raw = String(match?.text ?? '')
  const stripped = match?.kind === 'headings' ? raw.replace(HEADING_PATTERN, '') : raw.replace(ENTRY_PATTERN, '')
  return stripped.trim().slice(0, MAX_SOURCE_OBJECT_CHARS)
}

function readSourceText(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
}

/** One file → matches; headings carry their section body, entries do not. */
function collectFileMatches({ file, rel, text, kind, pattern, name }) {
  if (kind === 'paragraphs') {
    return collectParagraphs({ file, rel, text, name })
  }
  const lines = text.split('\n')
  const out = []
  if (kind === 'entries') {
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]
      if (!pattern.test(line)) continue
      out.push({
        file,
        path: rel,
        line: index + 1,
        text: normalizeLine(line),
        body: '',
        kind,
        name,
      })
    }
    return out
  }
  let current = null
  const flush = () => {
    if (current === null) return
    current.body = current.body.join(' ').replace(/\s+/g, ' ').slice(0, MAX_BODY_CHARS)
    out.push(current)
    current = null
  }
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (pattern.test(line)) {
      flush()
      current = {
        file,
        path: rel,
        line: index + 1,
        text: normalizeLine(line),
        body: [],
        kind,
        name,
      }
      continue
    }
    // Section body is searchable context, never the displayed line itself.
    if (current !== null && line.trim().length > 0) current.body.push(line.trim())
  }
  flush()
  return out
}

/**
 * T10.4 — extract prose paragraphs, not headings.
 *
 * Files are split into blocks at Markdown headings (`#`/`##`/…) and each block's
 * body is split into blank-line-separated paragraphs. A paragraph is kept only
 * when it is a complete sentence of at least {@link MIN_PARAGRAPH_CHARS}
 * characters and is not itself heading-shaped; code fences, bullets, tables,
 * quotes and raw HTML are skipped. The reported `line` is the paragraph's first
 * line, so `source_ref=f:<path>#L<n>` points at real text.
 *
 * @returns {Array<{file: string, path: string, line: number, text: string, body: string,
 *   kind: string, name: string}>}
 */
function collectParagraphs({ file, rel, text, name }) {
  const lines = text.split('\n')
  const out = []
  const seen = new Set()
  let paragraph = null
  let fenced = false

  const flush = () => {
    if (paragraph === null) return
    const body = paragraph.parts.join(' ').replace(/\s+/g, ' ').trim()
    const line = paragraph.line
    paragraph = null
    if ([...body].length < MIN_PARAGRAPH_CHARS) return
    if (isHeading(body) || !isCompleteSentence(body)) return
    if (seen.has(body)) return
    seen.add(body)
    out.push({
      file,
      path: rel,
      line,
      text: body.slice(0, MAX_SOURCE_OBJECT_CHARS),
      body: '',
      kind: 'paragraphs',
      name,
    })
  }

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]
    if (/^\s*```/.test(raw)) {
      fenced = !fenced
      flush()
      continue
    }
    if (fenced) continue
    const trimmed = raw.trim()
    if (trimmed.length === 0) {
      flush()
      continue
    }
    if (HEADING_PATTERN.test(raw)) {
      flush()
      continue
    }
    if (NON_PROSE.test(raw)) {
      flush()
      continue
    }
    if (paragraph === null) paragraph = { line: index + 1, parts: [] }
    paragraph.parts.push(trimmed)
  }
  flush()
  return out
}

/**
 * Scan one configured source. `path` may be a file (indexed regardless of its
 * extension) or a directory (recursive `.md/.markdown/.txt`, sorted, skipping
 * `node_modules`/`.git`/`.dsh-*` and files over 512 KiB).
 *
 * `match` (a regex *source* string) overrides the kind's default pattern.
 * A missing path returns `missing: true`; an invalid regex or an unreadable
 * file throws (the caller records that source as failed without touching it).
 *
 * @param {string} cwd
 * @param {{name?: string, path: string, match?: string, kind?: string}} source
 * @returns {{files: string[], matches: Array<{file: string, path: string, line: number,
 *   text: string, body: string, kind: string, name: string}>, missing: boolean}}
 */
export function scanSourceFiles(cwd, source) {
  const root = resolve(cwd)
  const target = resolve(root, String(source?.path ?? ''))
  let info
  try {
    info = statSync(target)
  } catch {
    return { files: [], matches: [], missing: true }
  }

  // An explicit file over the limit is skipped like any oversized docs file.
  if (info.isFile() && info.size > MAX_SOURCE_FILE_BYTES) {
    return { files: [], matches: [], missing: false }
  }
  const kind = SOURCE_KINDS.includes(source?.kind) ? source.kind : DEFAULT_SOURCE_KIND
  const pattern = buildPattern(source, kind)
  const candidates = []
  if (info.isDirectory()) {
    walkDocs(target, candidates)
  } else if (info.isFile()) {
    candidates.push(target)
  } else {
    return { files: [], matches: [], missing: false }
  }

  const files = []
  const matches = []
  for (const file of candidates) {
    const rel = toPosix(relative(root, file))
    const text = readSourceText(file)
    if (text === undefined) {
      // A read error (permissions, race with a delete) is not evidence that the
      // lines were removed: throw so the caller reports this source as failed
      // and leaves its rows untouched instead of retracting them.
      throw new Error(`sources: cannot read ${file}`)
    }
    files.push(file)
    matches.push(...collectFileMatches({ file, rel, text, kind, pattern, name: String(source?.name ?? '') }))
  }
  files.sort()
  return { files, matches, missing: false }
}

function fileSignature(file) {
  try {
    const info = statSync(file)
    return `${file}:${info.size}:${Math.floor(info.mtimeMs)}`
  } catch {
    return `${file}:0:0`
  }
}

function entrySignature(entry) {
  if (typeof entry === 'string') return fileSignature(entry)
  if (entry !== null && typeof entry === 'object') {
    const file = String(entry.path ?? entry.file ?? '')
    if (Number.isFinite(entry.size) && Number.isFinite(entry.mtimeMs)) {
      return `${file}:${entry.size}:${Math.floor(entry.mtimeMs)}`
    }
    return fileSignature(file)
  }
  return ':0:0'
}

/**
 * Stable signature of a scan's file set. Includes size + mtime, so editing a
 * file (or adding/removing one) changes it; touching without content change
 * changes it too, which only costs one no-op diff.
 *
 * @param {Array<string|{path?: string, file?: string, size?: number, mtimeMs?: number}>} files
 * @returns {string} sha256 hex
 */
export function sourceSignature(files) {
  const items = Array.isArray(files) ? files : []
  const parts = items.map(entrySignature).sort()
  return sha256(parts.join('\n'))
}

function sourceRefOf(match) {
  return `f:${match.path}#L${match.line}`
}

function subjectOf(match) {
  return `docs:${match.path}:${match.line}`
}

/** Retract one row and remove it from both FTS indexes. */
function retractRow(db, row, now) {
  db.run(
    `UPDATE fact
        SET status = 'retracted', valid_to = ?, retracted_ref = ?
      WHERE id = ? AND status = 'active'`,
    now,
    String(row.source_ref ?? ''),
    row.id,
  )
  unindexFact(db, row.id)
}

function activeRowsFor(db, name) {
  return db.all(
    `SELECT id, source_ref, object FROM fact
      WHERE source_kind = 'doc' AND domain = ? AND status = 'active' AND valid_to IS NULL
      ORDER BY source_ref`,
    `source:${name}`,
  )
}

/**
 * Insert one entry through applyDraft (which also writes FTS + entity edges).
 * `fact.id` includes object/valid_from, so a *retracted* older copy of the same
 * line can collide when a file edit restores identical content with an
 * identical mtime; in that case the insert is retried with `now + 1` so the
 * line becomes active again instead of silently vanishing.
 *
 * @returns {'created'|'kept'} whether a new active row was written.
 */
function writeEntry(db, draft, now) {
  const existing = db.get('SELECT status, object FROM fact WHERE id = ?', factId(draft))
  if (existing !== undefined && existing.status === 'active' && existing.object === draft.object) {
    return 'kept'
  }
  const attempt = existing === undefined
    ? draft
    : { ...draft, valid_from: Math.max(Number(draft.valid_from), Number(now)) + 1 }
  const result = applyDraft(db, attempt, { now })
  return result.created > 0 ? 'created' : 'kept'
}

function emptySummary(name, signature, extra = {}) {
  return { name, files: 0, added: 0, kept: 0, retracted: 0, signature, ...extra }
}

/**
 * Incrementally sync every configured docs source into `fact`.
 *
 * One failed source never blocks the others: exceptions (invalid `match`
 * regex, unreadable target, …) are recorded in `missing` and the database rows
 * for that source are left untouched. A *missing path* is different — it is
 * authoritative evidence that the docs are gone, so its active rows are
 * retracted.
 *
 * @param {import('./db.js').Db} db
 * @param {string} cwd
 * @param {unknown} sources raw config array (validated by normalizeSources)
 * @param {{now?: number, force?: boolean}} [options]
 * @returns {{sources: Array<{name: string, files: number, added: number, kept: number,
 *   retracted: number, signature: string, missing?: boolean, error?: string}>,
 *   added: number, kept: number, retracted: number, missing: string[]}}
 */
export function syncSources(db, cwd, sources, { now = Date.now(), force = false } = {}) {
  const normalized = normalizeSources(sources)
  const summary = { sources: [], added: 0, kept: 0, retracted: 0, missing: [] }
  if (normalized.length === 0) return summary
  const mtimes = new Map()

  /** `valid_from` = the file's mtime (world time), falling back to `now`. */
  const validFromOf = (file) => {
    if (!mtimes.has(file)) {
      let mtime = now
      try {
        mtime = Math.floor(statSync(file).mtimeMs)
      } catch {
        /* fall back to now */
      }
      mtimes.set(file, mtime)
    }
    return mtimes.get(file)
  }

  db.tx(() => {
    for (const source of normalized) {
      const metaKey = `${SOURCE_META_PREFIX}${source.name}`
      try {
        const scan = scanSourceFiles(cwd, source)
        const signature = sourceSignature(scan.files)
        const previous = activeRowsFor(db, source.name)

        if (scan.missing) {
          for (const row of previous) retractRow(db, row, now)
          db.setMeta(metaKey, signature)
          summary.retracted += previous.length
          summary.missing.push(source.name)
          summary.sources.push(emptySummary(source.name, signature, {
            retracted: previous.length,
            missing: true,
          }))
          continue
        }

        if (!force && db.meta(metaKey) === signature) {
          summary.kept += previous.length
          summary.sources.push(emptySummary(source.name, signature, { kept: previous.length }))
          continue
        }

        const oldByRef = new Map(previous.map((row) => [String(row.source_ref), row]))
        const seenRefs = new Set()
        let added = 0
        let kept = 0
        let retracted = 0

        for (const match of scan.matches) {
          const object = objectText(match)
          if (object.length === 0) continue
          const sourceRef = sourceRefOf(match)
          if (seenRefs.has(sourceRef)) continue
          seenRefs.add(sourceRef)

          const old = oldByRef.get(sourceRef)
          if (old !== undefined && String(old.object) === object) {
            kept += 1
            continue
          }
          if (old !== undefined) {
            retractRow(db, old, now)
            retracted += 1
          }
          // T10.4: a prose paragraph is B by construction; explicit legacy
          // index kinds (headings/entries) are classifier-decided and usually
          // C (Reference). The Brief/Dataset gates then read `quality`.
          const classified = classifyQuality(object, {
            source_kind: 'doc',
            source_ref: sourceRef,
            valid_from: validFromOf(match.file),
          })
          const quality = match.kind === 'paragraphs' ? 'B' : classified.tier
          const draft = {
            subject: subjectOf(match),
            predicate: 'note',
            object,
            source_kind: 'doc',
            source_ref: sourceRef,
            origin: ORIGIN.AUTHORED,
            quality,
            usage: usageForTier(quality),
            role: 'user',
            domain: `source:${source.name}`,
            confidence: 0.8,
            valid_from: validFromOf(match.file),
          }
          if (writeEntry(db, draft, now) === 'created') added += 1
          else kept += 1
        }

        // Rows whose line disappeared from the source are retracted too.
        for (const [sourceRef, row] of oldByRef) {
          if (seenRefs.has(sourceRef)) continue
          retractRow(db, row, now)
          retracted += 1
        }

        db.setMeta(metaKey, signature)
        summary.added += added
        summary.kept += kept
        summary.retracted += retracted
        summary.sources.push({
          name: source.name,
          files: scan.files.length,
          added,
          kept,
          retracted,
          signature,
        })
      } catch (error) {
        summary.missing.push(source.name)
        summary.sources.push(emptySummary(source.name, String(db.meta(metaKey) ?? ''), {
          missing: true,
          error: String(error?.message ?? error),
        }))
      }
    }
  })
  return summary
}
