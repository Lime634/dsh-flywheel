/**
 * Deterministic signal extraction — pure functions (ARCHITECTURE §6.2, WBS T2.2).
 *
 * No model calls, ever. Fewer, better labels beat expensive recall here.
 * `fromEvent(event, ctx)` receives optional recent-event context for the three
 * signals that need a neighbour (reask/repair, grounding, interrupt).
 *
 * Kind vocabulary (also the schema comment on `observation.kind`):
 *   tool_ok | tool_fail | cmd_exit | user_edit | reask | repair | interrupt |
 *   approval | feedback | grounding
 *
 * Event → kind mapping (verified against the installed DSH event types):
 *   tool/result            → tool_ok / tool_fail   (isError, structured error, timeout)
 *   command/done           → cmd_exit              (kind success|error, value = exit:commandHash)
 *   approval/decided       → approval              (deny-ish outcome weight ×2)
 *   feedback/record        → feedback              (negative categories weight ×3)
 *   feedback/message-put   → user_edit             (rating negative weight ×2)
 *   feedback/message-delete→ user_edit             (deletion weight ×2)
 *   user/message + ctx     → repair / reask / grounding
 *   turn/end + ctx         → interrupt             (aborted/error/blocked/interrupted,
 *                                                   or a completed turn with no assistant message)
 *
 * §6.2 lists `command/done → tool_ok|tool_fail`; we emit the dedicated
 * `cmd_exit` kind instead (it is in the frozen KINDS list and the schema), so a
 * shell command's exit status is not confused with a tool result. The
 * architecture's value requirement ("exitCode + command hash") is preserved.
 */

import { messageText, sha256 } from './text.js'

/** Observation kinds written by this layer. */
export const KINDS = Object.freeze([
  'tool_ok',
  'tool_fail',
  'cmd_exit',
  'user_edit',
  'reask',
  'repair',
  'interrupt',
  'approval',
  'feedback',
  'grounding',
])

/** Correction markers: the user says the previous answer was wrong / should be X. */
const REPAIR_MARKERS = [
  '不对', '不是这样', '不是这个意思', '应该是', '其实我', '其实要', '我说的是',
  '改一下', '改成', '重新来', '重新做', '刚才那句', '错了', '不正确', '弄错了', '搞错了',
  "that's wrong", 'not what i', 'instead of', 'wrong answer', 'redo',
]

/** Re-ask markers: the user asks again without supplying a correction. */
const REASK_MARKERS = [
  '再说一遍', '重新说', '再说一次', '没听懂', '没听明白', '没看懂', '没看明白', '没明白',
  '什么意思', '再讲一遍', '再来一遍', 'repeat that', "didn't understand", 'say that again',
]

/** §6.2: security/privacy and task-result feedback carry the strongest negative weight. */
const NEGATIVE_FEEDBACK = new Set(['security-privacy-permission', 'task-result'])

/** turn/end reasons that mean the turn did not finish normally. */
const INTERRUPT_REASONS = new Set(['interrupted', 'aborted', 'cancelled', 'canceled', 'failed', 'error', 'rejected', 'blocked', 'disposed'])

const ALLOWED_APPROVALS = new Set(['allowed-once', 'allowed', 'allow', 'allowed-always', 'approved', 'accept', 'accepted'])

function observation(kind, value, weight, turn) {
  return { kind, value: value === undefined ? undefined : String(value).slice(0, 200), weight, turn }
}

function lower(value) {
  return String(value ?? '').toLowerCase()
}

/** First matching marker from a list, lower-cased comparison, deterministic order. */
function findMarker(text, markers) {
  const haystack = lower(text)
  return markers.find((needle) => haystack.includes(lower(needle)))
}

/** Normalize a command outcome to an exit status (DSH has kind, not exitCode). */
function exitStatus(data) {
  const explicit = data?.exitCode ?? data?.exit ?? data?.code
  if (typeof explicit === 'number' && Number.isFinite(explicit)) return { code: explicit, ok: explicit === 0 }
  if (typeof explicit === 'string' && /^-?\d+$/.test(explicit.trim())) {
    const code = Number(explicit.trim())
    return { code, ok: code === 0 }
  }
  const kind = lower(data?.kind ?? data?.status)
  const ok = kind === 'success' || kind === 'ok' || kind === 'completed' || kind === ''
  return { code: ok ? 0 : 1, ok }
}

/** True when the current turn already produced an assistant message (ctx window). */
function assistantInTurn(recent) {
  let sawTurnStart = false
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const item = recent[i]
    if (item?.type === 'assistant/message') return { seen: true, inTurn: true }
    if (item?.type === 'turn/start') {
      sawTurnStart = true
      break
    }
  }
  return { seen: false, inTurn: sawTurnStart }
}

/** The assistant message a user turn is responding to (no user turn in between). */
function lastAssistant(recent) {
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const item = recent[i]
    if (item?.type === 'assistant/message' && item.text) return item
    // Two consecutive user turns are not "the user replying to the assistant".
    if (item?.type === 'user/message') return undefined
  }
  return undefined
}

/**
 * @param {{type: string, seq: number, time: number, data: any}} event
 * @param {{recent?: Array<{type: string, text?: string, seq?: number}>}} [ctx]
 * @returns {Array<{kind: string, value?: string, weight: number, turn?: number}>}
 */
export function fromEvent(event, ctx = {}) {
  const data = event?.data ?? {}
  const turn = typeof data.turn === 'number' ? data.turn : undefined
  switch (event?.type) {
    case 'tool/result': {
      const message = data.message ?? {}
      const timeout = data.timeout === true || lower(data.error?.code ?? data.error?.name).includes('timeout')
      const isError = message.isError === true || data.error !== undefined || timeout
      if (isError) {
        const code = data.error?.code ?? data.error?.name ?? (timeout ? 'timeout' : 'tool_error')
        return [observation('tool_fail', code, 1, turn)]
      }
      return [observation('tool_ok', undefined, 0.5, turn)]
    }
    case 'command/done': {
      const { code, ok } = exitStatus(data)
      const commandHash = sha256(String(data.commandId ?? data.name ?? 'command')).slice(0, 8)
      return [observation('cmd_exit', `${code}:${commandHash}`, ok ? 1 : 1.5, turn)]
    }
    case 'approval/decided': {
      const outcome = lower(data.outcome)
      // Anything that is not an explicit allow — rejected, cancelled,
      // unavailable, unknown — fails closed (§14.4) and is weighted ×2.
      return [observation('approval', outcome, ALLOWED_APPROVALS.has(outcome) ? 1 : 2, turn)]
    }
    case 'feedback/record': {
      const category = lower(data.category ?? 'unspecified')
      const weight = NEGATIVE_FEEDBACK.has(category) ? 3 : 1
      const value = data.text ? `${category}:${sha256(data.text).slice(0, 8)}` : category
      return [observation('feedback', value, weight, turn)]
    }
    case 'feedback/message-put': {
      const item = data.item ?? {}
      const rating = lower(item.rating ?? 'unspecified')
      const negative = rating === 'negative' || rating === 'down' || rating === 'bad'
      const value = `${rating}:${sha256(String(item.messageId ?? '')).slice(0, 8)}`
      return [observation('user_edit', value, negative ? 2 : 1, turn)]
    }
    case 'feedback/message-delete': {
      const value = `deleted:${sha256(String(data.messageId ?? '')).slice(0, 8)}`
      return [observation('user_edit', value, 2, turn)]
    }
    case 'turn/end': {
      const reason = lower(data.reason?.kind ?? data.reason)
      if (INTERRUPT_REASONS.has(reason)) return [observation('interrupt', reason, 1, turn)]
      // §6.2: a turn that ends without any assistant/message is an interruption,
      // even when the harness closes it as "completed".
      const { seen, inTurn } = assistantInTurn(Array.isArray(ctx.recent) ? ctx.recent : [])
      if (reason === 'completed' && inTurn && !seen) return [observation('interrupt', 'no_assistant_message', 1, turn)]
      return []
    }
    case 'user/message': {
      const text = messageText(data)
      if (text.length === 0) return []
      const recent = Array.isArray(ctx.recent) ? ctx.recent : []
      const previous = lastAssistant(recent)
      const repairMarker = findMarker(text, REPAIR_MARKERS)
      if (repairMarker !== undefined) {
        // A correction only means "repair" once there is an answer to repair.
        return [observation(previous === undefined ? 'reask' : 'repair', repairMarker, 2, turn)]
      }
      const reaskMarker = findMarker(text, REASK_MARKERS)
      if (reaskMarker !== undefined) return [observation('reask', reaskMarker, 2, turn)]
      if (previous !== undefined && restates(text, previous.text)) {
        return [observation('grounding', undefined, 1, turn)]
      }
      return []
    }
    default:
      return []
  }
}

/** True when the user message repeats a distinctive span of the assistant text. */
export function restates(userText, assistantText) {
  const user = String(userText ?? '').replace(/\s+/g, '')
  const assistant = String(assistantText ?? '').replace(/\s+/g, '')
  if (user.length < 8 || assistant.length < 8) return false
  const width = 8
  const spans = new Set()
  for (let i = 0; i + width <= user.length; i += 1) spans.add(user.slice(i, i + width))
  for (const span of spans) {
    if (assistant.includes(span)) return true
  }
  return false
}

/** Stable observation id: content only, so replaying an event is a no-op (invariant 4). */
export function observationId(sessionId, seq, item) {
  return `o_${sha256(`${sessionId}:${seq}:${item.kind}:${item.value ?? ''}`).slice(0, 16)}`
}
