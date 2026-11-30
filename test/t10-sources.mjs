/**
 * T10.4 — docs sources project prose paragraphs, not headings.
 *
 * The migrated index taught the wrong lesson: 79 % of the 503 dsh-stack rows
 * are headings and 98 % have no sentence end. This suite pins the new default
 * (`paragraphs`) and the legacy explicit kinds, plus the authored/B row shape.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  DEFAULT_SOURCE_KIND,
  MIN_PARAGRAPH_CHARS,
  SOURCE_KINDS,
  normalizeSources,
  scanSourceFiles,
  syncSources,
} from '../plugin/src/sources.js'

const MARKDOWN = [
  '# 运维手册', // 1
  '', // 2
  '## 部署', // 3
  '', // 4
  '部署到 staging 前先运行 node scripts/apply-migration.sh，确认迁移输出没有错误再继续。', // 5
  '', // 6
  '短段落。', // 7
  '', // 8
  '这一行没有句末标点，因此不能算一个完整段落，必须被段落投影跳过', // 9
  '', // 10
  '```sh', // 11
  'node scripts/apply-migration.sh --dry-run', // 12
  '```', // 13
  '', // 14
  '- 列表项也包含命令，但它是列表不是段落，应当被跳过。', // 15
  '', // 16
  '| 表格 | 值 |', // 17
  '| --- | --- |', // 18
  '| 部署 | staging |', // 19
  '', // 20
  '> 引用不是正文段落，也应当被跳过。', // 21
  '', // 22
  '## 回滚', // 23
  '', // 24
  '回滚时先还原备份，再重启服务，最后核对健康检查结果并记录时间，确认无异常后再恢复流量。', // 25
  '', // 26
  '部署到 staging 前先运行 node scripts/apply-migration.sh，确认迁移输出没有错误再继续。', // 27 (duplicate)
  '', // 28
].join('\n')

export const suites = {
  async 't10.4'(t) {
    await t.test('defaults: three kinds, paragraphs is the default', () => {
      t.eq(SOURCE_KINDS.join(','), 'paragraphs,headings,entries', 'three explicit kinds')
      t.eq(DEFAULT_SOURCE_KIND, 'paragraphs', 'T10 default is paragraphs')
      t.eq(normalizeSources([{ name: 'docs', path: 'docs' }])[0].kind, 'paragraphs', 'normalize default')
      t.eq(MIN_PARAGRAPH_CHARS, 40, 'paragraph floor')
    })

    await t.test('scan paragraphs: prose only, complete sentences, deduped, real lines', () => {
      const dir = t.tmp('sources-paragraphs')
      mkdirSync(join(dir, 'docs'), { recursive: true })
      writeFileSync(join(dir, 'docs', 'OPS.md'), MARKDOWN, 'utf8')
      const scan = scanSourceFiles(dir, { name: 'docs', path: 'docs', kind: 'paragraphs' })
      t.eq(scan.missing, false, 'source exists')
      t.eq(scan.matches.length, 2, 'two distinct prose paragraphs')
      const [deploy, rollback] = scan.matches
      t.eq(deploy.line, 5, 'deploy paragraph starts at line 5')
      t.eq(deploy.path, 'docs/OPS.md', 'relative path')
      t.includes(deploy.text, 'apply-migration.sh', 'command retained')
      t.ok(!deploy.text.includes('## 部署'), 'heading not part of the paragraph')
      t.eq(rollback.line, 25, 'rollback paragraph starts at line 25')
      t.includes(rollback.text, '还原备份', 'rollback body retained')
      t.ok(scan.matches.every((match) => [...match.text].length >= MIN_PARAGRAPH_CHARS), 'floor respected')
      t.ok(scan.matches.every((match) => /[。！？；]$/.test(match.text)), 'sentence end required')
      t.ok(scan.matches.every((match) => match.kind === 'paragraphs'), 'kind recorded')
      t.ok(!scan.matches.some((match) => match.text === '短段落。'), 'short paragraph skipped')
      t.ok(!scan.matches.some((match) => match.text.includes('没有句末标点')), 'no sentence end skipped')
      t.ok(!scan.matches.some((match) => match.text.includes('列表项')), 'bullet skipped')
      t.ok(!scan.matches.some((match) => match.text.includes('引用')), 'quote skipped')
      t.ok(!scan.matches.some((match) => match.text.includes('node scripts/apply-migration.sh --dry-run')), 'fence skipped')
    })

    await t.test('legacy kinds remain explicit: headings and entries', () => {
      const dir = t.tmp('sources-legacy')
      mkdirSync(join(dir, 'docs'), { recursive: true })
      writeFileSync(join(dir, 'docs', 'OPS.md'), MARKDOWN, 'utf8')
      const headings = scanSourceFiles(dir, { name: 'docs', path: 'docs', kind: 'headings' })
      t.eq(headings.matches.length, 3, 'three headings (title + two sections)')
      t.eq(headings.matches.map((match) => match.text).sort().join(','), '# 运维手册,## 回滚,## 部署', 'heading texts')
      const entries = scanSourceFiles(dir, { name: 'docs', path: 'docs', kind: 'entries' })
      t.eq(entries.matches.length, 1, 'one bullet entry')
      t.includes(entries.matches[0].text, '列表项', 'entry text')
    })

    await t.test('sync: paragraphs land as authored quality=B doc facts, not headings', () => {
      const { db } = t.db('sources-sync')
      const dir = t.tmp('sources-sync-files')
      mkdirSync(join(dir, 'docs'), { recursive: true })
      writeFileSync(join(dir, 'docs', 'OPS.md'), MARKDOWN, 'utf8')
      const sources = [{ name: 'docs', path: 'docs' }]
      const first = syncSources(db, dir, sources, { now: 1_700_000_000_000 })
      t.eq(first.added, 2, 'two paragraphs added')
      const rows = db.all(
        `SELECT object, source_kind, source_ref, origin, quality, usage, role, domain
           FROM fact WHERE status = 'active' ORDER BY source_ref`,
      )
      t.eq(rows.length, 2, 'two rows')
      for (const row of rows) {
        t.eq(row.source_kind, 'doc', 'doc source kind')
        t.eq(row.origin, 'authored', 'authored origin')
        t.eq(row.quality, 'B', 'paragraph quality B')
        t.eq(row.usage, 'brief+dataset', 'B usage')
        t.eq(row.role, 'user', 'doc role user')
        t.eq(row.domain, 'source:docs', 'domain carries the source name')
        t.ok(/^f:docs\/OPS\.md#L(?:5|25)$/.test(row.source_ref), `provenance ${row.source_ref}`)
      }
      t.ok(rows.every((row) => !row.object.startsWith('#')), 'no heading-shaped object')
      const second = syncSources(db, dir, sources, { now: 1_700_000_000_000 + 1000 })
      t.eq(second.added, 0, 'second sync adds nothing')
      t.eq(second.kept, 2, 'second sync keeps both')
      db.close()
    })
  },
}
