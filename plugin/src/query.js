/**
 * Query construction: sanitize → segment → stop words → df prune → quote (§9.2.2, WBS T4.2).
 *
 * Why every user byte goes through here: FTS5 throws on raw input (`build/12`
 * is a syntax error — FEASIBILITY §2.2/§2.3), and a bare high-frequency word
 * costs 42 ms at 100k rows (30k: 130 ms). Both are avoided at construction
 * time, never by catching the exception later.
 *
 * Contract: never throw, for any input (`''`, `'"'`, `'*'`, `'a AND b'`,
 * `'build/12'`, emoji, 10k chars, SQL-ish strings, null, objects).
 */

import { detectLang, isStopWord, normalizeText, segment } from './text.js'
import { corpusSize, dfOf, phrase } from './index.js'

const CJK_SINGLE = /^[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]$/
/** A CJK word of two or more characters (the write path may store it char-separated). */
const CJK_WORD = /^[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]{2,}$/

/** True for a single CJK character: never a stop word, never df-pruned (it is part of a phrase). */
export function isCjkSingle(term) {
  return CJK_SINGLE.test(String(term ?? ''))
}
const MAX_INPUT_CHARS = 4096
const MAX_RAW_TOKENS = 32
const MAX_TERMS = 16
const DAY_MS = 86_400_000

/** Stop words specific to recall queries (on top of text.js's generic list). */
const STOP_QUERY = new Set([
  '上次', '之前', '以前', '刚才', '那个', '这个', '那些', '这些', '什么', '怎么',
  '为什么', '哪个', '哪些', '还是', '就是', '已经', '一下', '一个', '现在', '当时',
  'last', 'time', 'previous', 'earlier', 'before', 'again', 'something', 'thing',
])

/**
 * Small, extensible ZH↔EN synonym map (§9.2 / appendix D3 "query expansion").
 * Values are alternatives; lookup is bidirectional, so `synonyms('restart')`
 * also returns 重启. Keep it tiny — every entry widens the OR group.
 */
const SYNONYMS = new Map([
  ['编译', ['build', 'compile', '构建']],
  ['构建', ['build', '编译']],
  ['重启', ['restart', '重开', '重新启动']],
  ['重开', ['restart', '重启']],
  ['报错', ['error', '错误', '异常', '失败']],
  ['错误', ['error', '报错', '异常']],
  ['失败', ['fail', '失败', 'error']],
  ['部署', ['deploy', '发布']],
  ['发布', ['deploy', '发布', 'release']],
  ['测试', ['test', '测试']],
  ['依赖', ['dependency', 'deps', '依赖']],
  ['配置', ['config', 'settings', '配置']],
  ['日志', ['log', 'logs', '日志']],
  ['路径', ['path', '路径']],
  ['端口', ['port', '端口']],
  ['占用', ['in use', 'occupied', '占用']],
  ['内存', ['memory', 'ram', '内存']],
  ['磁盘', ['disk', '磁盘']],
  ['网络', ['network', '网络']],
  ['数据库', ['db', 'database', '数据库']],
  ['服务', ['service', 'daemon', '服务']],
  ['代理', ['proxy', '代理']],
  ['安装', ['install', '安装']],
  ['删除', ['delete', 'remove', '删除']],
  ['用户', ['user', '用户']],
  ['项目', ['project', 'repo', '项目']],
  ['文档', ['docs', 'document', '文档']],
  ['函数', ['function', '函数']],
  ['变量', ['variable', '变量']],
  ['性能', ['performance', '性能']],
  ['超时', ['timeout', '超时']],
  ['权限', ['permission', '权限']],
  ['缓存', ['cache', '缓存']],
  ['证书', ['certificate', 'tls', '证书']],
  ['队列', ['queue', '队列']],
  ['并发', ['concurrency', '并发']],
  ['锁', ['lock', '锁']],
  ['版本', ['version', '版本']],
  ['工具', ['tool', '工具']],
  ['偏好', ['prefer', 'preference', '偏好']],
  ['风格', ['style', '风格']],
  ['目标', ['goal', '目标']],
  ['计划', ['plan', '计划']],
  ['决策', ['decision', '决定']],
])

const REVERSE_SYNONYMS = (() => {
  const reverse = new Map()
  for (const [key, values] of SYNONYMS) {
    for (const value of values) {
      if (value === key) continue
      const list = reverse.get(value) ?? new Set()
      list.add(key)
      reverse.set(value, list)
    }
  }
  return reverse
})()

/** Extend the synonym table at runtime (config / tests); returns the added count. */
export function extendSynonyms(pairs) {
  let added = 0
  if (pairs === null || typeof pairs !== 'object') return added
  for (const [key, values] of Object.entries(pairs)) {
    const term = String(key).trim().toLowerCase()
    if (term.length === 0) continue
    const list = (Array.isArray(values) ? values : [values]).map((value) => String(value).trim().toLowerCase()).filter(Boolean)
    if (list.length === 0) continue
    const existing = SYNONYMS.get(term) ?? []
    SYNONYMS.set(term, [...new Set([...existing, ...list])])
    added += 1
  }
  return added
}

/** Synonyms of one term, both directions; always an array (possibly empty). */
export function synonyms(term) {
  try {
    const key = String(term ?? '').trim().toLowerCase()
    if (key.length === 0) return []
    const out = new Set()
    for (const value of SYNONYMS.get(key) ?? []) out.add(value)
    for (const value of REVERSE_SYNONYMS.get(key) ?? []) out.add(value)
    return [...out]
  } catch {
    return []
  }
}

function clampNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

/** Coerce anything into a string without throwing (hostile input rule). */
function asString(raw) {
  if (typeof raw === 'string') return raw
  if (raw === null || raw === undefined) return ''
  if (typeof raw === 'number' || typeof raw === 'boolean' || typeof raw === 'bigint') return String(raw)
  try {
    const json = JSON.stringify(raw)
    return typeof json === 'string' ? json : ''
  } catch {
    return ''
  }
}

/** One token: NFKC + trim; latin terms lower-case for df lookups. */
function cleanToken(token) {
  const value = String(token ?? '').normalize('NFKC').trim()
  return value
}

function stopWordOf(token) {
  return isStopWord(token) || STOP_QUERY.has(token.toLowerCase())
}

/**
 * Group kept tokens into FTS "groups". A group has one or more alternative
 * spellings; groups are AND-ed, alternatives OR-ed.
 *
 * Runs of single CJK characters are merged back into one alternative using a
 * space-separated phrase: the write path stores `重 启`, and unicode61 keeps
 * each CJK character as its own token there, so `"重 启"` is the adjacency
 * phrase that matches. This is what makes a 2-character Chinese word such as
 * 重启 recallable even though Intl.Segmenter splits it into two characters.
 */
export function groupTerms(terms) {
  const groups = []
  let run = []
  const flush = () => {
    if (run.length === 0) return
    if (run.length === 1) groups.push({ terms: [run[0]], base: run[0], alternatives: [run[0]] })
    else {
      const whole = run.join('')
      const adjacency = run.join(' ')
      groups.push({ terms: [...run], base: whole, alternatives: [adjacency, whole] })
    }
    run = []
  }
  for (const term of terms) {
    if (CJK_SINGLE.test(term)) {
      run.push(term)
      if (run.length >= 4) flush()
    } else {
      flush()
      // A CJK word may be indexed character by character (`上 传`), so the
      // adjacency phrase has to be an alternative or the seg channel misses it.
      groups.push({ terms: [term], base: term, alternatives: [term] })
    }
  }
  flush()
  return groups
}

/** Tokens plus the whitespace boundary that preceded them (a user-typed word break). */
function tokenEntries(text) {
  const entries = []
  let cursor = 0
  for (const term of segment(text)) {
    const at = text.indexOf(term, cursor)
    const gap = at > cursor && /\s/.test(text.slice(cursor, at))
    entries.push({ term, break: gap })
    if (at >= 0) cursor = at + term.length
  }
  return entries
}

/**
 * Group entries into AND-ed groups, flushing at user-typed word boundaries so
 * `"白模 分块"` never fuses into the adjacency phrase `"白 模 分 块"`.
 */
export function groupEntries(entries) {
  const groups = []
  let run = []
  const flush = () => {
    if (run.length === 0) return
    if (run.length === 1) groups.push({ terms: [run[0]], base: run[0], alternatives: [run[0]] })
    else {
      const whole = run.join('')
      groups.push({ terms: [...run], base: whole, alternatives: [run.join(' '), whole] })
    }
    run = []
  }
  for (const entry of entries) {
    const term = String(entry?.term ?? '')
    if (term.length === 0) continue
    if (entry.break === true) flush()
    if (CJK_SINGLE.test(term)) {
      run.push(term)
      if (run.length >= 4) flush()
    } else {
      flush()
      groups.push({ terms: [term], base: term, alternatives: [term] })
    }
  }
  flush()
  return groups
}

/**
 * Character-adjacency phrases for contiguous CJK runs in the raw query.
 *
 * The write path indexes CJK words character by character (`分 块 上 传`), so a
 * space-separated phrase over every character recalls words the segmenter
 * splinters and the stop-word list would otherwise shorten (`分块上传`).
 * Returned as bare phrases; the caller joins them into a MATCH expression.
 */
export function cjkPhrases(raw) {
  const text = normalizeText(asString(raw).slice(0, MAX_INPUT_CHARS))
  const phrases = []
  for (const run of text.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]{2,}/g) ?? []) {
    if (run.length > 12) continue
    phrases.push([...run].join(' '))
  }
  return [...new Set(phrases)]
}

/**
 * FTS5 MATCH string for a list of groups.
 * Each group becomes `"alt"` or `("alt1" OR "alt2" ...)`; groups are AND-ed.
 * `minLength` drops alternatives too short for the target index (trigram needs ≥3).
 * `requireAll` makes the whole query undefined when one group has no qualifying
 * alternative — used for the trigram channel, where silently dropping a group
 * would weaken AND semantics (e.g. a Chinese 2-char group disappearing and the
 * query matching unrelated rows on its Latin synonym only).
 */
export function matchQuery(groups, { expand = false, minLength = 1, requireAll = false, allowSynonym = undefined } = {}) {
  if (!Array.isArray(groups) || groups.length === 0) return undefined
  const parts = []
  for (const group of groups) {
    const alternatives = Array.isArray(group.alternatives) && group.alternatives.length > 0 ? group.alternatives : group.terms
    const expanded = []
    for (const alternative of alternatives) expanded.push(String(alternative))
    if (expand) {
      const add = (synonym) => {
        if (allowSynonym !== undefined && !allowSynonym(synonym)) return
        expanded.push(synonym)
      }
      for (const term of group.terms) for (const synonym of synonyms(term)) add(synonym)
      for (const synonym of synonyms(group.base)) add(synonym)
    }
    const kept = [...new Set(expanded.filter((alternative) => alternative.length > 0 && alternative.length >= minLength))]
    if (kept.length === 0) {
      if (requireAll) return undefined
      continue
    }
    parts.push(kept.length === 1 ? phrase(kept[0]) : `(${kept.map(phrase).join(' OR ')})`)
  }
  // FTS5 needs an explicit AND when a phrase is followed by a parenthesised
  // OR-group: implicit adjacency is a syntax error in that position.
  return parts.length === 0 ? undefined : parts.join(' AND ')
}

/** Start of the local calendar day, used by the time-window parser. */
function startOfDay(ms) {
  const date = new Date(ms)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

const TIME_PATTERNS = [
  { id: 'today', re: /(今天|今日|\btoday\b)/i, days: 1 },
  { id: 'yesterday', re: /(昨天|昨日|\byesterday\b)/i, days: 1 },
  { id: 'before_yesterday', re: /(前天)/i, days: 2 },
  { id: 'last_week', re: /(上周|上星期|上个星期|本周|这周|\blast week\b|\bthis week\b)/i, days: 7 },
  { id: 'last_month', re: /(上个月|上月|\blast month\b)/i, days: 30 },
  { id: 'last_quarter', re: /(上季度|上个季度|\blast quarter\b)/i, days: 90 },
  { id: 'last_year', re: /(去年|上一年|\blast year\b)/i, days: 365 },
  { id: 'recent', re: /(最近|近来|近期|这几天|\brecently\b|\brecent\b)/i, days: 7 },
]

/**
 * Parse a relative time expression in the query (§9.2).
 * @returns {{from:number,to:number,days:number}|null} null when the query has no time word.
 */
export function timeWindow(raw, { defaultDays = 180, now = Date.now() } = {}) {
  try {
    const text = asString(raw)
    if (text.length === 0) return null
    const time = clampNumber(now) ?? Date.now()
    const fallbackDays = Math.max(1, Math.floor(clampNumber(defaultDays) ?? 180))
    for (const pattern of TIME_PATTERNS) {
      const match = pattern.re.exec(text)
      if (match === null) continue
      const id = pattern.id
      if (id === 'today') return { from: startOfDay(time), to: time, days: 1 }
      if (id === 'yesterday') return { from: startOfDay(time) - DAY_MS, to: startOfDay(time) - 1, days: 1 }
      if (id === 'before_yesterday') return { from: startOfDay(time) - 2 * DAY_MS, to: startOfDay(time) - 1, days: 2 }
      const days = pattern.days
      return { from: time - days * DAY_MS, to: time, days }
    }
    // "上次"/"last time" is a deictic cue, not a date: use the default window.
    if (/(上次|上一次|上回|\blast time\b)/i.test(text)) {
      return { from: time - fallbackDays * DAY_MS, to: time, days: fallbackDays }
    }
    return null
  } catch {
    return null
  }
}

function manualPrune(tokens) {
  const cleaned = [...new Set(tokens.map((token) => token.toLowerCase()).filter((token) => token.length > 0))]
  const content = cleaned.filter((token) => !stopWordOf(token))
  if (content.length > 0) return { terms: content, fellBack: false }
  return { terms: cleaned.slice(0, 2), fellBack: true }
}

/**
 * Build the query object consumed by recall.search.
 *
 * @param {unknown} raw user input (anything)
 * @param {{db?: any, corpus?: 'fact'|'utt', ratio?: number, defaultDays?: number,
 *          now?: number, maxTerms?: number}} [opts]
 * @returns {{terms: string[], match: string|undefined, fallbackTerms: string[],
 *            timeWindowDays: number, fellBack: boolean, groups: Array,
 *            days?: number, lang: string}}
 */
export function buildQuery(raw, opts = {}) {
  const defaultDays = Math.max(1, Math.floor(clampNumber(opts?.defaultDays) ?? 180))
  const now = clampNumber(opts?.now) ?? Date.now()
  const empty = { terms: [], match: undefined, fallbackTerms: [], timeWindowDays: defaultDays, fellBack: false, groups: [], lang: 'und' }
  try {
    const text = normalizeText(asString(raw).slice(0, MAX_INPUT_CHARS))
    if (text.length === 0) return empty
    const window = timeWindow(text, { defaultDays, now })
    const timeWindowDays = window === null ? defaultDays : Math.max(1, Math.ceil(window.days))

    let entries = tokenEntries(text)
      .map((entry) => ({ ...entry, term: cleanToken(entry.term) }))
      .filter((entry) => entry.term.length > 0)
      .slice(0, MAX_RAW_TOKENS)
    let tokens = entries.map((entry) => entry.term)
    if (tokens.length === 0) return { ...empty, timeWindowDays }

    const db = opts?.db
    const ratio = clampNumber(opts?.ratio) ?? 0.05
    const maxTerms = Math.max(1, Math.floor(clampNumber(opts?.maxTerms) ?? MAX_TERMS))

    let pruned
    if (db !== undefined && db !== null) {
      const total = Math.max(corpusSize(db, opts?.corpus === 'utt' ? 'utt' : 'fact'), 1)
      // Keep the same rule as pruneTerms (index.js) but never throw on a
      // half-migrated database: df is advisory, not required.
      const cleaned = [...new Set(tokens.map((token) => token.toLowerCase()).filter((token) => token.length > 0))]
      const keep = (token) => !stopWordOf(token)
      const content = cleaned.filter(keep)
      let kept = []
      try {
        kept = content.filter((token) => dfOf(db, token) / total <= ratio)
      } catch {
        kept = content
      }
      if (kept.length > 0) pruned = { terms: kept, fellBack: false }
      else pruned = { terms: (content.length > 0 ? content : cleaned).slice(0, 2), fellBack: true }
    } else {
      pruned = manualPrune(tokens)
    }

    let terms = pruned.terms.slice(0, maxTerms)
    if (terms.length === 0) return { ...empty, timeWindowDays }
    const groups = groupTerms(terms)
    const match = terms.map((term) => phrase(term)).join(' ')
    const fellBack = pruned.fellBack
    return {
      terms,
      match,
      fallbackTerms: fellBack ? [...terms] : [],
      timeWindowDays,
      fellBack,
      groups,
      days: window === null ? undefined : window.days,
      lang: detectLang(text),
    }
  } catch {
    return empty
  }
}
