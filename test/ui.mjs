/**
 * T6.1 / T6.2 / T6.5 / T9.4 / T10.7 / WP6 / M5 evidence — headless, no browser.
 *
 * The client bundle is not importable as a normal ES module (it calls
 * `window.__ModuleLoader__.load`, exactly like the shipped `dsh-stack`
 * bundle), so this file installs a `window` shim, loads the file with a cache
 * busting query, invokes the captured factory with a small React shim, and
 * asserts on:
 *
 *   - the bundle wrapper / the single Sidebar tab registration,
 *   - the injected-service allowlist and the absence of network / innerHTML,
 *   - `panel.json` v2 (`brief`, `dataset`, `items`) parsing, missing-field
 *     tolerance of the pure helpers exposed on `window.__flywheelClientTest`,
 *   - the seven views (overview/brief/dataset/profile/search/recall/settings),
 *   - the memory actions: exact `/flywheel forget|restore|edit` command
 *     strings, the two-stage confirmation state machine and its cancel path,
 *   - the settings write path (`/flywheel set …` through
 *     `ctx.remote.commands.execute`, then a re-read),
 *   - the `/flywheel recall` → open-tab listener,
 *   - T10.7 Dataset quality: eligible summary fields, the client-side
 *     All/A/B/C/D filter, item quality/role and the Brief quality counts,
 *   - `eval/MANUAL.md` structure (exactly 14 numbered items, 步骤/预期/结果)
 *     and the contract document.
 *
 * No service restart and no model call happen here; the visual pass is the
 * manual checklist (see docs/panel-data.md §7 and eval/MANUAL.md).
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(here, '..')
const CLIENT = join(ROOT, 'plugin', 'client.js')
const DOCS = join(ROOT, 'docs', 'panel-data.md')
const MANUAL = join(ROOT, 'eval', 'MANUAL.md')

const ALLOWED_INJECT = Object.freeze([
  'slots',
  'locale',
  'sidebarRight',
  'sidebarRightTabs',
  'remote',
  // `remote.commands` is required at runtime: the panel executes
  // `/flywheel set|forget|restore|edit` through this slot; without it the
  // proxy throws `cannot get property "remote.commands" without inject`.
  'remote.commands',
  'remote.workspaceFiles',
])

// Shaped after the shipped Host (`plugin/index.js::refreshPanel`): `at` is epoch
// ms, hits carry `date` (not `valid_from`), no `channels`/`snippet`/`ui` flag.
// The client must also tolerate the richer/older shapes, which the individual
// assertions below cover.
const RECALL_FIXTURE = {
  query: '编译 报错',
  hits: [
    {
      id: 'f_2b7',
      kind: 'fact',
      text: '上次编译报错是 node:sqlite 扩展没开',
      trust: 'T1',
      source_ref: 'sess_9a:7',
      date: '2026-11-30',
      score: 0.83,
      tokens: 24,
    },
  ],
  tokens: null,
  latency_ms: 12.4,
  at: Date.parse('2026-11-30T14:39:00.000Z'),
  reason: 'ok',
}

const PANEL_FIXTURE = {
  version: 1,
  generated_at: '2026-11-30T14:40:00.000Z',
  db: {
    path: '~/.dsh/.dsh-flywheel/flywheel.db',
    facts: 42,
    utterances: 120,
    size_bytes: 98304,
    schema: 3,
    paused: false,
    paused_reason: '',
  },
  profile: {
    version: 7,
    tokens: 168,
    max_tokens: 200,
    text: 'constraints: 不要写总结',
    slots: [
      { slot: 'constraints', content: '不要写总结', tokens: 18 },
      { slot: 'goals', content: '完成 M5', tokens: 12 },
      { slot: 'identity', content: '中文用户', tokens: 20 },
      { slot: 'stack', content: 'Node v26 / pnpm', tokens: 30 },
      { slot: 'style', content: '简洁，先给结论', tokens: 28 },
    ],
  },
  recent: [
    {
      id: 'f_9a1',
      text: '用户偏好：Python 用 uv，不用 poetry',
      trust: 'T0',
      source_ref: 'sess_2f3:141',
      valid_from: Date.parse('2026-11-12T08:00:00.000Z'),
      snippet: '……用 uv 就好，别给我装 poetry……',
    },
    {
      id: 'f_2b7',
      text: '上次编译报错是 node:sqlite 扩展没开',
      trust: 'tool',
      source_ref: 'sess_9a:7',
      valid_from: Date.parse('2026-11-20T08:00:00.000Z'),
    },
  ],
  last_recall: RECALL_FIXTURE,
  settings: {
    version: 3,
    updated_at: '2026-11-30T14:39:30.000Z',
    keys: {
      'recall.resident.enabled': true,
      'recall.tool.enabled': true,
      'recall.trigger.enabled': true,
    },
  },
  privacy: {
    path: 'docs/privacy.md',
    note: '默认本地、零上传；/flywheel purge 级联删除',
  },
}

// T9.4: `panel.json` v2 — the two outputs are projected as separate objects and
// `items[]` is the actionable list (origin + status + source). A v1 file keeps
// working (see the tolerance assertions in `checkPanelData`).
const PANEL_V2_FIXTURE = {
  version: 2,
  generated_at: '2026-12-01T00:00:00.000Z',
  db: {
    path: '~/.dsh/.dsh-flywheel/flywheel.db',
    facts: 68,
    utterances: 210,
    size_bytes: 131072,
    schema: 4,
    paused: false,
    paused_reason: '',
  },
  profile: {
    version: 8,
    tokens: 172,
    max_tokens: 200,
    text: 'constraints: 不要写总结',
    slots: [
      { slot: 'constraints', content: '不要写总结', tokens: 18 },
      { slot: 'goals', content: '完成 T9', tokens: 12 },
      { slot: 'identity', content: '中文用户', tokens: 20 },
      { slot: 'stack', content: 'Node v26 / pnpm', tokens: 34 },
      { slot: 'style', content: '简洁，先给结论', tokens: 88 },
    ],
  },
  recent: [
    {
      id: 'f_9a1',
      text: '用户偏好：Python 用 uv，不用 poetry',
      trust: 'T0',
      source_ref: 'sess_2f3:141',
      valid_from: Date.parse('2026-11-12T08:00:00.000Z'),
      quality: 'A',
      role: 'user',
    },
  ],
  brief: {
    hash: '0123456789abcdef0123456789abcdef',
    tokens: 900,
    generated_at: '2026-12-01T00:00:00.000Z',
    sections: [
      { title: '禁项', lines: 1 },
      { title: '名片', lines: 2 },
      { title: '操作手册', lines: 3 },
      { title: '项目状态', lines: 2 },
      { title: '来源与日期', lines: 4 },
    ],
    counts: {
      authored: 2,
      authored_ab: 2,
      observed: 66,
      excluded_observed: 66,
      excluded_low_confidence: 0,
      excluded_inactive: 0,
      excluded_quality: 3,
      by_quality: { A: 1, B: 1 },
    },
    headings: 0,
    markdown: '# 交接包 Brief（authored）\n\n## 禁项\n- 不要写总结（来源 f:notes.md#L1 · 2026-11-30）\n\n## 名片\n- 中文用户（来源 f:notes.md#L3 · 2026-11-30）\n',
  },
  dataset: {
    candidates: 120,
    rows: 68,
    eligible: 68,
    by_origin: { authored: 2, observed: 66 },
    by_origin_all: { authored: 2, observed: 66 },
    by_quality: { A: 40, B: 28, C: 4, D: 2 },
    by_role: { tool: 18, user: 50 },
    authored_ratio: 0.029,
    low_quality_count: 6,
    avg_len: 18.4,
    heading_ratio: 0.029,
    train: 53,
    val: 15,
    generated_at: '2026-12-01T00:00:00.000Z',
    origin_note: 'authored 2 / observed 66；Brief 只取 quality A/B 且 authored，Dataset 默认只导出 quality A/B。',
    quality_note: 'low_quality_count = C（索引标题）+ D（垃圾），可检索但默认不进 Brief/Dataset。',
  },
  items: [
    {
      id: 'f_a',
      text: '统一用 uv 管理 Python 依赖',
      origin: 'authored',
      quality: 'A',
      role: 'user',
      status: 'active',
      source_ref: 'f:notes.md#L3',
      valid_from: Date.parse('2026-11-01T08:00:00.000Z'),
    },
    {
      id: 'f_b',
      text: '上次编译报错是 node:sqlite 扩展没开',
      origin: 'observed',
      quality: 'B',
      role: 'tool',
      status: 'retracted',
      source_ref: 'sess_9a:7',
      valid_from: Date.parse('2026-11-20T08:00:00.000Z'),
    },
    {
      id: 'f_c',
      text: '旧投影没有 origin/status 字段的条目',
      source_ref: '',
      valid_from: '2026-11-30',
    },
  ],
  settings: {
    version: 3,
    updated_at: '2026-12-01T00:00:00.000Z',
    keys: {
      'recall.resident.enabled': true,
      'recall.tool.enabled': true,
      'recall.trigger.enabled': false,
    },
  },
  privacy: {
    path: 'docs/privacy.md',
    note: '默认本地、零上传；/flywheel purge 级联删除',
  },
  last_recall: RECALL_FIXTURE,
}

const SETTINGS_FIXTURE = {
  version: 4,
  updated_at: '2026-11-30T14:40:10.000Z',
  keys: {
    'recall.resident.enabled': true,
    'recall.tool.enabled': false,
    'recall.trigger.enabled': true,
  },
}

// --- bundle loading ---------------------------------------------------------

let bundle

function reactShim() {
  return {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children }
    },
    useCallback: (fn) => fn,
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useRef: (value) => ({ current: value }),
    useState: (value) => [typeof value === 'function' ? value() : value, () => {}],
  }
}

async function loadBundle() {
  if (bundle !== undefined) return bundle
  const win = {
    __FLYWHEEL_CLIENT_TEST__: true,
    __ModuleLoader__: {
      load(definition) {
        win.__definition = definition
      },
    },
  }
  const previous = globalThis.window
  globalThis.window = win
  let module
  try {
    // A unique query string keeps repeated runs in one process from reusing an
    // older module instance (Node caches by URL).
    await import(`${pathToFileURL(CLIENT).href}?ui=${Date.now()}`)
    if (win.__definition === undefined) throw new Error('client.js did not call window.__ModuleLoader__.load')
    const react = reactShim()
    const requireShim = (specifier) => {
      if (specifier === 'react') return react
      throw new Error(`client.js required an unexpected module: ${specifier}`)
    }
    // The factory body reads `window.__FLYWHEEL_CLIENT_TEST__`, so the shim must
    // still be installed here (not only during the import).
    module = win.__definition.factory(requireShim)
  } finally {
    if (previous === undefined) delete globalThis.window
    else globalThis.window = previous
  }
  bundle = {
    win,
    definition: win.__definition,
    module,
    api: win.__flywheelClientTest,
    source: readFileSync(CLIENT, 'utf8'),
  }
  return bundle
}

// --- fixtures and ctx shims -------------------------------------------------

function writeJson(dir, relative, value) {
  const file = join(dir, relative)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
  return file
}

function makeRemote(dir) {
  return {
    workspaceFiles: {
      async readBytes(sessionId, path) {
        const clean = String(path).replace(/^\/+/, '')
        try {
          const bytes = readFileSync(join(dir, clean))
          return { ok: true, value: { data: new Uint8Array(bytes) } }
        } catch (error) {
          if (error?.code === 'ENOENT') {
            return { ok: false, error: { code: 'workspace-file/not-found', message: `not found: ${path}` } }
          }
          throw error
        }
      },
      async stat(sessionId, path) {
        const clean = String(path).replace(/^\/+/, '')
        if (existsSync(join(dir, clean))) {
          return { ok: true, value: { path: clean, size: 1, mtimeMs: 0, kind: 'file' } }
        }
        return { ok: false, error: { code: 'workspace-file/not-found', message: `not found: ${path}` } }
      },
    },
  }
}

function makeCtx() {
  const calls = { tabs: [], slots: [], effects: [], listeners: [], locales: [], opens: [] }
  const ctx = {
    effect(fn) {
      const disposer = fn()
      calls.effects.push(disposer)
      return () => {}
    },
    on(event, handler) {
      calls.listeners.push({ event, handler })
      return () => {}
    },
    locale: {
      register(ns, dictionaries) {
        calls.locales.push({ ns, dictionaries })
        return () => {}
      },
      bind() {
        return (key) => String(key)
      },
    },
    sidebarRightTabs: {
      register(definition) {
        calls.tabs.push(definition)
        return () => {}
      },
    },
    sidebarRight: {
      openTabIn(...args) {
        calls.opens.push(args)
      },
    },
    slots: {
      inject(name, fn) {
        return fn()
      },
      register(definition, body) {
        calls.slots.push({ definition, body })
        return () => {}
      },
    },
    remote: makeRemote(join(ROOT, '.flywheel-test', 'ui', 'missing')),
    logger: { warn() {} },
  }
  return { ctx, calls }
}

function waitFor(predicate, timeoutMs = 500) {
  const started = Date.now()
  return new Promise((resolvePromise, reject) => {
    const tick = () => {
      try {
        if (predicate()) return resolvePromise(true)
        if (Date.now() - started > timeoutMs) {
          return reject(new Error('condition not met before timeout'))
        }
        setTimeout(tick, 10)
      } catch (error) {
        reject(error)
      }
    }
    tick()
  })
}

function parseManualTable(text) {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((line) => /^\|\s*#\s*\|/.test(line))
  if (start < 0) return { header: '', rows: [] }
  const header = lines[start]
  const rows = []
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (!line.trim().startsWith('|')) break
    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim())
    if (cells.length === 0 || cells.every((cell) => /^:?-{2,}:?$/.test(cell) || cell.length === 0)) continue
    if (!/^\d+$/.test(cells[0])) continue
    rows.push(cells)
  }
  return { header, rows }
}

// --- group A: bundle + registration -----------------------------------------

async function checkBundle(t) {
  await t.test('bundle: module wrapper, single Sidebar tab, inject allowlist, security scan', async () => {
  const check = spawnSync(process.execPath, ['--check', CLIENT], { encoding: 'utf8' })
  t.eq(check.status, 0, `node --check client.js failed: ${check.stderr?.split('\n').slice(0, 3).join(' ')}`)

  const loaded = await loadBundle()
  t.eq(loaded.definition.id, '@local/dsh-flywheel', 'module id')
  t.eq(typeof loaded.definition.factory, 'function', 'factory is a function')
  t.ok(Object.keys(loaded.definition).length === 2, 'definition carries only id + factory')
  t.ok(/window\.__ModuleLoader__\.load\(\{/.test(loaded.source), 'module wrapper present')

  const { ctx, calls } = makeCtx()
  loaded.module.apply(ctx)

  t.eq(calls.tabs.length, 1, 'registers exactly one right-Sidebar tab')
  const tab = calls.tabs[0]
  t.eq(tab.id, '@local/dsh-flywheel', 'tab id')
  t.eq(tab.kind, 'flywheel-memory', 'tab kind')
  t.eq(tab.keepMounted, true, 'keepMounted')
  t.eq(typeof tab.title, 'function', 'title thunk')
  t.eq(tab.title('s1'), 'title', 'title resolves through locale')
  t.eq(Array.isArray(tab.guide) && tab.guide.length, 1, 'one guide card')
  t.eq(tab.guide[0].order, 10, 'guide order')
  t.eq(typeof tab.guide[0].description, 'function', 'guide description thunk')

  t.eq(calls.slots.length, 1, 'registers exactly one tab body')
  const slot = calls.slots[0]
  t.eq(slot.definition.name, 'sidebar.right.pane.tab', 'slot name')
  t.eq(slot.definition.key, '@local/dsh-flywheel', 'slot key')
  t.eq(slot.definition.locale, 'dshFlywheel', 'slot locale namespace')
  t.eq(typeof slot.body, 'function', 'slot body is a component')
  const injected = slot.definition.inject('s1')
  t.eq(typeof injected.readData, 'function', 'inject exposes readData')
  t.eq(typeof injected.setSetting, 'function', 'inject exposes setSetting')
  t.eq(typeof injected.runAction, 'function', 'inject exposes runAction (T9.4)')

  t.eq(calls.listeners.length, 1, 'one command listener')
  t.eq(calls.listeners[0].event, 'command/executed', 'listens to command/executed')

  t.eq(calls.locales.length, 1, 'one locale registration')
  t.eq(calls.locales[0].ns, 'dshFlywheel', 'locale namespace')
  t.ok(calls.locales[0].dictionaries.zh !== undefined && calls.locales[0].dictionaries.en !== undefined, 'zh + en dictionaries')

  const inject = loaded.module.inject
  t.eq(JSON.stringify([...inject].sort()), JSON.stringify([...ALLOWED_INJECT].sort()), 'inject allowlist')
  for (const service of inject) {
    t.ok(ALLOWED_INJECT.includes(service), `service ${service} is allowed`)
  }

  const source = loaded.source
  t.ok(/window\.__ModuleLoader__\.load\(\{/.test(source), 'wrapper')
  t.eq((source.match(/sidebarRightTabs\.register\(/g) ?? []).length, 1, 'one tab registration in source')
  t.eq((source.match(/ctx\.on\('command\/executed'/g) ?? []).length, 1, 'one command listener in source')
  t.ok(!/\bfetch\s*\(/.test(source), 'no fetch(')
  t.ok(!/XMLHttpRequest/.test(source), 'no XMLHttpRequest')
  t.ok(!/https?:\/\//.test(source), 'no http(s) URLs')
  t.ok(!/\bnew\s+WebSocket\b/.test(source), 'no WebSocket')
  t.ok(!/innerHTML\s*=/.test(source), 'no innerHTML assignment')
  t.ok(!/dangerouslySetInnerHTML/.test(source), 'no dangerouslySetInnerHTML')
  t.ok(!/\blocalStorage\b/.test(source), 'no localStorage')
  t.ok(!/\bdocument\./.test(source), 'no direct document access')

  const themeVars = [...source.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((match) => match[1])
  t.ok(themeVars.length > 0, 'uses theme variables')
  for (const variable of new Set(themeVars)) {
    t.ok(/^--dsw-alias-[a-z0-9-]+$/.test(variable), `theme variable ${variable} is an alias token`)
  }

  // T9.4 rendering surface: the brief is plain pre-wrap text (never HTML) and
  // the three action commands exist as literal strings.
  t.includes(source, 'brief.markdown', 'renders panel.brief.markdown')
  t.includes(source, "whiteSpace: 'pre-wrap'", 'brief/detail use pre-wrap')
  t.includes(source, '/flywheel forget ', 'forget command literal')
  t.includes(source, '/flywheel restore ', 'restore command literal')
  t.includes(source, '/flywheel edit ', 'edit command literal')
  t.includes(source, 'confirmPromptKey', 'two-stage confirmation is wired')
  t.ok(!/markdownToHtml|marked\s*\(/.test(source), 'no markdown-to-HTML path (pre-wrap only)')

  const api = loaded.api
  t.ok(api !== undefined, '__flywheelClientTest exported in test mode')
  t.eq(api.DATA_PATH, '.dsh-flywheel/panel.json', 'panel path constant')
  t.eq(api.RECALL_PATH, '.dsh-flywheel/last-recall.json', 'recall path constant')
  t.eq(api.SETTINGS_PATH, '.dsh-flywheel/settings.json', 'settings path constant')
  t.eq(JSON.stringify(api.VIEWS), JSON.stringify([
    'overview', 'brief', 'dataset', 'profile', 'search', 'recall', 'settings',
  ]), 'seven views (brief + dataset added by T9.4)')

  const zhKeys = Object.keys(api.I18N.zh).sort()
  const enKeys = Object.keys(api.I18N.en).sort()
  t.eq(JSON.stringify(zhKeys), JSON.stringify(enKeys), 'zh/en dictionaries have identical keys')
  for (const view of api.VIEWS) {
    const key = `view${view.charAt(0).toUpperCase()}${view.slice(1)}`
    t.ok(api.I18N.zh[key] !== undefined && api.I18N.en[key] !== undefined, `i18n key for view ${view}`)
  }
  })
}

// --- group B: panel / recall parsing ----------------------------------------

async function checkPanelData(t) {
  await t.test('panel contract: parsing, missing-field tolerance, search model, readData', async () => {
  const api = (await loadBundle()).api
  const panel = api.normalizePanel(PANEL_FIXTURE)

  t.eq(panel.db.facts, 42, 'db.facts')
  t.eq(panel.db.utterances, 120, 'db.utterances')
  t.eq(panel.db.size_bytes, 98304, 'db.size_bytes')
  t.eq(panel.db.paused, false, 'db.paused')
  t.eq(panel.profile.slots.length, 5, 'five profile slots')
  t.eq(panel.profile.slots[1].budget, 30, 'slot budget preserved')
  t.eq(panel.profile.tokens, 168, 'profile tokens')
  t.eq(panel.profile.max_tokens, 200, 'profile max tokens')
  t.eq(panel.profile.version, 7, 'profile version')
  t.eq(panel.recent.length, 2, 'recent items')
  t.eq(panel.recent[0].trust, 'T0', 'trust tier T0')
  t.eq(panel.recent[1].trust, 'T1', 'trust alias tool -> T1')
  t.eq(panel.recent[0].source_ref, 'sess_2f3:141', 'source_ref')
  t.eq(api.formatDate(panel.recent[0].valid_from), '2026-11-12', 'valid_from date')
  t.eq(api.formatDate(panel.recent[1].valid_from), '2026-11-20', 'epoch valid_from')
  t.eq(panel.privacy.path, 'docs/privacy.md', 'privacy path')
  t.eq(panel.settings.keys['recall.tool.enabled'], true, 'panel settings keys')
  t.eq(panel.last_recall.hits.length, 1, 'embedded last_recall hits')

  const recall = api.normalizeRecall(RECALL_FIXTURE)
  t.eq(recall.ui, '', 'the Host record has no ui flag, tolerated')
  t.eq(recall.query, '编译 报错', 'recall query')
  t.eq(recall.hits.length, 1, 'recall hits')
  t.eq(recall.hits[0].score, 0.83, 'recall score')
  t.eq(recall.hits[0].tokens, 24, 'recall hit tokens')
  t.eq(recall.hits[0].valid_from, '2026-11-30', 'Host date mapped to valid_from')
  t.eq(JSON.stringify(recall.hits[0].channels), '[]', 'absent channels -> empty list')
  t.eq(recall.tokens, 0, 'null tokens coerced to 0')
  t.eq(recall.latency_ms, 12.4, 'recall latency')
  t.eq(recall.at, '2026-11-30T14:39:00.000Z', 'epoch at normalized to ISO')
  const richRecall = api.normalizeRecall({
    ui: 'panel',
    query: 'x',
    hits: [{ id: 'f_1', text: 't', trust: 'T2', source_ref: 's:1', score: 0.5, tokens: 3, channels: ['A', 'C'] }],
    tokens: 12,
    latency_ms: 3,
    at: '2026-11-30T14:39:00.000Z',
  })
  t.eq(richRecall.ui, 'panel', 'ui flag honoured when present')
  t.eq(JSON.stringify(richRecall.hits[0].channels), JSON.stringify(['A', 'C']), 'channels tolerated when present')

  // Missing / malformed fields must degrade, never throw.
  const empty = api.normalizePanel(undefined)
  t.eq(empty.db.facts, 0, 'missing panel -> facts 0')
  t.eq(empty.profile.max_tokens, 200, 'missing panel -> default 200 budget')
  t.eq(empty.recent.length, 0, 'missing panel -> no recent')
  t.eq(empty.profile.slots.length, 0, 'missing panel -> no slots')
  t.eq(api.normalizePanel(null).db.paused, false, 'null panel is safe')
  const weird = api.normalizePanel({
    db: { facts: 'nope', paused: 'yes' },
    profile: { slots: [{ slot: 'identity' }, {}, 'junk', { slot: '' }] },
    recent: 'nope',
    settings: { keys: { 'recall.tool.enabled': 'false' } },
  })
  t.eq(weird.db.facts, 0, 'string count coerced to 0')
  t.eq(weird.db.paused, false, 'string paused is not true')
  t.eq(weird.profile.slots.length, 1, 'invalid slots dropped')
  t.eq(weird.profile.slots[0].content, '', 'missing slot content')
  t.eq(weird.profile.slots[0].budget, 30, 'missing slot budget falls back to §10.2')
  t.eq(weird.recent.length, 0, 'non-array recent dropped')
  t.eq(weird.settings.keys['recall.tool.enabled'], undefined, 'non-boolean settings value dropped')

  const emptyRecall = api.normalizeRecall(undefined)
  t.eq(emptyRecall.query, '', 'missing recall query')
  t.eq(emptyRecall.hits.length, 0, 'missing recall hits')
  t.eq(emptyRecall.tokens, 0, 'missing recall tokens')
  t.eq(api.normalizeRecall({ hits: 'nope' }).hits.length, 0, 'non-array hits dropped')
  t.eq(api.normalizeRecall({ ui: 'weird' }).ui, '', 'unknown ui flag ignored')

  // settings model: settings.json wins over panel.json.settings.
  t.eq(api.settingsModel(panel, api.normalizeSettings(SETTINGS_FIXTURE)).tool, false, 'settings.json wins')
  t.eq(api.settingsModel(panel, api.normalizeSettings(undefined)).tool, true, 'panel fallback')
  t.eq(api.settingsModel(api.normalizePanel(undefined), api.normalizeSettings(undefined)).resident, true, 'default true')

  // Search model: local filter, multi-term AND, Host-recall branch.
  const uv = api.searchModel(panel, recall, 'uv')
  t.eq(uv.mode, 'filter', 'local filter mode')
  t.eq(uv.items.length, 1, 'filters by term')
  t.eq(uv.items[0].id, 'f_9a1', 'matched fact id')
  t.eq(api.searchModel(panel, recall, 'uv node:sqlite').items.length, 0, 'multi-term AND')
  t.eq(api.searchModel(panel, recall, 'sess_9a').items.length, 1, 'matches source_ref')
  t.eq(api.searchModel(panel, recall, '  ').items.length, 2, 'empty query shows all recent')
  const hostScored = api.searchModel(panel, recall, '编译 报错')
  t.eq(hostScored.mode, 'recall', 'Host recall branch when query matches')
  t.eq(hostScored.items[0].score, 0.83, 'Host recall keeps score')
  t.eq(api.searchModel(panel, recall, 'zzzz-不存在').items.length, 0, 'no-result state')

  // Freshness guard for opening the panel.
  const now = Date.parse('2026-11-30T14:39:05.000Z')
  t.eq(api.isFreshRecall(RECALL_FIXTURE, now), true, 'fresh epoch-ms recall opens the panel')
  t.eq(api.isFreshRecall(RECALL_FIXTURE, now + 60_000), false, 'stale recall does not open the panel')
  t.eq(api.isFreshRecall({ query: 'x', at: '2026-11-30T14:39:00.000Z' }, now), true, 'ISO at tolerated')
  t.eq(api.isFreshRecall({ query: 'x' }, now), true, 'missing at is tolerated')
  t.eq(api.isFreshRecall({ query: 'x', at: 'nonsense' }, now), true, 'unparsable at is tolerated')
  t.eq(api.formatBytes(98304), '96.0 KB', 'formatBytes')
  t.eq(api.fileAddress('s1', 'docs/a b.md'), 'dsh-resource://file/session/s1/docs/a%20b.md', 'file address')

  // readData through the injected slot: files, priority, and missing state.
  const dir = t.tmp('panel-files')
  writeJson(dir, api.DATA_PATH, PANEL_FIXTURE)
  writeJson(dir, api.RECALL_PATH, RECALL_FIXTURE)
  writeJson(dir, api.SETTINGS_PATH, SETTINGS_FIXTURE)
  mkdirSync(join(dir, 'docs'), { recursive: true })
  writeFileSync(join(dir, 'docs', 'privacy.md'), '# 隐私\n本地优先。\n')
  const loaded = await loadBundle()
  const { ctx, calls } = makeCtx()
  loaded.module.apply(ctx)
  ctx.remote = makeRemote(dir)
  const injected = calls.slots[0].definition.inject('s1')
  const data = await injected.readData(new AbortController().signal)
  t.eq(data.missing.panel, false, 'panel file found')
  t.eq(data.panel.db.facts, 42, 'panel parsed through readData')
  t.eq(data.recall.hits.length, 1, 'recall parsed through readData')
  t.eq(data.settings.tool, false, 'settings.json priority through readData')
  t.eq(data.privacy_available, true, 'privacy path resolved through stat')

  const emptyDir = t.tmp('panel-missing')
  ctx.remote = makeRemote(emptyDir)
  const missing = await injected.readData(new AbortController().signal)
  t.eq(missing.missing.panel, true, 'missing panel flagged')
  t.eq(missing.missing.recall, true, 'missing recall flagged')
  t.eq(missing.missing.settings, true, 'missing settings flagged')
  t.eq(missing.panel.db.facts, 0, 'missing panel -> empty model')
  t.eq(missing.settings.resident, true, 'missing settings -> documented default')
  t.eq(missing.privacy_available, false, 'missing panel -> no privacy link')

  // A panel whose privacy path does not resolve must not offer a dead link.
  const partialDir = t.tmp('panel-no-privacy')
  writeJson(partialDir, api.DATA_PATH, PANEL_FIXTURE)
  ctx.remote = makeRemote(partialDir)
  const partial = await injected.readData(new AbortController().signal)
  t.eq(partial.privacy_available, false, 'unresolvable privacy path flagged')
  t.eq(partial.missing.panel, false, 'panel still parsed')

  // A v1 panel has no v2 objects: empty models, never a throw (older Host).
  t.eq(panel.brief.markdown, '', 'v1 panel -> empty brief')
  t.eq(panel.brief.sections.length, 0, 'v1 panel -> no brief sections')
  t.eq(panel.dataset.rows, 0, 'v1 panel -> empty dataset')
  t.eq(panel.items.length, 0, 'v1 panel -> no items')
  t.eq(panel.recent[0].origin, 'observed', 'v1 recent item defaults origin=observed')
  t.eq(panel.recent[0].status, 'active', 'v1 recent item defaults status=active')
  t.eq(panel.recent[0].quality, 'C', 'v1 recent item defaults quality=C (Reference)')
  t.eq(panel.recent[0].role, 'unknown', 'v1 recent item defaults role=unknown')

  // v2 panel through the same read path: brief / dataset / items project.
  const v2Dir = t.tmp('panel-v2')
  writeJson(v2Dir, api.DATA_PATH, PANEL_V2_FIXTURE)
  ctx.remote = makeRemote(v2Dir)
  const v2 = await injected.readData(new AbortController().signal)
  t.eq(v2.panel.version, 2, 'panel v2 version parsed')
  t.eq(v2.panel.brief.tokens, 900, 'brief tokens through readData')
  t.eq(v2.panel.brief.sections.length, 5, 'brief sections through readData')
  t.eq(v2.panel.brief.counts.excluded_quality, 3, 'brief excluded_quality through readData')
  t.eq(v2.panel.dataset.rows, 68, 'dataset rows through readData')
  t.eq(v2.panel.dataset.eligible, 68, 'dataset eligible through readData')
  t.eq(v2.panel.dataset.by_origin.authored, 2, 'dataset by_origin.authored')
  t.eq(v2.panel.dataset.by_quality.A, 40, 'dataset by_quality.A through readData')
  t.eq(v2.panel.items.length, 3, 'items through readData')
  t.eq(v2.panel.items[1].status, 'retracted', 'retracted status kept')
  t.eq(v2.panel.items[1].quality, 'B', 'item quality through readData')
  t.eq(v2.panel.items[1].role, 'tool', 'item role through readData')

  // A raw byte payload (no {ok,value} envelope) is tolerated too.
  const rawRemote = {
    workspaceFiles: {
      async readBytes() {
        return { data: new TextEncoder().encode(JSON.stringify({ db: { facts: 3 } })) }
      },
    },
  }
  const raw = await api.readJson({ remote: rawRemote }, 's1', api.DATA_PATH)
  t.eq(raw.db.facts, 3, 'raw byte payload tolerated')
  t.eq(await api.readJson({ remote: emptyDirRemote(emptyDir) }, 's1', api.DATA_PATH), undefined, 'not-found -> undefined')
  })
}

function emptyDirRemote(dir) {
  return makeRemote(dir)
}

// --- group C: settings write path ------------------------------------------

async function checkSettings(t) {
  await t.test('settings: /flywheel set command write path and re-read', async () => {
  const api = (await loadBundle()).api
  t.eq(api.settingLine('resident', false), '/flywheel set recall.resident.enabled false', 'resident command')
  t.eq(api.settingLine('tool', true), '/flywheel set recall.tool.enabled true', 'tool command')
  t.eq(api.settingLine('trigger', false), '/flywheel set recall.trigger.enabled false', 'trigger command')
  t.throws(() => api.settingKeyFor('nope'), 'unknown flywheel setting', 'unknown toggle rejected')

  const dir = t.tmp('settings-write')
  const calls = []
  const settingsPath = join(dir, api.SETTINGS_PATH)
  const remote = {
    ...makeRemote(dir),
    commands: {
      async execute(sessionId, line, attachments, signal) {
        calls.push({ sessionId, line, attachments, signal })
        // Simulate the Host command: persist settings.json, then acknowledge.
        const keys = {
          'recall.resident.enabled': true,
          'recall.tool.enabled': true,
          'recall.trigger.enabled': true,
        }
        const [key, rawValue] = line.replace(/^\/flywheel set\s+/, '').split(/\s+/)
        keys[key] = rawValue === 'true'
        writeJson(dir, api.SETTINGS_PATH, { version: 9, updated_at: '2026-11-30T14:41:00.000Z', keys })
        return { ok: true, value: { commandId: 'c1', result: { kind: 'success', text: 'set' } } }
      },
    },
  }
  const result = await api.applySetting({ remote, sessionId: 's1', key: 'tool', value: false, signal: undefined })
  t.eq(result.line, '/flywheel set recall.tool.enabled false', 'applySetting line')
  t.eq(result.value, false, 'applySetting value')
  t.eq(calls.length, 1, 'one host command executed')
  t.eq(calls[0].sessionId, 's1', 'command addressed to the session')
  t.eq(calls[0].line, '/flywheel set recall.tool.enabled false', 'exact command line')
  t.eq(JSON.stringify(calls[0].attachments), '[]', 'no attachments')
  t.ok(existsSync(settingsPath), 'host shim wrote settings.json')

  // Re-read shows the new value (this is the "persisted" assertion).
  const reread = await api.readData({ remote }, 's1', new AbortController().signal)
  t.eq(reread.settings.tool, false, 're-read shows the toggled value')
  t.eq(reread.missing.settings, false, 'settings file found after toggle')

  // Toggle back.
  await api.applySetting({ remote, sessionId: 's1', key: 'tool', value: true })
  const restored = await api.readData({ remote }, 's1', new AbortController().signal)
  t.eq(restored.settings.tool, true, 'toggle back persists')

  // No commands namespace -> documented "settings unavailable" error.
  try {
    await api.applySetting({ remote: makeRemote(dir), sessionId: 's1', key: 'tool', value: false })
    t.ok(false, 'expected settings_unavailable')
  } catch (error) {
    t.eq(error.code, 'settings_unavailable', 'settings unavailable code')
  }

  // A Host command that settles as kind:"error" must surface its text.
  const failing = {
    commands: {
      async execute() {
        return { ok: true, value: { commandId: 'c2', result: { kind: 'error', text: '未知子命令 "set"' } } }
      },
    },
  }
  try {
    await api.applySetting({ remote: failing, sessionId: 's1', key: 'tool', value: false })
    t.ok(false, 'expected command failure')
  } catch (error) {
    t.includes(String(error.message), '未知子命令', 'command error text surfaced')
  }

  // Remote-level failure.
  const remoteFailure = {
    commands: {
      async execute() {
        return { ok: false, error: { message: 'agent not running' } }
      },
    },
  }
  try {
    await api.applySetting({ remote: remoteFailure, sessionId: 's1', key: 'tool', value: false })
    t.ok(false, 'expected remote failure')
  } catch (error) {
    t.includes(String(error.message), 'agent not running', 'remote failure surfaced')
  }
  })
}

// --- group D: /flywheel recall opens the panel ------------------------------

async function checkOpenFromCommand(t) {
  await t.test('command/executed: /flywheel recall opens the panel with the query', async () => {
  const api = (await loadBundle()).api
  const dir = t.tmp('open-from-command')
  const loaded = await loadBundle()

  const run = async (payload, { name = 'flywheel', result = { kind: 'success' } } = {}) => {
    if (payload === undefined) {
      writeJson(dir, api.RECALL_PATH, { ui: 'none', query: '', hits: [], tokens: 0, latency_ms: 0, at: new Date().toISOString() })
    } else {
      writeJson(dir, api.RECALL_PATH, payload)
    }
    const { ctx, calls } = makeCtx()
    loaded.module.apply(ctx)
    ctx.remote = makeRemote(dir)
    const listener = calls.listeners.find((entry) => entry.event === 'command/executed')
    listener.handler('s1', name, result)
    try {
      await waitFor(() => calls.opens.length > 0, 300)
    } catch {
      /* asserted below */
    }
    return calls.opens
  }

  // The shipped Host writes `at` as epoch ms and no `ui` flag; that must open.
  const fresh = await run({ ...RECALL_FIXTURE, at: Date.now() })
  t.eq(fresh.length, 1, 'fresh recall (Host shape) opens the tab')
  t.eq(fresh[0][0], 's1', 'tab opened for the command session')
  t.eq(fresh[0][1], 'flywheel-memory', 'tab kind')
  t.eq(fresh[0][2].params.q, '编译 报错', 'query filled into the tab params')

  const isoFresh = await run({ ...RECALL_FIXTURE, at: new Date().toISOString() })
  t.eq(isoFresh.length, 1, 'ISO at is also accepted')

  const stale = await run({ ...RECALL_FIXTURE, at: Date.now() - 60_000 })
  t.eq(stale.length, 0, 'stale recall does not open the tab')

  const none = await run({ ...RECALL_FIXTURE, ui: 'none', at: Date.now() })
  t.eq(none.length, 0, 'ui:none suppresses the open')

  const otherCommand = await run({ ...RECALL_FIXTURE, at: Date.now() }, { name: 'stack' })
  t.eq(otherCommand.length, 0, 'other command names are ignored')

  const failed = await run({ ...RECALL_FIXTURE, at: Date.now() }, { result: { kind: 'error', text: 'x' } })
  t.eq(failed.length, 0, 'failed command does not open the tab')

  const empty = await run({ query: '', hits: [], tokens: 0, latency_ms: 0, at: Date.now() })
  t.eq(empty.length, 0, 'empty recall record does not open the tab')

  const noMatch = await run({ query: 'zzzz-不存在', hits: [], tokens: 0, latency_ms: 1, at: Date.now() })
  t.eq(noMatch.length, 1, 'a no-match recall still opens onto the empty state')
  })
}

// --- group D2: T9.4 brief / dataset projections -----------------------------

async function checkBriefDataset(t) {
  await t.test('T9.4 brief/dataset: v2 fields, hash prefix, origin stats, missing-field tolerance', async () => {
  const api = (await loadBundle()).api
  const panel = api.normalizePanel(PANEL_V2_FIXTURE)

  t.eq(panel.brief.hash, '0123456789abcdef0123456789abcdef', 'brief hash')
  t.eq(api.briefHashShort(panel.brief), '0123456789ab', 'hash shown as its first 12 chars')
  t.eq(panel.brief.tokens, 900, 'brief tokens')
  t.eq(panel.brief.generated_at, '2026-12-01T00:00:00.000Z', 'brief generated_at')
  t.eq(panel.brief.sections.length, 5, 'brief sections')
  t.eq(api.briefPresent(panel.brief), true, 'non-empty brief is present')
  t.includes(panel.brief.markdown, '# 交接包 Brief（authored）', 'markdown preserved verbatim')
  t.includes(panel.brief.markdown, '（来源 f:notes.md#L3 · 2026-11-30）', 'source_ref+date line survives')

  t.eq(panel.dataset.rows, 68, 'dataset rows')
  t.eq(JSON.stringify(panel.dataset.by_origin), JSON.stringify({ authored: 2, observed: 66 }), 'dataset by_origin')
  t.eq(api.formatRatio(panel.dataset.authored_ratio), '2.9%', 'authored share formatted')
  t.eq(panel.dataset.train, 53, 'dataset train')
  t.eq(panel.dataset.val, 15, 'dataset val')
  t.includes(panel.dataset.origin_note, 'Brief 只取 quality A/B', 'origin_note explains the split')

  t.eq(panel.items.length, 3, 'items list')
  t.eq(panel.items[0].origin, 'authored', 'authored item')
  t.eq(panel.items[1].origin, 'observed', 'observed item')
  t.eq(panel.items[0].status, 'active', 'active item')
  t.eq(panel.items[1].status, 'retracted', 'retracted item')
  t.eq(panel.items[0].quality, 'A', 'item quality A')
  t.eq(panel.items[1].quality, 'B', 'item quality B')
  t.eq(panel.items[0].role, 'user', 'item role user')
  t.eq(panel.items[1].role, 'tool', 'item role tool')
  t.eq(panel.items[2].origin, 'observed', 'missing origin defaults to observed')
  t.eq(panel.items[2].status, 'active', 'missing status defaults to active')
  t.eq(panel.items[2].quality, 'C', 'missing quality defaults to C (Reference)')
  t.eq(panel.items[2].role, 'unknown', 'missing role defaults to unknown')
  t.eq(panel.items[2].valid_from, '2026-11-30', 'ISO valid_from tolerated on items')

  // normalizeItem carries the two v2 axes and coerces illegal values.
  t.eq(api.normalizeItem({ id: 'x', text: 't' }).origin, 'observed', 'normalizeItem default origin')
  t.eq(api.normalizeItem({ id: 'x', text: 't' }).status, 'active', 'normalizeItem default status')
  const authoredItem = api.normalizeItem({ id: 'x', text: 't', origin: 'authored', status: 'retracted' })
  t.eq(authoredItem.origin, 'authored', 'normalizeItem keeps authored')
  t.eq(authoredItem.status, 'retracted', 'normalizeItem keeps retracted')
  t.eq(api.normalizeOrigin('AUTHORED'), 'authored', 'normalizeOrigin is case-insensitive')
  t.eq(api.normalizeStatus('weird'), 'active', 'normalizeStatus fallback')

  // Missing / malformed v2 fields degrade, never throw.
  const empty = api.normalizePanel(undefined)
  t.eq(empty.brief.markdown, '', 'missing brief -> empty markdown')
  t.eq(empty.brief.tokens, 0, 'missing brief -> 0 tokens')
  t.eq(empty.brief.sections.length, 0, 'missing brief -> no sections')
  t.eq(api.briefPresent(empty.brief), false, 'missing brief is absent')
  t.eq(empty.dataset.rows, 0, 'missing dataset -> 0 rows')
  t.eq(empty.dataset.by_origin.authored, 0, 'missing dataset -> 0 authored')
  t.eq(empty.dataset.authored_ratio, 0, 'missing dataset -> 0 ratio')
  t.eq(api.formatRatio(empty.dataset.authored_ratio), '0.0%', '0 ratio formatted')
  t.eq(empty.items.length, 0, 'missing items -> empty list')

  const weird = api.normalizePanel({
    brief: 'junk',
    dataset: { rows: 'nope', by_origin: 'junk', authored_ratio: 'oops', train: -3, val: {}, origin_note: 42 },
    items: 'junk',
  })
  t.eq(weird.brief.markdown, '', 'non-object brief dropped')
  t.eq(weird.dataset.rows, 0, 'non-numeric rows coerced')
  t.eq(weird.dataset.by_origin.observed, 0, 'non-object by_origin tolerated')
  t.eq(weird.dataset.train, 0, 'negative train coerced')
  t.eq(weird.dataset.val, 0, 'non-numeric val coerced')
  t.eq(weird.dataset.origin_note, '42', 'origin_note stringified')
  t.eq(weird.dataset.authored_ratio, 0, 'unparsable ratio falls back')
  t.eq(weird.items.length, 0, 'non-array items dropped')

  const derived = api.normalizeDataset({ by_origin: { authored: 2, observed: 66 } })
  t.eq(derived.authored_ratio, 2 / 68, 'ratio derived from by_origin when absent')
  t.eq(api.formatRatio(derived.authored_ratio), '2.9%', 'derived ratio formatted')
  t.eq(api.normalizeDataset({ by_origin: { authored: 0, observed: 0 } }).authored_ratio, 0, 'empty corpus -> 0 ratio')
  })
}

// --- group D2b: T10.7 dataset quality summary + filter ----------------------

async function checkQuality(t) {
  await t.test('T10.7 dataset quality: summary fields, quality filter, item quality/role, brief counts', async () => {
  const loaded = await loadBundle()
  const api = loaded.api
  const panel = api.normalizePanel(PANEL_V2_FIXTURE)

  // Registered filter options and tier list (the buttons iterate QUALITY_FILTERS).
  t.eq(JSON.stringify(api.QUALITY_TIERS), JSON.stringify(['A', 'B', 'C', 'D']), 'four quality tiers')
  t.eq(JSON.stringify(api.QUALITY_FILTERS), JSON.stringify(['all', 'A', 'B', 'C', 'D']), 'quality filter options registered')
  t.eq(JSON.stringify(api.ROLES), JSON.stringify(['user', 'assistant', 'tool']), 'three training roles')

  // The Dataset summary reads the new Host fields (eligible, not exported).
  t.eq(panel.dataset.candidates, 120, 'dataset candidates')
  t.eq(panel.dataset.rows, 68, 'dataset rows = eligible')
  t.eq(panel.dataset.eligible, 68, 'dataset eligible')
  t.eq(JSON.stringify(panel.dataset.by_quality), JSON.stringify({ A: 40, B: 28, C: 4, D: 2 }), 'by_quality counts')
  t.eq(panel.dataset.by_role.user, 50, 'by_role.user')
  t.eq(panel.dataset.by_role.tool, 18, 'by_role.tool')
  t.eq(panel.dataset.avg_len, 18.4, 'avg_len kept as a one-decimal number')
  t.eq(api.formatRatio(panel.dataset.heading_ratio), '2.9%', 'heading_ratio rendered as a percent')
  t.eq(panel.dataset.low_quality_count, 6, 'low_quality_count (C+D, Reference only)')
  t.includes(panel.dataset.quality_note, '不进 Brief/Dataset', 'quality_note explains the C/D gate')
  t.eq(JSON.stringify(panel.dataset.by_origin_all), JSON.stringify({ authored: 2, observed: 66 }), 'by_origin_all legacy alias')
  t.eq(api.normalizePanel(undefined).dataset.candidates, 0, 'missing dataset -> 0 candidates')

  // Quality/role coercion matches plugin/src (unknown quality -> C, role -> unknown).
  t.eq(api.normalizeQuality('b'), 'B', 'normalizeQuality is case-insensitive')
  t.eq(api.normalizeQuality('weird'), 'C', 'unknown quality is C (Reference)')
  t.eq(api.normalizeRole('SYSTEM'), 'assistant', 'system maps to assistant')
  t.eq(api.normalizeRole('weird'), 'unknown', 'unknown role stays unknown')
  t.eq(api.normalizeItem({ id: 'x', text: 't' }).quality, 'C', 'normalizeItem default quality C')
  t.eq(api.normalizeItem({ id: 'x', text: 't' }).role, 'unknown', 'normalizeItem default role unknown')
  t.eq(api.normalizeItem({ id: 'x', text: 't', quality: 'a', role: 'assistant' }).quality, 'A', 'normalizeItem keeps quality')
  t.eq(api.normalizeItem({ id: 'x', text: 't', quality: 'a', role: 'assistant' }).role, 'assistant', 'normalizeItem keeps role')

  // The client-side filter: all/empty/unknown show everything, a tier narrows.
  t.eq(api.filterByQuality(panel.items, 'all').length, 3, 'filter all keeps every item')
  t.eq(api.filterByQuality(panel.items, '').length, 3, 'empty filter keeps every item')
  t.eq(api.filterByQuality(panel.items, 'Z').length, 3, 'unknown filter is ignored')
  t.eq(api.filterByQuality(panel.items, 'A').length, 1, 'filter A narrows to one item')
  t.eq(api.filterByQuality(panel.items, 'A')[0].id, 'f_a', 'filter A keeps the A row')
  t.eq(api.filterByQuality(panel.items, 'B').length, 1, 'filter B narrows to one item')
  t.eq(api.filterByQuality(panel.items, 'C').length, 1, 'filter C keeps the default-C row')
  t.eq(api.filterByQuality(panel.items, 'D').length, 0, 'filter D can be empty')
  t.eq(api.filterByQuality('junk', 'A').length, 0, 'non-array items tolerated')

  // Brief view: counts.excluded_quality (C) and the A/B split.
  t.eq(panel.brief.counts.authored_ab, 2, 'brief counts authored_ab')
  t.eq(panel.brief.counts.excluded_quality, 3, 'brief counts excluded_quality (C)')
  t.eq(panel.brief.counts.by_quality.A, 1, 'brief by_quality A')
  t.eq(panel.brief.counts.by_quality.B, 1, 'brief by_quality B')
  t.eq(panel.brief.headings, 0, 'brief headings tolerated')
  t.eq(panel.brief.sections[0].title, '禁项', 'section order is data-driven (禁项 first)')

  // Missing / malformed new fields degrade, never throw.
  const empty = api.normalizePanel(undefined)
  t.eq(empty.dataset.by_quality.A, 0, 'missing dataset -> 0 quality A')
  t.eq(empty.dataset.by_role.user, undefined, 'missing dataset -> no role counts')
  t.eq(empty.dataset.avg_len, 0, 'missing dataset -> 0 avg_len')
  t.eq(empty.dataset.heading_ratio, 0, 'missing dataset -> 0 heading_ratio')
  t.eq(empty.dataset.low_quality_count, 0, 'missing dataset -> 0 low_quality_count')
  t.eq(empty.brief.counts.excluded_quality, 0, 'missing brief -> 0 excluded_quality')
  t.eq(empty.brief.counts.by_quality.A, 0, 'missing brief -> 0 by_quality A')
  const weird = api.normalizePanel({
    dataset: {
      candidates: 'nope', by_quality: 'junk', by_role: 'junk', by_origin_all: 'junk',
      avg_len: 'oops', heading_ratio: 4, low_quality_count: -2, eligible: 'x',
    },
    brief: { counts: 'junk', headings: 'nope' },
  })
  t.eq(weird.dataset.candidates, 0, 'non-numeric candidates coerced')
  t.eq(weird.dataset.by_quality.C, 0, 'non-object by_quality tolerated')
  t.eq(weird.dataset.by_role.user, undefined, 'non-object by_role tolerated')
  t.eq(weird.dataset.avg_len, 0, 'non-numeric avg_len coerced')
  t.eq(weird.dataset.heading_ratio, 1, 'heading_ratio clamped to 0..1')
  t.eq(weird.dataset.low_quality_count, 0, 'negative low_quality_count coerced')
  t.eq(weird.dataset.eligible, 0, 'non-numeric eligible coerced')
  t.eq(weird.brief.counts.excluded_quality, 0, 'non-object counts tolerated')
  t.eq(weird.brief.headings, 0, 'non-numeric headings coerced')
  t.eq(JSON.stringify(weird.dataset.by_origin_all), JSON.stringify({ authored: 0, observed: 0 }), 'junk by_origin_all falls back')

  // The render path actually reads the new fields and registers the buttons.
  for (const needle of [
    'dataset.by_quality',
    'dataset.by_role',
    'dataset.candidates',
    'dataset.avg_len',
    'dataset.heading_ratio',
    'dataset.low_quality_count',
    'dataset.quality_note',
    'QUALITY_FILTERS.map',
    'filterByQuality',
    'qualityFilter',
    'brief.counts.by_quality',
    'brief.counts.excluded_quality',
    't(`qualityTier${tier}`)',
  ]) {
    t.includes(loaded.source, needle, `renders/wires ${needle}`)
  }

  // Both dictionaries carry every new key (the parity check is in group A too).
  const keys = [
    'datasetCandidates',
    'datasetEligibleNote',
    'datasetRoles',
    'qualitySummary',
    'qualityTierA',
    'qualityTierB',
    'qualityTierC',
    'qualityTierD',
    'qualityAvgLen',
    'qualityHeadingRatio',
    'qualityLowCount',
    'qualityLowNote',
    'qualityNoteFallback',
    'qualityFilterLabel',
    'qualityFilterAll',
    'qualityFilterEmpty',
    'itemQuality',
    'itemRole',
    'roleUser',
    'roleAssistant',
    'roleTool',
    'roleUnknown',
    'briefAuthoredAB',
    'briefExcludedQuality',
  ]
  for (const key of keys) {
    t.ok(api.I18N.zh[key] !== undefined && api.I18N.en[key] !== undefined, `i18n key ${key} present in zh + en`)
  }
  t.eq(Object.keys(api.I18N.zh).length, Object.keys(api.I18N.en).length, 'zh/en dictionary sizes match')
  })
}


async function checkActions(t) {
  await t.test('T9.4 memory actions: exact commands, two-stage confirm, cancel, Host channel', async () => {
  const api = (await loadBundle()).api

  t.eq(api.actionCommand('forget', 'f_x'), '/flywheel forget f_x', 'exact forget command')
  t.eq(api.actionCommand('restore', 'f_x'), '/flywheel restore f_x', 'exact restore command')
  t.eq(api.actionCommand('edit', 'f_x', '新文本'), '/flywheel edit f_x 新文本', 'exact edit command')
  t.eq(api.actionCommand('edit', ' f_x ', '  新文本  '), '/flywheel edit f_x 新文本', 'id/text trimmed')
  t.throws(() => api.actionCommand('edit', 'f_x', '   '), 'empty', 'empty edit text rejected')
  t.throws(() => api.actionCommand('explode', 'f_x'), 'unknown flywheel item action', 'unknown action rejected')
  t.throws(() => api.actionCommand('forget', '  '), 'missing flywheel item id', 'missing id rejected')

  // Two-stage state machine: the first click only arms; cancel returns to idle.
  const armed = api.beginConfirm('forget', 'f_x')
  t.eq(armed.stage, 'confirm', 'first click only arms the confirmation')
  t.eq(api.isConfirming(armed, 'forget', 'f_x'), true, 'armed for the same action/id')
  t.eq(api.isConfirming(armed, 'restore', 'f_x'), false, 'a different action is not confirmed')
  t.eq(api.isConfirming(armed, 'forget', 'f_y'), false, 'a different item is not confirmed')
  t.eq(api.confirmPromptKey('forget'), 'confirmForget', 'forget prompt key (确认忘记？)')
  t.eq(api.confirmPromptKey('restore'), 'confirmRestore', 'restore prompt key (确认恢复？)')
  t.eq(api.confirmPromptKey('edit'), 'confirmSave', 'edit prompt key (确认保存？)')
  t.eq(api.isConfirming(api.cancelConfirm(), 'forget', 'f_x'), false, 'cancel drops the armed action')
  t.eq(api.cancelConfirm().stage, 'idle', 'cancel stage is idle')
  t.throws(() => api.beginConfirm('nope', 'f_x'), 'unknown flywheel item action', 'unknown confirm action rejected')
  t.eq(api.isConfirming(undefined, 'forget', 'f_x'), false, 'missing pending state is safe')

  // The Host channel: exactly one commands.execute per action.
  const calls = []
  const remote = {
    commands: {
      async execute(sessionId, line, attachments, signal) {
        calls.push({ sessionId, line, attachments, signal })
        return { ok: true, value: { commandId: 'c9', result: { kind: 'success', text: 'ok' } } }
      },
    },
  }
  const forget = await api.applyItemAction({ remote, sessionId: 's1', action: 'forget', id: 'f_x' })
  t.eq(forget.line, '/flywheel forget f_x', 'applyItemAction forget line')
  await api.applyItemAction({ remote, sessionId: 's1', action: 'restore', id: 'f_x' })
  await api.applyItemAction({ remote, sessionId: 's1', action: 'edit', id: 'f_x', text: '新文本' })
  t.eq(calls.length, 3, 'one host command per action')
  t.eq(calls[0].line, '/flywheel forget f_x', 'forget wire line')
  t.eq(calls[1].line, '/flywheel restore f_x', 'restore wire line')
  t.eq(calls[2].line, '/flywheel edit f_x 新文本', 'edit wire line')
  t.eq(calls[2].sessionId, 's1', 'command addressed to the session')
  t.eq(JSON.stringify(calls[0].attachments), '[]', 'no attachments')

  // Failures surface instead of silently pretending success.
  const rejected = {
    commands: {
      async execute() { return { ok: false, error: { message: 'agent not running' } } },
    },
  }
  try {
    await api.applyItemAction({ remote: rejected, sessionId: 's1', action: 'forget', id: 'f_x' })
    t.ok(false, 'expected action_command_failed')
  } catch (error) {
    t.eq(error.code, 'action_command_failed', 'remote failure code')
    t.includes(String(error.message), 'agent not running', 'remote failure surfaced')
  }
  const hostError = {
    commands: {
      async execute() { return { ok: true, value: { result: { kind: 'error', text: '未知子命令 "forget"' } } } },
    },
  }
  try {
    await api.applyItemAction({ remote: hostError, sessionId: 's1', action: 'forget', id: 'f_x' })
    t.ok(false, 'expected host error')
  } catch (error) {
    t.includes(String(error.message), '未知子命令', 'host error text surfaced')
  }
  try {
    await api.applyItemAction({ remote: {}, sessionId: 's1', action: 'forget', id: 'f_x' })
    t.ok(false, 'expected commands_unavailable')
  } catch (error) {
    t.eq(error.code, 'commands_unavailable', 'missing commands channel -> commands_unavailable')
  }
  })
}

// --- group E: MANUAL.md -----------------------------------------------------

async function checkManual(t) {
  await t.test('MANUAL.md: exactly 14 numbered items with steps, expected results, result column', async () => {
  t.ok(existsSync(MANUAL), 'eval/MANUAL.md exists')
  const text = readFileSync(MANUAL, 'utf8')
  t.includes(text, 'G6', 'mentions the G6 gate')
  t.includes(text, '14/14', 'states the pass rule')
  t.includes(text, '零模型', 'states the zero-model property')

  const { header, rows } = parseManualTable(text)
  t.ok(header.length > 0, 'acceptance table found')
  t.includes(header, '步骤', 'table has a 步骤 column')
  t.includes(header, '预期', 'table has a 预期 column')
  t.includes(header, '结果', 'table has a 结果 column')
  t.eq(rows.length, 14, 'exactly fourteen numbered acceptance items')
  for (let index = 0; index < rows.length; index += 1) {
    t.eq(rows[index][0], String(index + 1), `item ${index + 1} is numbered`)
    t.gte(rows[index].length, 6, `item ${index + 1} has all columns`)
    t.gte(rows[index][2].length, 10, `item ${index + 1} has concrete steps`)
    t.gte(rows[index][3].length, 10, `item ${index + 1} has an expected result`)
    t.eq(rows[index][4], '否', `item ${index + 1} is verifiable without a model call`)
  }

  const required = [
    ['面板打开', rows[0].join(' ')],
    ['搜索', rows[1].join(' ')],
    ['详情', rows[2].join(' ')],
    ['来源', rows[2].join(' ')],
    ['画像', rows[3].join(' ')],
    ['预算', rows[4].join(' ')],
    ['设置', rows[5].join(' ')],
    ['settings.json', rows[5].join(' ')],
    ['recall', rows[6].join(' ')],
    ['无结果', rows[7].join(' ')],
    ['暂停', rows[8].join(' ')],
    ['隐私', rows[9].join(' ')],
    ['Brief', rows[10].join(' ')],
    ['pre-wrap', rows[10].join(' ')],
    ['Dataset', rows[11].join(' ')],
    ['origin', rows[11].join(' ')],
    ['占比', rows[11].join(' ')],
    ['忘记', rows[12].join(' ')],
    ['恢复', rows[12].join(' ')],
    ['确认忘记', rows[12].join(' ')],
    ['编辑', rows[13].join(' ')],
    ['确认保存', rows[13].join(' ')],
    ['/flywheel edit', rows[13].join(' ')],
  ]
  for (const [needle, haystack] of required) {
    t.includes(haystack, needle, `acceptance table covers "${needle}"`)
  }

  t.includes(text, '自动', 'separates automatic coverage')
  t.includes(text, '人工', 'separates manual checks')
  t.includes(text, 'dev:web', 'references the client reload path')
  t.includes(text, '失败排查', 'has a triage section')
  t.includes(text, '两段确认', 'documents the two-stage confirmation')
  })
}

// --- group F: contract document --------------------------------------------

async function checkDocs(t) {
  await t.test('panel-data.md: JSON fields, paths, settings mechanism, 4-step reload', async () => {
  t.ok(existsSync(DOCS), 'docs/panel-data.md exists')
  const text = readFileSync(DOCS, 'utf8')
  const needles = [
    '.dsh-flywheel/panel.json',
    '.dsh-flywheel/last-recall.json',
    '.dsh-flywheel/settings.json',
    'readBytes',
    'workspaceFiles',
    'generated_at',
    'size_bytes',
    'paused_reason',
    'profile.slots',
    'valid_from',
    'last_recall',
    'latency_ms',
    'channels',
    'source_ref',
    'score',
    'trust',
    'ctx.remote.commands.execute',
    '/flywheel set',
    '"version": 2',
    'brief',
    'dataset',
    'by_origin',
    'by_quality',
    'by_role',
    'avg_len',
    'heading_ratio',
    'low_quality_count',
    'quality_note',
    'eligible',
    'authored_ratio',
    'items[].origin',
    'items[].quality',
    'items[].role',
    'items[].status',
    '/flywheel forget',
    '/flywheel restore',
    '/flywheel edit',
    '两段确认',
    '确认忘记',
    'Brief 只取 quality A/B',
    'settings.json',
    'workingDirectory.get',
    'dev:web',
    '已知限制',
  ]
  for (const needle of needles) {
    t.includes(text, needle, `contract documents ${needle}`)
  }
  t.ok(/1\. .*\n2\. .*\n3\. .*\n4\. /s.test(text), 'four-step reload procedure is numbered')
  t.includes(text, 'systemctl --user restart dsh-web.service', 'restart fallback is explicit')
  })
}

// --- group G: cross-checks --------------------------------------------------

async function checkCrossCutting(t) {
  await t.test('cross-check: client paths and keys against the contract document', async () => {
  const loaded = await loadBundle()
  const api = loaded.api
  const docs = readFileSync(DOCS, 'utf8')
  const manual = readFileSync(MANUAL, 'utf8')

  // The paths the client reads are the paths the contract documents.
  t.includes(docs, api.DATA_PATH, 'docs path matches client DATA_PATH')
  t.includes(docs, api.RECALL_PATH, 'docs path matches client RECALL_PATH')
  t.includes(docs, api.SETTINGS_PATH, 'docs path matches client SETTINGS_PATH')

  // The three documented setting keys match the client mapping.
  for (const key of Object.values(api.SETTING_KEYS)) {
    t.includes(docs, key, `docs document setting key ${key}`)
    t.includes(loaded.source, `${key}`, `client uses setting key ${key}`)
  }

  // Seven views are wired to both locales and described in the manual.
  for (const view of api.VIEWS) {
    const key = `view${view.charAt(0).toUpperCase()}${view.slice(1)}`
    t.ok(api.I18N.zh[key].length > 0 && api.I18N.en[key].length > 0, `view ${view} localized`)
  }
  for (const label of ['概览', '交接包', '训练集', '画像', '检索', '最近召回', '设置']) {
    t.includes(manual, label, `manual mentions the ${label} view`)
  }

  // No workspace write from the client: settings go through the Host command.
  t.ok(/commands\.execute/.test(loaded.source), 'settings use commands.execute')
  t.ok(!/writeFile|writeBytes|workspaceFiles\.write/.test(loaded.source), 'client performs no workspace write')
  t.includes(docs, '只读', 'contract states the Remote is read-only')

  // T9.4 wiring: both outputs render and the item actions are documented exactly.
  for (const needle of ['brief.markdown', 'dataset.by_origin.authored', 'items.map', 'actionCommand', 'confirmPromptKey', 'runAction']) {
    t.includes(loaded.source, needle, `renders/wires ${needle}`)
  }
  for (const needle of ['/flywheel forget <id>', '/flywheel restore <id>', '/flywheel edit <id>']) {
    t.includes(docs, needle, `contract documents ${needle}`)
  }
  t.includes(docs, 'Brief 只取 quality A/B', 'contract separates Brief from Dataset')
  t.includes(docs, 'quality 过滤', 'contract documents the Dataset quality filter')
  t.includes(docs, 'C/D 仅 Reference', 'contract labels C/D as Reference only')
  t.includes(manual, '两段确认', 'manual documents the two-stage confirmation')

  // The views the brief calls out must be actually wired in the rendered body.
  for (const needle of ['profile.max_tokens', 'profile.tokens', 'recall.latency_ms', 'recall.hits', 'db.paused', 'db.paused_reason', 'privacy_available']) {
    t.includes(loaded.source, needle, `renders ${needle}`)
  }
  for (const key of ['searchEmpty', 'recallEmpty', 'profileEmpty', 'emptyPanel', 'privacyOpen', 'privacyBody']) {
    t.ok(loaded.api.I18N.zh[key] !== undefined && loaded.api.I18N.en[key] !== undefined, `i18n key ${key} present`)
  }
  })
}

// --- group H: milestone evidence -------------------------------------------

async function checkMilestone(t) {
  await t.test('M5 + T9.4 artifacts: client, contract, manual and headless suite exist', async () => {
  for (const [label, path] of [
    ['client bundle', CLIENT],
    ['panel contract', DOCS],
    ['manual checklist', MANUAL],
    ['headless suite', join(ROOT, 'test', 'ui.mjs')],
  ]) {
    t.ok(existsSync(path), `${label} exists`)
  }
  const manual = readFileSync(MANUAL, 'utf8')
  t.includes(manual, 'DSH Web', 'manual targets the Web profile')
  t.includes(manual, '14/14', 'manual defines the G6 exit rule')
  const docs = readFileSync(DOCS, 'utf8')
  t.includes(docs, 'Host 侧实现', 'contract names the host-side work')
  t.includes(docs, '实现状态', 'contract reports implementation status')
  })
}

export const suites = {
  't6.1': async (t) => {
    await checkBundle(t)
    await checkPanelData(t)
    await checkOpenFromCommand(t)
  },
  't6.2': async (t) => {
    await checkSettings(t)
  },
  't6.5': async (t) => {
    await checkManual(t)
  },
  't9.4': async (t) => {
    await checkBundle(t)
    await checkPanelData(t)
    await checkBriefDataset(t)
    await checkQuality(t)
    await checkActions(t)
    await checkManual(t)
    await checkDocs(t)
    await checkCrossCutting(t)
  },
  wp6: async (t) => {
    await checkBundle(t)
    await checkPanelData(t)
    await checkBriefDataset(t)
    await checkQuality(t)
    await checkActions(t)
    await checkSettings(t)
    await checkOpenFromCommand(t)
    await checkManual(t)
    await checkDocs(t)
    await checkCrossCutting(t)
  },
  m5: async (t) => {
    await checkBundle(t)
    await checkPanelData(t)
    await checkBriefDataset(t)
    await checkQuality(t)
    await checkActions(t)
    await checkSettings(t)
    await checkOpenFromCommand(t)
    await checkManual(t)
    await checkDocs(t)
    await checkCrossCutting(t)
    await checkMilestone(t)
  },
  // Whole browser-panel contract in one suite (T10.7): `node test/run.mjs ui`.
  ui: async (t) => {
    await checkBundle(t)
    await checkPanelData(t)
    await checkBriefDataset(t)
    await checkQuality(t)
    await checkActions(t)
    await checkSettings(t)
    await checkOpenFromCommand(t)
    await checkManual(t)
    await checkDocs(t)
    await checkCrossCutting(t)
    await checkMilestone(t)
  },
}
