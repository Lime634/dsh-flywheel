/**
 * @local/dsh-flywheel — entry point.
 *
 * Wiring only: config → db → capture hook → commands / tools / resident block.
 * Every heavy module is pure and testable without a Cordis context (§4.1).
 *
 * Failure policy (§14.2): if the database cannot open, the plugin degrades to a
 * no-op and the agent loop is untouched. Capture handlers never throw.
 */

import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalizeConfig, describeConfig } from './src/config.js'
import { openDb } from './src/db.js'
import { createCapture } from './src/capture.js'
import { runDoctor, formatDoctor } from './src/doctor.js'
import { exportJsonl, purgeAll, purgeSession, sessionSummary, backup } from './src/maintenance.js'
import { memoryRecallTool } from './src/inject.js'
import { resident } from './src/inject.js'
import { compile as compileProfile } from './src/profile.js'
import { search as recallSearch } from './src/recall.js'
import { cards as recallCards } from './src/inject.js'
import { decide as abstainDecide } from './src/abstain.js'
import { applyDraft as applyFactDraft } from './src/temporal.js'
import { compileBrief } from './src/brief.js'
import { reviewNote } from './src/review.js'
import { indexFact, unindexFact } from './src/index.js'
import { normalizeSources, syncSources } from './src/sources.js'
// T10.7: the panel's Dataset ledger uses the same classifier/split as the
// exporter (plugin/src/quality.js + dataset-stats.js), never a second rule set.
import { datasetStats } from './src/dataset-stats.js'
import { FlywheelError } from './src/errors.js'

export const name = 'dsh-flywheel'
export const inject = ['commands', 'tools']

/** Resolve the data directory: absolute config wins, relative resolves under DSH_HOME (one DB per home, §1.3). */
export function resolveDataDir(root, { dshHome } = {}) {
  const home = dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return isAbsolute(root) ? root : resolve(home, root)
}

/** Panel files live in the *workspace* so the browser half can read them (§4.1 client). */
export const PANEL_DIR = '.dsh-flywheel'

export function parseArgs(rawInput) {
  const text = String(rawInput ?? '').trim()
  if (text.length === 0) return { verb: 'status', rest: [] }
  const parts = text.split(/\s+/)
  return { verb: parts[0].toLowerCase(), rest: parts.slice(1) }
}

function reply(kind, text) {
  return { kind, text }
}

/** One user-role message for the resident block (`source.form = 'snapshot'`, like dsh-tmux-context). */
export function memoryMessage(text, kind = name) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([{ type: 'text', text }]),
    source: Object.freeze({ kind, form: 'snapshot', sections: [{ name: kind, text }], summary: 'flywheel memory' }),
  })
}

/** Write the panel snapshot the browser half reads (best effort; never throws). */
export function writeLastRecall(cwd, lastRecall, dirName = PANEL_DIR) {
  try {
    const dir = join(cwd, dirName)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const target = join(dir, 'last-recall.json')
    writeFileSync(target, `${JSON.stringify(lastRecall, null, 2)}\n`, 'utf8')
    return target
  } catch {
    return undefined
  }
}

export function writeSettings(cwd, keys, dirName = PANEL_DIR) {
  try {
    const dir = join(cwd, dirName)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const target = join(dir, 'settings.json')
    writeFileSync(target, `${JSON.stringify({ keys, updated_at: new Date().toISOString() }, null, 2)}\n`, 'utf8')
    return target
  } catch {
    return undefined
  }
}

export function writePanel(cwd, panel, dirName = PANEL_DIR) {
  try {
    const dir = join(cwd, dirName)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const target = join(dir, 'panel.json')
    writeFileSync(target, `${JSON.stringify(panel, null, 2)}\n`, 'utf8')
    return target
  } catch {
    return undefined
  }
}

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))

/**
 * The panel links to a privacy document; make sure the link target exists in the
 * workspace (copy the shipped doc once, else write a short inline note).
 */
export function ensurePrivacyDoc(cwd, dirName = PANEL_DIR) {
  try {
    const dir = join(cwd, dirName)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const target = join(dir, 'privacy.md')
    if (existsSync(target)) return target
    const source = resolve(PLUGIN_DIR, '..', 'docs', 'privacy.md')
    if (existsSync(source)) {
      writeFileSync(target, readFileSync(source, 'utf8'), 'utf8')
    } else {
      writeFileSync(target, '# 隐私说明\n\n默认本地存储、零上传；`/flywheel purge --all` 级联删除。\n', 'utf8')
    }
    return target
  } catch {
    return undefined
  }
}

/** Append one manual note line, returning its 1-based line number for provenance. */
function appendNote(cwd, text, dirName = PANEL_DIR) {
  const dir = join(cwd, dirName)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const file = join(dir, 'notes.md')
  const existing = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const lines = existing.length === 0 ? [] : existing.replace(/\n$/, '').split('\n')
  lines.push(`- ${text.replace(/\n/g, ' ')}`)
  writeFileSync(file, `${lines.join('\n')}\n`, 'utf8')
  return { file, line: lines.length }
}

/** Persist the review record next to the panel snapshot (best effort, T9.2). */
export function writeCaptureRecord(cwd, record, dirName = PANEL_DIR) {
  try {
    const dir = join(cwd, dirName)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const payload = { ...record, at: new Date().toISOString() }
    writeFileSync(join(dir, 'last-capture.json'), `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    writeFileSync(join(dir, 'captures.jsonl'), `${JSON.stringify(payload)}\n`, { encoding: 'utf8', flag: 'a' })
    return join(dir, 'last-capture.json')
  } catch {
    return undefined
  }
}

export function apply(ctx, config = {}) {
  const cfg = normalizeConfig(config)
  const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const dataDir = resolveDataDir(cfg.root, { dshHome })
  const dbPath = join(dataDir, 'flywheel.db')
  const logger = ctx.logger

  let db
  let capture
  try {
    db = openDb(dbPath)
    capture = createCapture({
      db,
      enabled: cfg.capture.enabled,
      batchSize: cfg.capture.batchSize,
      flushMs: cfg.capture.flushMs,
      maxBuffer: cfg.capture.maxBuffer,
      logger,
    })
  } catch (error) {
    logger?.warn?.('flywheel: disabled — database unavailable', error)
    db = undefined
    capture = undefined
  }

  /** Setting keys are config paths, so the panel and the config speak the same language. */
  const SETTING_KEYS = ['recall.resident.enabled', 'recall.tool.enabled', 'recall.trigger.enabled']
  // T9.6 settings migration: resident off is the default for *new and existing*
  // databases alike (§14.6). Persist it once so the panel, `/flywheel set` and
  // the config agree; an explicit later `/flywheel set ... true` still wins.
  if (db !== undefined) {
    try {
      if (db.get("SELECT value FROM meta WHERE key = 'settings.recall.resident.enabled'") === undefined) {
        // Explicit config wins; the shipped default is false.
        db.setMeta('settings.recall.resident.enabled', cfg.recall.resident.enabled === true ? 'true' : 'false')
      }
    } catch {
      /* settings are best effort; the in-memory default is already off */
    }
  }
  const settingOn = (key, fallback) => {
    if (db === undefined) return fallback
    const row = db.get('SELECT value FROM meta WHERE key = ?', `settings.${key}`)
    if (row === undefined) return fallback
    return String(row.value) !== 'false'
  }
  const settingsSnapshot = () => {
    const keys = {}
    for (const key of SETTING_KEYS) {
      const row = db?.get('SELECT value FROM meta WHERE key = ?', `settings.${key}`)
      keys[key] = row === undefined ? true : String(row.value) !== 'false'
    }
    return keys
  }

  /** Panel dir name: the config root basename when relative, else the default. */
  const panelDir = isAbsolute(cfg.root) ? PANEL_DIR : cfg.root.replace(/^\.\//, '')

  const cwdOf = (agent) => {
    try {
      const workingDirectory = ctx.get?.('workingDirectory')
      const cwd = workingDirectory?.get?.(agent?.session)
      if (typeof cwd === 'string' && cwd.length > 0) return cwd
    } catch {
      /* fall through */
    }
    return process.cwd()
  }

  /** The model route for the one explicit `/flywheel note` review call (T9.2). */
  const modelSelectionOf = (invocation) => {
    try {
      const current = invocation?.agent?.model?.current?.()
      if (current?.provider && current?.model) return current
    } catch {
      /* fall through */
    }
    try {
      const fallback = ctx.get?.('agentDefaultModel')?.currentSelection?.()
      if (fallback?.provider && fallback?.model) return fallback
    } catch {
      /* no model route */
    }
    return undefined
  }

  /** Cached profile compile: the resident block must be cheap and stable. */
  let profileCache
  const profileNow = (maxTokens = cfg.recall.resident.maxTokens) => {
    if (db === undefined) return undefined
    const ttl = 5000
    const key = `${maxTokens}`
    if (profileCache !== undefined && profileCache.key === key && Date.now() - profileCache.at < ttl) return profileCache.value
    try {
      const value = compileProfile(db, { maxTokens, now: Date.now() })
      profileCache = { key, value, at: Date.now() }
      return value
    } catch (error) {
      logger?.warn?.('flywheel: profile compile failed', error)
      return undefined
    }
  }

  if (capture !== undefined && typeof ctx.on === 'function') {
    ctx.effect(
      () => ctx.on('session/event', (session, event) => {
        try {
          capture.observe(session, event)
        } catch (error) {
          logger?.warn?.('flywheel: capture handler error (ignored)', error)
        }
      }),
      'flywheel: capture session events',
    )
  }

  // ── resident block (A6: ≤200 tokens, deduped per session, prefix position) ──
  // T9.6: the hook is always installed (cheap) but injects nothing unless
  // `recall.resident.enabled` is on — default off, `/flywheel set ... true` to opt in.
  const injected = new Map()
  if (db !== undefined && typeof ctx.on === 'function') {
    ctx.effect(
      () => ctx.on('agent/pre-step', async ({ agent, step, signal }, next) => {
        const decision = await next()
        try {
          if (decision.kind === 'reject' || signal?.aborted === true) return decision
          if (Number(step) !== 1) return decision
          if (!settingOn('recall.resident.enabled', cfg.recall.resident.enabled === true)) return decision
          const profile = profileNow()
          const block = profile === undefined ? undefined : resident(profile, { maxTokens: cfg.recall.resident.maxTokens })
          if (typeof block !== 'string' || block.trim().length === 0) return decision
          const previous = injected.get(agent.session)
          if (previous?.version === profile.version && previous.block === block) return decision
          injected.set(agent.session, { version: profile.version, block })
          db.run(
            'INSERT INTO recall_log(ts, session_id, query, channel, hits, injected_tokens, used, latency_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            Date.now(), String(agent.session), null, 'resident', null, profile.tokens, null, null,
          )
          return { ...decision, messages: [memoryMessage(block), ...decision.messages] }
        } catch (error) {
          logger?.warn?.('flywheel: resident injection failed (ignored)', error)
          return decision
        }
      }, { prepend: true }),
      'flywheel: resident profile block',
    )
  }

  // ── memory_recall tool (A6: ≤400 tokens, ≤5 cards, abstains) ───────────────
  if (db !== undefined && typeof ctx.tools?.register === 'function' && cfg.recall.tool.enabled !== false) {
    ctx.effect(() => ctx.tools.register({
      ...memoryRecallTool({ db, cfg }),
      async execute(args, exec) {
        if (!settingOn('recall.tool.enabled', cfg.recall.tool.enabled !== false)) {
          return { total: 0, abstained: true, reason: 'disabled', query: String(args?.query ?? ''), items: [], text: '' }
        }
        const started = Date.now()
        const tool = memoryRecallTool({ db, cfg })
        const value = await tool.execute(args, exec)
        try {
          db.run(
            'INSERT INTO recall_log(ts, session_id, query, channel, hits, injected_tokens, used, latency_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            Date.now(), String(exec?.agent?.session ?? 'unknown'), String(args?.query ?? ''), args?.deep === true ? 'deep' : 'fts', JSON.stringify((value.items ?? []).map((item) => item.id)), null, null, Date.now() - started,
          )
          const cwd = cwdOf(exec?.agent)
          refreshPanel(cwd, { lastRecall: { query: String(args?.query ?? ''), hits: value.items ?? [], tokens: null, latency_ms: Date.now() - started, at: Date.now(), reason: value.reason } })
        } catch {
          /* logging must never break recall */
        }
        return value
      },
    }), 'flywheel: memory_recall tool')
  }

  // ── /flywheel command ──────────────────────────────────────────────────────
  const handlers = {
    status() {
      if (db === undefined) return reply('error', 'flywheel: database unavailable (degraded to no-op)')
      const stats = db.stats()
      const utterances = db.get('SELECT COUNT(*) AS n FROM utterance')?.n ?? 0
      const profile = profileNow()
      const lines = [
        `flywheel ${describeConfig(cfg)}`,
        `db ${stats.path} (${(stats.sizeBytes / 1024).toFixed(0)} KB, schema v${stats.userVersion})`,
        `events=${stats.counts.raw_event_ref} observations=${stats.counts.observation} utterances=${utterances} facts=${stats.counts.fact} episodes=${stats.counts.episode}`,
        `profile ${profile === undefined ? 'unavailable' : `${profile.slots.length} slots / ${profile.tokens} tok / v${profile.version}`}`,
        `capture ${JSON.stringify(capture?.stats?.()?.queue ?? {})}`,
      ]
      return reply('success', lines.join('\n'))
    },
    doctor() {
      const report = runDoctor({ dbPath, dataDir, dshHome })
      return reply(report.ok ? 'success' : 'error', formatDoctor(report))
    },
    export(args) {
      if (db === undefined) return reply('error', 'flywheel: database unavailable')
      const target = args[0]
      if (target === undefined) return reply('error', '用法：/flywheel export <path.jsonl>')
      writeFileSync(resolve(target), exportJsonl(db), 'utf8')
      return reply('success', `exported ${db.get('SELECT COUNT(*) AS n FROM fact')?.n ?? 0} facts → ${resolve(target)}`)
    },
    backup(args) {
      if (db === undefined) return reply('error', 'flywheel: database unavailable')
      const target = args[0] ?? join(dataDir, `backup-${Date.now()}.db`)
      return reply('success', `backup → ${backup(db, resolve(target))}`)
    },
    purge(args) {
      if (db === undefined) return reply('error', 'flywheel: database unavailable')
      if (args.includes('--all')) {
        const counts = purgeAll(db)
        return reply('success', `purged all: ${JSON.stringify(counts)}`)
      }
      const index = args.indexOf('--session')
      const sessionId = index >= 0 ? args[index + 1] : args[0]
      if (sessionId === undefined) return reply('error', '用法：/flywheel purge --session <id> | --all')
      const summary = sessionSummary(db, sessionId)
      const counts = purgeSession(db, sessionId)
      return reply('success', `purged session ${sessionId}: ${JSON.stringify(counts)} (was ${JSON.stringify({ refs: summary.refs, facts: summary.facts })})`)
    },
    async recall(args, invocation) {
      if (db === undefined) return reply('error', 'flywheel: database unavailable')
      const query = args.join(' ').trim()
      if (query.length === 0) return reply('error', '用法：/flywheel recall <query>')
      const started = Date.now()
      const hits = recallSearch(db, query, { k: 5, maxTokens: cfg.recall.tool.maxTokens, now: Date.now() })
      const decision = abstainDecide(hits, { qhat: cfg.recall.abstain.qhat, margin: cfg.recall.abstain.margin })
      const evidence = decision.reason === 'ok' || decision.reason === 'ambiguous' ? decision.hits : []
      const cwd = cwdOf(invocation?.agent)
      const items = evidence.map((hit) => ({
        id: hit.id,
        kind: hit.kind,
        text: hit.text,
        trust: hit.trust,
        source_ref: hit.sources?.[0]?.ref,
        date: hit.sources?.[0]?.date,
        score: hit.score,
        tokens: hit.tokens,
      }))
      try {
        db.run(
          'INSERT INTO recall_log(ts, session_id, query, channel, hits, injected_tokens, used, latency_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          Date.now(), String(invocation?.agent?.session ?? 'unknown'), query, 'command', JSON.stringify(items.map((item) => item.id)), null, null, Date.now() - started,
        )
      } catch {
        /* logging is best effort */
      }
      refreshPanel(cwd, { lastRecall: { query, hits: items, tokens: null, latency_ms: Date.now() - started, at: Date.now(), reason: decision.reason } })
      if (evidence.length === 0) return reply('success', `没有匹配 "${query}" 的记忆（${decision.reason}）`)
      const budget = cfg.recall.trigger.maxTokens
      const text = recallCards(evidence, { budget, maxCards: 3, now: Date.now() })
      return reply('success', `${decision.reason === 'ambiguous' ? '两条并列证据（冲突，均列出）：' : `命中 ${items.length} 条：`}\n${text}`)
    },
    async note(args, invocation) {
      if (db === undefined) return reply('error', 'flywheel: database unavailable')
      const text = args.join(' ').trim()
      if (text.length === 0) return reply('error', '用法：/flywheel note <一句话经验>')
      const cwd = cwdOf(invocation?.agent)
      // T9.2 — one explicit model call turns the colloquial note into a
      // readable Brief entry. A1 still holds: this is a human-triggered
      // command, never a capture/curate path, and every failure falls back to
      // the original sentence with a warning instead of losing the note.
      const review = await reviewNote(text, {
        enabled: cfg.capture.review.enabled !== false,
        llm: ctx.get?.('llm'),
        selection: modelSelectionOf(invocation),
        research: cfg.capture.review.research === true,
        web: ctx.get?.('web'),
      })
      const finalText = review.reviewed === true ? review.text : text
      const { file, line } = appendNote(cwd, finalText, panelDir)
      const now = Date.now()
      const draft = {
        subject: '手工笔记',
        predicate: 'note',
        object: finalText,
        polarity: 1,
        confidence: 1,
        // Human-written/reviewed → `note` is authored by construction (§1.5,
        // T10.2: notes are the A tier); trust stays T2 via protocol.js.
        source_kind: 'note',
        origin: 'authored',
        source_ref: `f:${file}#L${line}`,
        valid_from: now,
      }
      const result = db.tx(() => applyFactDraft(db, draft, { now }))
      const captureFile = writeCaptureRecord(cwd, {
        original: review.original ?? text,
        corrected: finalText,
        issues: review.issues ?? [],
        sources: review.sources ?? [],
        reviewed: review.reviewed === true,
        researched: review.researched === true,
        warning: review.warning ?? '',
      }, panelDir)
      refreshPanel(cwd)
      const lines = [`note → fact ${result.factId ?? '(none)'} (${result.action}) → ${file}:${line}`]
      if (finalText !== text) {
        lines.push(`原句：${review.original ?? text}`)
        lines.push(`修订：${finalText}`)
      } else {
        lines.push('用词检查：未发现需要改写的歧义')
      }
      for (const issue of review.issues ?? []) lines.push(`问题：${issue}`)
      for (const source of (review.sources ?? []).slice(0, 3)) lines.push(`来源：${source.title} ${source.url}`)
      if (review.warning) lines.push(`注意：${review.warning}`)
      if (captureFile !== undefined) lines.push(`审校记录：${captureFile}`)
      return reply('success', lines.join('\n'))
    },
    brief(args, invocation) {
      if (db === undefined) return reply('error', 'flywheel: database unavailable')
      const cwd = cwdOf(invocation?.agent)
      const now = Date.now()
      const result = compileBrief(db, { now, maxTokens: 2000 })
      const outIndex = args.indexOf('--out')
      const target = outIndex >= 0 && args[outIndex + 1] !== undefined
        ? resolve(cwd, args[outIndex + 1])
        : join(cwd, panelDir, 'BRIEF.md')
      try {
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, result.markdown, 'utf8')
      } catch (error) {
        return reply('error', `brief 写入失败：${error?.message ?? error}`)
      }
      refreshPanel(cwd)
      const counts = result.counts
      return reply('success', [
        `brief → ${target}`,
        `hash ${result.hash} · ${result.tokens} tok / 2000 · quality A/B ${counts.authored_ab} 条 / authored ${counts.authored} 条（C ${counts.excluded_quality} 条留 Reference；observed ${counts.excluded_observed} 条留给 Dataset）`,
        `章节：${result.sections.map((section) => `${section.title} ${Array.isArray(section.lines) ? section.lines.length : Number(section.lines ?? 0)}`).join(' / ')}`,
      ].join('\n'))
    },
    sources(args, invocation) {
      if (db === undefined) return reply('error', 'flywheel: database unavailable')
      const cwd = cwdOf(invocation?.agent)
      const sources = normalizeSources(cfg.sources)
      if (sources.length === 0) return reply('success', '未配置 sources（config.sources: [{name,path,match,kind}]）')
      if (!args.includes('--sync')) {
        return reply('success', sources.map((source) => {
          const signature = db.meta(`sources.${source.name}`) ?? '(未同步)'
          return `${source.name}\t${source.path}\t${source.kind}\t${signature}`
        }).join('\n'))
      }
      const report = syncSources(db, cwd, sources, { now: Date.now() })
      refreshPanel(cwd)
      return reply('success', `sources sync: added=${report.added} kept=${report.kept} retracted=${report.retracted}${report.missing.length > 0 ? ` missing=${report.missing.join(',')}` : ''}`)
    },
    forget(args, invocation) {
      if (db === undefined) return reply('error', 'flywheel: database unavailable')
      const id = args[0]
      if (id === undefined) return reply('error', '用法：/flywheel forget <fact-id>')
      const row = db.get('SELECT id, status FROM fact WHERE id = ?', id)
      if (row === undefined) return reply('error', `未找到 fact ${id}`)
      const now = Date.now()
      db.tx(() => {
        db.run(
          "UPDATE fact SET status = 'retracted', valid_to = ?, retracted_ref = COALESCE(retracted_ref, 'ui:panel') WHERE id = ?",
          now, id,
        )
        unindexFact(db, id)
      })
      refreshPanel(cwdOf(invocation?.agent))
      return reply('success', `已忘记 ${id}（retracted，召回与 Brief 立即排除；/flywheel restore ${id} 可恢复）`)
    },
    restore(args, invocation) {
      if (db === undefined) return reply('error', 'flywheel: database unavailable')
      const id = args[0]
      if (id === undefined) return reply('error', '用法：/flywheel restore <fact-id>')
      const row = db.get('SELECT * FROM fact WHERE id = ?', id)
      if (row === undefined) return reply('error', `未找到 fact ${id}`)
      db.tx(() => {
        db.run("UPDATE fact SET status = 'active', valid_to = NULL, retracted_ref = NULL WHERE id = ?", id)
        indexFact(db, { id, subject: row.subject, predicate: row.predicate, object: row.object, seg: row.seg })
      })
      refreshPanel(cwdOf(invocation?.agent))
      return reply('success', `已恢复 ${id}（active，重新进入召回与 Brief）`)
    },
    edit(args, invocation) {
      if (db === undefined) return reply('error', 'flywheel: database unavailable')
      const id = args[0]
      const text = args.slice(1).join(' ').trim()
      if (id === undefined || text.length === 0) return reply('error', '用法：/flywheel edit <fact-id> <新内容>')
      const row = db.get('SELECT * FROM fact WHERE id = ?', id)
      if (row === undefined) return reply('error', `未找到 fact ${id}`)
      const now = Date.now()
      // Editing is a human act: write a new authored version and close the old
      // one (§5.1), never rewrite the historical row in place.
      const result = db.tx(() => applyFactDraft(db, {
        subject: row.subject,
        predicate: row.predicate,
        object: text,
        polarity: row.polarity,
        confidence: 1,
        source_kind: row.source_kind ?? 'doc',
        origin: 'authored',
        source_ref: row.source_ref,
        valid_from: now,
      }, { now }))
      refreshPanel(cwdOf(invocation?.agent))
      return reply('success', `已编辑 ${id} → 新版本 ${result.factId ?? '(none)'}（${result.action}；旧版本保留为历史）`)
    },
    async set(args, invocation) {
      if (db === undefined) return reply('error', 'flywheel: database unavailable')
      const [key, rawValue] = args
      if (key === undefined) {
        const keys = settingsSnapshot()
        return reply('success', Object.entries(keys).map(([name, on]) => `${name} = ${on}`).join('\n') || '（无运行时覆盖设置）')
      }
      if (!SETTING_KEYS.includes(key)) return reply('error', `未知设置 "${key}"；可用：${SETTING_KEYS.join(' | ')}`)
      if (rawValue === undefined) return reply('error', `用法：/flywheel set ${key} <true|false>`)
      const value = ['true', 'on', '1', 'yes'].includes(String(rawValue).toLowerCase())
        ? 'true'
        : ['false', 'off', '0', 'no'].includes(String(rawValue).toLowerCase())
          ? 'false'
          : undefined
      if (value === undefined) return reply('error', `值必须是 true/false（收到 "${rawValue}"）`)
      db.setMeta(`settings.${key}`, value)
      const cwd = cwdOf(invocation?.agent)
      writeSettings(cwd, settingsSnapshot(), panelDir)
      refreshPanel(cwd)
      return reply('success', `settings.${key} = ${value}（已写入 ${PANEL_DIR}/settings.json）`)
    },
    async curate(args, invocation) {
      if (db === undefined) return reply('error', 'flywheel: database unavailable')
      const { runCuration, state } = await import('./src/curate.js')
      if (args.includes('--state')) return reply('success', JSON.stringify(state(db), null, 2))
      // T9.5: docs sources are refreshed before curation so a changed file is
      // visible through `/flywheel curate` without waiting for a timer.
      let synced
      try {
        synced = syncSources(db, cwdOf(invocation?.agent), normalizeSources(cfg.sources), { now: Date.now() })
      } catch (error) {
        synced = { added: 0, kept: 0, retracted: 0, missing: [`error:${error?.message ?? error}`] }
      }
      const report = runCuration(db, { maxJobs: 2000, now: Date.now() })
      return reply('success', `sources ${JSON.stringify({ added: synced.added, kept: synced.kept, retracted: synced.retracted, missing: synced.missing })}\ncuration ${JSON.stringify(report)}`)
    },
    eval() {
      return reply('success', '评测请在仓库根运行：node scripts/eval.mjs --all --json [--report eval/REPORT.md]')
    },
    panel(args, invocation) {
      if (db === undefined) return reply('error', 'flywheel: database unavailable')
      const cwd = cwdOf(invocation?.agent)
      const target = refreshPanel(cwd)
      return reply('success', `panel → ${target}`)
    },
    help() {
      return reply('success', [
        '/flywheel status                 采集/库/画像状态',
        '/flywheel doctor                 5 项环境自检',
        '/flywheel recall <q>             检索（零模型，走 memory_recall 同一通道）',
        '/flywheel note <text>            手工记一条经验（一次审校 → notes.md + authored fact）',
        '/flywheel brief [--out <path>]   生成交接包 Brief（≤2000 tok，只取 authored）',
        '/flywheel sources [--sync]       列出/同步 docs 索引源（authored）',
        '/flywheel forget <id>            忘记一条记忆（retracted，可 restore）',
        '/flywheel restore <id>           恢复被忘记的记忆',
        '/flywheel edit <id> <text>       以新版本替换一条记忆（旧版本保留）',
        '/flywheel curate [--state]       跑策展管线 / 查看队列状态',
        '/flywheel panel                  刷新右栏面板快照',
        '/flywheel set <key> <true|false>  运行时开关（recall.resident.enabled 等）',
        '/flywheel export <path.jsonl>    导出（含溯源）',
        '/flywheel backup [path]          VACUUM INTO 备份',
        '/flywheel purge --session <id> | --all   级联删除',
      ].join('\n'))
    },
  }

  function refreshPanel(cwd, extra = {}) {
    if (db === undefined) return undefined
    ensurePrivacyDoc(cwd, panelDir)
    if (extra.lastRecall !== undefined) writeLastRecall(cwd, extra.lastRecall, panelDir)
    const stats = db.stats()
    const profile = profileNow() ?? { slots: [], text: '', tokens: 0, version: 0 }
    const paused = String(db.get("SELECT value FROM meta WHERE key = 'curation.paused'")?.value ?? '') === '1'
    // Panel v2 (T9.4): the two outputs get their own projections. `brief` is the
    // compiled handover (authored only); `dataset` is the training-set ledger
    // (both origins, counted separately). The browser never merges the two.
    let brief
    try {
      const compiled = compileBrief(db, { now: Date.now(), maxTokens: 2000 })
      brief = {
        hash: compiled.hash,
        tokens: compiled.tokens,
        generated_at: new Date().toISOString(),
        sections: compiled.sections.map((section) => ({
          title: section.title,
          lines: Array.isArray(section.lines) ? section.lines.length : Number(section.lines ?? 0),
        })),
        counts: compiled.counts,
        markdown: compiled.markdown,
      }
    } catch {
      brief = undefined
    }
    const nowMs = Date.now()
    let dataset
    try {
      const ledger = datasetStats(db, { now: nowMs, seed: 7 })
      dataset = {
        ...ledger,
        // The panel's `rows` is the *eligible* A/B + role user/tool count, not
        // the number of exported rows (dedupe/PII/quota happen at export time).
        rows: ledger.rows,
        origin_note:
          'authored = 人写/审校（Brief 源）；observed = 会话自动提取。三态：Brief 只取 quality A/B 且 authored；Dataset 默认只导出 quality A/B；C/D 留 Reference。',
        quality_note: 'low_quality_count = C（索引标题）+ D（垃圾），可检索但默认不进 Brief/Dataset。',
      }
      // Backwards-compatible field: T9.7 counted both origins over fact rows.
      dataset.by_origin_all = dataset.by_origin
    } catch {
      dataset = {
        rows: 0,
        eligible: 0,
        by_origin: { authored: 0, observed: 0 },
        by_quality: { A: 0, B: 0, C: 0, D: 0 },
        by_role: {},
        authored_ratio: 0,
        train: 0,
        val: 0,
        avg_len: 0,
        heading_ratio: 0,
        low_quality_count: 0,
        candidates: 0,
        generated_at: new Date().toISOString(),
        origin_note: 'dataset statistics unavailable',
      }
    }
    return writePanel(cwd, {
      version: 2,
      generated_at: new Date().toISOString(),
      db: {
        path: stats.path,
        facts: stats.counts.fact,
        utterances: db.get('SELECT COUNT(*) AS n FROM utterance')?.n ?? 0,
        size_bytes: stats.sizeBytes,
        schema: stats.userVersion,
        paused,
        paused_reason: String(db.get("SELECT value FROM meta WHERE key = 'curation.paused_reason'")?.value ?? ''),
      },
      profile: { slots: profile.slots, text: profile.text, tokens: profile.tokens, version: profile.version, max_tokens: cfg.recall.resident.maxTokens },
      recent: db.all(
        `SELECT id, substr(object, 1, 240) AS text, trust, source_kind, origin, quality, role, source_ref, valid_from
           FROM fact WHERE status = 'active' AND valid_to IS NULL
          ORDER BY valid_from DESC LIMIT 20`,
      ),
      brief,
      dataset,
      items: db.all(
        `SELECT id, substr(object, 1, 240) AS text, origin, quality, role, status, source_ref, valid_from
           FROM fact
          WHERE status IN ('active', 'retracted')
          ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, valid_from DESC
          LIMIT 30`,
      ),
      last_recall: extra.lastRecall ?? null,
      settings: { keys: settingsSnapshot() },
      privacy: { path: `${panelDir}/privacy.md`, note: '默认本地、零上传；/flywheel purge 级联删除' },
    }, panelDir)
  }

  if (typeof ctx.commands?.register === 'function') {
    ctx.effect(
      () => ctx.commands.register({
        name: 'flywheel',
        description: '本地记忆飞轮：status | doctor | recall | brief | note | curate | panel | set | forget | restore | edit | export | backup | purge | eval（采集/召回零模型；note 审校 1 次显式调用）',
        input: { hint: 'status | help | recall <q> | brief [--out <path>] | note <text> | sources [--sync] | curate [--state] | panel | set <key> <value> | forget|restore <id> | edit <id> <text> | export <path> | backup [path] | purge --session <id> | --all' },
        handler: async (invocation) => {
          const { verb, rest } = parseArgs(invocation?.rawInput)
          const handler = handlers[verb]
          if (handler === undefined) {
            return reply('error', `未知子命令 "${verb}"。可用：${Object.keys(handlers).join(' | ')}`)
          }
          try {
            return await handler(rest, invocation)
          } catch (error) {
            if (error instanceof FlywheelError) return reply('error', `flywheel ${verb}: ${error.message} (${error.code})`)
            return reply('error', `flywheel ${verb}: ${error?.message ?? error}`)
          }
        },
      }),
      'flywheel: /flywheel command',
    )

    // `/restart` — human-only. The restart is queued through systemd so it does
    // not depend on this process surviving: the manager owns the job.
    ctx.effect(
      () => ctx.commands.register({
        name: 'restart',
        description: '通过 systemd 重启 DSH web 服务（2 秒后执行，零 token）',
        handler: () => {
          try {
            execFileSync(
              'systemd-run',
              [
                '--user',
                '--collect',
                '--unit',
                `dsh-manual-${Date.now()}`,
                '--on-active=2',
                '/bin/systemctl',
                '--user',
                'restart',
                'dsh-web',
              ],
              { timeout: 5000, stdio: 'ignore' },
            )
            return { kind: 'success', text: '2 秒后重启 dsh-web，窗口会掉线再自动回来。' }
          } catch (error) {
            return { kind: 'error', text: `重启失败：${error?.message ?? error}` }
          }
        },
      }),
      'flywheel: /restart command',
    )
  }

  if (typeof ctx.on === 'function') {
    ctx.effect(() => () => {
      try {
        capture?.close?.()
        db?.close?.()
      } catch {
        /* shutdown must not throw */
      }
    }, 'flywheel: shutdown')
  }

  const api = { cfg, dataDir, dbPath, db, capture, handlers, profileNow, refreshPanel }
  // Cordis requires a declared provision before writing `ctx.<name>`; a plain
  // property write throws "cannot set property ... without provide".
  if (typeof ctx.provide === 'function') {
    ctx.provide('flywheel', api)
  } else {
    ctx.flywheel = api
  }
  return api
}
