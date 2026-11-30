#!/usr/bin/env node
/**
 * WP8 T8.1–T8.2 + T9.7 — reproducible, auditable dataset export (milestone M6 / gate G8).
 *
 *   node train/export.mjs --db <flywheel.db> --out <dir> [--format jsonl]
 *                         [--dry-run] [--seed 7] [--now <ms>]
 *                         [--origin authored|observed|both]
 *
 * Writes `<dir>/train.jsonl`, `<dir>/dev.jsonl`, `<dir>/datasheet.md`,
 * `<dir>/manifest.json`; `--dry-run` computes the same statistics and writes
 * nothing. The export is a *derived view* (axiom A2): the input database is
 * opened read-only and never modified, so re-running on the same inputs always
 * produces byte-identical files (same `--seed` + `--now`).
 *
 * Hard rules from ARCHITECTURE §12.1 (all must hold before a row ships):
 *   A3  every row carries a `source_ref` that resolves against the database
 *       (`refExists`: `s:<session>:<seq>` → raw_event_ref, `f:<path>` → file);
 *       rows without provenance are never exported (manifest.skipped.no_source).
 *   A7  every exported string is scanned with `plugin/src/redact.js`; a hit is
 *       masked, the masked form is re-scanned, and a row that still trips the
 *       scanner is dropped. Final scan of the exported text must be 0 hits.
 *   13-gram overlap with `eval/items/*.jsonl` (query + expected text) must be 0
 *       — a single shared 13-gram means the sample is contaminated and it is
 *       dropped, not merely flagged (GPT-3 convention, appendix D5).
 *   No model-produced text without human/tool verification: utterances from
 *       `assistant`/`system` roles are excluded (manifest.skipped.self_generated);
 *       only `user` and `tool` utterances are exported.
 *
 * Origin (T9.7, ARCHITECTURE §1.5 "two outputs"): every fact carries `origin`.
 *       The Dataset ships *both* `authored` (human-written/reviewed: `/flywheel
 *       note`, docs sources, migrated dsh-stack rows) and `observed` (session
 *       capture), labelling each row, so the training mix is auditable. The
 *       Brief reads authored only. `--origin authored|observed|both` narrows the
 *       export (default `both`); filtering is an explicit caller choice, never a
 *       hidden drop rule, and authored rows are never filtered when `both`.
 *
 * Fixed filter pipeline (order is part of the contract, per-stage counts land
 * in `manifest.filters`):
 *   1. exact duplicate removal   sha256 over normalized text, keeps the oldest
 *                                source_ref (lowest valid_from, then source_ref)
 *   2. near duplicate removal    character 5-gram Jaccard ≥ 0.9 (`dedupe.grams5`)
 *                                with a SimHash-64 Hamming prefilter
 *   3. eval contamination        shared character 13-gram → drop
 *   4. PII / secret rescan       mask → re-scan → drop on residual hits
 *   5. low quality               empty / placeholder / punctuation-only /
 *                                > 4000 chars / unclosed fence / quarantine=1
 *
 * Library use (tests call this directly; no spawn, no writes to the input db):
 *
 *   import { openDb } from '../plugin/src/db.js'
 *   import { exportDataset } from './export.mjs'
 *   const db = openDb(path, { readOnly: true })
 *   const result = exportDataset(db, { out, now: 1700000000000, seed: 7 })
 *   result.manifest.contamination.overlap // → 0
 *
 * `items` may be passed instead of reading the database (an already-collected
 * candidate list); provenance is still checked with `refExists(db, ...)`.
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { openDb } from '../plugin/src/db.js'
import { exactHash, grams5, hamming, simhash64 } from '../plugin/src/dedupe.js'
import { FlywheelError } from '../plugin/src/errors.js'
import { normalize } from '../plugin/src/judge.js'
import { splitOf } from '../plugin/src/split.js'
import { ORIGINS, ORIGIN, normalizeOrigin, originForSourceKind } from '../plugin/src/origin.js'
import {
  QUALITY_TIERS,
  classifyQuality,
  isHeading,
  normalizeQuality,
  usageForTier,
} from '../plugin/src/quality.js'
import { redact } from '../plugin/src/redact.js'
import { refExists, sessionRef } from '../plugin/src/refs.js'
import { DEFAULT_EXPORT_ROLES, normalizeRole, roleForSourceKind } from '../plugin/src/role.js'

const HERE = dirname(fileURLToPath(import.meta.url))

export const REPO_ROOT = resolve(HERE, '..')
export const DEFAULT_EVAL_DIR = join(REPO_ROOT, 'eval', 'items')
export const DATASHEET_TEMPLATE = join(HERE, 'DATASHEET.md')

/** Manifest schema tag — bump when the row shape or filter semantics change. */
export const FORMAT = 'flywheel-dataset/3'
export const GENERATOR_VERSION = 't10.1-1'

/** T10: a Dataset row is a complete sentence, not an index label. */
export const MIN_TEXT_CHARS = 40
export const MAX_QUALITY_DROPS = 10

/** Legal values for the optional `--origin` narrowing filter (T9.7). */
export const ORIGIN_FILTERS = Object.freeze(['authored', 'observed', 'both'])

/** Deterministic split ratio (id-hash bucket) and the contamination unit. */
export { VAL_RATIO, splitOf } from '../plugin/src/split.js'
export const NGRAM = 13
/** WBS-T10 §3.2: 5-shingle Jaccard ≥ 0.8 is the near-duplicate boundary. */
export const NEAR_DUP_THRESHOLD = 0.8
/** SimHash Hamming distance above which a pair is not even compared by Jaccard. */
export const NEAR_DUP_HAMMING = 24
export const MAX_TEXT_CHARS = 4000

/**
 * Filter stages in fixed order (T8.2 pipeline + T10 gates). Quality and role
 * come after the structural/privacy filters so a dropped-because-junk row is
 * never reported as a quota/PII problem; quota is last and only ever removes.
 */
export const STAGES = Object.freeze([
  'exact-dedupe',
  'near-dedupe',
  'eval-13gram',
  'pii-rescan',
  'low-quality',
  'quality-tier',
  'role',
  'quota',
])

/** T10 defaults for the quota stage (both are configurable per call). */
export const DEFAULT_AUTHORED_RATIO = 0.6
export const DEFAULT_DOMAIN_RATIO = 0.4

const PII_OPTIONS = Object.freeze({ pii: true, paths: true, entropy: true })

const PLACEHOLDERS = new Set([
  '', 'todo', 'tbd', 'fixme', 'xxx', 'placeholder', 'loremipsum', 'na', 'n/a', 'null', 'undefined',
  'none', '...', '…', '占位', '待补充', '待定', '无', '空',
])

/** Roles that carry human-authored or tool-verified text (§12.1 self-distillation filter). */
const SELF_GENERATED_ROLES = new Set(['assistant', 'system'])
const EXPORTABLE_ROLES = new Set(DEFAULT_EXPORT_ROLES)

const SOURCE_KIND_BY_ROLE = Object.freeze({
  user: 'user_assert',
  tool: 'tool_output',
  assistant: 'assistant_claim',
  system: 'system',
})

const CONFIDENCE_BY_TRUST = Object.freeze({ T0: 0.9, T1: 0.8, T2: 0.6, T3: 0.4, Q: 0 })

/* ---------------------------------------------------------------- helpers */

export function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

function codeUnitCompare(a, b) {
  if (a === b) return 0
  return a < b ? -1 : 1
}

/** Character n-grams over the judge normalization (letters/digits only). */
export function gramsOf(text, n = NGRAM) {
  const normalized = normalize(text)
  const grams = new Set()
  if (normalized.length < n) return grams
  for (let i = 0; i + n <= normalized.length; i += 1) grams.add(normalized.slice(i, i + n))
  return grams
}

function jaccardSets(left, right) {
  if (left.size === 0 && right.size === 0) return 1
  if (left.size === 0 || right.size === 0) return 0
  let intersection = 0
  const [small, large] = left.size <= right.size ? [left, right] : [right, left]
  for (const gram of small) if (large.has(gram)) intersection += 1
  return intersection / (left.size + right.size - intersection)
}

function clamp01(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return 0
  return Math.min(1, Math.max(0, number))
}

function round3(value) {
  return Math.round(clamp01(value) * 1000) / 1000
}

/** Path shown in the manifest/datasheet: repo-relative when it stays under cwd. */
function displayPath(path) {
  if (typeof path !== 'string' || path.length === 0) return undefined
  try {
    const rel = relative(process.cwd(), path)
    return rel.length === 0 || rel.startsWith('..') ? path : rel
  } catch {
    return path
  }
}

function shellArg(value) {
  const text = String(value)
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`
}

/* --------------------------------------------------------- input reading */

/**
 * Fingerprint the input database: schema version, table counts and a content
 * digest over the derived layers. Deterministic and read-only.
 */
export function fingerprintDb(db) {
  const tables = ['fact', 'utterance', 'episode', 'raw_event_ref', 'observation', 'session_meta', 'recall_log']
  const counts = {}
  for (const table of tables) {
    try {
      counts[table] = Number(db.get(`SELECT COUNT(*) AS n FROM ${table}`)?.n ?? 0)
    } catch {
      counts[table] = -1
    }
  }
  const lines = []
  // `origin` participates in the digest: flipping an authored/observed label
  // changes the exported bytes, so the anchor must change with it (T9.7).
  for (const row of db.all('SELECT id, hash, origin FROM fact ORDER BY id')) lines.push(`fact\t${row.id}\t${row.hash}\t${row.origin ?? ''}`)
  for (const row of db.all('SELECT id, hash FROM utterance ORDER BY id')) lines.push(`utterance\t${row.id}\t${row.hash}`)
  for (const row of db.all('SELECT id, summary FROM episode ORDER BY id')) lines.push(`episode\t${row.id}\t${sha256(row.summary ?? '')}`)
  for (const row of db.all('SELECT session_id, seq, type FROM raw_event_ref ORDER BY session_id, seq')) {
    lines.push(`ref\t${row.session_id}\t${row.seq}\t${row.type}`)
  }
  const userVersion = typeof db.safeUserVersion === 'function' ? db.safeUserVersion() : Number(db.pragma('user_version') ?? 0)
  return { sha256: sha256(lines.join('\n')), user_version: userVersion, counts, content_rows: lines.length }
}

/**
 * Read every row that could become a sample. Pure read: no writes, no FTS
 * rebuild, ORDER BY id for a stable base order.
 * @returns {Array<object>} raw candidate rows (before eligibility/filters)
 */
export function collectItems(db, { now = Date.now() } = {}) {
  const items = []
  for (const row of db.all(
    `SELECT id, subject, predicate, object, confidence, source_kind, source_ref, origin, quality, usage, role,
            domain, trust, quarantine, valid_from, valid_to, status
       FROM fact ORDER BY id`,
  )) {
    items.push({
      id: row.id,
      kind: 'fact',
      text: [row.subject, row.predicate, row.object].filter((part) => typeof part === 'string').join(' '),
      subject: row.subject ?? '',
      predicate: row.predicate ?? '',
      object: row.object ?? '',
      source_ref: row.source_ref ?? '',
      source_kind: row.source_kind ?? 'inferred',
      origin: normalizeOrigin(row.origin, originForSourceKind(row.source_kind ?? 'inferred')),
      quality: row.quality ?? undefined,
      usage: row.usage ?? undefined,
      role: row.role ?? undefined,
      domain: row.domain ?? undefined,
      trust: row.trust ?? 'T3',
      valid_from: Number(row.valid_from ?? 0),
      confidence: round3(row.confidence ?? 0.5),
      quarantine: Number(row.quarantine ?? 0),
      status: row.status ?? 'active',
      valid_to: row.valid_to === null || row.valid_to === undefined ? null : Number(row.valid_to),
    })
  }
  for (const row of db.all(
    `SELECT id, session_id, seq, role, text, trust, quarantine, created_at
       FROM utterance ORDER BY id`,
  )) {
    items.push({
      id: row.id,
      kind: 'utterance',
      text: String(row.text ?? ''),
      source_ref: sessionRef(row.session_id, row.seq),
      source_kind: SOURCE_KIND_BY_ROLE[row.role] ?? 'inferred',
      // Utterances are captured from sessions by construction (§1.5).
      origin: ORIGIN.OBSERVED,
      trust: row.trust ?? 'T3',
      valid_from: Number(row.created_at ?? 0),
      confidence: round3(CONFIDENCE_BY_TRUST[row.trust] ?? 0.4),
      quarantine: Number(row.quarantine ?? 0),
      role: row.role,
    })
  }
  for (const row of db.all(
    `SELECT id, title, session_id, start_seq, summary, salience, created_at
       FROM episode ORDER BY id`,
  )) {
    const startSeq = row.start_seq === null || row.start_seq === undefined ? undefined : Number(row.start_seq)
    items.push({
      id: row.id,
      kind: 'episode',
      // Episode summaries are produced by local deterministic curation (no model
      // call, §11), so they are exported at T2 as derived evidence.
      text: String(row.summary ?? ''),
      source_ref: startSeq === undefined ? '' : sessionRef(row.session_id, startSeq),
      source_kind: 'episode',
      // Episodes are session-derived like utterances (§1.5); their summary is
      // deterministic local curation, so T10 labels the role `tool` (derived
      // evidence) rather than `assistant` (model output).
      origin: ORIGIN.OBSERVED,
      role: 'tool',
      trust: 'T2',
      valid_from: Number(row.created_at ?? 0),
      confidence: round3(row.salience ?? 0.5),
      quarantine: 0,
      title: row.title ?? '',
    })
  }
  return items.map((row) => normalizeCandidate(row, now))
}

/** Fill defaults so both `collectItems` output and caller-supplied `items` work. */
function normalizeCandidate(raw, now) {
  const kind = String(raw.kind ?? 'fact')
  const sourceKind = typeof raw.source_kind === 'string' && raw.source_kind.length > 0 ? raw.source_kind : 'inferred'
  const validFrom = Number.isFinite(Number(raw.valid_from)) ? Number(raw.valid_from) : now
  // §1.5: utterances/episodes are session-derived, always observed. A fact keeps
  // an explicit origin when present, otherwise falls back to its source_kind
  // (`doc` → authored, everything else → observed) — never the other way round.
  const origin =
    kind === 'utterance' || kind === 'episode'
      ? ORIGIN.OBSERVED
      : normalizeOrigin(raw.origin, originForSourceKind(sourceKind))
  const quality =
    raw.quality === undefined || raw.quality === null
      ? classifyQuality(String(raw.kind === 'fact' && raw.object !== undefined ? raw.object : raw.text ?? ''), {
          source_kind: sourceKind,
          source_ref: String(raw.source_ref ?? ''),
          valid_from: validFrom,
        }).tier
      : normalizeQuality(raw.quality)
  const usage =
    raw.usage === undefined || raw.usage === null ? usageForTier(quality) : String(raw.usage)
  const role =
    raw.role === undefined || raw.role === null ? roleForSourceKind(sourceKind) : normalizeRole(raw.role)
  return {
    id: String(raw.id),
    kind,
    text: String(raw.text ?? ''),
    subject: raw.subject === undefined ? undefined : String(raw.subject),
    predicate: raw.predicate === undefined ? undefined : String(raw.predicate),
    object: raw.object === undefined ? undefined : String(raw.object),
    source_ref: String(raw.source_ref ?? ''),
    source_kind: sourceKind,
    origin,
    trust: typeof raw.trust === 'string' && raw.trust.length > 0 ? raw.trust : 'T3',
    domain: raw.domain === undefined || raw.domain === null ? undefined : String(raw.domain),
    valid_from: validFrom,
    confidence: round3(raw.confidence ?? 0.5),
    quarantine: Number(raw.quarantine ?? 0) === 1 ? 1 : 0,
    status: raw.status === undefined ? undefined : String(raw.status),
    valid_to: raw.valid_to === undefined ? undefined : raw.valid_to === null ? null : Number(raw.valid_to),
    quality,
    usage,
    role,
  }
}

/* ---------------------------------------------------- evaluation corpus */

/**
 * Load the 13-gram fingerprint of the evaluation set: every `query` and every
 * `expected` triple (`subject predicate object`) from `eval/items/*.jsonl`.
 * Session event text is intentionally *not* included — T8.2 names query and
 * expected text, and including fixtures would over-block unrelated samples.
 */
export function loadEvalGrams(dir = DEFAULT_EVAL_DIR) {
  const resolved = resolve(dir)
  if (!existsSync(resolved)) throw new FlywheelError(`eval items directory not found: ${resolved}`, { code: 'eval_missing' })
  const files = readdirSync(resolved).filter((name) => name.endsWith('.jsonl')).sort()
  if (files.length === 0) throw new FlywheelError(`no eval items (*.jsonl) in ${resolved}`, { code: 'eval_empty' })
  const docs = []
  const sources = []
  let items = 0
  for (const file of files) {
    let count = 0
    for (const line of readFileSync(join(resolved, file), 'utf8').split('\n')) {
      if (line.trim().length === 0) continue
      let item
      try {
        item = JSON.parse(line)
      } catch {
        continue
      }
      count += 1
      items += 1
      if (typeof item.query === 'string' && item.query.trim().length > 0) docs.push(item.query)
      for (const expected of Array.isArray(item.expected) ? item.expected : []) {
        const text = [expected?.subject, expected?.predicate, expected?.object]
          .filter((part) => typeof part === 'string' && part.length > 0)
          .join(' ')
        if (text.length > 0) docs.push(text)
      }
    }
    sources.push({ name: file, items: count })
  }
  const grams = new Set()
  for (const doc of docs) for (const gram of gramsOf(doc, NGRAM)) grams.add(gram)
  return { dir: resolved, items, docs: docs.length, grams, sources }
}

/* ----------------------------------------------------- filter pipeline */

/** Eligibility: provenance (A3), bitemporal state, self-generated text (§12.1). */
function eligibilityReason(row, db, now, { includeAssistant = false } = {}) {
  if (row.kind === 'fact') {
    if (row.status !== undefined && row.status !== 'active') return 'inactive'
    if (row.valid_to !== undefined && row.valid_to !== null && Number(row.valid_to) <= now) return 'inactive'
  }
  if (row.source_ref.length === 0 || !refExists(db, row.source_ref)) return 'no_source'
  // §12.1 / T10.6: assistant/system text is model output without human or tool
  // verification. Utterances carry a role column; facts get the inferred role.
  // The explicit `--include-assistant` opt-in is the only way past this gate.
  if (!includeAssistant && row.role !== undefined && SELF_GENERATED_ROLES.has(row.role)) return 'self_generated'
  return undefined
}

/** Every exported string field, in the order they appear in a row. */
const STRING_FIELDS = Object.freeze(['text', 'subject', 'predicate', 'object'])

/** Mask PII/secrets in every string field; returns hits (empty = clean). */
function maskRow(row) {
  const hits = []
  const masked = { ...row }
  for (const field of STRING_FIELDS) {
    const value = masked[field]
    if (typeof value !== 'string' || value.length === 0) continue
    const result = redact(value, PII_OPTIONS)
    if (result.hits.length > 0) {
      masked[field] = result.text
      for (const hit of result.hits) hits.push(hit)
    }
  }
  return { row: masked, hits }
}

/** Re-scan a masked row independently; any hit means the mask did not converge. */
function residualPiiHits(row) {
  const hits = []
  for (const field of STRING_FIELDS) {
    const value = row[field]
    if (typeof value !== 'string' || value.length === 0) continue
    for (const hit of redact(value, PII_OPTIONS).hits) hits.push({ field, kind: hit.kind })
  }
  return hits
}

function isPlaceholder(text) {
  const compact = text.trim().toLowerCase().replace(/[<>\s]+/g, '')
  if (PLACEHOLDERS.has(compact)) return true
  return /^(todo|tbd|fixme|placeholder)[:：]?/.test(compact)
}

function hasUnclosedFence(text) {
  const fences = text.match(/```/g)
  return fences !== null && fences.length % 2 === 1
}

/** One row → one reason at most; order mirrors the T8.2 list. */
function lowQualityReason(row) {
  const text = String(row.text ?? '')
  const length = [...text].length
  if (text.trim().length === 0) return 'empty'
  if (isPlaceholder(text)) return 'placeholder'
  if (!/[\p{L}\p{N}]/u.test(text)) return 'punctuation'
  if (length > MAX_TEXT_CHARS) return 'too_long'
  if (hasUnclosedFence(text)) return 'unclosed_fence'
  if (row.quarantine === 1) return 'quarantine'
  // T10 length floor comes last: a quarantine/fence row keeps its specific
  // reason instead of being re-labelled as merely short.
  if (length < MIN_TEXT_CHARS) return 'too_short'
  return undefined
}

/** Deterministic filter order: oldest provenance first (keeps the oldest ref). */
function orderForDedupe(rows) {
  return [...rows].sort((a, b) => {
    if (a.valid_from !== b.valid_from) return a.valid_from - b.valid_from
    const ref = codeUnitCompare(a.source_ref, b.source_ref)
    if (ref !== 0) return ref
    return codeUnitCompare(a.id, b.id)
  })
}

function sortById(rows) {
  return [...rows].sort((a, b) => codeUnitCompare(a.id, b.id))
}

/**
 * The fixed five-stage pipeline. Returns the surviving rows plus per-stage
 * counters; nothing here touches the filesystem or the database.
 */
function runPipeline(candidates, {
  evalSet,
  threshold = NEAR_DUP_THRESHOLD,
  ham = NEAR_DUP_HAMMING,
  includeReference = false,
  includeAssistant = false,
  authoredRatio = DEFAULT_AUTHORED_RATIO,
  domainRatio = DEFAULT_DOMAIN_RATIO,
}) {
  const filters = []
  const lowReasons = {}
  const maskKinds = {}
  const contamination = { dropped: 0, samples: [], matched_grams: 0 }
  const qualityReasons = {}
  const roleReasons = {}
  let piiMaskedRows = 0
  let piiDropped = 0

  // 1 — exact duplicates (sha256 over normalized text; keep the oldest ref).
  const exactSeen = new Set()
  const afterExact = []
  for (const row of orderForDedupe(candidates)) {
    const key = exactHash(row.text)
    if (exactSeen.has(key)) continue
    exactSeen.add(key)
    afterExact.push(row)
  }
  filters.push({ stage: 1, name: STAGES[0], in: candidates.length, out: afterExact.length, dropped: candidates.length - afterExact.length })

  // 2 — near duplicates (Jaccard ≥ threshold; SimHash Hamming prefilter).
  const accepted = []
  let pairsCompared = 0
  for (const row of afterExact) {
    const sim = simhash64(row.text)
    const grams = new Set(grams5(row.text).keys())
    let duplicate = false
    for (const prior of accepted) {
      if (hamming(sim, prior.sim) > ham) continue
      pairsCompared += 1
      if (jaccardSets(grams, prior.grams) >= threshold) {
        duplicate = true
        break
      }
    }
    if (duplicate) continue
    accepted.push({ row, grams, sim })
  }
  filters.push({
    stage: 2,
    name: STAGES[1],
    in: afterExact.length,
    out: accepted.length,
    dropped: afterExact.length - accepted.length,
    threshold,
    prefilter: `simhash64 hamming<=${ham}`,
    pairs_compared: pairsCompared,
  })

  // 3 — evaluation-set contamination: any shared character 13-gram → drop.
  const afterContamination = []
  for (const entry of accepted) {
    const row = entry.row
    let hitGram
    for (const gram of gramsOf(row.text, NGRAM)) {
      if (evalSet.grams.has(gram)) {
        hitGram = gram
        break
      }
    }
    // Check the structured triple too: a fact copied from an expected triple
    // must not slip through because its rendered `text` happens to be empty.
    if (hitGram === undefined) {
      for (const field of ['subject', 'predicate', 'object']) {
        if (typeof row[field] !== 'string') continue
        for (const gram of gramsOf(row[field], NGRAM)) {
          if (evalSet.grams.has(gram)) {
            hitGram = gram
            break
          }
        }
        if (hitGram !== undefined) break
      }
    }
    if (hitGram !== undefined) {
      contamination.dropped += 1
      contamination.matched_grams += 1
      if (contamination.samples.length < 10) contamination.samples.push({ id: row.id, gram: hitGram })
      continue
    }
    afterContamination.push(row)
  }
  filters.push({
    stage: 3,
    name: STAGES[2],
    in: accepted.length,
    out: afterContamination.length,
    dropped: contamination.dropped,
    n: NGRAM,
    dataset_grams: evalSet.grams.size,
  })

  // 4 — PII / secret rescan: mask, re-scan, drop when the rescan still trips.
  const afterPii = []
  for (const row of afterContamination) {
    const { row: masked, hits } = maskRow(row)
    if (hits.length > 0) {
      piiMaskedRows += 1
      for (const hit of hits) maskKinds[hit.kind] = (maskKinds[hit.kind] ?? 0) + 1
      const residual = residualPiiHits(masked)
      if (residual.length > 0) {
        piiDropped += 1
        continue
      }
      afterPii.push(masked)
    } else {
      afterPii.push(masked)
    }
  }
  filters.push({
    stage: 4,
    name: STAGES[3],
    in: afterContamination.length,
    out: afterPii.length,
    dropped: piiDropped,
    masked_rows: piiMaskedRows,
    mask_kinds: maskKinds,
  })

  // 5 — low quality (§T8.2 list, one reason per row).
  const afterQuality = []
  for (const row of afterPii) {
    const reason = lowQualityReason(row)
    if (reason !== undefined) {
      lowReasons[reason] = (lowReasons[reason] ?? 0) + 1
      continue
    }
    afterQuality.push(row)
  }
  filters.push({
    stage: 5,
    name: STAGES[4],
    in: afterPii.length,
    out: afterQuality.length,
    dropped: afterPii.length - afterQuality.length,
    reasons: lowReasons,
  })

  // 6 — quality tier: A/B by default; C only with an explicit reference opt-in;
  // D never (T10 §0/§3.2). The 503 index titles are C and stay searchable only.
  const afterTier = []
  for (const row of afterQuality) {
    const tier = normalizeQuality(row.quality)
    row.quality = tier
    if (tier === 'D' || (tier === 'C' && !includeReference)) {
      qualityReasons[`quality:${tier}`] = (qualityReasons[`quality:${tier}`] ?? 0) + 1
      continue
    }
    afterTier.push(row)
  }
  filters.push({
    stage: 6,
    name: STAGES[5],
    in: afterQuality.length,
    out: afterTier.length,
    dropped: afterQuality.length - afterTier.length,
    reasons: qualityReasons,
    allowed: includeReference ? ['A', 'B', 'C'] : ['A', 'B'],
    by_quality: countBy(afterTier, 'quality'),
  })

  // 7 — role: every shipped row carries user|assistant|tool. Unknown roles are
  // dropped, and assistant output needs the explicit `--include-assistant`.
  const afterRole = []
  for (const row of afterTier) {
    const role = normalizeRole(row.role)
    row.role = role
    if (role === 'unknown') {
      roleReasons.no_role = (roleReasons.no_role ?? 0) + 1
      continue
    }
    if (role === 'assistant' && !includeAssistant) {
      roleReasons.assistant = (roleReasons.assistant ?? 0) + 1
      continue
    }
    afterRole.push(row)
  }
  filters.push({
    stage: 7,
    name: STAGES[6],
    in: afterTier.length,
    out: afterRole.length,
    dropped: afterTier.length - afterRole.length,
    reasons: roleReasons,
    include_assistant: includeAssistant,
    by_role: countBy(afterRole, 'role'),
  })

  // 8 — quota: caps, never additions. Authored rows are capped only when an
  // observed counterweight exists (an authored-only corpus is never decimated);
  // domain caps apply to rows that actually carry a `domain`.
  const quota = applyQuota(afterRole, { authoredRatio, domainRatio })
  filters.push({
    stage: 8,
    name: STAGES[7],
    in: afterRole.length,
    out: quota.rows.length,
    dropped: afterRole.length - quota.rows.length,
    reasons: quota.reasons,
    authored_ratio: authoredRatio,
    domain_ratio: domainRatio,
    groups: quota.groups,
  })

  return {
    rows: quota.rows,
    filters,
    lowReasons,
    qualityReasons,
    roleReasons,
    quota,
    contamination,
    pii: { masked_rows: piiMaskedRows, mask_kinds: maskKinds, dropped: piiDropped },
  }
}

/** Higher wins when a quota must drop rows: better tier, newer, more confident. */
function quotaPriority(row) {
  return [
    QUALITY_TIERS.length - 1 - QUALITY_TIERS.indexOf(normalizeQuality(row.quality)),
    Number(row.confidence) || 0,
    Number(row.valid_from) || 0,
  ]
}

function comparePriority(left, right) {
  const a = quotaPriority(left)
  const b = quotaPriority(right)
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return b[index] - a[index]
  }
  return codeUnitCompare(left.id, right.id)
}

/** Lowest-priority rows of one subset, deterministic. */
function lowestPriority(rows, count) {
  // comparePriority is "best first" (descending), so invert it to get the rows
  // a quota must drop: lowest quality, then confidence, then oldest.
  return [...rows].sort((left, right) => comparePriority(right, left)).slice(0, Math.max(0, count))
}

/**
 * WBS-T10 §3.2 quota stage.
 *
 * - `authoredRatio`: share of the export that may be authored. Only enforced
 *   when observed rows exist; otherwise the cap is unsatisfiable and would
 *   delete the very notes the Brief/Dataset exist for.
 * - `domainRatio`: share one named `domain` may take. Rows without a domain are
 *   not grouped (they have no attributable source), so legacy session facts are
 *   never arbitrarily cut.
 *
 * The domain pass re-evaluates because every drop shrinks the denominator; it
 * stops after 5 deterministic passes (or when nothing changes).
 */
function applyQuota(rows, { authoredRatio = DEFAULT_AUTHORED_RATIO, domainRatio = DEFAULT_DOMAIN_RATIO } = {}) {
  let kept = [...rows]
  const reasons = {}
  const groups = {}
  const authoredDrop = []
  const authoredCapRatio = Number(authoredRatio)
  const domainCapRatio = Number(domainRatio)

  if (Number.isFinite(authoredCapRatio) && authoredCapRatio > 0 && authoredCapRatio < 1) {
    const authored = kept.filter((row) => row.origin === ORIGIN.AUTHORED)
    const observed = kept.filter((row) => row.origin === ORIGIN.OBSERVED)
    if (observed.length > 0 && authored.length > 0) {
      const cap = Math.floor((observed.length * authoredCapRatio) / (1 - authoredCapRatio))
      if (authored.length > cap) {
        const dropped = lowestPriority(authored, authored.length - cap)
        const ids = new Set(dropped.map((row) => row.id))
        authoredDrop.push(...dropped)
        reasons.authored = dropped.length
        kept = kept.filter((row) => !ids.has(row.id))
        groups.authored = { before: authored.length, after: authored.length - dropped.length, cap }
      } else {
        groups.authored = { before: authored.length, after: authored.length, cap }
      }
    }
  }

  if (Number.isFinite(domainCapRatio) && domainCapRatio > 0 && domainCapRatio < 1) {
    for (let pass = 0; pass < 5; pass += 1) {
      const byDomain = new Map()
      for (const row of kept) {
        const domain = String(row.domain ?? '').trim()
        if (domain.length === 0) continue
        if (!byDomain.has(domain)) byDomain.set(domain, [])
        byDomain.get(domain).push(row)
      }
      const names = [...byDomain.keys()].sort((a, b) => {
        const diff = byDomain.get(b).length - byDomain.get(a).length
        return diff !== 0 ? diff : codeUnitCompare(a, b)
      })
      let changed = false
      for (const domain of names) {
        const group = byDomain.get(domain)
        const total = kept.length
        const others = total - group.length
        if (others <= 0) continue
        const cap = Math.floor((others * domainCapRatio) / (1 - domainCapRatio))
        if (group.length <= cap) continue
        const dropped = lowestPriority(group, group.length - cap)
        const ids = new Set(dropped.map((row) => row.id))
        kept = kept.filter((row) => !ids.has(row.id))
        reasons[`domain:${domain}`] = (reasons[`domain:${domain}`] ?? 0) + dropped.length
        const prior = groups[`domain:${domain}`] ?? { before: group.length, after: 0, cap }
        groups[`domain:${domain}`] = { before: Math.max(prior.before, group.length), after: group.length - dropped.length, cap }
        changed = true
      }
      if (!changed) break
    }
  }

  return { rows: kept, reasons, groups, authored_dropped: authoredDrop.length }
}

/* ----------------------------------------------------------- rendering */

function jsonl(rows) {
  if (rows.length === 0) return ''
  return `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`
}

/**
 * Row shape is frozen by T8.1/T9.7/T10.6 (key order included, so files are
 * byte-stable). `origin` sits between `trust` and `valid_from`; T10 adds
 * `quality` (A/B) and `role` (user|assistant|tool) immediately after it, so a
 * consumer can split the mix and audit the T10 gates without parsing the
 * datasheet.
 */
function toExportRow(row, seed) {
  const out = { id: row.id, kind: row.kind, text: row.text }
  if (row.kind === 'fact') {
    out.subject = row.subject ?? ''
    out.predicate = row.predicate ?? ''
    out.object = row.object ?? ''
  }
  out.source_ref = row.source_ref
  out.source_kind = row.source_kind
  out.trust = row.trust
  out.origin = normalizeOrigin(row.origin, originForSourceKind(row.source_kind))
  out.quality = normalizeQuality(row.quality)
  out.role = normalizeRole(row.role)
  out.valid_from = row.valid_from
  out.confidence = row.confidence
  out.split = splitOf(row.id, seed)
  return out
}

function countBy(rows, key) {
  const counts = {}
  for (const row of rows) {
    const value = String(row[key] ?? 'unknown')
    counts[value] = (counts[value] ?? 0) + 1
  }
  return Object.fromEntries(Object.keys(counts).sort(codeUnitCompare).map((name) => [name, counts[name]]))
}

/** Markdown table helper. */
function table(headers, rows) {
  const lines = [`| ${headers.join(' | ')} |`, `|${headers.map(() => '---').join('|')}|`]
  for (const row of rows) lines.push(`| ${row.join(' | ')} |`)
  return lines.join('\n')
}

/**
 * Append the per-batch record to the datasheet template. The template body
 * (sections 0–10) is long-lived; this appendix is rewritten on every export.
 */
function renderDatasheet(template, context) {
  const { now, seed, dbPath, out, evalSet, manifest, generatedAt } = context
  const reproArgs = [
    'node train/export.mjs',
    '--db', shellArg(displayPath(dbPath) ?? dbPath ?? '<flywheel.db>'),
    '--out', shellArg(displayPath(out) ?? out ?? '<dir>'),
    '--now', String(now),
    '--seed', String(seed),
  ]
  // Keep the recorded command faithful when the batch was narrowed by origin.
  if (manifest.origin_filter !== undefined && manifest.origin_filter !== 'both') reproArgs.push('--origin', manifest.origin_filter)
  if (manifest.options?.include_reference === true) reproArgs.push('--include-reference')
  if (manifest.options?.include_assistant === true) reproArgs.push('--include-assistant')
  if (manifest.options?.authored_ratio !== undefined) reproArgs.push('--authored-ratio', String(manifest.options.authored_ratio))
  if (manifest.options?.domain_ratio !== undefined) reproArgs.push('--domain-ratio', String(manifest.options.domain_ratio))
  const repro = reproArgs.join(' ')
  const filters = manifest.filters
  const rows = manifest.rows
  const lines = []
  lines.push('')
  lines.push('---')
  lines.push('')
  lines.push('## 附录 A：本批次导出记录（自动生成）')
  lines.push('')
  lines.push('> 本节由 `train/export.mjs` 在每次导出时重写；第 0–10 节是数据集的长期说明。')
  lines.push('> 对照 `manifest.json` 可逐项复核；同一输入库 + 同一 `--out` + 同一 `--seed`/`--now` → 本文件与 JSONL 字节一致。')
  lines.push('')
  lines.push('### A.1 批次元数据')
  lines.push('')
  lines.push(
    table(
      ['项目', '值'],
      [
        ['生成时间（`--now` → UTC）', `\`${generatedAt}\`（毫秒 \`${now}\`）`],
        ['随机种子（`--seed`）', `\`${seed}\`（仅决定 train/dev 划分与平局顺序）`],
        ['生成器', `\`train/export.mjs\` · \`${manifest.format}\` · \`${manifest.generator.version}\` · node \`${manifest.generator.node}\``],
        ['输入库', `\`${manifest.input.db}\``],
        ['输入库 fingerprint', `\`sha256:${manifest.input.fingerprint}\``],
        ['schema user_version', `\`${manifest.input.user_version}\``],
        ['评测对照集', `\`${manifest.eval.dir}\`（${manifest.eval.items} 题 / ${manifest.eval.docs} 段文本 / ${manifest.eval.grams} 个 13-gram）`],
        ['origin 筛选（`--origin`）', `\`${manifest.origin_filter}\`（\`authored\` ${rows.by_origin.authored ?? 0} 行 / \`observed\` ${rows.by_origin.observed ?? 0} 行）`],
        ['导出目录', `\`${displayPath(out) ?? out ?? '<dir>'}\``],
      ],
    ),
  )
  lines.push('')
  lines.push('复现命令（在本仓库根目录执行）：')
  lines.push('')
  lines.push('```bash')
  lines.push(repro)
  lines.push('```')
  lines.push('')
  lines.push('### A.2 文件与校验和')
  lines.push('')
  const hashedFiles = manifest.files.filter((file) => file.name === 'train.jsonl' || file.name === 'dev.jsonl')
  lines.push(
    table(
      ['文件', '行数', '字节', 'sha256'],
      hashedFiles.map((file) => [`\`${file.name}\``, String(file.rows), String(file.bytes), `\`${file.sha256}\``]),
    ),
  )
  lines.push('')
  lines.push('> `manifest.json` 与 `datasheet.md` 自身的 sha256 记录在 `manifest.json` 的 `files` 数组里（文件无法包含自身哈希）。')
  lines.push('')
  lines.push('### A.3 组成（train / val / origin）')
  lines.push('')
  const kinds = Object.keys(rows.by_kind).sort(codeUnitCompare)
  lines.push(
    table(
      ['kind', 'train', 'val', '合计'],
      kinds.map((kind) => {
        const inTrain = manifest.rows.train_by_kind[kind] ?? 0
        const inVal = manifest.rows.val_by_kind[kind] ?? 0
        return [kind, String(inTrain), String(inVal), String(inTrain + inVal)]
      }),
    ),
  )
  lines.push('')
  lines.push(
    table(
      ['source_kind', '行数'],
      Object.entries(rows.by_source_kind).map(([name, count]) => [name, String(count)]),
    ),
  )
  lines.push('')
  lines.push(
    table(
      ['trust', '行数'],
      Object.entries(rows.by_trust).map(([name, count]) => [name, String(count)]),
    ),
  )
  lines.push('')
  lines.push(
    table(
      ['quality', 'train', 'val', '合计'],
      Object.keys(rows.by_quality).sort(codeUnitCompare).map((tier) => {
        const inTrain = rows.train_by_quality[tier] ?? 0
        const inVal = rows.val_by_quality[tier] ?? 0
        return [`\`${tier}\``, String(inTrain), String(inVal), String(inTrain + inVal)]
      }),
    ),
  )
  lines.push('')
  lines.push(
    table(
      ['role', 'train', 'val', '合计'],
      Object.keys(rows.by_role).sort(codeUnitCompare).map((role) => {
        const inTrain = rows.train_by_role[role] ?? 0
        const inVal = rows.val_by_role[role] ?? 0
        return [`\`${role}\``, String(inTrain), String(inVal), String(inTrain + inVal)]
      }),
    ),
  )
  lines.push('')
  lines.push(
    `- 平均长度 **${rows.avg_len}** 字；标题形态占比 **${(rows.heading_ratio * 100).toFixed(1)}%**（应为 0：C/D 已在第 6 级丢弃）。` +
      `默认只导出 quality A/B、role user/tool；C 需显式 \`--include-reference\`，assistant 需显式 \`--include-assistant\`。`,
  )
  lines.push('')
  const originTotal = rows.total
  const originCount = (name) => rows.by_origin[name] ?? 0
  const percentOf = (name) => (originTotal === 0 ? '0.0' : ((originCount(name) / originTotal) * 100).toFixed(1))
  lines.push(
    table(
      ['origin', 'train', 'val', '合计', '占比'],
      [ORIGIN.AUTHORED, ORIGIN.OBSERVED].map((name) => {
        const inTrain = rows.train_by_origin[name] ?? 0
        const inVal = rows.val_by_origin[name] ?? 0
        return [`\`${name}\``, String(inTrain), String(inVal), String(inTrain + inVal), `${percentOf(name)}%`]
      }),
    ),
  )
  lines.push('')
  lines.push(
    `- \`authored\` **${originCount(ORIGIN.AUTHORED)}** 行（占比 **${percentOf(ORIGIN.AUTHORED)}%**）` +
      `：人工写作或审校过的内容——\`/flywheel note\`、docs sources 的正文段落、notes.md 的真实经验。`,
  )
  lines.push(
    `- \`observed\` **${originCount(ORIGIN.OBSERVED)}** 行（占比 **${percentOf(ORIGIN.OBSERVED)}%**）` +
      `：会话自动采集与本地策展产生的记录（utterance / episode 一律 observed）。`,
  )
  lines.push('')
  lines.push(
    '> 三态不混（ARCHITECTURE §1.5 + WBS-T10 §0）：**Brief 只取 quality A/B 且 origin=authored**；' +
      '**Dataset（本文件）默认只收 quality A/B**，每行带 `origin`/`quality`/`role`；' +
      'C（索引标题）与 D（垃圾）只留在 Reference，可检索但绝不进入两个输出。`authored_ratio` 记录在 `manifest.rows` 中（round3）。' +
      (manifest.origin_filter === 'both'
        ? '本批次 `--origin both`：两者全收，未因 origin 丢弃任何行。'
        : `本批次按 \`--origin ${manifest.origin_filter}\` 显式收窄，筛掉 ${manifest.counts.origin_filtered} 行；默认 \`both\` 不会丢弃 authored 行。`),
  )
  lines.push('')
  lines.push('### A.4 过滤流水线（顺序固定，逐级计数）')
  lines.push('')
  lines.push(
    table(
      ['级', '阶段', '进入', '产出', '丢弃', '备注'],
      filters.map((filter) => {
        let note = ''
        if (filter.stage === 2) note = `Jaccard≥${filter.threshold}；${filter.prefilter}；比较 ${filter.pairs_compared} 对`
        else if (filter.stage === 3) note = `共用 13-gram 即丢弃；命中 ${filter.dropped} 行`
        else if (filter.stage === 4) note = `打码 ${filter.masked_rows} 行；重扫丢弃 ${filter.dropped}`
        else if (filter.stage === 5) note = Object.entries(filter.reasons ?? {}).map(([name, count]) => `${name}:${count}`).join(' / ') || '无'
        else if (filter.stage === 6) note = `允许 ${filter.allowed.join('/')}；${Object.entries(filter.reasons ?? {}).map(([name, count]) => `${name}:${count}`).join(' / ') || '无'}`
        else if (filter.stage === 7) note = `include_assistant=${filter.include_assistant}；${Object.entries(filter.reasons ?? {}).map(([name, count]) => `${name}:${count}`).join(' / ') || '无'}`
        else if (filter.stage === 8) note = `authored≤${filter.authored_ratio} / domain≤${filter.domain_ratio}；${Object.entries(filter.reasons ?? {}).map(([name, count]) => `${name}:${count}`).join(' / ') || '无'}`
        else note = 'sha256；保留 source_ref 最旧的一条'
        return [String(filter.stage), `\`${filter.name}\``, String(filter.in), String(filter.out), String(filter.dropped), note]
      }),
    ),
  )
  lines.push('')
  const skipped = manifest.skipped
  lines.push(
    `**导出前排除**：无 source_ref 或不可解析 \`${skipped.no_source}\` 行，模型自产未验证 \`${skipped.self_generated}\` 行，` +
      `非活跃或已过期事实 \`${skipped.inactive}\` 行，按 \`--origin\` 显式筛掉 \`${manifest.counts.origin_filtered}\` 行。` +
      `**守恒**：候选 \`${manifest.counts.candidates}\` = 导出 \`${manifest.counts.exported}\` + ` +
      `丢弃 \`${manifest.counts.dropped}\`（五级丢弃 + 导出前排除 + origin 筛选）。`,
  )
  lines.push('')
  lines.push('### A.5 污染与隐私')
  lines.push('')
  lines.push(`- 13-gram 重叠（导出样本 vs \`eval/items\`）：**${manifest.contamination.overlap}**（检查 ${manifest.contamination.checked_rows} 行；因重叠丢弃 ${manifest.contamination.dropped} 行）。`)
  lines.push(`- PII / 秘密扫描：打码 **${manifest.pii.masked_rows}** 行（按字段命中计：${Object.entries(manifest.pii.mask_kinds).map(([name, count]) => `${name}:${count}`).join(' / ') || '无'}）；重扫丢弃 ${manifest.pii.rescan_dropped} 行；导出文本残留命中 **${manifest.pii.leaks}**。`)
  lines.push(`- 低质过滤：${Object.entries(manifest.low_quality.reasons).map(([name, count]) => `${name}:${count}`).join(' / ') || '无'}。`)
  lines.push(
    `- 质量/角色/配额：quality ${Object.entries(manifest.rows.by_quality).map(([name, count]) => `${name}:${count}`).join(' / ') || '无'}；` +
      `role ${Object.entries(manifest.rows.by_role).map(([name, count]) => `${name}:${count}`).join(' / ') || '无'}。`,
  )
  lines.push(
    `- 丢弃原因合计（含导出前排除）：${Object.entries(manifest.dropped_by_reason).map(([name, count]) => `${name}:${count}`).join(' / ') || '无'}。`,
  )
  lines.push('')
  lines.push('> 附录结束；以上任一数字与 `manifest.json` 不一致即视为导出被篡改。')
  lines.push('')
  return `${template.trimEnd()}\n${lines.join('\n')}`
}

/* --------------------------------------------------------------- export */

/**
 * One flat `{reason: count}` map for the datasheet and the panel: pre-pipeline
 * exclusions (`no_source`, `self_generated`, `inactive`) plus each filter
 * stage's per-reason counters (`quality:C`, `too_short`, `domain:<name>`, …).
 */
function aggregateDropped(filters, skipped) {
  const out = {}
  for (const [reason, count] of Object.entries(skipped)) {
    if (reason === 'total') continue
    if (count > 0) out[reason] = (out[reason] ?? 0) + count
  }
  for (const filter of filters) {
    for (const [reason, count] of Object.entries(filter.reasons ?? {})) {
      if (count > 0) out[reason] = (out[reason] ?? 0) + count
    }
    // Exact/near dedupe and PII rescan have counters but no reason map.
    if (filter.stage === 1 && filter.dropped > 0) out.exact_duplicate = (out.exact_duplicate ?? 0) + filter.dropped
    if (filter.stage === 2 && filter.dropped > 0) out.near_duplicate = (out.near_duplicate ?? 0) + filter.dropped
    if (filter.stage === 3 && filter.dropped > 0) out.contamination = (out.contamination ?? 0) + filter.dropped
    if (filter.stage === 4 && filter.dropped > 0) out.pii_rescan = (out.pii_rescan ?? 0) + filter.dropped
  }
  return Object.fromEntries(Object.keys(out).sort(codeUnitCompare).map((name) => [name, out[name]]))
}

function buildManifest(context) {
  const { seed, now, generatedAt, dbPath, dbFingerprint, evalSet, trainRows, valRows, files, filters, skipped, contamination, pii, lowReasons, threshold } = context
  const exported = [...trainRows, ...valRows]
  const byKind = countBy(exported, 'kind')
  return {
    format: FORMAT,
    generator: { script: 'train/export.mjs', version: GENERATOR_VERSION, node: process.version },
    seed,
    now,
    generated_at: generatedAt,
    dry_run: context.dryRun,
    origin_filter: context.originFilter,
    input: {
      db: displayPath(dbPath) ?? dbPath,
      fingerprint: dbFingerprint.sha256,
      user_version: dbFingerprint.user_version,
      counts: dbFingerprint.counts,
    },
    eval: {
      dir: displayPath(evalSet.dir) ?? evalSet.dir,
      items: evalSet.items,
      docs: evalSet.docs,
      grams: evalSet.grams.size,
      files: evalSet.sources,
    },
    rows: {
      total: exported.length,
      train: trainRows.length,
      val: valRows.length,
      by_kind: byKind,
      train_by_kind: countBy(trainRows, 'kind'),
      val_by_kind: countBy(valRows, 'kind'),
      // T9.7 / §1.5: the two-output axis. `authored_ratio` is round3 of
      // authored/total (0 for an empty export, so the field is always a number).
      by_origin: countBy(exported, 'origin'),
      train_by_origin: countBy(trainRows, 'origin'),
      val_by_origin: countBy(valRows, 'origin'),
      authored_ratio: exported.length === 0 ? 0 : round3(exported.filter((row) => row.origin === ORIGIN.AUTHORED).length / exported.length),
      // T10.6: quality and role are auditable per split; `avg_len` and
      // `heading_ratio` are the two anti-"index-as-corpus" health checks G10.2.
      by_quality: countBy(exported, 'quality'),
      train_by_quality: countBy(trainRows, 'quality'),
      val_by_quality: countBy(valRows, 'quality'),
      by_role: countBy(exported, 'role'),
      train_by_role: countBy(trainRows, 'role'),
      val_by_role: countBy(valRows, 'role'),
      avg_len:
        exported.length === 0
          ? 0
          : Math.round((exported.reduce((sum, row) => sum + [...String(row.text ?? '')].length, 0) / exported.length) * 1000) / 1000,
      heading_ratio:
        exported.length === 0
          ? 0
          : round3(exported.filter((row) => isHeading(row.kind === 'fact' ? row.object : row.text)).length / exported.length),
      by_source_kind: countBy(exported, 'source_kind'),
      by_trust: countBy(exported, 'trust'),
    },
    dropped_by_reason: aggregateDropped(filters, skipped),
    options: {
      include_reference: context.includeReference,
      include_assistant: context.includeAssistant,
      authored_ratio: context.authoredRatio,
      domain_ratio: context.domainRatio,
      min_text_chars: MIN_TEXT_CHARS,
      max_text_chars: MAX_TEXT_CHARS,
      near_dup_threshold: threshold,
      roles: DEFAULT_EXPORT_ROLES,
    },
    files,
    filters,
    skipped: { ...skipped, total: skipped.no_source + skipped.self_generated + skipped.inactive },
    contamination: {
      n: NGRAM,
      overlap: context.finalOverlap.grams,
      overlap_rows: context.finalOverlap.rows,
      checked_rows: exported.length,
      dropped: contamination.dropped,
      matched_grams: contamination.matched_grams,
      samples: contamination.samples,
      dataset: { docs: evalSet.docs, grams: evalSet.grams.size, sources: evalSet.sources },
    },
    pii: {
      rules: 'plugin/src/redact.js',
      scanned_rows: exported.length,
      masked_rows: pii.masked_rows,
      mask_kinds: pii.mask_kinds,
      rescan_dropped: pii.dropped,
      leaks: 0,
    },
    low_quality: { dropped: filters[4].dropped, reasons: lowReasons },
    pipeline: {
      exact_duplicates: filters[0].dropped,
      near_duplicates: filters[1].dropped,
      contamination_dropped: contamination.dropped,
      pii_masked_rows: pii.masked_rows,
      pii_dropped: pii.dropped,
      low_quality: filters[4].dropped,
      quality_tier: filters[5].dropped,
      role: filters[6].dropped,
      quota: filters[7].dropped,
      near_dup_threshold: threshold,
      near_dup_prefilter: `simhash64 hamming<=${NEAR_DUP_HAMMING}`,
    },
    counts: {
      candidates: context.candidateCount,
      eligible: context.eligibleCount,
      exported: exported.length,
      dropped: context.candidateCount - exported.length,
      origin_filtered: context.originFiltered,
    },
    datasheet: {
      template: 'train/DATASHEET.md',
      sha256: files.find((file) => file.name === 'datasheet.md')?.sha256 ?? null,
    },
  }
}

/**
 * Recompute the 13-gram overlap on the *exported* rows (post-masking). The
 * pipeline already dropped contaminated rows; this is the final audit that the
 * shipped text is independent from the eval set, so `overlap` is measured, not
 * assumed.
 */
function evalOverlap(rows, evalSet) {
  let grams = 0
  let hitRows = 0
  let fields = 0
  const samples = []
  for (const row of rows) {
    let rowHits = 0
    for (const field of STRING_FIELDS) {
      const value = row[field]
      if (typeof value !== 'string' || value.length === 0) continue
      for (const gram of gramsOf(value, NGRAM)) {
        if (!evalSet.grams.has(gram)) continue
        rowHits += 1
        grams += 1
        fields += 1
        if (samples.length < 10) samples.push({ id: row.id, field, gram })
      }
    }
    if (rowHits > 0) hitRows += 1
  }
  return { grams, rows: hitRows, fields, samples }
}

function scanExported(rows) {
  const leaks = []
  for (const row of rows) {
    for (const field of STRING_FIELDS) {
      const value = row[field]
      if (typeof value !== 'string' || value.length === 0) continue
      const hits = redact(value, PII_OPTIONS).hits
      if (hits.length > 0) leaks.push({ id: row.id, field, kinds: hits.map((hit) => hit.kind) })
    }
  }
  return leaks
}

/**
 * Run the export against an open database.
 *
 * @param {import('../plugin/src/db.js').Db} db
 * @param {{
 *   out?: string, items?: Array<object>, now?: number, seed?: number, format?: string,
 *   dryRun?: boolean, evalDir?: string, datasheetTemplate?: string, threshold?: number,
 *   origin?: 'authored'|'observed'|'both', includeReference?: boolean,
 *   includeAssistant?: boolean, authoredRatio?: number, domainRatio?: number
 * }} [options]
 * @returns {{manifest: object, train: Array<object>, val: Array<object>, datasheet: string, written: boolean, out?: string}}
 */
export function exportDataset(db, options = {}) {
  if (db === undefined || db === null || typeof db.all !== 'function') {
    throw new FlywheelError('exportDataset: first argument must be an open database', { code: 'export_no_db' })
  }
  const now = options.now === undefined ? Date.now() : Number(options.now)
  if (!Number.isFinite(now) || now < 0) throw new FlywheelError(`exportDataset: invalid now ${options.now}`, { code: 'export_arg' })
  const seed = options.seed === undefined ? 7 : Number(options.seed)
  if (!Number.isInteger(seed)) throw new FlywheelError(`exportDataset: seed must be an integer (got ${options.seed})`, { code: 'export_arg' })
  const format = String(options.format ?? 'jsonl')
  if (format !== 'jsonl') throw new FlywheelError(`exportDataset: unsupported format ${format} (only jsonl)`, { code: 'export_arg' })
  const dryRun = options.dryRun === true
  const out = options.out === undefined ? undefined : resolve(options.out)
  if (!dryRun && out === undefined) throw new FlywheelError('exportDataset: out is required unless dryRun', { code: 'export_arg' })
  const originFilter = String(options.origin ?? 'both')
  if (!ORIGIN_FILTERS.includes(originFilter)) {
    throw new FlywheelError(`exportDataset: unsupported origin filter ${options.origin} (expected ${ORIGIN_FILTERS.join('|')})`, { code: 'export_arg' })
  }
  const threshold = options.threshold === undefined ? NEAR_DUP_THRESHOLD : Number(options.threshold)
  if (!(threshold > 0 && threshold <= 1)) throw new FlywheelError(`exportDataset: invalid near-dup threshold ${options.threshold}`, { code: 'export_arg' })
  const includeReference = options.includeReference === true
  const includeAssistant = options.includeAssistant === true
  const authoredRatio = options.authoredRatio === undefined ? DEFAULT_AUTHORED_RATIO : Number(options.authoredRatio)
  const domainRatio = options.domainRatio === undefined ? DEFAULT_DOMAIN_RATIO : Number(options.domainRatio)
  for (const [name, value] of [['authoredRatio', authoredRatio], ['domainRatio', domainRatio]]) {
    if (!Number.isFinite(value) || value <= 0 || value > 1) {
      throw new FlywheelError(`exportDataset: ${name} must be in (0,1] (got ${value})`, { code: 'export_arg' })
    }
  }

  const evalSet = loadEvalGrams(options.evalDir ?? DEFAULT_EVAL_DIR)
  const templatePath = options.datasheetTemplate === undefined ? DATASHEET_TEMPLATE : resolve(options.datasheetTemplate)
  if (!existsSync(templatePath)) throw new FlywheelError(`datasheet template not found: ${templatePath}`, { code: 'datasheet_missing' })
  const template = readFileSync(templatePath, 'utf8')

  const dbFingerprint = fingerprintDb(db)
  const generatedAt = new Date(now).toISOString()

  // Candidate collection + eligibility (A3 provenance, bitemporal state, roles).
  const rawItems = options.items !== undefined ? options.items.map((row) => normalizeCandidate(row, now)) : collectItems(db, { now })
  const skipped = { no_source: 0, self_generated: 0, inactive: 0 }
  // `--origin` is an explicit narrowing of the *input set*, applied before the
  // fixed pipeline: it never changes the five drop stages, and with the default
  // `both` it is a no-op (authored rows are never dropped implicitly).
  let originFiltered = 0
  const eligible = []
  for (const row of rawItems) {
    if (originFilter !== 'both' && row.origin !== originFilter) {
      originFiltered += 1
      continue
    }
    const reason = eligibilityReason(row, db, now, { includeAssistant })
    if (reason === undefined) {
      eligible.push(row)
    } else {
      skipped[reason] += 1
    }
  }

  const pipeline = runPipeline(eligible, {
    evalSet,
    threshold,
    includeReference,
    includeAssistant,
    authoredRatio,
    domainRatio,
  })

  // Final privacy gate: the exported text itself must be clean (fail closed).
  const exported = sortById(pipeline.rows).map((row) => toExportRow(row, seed))
  const leaks = scanExported(exported)
  if (leaks.length > 0) {
    throw new FlywheelError(
      `export aborted: ${leaks.length} exported row(s) still match the PII/secret scanner (e.g. ${leaks[0].id}:${leaks[0].field})`,
      { code: 'export_pii_leak' },
    )
  }
  const finalOverlap = evalOverlap(exported, evalSet)
  if (finalOverlap.grams > 0) {
    throw new FlywheelError(
      `export aborted: ${finalOverlap.rows} exported row(s) still share a ${NGRAM}-gram with eval/items (e.g. ${finalOverlap.samples[0].id}:${finalOverlap.samples[0].gram})`,
      { code: 'export_contamination' },
    )
  }
  const trainRows = exported.filter((row) => row.split === 'train')
  const valRows = exported.filter((row) => row.split === 'val')

  const trainContent = jsonl(trainRows)
  const devContent = jsonl(valRows)
  const fileStats = (name, content, rows) => ({
    name,
    rows,
    bytes: Buffer.byteLength(content, 'utf8'),
    sha256: sha256(content),
  })
  const files = [fileStats('train.jsonl', trainContent, trainRows.length), fileStats('dev.jsonl', devContent, valRows.length)]

  const manifestContext = {
    seed,
    now,
    generatedAt,
    dryRun,
    originFilter,
    dbPath: db.path,
    dbFingerprint,
    evalSet,
    trainRows,
    valRows,
    files,
    filters: pipeline.filters,
    skipped,
    contamination: pipeline.contamination,
    pii: pipeline.pii,
    lowReasons: pipeline.lowReasons,
    threshold,
    candidateCount: rawItems.length,
    eligibleCount: eligible.length,
    originFiltered,
    finalOverlap,
    includeReference,
    includeAssistant,
    authoredRatio,
    domainRatio,
  }
  // The datasheet appendix embeds the JSONL hashes; its own hash is known only
  // after rendering, so render first and add the datasheet entry afterwards.
  const manifestDraft = buildManifest({ ...manifestContext, files })
  const datasheet = renderDatasheet(template, {
    now,
    seed,
    dbPath: db.path,
    out,
    evalSet,
    manifest: manifestDraft,
    generatedAt,
  })
  files.push({ name: 'datasheet.md', rows: null, bytes: Buffer.byteLength(datasheet, 'utf8'), sha256: sha256(datasheet) })
  const manifest = buildManifest({ ...manifestContext, files })
  const manifestContent = `${JSON.stringify(manifest, null, 2)}\n`

  let written = false
  if (!dryRun) {
    mkdirSync(out, { recursive: true })
    writeFileSync(join(out, 'train.jsonl'), trainContent)
    writeFileSync(join(out, 'dev.jsonl'), devContent)
    writeFileSync(join(out, 'datasheet.md'), datasheet)
    writeFileSync(join(out, 'manifest.json'), manifestContent)
    written = true
  }

  return {
    manifest,
    train: trainRows,
    val: valRows,
    datasheet,
    files: [
      ...files,
      { name: 'manifest.json', rows: null, bytes: Buffer.byteLength(manifestContent, 'utf8'), sha256: sha256(manifestContent) },
    ],
    written,
    out,
  }
}

/* ------------------------------------------------------------------ CLI */

const USAGE = `usage: node train/export.mjs --db <flywheel.db> --out <dir> [options]

options:
  --db <path>      input Flywheel database (opened read-only)
  --out <dir>      output directory (train.jsonl, dev.jsonl, datasheet.md, manifest.json)
  --format jsonl   output format (only jsonl; default jsonl)
  --dry-run        compute statistics only; write nothing (do not even mkdir)
  --seed <n>       split/determinism seed (default 7)
  --now <ms>       export timestamp in epoch milliseconds (default: Date.now())
  --origin <kind>  authored|observed|both (default both): narrow the export by
                   origin; both keeps authored+observed and never drops authored
                   rows. The choice is recorded in manifest.origin_filter.
  --include-reference   include quality C rows (Reference/index titles) in the
                   Dataset; default excludes C and D. Recorded in manifest.
  --include-assistant   include role=assistant rows; default only user/tool
                   (§12.1 Curse of Recursion). Recorded in manifest.
  --authored-ratio <n>  max authored share when observed rows exist (default 0.6)
  --domain-ratio <n>    max share of one named domain (default 0.4)`

export function parseArgs(argv) {
  const options = { format: 'jsonl', dryRun: false, seed: 7 }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => {
      index += 1
      if (index >= argv.length) throw new FlywheelError(`missing value for ${arg}`, { code: 'export_arg' })
      return argv[index]
    }
    if (arg === '--db') options.db = next()
    else if (arg === '--out') options.out = next()
    else if (arg === '--format') options.format = next()
    else if (arg === '--seed') options.seed = Number(next())
    else if (arg === '--now') options.now = Number(next())
    else if (arg === '--origin') options.origin = next()
    else if (arg === '--include-reference') options.includeReference = true
    else if (arg === '--include-assistant') options.includeAssistant = true
    else if (arg === '--authored-ratio') options.authoredRatio = Number(next())
    else if (arg === '--domain-ratio') options.domainRatio = Number(next())
    else if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else throw new FlywheelError(`unknown argument: ${arg}`, { code: 'export_arg' })
  }
  if (options.origin !== undefined && !ORIGIN_FILTERS.includes(options.origin)) {
    throw new FlywheelError(`--origin must be one of ${ORIGIN_FILTERS.join('|')} (got ${options.origin})`, { code: 'export_arg' })
  }
  return options
}

function printSummary(result, options) {
  const manifest = result.manifest
  const lines = []
  lines.push(`flywheel dataset export (${GENERATOR_VERSION} / ${FORMAT})`)
  lines.push(`  db:          ${manifest.input.db}  (user_version=${manifest.input.user_version}, fingerprint=${manifest.input.fingerprint.slice(0, 16)}…)`)
  lines.push(`  eval corpus: ${manifest.eval.dir}  (${manifest.eval.items} items, ${manifest.eval.docs} texts, ${manifest.eval.grams} 13-grams)`)
  lines.push(`  now:         ${manifest.now} (${manifest.generated_at})   seed: ${manifest.seed}`)
  lines.push(`  candidates:  ${manifest.counts.candidates}  →  eligible ${manifest.counts.eligible}  →  exported ${manifest.rows.total} (train ${manifest.rows.train} / val ${manifest.rows.val})`)
  const byOrigin = manifest.rows.by_origin
  lines.push(
    `  origin:      ${manifest.rows.total} = authored ${byOrigin.authored ?? 0} + observed ${byOrigin.observed ?? 0}` +
      `  (authored_ratio ${manifest.rows.authored_ratio}; filter ${manifest.origin_filter}, filtered ${manifest.counts.origin_filtered})`,
  )
  const filterLine = manifest.filters
    .map((filter) => `${filter.name} ${filter.dropped}`)
    .join(' | ')
  lines.push(`  filters:     ${filterLine}`)
  lines.push(
    `  skipped:     no_source ${manifest.skipped.no_source} | self_generated ${manifest.skipped.self_generated} | inactive ${manifest.skipped.inactive}`,
  )
  lines.push(`  contamination: 13-gram overlap ${manifest.contamination.overlap} (checked ${manifest.contamination.checked_rows} rows, dropped ${manifest.contamination.dropped})`)
  const maskKinds = Object.entries(manifest.pii.mask_kinds).map(([kind, count]) => `${kind}:${count}`).join(' / ') || 'none'
  lines.push(`  pii:         masked ${manifest.pii.masked_rows} row(s) [${maskKinds}] | rescan dropped ${manifest.pii.rescan_dropped} | leaks ${manifest.pii.leaks}`)
  lines.push(`  low quality: ${manifest.low_quality.dropped} dropped [${Object.entries(manifest.low_quality.reasons).map(([kind, count]) => `${kind}:${count}`).join(' / ') || 'none'}]`)
  lines.push(`  quality:     ${Object.entries(manifest.rows.by_quality).map(([tier, count]) => `${tier}:${count}`).join(' / ') || 'none'}  (include_reference=${manifest.options.include_reference}, include_assistant=${manifest.options.include_assistant})`)
  lines.push(`  role:        ${Object.entries(manifest.rows.by_role).map(([role, count]) => `${role}:${count}`).join(' / ') || 'none'}`)
  lines.push(`  dropped:     ${Object.entries(manifest.dropped_by_reason).map(([reason, count]) => `${reason}:${count}`).join(' / ') || 'none'}`)
  if (options.dryRun) {
    lines.push(`  out:         ${options.out ?? '(none)'}  (dry run — nothing written)`)
  } else {
    lines.push(`  out:         ${result.out}`)
    for (const file of result.files) {
      lines.push(`    ${file.name.padEnd(14)} ${String(file.rows ?? '—').padStart(5)} rows  ${String(file.bytes).padStart(7)} B  sha256 ${file.sha256}`)
    }
  }
  return lines.join('\n')
}

/**
 * CLI entry point. Returns the process exit code (0 ok, 1 failure).
 * @param {string[]} argv
 */
export function main(argv = process.argv.slice(2)) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    console.error(`export failed: ${error.message}\n\n${USAGE}`)
    return 2
  }
  if (options.help) {
    console.log(USAGE)
    return 0
  }
  if (options.db === undefined || options.out === undefined) {
    console.error(`export failed: --db and --out are required\n\n${USAGE}`)
    return 2
  }
  let db
  try {
    db = openDb(options.db, { readOnly: true })
    const result = exportDataset(db, {
      out: options.out,
      now: options.now,
      seed: options.seed,
      format: options.format,
      dryRun: options.dryRun,
      origin: options.origin,
    })
    console.log(printSummary(result, options))
    return 0
  } catch (error) {
    console.error(`export failed: ${error.message}`)
    return 1
  } finally {
    if (db !== undefined) db.close()
  }
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) process.exitCode = main(process.argv.slice(2))
