/**
 * Read-only helpers over the superseded dsh-stack database (ARCHITECTURE §14.6).
 * Shared by the T0.2 baseline snapshot and the T6.3 migration script.
 */

import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')
const workspace = resolve(repoRoot, '..', '..')

/** Pick the stack database with the most memories among the known layouts. */
export function findStackDb(candidates = []) {
  const list = [
    ...candidates,
    join(workspace, 'dsh-workspace', '.dsh-stack', 'memory.db'),
    join(workspace, '.dsh-stack', 'memory.db'),
    join(process.cwd(), '.dsh-stack', 'memory.db'),
    join(process.env.HOME ?? '', '.dsh-stack', 'memory.db'),
  ]
  let best
  for (const candidate of list) {
    if (!existsSync(candidate)) continue
    try {
      const db = new DatabaseSync(candidate, { readOnly: true })
      const n = db.prepare('SELECT COUNT(*) AS n FROM memory').get().n
      db.close()
      if (best === undefined || n > best.count) best = { path: candidate, count: n }
    } catch {
      /* unreadable candidate: keep looking */
    }
  }
  return best
}

/**
 * Reproduce dsh-stack's own retrieval faithfully (memory.js `ftsRows`/`likeRows`),
 * so the baseline is not a strawman: whitespace terms AND-matched through the
 * trigram index, and a LIKE fallback over text+keys.
 */
export function queryStack(dbPath, query, limit = 5) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const terms = String(query).split(/\s+/).filter(Boolean)
    if (terms.length === 0) return []
    if (terms.every((term) => [...term].length >= 3)) {
      const match = terms.map((term) => `"${term.replace(/"/g, '""')}"`).join(' AND ')
      try {
        const rows = db
          .prepare(
            `SELECT m.id, m.kind, m.text, m.reliability, m.pinned, bm25(memory_fts) AS score
               FROM memory_fts JOIN memory m ON m.id = memory_fts.id
              WHERE memory_fts MATCH ? AND m.hidden = 0
              ORDER BY score LIMIT ?`,
          )
          .all(match, limit)
        if (rows.length > 0) return decorate(rows)
      } catch {
        /* fall through to LIKE, exactly like the stack does */
      }
    }
    const where = terms.map(() => "(text LIKE ? ESCAPE '\\' OR keys LIKE ? ESCAPE '\\')").join(' AND ')
    const params = terms.flatMap((term) => {
      const escaped = `%${term.replace(/[\\%_]/g, '\\$&').replace(/ /g, '%')}%`
      return [escaped, escaped]
    })
    const rows = db.prepare(`SELECT * FROM memory WHERE hidden = 0 AND ${where} LIMIT ?`).all(...params, limit)
    return decorate(rows)
  } finally {
    db.close()
  }
}

function decorate(rows) {
  return rows.map((row, index) => ({
    rank: index + 1,
    id: row.id,
    kind: row.kind,
    text: String(row.text).slice(0, 200),
    reliability: row.reliability,
    pinned: row.pinned === 1,
    score: Number(row.score?.toFixed?.(4) ?? row.score ?? 0),
  }))
}

