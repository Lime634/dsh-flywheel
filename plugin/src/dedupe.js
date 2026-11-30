/**
 * Near-duplicate detection — pure functions (ARCHITECTURE §11.2 stage 1, WBS T3.5).
 *
 * Three cheap layers, in increasing cost:
 *   exactHash      sha256 over lightly normalized text (exact repeat)
 *   simhash64      64-bit SimHash over character 5-grams (candidate prefilter)
 *   jaccard5       Jaccard similarity of the same 5-gram set (the decision)
 *
 * The decision threshold is Jaccard ≥ 0.9 per §11.2; SimHash/Hamming is only a
 * prefilter and is exported for evidence, never as the sole gate. All
 * computation is deterministic (FNV-1a, no salts, no randomness).
 */

import { createHash } from 'node:crypto'
import { normalizeText } from './text.js'

const NGRAM = 5
const MASK64 = (1n << 64n) - 1n

/** Light normalization shared by every similarity layer. */
export function normalizeForSim(text) {
  return normalizeText(text)
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

/** Character 5-gram multiset (with counts) of normalized text. */
export function grams5(text, n = NGRAM) {
  const value = normalizeForSim(text)
  const counts = new Map()
  if (value.length === 0) return counts
  if (value.length < n) {
    counts.set(value, 1)
    return counts
  }
  for (let i = 0; i + n <= value.length; i += 1) {
    const gram = value.slice(i, i + n)
    counts.set(gram, (counts.get(gram) ?? 0) + 1)
  }
  return counts
}

/** 64-bit FNV-1a over a gram. */
function fnv1a64(value) {
  let hash = 0xcbf29ce484222325n
  for (const ch of value) {
    hash ^= BigInt(ch.codePointAt(0))
    hash = (hash * 0x100000001b3n) & MASK64
  }
  return hash
}

/**
 * 64-bit SimHash; each 5-gram votes with its frequency.
 * @returns {bigint}
 */
export function simhash64(text) {
  const counts = grams5(text)
  if (counts.size === 0) return 0n
  const votes = new Array(64).fill(0)
  for (const [gram, weight] of counts) {
    const hash = fnv1a64(gram)
    for (let bit = 0; bit < 64; bit += 1) {
      const on = (hash >> BigInt(bit)) & 1n
      votes[bit] += on === 1n ? weight : -weight
    }
  }
  let out = 0n
  for (let bit = 0; bit < 64; bit += 1) {
    if (votes[bit] > 0) out |= 1n << BigInt(bit)
  }
  return out
}

/** Hamming distance of two 64-bit values (accepts bigint or 16-char hex). */
export function hamming(a, b) {
  const x = toBigInt(a) ^ toBigInt(b)
  let count = 0
  let value = x
  while (value !== 0n) {
    count += Number(value & 1n)
    value >>= 1n
  }
  return count
}

function toBigInt(value) {
  if (typeof value === 'bigint') return value
  if (typeof value === 'number') return BigInt(Math.trunc(value)) & MASK64
  const text = String(value ?? '0').replace(/^0x/, '')
  return (text.length === 0 ? 0n : BigInt('0x' + text)) & MASK64
}

/** Jaccard similarity of the 5-gram *sets* of two texts. */
export function jaccard5(a, b) {
  const left = new Set(grams5(a).keys())
  const right = new Set(grams5(b).keys())
  if (left.size === 0 && right.size === 0) return 1
  if (left.size === 0 || right.size === 0) return 0
  let intersection = 0
  const [small, large] = left.size <= right.size ? [left, right] : [right, left]
  for (const gram of small) if (large.has(gram)) intersection += 1
  return intersection / (left.size + right.size - intersection)
}

/**
 * The §11.2 near-duplicate decision.
 * @param {string} a
 * @param {string} b
 * @param {{threshold?: number}} [options] Jaccard threshold, default 0.9
 */
export function isNearDuplicate(a, b, { threshold = 0.9 } = {}) {
  if (exactHash(a) === exactHash(b)) return true
  return jaccard5(a, b) >= threshold
}

/** Exact content hash (light normalization: NFKC + whitespace collapse). */
export function exactHash(text) {
  return createHash('sha256').update(normalizeText(text)).digest('hex')
}

function gramSet(text) {
  return new Set(grams5(text).keys())
}

function jaccardSets(left, right) {
  if (left.size === 0 && right.size === 0) return 1
  if (left.size === 0 || right.size === 0) return 0
  let intersection = 0
  const [small, large] = left.size <= right.size ? [left, right] : [right, left]
  for (const gram of small) if (large.has(gram)) intersection += 1
  return intersection / (left.size + right.size - intersection)
}

/**
 * A bounded near-duplicate window over one stream of texts.
 * Exact repeats are O(1); near repeats compare cached gram sets against the
 * last `limit` texts (one set build per incoming text, not per pair).
 */
export function createDedupeWindow({ limit = 200, threshold = 0.9 } = {}) {
  const exact = new Set()
  const recent = []
  return {
    /** @returns {undefined | 'exact' | 'near'} */
    check(text) {
      if (exact.has(exactHash(text))) return 'exact'
      const grams = gramSet(text)
      for (const item of recent) {
        if (jaccardSets(grams, item.grams) >= threshold) return 'near'
      }
      return undefined
    },
    add(text) {
      exact.add(exactHash(text))
      recent.push({ grams: gramSet(text) })
      while (recent.length > limit) recent.shift()
    },
    size() {
      return recent.length
    },
  }
}
