/**
 * Event → utterance normalization (ARCHITECTURE §8.1, WBS T3.1).
 *
 * Pure functions only: no ctx, no env, no database. The capture layer stores
 * pointers; this layer turns three event kinds into rows that the FTS index,
 * the entity resolver and the extractor can consume.
 *
 * Rules encoded here:
 * - `user/message`, `assistant/message`, `tool/result` → role user/assistant/tool
 * - images/files become placeholders (`[image]`), never bytes (§8.1)
 * - tool output keeps at most 2 000 chars; `hash` covers the full redacted text
 *   so a truncated row is still exactly identifiable
 * - consecutive same-role utterances inside one turn merge into one row
 */

import {
  detectLang,
  estimateTokens,
  messageText,
  normalizeText,
  segmentText,
  sha256,
  shortHash,
} from './text.js'
import { isInstructional } from './protocol.js'
import { act as actOf, stance as stanceOf } from './ling.js'

/** Tool text cap (§8.1). */
export const TOOL_TEXT_LIMIT = 2000

const ROLE_BY_TYPE = Object.freeze({
  'user/message': 'user',
  'assistant/message': 'assistant',
  'tool/result': 'tool',
})

const TRUST_BY_ROLE = Object.freeze({ user: 'T0', assistant: 'T3', tool: 'T1' })

/** Stable utterance id: content-addressed by (session, seq), never by row order. */
export function utteranceId(sessionId, seq) {
  return `u_${shortHash(`${String(sessionId)}:${Number(seq)}`)}`
}

/** Text of the message carried by one event, by role. */
function eventText(event, role) {
  const data = event?.data ?? {}
  if (role === 'user') return messageText(data)
  return messageText(data.message)
}

/**
 * Normalize one event into an utterance row (§8.1).
 *
 * @param {{type: string, seq: number, time?: number, data: any}} event
 * @param {{sessionId?: string, now?: number, redact?: (text: string) => {text: string, hits: any[]},
 *          estimateTokens?: (text: string) => number, trust?: string}} [opts]
 * @returns {null | {id: string, session_id: string, seq: number, role: string, lang: string,
 *   text: string, seg: string, tokens: number, act: string, stance: string, turn: number|null,
 *   trust: string, quarantine: number, hash: string, created_at: number}}
 */
export function toUtterance(event, opts = {}) {
  const type = String(event?.type ?? '')
  const role = ROLE_BY_TYPE[type]
  if (role === undefined) return null

  const seq = Number(event?.seq)
  if (!Number.isInteger(seq) || seq <= 0) return null

  const sessionId = String(opts.sessionId ?? event?.data?.sessionId ?? 'unknown')
  const now = Number(opts.now ?? event?.time ?? Date.now())

  const raw = eventText(event, role)
  if (raw.length === 0) return null
  const redacted = opts.redact === undefined ? raw : opts.redact(raw)
  const redactedText = typeof redacted?.text === 'string' ? redacted.text : String(redacted ?? '')
  const fullText = normalizeText(redactedText)
  if (fullText.length === 0) return null

  // Tool output: stored text is capped, hash still covers everything we saw.
  const text = role === 'tool' ? fullText.slice(0, TOOL_TEXT_LIMIT) : fullText
  const hash = sha256(fullText)

  const data = event?.data ?? {}
  const turn = Number.isInteger(data.turn) ? Number(data.turn) : null
  const estimate = typeof opts.estimateTokens === 'function' ? opts.estimateTokens : estimateTokens

  return {
    id: utteranceId(sessionId, seq),
    session_id: sessionId,
    seq,
    role,
    lang: detectLang(text),
    text,
    seg: segmentText(text),
    tokens: estimate(text),
    act: actOf(text),
    stance: stanceOf(text),
    turn,
    trust: typeof opts.trust === 'string' ? opts.trust : TRUST_BY_ROLE[role],
    quarantine: isInstructional(fullText) ? 1 : 0,
    hash,
    created_at: now,
  }
}

/** Recompute derived text fields after a merge. */
function rederive(row) {
  const text = row.text
  return {
    ...row,
    lang: detectLang(text),
    seg: segmentText(text),
    tokens: estimateTokens(text),
    act: actOf(text),
    stance: stanceOf(text),
    hash: sha256(text),
    quarantine: isInstructional(text) ? 1 : 0,
  }
}

/**
 * Merge consecutive same-role utterances inside one turn (§8.1: avoid碎片).
 * Adjacency is strict (`seq === previous + 1`) and the merged row keeps the id
 * and seq of its first fragment, so the result is stable under replay.
 *
 * @param {Array<Record<string, any>>} list
 * @returns {Array<Record<string, any>>} new array; inputs are never mutated
 */
export function mergeAdjacent(list) {
  if (!Array.isArray(list)) return []
  const groups = []
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue
    const row = { ...item }
    const last = groups[groups.length - 1]
    const sameTurn = (last?.row.turn ?? null) === (row.turn ?? null)
    const adjacent = last !== undefined && last.row.role === row.role && sameTurn && Number(row.seq) === last.lastSeq + 1
    if (!adjacent) {
      groups.push({ row, lastSeq: Number(row.seq), absorbed: [row.text] })
      continue
    }
    last.row = { ...last.row, text: `${last.row.text}\n${row.text}` }
    last.row.quarantine = Math.max(Number(last.row.quarantine) || 0, Number(row.quarantine) || 0)
    last.lastSeq = Number(row.seq)
    last.absorbed.push(row.text)
  }
  return groups.map((group) => {
    if (group.absorbed.length === 1) return { ...group.row }
    return rederive(group.row)
  })
}
