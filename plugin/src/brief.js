/**
 * `/flywheel brief` — the handover Brief compiler (ARCHITECTURE §1.5, §10.2,
 * WBS-T10.5).
 *
 * The Brief is one of the three projections of the same library (§0 of
 * WBS-T10): a short, human/LLM-readable "onboarding handover" in Markdown.
 *
 * Hard gates (G10.1):
 * - only `quality IN ('A','B')` + `origin='authored'` + active/unexpired/
 *   unquarantined rows — index titles (C) and junk (D) never appear;
 * - every line is a fact line, never a heading (a heading-shaped body is
 *   dropped even if a caller forced quality A/B);
 * - 禁项 (bans) come first: the Lost-in-the-Middle / LLMLingua order keeps the
 *   constraints at the head and tail of the document;
 * - at most 2000 estimated tokens, trimmed by whole lines in the fixed order
 *   project status → manual → bans → cards (bans are the last to go);
 * - every line ends with `（来源 <source_ref> · <YYYY-MM-DD>）`;
 * - same database + same `now` → same bytes and hash.
 *
 * Section quotas (§3.3): 名片 ≤5, 操作手册 3–5, 禁项 ≤5, 项目状态 ≤5; inside a
 * section an MMR pass (λ=0.7) prefers diverse lines over near-duplicates.
 */

import { estimateTokens, segmentText, sha256 } from './text.js'
import { isHeading, qualityRank } from './quality.js'

/** Default token budget of one Brief (§1.5: ≤2k token). */
export const BRIEF_MAX_TOKENS = 2000

/** Floor for authored facts (unchanged from T9.3). */
export const BRIEF_MIN_CONFIDENCE = 0.5

/** Section quotas (WBS-T10 §3.3). */
export const BRIEF_CARDS_MAX = 5
export const BRIEF_MANUAL_MAX = 5
export const BRIEF_MANUAL_MIN = 3
export const BRIEF_BANS_MAX = 5
export const BRIEF_STATUS_MAX = 5

/** λ of the in-section MMR pass. */
export const BRIEF_MMR_LAMBDA = 0.7

export const BRIEF_TITLE = '# 交接包 Brief（quality A/B）'

/**
 * Fixed section order: 禁项 first (G10.1), then 名片, 操作手册, 项目状态 and the
 * source table. The panel and tests rely on this order.
 */
export const BRIEF_SECTIONS = Object.freeze(['禁项', '名片', '操作手册', '项目状态', '来源与日期'])

export const BRIEF_EMPTY_LINE = '（暂无）'

/**
 * Trimming priority when the budget is exceeded: 项目状态 tail → 操作手册 tail
 * → 禁项 tail → 名片 tail. Bans are trimmed only after the softer sections, so
 * a constraint never disappears while prose remains.
 */
export const BRIEF_TRIM_ORDER = Object.freeze(['status', 'manual', 'bans', 'cards'])

const MANUAL_PREDICATES = new Set([
  'note',
  'decides',
  'prefers',
  'uses',
  'depends_on',
  'works_on',
  'procedure',
])

const BAN_PREDICATES = new Set(['rejects'])

const BAN_RE =
  /(不要|不能|禁止|禁用|不许|避免|绝不|必须|(?<![类级特区分性])别|never|avoid|forbid|don't|do\s+not|must\s+not|should\s+not|stop\s+using|not\s+use)/i

const FEATURE_RE =
  /(当|如果|若|一旦|遇到|出现|先|再|然后|回退|退回|降级|兜底|否则|重试|重跑|不行就|when|if|whenever|then|otherwise|fallback|retry|rollback|revert)/i

const STATUS_RE =
  /(目标|计划|待办|进行中|已完成|完成度|里程碑|进度|阶段|阻塞|goal|todo|milestone|status|plan|wip|deadline|blocked)/i

const IDENTITY_RE = /(identity|role|name|称呼|角色|身份|名字|昵称|职业|简历|语言|中文|英文|母语)/i
const STACK_RE =
  /(use|uses|tool|stack|version|runtime|project|deps|dependency|lang|工具|版本|技术栈|项目|依赖|库|框架|node|python|sqlite|git|pnpm|npm)/i
const STYLE_RE = /(prefer|preference|style|tone|format|风格|语气|格式|简洁|啰嗦|偏好|习惯)/i

const USER_SUBJECT = /^(user|用户|我|本人|me|i)$/i

const PREDICATE_ZH = Object.freeze({
  uses: '使用',
  depends_on: '依赖',
  decides: '决定',
  prefers: '偏好',
  rejects: '拒绝',
  is: '是',
  has: '有',
  note: '笔记',
  works_on: '在做',
  failed_with: '失败于',
  knows: '了解',
})

function finite(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

function clampInt(value, min, max, fallback) {
  const number = finite(value)
  if (number === undefined) return fallback
  return Math.min(max, Math.max(min, Math.floor(number)))
}

function clamp01(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return 0
  return Math.min(1, Math.max(0, number))
}

function clean(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
}

function dateOf(ms) {
  const stamp = finite(ms)
  if (stamp === undefined) return 'unknown'
  try {
    return new Date(stamp).toISOString().slice(0, 10)
  } catch {
    return 'unknown'
  }
}

export function briefHash(markdown) {
  return sha256(String(markdown ?? '')).slice(0, 16)
}

function bodyOf(entry) {
  if (entry.predicate === 'note') return entry.object
  const label = PREDICATE_ZH[entry.predicate] ?? entry.predicate
  if (entry.subject.length === 0 || USER_SUBJECT.test(entry.subject)) return `${label}：${entry.object}`
  return `${entry.subject} ${label}：${entry.object}`
}

function isBan(entry) {
  if (BAN_PREDICATES.has(entry.predicate)) return true
  return BAN_RE.test(`${entry.subject} ${entry.object}`)
}

function isManual(entry) {
  return MANUAL_PREDICATES.has(entry.predicate)
}

function isStatus(entry) {
  return STATUS_RE.test(`${entry.subject} ${entry.object}`)
}

function cardRank(entry) {
  const haystack = `${entry.predicate} ${entry.subject} ${entry.object}`
  if (IDENTITY_RE.test(haystack)) return 0
  if (STACK_RE.test(haystack)) return 1
  if (STYLE_RE.test(haystack)) return 2
  return 3
}

function cite(entry) {
  return `（来源 ${entry.ref} · ${entry.date}）`
}

function factLines(lines) {
  return lines.map((line) => `- ${line.body}${cite(line.entry)}`)
}

/* ------------------------------------------------------------- diversity */

function tokenSet(text) {
  return new Set(segmentText(clean(text)).split(' ').filter((token) => token.length > 0))
}

function jaccardSets(left, right) {
  if (left.size === 0 && right.size === 0) return 0
  let intersection = 0
  const [small, large] = left.size <= right.size ? [left, right] : [right, left]
  for (const token of small) if (large.has(token)) intersection += 1
  return intersection / (left.size + right.size - intersection)
}

/**
 * Deterministic MMR selection inside one section (WBS-T10 §3.3 step 3).
 * The first pick is the highest-priority line; every next pick maximizes
 * `λ·priority − (1−λ)·maxSimilarity` to the already picked lines. Ties fall back
 * to the existing order (`valid_from DESC, id ASC`), so the output is stable.
 */
function mmrSelect(lines, k, lambda = BRIEF_MMR_LAMBDA) {
  const limit = Math.max(0, Math.floor(Number(k) || 0))
  if (lines.length <= limit) return lines
  const items = lines.map((line, index) => ({
    line,
    index,
    tokens: tokenSet(line.body),
    priority: line.priority ?? 0.5,
  }))
  const picked = []
  const remaining = [...items]
  while (picked.length < limit && remaining.length > 0) {
    let bestIndex = 0
    let bestScore = -Infinity
    for (let index = 0; index < remaining.length; index += 1) {
      const item = remaining[index]
      let similarity = 0
      for (const prior of picked) similarity = Math.max(similarity, jaccardSets(item.tokens, prior.tokens))
      const score = lambda * item.priority - (1 - lambda) * similarity
      if (score > bestScore + 1e-12) {
        bestScore = score
        bestIndex = index
      }
    }
    picked.push(remaining[bestIndex])
    remaining.splice(bestIndex, 1)
  }
  // Render in the section's natural (SQL) order after selection, not MMR order.
  return picked.sort((a, b) => a.index - b.index).map((item) => item.line)
}

/* -------------------------------------------------------------- assembly */

function priorityOf(entry, maxValidFrom) {
  const tier = (qualityRank(entry.quality) / 3) * 0.5
  const recency = maxValidFrom > 0 ? clamp01(entry.validFrom / maxValidFrom) * 0.3 : 0
  const confidence = clamp01(entry.confidence) * 0.2
  return tier + recency + confidence
}

function assemble(entries, { maxCards, maxManual, maxBans, maxStatus, now }) {
  const bans = []
  const manualFeatured = []
  const manualPlain = []
  const cardPool = []
  const statusPool = []
  const seen = new Set()
  const maxValidFrom = entries.reduce((max, entry) => Math.max(max, Number(entry.validFrom) || 0), 0)

  for (const entry of entries) {
    const body = bodyOf(entry)
    if (body.length === 0) continue
    // G10.1: a heading is never a Brief line, even if its tier was forced.
    if (isHeading(body)) continue
    if (seen.has(body)) continue
    seen.add(body)
    const line = { body, entry, rank: cardRank(entry), priority: priorityOf(entry, maxValidFrom) }
    if (isBan(entry)) bans.push(line)
    else if (isManual(entry) && FEATURE_RE.test(entry.object)) manualFeatured.push(line)
    else if (isStatus(entry)) statusPool.push(line)
    else if (isManual(entry)) manualPlain.push(line)
    else cardPool.push(line)
  }

  // 操作手册: featured first, topped up from plain notes to the 3-line floor.
  const manualCandidates = [...manualFeatured, ...manualPlain.filter((line) => !manualFeatured.includes(line))]
  let manual = mmrSelect(manualCandidates, maxManual)
  if (manual.length < BRIEF_MANUAL_MIN) {
    const manualIds = new Set(manual.map((line) => line.entry.id))
    const filler = [...cardPool]
      .filter((line) => isManual(line.entry))
      .filter((line) => !manualIds.has(line.entry.id))
      .slice(0, BRIEF_MANUAL_MIN - manual.length)
    manual = [...manual, ...filler]
  }
  const manualIds = new Set(manual.map((line) => line.entry.id))
  const leftover = manualPlain.filter((line) => !manualIds.has(line.entry.id))

  // 名片: slot rank first, then the remaining plain notes, MMR-capped at 5.
  const orderedCards = [...cardPool].sort((a, b) => a.rank - b.rank)
  const cards = mmrSelect([...orderedCards, ...leftover], maxCards)
  const bansLines = mmrSelect(bans, maxBans)
  const status = mmrSelect(statusPool, maxStatus)

  return { cards, manual, bans: bansLines, status }
}

function sourceLines(entries) {
  const byRef = new Map()
  for (const entry of entries) {
    const current = byRef.get(entry.ref)
    if (current === undefined) {
      byRef.set(entry.ref, { ref: entry.ref, count: 1, date: entry.date })
      continue
    }
    current.count += 1
    if (entry.date > current.date) current.date = entry.date
  }
  return [...byRef.values()]
    .sort((a, b) => (a.date === b.date ? a.ref.localeCompare(b.ref) : a.date < b.date ? 1 : -1))
    .map((row) => `- ${row.ref}（${row.count} 条 · ${row.date}）`)
}

function keptEntries(state) {
  return [...state.bans, ...state.cards, ...state.manual, ...state.status].map((line) => line.entry)
}

function render(state, generatedDate) {
  const entries = keptEntries(state)
  const sources = new Set(entries.map((entry) => entry.ref))
  const sections = [
    { title: '禁项', lines: factLines(state.bans) },
    { title: '名片', lines: factLines(state.cards) },
    { title: '操作手册', lines: factLines(state.manual) },
    { title: '项目状态', lines: factLines(state.status) },
    { title: '来源与日期', lines: sourceLines(entries) },
  ]
  const out = [
    BRIEF_TITLE,
    '',
    `> 只收录 quality=A/B 且 origin=authored 的人写/审校记忆；C（索引标题）与 observed 会话采集留在 Reference/Dataset，不进本文件。生成于 ${generatedDate} · 收录 ${entries.length} 条 / ${sources.size} 个来源。`,
  ]
  for (const section of sections) {
    const lines = section.lines.length > 0 ? section.lines : [BRIEF_EMPTY_LINE]
    out.push('')
    out.push(`## ${section.title}`)
    out.push('')
    out.push(...lines)
    section.lines = lines
  }
  out.push('')
  return { markdown: out.join('\n'), sections }
}

function countOf(db, sql, ...params) {
  try {
    return Number(db.get(sql, ...params)?.n ?? 0)
  } catch {
    return 0
  }
}

/**
 * Compile the handover Brief.
 *
 * @param {any} db open Flywheel database
 * @param {{now?: number, maxTokens?: number, maxCards?: number,
 *          minConfidence?: number, maxScan?: number}} [options]
 */
export function compileBrief(db, options = {}) {
  const now = finite(options?.now) ?? Date.now()
  const maxTokens = clampInt(options?.maxTokens, 1, 1_000_000, BRIEF_MAX_TOKENS)
  const maxCards = clampInt(options?.maxCards, 0, 50, BRIEF_CARDS_MAX)
  const minConfidence = finite(options?.minConfidence) ?? BRIEF_MIN_CONFIDENCE
  const maxScan = clampInt(options?.maxScan, 1, 100_000, 5000)
  const generatedDate = dateOf(now)

  const LIVE =
    "(status = 'active' AND (valid_to IS NULL OR valid_to > ?) AND valid_from <= ? AND quarantine = 0)"
  const QUALITY = "quality IN ('A','B')"
  let rows = []
  try {
    rows = db.all(
      `SELECT id, subject, predicate, object, source_ref, confidence, valid_from, quality
         FROM fact
        WHERE origin = 'authored'
          AND ${QUALITY}
          AND ${LIVE}
          AND confidence >= ?
        ORDER BY valid_from DESC, id ASC
        LIMIT ?`,
      now,
      now,
      minConfidence,
      maxScan,
    )
  } catch {
    rows = []
  }

  const counts = {
    authored: countOf(
      db,
      `SELECT COUNT(*) AS n FROM fact WHERE origin = 'authored' AND ${LIVE} AND confidence >= ?`,
      now,
      now,
      minConfidence,
    ),
    authored_ab: countOf(
      db,
      `SELECT COUNT(*) AS n FROM fact WHERE origin = 'authored' AND ${QUALITY} AND ${LIVE} AND confidence >= ?`,
      now,
      now,
      minConfidence,
    ),
    observed: countOf(db, "SELECT COUNT(*) AS n FROM fact WHERE origin = 'observed'"),
    excluded_observed: countOf(
      db,
      `SELECT COUNT(*) AS n FROM fact WHERE origin = 'observed' AND ${LIVE}`,
      now,
      now,
    ),
    excluded_low_confidence: countOf(
      db,
      `SELECT COUNT(*) AS n FROM fact WHERE origin = 'authored' AND ${LIVE} AND confidence < ?`,
      now,
      now,
      minConfidence,
    ),
    excluded_inactive: countOf(
      db,
      `SELECT COUNT(*) AS n FROM fact WHERE origin = 'authored' AND NOT ${LIVE}`,
      now,
      now,
    ),
    excluded_quality: countOf(
      db,
      `SELECT COUNT(*) AS n FROM fact WHERE origin = 'authored' AND ${LIVE} AND quality NOT IN ('A','B')`,
      now,
      now,
    ),
    by_quality: { A: 0, B: 0 },
    excluded_headings: 0,
  }

  const entries = []
  for (const row of rows) {
    const entry = {
      id: String(row.id ?? ''),
      subject: clean(row.subject),
      predicate: clean(row.predicate).toLowerCase(),
      object: clean(row.object),
      ref: clean(row.source_ref) || 'unknown',
      date: dateOf(row.valid_from),
      validFrom: finite(row.valid_from) ?? 0,
      confidence: finite(row.confidence) ?? 0,
      quality: String(row.quality ?? 'C'),
      origin: 'authored',
    }
    if (entry.id.length === 0 || entry.object.length === 0) continue
    if (entry.quality !== 'A' && entry.quality !== 'B') continue
    // Defence in depth: even a mislabelled B row that is structurally a heading
    // must never reach the handover (G10.1: 0 heading lines).
    if (isHeading(entry.object)) {
      counts.excluded_headings += 1
      continue
    }
    counts.by_quality[entry.quality] = (counts.by_quality[entry.quality] ?? 0) + 1
    entries.push(entry)
  }

  const state = assemble(entries, {
    maxCards,
    maxManual: BRIEF_MANUAL_MAX,
    maxBans: BRIEF_BANS_MAX,
    maxStatus: BRIEF_STATUS_MAX,
    now,
  })
  let rendered = render(state, generatedDate)
  let tokens = estimateTokens(rendered.markdown)

  while (tokens > maxTokens) {
    const bucket = BRIEF_TRIM_ORDER.find((name) => state[name].length > 0)
    if (bucket === undefined) break
    state[bucket].pop()
    rendered = render(state, generatedDate)
    tokens = estimateTokens(rendered.markdown)
  }

  const kept = keptEntries(state)
  return {
    markdown: rendered.markdown,
    hash: briefHash(rendered.markdown),
    tokens,
    isEmpty: kept.length === 0,
    counts,
    sections: rendered.sections,
    headings: kept.filter((entry) => isHeading(entry.object)).length,
    facts: kept.map((entry) => ({
      id: entry.id,
      source_ref: entry.ref,
      date: entry.date,
      origin: entry.origin,
      quality: entry.quality,
    })),
  }
}
