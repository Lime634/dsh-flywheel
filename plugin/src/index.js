/**
 * Dual FTS index layer (ARCHITECTURE §9.2.1, WBS T4.1).
 *
 * Two indexes per corpus:
 *   fts_*_seg : Intl.Segmenter('zh') word text + unicode61  → Chinese main index
 *   fts_*_raw : original text + trigram                     → English/code/substring fallback
 *
 * Write path always goes through this module so fact/utterance rows and their
 * indexes cannot diverge; `db.rebuild('fts')` reproduces the same statements.
 * Pure of ctx/env/db-construction: it only uses the handle it is given.
 */

import { segmentText, isStopWord } from './text.js'

/** Escape one token for an FTS5 phrase term: wrap in double quotes, double inner quotes. */
export function phrase(token) {
  return `"${String(token).replace(/"/g, '""')}"`
}

export function indexFact(db, { id, subject, predicate, object, seg }) {
  const raw = `${subject} ${predicate} ${object}`
  const segText = seg && seg.length > 0 ? seg : segmentText(raw)
  db.run('INSERT INTO fts_fact_seg(fact_id, seg) VALUES (?, ?)', id, segText)
  db.run('INSERT INTO fts_fact_raw(fact_id, text) VALUES (?, ?)', id, raw)
  return segText
}

export function unindexFact(db, id) {
  db.run('DELETE FROM fts_fact_seg WHERE fact_id = ?', id)
  db.run('DELETE FROM fts_fact_raw WHERE fact_id = ?', id)
}

export function indexUtterance(db, { id, text, seg }) {
  const segText = seg && seg.length > 0 ? seg : segmentText(text)
  db.run('INSERT INTO fts_utt_seg(utterance_id, seg) VALUES (?, ?)', id, segText)
  db.run('INSERT INTO fts_utt_raw(utterance_id, text) VALUES (?, ?)', id, text)
  return segText
}

export function unindexUtterance(db, id) {
  db.run('DELETE FROM fts_utt_seg WHERE utterance_id = ?', id)
  db.run('DELETE FROM fts_utt_raw WHERE utterance_id = ?', id)
}

/** Corpus row count used by the df prune ratio. */
export function corpusSize(db, corpus = 'fact') {
  const table = corpus === 'fact' ? 'fact' : 'utterance'
  return Number(db.get(`SELECT COUNT(*) AS n FROM ${table}`)?.n ?? 0)
}

/** Cached document frequency of one segmented token (meta['df.<token>']). */
export function dfOf(db, token) {
  const value = db.get('SELECT value FROM meta WHERE key = ?', `df.${String(token).toLowerCase()}`)?.value
  return value === undefined ? 0 : Number(value)
}

/**
 * Remaining query terms after stop-word removal and high-frequency pruning
 * (§9.2.2). When every term is pruned, keep the first two and let the caller
 * narrow the time window instead.
 */
export function pruneTerms(db, tokens, { ratio = 0.05, corpus = 'fact' } = {}) {
  const total = Math.max(corpusSize(db, corpus), 1)
  const cleaned = [...new Set(tokens.map((token) => String(token).toLowerCase()).filter((token) => token.length > 0))]
  const content = cleaned.filter((token) => !isStopWord(token))
  const kept = content.filter((token) => dfOf(db, token) / total <= ratio)
  if (kept.length > 0) return { terms: kept, pruned: cleaned.length - kept.length, fellBack: false }
  const fallback = (content.length > 0 ? content : cleaned).slice(0, 2)
  return { terms: fallback, pruned: cleaned.length - fallback.length, fellBack: true }
}

/**
 * A `seg MATCH` query for the segmented index: phrase-quoted AND terms.
 * Building this ourselves is mandatory — raw user input can be invalid FTS5
 * syntax (`build/12`, failmode recorded in FEASIBILITY §2.3).
 */
export function segMatchQuery(terms) {
  if (terms.length === 0) return undefined
  return terms.map(phrase).join(' ')
}

/**
 * The four physical indexes, addressed by a stable logical name so callers
 * never interpolate table names into SQL. Anything unknown returns [].
 */
export const FTS_INDEXES = Object.freeze({
  fact_seg: { table: 'fts_fact_seg', id: 'fact_id', column: 'seg', corpus: 'fact' },
  fact_raw: { table: 'fts_fact_raw', id: 'fact_id', column: 'text', corpus: 'fact' },
  utt_seg: { table: 'fts_utt_seg', id: 'utterance_id', column: 'seg', corpus: 'utterance' },
  utt_raw: { table: 'fts_utt_raw', id: 'utterance_id', column: 'text', corpus: 'utterance' },
})

function placeholders(count) {
  return Array.from({ length: count }, () => '?').join(',')
}

function idOf(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * MATCH one index (§9.2.1 channel A).
 *
 * `order: 'rank'` is the normal path (bm25 best-first). `order: 'none'` is the
 * df-prune fallback for all-high-frequency queries: ranking 100k equal-cost
 * rows costs 40+ ms, so the caller takes an arbitrary 500-row sample and lets
 * recency/confidence do the ordering instead (§9.2.2 "全库检索，限 500 候选").
 *
 * @returns {Array<{id: string, bm25?: number, rank: number}>} never throws.
 */
export function searchFts(db, { index = 'fact_seg', match, limit = 200, order = 'rank' } = {}) {
  const spec = FTS_INDEXES[index]
  if (spec === undefined) return []
  const query = match === undefined || match === null ? '' : String(match).trim()
  if (query.length === 0) return []
  const cap = Math.max(1, Math.min(Number(limit) || 200, 5000))
  try {
    if (order === 'none') {
      const rows = db.all(`SELECT ${spec.id} AS id FROM ${spec.table} WHERE ${spec.table} MATCH ? LIMIT ?`, query, cap)
      return rows.map((row) => idOf(row.id)).filter(Boolean).map((id, position) => ({ id, rank: position + 1 }))
    }
    const rows = db.all(
      `SELECT ${spec.id} AS id, bm25(${spec.table}) AS bm25
         FROM ${spec.table}
        WHERE ${spec.table} MATCH ?
        ORDER BY bm25 ASC
        LIMIT ?`,
      query,
      cap,
    )
    const out = []
    for (const row of rows) {
      const id = idOf(row.id)
      if (id === undefined) continue
      const bm25 = Number(row.bm25)
      out.push({ id, bm25: Number.isFinite(bm25) ? bm25 : 0, rank: out.length + 1 })
    }
    return out
  } catch {
    return []
  }
}

/**
 * Graph expansion channel C (§9.1): fact → entity → fact, repeated `hops`
 * times, capped at `limit` facts. Seeds are excluded from the result.
 *
 * @returns {Array<{id: string, hop: number, shared: number}>} never throws.
 */
export function graphExpand(db, seedFactIds, { hops = 2, limit = 100, maxSeeds = 40, maxEntities = 200 } = {}) {
  try {
    const seeds = [...new Set((Array.isArray(seedFactIds) ? seedFactIds : []).map(idOf).filter(Boolean))]
    if (seeds.length === 0) return []
    const total = Math.max(0, Math.floor(Number(limit) || 0))
    if (total === 0) return []
    const seedCap = Math.max(1, Math.floor(Number(maxSeeds) || 40))
    const entityCap = Math.max(1, Math.floor(Number(maxEntities) || 200))

    const seen = new Set(seeds)
    const out = new Map()
    let frontier = seeds.slice(0, seedCap)

    for (let hop = 1; hop <= Math.max(0, Math.floor(Number(hops) || 0)); hop += 1) {
      if (frontier.length === 0 || out.size >= total) break
      const entities = db
        .all(
          `SELECT DISTINCT entity_id FROM fact_entity WHERE fact_id IN (${placeholders(frontier.length)})`,
          ...frontier,
        )
        .map((row) => idOf(row.entity_id))
        .filter(Boolean)
        .slice(0, entityCap)
      if (entities.length === 0) break

      const rows = db.all(
        `SELECT fact_id AS id, COUNT(*) AS shared
           FROM fact_entity
          WHERE entity_id IN (${placeholders(entities.length)})
          GROUP BY fact_id
          ORDER BY shared DESC, fact_id ASC
          LIMIT ?`,
        ...entities,
        Math.max(total * 2, 60),
      )
      const next = []
      for (const row of rows) {
        const id = idOf(row.id)
        if (id === undefined || seen.has(id)) continue
        seen.add(id)
        out.set(id, { id, hop, shared: Number(row.shared) || 0 })
        next.push(id)
        if (out.size >= total) break
      }
      frontier = next.slice(0, seedCap)
    }
    return [...out.values()]
  } catch {
    return []
  }
}
