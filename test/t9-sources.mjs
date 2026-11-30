/**
 * T9.5 — docs sources index (authored facts from Markdown).
 *
 * Suites: `t9.5`. Zero model calls, zero network: two temp Markdown files are
 * projected into `fact`, then re-synced after an edit and after a delete, and
 * every contract field (origin / trust / source_ref / domain / FTS) is asserted.
 *
 * The fixture files are written with explicit mtimes so `valid_from` and the
 * `sources.<name>` signatures are deterministic and a rewrite always changes
 * the signature.
 */

import { mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  MAX_SOURCE_FILE_BYTES,
  SOURCE_KINDS,
  normalizeSources,
  scanSourceFiles,
  sourceSignature,
  syncSources,
} from '../plugin/src/sources.js'

const NOW = 1_700_002_000_000

const A_TEXT = '# 项目总览\n简介。\n\n## 安装\n使用 uv 安装依赖。\n'
const B_TEXT = '# 变更记录\n- 增加 docs sources\n- 修复 FTS 索引\n'
const A_EDITED = '# 项目总览\n简介。\n\n## 快速开始\n使用 uv 安装依赖。\n\n## 常见问题\n文档更新后需重新同步。\n'

/** Write a file with an explicit mtime (seconds precision). */
function write(file, text, mtime = NOW) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text, 'utf8')
  const seconds = mtime / 1000
  utimesSync(file, seconds, seconds)
}

/** One DB + docs/a.md + docs/b.md + the two-source config used across tests. */
function scaffold(t, name) {
  const { dir, db } = t.db(name)
  write(join(dir, 'docs', 'a.md'), A_TEXT, NOW)
  write(join(dir, 'docs', 'b.md'), B_TEXT, NOW)
  const sources = [
    { name: 'alpha', path: 'docs/a.md', kind: 'headings' },
    { name: 'beta', path: 'docs/b.md', kind: 'entries' },
  ]
  return { dir, db, docs: join(dir, 'docs'), sources }
}

function ftsHits(db, id) {
  const raw = db.get('SELECT 1 AS ok FROM fts_fact_raw WHERE fact_id = ?', id)
  const seg = db.get('SELECT 1 AS ok FROM fts_fact_seg WHERE fact_id = ?', id)
  return { raw: raw !== undefined, seg: seg !== undefined }
}

/** The harness `eq` is strict, so FTS presence is asserted per index. */
function eqFts(t, db, id, present, message = '') {
  const hits = ftsHits(db, id)
  t.eq(hits.raw, present, `${message}: fts_fact_raw`)
  t.eq(hits.seg, present, `${message}: fts_fact_seg`)
}

export const suites = {
  async 't9.5'(t) {
    await t.test('normalizeSources: filters invalid entries, defaults kind, keeps first duplicate', async () => {
      t.eq(SOURCE_KINDS.join(','), 'paragraphs,headings,entries', 'three source kinds (T10 default paragraphs)')
      t.eq(normalizeSources(undefined).length, 0, 'missing config → no sources')
      const normalized = normalizeSources([
        null,
        42,
        'docs',
        {},
        { name: '', path: 'docs' },
        { name: 'empty-path', path: '   ' },
        { name: 'defaulted', path: 'docs' },
        { name: 'defaulted', path: 'other' },
        { name: 'bullets', path: 'CHANGE.md', kind: 'entries', match: '^- ', ignored: true },
        { name: 'unknown-kind', path: 'x.md', kind: 'git' },
      ])
      t.eq(normalized.length, 3, 'only legal, uniquely named entries survive')
      t.eq(normalized[0].name, 'defaulted', 'first duplicate wins')
      t.eq(normalized[0].path, 'docs', 'first duplicate path wins')
      t.eq(normalized[0].kind, 'paragraphs', 'kind defaults to paragraphs (T10.4)')
      t.eq(normalized[0].match, undefined, 'no match → undefined')
      t.eq(normalized[1].name, 'bullets')
      t.eq(normalized[1].kind, 'entries')
      t.eq(normalized[1].match, '^- ', 'match string preserved')
      t.eq(normalized[2].kind, 'paragraphs', 'unknown kind falls back to paragraphs')
    })

    await t.test('scanSourceFiles: directory recursion, extension/size/skip filters, sorted files', async () => {
      const { dir } = t.db('scan')
      const vault = join(dir, 'vault')
      write(join(vault, 'a.md'), '# A\nintro line\n', NOW)
      write(join(vault, 'b.markdown'), '# B\n', NOW)
      write(join(vault, 'c.txt'), '# C\n', NOW)
      write(join(vault, 'sub', 'd.md'), '## D\n', NOW)
      write(join(vault, 'node_modules', 'e.md'), '# E\n', NOW)
      write(join(vault, '.git', 'f.md'), '# F\n', NOW)
      write(join(vault, '.dsh-tmp', 'g.md'), '# G\n', NOW)
      write(join(vault, 'big.txt'), `# big\n${'x'.repeat(MAX_SOURCE_FILE_BYTES + 1024)}`, NOW)

      const result = scanSourceFiles(dir, { name: 'vault', path: 'vault', kind: 'headings' })
      t.eq(result.missing, false, 'existing directory')
      t.eq(result.files.length, 4, 'md/markdown/txt only, big + skipped dirs excluded')
      t.eq(
        result.files.map((file) => file.slice(dir.length + 1)).join(','),
        'vault/a.md,vault/b.markdown,vault/c.txt,vault/sub/d.md',
        'recursive files sorted by path',
      )
      t.eq(result.matches.length, 4, 'one heading per file')
      t.ok(result.matches.every((match) => match.name === 'vault'), 'matches carry the source name')
      t.eq(result.matches[0].path, 'vault/a.md', 'path is cwd-relative + posix')
      t.eq(result.matches[0].line, 1)
      t.eq(result.matches[0].text, '# A')
      t.eq(result.matches[0].kind, 'headings')
      t.eq(result.matches[0].body, 'intro line', 'heading section body captured')
      t.eq(result.matches[3].path, 'vault/sub/d.md', 'nested docs are found')

      write(join(dir, 'huge.md'), `# huge\n${'x'.repeat(MAX_SOURCE_FILE_BYTES + 1)}`, NOW)
      const huge = scanSourceFiles(dir, { name: 'huge', path: 'huge.md' })
      t.eq(huge.missing, false, 'an oversized explicit file is skipped, not missing')
      t.eq(huge.files.length, 0)
      t.eq(huge.matches.length, 0)

      const missing = scanSourceFiles(dir, { name: 'gone', path: 'nope' })
      t.eq(missing.missing, true, 'missing path flagged')
      t.eq(missing.files.length, 0)
      t.eq(missing.matches.length, 0)
    })

    await t.test('sourceSignature: changes on size/mtime, stable for identical input', async () => {
      const { dir } = t.db('signature')
      const file = join(dir, 'sig.md')
      write(file, '# A\n', NOW)
      const first = sourceSignature([file])
      t.eq(sourceSignature([file]), first, 'same stat → same signature')
      t.eq(sourceSignature([]), sourceSignature([]), 'empty set is stable')
      t.eq(sourceSignature([]) === first, false, 'empty set differs from one file')
      write(file, '# A\nextra\n', NOW + 1000)
      t.ok(sourceSignature([file]) !== first, 'content/mtime change → new signature')
    })

    await t.test('first sync: two files/two sources land as authored doc facts with FTS', async () => {
      const { dir, db, sources } = scaffold(t, 'first-sync')
      const result = syncSources(db, dir, sources, { now: NOW + 10 })
      t.eq(result.added, 4, '2 headings in a.md + 2 entries in b.md')
      t.eq(result.kept, 0)
      t.eq(result.retracted, 0)
      t.eq(result.missing.length, 0)
      t.eq(result.sources.length, 2, 'one summary per source')
      const alphaSummary = result.sources.find((source) => source.name === 'alpha')
      t.eq(alphaSummary.files, 1, 'alpha has one file')
      t.eq(alphaSummary.added, 2)
      t.eq(alphaSummary.kept, 0)
      t.eq(alphaSummary.signature, sourceSignature([join(dir, 'docs', 'a.md')]), 'signature is the file stat hash')

      const rows = db.all("SELECT * FROM fact WHERE domain = 'source:alpha' ORDER BY source_ref")
      t.eq(rows.length, 2)
      const install = rows.find((row) => row.object === '安装')
      t.eq(install.subject, 'docs:docs/a.md:4', 'subject = docs:<path>:<line>')
      t.eq(install.predicate, 'note')
      t.eq(install.source_kind, 'doc')
      t.eq(install.origin, 'authored', 'docs sources are authored')
      t.eq(install.source_ref, 'f:docs/a.md#L4', 'source_ref keeps path + line')
      t.eq(install.domain, 'source:alpha')
      t.eq(install.trust, 'T2', 'doc trust tier')
      t.eq(install.confidence, 0.8)
      t.eq(install.status, 'active')
      t.eq(install.retracted_ref, null)
      t.eq(install.valid_from, Math.floor(statSync(join(dir, 'docs', 'a.md')).mtimeMs), 'valid_from = file mtime')
      t.eq(install.recorded_at, NOW + 10, 'recorded_at = sync time')
      eqFts(t, db, install.id, true, 'both FTS indexes written')
      t.eq(rows.find((row) => row.object === '项目总览').source_ref, 'f:docs/a.md#L1')

      t.eq(db.get("SELECT COUNT(*) AS n FROM fact WHERE domain = 'source:beta'").n, 2, 'entries source indexed')
      t.eq(db.get("SELECT COUNT(*) AS n FROM fact WHERE origin = 'authored'").n, 4, 'every row is authored')
      t.eq(db.meta('sources.alpha'), alphaSummary.signature, 'meta stores the signature')
      // What /flywheel curate and the Brief read: active authored rows.
      const visible = db.get(
        "SELECT COUNT(*) AS n FROM fact WHERE status = 'active' AND (valid_to IS NULL OR valid_to > ?) AND quarantine = 0 AND origin = 'authored'",
        NOW + 10,
      )
      t.eq(visible.n, 4, 'rows are visible to the authored projection')
      db.close()
    })

    await t.test('second sync: unchanged sources write nothing, keep every row, no duplicates', async () => {
      const { dir, db, sources } = scaffold(t, 'second-sync')
      const first = syncSources(db, dir, sources, { now: NOW + 10 })
      const alphaSig = db.meta('sources.alpha')
      const betaSig = db.meta('sources.beta')

      const second = syncSources(db, dir, sources, { now: NOW + 20 })
      t.eq(second.added, 0, 'zero writes')
      t.eq(second.kept, first.added, 'kept = previously active rows')
      t.eq(second.retracted, 0)
      t.eq(second.missing.length, 0)
      t.eq(db.get('SELECT COUNT(*) AS n FROM fact').n, 4, 'no duplicate rows')
      t.eq(db.meta('sources.alpha'), alphaSig, 'signature unchanged')
      t.eq(db.meta('sources.beta'), betaSig, 'signature unchanged')
      const duplicates = db.all(
        "SELECT subject, predicate, COUNT(*) AS n FROM fact WHERE status = 'active' GROUP BY subject, predicate HAVING n > 1",
      )
      t.eq(duplicates.length, 0, 'at most one active row per subject+predicate')

      const forced = syncSources(db, dir, sources, { now: NOW + 30, force: true })
      t.eq(forced.added, 0, 'force re-scans but does not rewrite identical lines')
      t.eq(forced.kept, 4)
      t.eq(forced.retracted, 0)
      t.eq(db.get('SELECT COUNT(*) AS n FROM fact').n, 4, 'force adds no duplicate ids')
      db.close()
    })

    await t.test('edit a.md: alpha adds + retracts, beta signature stays unchanged', async () => {
      const { dir, db, docs, sources } = scaffold(t, 'edit')
      const first = syncSources(db, dir, sources, { now: NOW + 10 })
      t.eq(first.added, 4)
      const betaSig = db.meta('sources.beta')
      const oldInstall = db.get("SELECT * FROM fact WHERE source_ref = 'f:docs/a.md#L4'")
      t.eq(oldInstall.object, '安装')

      write(join(docs, 'a.md'), A_EDITED, NOW + 5000)
      const second = syncSources(db, dir, sources, { now: NOW + 100 })
      const alpha = second.sources.find((source) => source.name === 'alpha')
      const beta = second.sources.find((source) => source.name === 'beta')
      t.eq(alpha.added, 2, 'renamed heading + appended heading')
      t.eq(alpha.retracted, 1, 'the old text at L4 is retracted')
      t.eq(alpha.kept, 1, 'the unchanged L1 heading is kept')
      t.eq(beta.added, 0, 'other source untouched')
      t.eq(beta.retracted, 0)
      t.eq(beta.kept, 2)
      t.eq(second.added, 2)
      t.eq(second.retracted, 1)
      t.eq(second.kept, 3)
      t.eq(db.meta('sources.beta'), betaSig, 'b source signature unchanged')

      const retracted = db.get('SELECT * FROM fact WHERE id = ?', oldInstall.id)
      t.eq(retracted.status, 'retracted')
      t.eq(retracted.valid_to, NOW + 100, 'valid_to = sync time')
      t.eq(retracted.retracted_ref, 'f:docs/a.md#L4', 'retraction points at the ref')
      eqFts(t, db, oldInstall.id, false, 'retracted row leaves both FTS indexes')

      const renamed = db.get("SELECT * FROM fact WHERE source_ref = 'f:docs/a.md#L4' AND status = 'active'")
      t.eq(renamed.object, '快速开始', 'new line text at the same ref')
      t.eq(renamed.valid_from, Math.floor(statSync(join(docs, 'a.md')).mtimeMs), 'new row uses the new mtime')
      const appended = db.get("SELECT * FROM fact WHERE source_ref = 'f:docs/a.md#L7' AND status = 'active'")
      t.eq(appended.object, '常见问题', 'appended heading indexed')
      eqFts(t, db, renamed.id, true, 'new row is searchable')
      t.eq(db.get("SELECT COUNT(*) AS n FROM fact WHERE domain = 'source:alpha' AND status = 'active'").n, 3)
      db.close()
    })

    await t.test('deleted directory: every active row retracted, source reported missing, FTS cleared', async () => {
      const { dir, db, docs, sources } = scaffold(t, 'delete')
      const first = syncSources(db, dir, sources, { now: NOW + 10 })
      t.eq(first.added, 4)
      const ids = db.all("SELECT id FROM fact WHERE source_kind = 'doc'").map((row) => row.id)

      rmSync(docs, { recursive: true, force: true })
      const second = syncSources(db, dir, sources, { now: NOW + 20 })
      t.eq(second.retracted, 4, 'all active rows retracted')
      t.eq(second.added, 0)
      t.eq(second.kept, 0)
      t.eq([...second.missing].sort().join(','), 'alpha,beta', 'both sources reported missing')
      t.eq(db.get("SELECT COUNT(*) AS n FROM fact WHERE status = 'active'").n, 0, 'nothing active left')
      t.ok(
        db.all("SELECT status FROM fact WHERE source_kind = 'doc'").every((row) => row.status === 'retracted'),
        'rows are kept as retracted history',
      )
      for (const id of ids) eqFts(t, db, id, false, `FTS cleared for ${id}`)

      const third = syncSources(db, dir, sources, { now: NOW + 30 })
      t.eq(third.retracted, 0, 'still-missing source retracts nothing twice')
      t.ok(third.missing.includes('alpha'), 'missing stays reported')
      db.close()
    })

    await t.test('match regex overrides the kind pattern', async () => {
      const { dir, db } = t.db('match')
      write(join(dir, 'entries.md'), '# 标题\n- 条目一\n* 条目二\n普通文本\n', NOW)
      const entries = syncSources(db, dir, [
        { name: 'picked', path: 'entries.md', kind: 'entries', match: '^-\\s+' },
      ], { now: NOW + 10 })
      t.eq(entries.added, 1, 'only the hyphen bullet matches')
      const row = db.get("SELECT * FROM fact WHERE domain = 'source:picked'")
      t.eq(row.object, '条目一', 'marker stripped from the object text')
      t.eq(row.source_ref, 'f:entries.md#L2')

      write(join(dir, 'two.md'), '# A\n## B\ntext\n', NOW)
      const headings = scanSourceFiles(dir, { name: 'h', path: 'two.md', kind: 'headings', match: '^##\\s+' })
      t.eq(headings.matches.length, 1, 'custom match overrides headings too')
      t.eq(headings.matches[0].line, 2)
      t.eq(headings.matches[0].body, 'text', 'body still follows the custom match')
      db.close()
    })

    await t.test('one failed source does not block the others; rows are left untouched', async () => {
      const { dir, db } = t.db('failures')
      write(join(dir, 'ok.md'), '# 好的\n- 条目\n', NOW)
      const result = syncSources(db, dir, [
        { name: 'bad-regex', path: 'ok.md', match: '[' },
        { name: 'missing', path: 'nope.md' },
        { name: 'ok', path: 'ok.md', kind: 'headings' },
      ], { now: NOW + 10 })
      t.eq(result.added, 1, 'the legal source still synced')
      t.eq([...result.missing].sort().join(','), 'bad-regex,missing', 'bad regex + missing path recorded')
      const bad = result.sources.find((source) => source.name === 'bad-regex')
      t.ok(typeof bad.error === 'string' && bad.error.length > 0, 'failure reason captured')
      t.eq(db.get("SELECT COUNT(*) AS n FROM fact WHERE domain = 'source:ok'").n, 1)
      t.eq(db.get("SELECT COUNT(*) AS n FROM fact WHERE domain = 'source:bad-regex'").n, 0)
      db.close()
    })
  },
}
