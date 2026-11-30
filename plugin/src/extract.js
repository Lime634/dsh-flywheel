/**
 * Rule-based fact extraction with a controlled predicate table
 * (ARCHITECTURE §8.2, §11.2 stage 2; WBS T3.4). Zero model calls — axiom A1.
 *
 * `candidates()` is pure: it only reads the tagged utterance. `runExtraction()`
 * takes a db and performs the whole offline stage: tag → dedupe → candidate →
 * entity resolution → bitemporal merge → FTS.
 *
 * Why a controlled predicate table: free-text predicates cannot be normalised
 * or decayed (Fillmore frame semantics, §2.4). Every fact's predicate is one of
 * `PREDICATES`; Chinese/English synonyms are folded onto the same name.
 */

import { sessionRef } from './refs.js'
import { classifyEntity, resolveEntity } from './resolve.js'
import { applyMerge } from './temporal.js'
import { createDedupeWindow } from './dedupe.js'
import { tag } from './ling.js'

/**
 * Controlled predicate table. `direction` describes how (subject, object) map
 * onto the relation; `decay` selects the recency τ of §9.2
 * (preference 90d, fact 365d, decision ∞).
 */
export const PREDICATES = Object.freeze(
  [
    {
      name: 'uses',
      zh: ['使用', '用', '采用', '用的是', '改用'],
      en: ['use', 'uses', 'used', 'using', 'adopt'],
      direction: 'forward',
      decay: 'preference',
    },
    {
      name: 'depends_on',
      zh: ['依赖', '依赖于', '取决于'],
      en: ['depends on', 'relies on'],
      direction: 'forward',
      decay: 'fact',
    },
    {
      name: 'decides',
      zh: ['决定', '决定使用', '决定用', '确定', '就按', '定下来', '以后都', '默认'],
      en: ['decided to use', 'will use', 'go with', 'settle on'],
      direction: 'forward',
      decay: 'decision',
    },
    {
      name: 'rejects',
      zh: ['不用', '不要用', '别用', '不再使用', '弃用', '停止使用'],
      en: ['stop using', 'avoid', 'not use'],
      direction: 'forward',
      decay: 'decision',
    },
    {
      name: 'prefers',
      zh: ['偏好', '更喜欢', '倾向于', '首选', '喜欢'],
      en: ['prefer', 'prefers', 'favor'],
      direction: 'forward',
      decay: 'preference',
    },
    {
      name: 'is',
      zh: ['是', '为', '叫', '命名为'],
      en: ['is', 'equals'],
      direction: 'symmetric',
      decay: 'fact',
    },
    {
      name: 'has',
      zh: ['包含', '含有', '拥有'],
      en: ['has', 'contains', 'includes'],
      direction: 'forward',
      decay: 'fact',
    },
    {
      name: 'located_at',
      zh: ['位于', '放在', '存放在', '存储在', '保存在'],
      en: ['located at', 'stored at', 'lives in'],
      direction: 'forward',
      decay: 'fact',
    },
    {
      name: 'runs',
      zh: ['运行在', '跑在', '部署在', '运行'],
      en: ['runs on'],
      direction: 'forward',
      decay: 'fact',
    },
    {
      name: 'failed_with',
      zh: ['报错', '失败', '出错', '抛错'],
      en: ['fails with', 'failed with', 'errors with'],
      direction: 'forward',
      decay: 'fact',
    },
    {
      name: 'works_at',
      zh: ['工作于', '就职于'],
      en: ['works at'],
      direction: 'forward',
      decay: 'fact',
    },
    {
      name: 'part_of',
      zh: ['属于'],
      en: ['part of', 'belongs to'],
      direction: 'forward',
      decay: 'fact',
    },
    {
      name: 'changed_to',
      zh: ['改成', '改为', '换成', '切换到'],
      en: ['changed to', 'switched to'],
      direction: 'forward',
      decay: 'fact',
    },
  ].map((item) => Object.freeze(item)),
)

/** Synonym → canonical predicate name (Chinese/English merged). */
export const SYNONYMS = new Map()
for (const item of PREDICATES) {
  for (const synonym of [...item.zh, ...item.en]) SYNONYMS.set(synonym.toLowerCase(), item.name)
}

/** Recency τ in days per decay class (§9.2); `null` = never decays. */
export const DECAY_TAU_DAYS = Object.freeze({ preference: 90, fact: 365, decision: null })

/** Is `name` (a canonical name only) in the controlled table? */
export function isPredicate(name) {
  const value = String(name ?? '')
  return PREDICATES.some((item) => item.name === value)
}

export function predicate(name) {
  const value = String(name ?? '').toLowerCase()
  const canonical = SYNONYMS.get(value) ?? (PREDICATES.some((item) => item.name === value) ? value : undefined)
  return canonical === undefined ? undefined : PREDICATES.find((item) => item.name === canonical)
}

export function predicateName(synonym) {
  return SYNONYMS.get(String(synonym ?? '').toLowerCase())
}

const SOURCE_BY_ROLE = Object.freeze({
  user: 'user_assert',
  assistant: 'assistant_claim',
  tool: 'tool_output',
  system: 'doc',
})

const ROLE_SUBJECT = Object.freeze({ user: 'user', assistant: 'assistant', tool: 'tool', system: 'system' })

const BASE_CONFIDENCE = Object.freeze({
  user_assert: 0.8,
  tool_output: 0.9,
  doc: 0.7,
  assistant_claim: 0.6,
  inferred: 0.5,
})

const HEDGE_CAP = 0.6
const UNCERTAIN_CAP = 0.4

const STOP_SUBJECTS = new Set([
  '已经', '然后', '所以', '但是', '但', '并', '又', '还', '都', '也', '就', '先', '再',
  '最后', '同时', '不过', '而且', '因为', '如果', '现在', '刚才',
  'it', 'this', 'that', 'there', 'we', 'i', 'you', 'they', 'he', 'she', 'the', 'a', 'an',
  'and', 'but', 'so', 'then',
])

const PRONOUNS = new Set(['它', '这个', '那个', '这些', '那些', '其', 'it', 'this', 'that', 'them', 'these', 'those'])

const OBJECT_CUT = /(?:作为|用于|以便|用来|的时候|可以|就能|以后|之后|从而|使得).*$/u
const LEADING_NOISE = /^(?:了|的|着|过)+/u
const TRAILING_PARTICLES = /[的了呢吧啊嘛呀]+$/u
const QUOTES = /[`"'“”‘’《》「」【】]/g

function round3(value) {
  return Math.round(value * 1000) / 1000
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

/** Strip quotes/particles and cut "pnpm 作为包管理器" down to "pnpm". */
export function cleanObject(raw) {
  let value = String(raw ?? '').trim()
  value = value.replace(LEADING_NOISE, '')
  value = value.replace(OBJECT_CUT, '')
  value = value.replace(QUOTES, '')
  value = value.replace(/[，。！？；：、,.!?;:]+$/u, '').trim()
  value = value.replace(TRAILING_PARTICLES, '').trim()
  if (value.length === 0 || value.length > 60) return undefined
  if (PRONOUNS.has(value.toLowerCase())) return undefined
  return value
}

/** Remove leading pronouns/project words and trailing locative particles. */
export function cleanSubject(raw) {
  let value = String(raw ?? '').trim()
  let previous = ''
  while (value !== previous) {
    previous = value
    value = value.replace(/^(?:我们|我|咱们|本|这个|那个|the|this|that|my|our)\s*/iu, '')
    value = value.replace(/^(?:项目|仓库|repo|project|workdir)\s*/iu, '')
  }
  value = value.replace(QUOTES, '').replace(/(?:的|里|中|上)$/u, '').trim().replace(/\s+/g, ' ')
  if (value.length === 0 || value.length > 40) return undefined
  if (STOP_SUBJECTS.has(value.toLowerCase())) return undefined
  return value
}

/** Build one draft; confidence follows source kind and stance caps (§8.2). */
function makeDraft(utterance, sourceKind, subject, predicateNameValue, object, extra = {}) {
  if (!isPredicate(predicateNameValue)) return undefined
  const subjectValue = subject === undefined ? undefined : String(subject).trim()
  const objectValue = cleanObject(object)
  if (subjectValue === undefined || subjectValue.length === 0 || objectValue === undefined) return undefined
  if (subjectValue.toLowerCase() === objectValue.toLowerCase()) return undefined

  let confidence = BASE_CONFIDENCE[sourceKind] ?? BASE_CONFIDENCE.inferred
  if (utterance.act === 'repair') confidence += 0.1
  if (utterance.act === 'commit') confidence += 0.05
  if (utterance.stance === 'hedged') confidence = Math.min(confidence, HEDGE_CAP)
  if (utterance.stance === 'uncertain') confidence = Math.min(confidence, UNCERTAIN_CAP)

  const validFrom = Number(utterance.created_at ?? utterance.valid_from ?? 0)
  const draft = {
    subject: subjectValue,
    predicate: predicateNameValue,
    object: objectValue,
    polarity: extra.polarity === 0 ? 0 : 1,
    confidence: round3(clamp(confidence, 0, 0.95)),
    source_kind: sourceKind,
    source_ref: sessionRef(utterance.session_id, utterance.seq),
    valid_from: validFrom,
  }
  if (utterance.domain !== undefined) draft.domain = utterance.domain
  if (extra.retracts === true) draft.retracts = true
  return draft
}

const RULES = [
  // "我说的是 pnpm 不是 uv" — a repair states the corrected value and rejects
  // the old one; this is the highest-value signal of §2.4.
  {
    name: 'repair-pair',
    re: /^(?<s>.{0,30}?)\s*(?:我)?(?:说的|指的是)\s*是?\s*(?<o>[^\s，。！？；;：]+)\s*(?:不是|而不是)\s*(?<o2>[^\s，。！？；;：]+)/u,
    build(match) {
      return [
        { predicate: 'decides', object: match.groups.o },
        { predicate: 'rejects', object: match.groups.o2 },
      ]
    },
  },
  // "我决定用 pnpm 不用 npm" / "以后统一使用 uv".
  {
    name: 'decision',
    re: /^(?<s>.{0,30}?)\s*(?:决定|确定|就按|定下来|以后(?:都|统一|一律)|默认)\s*(?:改用|采用|使用|用)?\s*(?<o>[^\s，。！？；;：]+)(?:\s*(?:而不是|别用|不要用|不用)\s*(?<o2>[^\s，。！？；;：]+))?/u,
    build(match) {
      const drafts = [{ predicate: 'decides', object: match.groups.o }]
      if (match.groups.o2 !== undefined) drafts.push({ predicate: 'rejects', object: match.groups.o2 })
      return drafts
    },
  },
  // "用 pnpm 别用 npm" / "use pnpm instead of npm".
  {
    name: 'decision-pair',
    re: /^(?<s>.{0,30}?)\s*(?:使用|用|采用|改用)\s*(?<o>[^\s，。！？；;：]+?)\s*(?:而不是|别用|不要用|不用)\s*(?<o2>[^\s，。！？；;：]+)/u,
    build(match) {
      return [
        { predicate: 'decides', object: match.groups.o },
        { predicate: 'rejects', object: match.groups.o2 },
      ]
    },
  },
  {
    name: 'rejects',
    re: /^(?<s>.{0,30}?)\s*(?:(?:不再|不要|别|停止|弃用)(?:再)?(?:使用|用|采用)?|不用)\s*(?<o>[^\s，。！？；;：]+)$/u,
    build(match) {
      return [{ predicate: 'rejects', object: match.groups.o }]
    },
  },
  {
    name: 'changed_to',
    re: /^(?<s>.{0,30}?)\s*(?:改成|改为|换成|切换到)\s*(?<o>[^\s，。！？；;：]+)/u,
    build(match) {
      return [{ predicate: 'changed_to', object: match.groups.o }]
    },
  },
  {
    name: 'located_at',
    re: /^(?<s>.{0,30}?)\s*(?:位于|放在|存放在|存储在|保存在)\s*(?<o>(?:~|\.{1,2})?[\/\\][^\s，。！？；;：]+)/u,
    build(match) {
      return [{ predicate: 'located_at', object: match.groups.o }]
    },
  },
  {
    name: 'failed_with',
    re: /^(?<s>.{1,30}?)\s*(?:报错|失败|出错|抛错)(?:了)?\s*(?:信息|码|代码)?\s*[是为:：]?\s*(?<o>[A-Za-z][A-Za-z0-9_.-]{2,40})/u,
    build(match) {
      return [{ predicate: 'failed_with', object: match.groups.o }]
    },
  },
  {
    name: 'depends_on',
    re: /^(?<s>.{0,30}?)\s*(?:依赖(?:于)?|取决于)\s*(?<o>[^\s，。！？；;：]+)/u,
    build(match) {
      return [{ predicate: 'depends_on', object: match.groups.o }]
    },
  },
  {
    name: 'uses',
    // The lookbehind stops the single-char 用 from stealing 使用/改用: without
    // it the lazy subject would end in "使" and the verb would match "用".
    re: /^(?<s>.{0,30}?)\s*(?:使用|采用|用的是|改用|(?<![使采改适利])用)\s*(?<o>[^\s，。！？；;：]+)/u,
    build(match) {
      return [{ predicate: 'uses', object: match.groups.o }]
    },
  },
  {
    name: 'prefers',
    re: /^(?<s>.{0,30}?)\s*(?:偏好|更喜欢|倾向于|首选|喜欢)\s*(?<o>[^\s，。！？；;：]+)/u,
    build(match) {
      return [{ predicate: 'prefers', object: match.groups.o }]
    },
  },
  {
    name: 'runs',
    re: /^(?<s>.{0,30}?)\s*(?:运行在|跑在|部署在|运行)\s*(?<o>[^\s，。！？；;：]+)/u,
    build(match) {
      return [{ predicate: 'runs', object: match.groups.o }]
    },
  },
  {
    name: 'works_at',
    re: /^(?<s>.{0,30}?)\s*(?:工作于|就职于)\s*(?<o>[^\s，。！？；;：]+)/u,
    build(match) {
      return [{ predicate: 'works_at', object: match.groups.o }]
    },
  },
  {
    name: 'part_of',
    re: /^(?<s>.{0,30}?)\s*属于\s*(?<o>[^\s，。！？；;：]+)/u,
    build(match) {
      return [{ predicate: 'part_of', object: match.groups.o }]
    },
  },
  {
    name: 'has',
    re: /^(?<s>.{0,30}?)\s*(?:包含|含有|拥有)\s*(?<o>[^\s，。！？；;：]+)/u,
    build(match) {
      return [{ predicate: 'has', object: match.groups.o }]
    },
  },
  // English rules (before the loose Chinese `is`, which they cannot match).
  {
    name: 'en-decides',
    re: /^(?<s>[A-Za-z][\w .-]{0,30}?)\s+(?:decided to use|will use|go(?:ing)? with|settle on)\s+(?<o>[\w@./:+-]+)/i,
    build(match) {
      return [{ predicate: 'decides', object: match.groups.o }]
    },
  },
  {
    name: 'en-uses',
    re: /^(?<s>[A-Za-z][\w .-]{0,30}?)\s+(?:uses?|adopts?|relies on)\s+(?<o>[\w@./:+-]+)/i,
    build(match) {
      return [{ predicate: 'uses', object: match.groups.o }]
    },
  },
  {
    name: 'en-depends',
    re: /^(?<s>[A-Za-z][\w .-]{0,30}?)\s+depends on\s+(?<o>[\w@./:+-]+)/i,
    build(match) {
      return [{ predicate: 'depends_on', object: match.groups.o }]
    },
  },
  {
    name: 'en-located',
    re: /^(?<s>[A-Za-z][\w .-]{0,20}?)\s+(?:is located at|is stored at|lives in)\s+(?<o>[\/~][\w@./:+-]+)/i,
    build(match) {
      return [{ predicate: 'located_at', object: match.groups.o }]
    },
  },
  {
    name: 'en-fails',
    re: /^(?<s>[A-Za-z][\w .-]{0,20}?)\s+(?:fails?|failed|errors?)\s+(?:with\s+)?(?<o>[A-Za-z][\w.-]{2,40})/i,
    build(match) {
      return [{ predicate: 'failed_with', object: match.groups.o }]
    },
  },
  {
    name: 'en-prefers',
    re: /^(?<s>[A-Za-z][\w .-]{0,20}?)\s+prefers?\s+(?<o>[\w@./:+-]+)/i,
    build(match) {
      return [{ predicate: 'prefers', object: match.groups.o }]
    },
  },
  {
    name: 'en-is',
    re: /^(?<s>[A-Za-z][\w .-]{0,20}?)\s+(?:is|equals)\s+(?<o>[\w@./:+-]+)/i,
    build(match) {
      return [{ predicate: 'is', object: match.groups.o }]
    },
  },
  // The loosest rule: a plain copula. Guards stop "这个是用来测试的" from
  // becoming a fact.
  {
    name: 'is',
    re: /^(?<s>.{1,16}?)\s*(?:是|为)\s*(?<o>.+)$/u,
    guard(match) {
      return !/^(?:用来|为了|因为|由于|被|由|不|没|在)/u.test(match.groups.o.trim())
    },
    build(match) {
      return [{ predicate: 'is', object: match.groups.o }]
    },
  },
]

/** Apply the rule table to one clause; first matching rule wins per clause. */
function clauseDrafts(clause, utterance, sourceKind) {
  const text = clause.trim()
  if (text.length === 0) return []
  const fallbackSubject = utterance.subjectHint ?? ROLE_SUBJECT[utterance.role] ?? 'user'
  const drafts = []
  for (const rule of RULES) {
    const match = text.match(rule.re)
    if (match === null || match.groups === undefined) continue
    if (typeof rule.guard === 'function' && !rule.guard(match)) continue
    const subject = cleanSubject(match.groups.s) ?? fallbackSubject
    for (const item of rule.build(match)) {
      const draft = makeDraft(utterance, sourceKind, subject, item.predicate, item.object, item)
      if (draft !== undefined) drafts.push(draft)
    }
    if (drafts.length > 0) return drafts
  }
  return []
}

/**
 * Candidate fact drafts for one tagged utterance (§11.2 stage 2). Pure.
 *
 * - `request` / `express` utterances produce nothing (§8.2: only commit/assert
 *   carry storable propositions; repair is kept as a correction signal)
 * - quarantined (instruction-shaped) utterances produce nothing (§14.4)
 * - a hedged stance caps confidence at 0.6
 *
 * @param {Record<string, any>} taggedUtterance row from `ling.tag` (+ optional `subjectHint`)
 * @returns {Array<{subject: string, predicate: string, object: string, polarity: number,
 *   confidence: number, source_kind: string, source_ref: string, valid_from: number, domain?: string}>}
 */
export function candidates(taggedUtterance) {
  const utterance = taggedUtterance
  if (utterance === null || typeof utterance !== 'object') return []
  if (utterance.act === 'request' || utterance.act === 'express') return []
  if (Number(utterance.quarantine) === 1) return []
  const text = String(utterance.text ?? '')
  if (text.length === 0) return []

  const sourceKind = SOURCE_BY_ROLE[utterance.role] ?? 'inferred'
  const clauses = text.split(/[。！？!?；;\n，,]/u)
  const drafts = []
  const seen = new Set()
  for (const clause of clauses) {
    for (const draft of clauseDrafts(clause, utterance, sourceKind)) {
      const key = `${draft.subject}\u0000${draft.predicate}\u0000${draft.object}\u0000${draft.polarity}`
      if (seen.has(key)) continue
      seen.add(key)
      drafts.push(draft)
    }
  }
  return drafts
}

/** Session hint: the first subject that is not the role fallback. */
function deriveHint(drafts, role) {
  const fallback = ROLE_SUBJECT[role] ?? 'user'
  const explicit = drafts.find((draft) => draft.subject !== fallback)
  return explicit === undefined ? undefined : explicit.subject
}

/** Map surface forms onto canonical entity display names (alias merge). */
function canonicalDraft(db, draft, now) {
  const subject = resolveEntity(db, draft.subject, classifyEntity(draft.subject), { now })
  const object = resolveEntity(db, draft.object, classifyEntity(draft.object), { now })
  return {
    ...draft,
    subject: subject === undefined ? draft.subject : subject.name,
    object: object === undefined ? draft.object : object.name,
  }
}

/**
 * Offline extraction stage over the `utterance` table (WBS T3.4/T3.5/T3.7).
 *
 * Reads utterances after the per-session cursor (`extract.last_seq.<session>`,
 * §7.2), applies exact/near-duplicate suppression (§11.2 stage 1), extracts
 * candidates, resolves entities, then merges bitemporally and indexes FTS.
 * Re-running with the same cursor is a no-op; `reprocess` replays old rows and
 * still adds nothing (idempotency, T3.7).
 *
 * @param {import('./db.js').Db} db
 * @param {{sessionId?: string, limit?: number, now?: number, reprocess?: boolean}} [opts]
 * @returns {{scanned: number, facts: number, closed: number, contested: number, skipped: number,
 *   sessions: string[]}}
 */
export function runExtraction(db, opts = {}) {
  const { sessionId, limit = 5000, reprocess = false } = opts
  const now = Number(opts.now ?? Date.now())
  const counts = { scanned: 0, facts: 0, closed: 0, contested: 0, skipped: 0, sessions: [] }
  const drafts = []

  const sessions = sessionId === undefined
    ? db.all('SELECT DISTINCT session_id FROM utterance ORDER BY session_id').map((row) => row.session_id)
    : [String(sessionId)]

  db.tx(() => {
    for (const sid of sessions) {
      const cursorKey = `extract.last_seq.${sid}`
      const cursor = reprocess ? 0 : Number(db.meta(cursorKey) ?? 0)
      const rows = db.all(
        'SELECT * FROM utterance WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT ?',
        sid,
        cursor,
        limit,
      )
      if (rows.length === 0) continue
      counts.sessions.push(sid)

      const window = createDedupeWindow({ limit: 200 })
      let hint
      for (const row of rows) {
        counts.scanned += 1
        const tagged = tag(row)
        if ((row.act ?? null) === null || (row.stance ?? null) === null) {
          db.run('UPDATE utterance SET act = ?, stance = ? WHERE id = ?', tagged.act, tagged.stance, row.id)
        }
        const duplicate = window.check(tagged.text)
        if (duplicate !== undefined) {
          counts.skipped += 1
          continue
        }
        window.add(tagged.text)
        const found = candidates({ ...tagged, subjectHint: hint })
        if (found.length === 0) {
          counts.skipped += 1
          continue
        }
        if (hint === undefined) hint = deriveHint(found, tagged.role)
        for (const draft of found) drafts.push(canonicalDraft(db, draft, now))
      }
      // Advance the watermark even when every row was skipped, otherwise the
      // same rows would be re-read (and re-skipped) forever (§7.2).
      db.setMeta(cursorKey, rows[rows.length - 1].seq)
    }
    const applied = applyMerge(db, drafts, { now })
    counts.facts = applied.created
    counts.closed = applied.closed
    counts.contested = applied.contested
    counts.skipped += applied.skipped
  })

  return counts
}
