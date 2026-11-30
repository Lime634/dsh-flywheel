/**
 * Deterministic quality classifier (WBS-T10.1 / T10.3, ARCHITECTURE §1.5, §12).
 *
 * The three-way usage split of the same library — Brief / Dataset / Reference —
 * is gated by a quality tier. That tier must be reproducible on any machine and
 * must never call a model (axiom A1), so this module is a pure function of the
 * text and its metadata:
 *
 *   A  note        a complete, human-written/reviewed experience note
 *   B  paragraph   a complete prose paragraph from a document
 *   C  index       headings, numbered index entries, short labels (the 503 rows
 *                  migrated from dsh-stack)
 *   D  junk        empty, punctuation-only, placeholders, templates
 *
 * `score` implements the QuRating-style four dimensions as deterministic rules:
 * sentence completeness (0.35), not-a-heading (0.25), information density
 * (0.20), provenance (0.10), factual/educational value (0.10). The tier is
 * decided by the explicit rules below, not by thresholding the score, so a
 * single mis-weighting cannot silently move a row between tiers.
 *
 * Everything here is pure: no db, no fs, no clock (the caller passes `now` if it
 * wants one). `test/t10-quality.mjs` runs the 100-row gold set and enforces
 * macro-F1 ≥ 0.95 and A-class false-kill ≤ 2 % (gate G10.3).
 */

export const QUALITY_TIERS = Object.freeze(['A', 'B', 'C', 'D'])

export const QUALITY_LABELS = Object.freeze({
  A: 'note',
  B: 'paragraph',
  C: 'index',
  D: 'junk',
})

/** Usage the tier can serve. C/D stay searchable but never enter an output. */
export const QUALITY_USAGE = Object.freeze({
  A: 'brief+dataset',
  B: 'brief+dataset',
  C: 'reference',
  D: 'none',
})

export const QUALITY_USAGES = Object.freeze(['brief+dataset', 'reference', 'none'])

/** Tier ordering for "keep the better one" decisions (A > B > C > D). */
export const QUALITY_RANK = Object.freeze({ A: 3, B: 2, C: 1, D: 0 })

export function qualityRank(tier) {
  return QUALITY_RANK[normalizeQuality(tier)] ?? 0
}

export function normalizeQuality(value, fallback = 'C') {
  const text = String(value ?? '').trim().toUpperCase()
  if (QUALITY_TIERS.includes(text)) return text
  return QUALITY_TIERS.includes(String(fallback).toUpperCase()) ? String(fallback).toUpperCase() : 'C'
}

export function normalizeUsage(value, fallback = 'reference') {
  const text = String(value ?? '').trim().toLowerCase()
  return QUALITY_USAGES.includes(text) ? text : fallback
}

export function usageForTier(tier) {
  return QUALITY_USAGE[normalizeQuality(tier)] ?? 'reference'
}

/* ------------------------------------------------------------------ rules */

/** A line that is structurally a heading / index entry, never prose. */
const HEADING_PATTERNS = Object.freeze([
  /^\s*#{1,6}\s+/, // Markdown heading
  /^\s*\d+(?:\.\d+)*[.、)]\s*/, // "4. 文档", "7.1 组件"
  /^\s*\d+(?:\.\d+)+\s+/, // "3.2 技术" (no trailing dot)
  /^\s*第[一二三四五六七八九十百零〇\d]+[章节部分条]\s*/,
  /^\s*[一二三四五六七八九十]+[、.)]\s*/, // "一、工具观察"
  /^\s*[-*+]\s*$/, // empty bullet
  /^\s*(?:kind|type|category|类别|类型)\s*[：:]/i,
])

const SENTENCE_END = /[。！？；!?;]|\.(?=\s|$)/
const TRAILING_COLON = /[：:]\s*$/
const PLACEHOLDER_RE = /^(?:todo|tbd|fixme|xxx|placeholder|占位|待补充|待定|无|空|n\/a|null|undefined|none)$/i
const TODO_RE = /(?:^|\s)(?:todo|tbd|fixme)\b|待定|待补充|占位|…|\.\.\./i
const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/
const ALNUM = /[\p{L}\p{N}]/u

/** Chinese/English action words: a short line without one is an index label. */
const VERB_RE = new RegExp(
  [
    '是', '有', '用', '做', '改', '加', '删', '跑', '执行', '运行', '检查', '确认', '核对',
    '避免', '禁止', '必须', '不要', '需要', '可以', '应', '会', '能', '要', '判断', '处理',
    '安装', '配置', '重启', '导出', '导入', '记录', '使用', '选择', '决定', '优先', '尝试',
    '停止', '继续', '回退', '退回', '重试', '失败', '成功', '构建', '部署', '测试', '验证',
    '保存', '读取', '写入', '删除', '增加', '修改', '保留', '丢弃', '过滤', '覆盖', '区分',
    '统计', '标记', '管理', '依赖', '支持', '防止', '修复', '排查', '监控', '备份', '恢复',
  ].join('|'),
  'i',
)
const EN_VERB_RE =
  /\b(?:use|uses|using|run|runs|add|fix|check|verify|avoid|must|need|needs|should|install|restart|export|import|record|prefer|decide|handle|process|save|read|write|build|deploy|test|keep|drop|filter|mark|label|split|merge|reject|require|support|manage|prevent|trace|debug|review|apply|migrate)\b/i

/** Causal/constraint/measure words that make a line informative. */
const DENSITY_RE =
  /(因为|所以|由于|因此|避免|必须|不要|否则|但是|如果|当|相比|优于|不如|阈值|判据|步骤|流程|禁止|不能|需要|优先|至少|至多|不超过|超过)/
const STEP_RE = /(先|再|然后|接着|最后|步骤|流程|判据|阈值|标准|对比|优于|不如|必须|不要|禁止|避免|至少|至多|不超过)/
const DATEISH_RE = /^\s*(?:s|f):/i

function codePointLength(text) {
  return [...String(text ?? '')].length
}

function compact(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

/** True when the line is structurally a heading/index entry (§T10.3 rule 2). */
export function isHeading(text) {
  const value = compact(text)
  if (value.length === 0) return false
  for (const pattern of HEADING_PATTERNS) {
    if (pattern.test(value)) return true
  }
  // A short line that ends in a colon is a label ("观察清单："), not a sentence.
  return TRAILING_COLON.test(value) && codePointLength(value) < 40
}

/** A complete sentence ends with terminal punctuation (CJK or English). */
export function isCompleteSentence(text) {
  return SENTENCE_END.test(compact(text))
}

/** Count distinct information signals (≥2 means "information dense"). */
export function densitySignals(text) {
  const value = compact(text)
  const hits = new Set()
  for (const match of value.matchAll(/[A-Za-z][A-Za-z0-9_.+-]{1,}/g)) hits.add(`en:${match[0].toLowerCase()}`)
  for (const match of value.matchAll(/\d+(?:\.\d+)?/g)) hits.add(`num:${match[0]}`)
  for (const match of value.matchAll(new RegExp(DENSITY_RE.source, 'g'))) hits.add(`causal:${match[0]}`)
  for (const match of value.matchAll(/[：:]/g)) hits.add('punct:colon')
  return hits.size
}

function hasVerb(text) {
  const value = compact(text)
  return VERB_RE.test(value) || EN_VERB_RE.test(value)
}

function provenanceScore(meta) {
  const ref = String(meta?.source_ref ?? meta?.ref ?? '')
  const hasRef = DATEISH_RE.test(ref) || /#L\d+$/.test(ref)
  const date = Number(meta?.valid_from ?? meta?.date ?? 0)
  if (hasRef && Number.isFinite(date) && date > 0) return 1
  if (hasRef) return 0.7
  return 0.2
}

function factualScore(text, sourceKinds) {
  const value = compact(text)
  if (TODO_RE.test(value)) return 0.2
  const hits = STEP_RE.test(value) ? 1 : 0
  const numbers = /\d/.test(value) ? 1 : 0
  const noteLike = sourceKinds.has('note') ? 1 : 0
  return Math.min(1, 0.4 + hits * 0.3 + numbers * 0.15 + noteLike * 0.15)
}

/**
 * Classify one text.
 *
 * @param {string} text
 * @param {{source_kind?: string, source_ref?: string, valid_from?: number,
 *          origin?: string, now?: number, quality?: string}} [meta]
 * @returns {{tier: 'A'|'B'|'C'|'D', label: string, score: number,
 *   usage: string, reason: string, signals: object}}
 */
export function classifyQuality(text, meta = {}) {
  const value = compact(text)
  const length = codePointLength(value)
  const sourceKind = String(meta?.source_kind ?? meta?.kind ?? '').trim().toLowerCase()
  const sourceKinds = new Set([sourceKind])
  const heading = isHeading(value)
  const sentence = isCompleteSentence(value)
  const verbs = hasVerb(value)
  const densityHits = densitySignals(value)
  const density = Math.min(1, densityHits / 4)
  const provenance = provenanceScore(meta)
  const factual = factualScore(value, sourceKinds)
  const hasAlnum = ALNUM.test(value)

  let tier
  let reason
  if (length === 0 || !hasAlnum) {
    tier = 'D'
    reason = length === 0 ? 'empty' : 'punctuation'
  } else if (PLACEHOLDER_RE.test(value)) {
    tier = 'D'
    reason = 'placeholder'
  } else if (heading) {
    // Short numbered headings ("4. 动作") are still Reference index entries,
    // not junk: the length floor must not swallow structurally valid headings.
    tier = 'C'
    reason = 'heading'
  } else if (length < 8) {
    tier = 'D'
    reason = 'too_short'
  } else if (length < 16 && !verbs) {
    tier = 'C'
    reason = 'short_no_verb'
  } else if (TRAILING_COLON.test(value) && length < 40) {
    tier = 'C'
    reason = 'label'
  } else if (length >= 40 && sentence) {
    tier = sourceKind === 'note' ? 'A' : 'B'
    reason = sourceKind === 'note' ? 'complete_note' : 'complete_paragraph'
  } else if (length >= 16 && sentence) {
    // A short sentence is a summary fragment, not a dataset row: keep it
    // searchable as Reference but never grade it A/B.
    tier = 'C'
    reason = 'short_sentence'
  } else if (length < 16) {
    tier = 'C'
    reason = 'short_label'
  } else {
    tier = 'C'
    reason = 'no_sentence_end'
  }

  const score =
    Math.round(
      ((sentence ? 1 : length >= 40 ? 0.6 : 0) * 0.35 +
        (heading ? 0 : 1) * 0.25 +
        density * 0.2 +
        provenance * 0.1 +
        factual * 0.1) *
        1000,
    ) / 1000

  return {
    tier,
    label: QUALITY_LABELS[tier],
    score,
    usage: usageForTier(tier),
    reason,
    signals: {
      length,
      sentence,
      heading,
      verbs,
      density_hits: densityHits,
      density: Math.round(density * 1000) / 1000,
      provenance: Math.round(provenance * 1000) / 1000,
      factual: Math.round(factual * 1000) / 1000,
    },
  }
}

/** Convenience: the tier alone. */
export function qualityTier(text, meta) {
  return classifyQuality(text, meta).tier
}

/**
 * Coerce an explicit tier when present, otherwise classify. An explicit tier is
 * how migrations force the 503 index rows to C without re-reading their text.
 */
export function resolveQuality(text, meta, explicit) {
  if (explicit !== undefined && explicit !== null && String(explicit).trim().length > 0) {
    const tier = normalizeQuality(explicit)
    return { tier, usage: usageForTier(tier), source: 'explicit' }
  }
  const result = classifyQuality(text, meta)
  return { tier: result.tier, usage: result.usage, source: 'classified' }
}

/** Human-facing 0–100 score, useful to rank two rows of the same tier. */
export function qualityScore(text, meta) {
  return Math.round(classifyQuality(text, meta).score * 100)
}

/**
 * The rate of heading-shaped rows in a set — the panel's "标题占比" and the
 * Brief's G10.1 zero-heading gate both read this.
 */
export function headingRatio(texts) {
  const items = Array.isArray(texts) ? texts : []
  if (items.length === 0) return 0
  const headings = items.filter((text) => isHeading(text)).length
  return Math.round((headings / items.length) * 1000) / 1000
}

/** Average code-point length, rounded to one decimal (panel + datasheet). */
export function averageLength(texts) {
  const items = Array.isArray(texts) ? texts : []
  if (items.length === 0) return 0
  const total = items.reduce((sum, text) => sum + codePointLength(text), 0)
  return Math.round((total / items.length) * 10) / 10
}

/**
 * Provenance axis (v6): where a row came from, independent of readability.
 *   authored  human-written/reviewed note or doc prose
 *   observed  machine-captured fact from a session
 *   reference imported index/heading kept only for search
 *   junk      extraction residue that should never leave Reference
 */
export function provenanceFor(meta = {}) {
  const subject = String(meta.subject ?? '')
  const ref = String(meta.source_ref ?? '')
  const kind = String(meta.source_kind ?? meta.kind ?? '').trim().toLowerCase()
  const origin = String(meta.origin ?? '').trim().toLowerCase()
  if (subject.startsWith('stack:') || /(?:^|[/:])import-stack\.md(?:#L\d+)?$/.test(ref)) return 'reference'
  if (origin === 'authored') return 'authored'
  if (kind === 'doc') return 'reference'
  return 'observed'
}

/**
 * v6 profile: keep the classifier's readability signal, but decide the stored
 * tier from provenance + usability instead of prose shape alone. Short atomic
 * facts with a verb and provenance are usable memory units → B, not C.
 *
 * @returns {{tier:'A'|'B'|'C'|'D', score:number, provenance:string, reason:string, signals:object}}
 */
export function evaluateFact(text, meta = {}) {
  const classified = classifyQuality(text, meta)
  const provenance = provenanceFor(meta)
  const signals = classified.signals ?? {}
  const confidence = Number(meta.confidence ?? 0.8)
  let tier = classified.tier
  let score = classified.score
  let reason = classified.reason

  if (provenance === 'reference') {
    tier = 'C'
    score = Math.min(score, 0.2)
    reason = 'reference'
  } else if (signals.heading || tier === 'D') {
    tier = 'D'
    score = Math.min(score, 0.1)
  } else if (provenance === 'authored') {
    if (String(meta.source_kind ?? '') === 'note') {
      tier = 'A'
      score = Math.max(score, 0.9)
      reason = 'authored_note'
    } else if (classified.tier === 'A' || classified.tier === 'B') {
      tier = 'B'
      score = Math.max(score, 0.7)
    } else {
      tier = 'C'
      score = Math.min(score, 0.35)
    }
  } else {
    const value = compact(text)
    const artifact = /[|{}\[\]()<>`]|^\s*[-*/#]/.test(value) || /[:：]\s*[A-Za-z0-9_.\/-]+/.test(value)
    const usable =
      !signals.heading &&
      !artifact &&
      Number(signals.length ?? 0) >= 16 &&
      Number(signals.length ?? 0) <= 240 &&
      Boolean(signals.verbs) &&
      confidence >= 0.6 &&
      (Boolean(signals.sentence) || Number(signals.density_hits ?? 0) >= 2)
    if (usable) {
      tier = 'B'
      score = Math.max(score, 0.65)
      reason = 'observed_usable'
    } else {
      tier = 'C'
      score = Math.min(score, 0.35)
    }
  }
  const finalProvenance = tier === 'D' && provenance === 'observed' ? 'junk' : provenance
  return { tier, score, provenance: finalProvenance, reason, signals }
}
