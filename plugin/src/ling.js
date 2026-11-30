/**
 * Speech-act and stance tagging — pure functions (ARCHITECTURE §8.2, WBS T3.2).
 *
 * Rule-first on purpose: every label must be explainable and testable, and the
 * extractor only trusts `commit` / `assert` (plus `repair`, which carries the
 * highest-value correction signal — §2.4 Schegloff 1977).
 *
 * Order matters and is documented as one pipeline:
 *   uncertain-expression → clarify → request → repair → commit → express → assert
 * A request such as "能不能把这个函数改成 async" must stay a request even
 * though "改成" is also a repair marker; an expression of uncertainty such as
 * "我不确定这样能不能行" must not become a request just because it asks.
 */

/** Stance vocabulary (§8.2). */
export const STANCES = Object.freeze(['certain', 'hedged', 'uncertain'])

/** Speech-act vocabulary (§8.2). */
export const ACTS = Object.freeze(['request', 'commit', 'assert', 'repair', 'clarify', 'express'])

const UNCERTAIN = [
  '不确定', '不清楚', '不知道', '说不好', '拿不准', '没把握', '说不定',
  'not sure', 'unsure', 'no idea', "don't know", 'dunno',
]

const CLARIFY = [
  '你是指', '你的意思是', '你是说', '是不是说', '确认一下', '确认下', '我问的是',
  'do you mean', 'are you saying', 'you mean', 'just to confirm',
]

const REQUEST = [
  '帮我', '帮忙', '麻烦', '请', '能不能', '能否', '可不可以', '怎么', '如何',
  'please', 'can you', 'could you', 'would you', 'help me', 'how do i', 'how to',
]

const REPAIR = [
  '不对', '不是这样', '不是这个意思', '应该是', '其实', '我说的是', '指的是',
  '改一下', '改成', '改为', '重新来', '重新做', '重新跑', '错了', '弄错', '搞错',
  '纠正', "that's wrong", 'that is wrong', 'not what i', 'should be', 'redo', 'fix that',
]

const COMMIT = [
  '我决定', '决定用', '决定使用', '就按', '定下来', '以后都', '以后统一', '以后一律',
  '默认用', '统一用', '记住', '就这么', '确定用', '定了',
  "let's use", 'let us', "i'll use", "we'll", 'going with', 'go with', 'settle on', 'stick with', 'decided to',
]

const EXPRESS = [
  '太好了', '好棒', '太棒', '不错', '厉害', '辛苦了', '谢谢', '无语', '太差', '难看',
  '垃圾', '糟糕', '丑',
  'awesome', 'great', 'thanks', 'thank you', 'nice', 'ugh', 'hate', 'love it', 'sucks', 'perfect',
]

const HEDGED = [
  '可能', '大概', '也许', '或许', '应该', '似乎', '好像', '估计', '差不多',
  'maybe', 'probably', 'perhaps', 'might', 'likely', 'presumably', 'i think', 'seems',
]

const CERTAIN = ['确定', '必须', '一定', '肯定', '绝对', '务必', 'must', 'definitely', 'certainly']

function escapeRe(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Marker test that is safe for both scripts: CJK markers are substring matches
 * (Chinese has no word boundaries), ASCII markers match on word boundaries so
 * "use" does not fire inside "useful".
 */
export function markerHit(text, needle) {
  const input = String(text ?? '')
  if (!needle) return false
  if (/[^\x00-\x7F]/.test(needle)) return input.includes(needle)
  return new RegExp(`(?<![A-Za-z0-9])${escapeRe(needle)}(?![A-Za-z0-9])`, 'i').test(input)
}

function firstMarker(text, markers) {
  for (const marker of markers) {
    if (markerHit(text, marker)) return marker
  }
  return undefined
}

/** Does the text carry an explicit uncertainty marker (drives stance + act)? */
export function isUncertain(text) {
  return firstMarker(text, UNCERTAIN) !== undefined
}

/**
 * Speech act of one utterance (§8.2 table).
 * @param {string} text
 * @returns {'request'|'commit'|'assert'|'repair'|'clarify'|'express'}
 */
export function act(text) {
  const input = String(text ?? '')
  // A statement about not knowing is an expression, not a question.
  if (isUncertain(input)) return 'express'
  if (firstMarker(input, CLARIFY) !== undefined) return 'clarify'
  if (firstMarker(input, REQUEST) !== undefined) return 'request'
  if (firstMarker(input, REPAIR) !== undefined) return 'repair'
  if (firstMarker(input, COMMIT) !== undefined) return 'commit'
  if (firstMarker(input, EXPRESS) !== undefined) return 'express'
  return 'assert'
}

/**
 * Speaker stance: `uncertain` > `hedged` > `certain` (the default for a plain
 * statement). Hedged assertions are capped at 0.6 confidence by the extractor.
 * @param {string} text
 * @returns {'certain'|'hedged'|'uncertain'}
 */
export function stance(text) {
  const input = String(text ?? '')
  if (firstMarker(input, UNCERTAIN) !== undefined) return 'uncertain'
  if (firstMarker(input, HEDGED) !== undefined) return 'hedged'
  if (firstMarker(input, CERTAIN) !== undefined) return 'certain'
  return 'certain'
}

/**
 * Tag an utterance row with act + stance (idempotent).
 * @param {Record<string, any>} utterance
 */
export function tag(utterance) {
  if (utterance === null || typeof utterance !== 'object') {
    throw new TypeError('ling.tag: utterance must be an object')
  }
  const text = String(utterance.text ?? '')
  return { ...utterance, act: act(text), stance: stance(text) }
}

/** Marker lists, exported for tests and for the predicate-table audit. */
export function markers() {
  return { UNCERTAIN, CLARIFY, REQUEST, REPAIR, COMMIT, EXPRESS, HEDGED, CERTAIN }
}
