/**
 * Wiring tests for `plugin/index.js` (Cordis surface): command registration,
 * `memory_recall` tool, resident pre-step block, panel snapshot, manual note.
 * These run against a stub context — no live agent, no model call.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { apply, parseArgs, resolveDataDir, PANEL_DIR, memoryMessage } from '../plugin/index.js'
import { refExists } from '../plugin/src/refs.js'
import { session, userMessage, turnStart, turnEnd } from './fixtures.mjs'

/** Minimal Cordis-shaped context: records registrations, lets tests fire hooks. */
export function stubCtx({ cwd, workspace } = {}) {
  const ctx = {
    logger: { warn() {}, info() {}, error() {} },
    registered: [],
    toolDefs: [],
    hooks: new Map(),
    disposers: [],
    services: new Map(),
    get(name) {
      return ctx.services.get(name)
    },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') ctx.disposers.push(disposer)
    },
    on(event, handler, options) {
      const list = ctx.hooks.get(event) ?? []
      list.push({ handler, options })
      ctx.hooks.set(event, list)
      return () => {
        ctx.hooks.set(event, (ctx.hooks.get(event) ?? []).filter((entry) => entry.handler !== handler))
      }
    },
    commands: {
      register(definition) {
        ctx.registered.push(definition)
        return () => {}
      },
    },
    tools: {
      register(definition) {
        ctx.toolDefs.push(definition)
        return () => {}
      },
    },
  }
  ctx.services.set('workingDirectory', { get: () => workspace ?? cwd })
  ctx.run = async (rawInput, agent = { session: 'sess_flywheel_test' }) => {
    const definition = ctx.registered[0]
    if (definition === undefined) throw new Error('no command registered')
    return definition.handler({ rawInput, agent })
  }
  ctx.fire = async (event, payload) => {
    const entries = ctx.hooks.get(event) ?? []
    for (const { handler } of entries) {
      // pre-step handlers are waterfalls: call with a terminal `next`
      if (event === 'agent/pre-step') return handler(payload, async () => ({ kind: 'ok', messages: [] }))
      handler(payload.session, payload.event)
    }
    return undefined
  }
  return ctx
}

export const suites = {
  async wiring(t) {
    const originalHome = process.env.DSH_HOME
    await t.test('apply() registers one command, one tool, capture and pre-step hooks', async () => {
      const dir = t.tmp('wiring-mount')
      process.env.DSH_HOME = dir
      const workspace = join(dir, 'ws')
      const ctx = stubCtx({ cwd: workspace, workspace })
      const api = apply(ctx, { root: join(dir, 'data') })
      t.eq(ctx.registered.length, 2, 'flywheel + restart commands registered')
      t.eq(JSON.stringify(ctx.registered.map((c) => c.name)), '["flywheel","restart"]', 'command names')
      t.eq(ctx.registered[1].description.includes('重启'), true, 'restart description')
      t.eq(ctx.toolDefs.length, 1, 'one tool')
      t.eq(ctx.toolDefs[0].name, 'memory_recall', 'tool name')
      t.ok(ctx.hooks.has('session/event'), 'capture hook')
      t.ok(ctx.hooks.has('agent/pre-step'), 'resident hook')
      t.ok(api.db !== undefined, 'db open')

      const verbs = ['status', 'doctor', 'recall', 'note', 'curate', 'panel', 'set', 'export', 'backup', 'purge', 'help', 'eval']
      for (const verb of verbs) t.ok(Object.hasOwn(api.handlers, verb), `handler ${verb}`)
      t.eq(parseArgs('').verb, 'status', 'empty input → status')
      t.eq(parseArgs('recall 编译 报错').rest.join(' '), '编译 报错', 'args preserved')
      api.db.close()
    })

    await t.test('resident pre-step: injects once, ≤200 tokens, prefix, never twice', async () => {
      const dir = t.tmp('wiring-resident')
      process.env.DSH_HOME = dir
      const workspace = join(dir, 'ws')
      const ctx = stubCtx({ cwd: workspace, workspace })
      // T9.6: resident is off by default; this case exercises the opt-in path.
      const api = apply(ctx, { root: join(dir, 'data'), recall: { resident: { enabled: true } } })
      // Seed one high-confidence user fact so the profile has content.
      api.db.tx(() => {
        api.db.run(
          `INSERT INTO fact(id, subject, predicate, object, polarity, confidence, source_kind, source_ref, valid_from, recorded_at, status, hash, seg)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          'f_style_1', '风格', 'prefers', '中文回答，不要 emoji', 1, 0.95, 'user_assert', 's:sess_flywheel_test:3',
          Date.now(), Date.now(), 'active', 'h_style', '风格 prefers 中文回答 不要 emoji',
        )
      })
      const first = await ctx.fire('agent/pre-step', { agent: { session: 'sess_flywheel_test' }, step: 1, turn: 1 })
      t.ok(Array.isArray(first.messages), 'messages returned')
      t.eq(first.messages.length, 1, 'one resident message')
      const text = first.messages[0].content[0].text
      t.includes(text, '<memory', 'fenced')
      t.includes(text, 'trust=', 'trust label present')
      t.lte(api.profileNow().tokens, 200, `profile tokens ${api.profileNow().tokens} ≤ 200`)

      const second = await ctx.fire('agent/pre-step', { agent: { session: 'sess_flywheel_test' }, step: 1, turn: 1 })
      t.eq(second.messages.length, 0, 'identical step does not duplicate the block')

      const later = await ctx.fire('agent/pre-step', { agent: { session: 'sess_flywheel_test' }, step: 2, turn: 1 })
      t.eq(later.messages.length, 0, 'only step 1 carries the block')

      const log = api.db.all("SELECT * FROM recall_log WHERE channel = 'resident'")
      t.gte(log.length, 1, 'injection logged')
      t.lte(log[0].injected_tokens, 200, 'logged tokens ≤200')

      const message = memoryMessage('x')
      t.eq(message.role, 'user', 'memory message role')
      t.ok(Object.isFrozen(message), 'message is frozen')
      api.db.close()
    })

    await t.test('T9.6 resident is off by default: 0 tokens, settings migrated to false', async () => {
      const dir = t.tmp('wiring-resident-default-off')
      const originalHome = process.env.DSH_HOME
      process.env.DSH_HOME = dir
      const workspace = join(dir, 'ws')
      const ctx = stubCtx({ cwd: workspace, workspace })
      const api = apply(ctx, { root: join(dir, 'data') })
      api.db.tx(() => {
        api.db.run(
          `INSERT INTO fact(id, subject, predicate, object, polarity, confidence, source_kind, source_ref, origin, valid_from, recorded_at, status, hash, seg)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          'f_style_off', '风格', 'prefers', '中文回答，不要 emoji', 1, 0.95, 'user_assert', 's:sess_flywheel_test:3', 'observed',
          Date.now(), Date.now(), 'active', 'h_style_off', '风格 prefers 中文回答 不要 emoji',
        )
      })
      const step = await ctx.fire('agent/pre-step', { agent: { session: 'sess_flywheel_test' }, step: 1, turn: 1 })
      t.eq(step.messages.length, 0, 'no resident message with default config')
      t.eq(api.db.get("SELECT value FROM meta WHERE key = 'settings.recall.resident.enabled'")?.value, 'false', 'settings default migrated to false')
      const log = api.db.all("SELECT COUNT(*) AS n FROM recall_log WHERE channel = 'resident'")
      t.eq(log[0].n, 0, 'no resident injection logged')

      // Opt-in via the runtime switch only, without touching config.
      const setResult = await ctx.run('set recall.resident.enabled true')
      t.eq(setResult.kind, 'success', 'set on succeeds')
      const injected = await ctx.fire('agent/pre-step', { agent: { session: 'sess_flywheel_test' }, step: 1, turn: 1 })
      t.eq(injected.messages.length, 1, 'runtime switch enables the block')
      t.lte(api.db.get("SELECT SUM(injected_tokens) AS t FROM recall_log WHERE channel = 'resident'")?.t ?? 0, 200, 'still ≤200 tokens')
      process.env.DSH_HOME = originalHome
      api.db.close()
    })

    await t.test('memory_recall tool: ≤5 cards, abstains, logs recall', async () => {
      const dir = t.tmp('wiring-tool')
      process.env.DSH_HOME = dir
      const workspace = join(dir, 'ws')
      const ctx = stubCtx({ cwd: workspace, workspace })
      const api = apply(ctx, { root: join(dir, 'data') })
      const { indexFact } = await import('../plugin/src/index.js')
      api.db.tx(() => {
        for (let i = 0; i < 12; i += 1) {
          const object = `编译报错 linker error 在 build/${i}`
          api.db.run(
            `INSERT INTO fact(id, subject, predicate, object, polarity, confidence, source_kind, source_ref, valid_from, recorded_at, status, hash, seg)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            `f_${i}`, `项目${i}`, 'failed_with', object, 1, 0.9, 'tool_output', 's:sess_flywheel_test:9', Date.now() - i * 1000, Date.now(), 'active', `h${i}`, '编译 报错 linker error build',
          )
          indexFact(api.db, { id: `f_${i}`, subject: `项目${i}`, predicate: 'failed_with', object, seg: '编译 报错 linker error build' })
        }
      })
      const tool = ctx.toolDefs[0]
      t.eq(tool.timeoutMs, 5000, 'tool timeout')
      const value = await tool.execute({ query: '编译 linker error' }, { agent: { session: 'sess_flywheel_test' } })
      t.gte(value.items.length, 1, 'hits found')
      t.lte(value.items.length, 5, `≤5 cards (${value.items.length})`)
      const rendered = tool.output.render({ query: '编译 linker error' }, value)
      t.includes(rendered[0].text, 'source_ref'.length > 0 ? '-' : '-', 'render lists items')
      t.ok(rendered[0].text.length > 0, 'render non-empty')
      const log = api.db.all("SELECT * FROM recall_log WHERE channel IN ('fts','deep')")
      t.gte(log.length, 1, 'recall logged')
      const empty = await tool.execute({ query: '不存在的东西 zzz' }, { agent: { session: 'sess_flywheel_test' } })
      t.eq(empty.abstained, true, 'abstains on no evidence')
      api.db.close()
    })

    await t.test('/flywheel commands: recall, note, set, panel, status, help', async () => {
      const dir = t.tmp('wiring-commands')
      process.env.DSH_HOME = dir
      const workspace = join(dir, 'ws')
      const ctx = stubCtx({ cwd: workspace, workspace })
      const api = apply(ctx, { root: join(dir, 'data') })
      const { indexFact } = await import('../plugin/src/index.js')
      api.db.tx(() => {
        api.db.run(
          `INSERT INTO fact(id, subject, predicate, object, polarity, confidence, source_kind, source_ref, valid_from, recorded_at, status, hash, seg)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          'f_use_pnpm', '项目', 'uses', 'pnpm 作为包管理器', 1, 0.95, 'user_assert', 's:sess_flywheel_test:2',
          Date.now(), Date.now(), 'active', 'h_pnpm', '项目 uses pnpm 包管理器',
        )
        indexFact(api.db, { id: 'f_use_pnpm', subject: '项目', predicate: 'uses', object: 'pnpm 作为包管理器', seg: '项目 uses pnpm 包管理器' })
      })

      const recall = await ctx.run('recall pnpm')
      t.eq(recall.kind, 'success', `recall: ${recall.text}`)
      t.includes(recall.text, 'pnpm', 'recall text has the fact')
      const lastRecall = JSON.parse(readFileSync(join(workspace, PANEL_DIR, 'last-recall.json'), 'utf8'))
      t.eq(lastRecall.query, 'pnpm', 'last-recall query written')

      const note = await ctx.run('note 生产库只读，禁止直接改表')
      t.eq(note.kind, 'success', `note: ${note.text}`)
      // T9.2/T10.2: `/flywheel note` writes an authored `note` fact (A tier).
      const fact = api.db.get("SELECT * FROM fact WHERE source_kind = 'note' AND object LIKE '%禁止直接改表%'")
      t.ok(fact, 'fact created')
      t.eq(fact.origin, 'authored', 'note fact is authored')
      t.ok(refExists(api.db, fact.source_ref), `source_ref resolves: ${fact.source_ref}`)
      t.includes(readFileSync(join(workspace, PANEL_DIR, 'notes.md'), 'utf8'), '禁止直接改表', 'notes.md line appended')

      const set = await ctx.run('set recall.tool.enabled false')
      t.eq(set.kind, 'success', `set: ${set.text}`)
      t.eq(api.db.get("SELECT value FROM meta WHERE key = 'settings.recall.tool.enabled'")?.value, 'false', 'setting persisted in meta')
      const settingsFile = JSON.parse(readFileSync(join(workspace, PANEL_DIR, 'settings.json'), 'utf8'))
      t.eq(settingsFile.keys['recall.tool.enabled'], false, 'settings.json written for the panel')
      const bad = await ctx.run('set nope 1')
      t.eq(bad.kind, 'error', 'unknown setting rejected')

      const panel = await ctx.run('panel')
      t.eq(panel.kind, 'success', `panel: ${panel.text}`)
      const snapshot = JSON.parse(readFileSync(join(workspace, PANEL_DIR, 'panel.json'), 'utf8'))
      t.eq(typeof snapshot.db.facts, 'number', 'panel db facts')
      t.eq(typeof snapshot.generated_at, 'string', 'panel timestamp is ISO')
      t.eq(typeof snapshot.db.path, 'string', 'panel db path')
      t.eq(snapshot.settings.keys['recall.tool.enabled'], false, 'panel mirrors the toggle')
      t.eq(Array.isArray(snapshot.profile.slots), true, 'panel profile slots')
      t.eq(Array.isArray(snapshot.recent), true, 'panel recent facts')
      t.ok(String(snapshot.generated_at).length > 10, 'panel timestamp')

      const status = await ctx.run('status')
      t.eq(status.kind, 'success', 'status ok')
      t.includes(status.text, 'facts=', 'status shows counts')
      const help = await ctx.run('help')
      t.eq(help.kind, 'success', 'help ok')
      t.includes(help.text, '/flywheel recall', 'help lists recall')
      const unknown = await ctx.run('wat')
      t.eq(unknown.kind, 'error', 'unknown verb rejected')
      t.includes(unknown.text, '未知子命令', 'actionable error')
      api.db.close()
    })

    await t.test('capture hook never throws and stores events through the plugin', async () => {
      const dir = t.tmp('wiring-capture')
      process.env.DSH_HOME = dir
      const workspace = join(dir, 'ws')
      const ctx = stubCtx({ cwd: workspace, workspace })
      const api = apply(ctx, { root: join(dir, 'data') })
      const events = [turnStart(1, 1), userMessage('项目 alpha 使用 pnpm', 2), turnEnd(3, { kind: 'completed' }, 1)]
      for (const event of events) await ctx.fire('session/event', { session: session(), event })
      await api.capture.flush()
      t.eq(api.db.get('SELECT COUNT(*) AS n FROM raw_event_ref').n, 3, 'pointers stored')
      t.eq(api.db.get('SELECT COUNT(*) AS n FROM utterance').n, 1, 'one utterance')
      // A throwing event object must be swallowed by the handler.
      await ctx.fire('session/event', { session: session(), event: null })
      await ctx.fire('session/event', { session: undefined, event: { type: 'user/message', seq: 0, data: {} } })
      t.ok(true, 'malformed events swallowed')
      api.db.close()
      if (originalHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = originalHome
    })
  },
}
