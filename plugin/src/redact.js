/**
 * Redaction at capture time (ARCHITECTURE §6.3, WBS T2.3).
 *
 * Redaction happens on the write path, never as an after-the-fact scrub: a
 * secret that enters `utterance.text` is already too late. Matches keep a short
 * content hash so a redacted value can be correlated (same secret seen twice)
 * without being readable.
 *
 * Policy: user data itself stays in the DSH session log (the user's own file);
 * the memory database stores only the masked form. `audit(db)` is the
 * regression gate: it re-scans stored text and reports anything that would have
 * been masked, so a bypass of `redact()` cannot go unnoticed.
 */

const SECRET_RULES = [
  { kind: 'openai_sk', re: /\bsk-[A-Za-z0-9_-]{16,}\b/g },
  { kind: 'github_pat', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { kind: 'aws_akid', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { kind: 'slack_token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { kind: 'pem_header', re: /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g },
  { kind: 'env_line', re: /^(?:export\s+)?[A-Z0-9_]{3,}=(?:"[^"\n]{12,}"|'[^'\n]{12,}'|\S{12,})$/gm },
  { kind: 'bearer', re: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/gi },
  { kind: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { kind: 'password', re: /(?<![A-Za-z0-9_])(?:password|passwd|pwd|密码|口令)\s*["']?\s*[:=]\s*["']?[^\s"']{6,}/gi },
  // Generic credential assignment: `secret = ...`, `api_key: ...`, `token=...`.
  // The value must look like a token (no CJK, no spaces) to avoid eating prose.
  { kind: 'secret_assignment', re: /(?<![A-Za-z0-9_])(?:secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)\s*["']?\s*[:=]\s*["']?[A-Za-z0-9+/._-]{12,}/gi },
]

const PII_RULES = [
  { kind: 'email', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g },
  { kind: 'phone_cn', re: /(?<!\d)(?:\+?86[- ]?)?1[3-9]\d{9}(?!\d)/g },
  { kind: 'id_card_cn', re: /(?<!\d)\d{17}[\dXx](?!\d)/g },
  { kind: 'bank_card', re: /(?<!\d)(?:\d{4}[- ]){3}\d{4}(?!\d)/g },
]

// `user@host` in shell prompts and ssh targets. A bare `pkg@1.2.3` or an email
// must not match: the host has no dot, and the prompt form ends in `$`/`#`/`>`.
const USER_AT_HOST = /(?<![\w.-])([A-Za-z0-9._-]{1,32})@([A-Za-z0-9][A-Za-z0-9-]{0,62})(?=:[^\s]*\s*[$#>])/g
// ssh/scp/sftp targets (`ssh deploy@buildhost`) have no prompt to anchor on.
const SSH_TARGET = /(?<=\b(?:ssh|scp|sftp)\s+)([A-Za-z0-9._-]{1,32})@([A-Za-z0-9][A-Za-z0-9.-]{0,62})/g
const HOME_PATH = /\/home\/([A-Za-z0-9._-]+)/g

const HIGH_ENTROPY_MIN_LENGTH = 25
const HIGH_ENTROPY_THRESHOLD = 4.5

export function shannonEntropy(value) {
  const text = String(value ?? '')
  if (text.length === 0) return 0
  const counts = new Map()
  for (const ch of text) counts.set(ch, (counts.get(ch) ?? 0) + 1)
  let entropy = 0
  for (const count of counts.values()) {
    const p = count / text.length
    entropy -= p * Math.log2(p)
  }
  return entropy
}

/** Short stable fingerprint of a secret so repeated values can be linked, not read. */
export function valueFingerprint(value) {
  let hash = 2166136261
  for (const ch of String(value)) {
    hash ^= ch.codePointAt(0)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function mask(kind, value, hits) {
  hits.push({ kind, fingerprint: valueFingerprint(value), length: String(value).length })
  return `«redacted:${kind}:${valueFingerprint(value)}»`
}

/** Spellings of an existing mask marker; they are opaque to every rule. */
const MASK_MARKER = /«redacted:[a-z0-9_]+:[0-9a-f]{8}»/g

function applyRules(input, { pii, paths, entropy }) {
  const hits = []
  let out = String(input ?? '')

  for (const rule of SECRET_RULES) {
    out = out.replace(rule.re, (match) => mask(rule.kind, match, hits))
  }
  if (pii) {
    for (const rule of PII_RULES) {
      out = out.replace(rule.re, (match) => mask(rule.kind, match, hits))
    }
  }
  if (paths) {
    out = out.replace(HOME_PATH, (match) => {
      hits.push({ kind: 'home_path', fingerprint: valueFingerprint(match), length: match.length })
      return '~'
    })
    out = out.replace(USER_AT_HOST, (match, user, host) => {
      hits.push({ kind: 'user_at_host', fingerprint: valueFingerprint(match), length: match.length })
      return `${user.slice(0, 1)}***@${host.slice(0, 1)}***`
    })
    out = out.replace(SSH_TARGET, (match, user, host) => {
      hits.push({ kind: 'user_at_host', fingerprint: valueFingerprint(match), length: match.length })
      return `${user.slice(0, 1)}***@${host.slice(0, 1)}***`
    })
  }
  if (entropy) {
    out = out.replace(/[A-Za-z0-9+/=_-]{25,}/g, (match) => {
      if (shannonEntropy(match) <= HIGH_ENTROPY_THRESHOLD) return match
      return mask('high_entropy', match, hits)
    })
  }
  return { text: out, hits }
}

/**
 * Mask secrets/PII/identifiers in `text`.
 *
 * Idempotent by construction: spans that already look like a mask marker are
 * passed through untouched, so re-scanning stored text (audit) can never
 * re-report its own output.
 *
 * @param {string} text
 * @param {{pii?: boolean, paths?: boolean, entropy?: boolean}} options
 * @returns {{text: string, hits: Array<{kind: string, fingerprint: string, length: number}>}}
 */
export function redact(text, options = {}) {
  const opts = { pii: options.pii ?? true, paths: options.paths ?? true, entropy: options.entropy ?? true }
  const source = String(text ?? '')
  const hits = []
  let out = ''
  let last = 0
  for (const match of source.matchAll(MASK_MARKER)) {
    const segment = applyRules(source.slice(last, match.index), opts)
    out += segment.text + match[0]
    for (const hit of segment.hits) hits.push(hit)
    last = match.index + match[0].length
  }
  const tail = applyRules(source.slice(last), opts)
  out += tail.text
  for (const hit of tail.hits) hits.push(hit)
  return { text: out, hits }
}

/** True when `redact` changed nothing (used by tests and the write-path guard). */
export function isClean(text, options) {
  return redact(text, options).hits.length === 0
}

/**
 * Redact one utterance row before it is written. This is the single gate the
 * normalizer (WP3 `normalize.js`) must call: `utterance.text` receives the
 * masked form, and callers keep `hits` for counters/audit.
 * @param {{text: string, [key: string]: any}} row
 * @returns {{row: object, hits: Array<{kind: string, fingerprint: string, length: number}>}}
 */
export function prepareUtterance(row, options) {
  if (row === null || typeof row !== 'object' || typeof row.text !== 'string') {
    throw new TypeError('prepareUtterance: row.text must be a string')
  }
  const { text, hits } = redact(row.text, options)
  return { row: { ...row, text }, hits }
}

/**
 * Count secrets/PII still present in stored text — a post-write audit helper.
 * @returns {Array<{id: string, hits: string[]}>} one entry per leaking row
 */
export function audit(db, { limit = 1000 } = {}) {
  const rows = db.all(`SELECT id, text FROM utterance ORDER BY created_at DESC LIMIT ?`, limit)
  const leaks = []
  for (const row of rows) {
    const { hits } = redact(row.text)
    if (hits.length > 0) leaks.push({ id: row.id, hits: hits.map((hit) => hit.kind) })
  }
  return leaks
}
