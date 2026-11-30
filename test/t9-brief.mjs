/**
 * T9.3 — `/flywheel brief`: the handover Brief compiler.
 *
 * What is asserted here is the §1.5 contract, not the wording: the Brief reads
 * authored facts only, keeps a fixed five-section Markdown shape, cites every
 * fact line with `（来源 <ref> · <date>）`, stays inside its token budget by
 * dropping whole lines (never truncating one), and is byte-stable for the same
 * database + `now`. The empty state must be a legal Brief, not an empty string.
 */

import { compileBrief, briefHash, BRIEF_MAX_TOKENS, BRIEF_SECTIONS, BRIEF_TITLE } from '../plugin/src/brief.js'
import { estimateTokens } from '../plugin/src/text.js'
import { applyDraft } from '../plugin/src/temporal.js'

/** 2023-11-14T22:13:20Z — the fixed `now` every deterministic assertion uses. */
const NOW = 1_700_000_000_000
const DATE = '2023-11-14'
const DAY = 86_400_000

const CITATION = /（来源 .+ · \d{4}-\d{2}-\d{2}）$/
const SOURCE_ROW = /^- .+（\d+ 条 · \d{4}-\d{2}-\d{2}）$/

let seq = 0

/** Insert one fact through the normal write path, `authored` unless told otherwise. */
function seed(db, overrides = {}) {
  seq += 1
  return applyDraft(
    db,
    {
      subject: `手工笔记-${seq}`,
      predicate: 'note',
      object: `示例经验 ${seq}`,
      source_kind: 'doc',
      source_ref: `f:notes.md#L${seq}`,
      confidence: 0.9,
      valid_from: NOW,
      origin: 'authored',
      // T10.5: the Brief gate is quality A/B; these synthetic lines are the
      // "human notes" tier by construction.
      quality: 'A',
      ...overrides,
    },
    { now: NOW },
  )
}

function section(brief, title) {
  const found = brief.sections.find((entry) => entry.title === title)
  if (found === undefined) throw new Error(`missing section ${title}`)
  return found
}

/** The four sections whose lines are fact lines (§T9.3 "每条事实行"). */
function factSections(brief) {
  return brief.sections.slice(0, 4)
}

function assertCited(t, brief, message) {
  for (const entry of factSections(brief)) {
    for (const line of entry.lines) {
      if (line === '（暂无）') continue
      t.ok(line.startsWith('- '), `${message}: ${entry.title} line is a bullet: ${JSON.stringify(line)}`)
      t.ok(CITATION.test(line), `${message}: ${entry.title} line ends with a citation: ${JSON.stringify(line)}`)
    }
  }
}

export const suites = {
  async 't9.3'(t) {
    await t.test('structure: title, explanation line and the five fixed sections', async () => {
      const { db } = t.db('structure')
      seed(db, { object: '我们统一用 uv 管理 Python 依赖' })
      const brief = compileBrief(db, { now: NOW })

      t.ok(brief.markdown.startsWith(BRIEF_TITLE), 'starts with the authored Brief title')
      t.eq(brief.sections.map((entry) => entry.title).join(','), BRIEF_SECTIONS.join(','), 'section order')
      for (const title of BRIEF_SECTIONS) {
        t.includes(brief.markdown, `## ${title}`, `heading ${title}`)
      }
      const headerLine = brief.markdown.split('\n').find((line) => line.startsWith('> '))
      t.ok(headerLine !== undefined, 'has an explanation line')
      t.includes(headerLine, 'origin=authored', 'explains the authored-only rule')
      t.includes(headerLine, DATE, 'stamps the injected now')
      t.eq(brief.tokens, estimateTokens(brief.markdown), 'tokens match estimateTokens')
      t.eq(brief.hash, briefHash(brief.markdown), 'hash is sha256(markdown) truncated')
      t.eq(brief.hash.length, 16, 'hash is 16 hex chars')
      t.notOk(brief.isEmpty, 'not empty with one authored fact')
      db.close()
    })

    await t.test('observed facts never enter the Brief; authored ones do', async () => {
      const { db } = t.db('origins')
      seed(db, { subject: 'AUTHORED-1', predicate: 'note', object: 'AUTHORED-MARKER 交接包只收人写记忆' })
      seed(db, {
        subject: '会话-1',
        predicate: 'note',
        object: 'OBSERVED-MARKER 会话里说用 poetry',
        source_kind: 'user_assert',
        origin: undefined,
        source_ref: 's:sess_t9:3',
      })
      const brief = compileBrief(db, { now: NOW })

      t.includes(brief.markdown, 'AUTHORED-MARKER', 'authored text present')
      t.notOk(brief.markdown.includes('OBSERVED-MARKER'), 'observed text absent')
      t.notOk(brief.markdown.includes('会话里说用 poetry'), 'observed sentence absent')
      t.ok(brief.facts.length > 0, 'facts list is populated')
      for (const fact of brief.facts) t.eq(fact.origin, 'authored', 'facts carry origin=authored')
      t.eq(brief.counts.observed, 1, 'library still knows its observed row')
      t.eq(brief.counts.excluded_observed, 1, 'the observed row is counted as excluded')
      t.eq(brief.counts.authored, 1, 'one eligible authored row')
      db.close()
    })

    await t.test('playbook: 3–5 lines, trigger/fallback wording first, all cited', async () => {
      const { db } = t.db('manual')
      const featured = [
        '遇到 401 先刷新 token 再重试一次',
        '如果 curate 失败就回退到规则抽取',
        '当 WAL 超过 4MB 时先 checkpoint',
        '重试三次仍失败则降级为只记日志',
      ]
      featured.forEach((object, index) => seed(db, { subject: `playbook-${index}`, object, valid_from: NOW - index }))
      // Two plain notes: the manual is capped at 5, so at most one of them may survive.
      seed(db, { subject: 'plain-1', object: '普通笔记甲', valid_from: NOW - 100 })
      seed(db, { subject: 'plain-2', object: '普通笔记乙', valid_from: NOW - 200 })

      const brief = compileBrief(db, { now: NOW })
      const manual = section(brief, '操作手册')

      t.gte(manual.lines.length, 3, 'at least three manual lines')
      t.lte(manual.lines.length, 5, 'manual is capped at five lines')
      for (const object of featured) t.includes(brief.markdown, object, `featured step kept: ${object}`)
      assertCited(t, brief, 'manual')
      db.close()
    })

    await t.test('citations: every fact line ends with source_ref + date, unknown when missing', async () => {
      const { db } = t.db('citations')
      seed(db, { subject: 'cite-1', object: '带来源的事实', source_ref: 'f:notes.md#L7', valid_from: NOW })
      seed(db, { subject: 'cite-2', object: '没有来源的事实', source_ref: '', valid_from: NOW - DAY })
      seed(db, { subject: 'cite-3', predicate: 'is', object: '名片上的事实', source_ref: 'docs/README.md#L1' })

      const brief = compileBrief(db, { now: NOW })
      assertCited(t, brief, 'citations')
      t.includes(brief.markdown, '（来源 f:notes.md#L7 · 2023-11-14）', 'date comes from valid_from')
      t.includes(brief.markdown, '（来源 unknown · 2023-11-13）', 'missing source_ref renders as unknown')
      t.includes(brief.markdown, '名片上的事实', 'non-playbook fact lands in 名片')

      for (const fact of brief.facts) {
        t.ok(fact.id.startsWith('f_'), 'fact id propagated')
        t.ok(fact.source_ref.length > 0, 'fact source_ref present')
        t.ok(/^\d{4}-\d{2}-\d{2}$|^unknown$/.test(fact.date), 'fact date is ISO or unknown')
      }
      // Every line in the document is either structural or a closed bullet: no half lines.
      for (const line of brief.markdown.split('\n')) {
        if (line.length === 0 || line.startsWith('#') || line.startsWith('> ')) continue
        if (line === '（暂无）') continue
        t.ok(line.startsWith('- ') && line.endsWith('）'), `line is whole and closed: ${JSON.stringify(line)}`)
      }
      db.close()
    })

    await t.test('budget: ≤2000 tokens, deterministic hash, hash changes when a fact changes', async () => {
      const { db } = t.db('budget')
      for (let index = 0; index < 120; index += 1) {
        seed(db, {
          subject: `bulk-${index}`,
          object: `第 ${index} 条经验：交付前先跑通 test/run.mjs 再写 PROGRESS 记录并附上证据。`,
          valid_from: NOW - index * 1000,
        })
      }

      const first = compileBrief(db, { now: NOW })
      t.eq(first.tokens, estimateTokens(first.markdown), 'tokens match the rendered bytes')
      t.lte(first.tokens, BRIEF_MAX_TOKENS, `default budget respected (${first.tokens})`)
      t.eq(first.markdown, compileBrief(db, { now: NOW }).markdown, 'same db + same now → same bytes')
      t.eq(first.hash, compileBrief(db, { now: NOW }).hash, 'same db + same now → same hash')
      t.eq(first.hash.length, 16, 'hash width')

      // Trimming drops whole lines only: every surviving line is still a complete citation.
      assertCited(t, first, 'trimmed')

      // Change one authored fact → different handover package.
      seed(db, { subject: 'budget-change', object: '新增一条：禁止无证据交付', valid_from: NOW + DAY })
      const changed = compileBrief(db, { now: NOW + DAY })
      t.notOk(changed.hash === first.hash, 'hash changes after an authored change')
      db.close()
    })

    await t.test('empty library returns a legal empty state, not an empty string', async () => {
      const { db } = t.db('empty')
      const brief = compileBrief(db, { now: NOW })

      t.ok(brief.markdown.length > 0, 'markdown is not empty')
      t.ok(brief.isEmpty, 'isEmpty is true')
      t.eq(brief.facts.length, 0, 'no facts')
      t.eq(brief.sections.length, 5, 'five sections still rendered')
      for (const entry of brief.sections) {
        t.eq(entry.lines.length, 1, `${entry.title} has one placeholder line`)
        t.eq(entry.lines[0], '（暂无）', `${entry.title} placeholder`)
      }
      t.eq(brief.counts.authored, 0, 'zero authored')
      t.eq(brief.counts.observed, 0, 'zero observed')
      t.eq(brief.counts.excluded_observed, 0, 'zero excluded observed')
      db.close()
    })

    await t.test('degrades to the empty state when the database cannot answer', async () => {
      // A pre-v4 file (no `origin` column) or a damaged handle must not break
      // `/flywheel brief`: the command falls back to a legal empty handover.
      const broken = {
        all() {
          throw new Error('no such column: origin')
        },
        get() {
          throw new Error('no such column: origin')
        },
      }
      const brief = compileBrief(broken, { now: NOW })
      t.ok(brief.isEmpty, 'empty state')
      t.eq(brief.sections.length, 5, 'shape intact')
      t.eq(brief.facts.length, 0, 'no facts invented')
      t.eq(brief.counts.authored, 0, 'counts default to zero')
      t.eq(compileBrief(broken, { now: NOW }).hash, brief.hash, 'even the degraded path is deterministic')

      const { db } = t.db('degrades')
      t.ok(compileBrief(db, { now: NOW }).isEmpty, 'a fresh database is empty too')
      db.close()
    })

    await t.test('counts separate observed / low-confidence / inactive authored rows', async () => {
      const { db } = t.db('counts')
      seed(db, { subject: 'live-1', object: '活跃的作者事实', confidence: 1 })

      seed(db, { subject: 'low-1', object: '低置信事实', confidence: 0.1 })
      seed(db, { subject: 'quar-1', object: '隔离事实', quarantine: true })
      const expired = seed(db, { subject: 'exp-1', object: '已过期事实' })
      db.run('UPDATE fact SET valid_to = ? WHERE id = ?', NOW - DAY, expired.factId)
      const retracted = seed(db, { subject: 'ret-1', object: '已撤销事实' })
      db.run("UPDATE fact SET status = 'retracted' WHERE id = ?", retracted.factId)
      seed(db, {
        subject: 'obs-1',
        object: '观察事实',
        source_kind: 'user_assert',
        origin: undefined,
        source_ref: 's:sess_t9:9',
      })

      const brief = compileBrief(db, { now: NOW })
      t.eq(brief.counts.authored, 1, 'only the live authored row is eligible')
      t.eq(brief.counts.observed, 1, 'observed rows counted')
      t.eq(brief.counts.excluded_observed, 1, 'live observed row is excluded by origin')
      t.eq(brief.counts.excluded_low_confidence, 1, 'near-guesswork authored row counted')
      t.eq(brief.counts.excluded_inactive, 3, 'quarantined + expired + retracted authored rows counted')
      for (const text of ['低置信事实', '隔离事实', '已过期事实', '已撤销事实', '观察事实']) {
        t.notOk(brief.markdown.includes(text), `excluded row absent: ${text}`)
      }
      t.includes(brief.markdown, '活跃的作者事实', 'eligible row present')
      db.close()
    })

    await t.test('maxTokens=120 trims to budget but keeps every kept line complete', async () => {
      const { db } = t.db('small-budget')
      for (let index = 0; index < 30; index += 1) {
        seed(db, {
          subject: `small-${index}`,
          object: `第 ${index} 条：先确认数据目录再跑测试，避免污染真实库。`,
          valid_from: NOW - index * 1000,
        })
      }
      const brief = compileBrief(db, { now: NOW, maxTokens: 120 })

      t.lte(brief.tokens, 120, `hard budget honoured (${brief.tokens})`)
      t.eq(brief.tokens, estimateTokens(brief.markdown), 'tokens recomputed after trimming')
      t.eq(brief.sections.length, 5, 'shape survives trimming')
      t.ok(brief.facts.length < 30, 'facts were actually trimmed away')
      assertCited(t, brief, 'small budget')

      // The source table only lists sources whose facts survived.
      const refs = new Set(brief.facts.map((fact) => fact.source_ref))
      for (const line of section(brief, '来源与日期').lines) {
        if (line === '（暂无）') continue
        t.ok(SOURCE_ROW.test(line), `source row shape: ${JSON.stringify(line)}`)
        t.ok([...refs].some((ref) => line.includes(ref)), `source row references a kept fact: ${line}`)
      }
      for (const fact of brief.facts) {
        t.includes(brief.markdown, fact.source_ref, `kept fact source listed: ${fact.source_ref}`)
      }
      db.close()
    })

    await t.test('maxCards caps 名片 and empty sections keep their placeholder line', async () => {
      const { db } = t.db('max-cards')
      for (let index = 0; index < 4; index += 1) {
        seed(db, { subject: `环境-${index}`, predicate: 'has', object: `第 ${index} 项环境信息`, valid_from: NOW - index })
      }
      const small = compileBrief(db, { now: NOW, maxCards: 2 })
      t.eq(section(small, '名片').lines.length, 2, 'maxCards honoured')
      t.eq(section(small, '禁项').lines.length, 1, 'empty section keeps one placeholder')
      t.eq(section(small, '禁项').lines[0], '（暂无）', 'placeholder text')
      const all = compileBrief(db, { now: NOW })
      t.eq(section(all, '名片').lines.length, 4, 'default maxCards keeps all four')
      db.close()
    })

    await t.test('项目状态: goal/milestone wording is routed there, not into the playbook', async () => {
      const { db } = t.db('status')
      seed(db, { subject: '项目-目标', predicate: 'note', object: '目标：本周完成 T9.3 交接包' })
      seed(db, { subject: '项目-里程碑', predicate: 'is', object: '里程碑：M5 面板双视图已验收' })
      seed(db, { subject: 'play-1', object: '如果编译失败就回到 schema v3 再重试' })

      const brief = compileBrief(db, { now: NOW })
      const status = section(brief, '项目状态')
      t.gte(status.lines.length, 2, 'both status facts landed in 项目状态')
      t.includes(status.lines.join('\n'), '目标：本周完成 T9.3 交接包', 'goal kept')
      t.includes(status.lines.join('\n'), '里程碑：M5 面板双视图已验收', 'milestone kept')
      t.notOk(section(brief, '操作手册').lines.join('\n').includes('目标：'), 'goal not duplicated in 手册')
      t.includes(section(brief, '操作手册').lines.join('\n'), '如果编译失败就回到 schema v3 再重试', 'fallback step in 手册')
      db.close()
    })

    await t.test('bans: rejects predicate and ban wording go to 禁项, not 手册', async () => {
      const { db } = t.db('bans')
      seed(db, { subject: 'ban-1', predicate: 'rejects', object: 'poetry', source_ref: 'f:notes.md#L2' })
      seed(db, { subject: 'ban-2', object: '不要给用户贴 emoji' })
      seed(db, { subject: 'ban-3', object: '提交前必须跑测试', source_kind: 'doc' })
      seed(db, { subject: 'not-a-ban', object: '区别在于缓存命中率', source_ref: 'f:notes.md#L3' })

      const brief = compileBrief(db, { now: NOW })
      const bans = section(brief, '禁项')
      t.eq(bans.lines.length, 3, 'three ban lines')
      t.includes(brief.markdown, '拒绝：poetry', 'rejects predicate rendered as a ban')
      for (const object of ['不要给用户贴 emoji', '提交前必须跑测试']) {
        t.includes(bans.lines.join('\n'), object, `ban wording captured: ${object}`)
      }
      // 区别 must not be mistaken for 别 (the ban marker); it is an ordinary note.
      t.notOk(bans.lines.join('\n').includes('区别在于缓存命中率'), '区别 is not a ban')
      t.includes(brief.markdown, '区别在于缓存命中率', '区别 stays in the brief')
      db.close()
    })

    await t.test('generated date and expiry filter follow `now`, content otherwise stable', async () => {
      const { db } = t.db('now')
      seed(db, { subject: 'now-1', object: '长期有效的经验' })
      const current = compileBrief(db, { now: NOW })
      t.includes(current.markdown, DATE, 'today matches now')
      seed(db, { subject: 'later-1', object: '以后才生效的经验', valid_from: NOW + 10 * DAY })
      const before = compileBrief(db, { now: NOW })
      t.notOk(before.markdown.includes('以后才生效的经验'), 'future valid_from does not leak into the past')
      const later = compileBrief(db, { now: NOW + 20 * DAY })
      t.includes(later.markdown, '以后才生效的经验', 'future fact appears once now passes valid_from')
      t.includes(later.markdown, '2023-12-04', 'date line follows the later now')
      db.close()
    })
  },
}
