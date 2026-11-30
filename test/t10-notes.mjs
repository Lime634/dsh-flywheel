/**
 * T10.2 — import `notes.md` real experience as quality=A facts.
 *
 * Covers the parser (only `- [YYYY-MM-DD] text`, invalid dates rejected), the
 * importer (quality A / usage brief+dataset / role user / origin authored),
 * idempotency, provenance, dry-run, and the default file-resolution order.
 */

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  NOTE_LINE,
  findNotesFile,
  importNotes,
  parseNotes,
} from '../scripts/import-notes.mjs'
import { compileBrief } from '../plugin/src/brief.js'
import { isClean } from '../plugin/src/redact.js'

const NOTES = `# 经验

- [2026-11-24] 当出站网络请求被阻断时，通过 ClashVerge 的本地控制接口调整系统代理设置，禁止模拟点击。
- [2026-11-24] 导出流水线在本地运行，只读取数据库中的既有行，不调用任何模型，也不联网。
- [2026-11-30] 迁移前先把旧库只读打开并核对行数，迁移后保留原库三十天，确认召回质量不降再删除。
- [2026-11-30] 训练集默认只导出 role=user 或 tool 的行，assistant 输出需要显式开关，防止递归退化。
- [2026-13-40] 非法日期必须跳过，不能猜测成相邻日期。
- [not-a-date] 这行不是合法格式。
- [2026-12-01]
- 普通列表项，没有日期前缀。
`

export const suites = {
  async 't10.2'(t) {
    await t.test('parseNotes: only exact dated lines, invalid dates skipped', () => {
      t.ok(NOTE_LINE.test('- [2026-11-24] 一条真实的经验记录。'), 'regex accepts the documented form')
      t.ok(!NOTE_LINE.test('- 2026-11-24 缺少方括号。'), 'regex rejects missing brackets')
      const notes = parseNotes(NOTES)
      t.eq(notes.length, 4, 'four real notes parsed')
      t.eq(notes[0].date, '2026-11-24', 'date preserved')
      t.eq(notes[0].line, 3, 'line number is 1-based')
      t.eq(notes[0].validFrom, Date.UTC(2026, 10, 24), 'UTC midnight')
      t.ok(notes[0].text.includes('ClashVerge'), 'body kept')
      t.ok(!notes.some((note) => note.date === '2026-13-40'), 'normalised invalid date rejected')
      t.ok(!notes.some((note) => note.text.includes('非法日期')), 'invalid date body not imported')
    })

    await t.test('findNotesFile: DSH_HOME first, then workspace copy', () => {
      const dir = t.tmp('notes-home')
      mkdirSync(join(dir, '.dsh-stack'), { recursive: true })
      const target = join(dir, '.dsh-stack', 'notes.md')
      writeFileSync(target, '- [2026-11-24] 环境变量指定的笔记文件优先。\n', 'utf8')
      t.eq(findNotesFile(dir, dir), target, 'DSH_HOME copy wins')
      const workspace = join(dir, 'dsh-workspace')
      mkdirSync(join(workspace, '.dsh-stack'), { recursive: true })
      const wsTarget = join(workspace, '.dsh-stack', 'notes.md')
      writeFileSync(wsTarget, '- [2026-11-24] 工作区笔记。\n', 'utf8')
      t.eq(findNotesFile(dir, join(dir, 'missing-home')), wsTarget, 'workspace fallback')
    })

    await t.test('importNotes: A tier, authored, role=user, provenance, idempotent', () => {
      const { db } = t.db('notes-import')
      const dir = t.tmp('notes-import-files')
      const notesPath = join(dir, 'notes.md')
      writeFileSync(notesPath, NOTES, 'utf8')
      const now = Date.UTC(2026, 11, 2)
      const dry = importNotes({ db, notesPath, cwd: dir, now, dryRun: true })
      t.eq(dry.parsed, 4, 'dry run parses four')
      t.eq(dry.imported, 0, 'dry run imports none')
      t.eq(db.get('SELECT COUNT(*) AS n FROM fact').n, 0, 'dry run wrote nothing')

      const first = importNotes({ db, notesPath, cwd: dir, now })
      t.eq(first.imported, 4, 'four facts imported')
      t.eq(first.byQuality.A, 4, 'all four are A')
      t.eq(first.factsAfter, 4, 'fact table grew by four')
      const rows = db.all(
        `SELECT id, subject, predicate, object, source_kind, origin, quality, usage, role,
                source_ref, valid_from, confidence, status
           FROM fact ORDER BY valid_from, source_ref`,
      )
      for (const row of rows) {
        t.eq(row.source_kind, 'note', `${row.id} source_kind`)
        t.eq(row.origin, 'authored', `${row.id} origin`)
        t.eq(row.quality, 'A', `${row.id} quality`)
        t.eq(row.usage, 'brief+dataset', `${row.id} usage`)
        t.eq(row.role, 'user', `${row.id} role`)
        t.eq(row.status, 'active', `${row.id} active`)
        t.gte(row.confidence, 0.9, `${row.id} confidence`)
        t.ok(row.source_ref.startsWith('f:notes.md#L'), `${row.id} provenance ${row.source_ref}`)
        t.ok([...row.object].length > 0, `${row.id} body not empty`)
        t.eq(isClean(row.object), true, `${row.id} PII-free`)
      }
      t.eq(rows[0].valid_from, Date.UTC(2026, 10, 24), 'bracket date becomes valid_from')
      t.eq(db.meta('notes_import_count'), '4', 'import count recorded')

      const second = importNotes({ db, notesPath, cwd: dir, now: now + 1000 })
      t.eq(second.imported, 0, 'second run imports nothing')
      t.eq(second.skipped, 4, 'second run skips all four')
      t.eq(db.get('SELECT COUNT(*) AS n FROM fact').n, 4, 'no duplicates')
      db.close()
    })

    await t.test('imported notes reach the Brief and respect the ≤2000 token budget', () => {
      const { db } = t.db('notes-brief')
      const dir = t.tmp('notes-brief-files')
      const notesPath = join(dir, 'notes.md')
      writeFileSync(notesPath, NOTES, 'utf8')
      importNotes({ db, notesPath, cwd: dir, now: Date.UTC(2026, 11, 2) })
      const brief = compileBrief(db, { now: Date.UTC(2026, 11, 2), maxTokens: 2000 })
      t.lte(brief.tokens, 2000, 'token budget')
      t.eq(brief.counts.authored_ab, 4, 'four A notes eligible')
      t.includes(brief.markdown, 'ClashVerge', 'first note in Brief')
      t.ok(!brief.markdown.includes('非法日期'), 'invalid-date line never imported')
      t.eq(brief.headings, 0, 'no heading-shaped body rendered')
      db.close()
    })

    await t.test('append-only notes.md: a new line becomes a fifth A fact', () => {
      const { db } = t.db('notes-append')
      const dir = t.tmp('notes-append-files')
      const notesPath = join(dir, 'notes.md')
      writeFileSync(notesPath, '- [2026-11-24] 第一条真实经验记录，必须进入交接包 Brief 与训练集。\n', 'utf8')
      importNotes({ db, notesPath, cwd: dir, now: 1_700_000_000_000 })
      appendFileSync(notesPath, '- [2026-11-30] 第二条真实经验记录，记录命令与回滚步骤，禁止直接改表。\n', 'utf8')
      const report = importNotes({ db, notesPath, cwd: dir, now: 1_700_000_000_000 })
      t.eq(report.imported, 1, 'only the new line imported')
      t.eq(db.get('SELECT COUNT(*) AS n FROM fact').n, 2, 'two A facts')
      db.close()
    })
  },
}
