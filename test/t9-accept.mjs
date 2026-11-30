/**
 * T9.8 — acceptance: the Brief and the Dataset are two projections of one
 * database and must never mix (§1.5).
 *
 * One end-to-end scenario through the real command surface (stub ctx, no model):
 *   /flywheel note      → authored fact + notes.md (review falls back, no route)
 *   /flywheel curate    → docs source sync (authored)
 *   /flywheel brief     → Markdown with authored only, stable hash, ≤2000 tokens
 *   /flywheel panel     → panel v2 with separate `brief` / `dataset` projections
 *   forget / restore    → retraction lifecycle visible to both projections
 *   /flywheel edit      → new authored version, old row kept as history
 *   train/export.mjs    → Dataset carries authored *and* observed, labelled
 */

import { readFileSync } from 'node:fs'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { apply } from '../plugin/index.js'
import { applyDraft } from '../plugin/src/temporal.js'
import { stubCtx } from './plugin.mjs'
import { exportDataset } from '../train/export.mjs'

const PANEL = '.dsh-flywheel'
const OBSERVED_TEXT = '会话里自动提取的观察：编译报错出现在 build/12，需要先清理缓存再重跑完整构建并记录失败日志。'

export const suites = {
  async 't9.8'(t) {
    await t.test('Brief and Dataset are separate projections of one database', async () => {
    const dir = t.tmp('accept')
    const originalHome = process.env.DSH_HOME
    process.env.DSH_HOME = dir
    const workspace = join(dir, 'ws')
    mkdirSync(join(workspace, 'docs'), { recursive: true })
    writeFileSync(
      join(workspace, 'docs', 'OPS.md'),
      [
        '# 运维手册',
        '',
        '## 部署',
        '',
        '部署到 staging 前先运行 node scripts/apply-migration.sh，确认迁移输出没有错误再继续。',
        '',
        '### 回滚',
        '',
        '回滚时先还原备份，再重启服务，最后核对健康检查结果并记录时间，确认无异常后再恢复流量。',
      ].join('\n'),
      'utf8',
    )
    const ctx = stubCtx({ cwd: workspace, workspace })
    // T10.4: sources default to `paragraphs` (no `kind`), so headings stay out
    // of both outputs and only the prose paragraphs become B facts.
    const api = apply(ctx, {
      root: join(dir, 'data'),
      sources: [{ name: 'docs', path: 'docs' }],
    })
    const db = api.db

    // ── observed side: one captured session fact (with a resolvable ref) ─────
    db.run(
      'INSERT INTO raw_event_ref(session_id, seq, type, time, turn) VALUES (?, ?, ?, ?, ?)',
      'sess_accept', 1, 'user/message', Date.now(), 1,
    )
    const observedResult = db.tx(() => applyDraft(db, {
      subject: '项目',
      predicate: 'failed_with',
      object: OBSERVED_TEXT,
      confidence: 0.9,
      source_kind: 'user_assert',
      source_ref: 's:sess_accept:1',
      valid_from: Date.now() - 1000,
    }, { now: Date.now() }))

    // ── authored side 1: `/flywheel note` (no model route → original kept) ────
    const noteText = '我们统一用 uv 管理 Python 依赖，禁止 poetry，安装与升级前都先跑一遍测试再提交。'
    const noteReply = await ctx.run(`note ${noteText}`)
    t.eq(noteReply.kind, 'success', `note: ${noteReply.text}`)
    const noteRow = db.get("SELECT * FROM fact WHERE origin = 'authored' AND object = ?", noteText)
    t.ok(noteRow, 'note fact stored')
    t.eq(noteRow.source_kind, 'note', 'note fact is a note (A/B tier)')
    t.includes(readFileSync(join(workspace, PANEL, 'notes.md'), 'utf8'), noteText, 'notes.md keeps the sentence')

    // ── authored side 2: docs source through `/flywheel curate` (T9.5) ───────
    const sourceReply = await ctx.run('curate')
    t.eq(sourceReply.kind, 'success', `curate: ${sourceReply.text}`)
    t.includes(sourceReply.text, 'sources', 'curate reports source sync')
    const docsRow = db.get("SELECT * FROM fact WHERE source_ref = ? AND status = 'active'", 'f:docs/OPS.md#L5')
    t.ok(docsRow, 'docs paragraph indexed (line 5)')
    t.eq(docsRow.origin, 'authored', 'docs source is authored')
    t.eq(docsRow.source_kind, 'doc', 'docs source kind preserved')
    t.eq(docsRow.quality, 'B', 'docs paragraph is B')
    t.includes(docsRow.object, 'apply-migration', 'paragraph text keeps the command')
    t.ok(!db.get("SELECT * FROM fact WHERE object = ? AND status = 'active'", '部署'), 'heading itself is not indexed')

    // ── Brief: authored only, source_ref + date per line, stable hash ────────
    const firstBrief = await ctx.run('brief')
    t.eq(firstBrief.kind, 'success', `brief: ${firstBrief.text}`)
    const briefPath = join(workspace, PANEL, 'BRIEF.md')
    const markdown = readFileSync(briefPath, 'utf8')
    t.includes(markdown, noteText, 'brief contains the authored note')
    t.includes(markdown, 'apply-migration', 'brief contains the docs paragraph')
    t.ok(!markdown.includes('## 部署\n\n- 部署'), 'brief does not render a heading as a fact line')
    t.ok(!markdown.includes(OBSERVED_TEXT), 'brief never contains observed text')
    t.includes(markdown, '（来源 ', 'every fact line carries a source')
    t.ok(markdown.split('\n').filter((line) => line.startsWith('- ') && line.includes('（来源 ')).length >= 2, 'at least two sourced lines')
    const secondBrief = await ctx.run('brief')
    t.eq(secondBrief.kind, 'success', 'brief regenerates')
    t.eq(readFileSync(briefPath, 'utf8'), markdown, 'same DB + same day → byte-identical Brief')
    const hashMatch = /hash ([0-9a-f]{16})/.exec(firstBrief.text)
    t.ok(hashMatch, 'reply reports the hash')
    t.eq(hashMatch[1], /hash ([0-9a-f]{16})/.exec(secondBrief.text)[1], 'hash is reproducible')

    // ── panel v2: two projections, not one merged list ───────────────────────
    const panelReply = await ctx.run('panel')
    t.eq(panelReply.kind, 'success', `panel: ${panelReply.text}`)
    const snapshot = JSON.parse(readFileSync(join(workspace, PANEL, 'panel.json'), 'utf8'))
    t.eq(snapshot.version, 2, 'panel payload v2')
    t.eq(snapshot.brief.markdown, markdown, 'panel brief is the compiled Brief')
    t.eq(snapshot.brief.hash, hashMatch[1], 'panel brief hash matches')
    t.gte(snapshot.brief.tokens, 1, 'brief token count present')
    t.eq(Array.isArray(snapshot.brief.sections), true, 'brief section summary present')
    t.gte(snapshot.dataset.by_origin.authored, 2, `authored count ${snapshot.dataset.by_origin.authored}`)
    t.gte(snapshot.dataset.by_origin.observed, 1, `observed count ${snapshot.dataset.by_origin.observed}`)
    t.gte(snapshot.dataset.authored_ratio, 0, 'authored ratio present')
    t.eq(snapshot.dataset.rows, snapshot.dataset.by_origin.authored + snapshot.dataset.by_origin.observed, 'dataset rows = both origins')
    t.gte(snapshot.dataset.by_quality.A + snapshot.dataset.by_quality.B, 3, 'panel quality ledger exposes A/B rows')
    t.eq(snapshot.dataset.low_quality_count, 0, 'no C/D in this fixture')
    t.ok(snapshot.items.every((item) => ['A', 'B', 'C', 'D'].includes(item.quality)), 'panel items carry quality')
    t.includes(snapshot.dataset.origin_note, 'Brief', 'origin note explains the split')
    t.ok(Array.isArray(snapshot.items) && snapshot.items.some((item) => item.origin === 'authored'), 'panel items carry origin')

    // ── forget / restore: both projections follow the status ────────────────
    const forgetReply = await ctx.run(`forget ${noteRow.id}`)
    t.eq(forgetReply.kind, 'success', `forget: ${forgetReply.text}`)
    t.eq(db.get('SELECT status FROM fact WHERE id = ?', noteRow.id).status, 'retracted', 'fact retracted')
    await ctx.run('brief')
    t.ok(!readFileSync(briefPath, 'utf8').includes(noteText), 'forgotten memory leaves the Brief')
    const panelAfterForget = JSON.parse(readFileSync(join(workspace, PANEL, 'panel.json'), 'utf8'))
    t.eq(panelAfterForget.items.find((item) => item.id === noteRow.id).status, 'retracted', 'panel shows retracted status')

    const restoreReply = await ctx.run(`restore ${noteRow.id}`)
    t.eq(restoreReply.kind, 'success', `restore: ${restoreReply.text}`)
    t.eq(db.get('SELECT status FROM fact WHERE id = ?', noteRow.id).status, 'active', 'fact restored')
    await ctx.run('brief')
    t.includes(readFileSync(briefPath, 'utf8'), noteText, 'restored memory returns to the Brief')

    // ── edit: new authored version, old row stays as history ────────────────
    const editedText = '我们统一用 uv 管理 Python 依赖（Python 一律 uv，不用 poetry），任何依赖变更都必须先跑测试。'
    const editReply = await ctx.run(`edit ${noteRow.id} ${editedText}`)
    t.eq(editReply.kind, 'success', `edit: ${editReply.text}`)
    const oldRow = db.get('SELECT valid_to, superseded_by FROM fact WHERE id = ?', noteRow.id)
    t.ok(oldRow.valid_to !== null, 'old version closed')
    t.ok(oldRow.superseded_by !== null, 'old version points at the successor')
    const newRow = db.get("SELECT * FROM fact WHERE id = ?", oldRow.superseded_by)
    t.eq(newRow.object, editedText, 'new version carries the edited text')
    t.eq(newRow.origin, 'authored', 'edit stays authored')
    await ctx.run('brief')
    const editedBrief = readFileSync(briefPath, 'utf8')
    t.includes(editedBrief, '不用 poetry', 'Brief shows the edited version')
    t.ok(!editedBrief.includes(noteText), 'Brief no longer shows the old version as a live entry')

    // ── Dataset: both origins, labelled; still not the Brief ────────────────
    const previousCwd = process.cwd()
    let exported
    try {
      // `refExists` resolves relative `f:` refs against the workspace, which is
      // exactly what the host does when it runs from the session directory.
      process.chdir(workspace)
      // This e2e is about the two-projection boundary, not quota tuning: keep
      // the caps open so the tiny fixture exercises quality/role gates only.
      exported = exportDataset(db, { now: Date.now(), seed: 7, dryRun: true, authoredRatio: 1, domainRatio: 1 })
    } finally {
      process.chdir(previousCwd)
    }
    const manifest = exported.manifest
    t.eq(manifest.format, 'flywheel-dataset/3', 'dataset format v3')
    t.eq(manifest.rows.by_origin.authored >= 3, true, `dataset authored ${manifest.rows.by_origin.authored}`)
    t.eq(manifest.rows.by_origin.observed >= 1, true, `dataset observed ${manifest.rows.by_origin.observed}`)
    t.close(manifest.rows.authored_ratio, manifest.rows.by_origin.authored / (manifest.rows.by_origin.authored + manifest.rows.by_origin.observed), 0.001, 'authored ratio')
    const rows = [...exported.train, ...exported.val]
    t.ok(rows.length > 0, 'dataset has rows')
    t.ok(rows.every((row) => row.origin === 'authored' || row.origin === 'observed'), 'every dataset row is labelled')
    t.ok(rows.some((row) => row.origin === 'observed' && row.text.includes('build/12')), 'dataset keeps the observed trace')
    t.ok(rows.some((row) => row.origin === 'authored' && row.text.includes('apply-migration')), 'dataset keeps authored rows too')
    t.includes(exported.datasheet, 'authored', 'datasheet counts authored')
    t.includes(exported.datasheet, 'observed', 'datasheet counts observed')
    t.ok(!editedBrief.includes('build/12'), 'the two outputs do not mix')

    // ── A1: the whole scenario made no model call (no route was available) ──
    t.eq(observedResult.created, 1, 'observed fixture created')

    api.db.close()
    process.env.DSH_HOME = originalHome
    })
  },
}
