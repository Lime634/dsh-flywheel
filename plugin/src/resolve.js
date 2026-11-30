/**
 * Entity resolution and the pure bitemporal merge decision
 * (ARCHITECTURE §5.1, §8.3; WBS T3.3/T3.6).
 *
 * Two halves:
 * - pure helpers: candidateEntities / entityKey / mergeDrafts / decideDraft
 * - db-taking runners: upsertEntities / resolveEntity (never opens a database)
 *
 * Alias merging follows §8.3: surface normalization (case, quotes, separators)
 * + a small controlled bilingual alias table + edit distance ≤1 for latin names
 * *when the caller asserts co-occurrence* (`ctx`), which is what stops
 * `pnpm`/`npm` (both tool names, distance 1) from ever collapsing.
 */

import { normalizeText, shortHash } from './text.js'

/** Tools/executables that must never be fuzzy-merged with each other. */
const TOOL_NAMES = new Set([
  'bash', 'edit', 'read', 'write', 'ls', 'grep', 'find', 'curl', 'git', 'node', 'npm',
  'pnpm', 'yarn', 'uv', 'pip', 'python', 'cargo', 'rustc', 'make', 'cmake', 'docker',
  'sqlite', 'sqlite3', 'postgres', 'postgresql', 'mysql', 'redis', 'vite', 'webpack',
  'rollup', 'esbuild', 'zstd', 'jq', 'tar', 'sed', 'awk', 'deno', 'bun',
])

/** Controlled Chinese↔English aliases (only stable technical terms). */
const ALIASES = new Map([
  ['飞轮', 'flywheel'],
  ['记忆飞轮', 'flywheel'],
  ['记忆飞轮项目', 'flywheel'],
  ['节点', 'node'],
  ['数据库', 'database'],
  ['包管理器', 'package-manager'],
  ['索引', 'index'],
])

/** Entity types per §8.3. */
export const ENTITY_TYPES = Object.freeze(['person', 'project', 'file', 'tool', 'concept', 'org'])

const FILE_RE = /(?:^|[\s"'`(（「【,])((?:~|\.{1,2})?(?:\/|\\)[^\s"'`()（）[\]「」【】，。；;：:]+|[A-Za-z]:\\[^\s"'`]+)/g
const PACKAGE_RE = /@[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*/g
const BOOK_RE = /《([^》]{1,40})》/g
const UPPER_RE = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g
const CAMEL_RE = /\b[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+\b/g
const SNAKE_RE = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g
const DOTTED_RE = /\b[a-z][a-z0-9]*(?:[.:][a-z][a-z0-9]*)+\b/gi
const CAP_RE = /\b[A-Z][a-z]+(?:[ -][A-Z][a-z]+)*\b/g
const CAP_STOP = new Set(['the', 'a', 'an', 'i', 'if', 'this', 'that', 'we', 'you', 'it', 'note', 'when', 'then'])

const QUOTES = /[`"'“”‘’《》「」【】]/g
const TRIM_PUNCT = /[.,;:!?，。；：！？、)\]】」》]+$/

/** Is the string path-shaped (so its key keeps path separators)? */
export function isPath(value) {
  const text = String(value ?? '')
  return /^(?:~|\.{1,2})?[\/\\]/.test(text) || /^[A-Za-z]:\\/.test(text)
}

/** Trim quotes/punctuation and collapse whitespace in a surface form. */
export function cleanName(value) {
  return normalizeText(String(value ?? ''))
    .replace(QUOTES, '')
    .replace(TRIM_PUNCT, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Normalized alias key for an entity (§8.3: case folding + controlled aliases).
 * Paths are folded as POSIX paths; everything else lowercases and collapses
 * separators. Chinese aliases resolve through `ALIASES`.
 */
export function entityKey(name, type = 'concept') {
  let key = cleanName(name).toLowerCase()
  if (key.length === 0) return ''
  if (type === 'file' || isPath(key)) {
    return key.replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/+$/, '')
  }
  key = key.replace(/^(?:the|a|an)\s+/, '')
  key = key.replace(/[\s_-]+/g, ' ')
  const alias = ALIASES.get(key)
  return alias === undefined ? key : alias
}

/** Classify one surface form into an entity type (§8.3). */
export function classifyEntity(name) {
  const value = cleanName(name)
  if (value.length === 0) return 'concept'
  if (isPath(value) || /\.[A-Za-z0-9]{1,8}$/.test(value) && value.includes('/')) return 'file'
  const lower = value.toLowerCase()
  if (TOOL_NAMES.has(lower)) return 'tool'
  return 'concept'
}

/**
 * Candidate entity mentions, in surface order (§8.3: files, identifiers, proper
 * nouns, tool names).
 * @param {string} text
 * @returns {Array<{name: string, type: string}>}
 */
export function candidateEntities(text) {
  const input = String(text ?? '')
  const out = []
  const seen = new Set()
  const push = (name, type) => {
    const display = cleanName(name)
    if (display.length === 0) return
    const kind = ENTITY_TYPES.includes(type) ? type : 'concept'
    const key = `${kind}:${entityKey(display, kind)}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ name: display, type: kind })
  }
  for (const match of input.matchAll(FILE_RE)) push(match[1], 'file')
  for (const match of input.matchAll(PACKAGE_RE)) push(match[0], 'concept')
  for (const match of input.matchAll(BOOK_RE)) push(match[1], 'concept')
  for (const match of input.matchAll(UPPER_RE)) push(match[0], 'concept')
  for (const match of input.matchAll(CAMEL_RE)) push(match[0], 'concept')
  for (const match of input.matchAll(SNAKE_RE)) push(match[0], 'concept')
  for (const match of input.matchAll(DOTTED_RE)) push(match[0], 'concept')
  for (const match of input.matchAll(CAP_RE)) {
    if (CAP_STOP.has(match[0].toLowerCase())) continue
    push(match[0], classifyEntity(match[0]))
  }
  for (const token of input.split(/[^A-Za-z0-9@._/-]+/)) {
    if (token.length > 0 && TOOL_NAMES.has(token.toLowerCase())) push(token, 'tool')
  }
  return out
}

/** Levenshtein distance with an early-exit bound (small strings only). */
export function editDistance(a, b, { max = 2 } = {}) {
  const left = String(a ?? '')
  const right = String(b ?? '')
  if (left === right) return 0
  if (Math.abs(left.length - right.length) > max) return max + 1
  let previous = Array.from({ length: right.length + 1 }, (_, i) => i)
  for (let i = 1; i <= left.length; i += 1) {
    const current = [i]
    let rowMin = i
    for (let j = 1; j <= right.length; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1
      current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + cost)
      if (current[j] < rowMin) rowMin = current[j]
    }
    if (rowMin > max) return max + 1
    previous = current
  }
  return previous[right.length]
}

/**
 * Edit-distance ≤1 alias collapse, gated exactly as §8.3 requires:
 * same co-occurrence context, latin-only, length ≥5, and never tool names.
 */
export function fuzzyAliasMatch(existing, incoming, { ctx, type } = {}) {
  if (ctx === undefined) return false
  if (type === 'file') return false
  const a = entityKey(existing, type)
  const b = entityKey(incoming, type)
  if (a === b) return false
  if (!/^[a-z][a-z0-9 -]*$/.test(a) || !/^[a-z][a-z0-9 -]*$/.test(b)) return false
  if (Math.min(a.length, b.length) < 5) return false
  if (TOOL_NAMES.has(a) || TOOL_NAMES.has(b)) return false
  return editDistance(a, b, { max: 1 }) <= 1
}

function parseAliases(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : []
  } catch {
    return []
  }
}

function entityRowByKey(db, kind, key) {
  const rows = db.all('SELECT id, name, type, aliases, first_seen, last_seen FROM entity WHERE type = ? ORDER BY id', kind)
  for (const row of rows) {
    if (entityKey(row.name, kind) === key) return row
    for (const alias of parseAliases(row.aliases)) {
      if (entityKey(alias, kind) === key) return row
    }
  }
  return undefined
}

function resolveOne(db, name, type, options = {}) {
  const display = cleanName(name)
  if (display.length === 0) return undefined
  const kind = ENTITY_TYPES.includes(type) ? type : classifyEntity(display)
  const key = entityKey(display, kind)
  if (key.length === 0) return undefined
  const now = Number(options.now ?? options.first_seen ?? Date.now())
  const nowMs = Number.isFinite(now) ? now : Date.now()

  let row = entityRowByKey(db, kind, key)
  if (row === undefined && options.ctx !== undefined) {
    for (const candidate of db.all('SELECT id, name, type, aliases, first_seen, last_seen FROM entity WHERE type = ? ORDER BY id', kind)) {
      if (fuzzyAliasMatch(candidate.name, display, { ctx: options.ctx, type: kind })) {
        row = candidate
        break
      }
    }
  }

  if (row === undefined) {
    const id = `e_${shortHash(`${kind}:${key}`)}`
    const firstSeen = Number(options.first_seen ?? nowMs)
    db.run(
      'INSERT OR IGNORE INTO entity(id, name, type, aliases, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?)',
      id,
      display,
      kind,
      '[]',
      firstSeen,
      nowMs,
    )
    return { id, name: display, type: kind, created: true }
  }

  // Keep the first surface form as the canonical display name; every other
  // spelling is remembered as an alias (evidence for T3.3).
  if (display !== row.name) {
    const aliases = parseAliases(row.aliases)
    if (!aliases.includes(display)) {
      aliases.push(display)
      db.run('UPDATE entity SET aliases = ? WHERE id = ?', JSON.stringify(aliases), row.id)
    }
  }
  if (Number(row.last_seen ?? 0) < nowMs) {
    db.run('UPDATE entity SET last_seen = ? WHERE id = ?', nowMs, row.id)
  }
  return { id: row.id, name: row.name, type: kind, created: false }
}

/**
 * Find or create one entity, merging aliases.
 * @param {import('./db.js').Db} db
 * @param {string} name surface form
 * @param {string} [type]
 * @param {{now?: number, ctx?: string, first_seen?: number}} [options]
 * @returns {{id: string, name: string, type: string, created: boolean} | undefined}
 */
export function resolveEntity(db, name, type, options = {}) {
  return resolveOne(db, name, type, options)
}

/**
 * Upsert a batch of `{name, type, ctx?, first_seen?, last_seen?}` mentions.
 * @returns {Array<{id: string, name: string, type: string}>}
 */
export function upsertEntities(db, entities = []) {
  const out = []
  for (const item of entities) {
    if (item === null || typeof item !== 'object') continue
    const resolved = resolveOne(db, item.name, item.type, {
      now: item.last_seen ?? item.first_seen,
      first_seen: item.first_seen,
      ctx: item.ctx,
    })
    if (resolved === undefined) continue
    out.push({ id: resolved.id, name: resolved.name, type: resolved.type })
  }
  return out
}

/** Source-kind priority for conflict resolution (§5.1). Higher wins. */
export const PRIORITY = Object.freeze({
  user_assert: 5,
  tool_output: 4,
  doc: 3,
  assistant_claim: 2,
  inferred: 1,
})

/** Deterministic fact id: repo replay / retry safe. */
export function factId(draft) {
  const validFrom = Number(draft?.valid_from ?? 0)
  return `f_${shortHash(
    `${draft?.subject}|${draft?.predicate}|${draft?.object}|${draft?.polarity ?? 1}|${validFrom}|${draft?.source_ref ?? ''}`,
  )}`
}

function priorityOf(sourceKind) {
  return PRIORITY[String(sourceKind)] ?? PRIORITY.inferred
}

function newerThan(a, b) {
  return Number(a.valid_from ?? 0) > Number(b.valid_from ?? 0)
}

function closeRow(row, validTo, status, supersededBy) {
  return { id: row.id, valid_to: validTo, status, superseded_by: supersededBy }
}

/**
 * Pure bitemporal decision for one incoming draft against the currently
 * effective rows of the same (subject, predicate) (§5.1).
 *
 * - same object again                → noop (idempotent replay)
 * - retraction / negative of a known → retract (close old as `retracted`)
 * - higher priority, or equal newer  → supersede (close old, insert new)
 * - otherwise                        → contest (insert the loser as `contested`)
 *
 * @param {Array<Record<string, any>>} active currently effective rows
 * @param {Record<string, any>} draft
 * @returns {{action: 'insert'|'noop'|'supersede'|'contest'|'retract',
 *   closed: Array<{id: string, valid_to: number, status: string, superseded_by: string|null}>,
 *   insert?: Record<string, any>, status?: string, id?: string, existing?: any, reason: string}}
 */
export function decideDraft(active, draft, { now } = {}) {
  const validFrom = Number(draft.valid_from ?? now ?? 0)
  const polarity = Number(draft.polarity ?? 1) === 0 ? 0 : 1
  const rows = (Array.isArray(active) ? active : []).filter((row) => {
    if (row === null || typeof row !== 'object') return false
    if (row.subject !== draft.subject || row.predicate !== draft.predicate) return false
    if (row.status !== undefined && row.status !== 'active') return false
    return row.valid_to === null || row.valid_to === undefined || Number(row.valid_to) > validFrom
  })
  const id = factId({ ...draft, valid_from: validFrom })
  const object = String(draft.object ?? '')

  if (draft.retracts === true) {
    const targets = rows.filter((row) => object.length === 0 || row.object === object)
    if (targets.length === 0) return { action: 'noop', closed: [], reason: 'nothing to retract' }
    return {
      action: 'retract',
      closed: targets.map((row) => closeRow(row, validFrom, 'retracted', null)),
      reason: 'retraction',
    }
  }

  const exact = rows.find((row) => row.object === object && Number(row.polarity ?? 1) === polarity)
  if (exact !== undefined) {
    if (polarity === 0) {
      return { action: 'retract', closed: [closeRow(exact, validFrom, 'retracted', null)], reason: 'negative repeat' }
    }
    return { action: 'noop', closed: [], existing: exact, reason: 'same assertion already active' }
  }

  const positive = rows.find((row) => row.object === object && Number(row.polarity ?? 1) === 1)
  if (polarity === 0 && positive !== undefined) {
    return { action: 'retract', closed: [closeRow(positive, validFrom, 'retracted', null)], reason: 'negative claim' }
  }

  if (rows.length === 0) {
    return { action: 'insert', closed: [], id, insert: draft, status: 'active', reason: 'no active version' }
  }

  // Conflict: same (subject, predicate), different object. Highest priority
  // wins; priority ties are broken by valid time (newer wins).
  const best = rows.reduce((winner, row) => {
    if (priorityOf(row.source_kind) > priorityOf(winner.source_kind)) return row
    if (priorityOf(row.source_kind) < priorityOf(winner.source_kind)) return winner
    if (newerThan(row, winner)) return row
    if (newerThan(winner, row)) return winner
    return String(row.id) < String(winner.id) ? row : winner
  })
  const incomingPriority = priorityOf(draft.source_kind)
  const bestPriority = priorityOf(best.source_kind)
  const wins = incomingPriority > bestPriority || (incomingPriority === bestPriority && validFrom > Number(best.valid_from ?? 0))

  if (wins) {
    return {
      action: 'supersede',
      // §5.1: closing = valid_to + superseded_by; status stays 'active' and the
      // effective-version filter is valid_to IS NULL (§9.2 hard filter).
      closed: rows.map((row) => closeRow(row, validFrom, row.status ?? 'active', id)),
      id,
      insert: draft,
      status: 'active',
      reason: `priority ${incomingPriority} >= ${bestPriority}, newer=${validFrom > Number(best.valid_from ?? 0)}`,
    }
  }
  return {
    action: 'contest',
    closed: [],
    id,
    insert: { ...draft, status: 'contested' },
    status: 'contested',
    existing: best,
    reason: `loser of conflict (priority ${incomingPriority} < ${bestPriority})`,
  }
}

/**
 * Pure batch merge: fold incoming drafts over `existing` rows and return the
 * decisions that the db layer (`temporal.applyMerge`) should persist.
 * @param {Array<Record<string, any>>} existing fact rows (or drafts with ids)
 * @param {Array<Record<string, any>>} incoming drafts
 */
export function mergeDrafts(existing = [], incoming = []) {
  const working = (Array.isArray(existing) ? existing : []).map((row) => ({ ...row }))
  const decisions = []
  for (const draft of Array.isArray(incoming) ? incoming : []) {
    if (draft === null || typeof draft !== 'object') continue
    const decision = decideDraft(working, draft, { now: draft.valid_from })
    decisions.push(decision)
    for (const closed of decision.closed) {
      const row = working.find((item) => item.id === closed.id)
      if (row !== undefined) {
        row.valid_to = closed.valid_to
        row.status = closed.status
        row.superseded_by = closed.superseded_by
      }
    }
    if (decision.insert !== undefined && decision.action !== 'retract' && decision.action !== 'noop') {
      working.push({ ...decision.insert, id: decision.id, valid_to: null, status: decision.status })
    }
  }
  return decisions
}
