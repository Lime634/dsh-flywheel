/**
 * Resident profile compiler (§10.2, WBS T4.6).
 *
 * Five slots with hard per-slot budgets (identity 30 / stack 50 / style 50 /
 * constraints 40 / goals 30 = 200 tokens). Only facts that are worth stating
 * as profile enter: confidence ≥ 0.7, source_kind ∈ {user_assert, tool_output},
 * never hedged/inferred. Slot order is stable (by slot name), so the compiled
 * text only changes when the underlying facts change — that is what keeps the
 * prompt prefix cacheable (§10.1).
 *
 * `version` increments only when the rendered text changes; profile_slot rows
 * carry their own version for the same reason (invariant 3 stays satisfied
 * because source_fact_ids only ever contains active facts).
 */

import { estimateTokens } from './text.js'

const DAY_MS = 86_400_000

/** Slot definitions in stable (alphabetical) order; budgets sum to 200. */
export const PROFILE_SLOTS = Object.freeze([
  { slot: 'constraints', budget: 40 },
  { slot: 'goals', budget: 30 },
  { slot: 'identity', budget: 30 },
  { slot: 'stack', budget: 50 },
  { slot: 'style', budget: 50 },
])

export const PROFILE_TOKEN_BUDGET = PROFILE_SLOTS.reduce((sum, entry) => sum + entry.budget, 0)

const SLOT_RULES = [
  {
    slot: 'constraints',
    re: /(不要|别|禁止|不许|不能|必须|避免|绝不|never|avoid|forbid|must\s+not|do\s+not|don't)/i,
  },
  {
    slot: 'style',
    re: /(prefer|preference|style|tone|format|verbose|concise|风格|语气|格式|简洁|啰嗦|偏好|习惯)/i,
  },
  {
    slot: 'goals',
    re: /(goal|objective|plan|todo|target|目标|计划|待办|打算|希望|想要)/i,
  },
  {
    slot: 'identity',
    re: /(identity|role|name|称呼|角色|身份|名字|昵称|职业|简历)/i,
  },
  {
    slot: 'stack',
    re: /(use|uses|using|tool|stack|version|runtime|project|deps|dependency|lang|工具|版本|技术栈|项目|依赖|库|框架)/i,
  },
]

const HEDGE = /(可能|也许|大概|或许|好像|似乎|也许|不确定|说不准|maybe|perhaps|probably|might|may\s+be|not\s+sure)/i
const USER_SUBJECT = /^(user|用户|我|本人|me|i)$/i

function num(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

function isEmpty(value) {
  return value === null || value === undefined || String(value).trim().length === 0
}

function classify(fact) {
  // Predicates are generic verbs (`is`, `uses`, `note`); matching them would
  // drag unrelated rows into the stack/goals slots. Slot intent lives in the
  // subject and object text.
  const haystack = `${fact.subject} ${fact.object}`
  for (const rule of SLOT_RULES) {
    if (rule.re.test(haystack)) return rule.slot
  }
  return 'stack'
}

function renderLine(fact) {
  const subject = String(fact.subject ?? '').trim()
  const predicate = String(fact.predicate ?? '').trim()
  const object = String(fact.object ?? '').trim()
  // Notes are already full sentences with a slot label; rendering their
  // `notes:<hash> note:` prefix would spend the slot budget on provenance.
  const isNote = fact.source_kind === 'note' || /^notes:/.test(subject)
  const body = isNote
    ? object
    : USER_SUBJECT.test(subject)
      ? `${predicate}: ${object}`
      : `${subject} ${predicate}: ${object}`
  return body.replace(/^(约束|风格|技术栈|身份|目标)[:：]\s*/, '').replace(/\s+/g, ' ').trim()
}

function recency(validFrom, now) {
  const start = num(validFrom)
  if (start === undefined) return 0.5
  return Math.exp(-Math.max(0, now - start) / (90 * DAY_MS))
}

function readGlobalVersion(db) {
  try {
    return Math.max(0, Math.floor(Number(db.meta('profile.version') ?? 0)) || 0)
  } catch {
    return 0
  }
}

/**
 * @param {any} db open Flywheel database
 * @param {{maxTokens?: number, now?: number}} [opts]
 * @returns {{slots: Array<{slot: string, content: string, tokens: number}>,
 *            text: string, tokens: number, version: number, sourceFactIds: string[]}}
 */
export function compile(db, opts = {}) {
  const now = num(opts?.now) ?? Date.now()
  const requested = num(opts?.maxTokens) ?? PROFILE_TOKEN_BUDGET
  const scale = Math.min(1, Math.max(0, requested) / PROFILE_TOKEN_BUDGET)
  const budgets = new Map(
    PROFILE_SLOTS.map((entry) => [entry.slot, Math.max(0, Math.floor(entry.budget * scale) - estimateTokens(`${entry.slot}: `))]),
  )

  // A profile only ever needs ~20 lines (200 tokens). The scan is bounded in
  // SQL so a pathological corpus (tens of thousands of high-confidence facts)
  // cannot turn a per-version compile into a full-table walk; ordering is
  // deterministic so `version` stays stable across runs.
  const maxScan = Math.max(1, Math.floor(Number(opts?.maxScan) || 5000))
  let facts = []
  try {
    facts = db.all(
      `SELECT id, subject, predicate, object, confidence, source_kind, origin, quality, valid_from, valid_to, status, quarantine
         FROM fact
        WHERE status = 'active'
          AND (valid_to IS NULL OR valid_to > ?)
          AND confidence >= 0.8
          AND source_kind IN ('user_assert', 'tool_output', 'note')
          AND quality IN ('A', 'B')
          AND quarantine = 0
        ORDER BY valid_from DESC, id ASC
        LIMIT ?`,
      now,
      maxScan,
    )
  } catch {
    facts = []
  }

  // Table rows, code fragments and one-word residues are extraction artifacts,
  // not profile statements. Keep the filter here (not only in SQL) so the same
  // guard applies to facts seeded by tests and by future extractors.
  const ARTIFACT = /[|]{1}|object\s*:|depends_on\s*:|\buses\s*:|^[\s*\-`#>]+|[{}<>()\uFF08\uFF09]|\*\*/
  const perSlot = new Map(PROFILE_SLOTS.map((entry) => [entry.slot, []]))
  const used = new Set()
  for (const fact of facts) {
    if (isEmpty(fact.subject) || isEmpty(fact.predicate) || isEmpty(fact.object)) continue
    if (HEDGE.test(`${fact.predicate} ${fact.object}`)) continue
    const object = String(fact.object).trim()
    if (object.length < 4 || object.length > 200) continue
    if (ARTIFACT.test(object)) continue
    const slot = classify(fact)
    const line = renderLine(fact)
    if (line.length === 0) continue
    if (used.has(`${slot}\u0000${line}`)) continue
    used.add(`${slot}\u0000${line}`)
    perSlot.get(slot).push({
      fact,
      line,
      order: (num(fact.confidence) ?? 0.7) * recency(fact.valid_from, now),
    })
  }

  const keptBySlot = new Map(PROFILE_SLOTS.map((entry) => [entry.slot, []]))
  for (const definition of PROFILE_SLOTS) {
    const entries = perSlot.get(definition.slot).sort((a, b) => b.order - a.order || a.fact.id.localeCompare(b.fact.id))
    const budget = budgets.get(definition.slot) ?? 0
    const kept = keptBySlot.get(definition.slot)
    let tokens = 0
    for (const entry of entries) {
      const lineTokens = estimateTokens(entry.line)
      if (tokens + lineTokens > budget) continue
      kept.push(entry)
      tokens += lineTokens
    }
  }

  const buildSlots = () => PROFILE_SLOTS.map((definition) => {
    const content = keptBySlot.get(definition.slot).map((entry) => entry.line).join('; ')
    return { slot: definition.slot, content, tokens: estimateTokens(content) }
  })
  let slots = buildSlots()
  let lines = slots.filter((entry) => entry.content.length > 0).map((entry) => `${entry.slot}: ${entry.content}`)
  let text = lines.join('\n')
  let tokens = estimateTokens(text)

  // Hard cap: drop whole trailing lines (degrade), never truncate mid-line.
  while (tokens > requested && lines.length > 0) {
    const lastSlotWithContent = [...PROFILE_SLOTS].reverse().find((definition) => keptBySlot.get(definition.slot).length > 0)
    if (lastSlotWithContent === undefined) break
    keptBySlot.get(lastSlotWithContent.slot).pop()
    slots = buildSlots()
    lines = slots.filter((entry) => entry.content.length > 0).map((entry) => `${entry.slot}: ${entry.content}`)
    text = lines.join('\n')
    tokens = estimateTokens(text)
  }

  const sourceFactIds = new Set()
  for (const entries of keptBySlot.values()) for (const entry of entries) sourceFactIds.add(entry.fact.id)
  const oldVersion = readGlobalVersion(db)
  const oldRows = new Map()
  try {
    for (const row of db.all('SELECT slot, content, version FROM profile_slot')) oldRows.set(row.slot, row)
  } catch {
    /* a fresh database has no rows yet */
  }
  const unchanged = oldRows.size === slots.length
    && slots.every((entry) => oldRows.get(entry.slot)?.content === entry.content)
  const version = unchanged ? oldVersion : Math.max(1, oldVersion + 1)

  if (!unchanged) {
    try {
      db.tx(() => {
        for (const entry of slots) {
          const previous = oldRows.get(entry.slot)
          const previousVersion = Math.max(0, Math.floor(Number(previous?.version ?? 0)) || 0)
          const nextVersion = previous !== undefined && previous.content === entry.content ? previousVersion : Math.max(1, previousVersion + 1)
          const ids = [...sourceFactIds].sort()
          db.run(
            `INSERT INTO profile_slot(slot, content, tokens, version, updated_at, source_fact_ids)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(slot) DO UPDATE SET
               content = excluded.content,
               tokens = excluded.tokens,
               version = excluded.version,
               updated_at = excluded.updated_at,
               source_fact_ids = excluded.source_fact_ids`,
            entry.slot,
            entry.content,
            entry.tokens,
            nextVersion,
            now,
            JSON.stringify(ids),
          )
        }
        db.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('profile.version', ?)", String(version))
      })
    } catch {
      /* persistence is best-effort; the compiled snapshot is still returned */
    }
  }

  return { slots, text, tokens, version, sourceFactIds: [...sourceFactIds].sort() }
}
