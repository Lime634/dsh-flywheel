/**
 * Text utilities — pure functions, no ctx / env / db (ARCHITECTURE §4 dependency rule).
 *
 * Segmentation is the load-bearing piece: FTS5's unicode61 does not split
 * Chinese, so the write path stores a pre-segmented `seg` column and the query
 * path segments user input with the exact same tokenizer (§9.2.1).
 */

import { createHash } from 'node:crypto'

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/

/** Word tokens of mixed Chinese/English text, original order preserved. */
export function segment(text) {
  const input = String(text ?? '')
  if (input.length === 0) return []
  const out = []
  for (const part of segmenter.segment(input)) {
    const token = part.segment
    if (token.trim().length === 0) continue
    if (!part.isWordLike) continue
    out.push(token)
  }
  return out
}

/** Space-joined segmented form stored in `fact.seg` / `utterance.seg`. */
export function segmentText(text) {
  return segment(text).join(' ')
}

/** Rough token estimate: 1 token per CJK char, ~1 token per 3.5 latin chars. */
export function estimateTokens(text) {
  const input = String(text ?? '')
  let cjk = 0
  let other = 0
  for (const ch of input) {
    if (CJK.test(ch)) cjk += 1
    else other += 1
  }
  return Math.ceil(cjk + other / 3.5)
}

/** Language: zh when CJK share of non-space chars > 0.3 (ARCHITECTURE §8.1). */
export function detectLang(text) {
  const input = String(text ?? '')
  let letters = 0
  let cjk = 0
  for (const ch of input) {
    if (/\s/.test(ch)) continue
    letters += 1
    if (CJK.test(ch)) cjk += 1
  }
  if (letters === 0) return 'und'
  return cjk / letters > 0.3 ? 'zh' : 'en'
}

export function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

export function shortHash(value) {
  return sha256(value).slice(0, 16)
}

/** NFKC + collapse horizontal whitespace, keep line structure (light touch). */
export function normalizeText(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\u00a0]+/g, ' ')
    .trim()
}

/**
 * Concatenate the text of one message's content blocks (ARCHITECTURE §8.1).
 * Images/files become placeholders; nothing binary enters the store.
 */
export function contentText(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'image') parts.push('[image]')
    else if (block.type === 'file') parts.push('[file]')
    else if (block.type === 'reasoning' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'tool-call' && typeof block.name === 'string') parts.push(`[tool-call ${block.name}]`)
  }
  return parts.join('\n')
}

/** Text of a session message (`user/message`, `assistant/message`, `tool/result`). */
export function messageText(message) {
  if (message === null || typeof message !== 'object') return ''
  if (typeof message.text === 'string' && message.content === undefined) return message.text
  return contentText(message.content)
}

const STOP_ZH = new Set([
  '的', '了', '是', '我', '你', '他', '她', '它', '我们', '你们', '他们', '这', '那',
  '这个', '那个', '一个', '有', '在', '和', '与', '就', '也', '都', '还', '又', '而',
  '但', '但是', '因为', '所以', '如果', '然后', '可以', '能', '会', '要', '把', '被',
  '给', '对', '从', '到', '上', '下', '里', '吗', '呢', '吧', '啊', '哦', '嗯',
])
const STOP_EN = new Set([
  'the', 'a', 'an', 'of', 'to', 'in', 'is', 'are', 'was', 'were', 'be', 'been', 'and',
  'or', 'but', 'if', 'then', 'that', 'this', 'these', 'those', 'it', 'its', 'i', 'you',
  'we', 'they', 'he', 'she', 'for', 'on', 'at', 'by', 'with', 'from', 'as', 'not', 'no',
  'do', 'does', 'did', 'can', 'could', 'should', 'would', 'will', 'have', 'has', 'had',
])

export function isStopWord(token) {
  const t = String(token ?? '').toLowerCase()
  return STOP_ZH.has(t) || STOP_EN.has(t)
}

export function stopWords() {
  return { zh: STOP_ZH, en: STOP_EN }
}

/** Split latin identifiers/camelCase/snake_case into sub-words (query expansion only). */
export function splitIdentifier(token) {
  return String(token ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9\u3400-\u9fff]+/)
    .filter((part) => part.length > 0)
}
