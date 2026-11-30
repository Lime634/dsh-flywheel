/**
 * dsh-flywheel — right-Sidebar memory panel (WBS T6.1/T6.2).
 *
 * The Host (`plugin/index.js::refreshPanel` / `writeSettings`) projects the
 * local SQLite state into three workspace files:
 *
 *   .dsh-flywheel/panel.json        overview + brief + dataset + profile + recent/items
 *   .dsh-flywheel/last-recall.json  last `/flywheel recall` result (open trigger)
 *   .dsh-flywheel/settings.json     persisted resident/tool/trigger switches
 *
 * `panel.json` v2 (T9.4) adds the two outputs as *separate* projections:
 *
 *   brief     {hash, tokens, generated_at, sections, counts, markdown}  authored, quality A/B
 *   dataset   {rows(eligible), by_origin, by_quality, by_role, avg_len, heading_ratio, …}
 *   items     [{id, text, origin, quality, role, status, source_ref, valid_from}]
 *
 * T10.7 adds the quality summary and a client-side quality filter to the
 * Dataset view (the filter state is React state, never browser storage) and the
 * Brief view now shows `counts.excluded_quality` plus the A/B split. C/D rows
 * stay labelled "Reference": the panel never implies they are exported.
 *
 * Every v2 field is optional; a v1 file degrades to the empty brief/dataset
 * states (the Host may lag the client). Memory item actions (`forget`,
 * `restore`, `edit`) are Host commands — the client never writes a file:
 *
 *   /flywheel forget <id>        active → retracted
 *   /flywheel restore <id>       retracted → active
 *   /flywheel edit <id> <text>   rewrite a fact's object
 *
 * Both actions use a two-step confirmation (first click shows 「确认忘记？」,
 * the second executes) and re-read `panel.json` (`load()`) afterwards.
 *
 * `last-recall.json.at` is epoch ms in the shipped Host; hits carry
 * `date`/`score`/`tokens` (no snippet/channels yet). Both ISO and epoch are
 * accepted here, and `ui: "none"` is honoured if a future Host writes it.
 *
 * This browser half reads those files through the `workspace-files` Remote and
 * filters them locally: typing in the search box costs no Host command, no
 * model call and no extra chat row. `/flywheel recall <query>` makes the Host
 * write `last-recall.json` with `ui: "panel"`; the local `command/executed`
 * listener then opens the tab with that query, like `dsh-stack` does.
 *
 * Settings have no workspace write path on the client (the Remote is
 * read-only), so a toggle dispatches the Host command
 * `/flywheel set <key> <value>` through `ctx.remote.commands.execute` and then
 * re-reads `settings.json` / `panel.json`. The exact contract lives in
 * `docs/panel-data.md`; the pure helpers below are exported on
 * `window.__flywheelClientTest` for the headless suite (`test/ui.mjs`) when
 * `window.__FLYWHEEL_CLIENT_TEST__ === true`.
 *
 * Hard rules kept from dsh-stack: no network, no HTML-string injection, only
 * `var(--dsw-alias-*)` theme variables, `React.createElement` only (this file is
 * served untouched, never compiled), and a single right-Sidebar tab.
 */
window.__ModuleLoader__.load({
  id: 'dsh-flywheel',
  factory(require) {
    const React = require('react')
    const { useCallback, useEffect, useMemo, useRef, useState } = React
    const h = React.createElement

    const TAB_ID = 'dsh-flywheel'
    const TAB_KIND = 'flywheel-memory'
    const DATA_PATH = '.dsh-flywheel/panel.json'
    const RECALL_PATH = '.dsh-flywheel/last-recall.json'
    const SETTINGS_PATH = '.dsh-flywheel/settings.json'
    const NS = 'dshFlywheel'
    const FRESH_MS = 10000
    const VIEWS = Object.freeze([
      'search',
      'dataset',
      'settings',
    ])

    /** Client toggle id → Host setting key (the `/flywheel set` argument). */
    const SETTING_KEYS = Object.freeze({
      resident: 'recall.resident.enabled',
      tool: 'recall.tool.enabled',
      trigger: 'recall.trigger.enabled',
    })

    /** Per-slot token budgets, §10.2 (the Host may send an explicit budget too). */
    const SLOT_BUDGETS = Object.freeze({ constraints: 40, goals: 30, identity: 30, stack: 50, style: 50 })

    /** Quality tiers / roles of the Dataset gate (same values as plugin/src). */
    const QUALITY_TIERS = Object.freeze(['A', 'B', 'C', 'D'])
    const QUALITY_FILTERS = Object.freeze(['all', ...QUALITY_TIERS])
    const ROLES = Object.freeze(['user', 'assistant', 'tool'])

    const zh = {
      title: '记忆飞轮',
      guideDescription: '本地记忆：概览、画像、检索与召回（零模型调用）',
      refresh: '刷新',
      loading: '读取中…',
      failed: '读取失败',
      emptyPanel: '还没有面板数据。运行 /flywheel panel 或 /flywheel recall <词> 生成投影文件。',
      emptyPanelHint: '面板只读本地文件 .dsh-flywheel/panel.json；不会发起模型调用。',
      hint: '本地读取，零模型调用；输入过滤在浏览器内完成。',
      unit: '条',
      on: '开',
      off: '关',
      dbSize: '数据库大小',
      facts: '事实',
      utterances: '话语',
      profileTokens: '画像 token',
      pausedLabel: '采集状态',
      paused: '已暂停',
      active: '运行中',
      pausedReason: '暂停原因',
      generatedAt: '生成时间',
      profileVersion: '画像版本',
      totalTokens: '合计 token',
      slotBudget: '预算',
      viewOverview: '概览',
      viewProfile: '画像',
      viewSearch: '检索与召回',
      viewRecall: '最近召回',
      viewSettings: '设置',
      viewBrief: '交接包',
      viewDataset: '训练集',
      briefTitle: '交接包 Brief',
      briefHash: 'hash',
      briefTokens: 'token',
      briefSections: '章节',
      briefCommand: '/flywheel brief',
      briefHint: '由 /flywheel brief 生成：≤2000 token，只收录 quality A/B 的 authored 事实。',
      briefEmpty: '还没有交接包。运行 /flywheel brief 生成（只收录 quality A/B 的 authored 事实）。',
      briefAuthoredAB: '质量 A/B',
      briefExcludedQuality: 'C 留 Reference',
      datasetTitle: '训练集 Dataset',
      datasetRows: 'eligible 行（A/B + user/tool）',
      datasetCandidates: '候选行数',
      datasetAuthored: 'authored',
      datasetObserved: 'observed',
      datasetRatio: 'authored 占比',
      datasetRoles: '角色分布',
      datasetTrain: 'train',
      datasetVal: 'val',
      datasetEligibleNote: 'eligible = quality A/B 且 role user/tool 且 live；不是导出行数（去重/PII/配额在导出时处理）。',
      datasetItems: '条目',
      loadMore: '加载更多',
      loadAll: '全部',
      datasetItemsEmpty: '没有可展示的条目。',
      datasetEmpty: '还没有训练集投影。运行 /flywheel export 或 /flywheel dataset 生成快照。',
      datasetOriginNote: 'authored 与 observed 分开统计；Brief 只取 quality A/B 且 authored，Dataset 默认只导出 quality A/B。',
      qualitySummary: '可导出质量（A/B）',
      qualityTierA: 'A 笔记',
      qualityTierB: 'B 段落',
      qualityTierC: 'C 索引',
      qualityTierD: 'D 垃圾',
      qualityAvgLen: '平均长度',
      qualityHeadingRatio: '标题占比',
      qualityLowCount: '低质（C+D，仅 Reference）',
      qualityLowNote: 'C/D 仅 Reference：可检索，但默认不进 Brief/Dataset。',
      qualityNoteFallback: '低质条目（C/D）只作检索参考，不进 Brief/Dataset。',
      qualityFilterLabel: '质量过滤',
      qualityFilterAll: '全部',
      qualityFilterEmpty: '当前质量过滤下没有条目。',
      originAuthored: 'authored',
      originObserved: 'observed',
      statusActive: 'active',
      statusRetracted: 'retracted',
      itemOrigin: '来源类型',
      itemStatus: '状态',
      itemQuality: '质量',
      itemRole: '角色',
      roleUser: 'user',
      roleAssistant: 'assistant',
      roleTool: 'tool',
      roleUnknown: 'unknown',
      forget: '忘记',
      restore: '恢复',
      edit: '编辑',
      save: '保存',
      cancel: '取消',
      confirmForget: '确认忘记？',
      confirmRestore: '确认恢复？',
      confirmSave: '确认保存？',
      actionSaving: '执行中…',
      actionFailed: '操作失败',
      actionNoText: '编辑文本不能为空',
      commandsUnavailable: '命令通道不可用：Host 未挂载 commands Remote。',
      actionHint: '忘记/恢复/编辑通过 Host 命令执行（零模型调用），每次操作会在会话里留下一条命令记录。',
      editPlaceholder: '修改后的文本',
      profileEmpty: '画像还没有编译结果（需要先积累高置信度事实）。',
      slotIdentity: '身份',
      slotStack: '技术栈',
      slotStyle: '风格',
      slotConstraints: '约束',
      slotGoals: '目标',
      searchPlaceholder: '在本地事实中搜索…',
      searchCount: '命中 {n} 条',
      searchEmpty: '没有匹配的事实。换个词，或先用 /flywheel recall <词> 检索。',
      searchRecallMode: '来自最近一次召回（Host 打分）',
      sourceLabel: '来源',
      dateLabel: '日期',
      scoreLabel: '分数',
      tokensLabel: 'token',
      channelsLabel: '通道',
      detail: '详情',
      collapse: '收起',
      openSource: '打开原文',
      snippetLabel: '原文片段',
      noSnippet: '没有片段（Host 未投影原文）',
      recallEmpty: '还没有召回记录。在聊天里输入 /flywheel recall <词>。',
      recallQuery: '查询',
      recallAt: '时间',
      recallLatency: '延迟',
      recallTokens: '召回 token',
      settingsTitle: '注入开关',
      settingResident: '常驻画像',
      settingResidentHint: '≤200 token，稳定前缀',
      settingTool: '工具召回',
      settingToolHint: 'memory_recall ≤400 token',
      settingTrigger: '触发卡',
      settingTriggerHint: '≤3 张卡，近因位置',
      saving: '保存中…',
      saved: '已保存',
      saveFailed: '保存失败',
      settingsUnavailable: '设置通道不可用：Host 未挂载 commands Remote，且面板没有写入权限。',
      settingsHostNote: '开关通过 Host 命令 /flywheel set <key> <value> 落盘，随后重读 settings.json；零模型调用，但会在会话里留下一条命令记录。',
      privacyTitle: '隐私说明',
      privacyBody: '本地优先：只读本机会话日志，不联网、不上传、不调用模型；删除会话会级联删除相关记忆。',
      privacyOpen: '打开 docs/privacy.md',
      privacyMissing: '隐私文档不在当前工作区（Host 投影的 docs/privacy.md 无法解析）；以上为内联说明，插件仓库 docs/privacy.md 为原始文档。',
      trustT0: '用户',
      trustT1: '工具',
      trustT2: '文档',
      trustT3: '推断',
      trustQ: '隔离',
    }

    const en = {
      title: 'Flywheel',
      guideDescription: 'Local memory: overview, profile, search and recall (zero model calls)',
      refresh: 'Refresh',
      loading: 'Loading…',
      failed: 'Could not read the panel files',
      emptyPanel: 'No panel data yet. Run /flywheel panel or /flywheel recall <query> to project it.',
      emptyPanelHint: 'The panel only reads the local .dsh-flywheel/panel.json file; it never calls a model.',
      hint: 'Read locally, zero model calls; filtering happens in the browser.',
      unit: 'items',
      on: 'On',
      off: 'Off',
      dbSize: 'DB size',
      facts: 'Facts',
      utterances: 'Utterances',
      profileTokens: 'Profile tokens',
      pausedLabel: 'Capture',
      paused: 'Paused',
      active: 'Running',
      pausedReason: 'Paused reason',
      generatedAt: 'Generated',
      profileVersion: 'Profile version',
      totalTokens: 'Total tokens',
      slotBudget: 'Budget',
      viewOverview: 'Overview',
      viewProfile: 'Profile',
      viewSearch: 'Search',
      viewRecall: 'Last recall',
      viewSettings: 'Settings',
      viewBrief: 'Brief',
      viewDataset: 'Dataset',
      briefTitle: 'Brief',
      briefHash: 'hash',
      briefTokens: 'tokens',
      briefSections: 'Sections',
      briefCommand: '/flywheel brief',
      briefHint: 'Generated by /flywheel brief: ≤2000 tokens, quality A/B authored facts only.',
      briefEmpty: 'No brief yet. Run /flywheel brief (quality A/B authored facts only).',
      briefAuthoredAB: 'Quality A/B',
      briefExcludedQuality: 'C as Reference',
      datasetTitle: 'Dataset',
      datasetRows: 'Eligible rows (A/B + user/tool)',
      datasetCandidates: 'Candidate rows',
      datasetAuthored: 'authored',
      datasetObserved: 'observed',
      datasetRatio: 'authored share',
      datasetRoles: 'Roles',
      datasetTrain: 'train',
      datasetVal: 'val',
      datasetEligibleNote: 'eligible = quality A/B AND role user/tool AND live; not the exported row count (dedupe/PII/quota happen at export time).',
      datasetItems: 'Items',
      loadMore: 'Load more',
      loadAll: 'All',
      datasetItemsEmpty: 'No item to show.',
      datasetEmpty: 'No dataset projection yet. Run /flywheel export or /flywheel dataset to project it.',
      datasetOriginNote: 'authored and observed are counted separately; Brief keeps quality A/B authored only, Dataset exports quality A/B by default.',
      qualitySummary: 'Exportable quality (A/B)',
      qualityTierA: 'A note',
      qualityTierB: 'B paragraph',
      qualityTierC: 'C index',
      qualityTierD: 'D junk',
      qualityAvgLen: 'Avg length',
      qualityHeadingRatio: 'Heading share',
      qualityLowCount: 'Low quality (C+D, Reference only)',
      qualityLowNote: 'C/D are Reference only: searchable, but never enter Brief/Dataset by default.',
      qualityNoteFallback: 'Low-quality rows (C/D) are searchable reference only; they never enter Brief/Dataset.',
      qualityFilterLabel: 'Quality filter',
      qualityFilterAll: 'All',
      qualityFilterEmpty: 'No item matches the current quality filter.',
      originAuthored: 'authored',
      originObserved: 'observed',
      statusActive: 'active',
      statusRetracted: 'retracted',
      itemOrigin: 'Origin',
      itemStatus: 'Status',
      itemQuality: 'Quality',
      itemRole: 'Role',
      roleUser: 'user',
      roleAssistant: 'assistant',
      roleTool: 'tool',
      roleUnknown: 'unknown',
      forget: 'Forget',
      restore: 'Restore',
      edit: 'Edit',
      save: 'Save',
      cancel: 'Cancel',
      confirmForget: 'Confirm forget?',
      confirmRestore: 'Confirm restore?',
      confirmSave: 'Confirm save?',
      actionSaving: 'Running…',
      actionFailed: 'Action failed',
      actionNoText: 'Edit text must not be empty',
      commandsUnavailable: 'Command channel unavailable: the Host mounted no commands Remote.',
      actionHint: 'Forget/restore/edit run through a Host command (zero model calls); each one leaves a command record in the session.',
      editPlaceholder: 'New text',
      profileEmpty: 'No compiled profile yet (needs enough high-confidence facts).',
      slotIdentity: 'Identity',
      slotStack: 'Stack',
      slotStyle: 'Style',
      slotConstraints: 'Constraints',
      slotGoals: 'Goals',
      searchPlaceholder: 'Search local facts…',
      searchCount: '{n} matches',
      searchEmpty: 'No matching fact. Try another word, or run /flywheel recall <query> first.',
      searchRecallMode: 'From the last recall (Host scored)',
      sourceLabel: 'Source',
      dateLabel: 'Date',
      scoreLabel: 'Score',
      tokensLabel: 'tokens',
      channelsLabel: 'Channels',
      detail: 'Details',
      collapse: 'Collapse',
      openSource: 'Open source',
      snippetLabel: 'Original snippet',
      noSnippet: 'No snippet (the Host did not project source text)',
      recallEmpty: 'No recall yet. Type /flywheel recall <query> in the chat.',
      recallQuery: 'Query',
      recallAt: 'At',
      recallLatency: 'Latency',
      recallTokens: 'Recall tokens',
      settingsTitle: 'Injection switches',
      settingResident: 'Resident profile',
      settingResidentHint: '≤200 tokens, stable prefix',
      settingTool: 'Tool recall',
      settingToolHint: 'memory_recall ≤400 tokens',
      settingTrigger: 'Trigger cards',
      settingTriggerHint: '≤3 cards, recency slot',
      saving: 'Saving…',
      saved: 'Saved',
      saveFailed: 'Save failed',
      settingsUnavailable: 'Settings channel unavailable: the Host mounted no commands Remote and the panel has no write access.',
      settingsHostNote: 'A switch is persisted by the Host command /flywheel set <key> <value>, then settings.json is re-read; zero model calls, but one command record appears in the session.',
      privacyTitle: 'Privacy',
      privacyBody: 'Local first: reads this machine\'s session log only; no network, no upload, no model call; deleting a session cascades to its memory.',
      privacyOpen: 'Open docs/privacy.md',
      privacyMissing: 'The privacy document is not in this workspace (the Host projected docs/privacy.md, which does not resolve); the text above is the inline summary, the original lives at docs/privacy.md in the plugin repo.',
      trustT0: 'user',
      trustT1: 'tool',
      trustT2: 'doc',
      trustT3: 'inferred',
      trustQ: 'quarantine',
    }

    const chipBase = {
      appearance: 'none',
      border: '1px solid var(--dsw-alias-border-l3)',
      borderRadius: 6,
      background: 'transparent',
      color: 'var(--dsw-alias-label-secondary)',
      padding: '2px 8px',
      font: 'inherit',
      fontSize: 12,
      cursor: 'pointer',
      lineHeight: 1.6,
    }
    const linkBase = {
      appearance: 'none',
      border: 'none',
      background: 'transparent',
      color: 'var(--dsw-alias-label-secondary)',
      padding: 0,
      font: 'inherit',
      fontSize: 12,
      cursor: 'pointer',
      textDecoration: 'underline',
      textUnderlineOffset: 2,
    }
    const panelStyle = {
      display: 'flex',
      flexDirection: 'column',
      height: '100%',
      minHeight: 0,
      color: 'var(--dsw-alias-label-primary)',
      font: 'inherit',
    }
    const headerStyle = {
      display: 'flex',
      alignItems: 'baseline',
      gap: 8,
      padding: '12px 14px 8px',
      borderBottom: '1px solid var(--dsw-alias-border-l3)',
    }
    const bodyStyle = { flex: 1, minHeight: 0, overflow: 'auto' }
    const sectionStyle = { padding: '10px 14px', borderBottom: '1px solid var(--dsw-alias-border-l3)' }
    const mutedSmall = { color: 'var(--dsw-alias-label-tertiary)', fontSize: 11, lineHeight: 1.6 }

    // --- small pure helpers ----------------------------------------------------

    function isObject(value) {
      return value !== null && typeof value === 'object' && !Array.isArray(value)
    }

    function toInt(value) {
      const number = Number(value)
      if (!Number.isFinite(number)) return 0
      return Math.max(0, Math.floor(number))
    }

    function localDay(ms) {
      const date = new Date(Number(ms) || 0)
      const pad = (value) => String(value).padStart(2, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    }

    function formatDate(value) {
      if (typeof value === 'number' && Number.isFinite(value)) return localDay(value)
      const text = String(value ?? '')
      if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10)
      if (text.length === 0) return ''
      const parsed = Date.parse(text)
      return Number.isFinite(parsed) ? localDay(parsed) : ''
    }

    function formatBytes(value) {
      const bytes = Math.max(0, Math.floor(Number(value) || 0))
      if (bytes < 1024) return `${bytes} B`
      if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
      return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    }

    function fileAddress(sessionId, path) {
      const clean = String(path ?? '').replace(/^\/+/, '')
      const encoded = clean.split('/').map(encodeURIComponent).join('/')
      return `dsh-resource://file/session/${encodeURIComponent(sessionId)}/${encoded}`
    }

    const TIER_ALIAS = Object.freeze({
      T0: 'T0',
      T1: 'T1',
      T2: 'T2',
      T3: 'T3',
      Q: 'Q',
      user: 'T0',
      tool: 'T1',
      doc: 'T2',
      inferred: 'T3',
      quarantine: 'Q',
    })

    function normalizeTier(value) {
      const text = String(value ?? '').trim()
      return TIER_ALIAS[text] ?? 'T3'
    }

    function trustLabel(t, tier) {
      const known = normalizeTier(tier)
      return t(`trust${known}`)
    }

    const ORIGINS = Object.freeze(['authored', 'observed'])
    const STATUSES = Object.freeze(['active', 'retracted'])

    /** Same coercion as the Host (`plugin/src/origin.js`): unknown → observed. */
    function normalizeOrigin(value) {
      return String(value ?? '').trim().toLowerCase() === 'authored' ? 'authored' : 'observed'
    }

    function normalizeStatus(value) {
      return String(value ?? '').trim().toLowerCase() === 'retracted' ? 'retracted' : 'active'
    }

    /** Same coercion as `plugin/src/quality.js`: unknown → C (Reference). */
    function normalizeQuality(value) {
      const text = String(value ?? '').trim().toUpperCase()
      return QUALITY_TIERS.includes(text) ? text : 'C'
    }

    /** Same coercion as `plugin/src/role.js`: unknown → 'unknown' (never exported). */
    function normalizeRole(value) {
      const text = String(value ?? '').trim().toLowerCase()
      if (text === 'user' || text === 'assistant' || text === 'tool') return text
      if (text === 'system') return 'assistant'
      return 'unknown'
    }

    /** Non-negative finite number (floats allowed: `avg_len` keeps one decimal). */
    function toNumber(value) {
      const number = Number(value)
      if (!Number.isFinite(number)) return 0
      return Math.max(0, number)
    }

    function normalizeItem(raw) {
      if (!isObject(raw)) return undefined
      const id = String(raw.id ?? '')
      const text = String(raw.text ?? '')
      if (id.length === 0 && text.length === 0) return undefined
      const score = Number(raw.score)
      const tokens = Number(raw.tokens)
      const line = Number(raw.source_line)
      return {
        id,
        text,
        trust: normalizeTier(raw.trust),
        origin: normalizeOrigin(raw.origin),
        quality: normalizeQuality(raw.quality),
        role: normalizeRole(raw.role),
        status: normalizeStatus(raw.status),
        source_ref: String(raw.source_ref ?? raw.sourceRef ?? ''),
        valid_from: raw.valid_from ?? raw.date ?? '',
        snippet: String(raw.snippet ?? ''),
        score: Number.isFinite(score) ? score : undefined,
        tokens: Number.isFinite(tokens) ? Math.max(0, Math.floor(tokens)) : undefined,
        channels: Array.isArray(raw.channels) ? raw.channels.filter((item) => typeof item === 'string') : [],
        source_path: typeof raw.source_path === 'string' ? raw.source_path : '',
        source_line: Number.isFinite(line) ? Math.floor(line) : undefined,
      }
    }

    function normalizeItems(list) {
      if (!Array.isArray(list)) return []
      const out = []
      for (const entry of list) {
        const item = normalizeItem(entry)
        if (item !== undefined) out.push(item)
      }
      return out
    }

    function normalizeSettings(raw) {
      const source = isObject(raw) ? raw : {}
      const keys = {}
      if (isObject(source.keys)) {
        for (const [key, value] of Object.entries(source.keys)) {
          if (typeof value === 'boolean') keys[key] = value
        }
      }
      return {
        version: toInt(source.version),
        updated_at: typeof source.updated_at === 'string' ? source.updated_at : '',
        keys,
      }
    }

    function normalizeRecall(raw) {
      const source = isObject(raw) ? raw : {}
      let at = ''
      if (typeof source.at === 'string') at = source.at
      else if (typeof source.at === 'number' && Number.isFinite(source.at)) at = new Date(source.at).toISOString()
      const latency = Number(source.latency_ms)
      return {
        ui: source.ui === 'panel' ? 'panel' : source.ui === 'none' ? 'none' : '',
        query: String(source.query ?? ''),
        hits: normalizeItems(source.hits),
        tokens: toInt(source.tokens),
        latency_ms: Number.isFinite(latency) ? latency : undefined,
        at,
      }
    }

    /** `panel.json.brief` (v2): the authored-only handover text. */
    function normalizeBrief(raw) {
      const source = isObject(raw) ? raw : {}
      const countsSource = isObject(source.counts) ? source.counts : {}
      const qualitySource = isObject(countsSource.by_quality) ? countsSource.by_quality : {}
      const sections = []
      if (Array.isArray(source.sections)) {
        for (const entry of source.sections) {
          if (!isObject(entry)) continue
          const title = String(entry.title ?? '').trim()
          if (title.length === 0) continue
          sections.push({ title, lines: toInt(entry.lines) })
        }
      }
      return {
        hash: String(source.hash ?? ''),
        tokens: toInt(source.tokens),
        generated_at: typeof source.generated_at === 'string' ? source.generated_at : '',
        sections,
        headings: toInt(source.headings),
        // T10.7: the quality gate counts compiled by `plugin/src/brief.js`.
        counts: {
          authored: toInt(countsSource.authored),
          authored_ab: toInt(countsSource.authored_ab),
          observed: toInt(countsSource.observed),
          excluded_observed: toInt(countsSource.excluded_observed),
          excluded_low_confidence: toInt(countsSource.excluded_low_confidence),
          excluded_inactive: toInt(countsSource.excluded_inactive),
          excluded_quality: toInt(countsSource.excluded_quality),
          by_quality: { A: toInt(qualitySource.A), B: toInt(qualitySource.B) },
        },
        markdown: String(source.markdown ?? ''),
      }
    }

    /** First 12 hex chars of the brief hash (the full hash stays in the file). */
    function briefHashShort(brief) {
      return String(brief?.hash ?? '').slice(0, 12)
    }

    function briefPresent(brief) {
      if (!isObject(brief)) return false
      if (String(brief.markdown ?? '').trim().length > 0) return true
      return Array.isArray(brief.sections) && brief.sections.length > 0
    }

    /** `panel.json.dataset` (v2): the quality-gated training corpus projection. */
    function normalizeDataset(raw) {
      const source = isObject(raw) ? raw : {}
      const by = isObject(source.by_origin) ? source.by_origin : {}
      const originAllSource = isObject(source.by_origin_all) ? source.by_origin_all : by
      const byRoleSource = isObject(source.by_role) ? source.by_role : {}
      const qualitySource = isObject(source.by_quality) ? source.by_quality : {}
      const authored = toInt(by.authored)
      const observed = toInt(by.observed)
      const declared = Number(source.authored_ratio)
      const fallback = (authored + observed) > 0 ? authored / (authored + observed) : 0
      const rows = toInt(source.rows)
      const byRole = {}
      for (const [role, count] of Object.entries(byRoleSource)) {
        const name = String(role ?? '').trim().toLowerCase()
        if (name.length === 0) continue
        byRole[name] = toInt(count)
      }
      const byQuality = {}
      for (const tier of QUALITY_TIERS) byQuality[tier] = toInt(qualitySource[tier])
      return {
        // `rows`/`eligible` are the quality A/B + role user/tool + live rows:
        // eligible for export, NOT the exported row count (dedupe/PII/quota
        // happen in train/export.mjs), so the panel labels them "eligible".
        candidates: toInt(source.candidates),
        rows,
        eligible: source.eligible === undefined ? rows : toInt(source.eligible),
        by_origin: { authored, observed },
        by_origin_all: { authored: toInt(originAllSource.authored), observed: toInt(originAllSource.observed) },
        by_quality: byQuality,
        by_role: byRole,
        authored_ratio: Number.isFinite(declared) ? Math.max(0, Math.min(1, declared)) : fallback,
        low_quality_count: toInt(source.low_quality_count),
        avg_len: toNumber(source.avg_len),
        heading_ratio: Math.min(1, toNumber(source.heading_ratio)),
        train: toInt(source.train),
        val: toInt(source.val),
        generated_at: typeof source.generated_at === 'string' ? source.generated_at : '',
        origin_note: String(source.origin_note ?? ''),
        quality_note: String(source.quality_note ?? ''),
      }
    }

    function formatRatio(value) {
      const ratio = Number(value)
      const safe = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0
      return `${(safe * 100).toFixed(1)}%`
    }

    function normalizePanel(raw) {
      const source = isObject(raw) ? raw : {}
      const db = isObject(source.db) ? source.db : {}
      const profile = isObject(source.profile) ? source.profile : {}
      const settingsSource = isObject(source.settings) ? source.settings : {}
      const privacy = isObject(source.privacy) ? source.privacy : {}
      const slots = []
      if (Array.isArray(profile.slots)) {
        for (const entry of profile.slots) {
          if (!isObject(entry)) continue
          const slot = String(entry.slot ?? '')
          if (slot.length === 0) continue
          const budget = Number(entry.budget)
          slots.push({
            slot,
            content: String(entry.content ?? ''),
            tokens: toInt(entry.tokens),
            budget: Number.isFinite(budget) ? Math.max(0, Math.floor(budget)) : (SLOT_BUDGETS[slot] ?? 0),
          })
        }
      }
      return {
        version: toInt(source.version),
        generated_at: typeof source.generated_at === 'string' ? source.generated_at : '',
        db: {
          path: typeof db.path === 'string' ? db.path : '',
          facts: toInt(db.facts),
          utterances: toInt(db.utterances),
          size_bytes: toInt(db.size_bytes),
          paused: db.paused === true,
          paused_reason: String(db.paused_reason ?? ''),
        },
        profile: {
          slots,
          text: String(profile.text ?? ''),
          tokens: toInt(profile.tokens),
          version: toInt(profile.version),
          max_tokens: toInt(profile.max_tokens) || 200,
        },
        recent: normalizeItems(source.recent),
        brief: normalizeBrief(source.brief),
        dataset: normalizeDataset(source.dataset),
        items: normalizeItems(source.items),
        settings: normalizeSettings(settingsSource),
        privacy: {
          path: typeof privacy.path === 'string' ? privacy.path : '',
          note: typeof privacy.note === 'string' ? privacy.note : '',
        },
        last_recall: normalizeRecall(source.last_recall),
      }
    }

    /** Toggle model: settings.json wins over panel.json.settings when present. */
    function settingsModel(panel, settingsFile) {
      const fileKeys = isObject(settingsFile?.keys) ? settingsFile.keys : {}
      const panelKeys = isObject(panel?.settings?.keys) ? panel.settings.keys : {}
      const model = {}
      for (const [id, key] of Object.entries(SETTING_KEYS)) {
        const candidate = fileKeys[key] !== undefined ? fileKeys[key] : panelKeys[key]
        model[id] = typeof candidate === 'boolean' ? candidate : true
      }
      return model
    }

    function settingKeyFor(id) {
      const key = SETTING_KEYS[id]
      if (key === undefined) throw new Error(`unknown flywheel setting "${String(id)}"`)
      return key
    }

    function settingLine(id, value) {
      const key = settingKeyFor(id)
      return `/flywheel set ${key} ${value === true ? 'true' : 'false'}`
    }

    function filterItems(items, query) {
      const list = Array.isArray(items) ? items : []
      const terms = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean)
      if (terms.length === 0) return list.slice()
      return list.filter((item) => {
        const haystack = `${item.text ?? ''} ${item.source_ref ?? ''} ${item.trust ?? ''} ${(item.channels ?? []).join(' ')}`.toLowerCase()
        return terms.every((term) => haystack.includes(term))
      })
    }

    /**
     * Dataset view quality filter (T10.7): 'all', '' and unknown values keep
     * every item; A/B/C/D keeps the items of that quality tier. Pure helper so
     * the headless suite can pin the behaviour without a browser.
     */
    function filterByQuality(items, quality) {
      const list = Array.isArray(items) ? items : []
      const raw = String(quality ?? '').trim()
      if (raw.length === 0 || raw.toLowerCase() === 'all') return list.slice()
      const tier = raw.toUpperCase()
      if (!QUALITY_TIERS.includes(tier)) return list.slice()
      return list.filter((item) => normalizeQuality(item?.quality) === tier)
    }

    /** Search view model: a fresh Host recall wins, otherwise local filtering. */
    function searchModel(panel, recall, query) {
      const q = String(query ?? '').trim()
      if (q.length === 0) return { mode: 'filter', items: Array.isArray(panel?.recent) ? panel.recent : [] }
      const last = isObject(recall) ? recall : normalizeRecall(undefined)
      if (String(last.query ?? '').trim() === q && Array.isArray(last.hits) && last.hits.length > 0) {
        return { mode: 'recall', items: last.hits }
      }
      return { mode: 'filter', items: filterItems(panel?.recent, q) }
    }

    /** A panel open is only triggered by a fresh last-recall record (ISO or epoch ms). */
    function isFreshRecall(raw, now, windowMs = FRESH_MS) {
      const at = isObject(raw) ? raw.at : undefined
      const parsed = typeof at === 'number'
        ? at
        : typeof at === 'string' && at.length > 0
          ? Date.parse(at)
          : Number.NaN
      if (!Number.isFinite(parsed)) return true
      return Math.abs(Number(now) - parsed) <= windowMs
    }

    /** Run one workspaceFiles call under a parent signal plus a hard timeout. */
    async function callRemote(call, signal, timeoutMs = 5000) {
      const controller = new AbortController()
      const abort = () => controller.abort()
      if (signal !== undefined) {
        if (signal.aborted) controller.abort()
        else signal.addEventListener('abort', abort, { once: true })
      }
      const timer = setTimeout(abort, timeoutMs)
      try {
        return await call(controller.signal)
      } finally {
        clearTimeout(timer)
        if (signal !== undefined) signal.removeEventListener('abort', abort)
      }
    }

    async function readJson(ctx, sessionId, path, signal) {
      const result = await callRemote(
        (abortSignal) => ctx.remote.workspaceFiles.readBytes(sessionId, path, {}, abortSignal),
        signal,
      )
      if (result?.ok === false) {
        const error = result.error
        if (error?.code === 'workspace-file/not-found') return undefined
        throw new Error(error?.message ?? error?.code ?? 'workspaceFiles.readBytes failed')
      }
      const payload = result?.ok === true ? result.value : result
      const bytes = payload?.data
      const view = bytes instanceof Uint8Array
        ? bytes
        : ArrayBuffer.isView(bytes)
          ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
          : undefined
      if (view === undefined) {
        throw new Error(`workspaceFiles.readBytes returned no bytes (${typeof bytes})`)
      }
      return JSON.parse(new TextDecoder().decode(view))
    }

    /** Optional existence check (privacy document): missing paths must never be dead links. */
    async function pathExists(ctx, sessionId, path, signal) {
      try {
        const result = await callRemote(
          (abortSignal) => ctx.remote.workspaceFiles.stat(sessionId, path, abortSignal),
          signal,
          3000,
        )
        return result?.ok === true
      } catch {
        return false
      }
    }

    async function readData(ctx, sessionId, signal) {
      const [panelRaw, recallRaw, settingsRaw] = await Promise.all([
        readJson(ctx, sessionId, DATA_PATH, signal),
        readJson(ctx, sessionId, RECALL_PATH, signal),
        readJson(ctx, sessionId, SETTINGS_PATH, signal),
      ])
      const panel = normalizePanel(panelRaw)
      const recall = normalizeRecall(recallRaw ?? panelRaw?.last_recall ?? panel.last_recall)
      const privacyAvailable = panel.privacy.path.length > 0
        ? await pathExists(ctx, sessionId, panel.privacy.path, signal)
        : false
      return {
        panel,
        recall,
        settings: settingsModel(panel, normalizeSettings(settingsRaw)),
        privacy_available: privacyAvailable,
        missing: {
          panel: panelRaw === undefined,
          recall: recallRaw === undefined,
          settings: settingsRaw === undefined,
        },
      }
    }

    function emptyData() {
      const panel = normalizePanel(undefined)
      return {
        panel,
        recall: normalizeRecall(undefined),
        settings: settingsModel(panel, undefined),
        privacy_available: false,
        missing: { panel: true, recall: true, settings: true },
      }
    }

    /**
     * Persist one toggle. The workspace-files Remote is read-only, so the Host
     * command is the write path: `/flywheel set <setting key> true|false`.
     */
    async function applySetting({ remote, sessionId, key, value, signal }) {
      const line = settingLine(key, value)
      const commands = remote?.commands
      if (commands === undefined || typeof commands.execute !== 'function') {
        const error = new Error('settings_unavailable')
        error.code = 'settings_unavailable'
        throw error
      }
      const response = await commands.execute(sessionId, line, [], signal)
      if (response?.ok === false) {
        const detail = response.error?.message ?? response.error?.code ?? 'command failed'
        const error = new Error(String(detail))
        error.code = 'settings_command_failed'
        throw error
      }
      const outcome = response?.value?.result
      if (outcome?.kind === 'error') {
        const error = new Error(String(outcome.text ?? 'command failed'))
        error.code = 'settings_command_failed'
        throw error
      }
      return { line, settingKey: SETTING_KEYS[key], value: value === true }
    }

    // --- memory item actions (v2) ---------------------------------------------
    //
    // The panel has no workspace write access, so forget/restore/edit are Host
    // commands. Both writing an action and its confirmation are pure helpers so
    // the headless suite can pin the exact command string and the state machine.

    const ITEM_ACTIONS = Object.freeze(['forget', 'restore', 'edit'])
    const CONFIRM_KEYS = Object.freeze({
      forget: 'confirmForget',
      restore: 'confirmRestore',
      edit: 'confirmSave',
    })

    function assertItemAction(action) {
      const text = String(action ?? '')
      if (!ITEM_ACTIONS.includes(text)) throw new Error(`unknown flywheel item action "${text}"`)
      return text
    }

    /** Exact command line, e.g. `/flywheel forget f_x` / `/flywheel edit f_x 新文本`. */
    function actionCommand(action, id, text) {
      const kind = assertItemAction(action)
      const cleanId = String(id ?? '').trim()
      if (cleanId.length === 0) throw new Error('missing flywheel item id')
      if (kind === 'forget') return `/flywheel forget ${cleanId}`
      if (kind === 'restore') return `/flywheel restore ${cleanId}`
      const body = String(text ?? '').trim()
      if (body.length === 0) throw new Error('empty flywheel edit text')
      return `/flywheel edit ${cleanId} ${body}`
    }

    function confirmPromptKey(action) {
      return CONFIRM_KEYS[assertItemAction(action)]
    }

    /** Step 1 of the two-stage confirmation: only arms; nothing executes yet. */
    function beginConfirm(action, id) {
      const kind = assertItemAction(action)
      const cleanId = String(id ?? '').trim()
      if (cleanId.length === 0) throw new Error('missing flywheel item id')
      return { stage: 'confirm', action: kind, id: cleanId }
    }

    function isConfirming(pending, action, id) {
      if (!isObject(pending) || pending.stage !== 'confirm') return false
      return pending.action === String(action ?? '') && pending.id === String(id ?? '').trim()
    }

    function cancelConfirm() {
      return { stage: 'idle', action: '', id: '' }
    }

    /** Step 2: run the confirmed action through the Host command channel. */
    async function applyItemAction({ remote, sessionId, action, id, text, signal }) {
      const line = actionCommand(action, id, text)
      const commands = remote?.commands
      if (commands === undefined || typeof commands.execute !== 'function') {
        const error = new Error('commands_unavailable')
        error.code = 'commands_unavailable'
        throw error
      }
      const response = await commands.execute(sessionId, line, [], signal)
      if (response?.ok === false) {
        const detail = response.error?.message ?? response.error?.code ?? 'command failed'
        const error = new Error(String(detail))
        error.code = 'action_command_failed'
        throw error
      }
      const outcome = response?.value?.result
      if (outcome?.kind === 'error') {
        const error = new Error(String(outcome.text ?? 'command failed'))
        error.code = 'action_command_failed'
        throw error
      }
      return { line, action: String(action ?? ''), id: String(id ?? '').trim() }
    }

    async function openFromCommand(ctx, sessionId, result) {
      if (result?.kind !== 'success') return false
      let payload
      try {
        payload = await readJson(ctx, sessionId, RECALL_PATH)
      } catch {
        return false
      }
      if (!isObject(payload)) return false
      if (payload.ui === 'none') return false
      if (!isFreshRecall(payload, Date.now())) return false
      const recall = normalizeRecall(payload)
      if (recall.query.trim().length === 0 && recall.hits.length === 0) return false
      try {
        ctx.sidebarRight.openTabIn(sessionId, TAB_KIND, {
          params: { q: recall.query, at: Date.now() },
        })
        return true
      } catch (error) {
        ctx.logger?.warn?.('flywheel: could not open memory panel', error)
        return false
      }
    }

    // --- shared tiny components ------------------------------------------------

    function field(label, value) {
      return h('div', {
        style: {
          display: 'flex',
          alignItems: 'baseline',
          justifyContent: 'space-between',
          gap: 12,
          padding: '3px 0',
          fontSize: 12,
          lineHeight: 1.6,
        },
      },
        h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, label),
        h('span', {
          style: {
            color: 'var(--dsw-alias-label-primary)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          },
        }, value),
      )
    }

    function trustBadge(t, tier) {
      const known = normalizeTier(tier)
      const tone = known === 'T0'
        ? 'var(--dsw-alias-state-success-primary)'
        : known === 'T1'
          ? 'var(--dsw-alias-state-business-primary)'
          : known === 'T2'
            ? 'var(--dsw-alias-state-warn-primary)'
            : known === 'Q'
              ? 'var(--dsw-alias-state-error-primary)'
              : 'var(--dsw-alias-label-tertiary)'
      return h('span', {
        style: {
          border: '1px solid currentColor',
          borderRadius: 4,
          padding: '0 5px',
          fontSize: 10,
          lineHeight: '16px',
          color: tone,
          flex: '0 0 auto',
        },
      }, trustLabel(t, known))
    }

    function ItemCard({ item, sessionId, expanded, onToggle, onOpenSource, t }) {
      const meta = [
        item.source_ref,
        formatDate(item.valid_from),
        typeof item.score === 'number' ? `${t('scoreLabel')} ${item.score.toFixed(2)}` : '',
        typeof item.tokens === 'number' ? `${item.tokens} ${t('tokensLabel')}` : '',
      ].filter(Boolean).join(' · ')
      const open = expanded === true
      return h('div', {
        style: { padding: '9px 14px', borderBottom: '1px solid var(--dsw-alias-border-l3)' },
      },
        h('div', {
          style: {
            display: 'flex', alignItems: 'center', gap: 6,
            color: 'var(--dsw-alias-label-tertiary)', fontSize: 11,
            overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis',
          },
        },
          trustBadge(t, item.trust),
          h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, meta),
        ),
        h('div', {
          style: {
            marginTop: 4,
            color: 'var(--dsw-alias-label-primary)',
            fontSize: 13,
            lineHeight: 1.55,
            wordBreak: 'break-word',
          },
        }, item.text),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginTop: 4 } },
          h('button', { type: 'button', style: linkBase, onClick: () => onToggle(item.id) }, open ? t('collapse') : t('detail')),
          item.source_path.length > 0
            ? h('button', { type: 'button', style: linkBase, onClick: () => onOpenSource(item) }, t('openSource'))
            : null,
        ),
        open
          ? h('div', {
            style: {
              marginTop: 6,
              padding: '6px 8px',
              border: '1px solid var(--dsw-alias-border-l3)',
              borderRadius: 6,
              color: 'var(--dsw-alias-label-secondary)',
              fontSize: 11,
              lineHeight: 1.6,
              wordBreak: 'break-word',
            },
          },
            field(t('sourceLabel'), item.source_ref.length > 0 ? item.source_ref : '—'),
            field(t('dateLabel'), formatDate(item.valid_from) || '—'),
            typeof item.score === 'number' ? field(t('scoreLabel'), item.score.toFixed(3)) : null,
            typeof item.tokens === 'number' ? field(t('tokensLabel'), String(item.tokens)) : null,
            item.channels.length > 0 ? field(t('channelsLabel'), item.channels.join(', ')) : null,
            h('div', { style: { marginTop: 4 } },
              h('div', { style: { color: 'var(--dsw-alias-label-tertiary)' } }, t('snippetLabel')),
              h('div', {
                style: {
                  marginTop: 2,
                  color: 'var(--dsw-alias-label-primary)',
                  whiteSpace: 'pre-wrap',
                },
              }, item.snippet.length > 0 ? item.snippet : t('noSnippet')),
            ),
          )
          : null,
      )
    }

    // --- v2: brief / dataset / memory actions ---------------------------------

    function OriginBadge({ t, origin }) {
      const known = normalizeOrigin(origin)
      return h('span', {
        style: {
          border: '1px solid currentColor',
          borderRadius: 4,
          padding: '0 5px',
          fontSize: 10,
          lineHeight: '16px',
          flex: '0 0 auto',
          color: known === 'authored'
            ? 'var(--dsw-alias-state-success-primary)'
            : 'var(--dsw-alias-label-tertiary)',
        },
      }, known === 'authored' ? t('originAuthored') : t('originObserved'))
    }

    /** Quality tier badge (A/B are exportable, C/D are Reference only). */
    function QualityBadge({ t, quality }) {
      const known = normalizeQuality(quality)
      const tone = known === 'A'
        ? 'var(--dsw-alias-state-success-primary)'
        : known === 'B'
          ? 'var(--dsw-alias-state-business-primary)'
          : known === 'C'
            ? 'var(--dsw-alias-state-warn-primary)'
            : 'var(--dsw-alias-state-error-primary)'
      return h('span', {
        title: t(`qualityTier${known}`),
        style: {
          border: '1px solid currentColor',
          borderRadius: 4,
          padding: '0 5px',
          fontSize: 10,
          lineHeight: '16px',
          flex: '0 0 auto',
          color: tone,
        },
      }, known)
    }

    /** Training role badge (user/tool/assistant); unknown is shown, never hidden. */
    function RoleBadge({ t, role }) {
      const known = normalizeRole(role)
      const label = t(`role${known.charAt(0).toUpperCase()}${known.slice(1)}`)
      return h('span', {
        title: label,
        style: {
          border: '1px solid var(--dsw-alias-border-l3)',
          borderRadius: 4,
          padding: '0 5px',
          fontSize: 10,
          lineHeight: '16px',
          flex: '0 0 auto',
          color: 'var(--dsw-alias-label-secondary)',
        },
      }, label)
    }

    /**
     * One `panel.json.items[]` row with detail + forget/restore/edit.
     * Local state: `confirm` (two-stage, cancellable), `editing` (textarea),
     * `failure` (last command error shown inline). Success re-reads the panel
     * through the injected `runAction` (which calls `load()`).
     */
    function MemoryRow({ item, t, expanded, onToggle, onOpenSource, runAction }) {
      const [confirm, setConfirm] = useState(cancelConfirm())
      const [editing, setEditing] = useState(false)
      const [draft, setDraft] = useState(item.text)
      const [busy, setBusy] = useState('')
      const [failure, setFailure] = useState('')
      const busyRef = useRef('')

      const confirmHere = confirm.stage === 'confirm' && confirm.id === item.id
      const run = async (action, text) => {
        if (busyRef.current.length > 0) return
        busyRef.current = action
        setBusy(action)
        setFailure('')
        try {
          await runAction(action, item.id, text)
          setConfirm(cancelConfirm())
          setEditing(false)
        } catch (error) {
          if (error?.name === 'AbortError') return
          const detail = error?.code === 'commands_unavailable'
            ? t('commandsUnavailable')
            : String(error?.message ?? error)
          setFailure(`${t('actionFailed')}: ${detail}`)
        } finally {
          busyRef.current = ''
          setBusy('')
        }
      }
      const request = (action) => {
        setFailure('')
        setConfirm(beginConfirm(action, item.id))
      }
      const meta = [item.source_ref, formatDate(item.valid_from), item.id].filter(Boolean).join(' · ')
      const open = expanded === true
      const actionRow = confirmHere
        ? [
          h('button', {
            key: 'confirm',
            type: 'button',
            disabled: busy.length > 0,
            style: { ...linkBase, color: 'var(--dsw-alias-state-warn-primary)' },
            onClick: () => { void run(confirm.action, draft) },
          }, busy.length > 0 ? t('actionSaving') : t(confirmPromptKey(confirm.action))),
          h('button', {
            key: 'cancel',
            type: 'button',
            style: linkBase,
            onClick: () => setConfirm(cancelConfirm()),
          }, t('cancel')),
        ]
        : [
          h('button', { key: 'detail', type: 'button', style: linkBase, onClick: () => onToggle(item.id) }, open ? t('collapse') : t('detail')),
          item.status === 'active'
            ? h('button', { key: 'forget', type: 'button', style: linkBase, onClick: () => request('forget') }, t('forget'))
            : null,
          item.status === 'retracted'
            ? h('button', { key: 'restore', type: 'button', style: linkBase, onClick: () => request('restore') }, t('restore'))
            : null,
          h('button', {
            key: 'edit',
            type: 'button',
            style: linkBase,
            onClick: () => { setEditing(true); setDraft(item.text); setConfirm(cancelConfirm()); setFailure('') },
          }, t('edit')),
          item.source_path.length > 0
            ? h('button', { key: 'source', type: 'button', style: linkBase, onClick: () => onOpenSource(item) }, t('openSource'))
            : null,
        ]
      return h('div', {
        style: { padding: '9px 14px', borderBottom: '1px solid var(--dsw-alias-border-l3)' },
      },
        h('div', {
          style: {
            display: 'flex', alignItems: 'center', gap: 6,
            color: 'var(--dsw-alias-label-tertiary)', fontSize: 11,
            overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis',
          },
        },
          h(OriginBadge, { t, origin: item.origin }),
          h(QualityBadge, { t, quality: item.quality }),
          h(RoleBadge, { t, role: item.role }),
          h('span', { style: { flex: '0 0 auto' } },
            item.status === 'retracted' ? t('statusRetracted') : t('statusActive')),
          h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, meta),
        ),
        h('div', {
          style: {
            marginTop: 4,
            color: item.status === 'retracted'
              ? 'var(--dsw-alias-label-tertiary)'
              : 'var(--dsw-alias-label-primary)',
            fontSize: 13,
            lineHeight: 1.55,
            wordBreak: 'break-word',
          },
        }, item.text),
        editing
          ? h('div', { style: { marginTop: 6 } },
            h('textarea', {
              value: draft,
              rows: 3,
              'aria-label': t('editPlaceholder'),
              placeholder: t('editPlaceholder'),
              onChange: (event) => setDraft(event.target.value),
              style: {
                width: '100%', boxSizing: 'border-box', padding: '6px 8px',
                borderRadius: 6, border: '1px solid var(--dsw-alias-border-l3)',
                background: 'transparent', color: 'inherit',
                font: 'inherit', fontSize: 12, lineHeight: 1.6, resize: 'vertical',
              },
            }),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginTop: 4 } },
              h('button', {
                type: 'button',
                style: linkBase,
                disabled: busy.length > 0,
                onClick: () => {
                  if (draft.trim().length === 0) {
                    setFailure(t('actionNoText'))
                    return
                  }
                  if (confirmHere && confirm.action === 'edit') void run('edit', draft)
                  else request('edit')
                },
              }, confirmHere && confirm.action === 'edit'
                ? (busy.length > 0 ? t('actionSaving') : t('confirmSave'))
                : t('save')),
              h('button', {
                type: 'button',
                style: linkBase,
                onClick: () => { setEditing(false); setConfirm(cancelConfirm()); setFailure('') },
              }, t('cancel')),
            ),
          )
          : h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginTop: 4, flexWrap: 'wrap' } }, ...actionRow),
        open
          ? h('div', {
            style: {
              marginTop: 6,
              padding: '6px 8px',
              border: '1px solid var(--dsw-alias-border-l3)',
              borderRadius: 6,
              color: 'var(--dsw-alias-label-secondary)',
              fontSize: 11,
              lineHeight: 1.6,
              wordBreak: 'break-word',
            },
          },
            field(t('itemOrigin'), item.origin),
            field(t('itemQuality'), item.quality),
            field(t('itemRole'), item.role),
            field(t('itemStatus'), item.status),
            field(t('sourceLabel'), item.source_ref.length > 0 ? item.source_ref : '—'),
            field(t('dateLabel'), formatDate(item.valid_from) || '—'),
            h('div', { style: { marginTop: 4 } },
              h('div', { style: { color: 'var(--dsw-alias-label-tertiary)' } }, t('snippetLabel')),
              h('div', {
                style: {
                  marginTop: 2,
                  color: 'var(--dsw-alias-label-primary)',
                  whiteSpace: 'pre-wrap',
                },
              }, item.snippet.length > 0 ? item.snippet : t('noSnippet')),
            ),
          )
          : null,
        failure.length > 0
          ? h('div', {
            style: {
              marginTop: 4,
              fontSize: 11,
              lineHeight: 1.6,
              color: 'var(--dsw-alias-state-error-primary)',
            },
          }, failure)
          : null,
      )
    }

    function BriefView({ t, data }) {
      const { brief } = data.panel
      if (!briefPresent(brief)) {
        return h('div', { style: { padding: '18px 14px', ...mutedSmall, lineHeight: 1.7 } },
          h('div', null, t('briefEmpty')),
          h('div', { style: { marginTop: 4, color: 'var(--dsw-alias-label-secondary)' } }, t('briefHint')),
        )
      }
      return h('div', null,
        h('div', { style: sectionStyle },
          field(t('briefHash'), briefHashShort(brief) || '—'),
          field(t('briefTokens'), String(brief.tokens)),
          field(t('briefAuthoredAB'), `${brief.counts.by_quality.A} / ${brief.counts.by_quality.B}`),
          field(t('briefExcludedQuality'), String(brief.counts.excluded_quality)),
          field(t('briefSections'), String(brief.sections.length)),
          field(t('generatedAt'), brief.generated_at.length > 0 ? brief.generated_at : '—'),
          h('div', { style: { marginTop: 4, ...mutedSmall, lineHeight: 1.7 } }, t('briefHint')),
        ),
        h('div', {
          style: {
            padding: '10px 14px',
            borderBottom: '1px solid var(--dsw-alias-border-l3)',
            color: 'var(--dsw-alias-label-primary)',
            fontSize: 12,
            lineHeight: 1.7,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
          },
        }, brief.markdown),
      )
    }

    function Pager({ t, shown, total, onMore, onAll }) {
      if (shown >= total) return null
      return h('div', { style: { padding: '0 14px 14px', display: 'flex', alignItems: 'center', gap: 8 } },
        h('button', { type: 'button', onClick: onMore, style: chipBase }, `${t('loadMore')} (${shown}/${total})`),
        h('button', { type: 'button', onClick: onAll, style: chipBase }, t('loadAll')),
      )
    }

    function DatasetView({ t, data, runAction, expanded, setExpanded, sessionId, onOpenSource, qualityFilter, setQualityFilter }) {
      const { dataset, items } = data.panel
      const shown = filterByQuality(items, qualityFilter)
      const [limit, setLimit] = useState(50)
      useEffect(() => { setLimit(50) }, [qualityFilter])
      const visible = shown.slice(0, limit)
      const summaryRows = [
        [t('datasetCandidates'), String(dataset.candidates)],
        [t('datasetRows'), String(dataset.eligible)],
        [t('datasetTrain'), String(dataset.train)],
        [t('datasetVal'), String(dataset.val)],
        [t('datasetRatio'), formatRatio(dataset.authored_ratio)],
        [t('qualityAvgLen'), Number(dataset.avg_len).toFixed(1)],
        [t('qualityHeadingRatio'), formatRatio(dataset.heading_ratio)],
        [t('qualityLowCount'), String(dataset.low_quality_count)],
        [t('generatedAt'), dataset.generated_at.length > 0 ? dataset.generated_at : '—'],
      ]
      const overviewRows = [
        [t('dbSize'), formatBytes(data.panel.db.size_bytes)],
        [t('facts'), String(data.panel.db.facts)],
        [t('utterances'), String(data.panel.db.utterances)],
        [t('generatedAt'), data.panel.generated_at.length > 0 ? data.panel.generated_at : '—'],
      ]
      return h('div', null,
        h('div', { style: sectionStyle },
          ...overviewRows.map(([label, value]) => field(label, value)),
        ),
        h('div', { style: sectionStyle },
          ...summaryRows.map(([label, value]) => field(label, value)),
          h('div', {
            style: { display: 'flex', alignItems: 'center', gap: 8, padding: '4px 0', fontSize: 12 },
          },
            h(OriginBadge, { t, origin: 'authored' }),
            h('span', null, `${t('datasetAuthored')} ${dataset.by_origin.authored}`),
            h(OriginBadge, { t, origin: 'observed' }),
            h('span', null, `${t('datasetObserved')} ${dataset.by_origin.observed}`),
          ),
          Object.keys(dataset.by_role).length > 0
            ? h('div', {
              style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', padding: '2px 0', fontSize: 12 },
            },
              h('span', { style: mutedSmall }, t('datasetRoles')),
              ...Object.entries(dataset.by_role)
                .sort(([left], [right]) => left.localeCompare(right))
                .flatMap(([role, count]) => [
                  h(RoleBadge, { key: `${role}-badge`, t, role }),
                  h('span', { key: `${role}-count` }, String(count)),
                ]),
            )
            : null,
          dataset.origin_note.length > 0
            ? h('div', { style: { marginTop: 4, ...mutedSmall, lineHeight: 1.7 } }, dataset.origin_note)
            : null,
          h('div', { style: { marginTop: 4, ...mutedSmall, lineHeight: 1.7 } }, t('datasetOriginNote')),
          h('div', { style: { marginTop: 3, ...mutedSmall, lineHeight: 1.7 } }, t('datasetEligibleNote')),
        ),
        h('div', { style: sectionStyle },
          h('div', { style: { fontSize: 12, fontWeight: 600, marginBottom: 4 } }, t('qualitySummary')),
          h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
            ...QUALITY_TIERS.filter((tier) => tier === 'A' || tier === 'B').map((tier) => h('div', {
              key: tier,
              style: {
                flex: '1 1 64px',
                minWidth: 64,
                border: '1px solid var(--dsw-alias-border-l3)',
                borderRadius: 6,
                padding: '4px 6px',
              },
            },
              h('div', {
                style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 6 },
              },
                h(QualityBadge, { t, quality: tier }),
                h('span', { style: { fontSize: 13, fontWeight: 600 } }, String(dataset.by_quality[tier])),
              ),
              h('div', { style: { marginTop: 2, ...mutedSmall } }, t(`qualityTier${tier}`)),
            )),
          ),
          h('div', { style: { marginTop: 6, ...mutedSmall, lineHeight: 1.7 } },
            dataset.quality_note.length > 0 ? dataset.quality_note : t('qualityNoteFallback')),
          h('div', { style: { marginTop: 3, ...mutedSmall, lineHeight: 1.7 } }, t('qualityLowNote')),
        ),
        h('div', { style: { padding: '10px 14px 6px', fontSize: 13, fontWeight: 600 } },
          `${t('datasetItems')} (${shown.length}/${items.length})`),
        h('div', {
          role: 'group',
          'aria-label': t('qualityFilterLabel'),
          style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', padding: '0 14px 8px' },
        },
          h('span', { style: mutedSmall }, t('qualityFilterLabel')),
          ...QUALITY_FILTERS.map((value) => h('button', {
            key: value,
            type: 'button',
            'aria-pressed': qualityFilter === value,
            'aria-label': value === 'all' ? t('qualityFilterAll') : value,
            onClick: () => setQualityFilter(value),
            style: {
              ...chipBase,
              color: qualityFilter === value
                ? 'var(--dsw-alias-label-primary)'
                : 'var(--dsw-alias-label-secondary)',
              background: qualityFilter === value
                ? 'var(--dsw-alias-interactive-bg-hover)'
                : 'transparent',
            },
          }, value === 'all' ? t('qualityFilterAll') : value)),
        ),
        items.length === 0
          ? h('div', { style: { padding: '0 14px 18px', ...mutedSmall, lineHeight: 1.7 } }, t('datasetItemsEmpty'))
          : shown.length === 0
            ? h('div', { style: { padding: '0 14px 18px', ...mutedSmall, lineHeight: 1.7 } }, t('qualityFilterEmpty'))
            : h('div', null,
              ...visible.map((item) => h(MemoryRow, {
                key: item.id,
                item,
                t,
                expanded: expanded === item.id,
                onToggle: (id) => setExpanded(expanded === id ? '' : id),
                onOpenSource,
                runAction,
              })),
              h(Pager, {
                t,
                shown: visible.length,
                total: shown.length,
                onMore: () => setLimit((n) => Math.min(n + 50, shown.length)),
                onAll: () => setLimit(shown.length),
              }),
            ),
        dataset.rows === 0
          ? h('div', { style: { padding: '0 14px 18px', ...mutedSmall, lineHeight: 1.7 } }, t('datasetEmpty'))
          : null,
        h('div', { style: { padding: '0 14px 14px', ...mutedSmall, lineHeight: 1.7 } }, t('actionHint')),
      )
    }

    // --- view bodies -----------------------------------------------------------

    function OverviewView({ t, data }) {
      const { panel, missing } = data
      if (missing.panel) {
        return h('div', { style: { padding: '18px 14px', ...mutedSmall, lineHeight: 1.7 } },
          h('div', null, t('emptyPanel')),
          h('div', { style: { marginTop: 4, color: 'var(--dsw-alias-label-secondary)' } }, t('emptyPanelHint')),
        )
      }
      const rows = [
        [t('dbSize'), formatBytes(panel.db.size_bytes)],
        [t('facts'), String(panel.db.facts)],
        [t('utterances'), String(panel.db.utterances)],
        [t('profileTokens'), `${panel.profile.tokens} / ${panel.profile.max_tokens}`],
        [t('pausedLabel'), panel.db.paused ? t('paused') : t('active')],
        [t('generatedAt'), panel.generated_at.length > 0 ? panel.generated_at : '—'],
      ]
      return h('div', null,
        panel.db.paused
          ? h('div', {
            style: {
              margin: '10px 14px',
              padding: '8px 10px',
              border: '1px solid var(--dsw-alias-state-warn-primary)',
              borderRadius: 6,
              color: 'var(--dsw-alias-state-warn-primary)',
              fontSize: 12,
              lineHeight: 1.6,
            },
          },
            h('div', { style: { fontWeight: 600 } }, t('paused')),
            h('div', null, panel.db.paused_reason.length > 0 ? panel.db.paused_reason : '—'),
          )
          : null,
        h('div', { style: sectionStyle },
          ...rows.map(([label, value]) => field(label, value)),
        ),
      )
    }

    function ProfileView({ t, data }) {
      const { profile } = data.panel
      if (profile.slots.length === 0) {
        return h('div', { style: { padding: '18px 14px', ...mutedSmall, lineHeight: 1.7 } }, t('profileEmpty'))
      }
      return h('div', { style: sectionStyle },
        field(t('profileVersion'), String(profile.version)),
        field(t('totalTokens'), `${profile.tokens} / ${profile.max_tokens}`),
        ...profile.slots.map((slot) => {
          const ratio = slot.budget > 0 ? Math.min(1, slot.tokens / slot.budget) : 0
          const label = t(`slot${slot.slot.charAt(0).toUpperCase()}${slot.slot.slice(1)}`)
          return h('div', { key: slot.slot, style: { padding: '7px 0', borderTop: '1px solid var(--dsw-alias-border-l3)' } },
            h('div', {
              style: { display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 12 },
            },
              h('span', { style: { fontWeight: 600 } }, label.length > 0 ? label : slot.slot),
              h('span', { style: { color: 'var(--dsw-alias-label-tertiary)' } },
                `${slot.tokens} / ${slot.budget}`),
            ),
            h('div', {
              style: {
                marginTop: 4, height: 4, borderRadius: 2,
                background: 'var(--dsw-alias-border-l3)', overflow: 'hidden',
              },
            },
              h('div', {
                style: {
                  height: '100%',
                  width: `${Math.round(ratio * 100)}%`,
                  background: ratio >= 1 ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-state-success-primary)',
                },
              }),
            ),
            slot.content.length > 0
              ? h('div', {
                style: {
                  marginTop: 4, fontSize: 12, lineHeight: 1.6,
                  color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'pre-wrap', wordBreak: 'break-word',
                },
              }, slot.content)
              : null,
          )
        }),
      )
    }

    function SearchView({ t, data, query, setQuery, expanded, setExpanded, sessionId, onOpenSource }) {
      const model = searchModel(data.panel, data.recall, query)
      const [limit, setLimit] = useState(50)
      useEffect(() => { setLimit(50) }, [query])
      const visible = model.items.slice(0, limit)
      const countLine = t('searchCount').replace('{n}', String(model.items.length))
      return h('div', null,
        h('div', { style: { padding: '8px 14px 6px' } },
          h('input', {
            type: 'search',
            value: query,
            'aria-label': t('searchPlaceholder'),
            placeholder: t('searchPlaceholder'),
            onChange: (event) => setQuery(event.target.value),
            style: {
              width: '100%', boxSizing: 'border-box',
              padding: '6px 9px', borderRadius: 6,
              border: '1px solid var(--dsw-alias-border-l3)',
              background: 'transparent', color: 'inherit',
              font: 'inherit', fontSize: 13,
            },
          }),
          h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8, marginTop: 5, ...mutedSmall } },
            h('span', null, countLine),
            model.mode === 'recall'
              ? h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, t('searchRecallMode'))
              : null,
          ),
        ),
        model.items.length === 0
          ? h('div', { style: { padding: '18px 14px', ...mutedSmall, lineHeight: 1.7 } }, t('searchEmpty'))
          : h('div', null,
            ...visible.map((item) => h(ItemCard, {
              key: item.id,
              item,
              sessionId,
              expanded: expanded === item.id,
              onToggle: (id) => setExpanded(expanded === id ? '' : id),
              onOpenSource,
              t,
            })),
            h(Pager, {
              t,
              shown: visible.length,
              total: model.items.length,
              onMore: () => setLimit((n) => Math.min(n + 50, model.items.length)),
              onAll: () => setLimit(model.items.length),
            }),
          ),
      )
    }

    function RecallView({ t, data, expanded, setExpanded, sessionId, onOpenSource }) {
      const { recall } = data
      if (data.missing.recall && recall.hits.length === 0 && recall.query.length === 0) {
        return h('div', { style: { padding: '18px 14px', ...mutedSmall, lineHeight: 1.7 } }, t('recallEmpty'))
      }
      return h('div', null,
        h('div', { style: sectionStyle },
          field(t('recallQuery'), recall.query.length > 0 ? recall.query : '—'),
          field(t('recallAt'), recall.at.length > 0 ? recall.at : '—'),
          field(t('recallTokens'), String(recall.tokens)),
          field(t('recallLatency'), typeof recall.latency_ms === 'number' ? `${recall.latency_ms.toFixed(1)} ms` : '—'),
        ),
        recall.hits.length === 0
          ? h('div', { style: { padding: '18px 14px', ...mutedSmall, lineHeight: 1.7 } }, t('searchEmpty'))
          : recall.hits.map((item) => h(ItemCard, {
            key: item.id,
            item,
            sessionId,
            expanded: expanded === item.id,
            onToggle: (id) => setExpanded(expanded === id ? '' : id),
            onOpenSource,
            t,
          })),
      )
    }

    function SettingsView({ t, data, save, busyKey, onToggle, onPrivacy }) {
      const rows = [
        ['tool', t('settingTool'), t('settingToolHint')],
        ['trigger', t('settingTrigger'), t('settingTriggerHint')],
      ]
      return h('div', { style: sectionStyle },
        h('div', { style: { fontWeight: 600, fontSize: 13, marginBottom: 4 } }, t('settingsTitle')),
        ...rows.map(([id, label, hint]) => {
          const on = data.settings[id] === true
          return h('div', {
            key: id,
            style: {
              display: 'flex', alignItems: 'center', gap: 10,
              padding: '7px 0', borderTop: '1px solid var(--dsw-alias-border-l3)',
            },
          },
            h('div', { style: { flex: 1, minWidth: 0 } },
              h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-label-primary)' } }, label),
              h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' } }, hint),
            ),
            h('button', {
              type: 'button',
              role: 'switch',
              'aria-checked': on,
              'aria-label': label,
              disabled: busyKey === id,
              onClick: () => onToggle(id, !on),
              style: {
                ...chipBase,
                minWidth: 52,
                textAlign: 'center',
                borderColor: on ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-border-l3)',
                color: on ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-label-tertiary)',
              },
            }, on ? t('on') : t('off')),
          )
        }),
        save.status === 'saving'
          ? h('div', { style: { marginTop: 6, ...mutedSmall } }, t('saving'))
          : save.status === 'saved'
            ? h('div', { style: { marginTop: 6, ...mutedSmall, color: 'var(--dsw-alias-state-success-primary)' } }, t('saved'))
            : save.status === 'error'
              ? h('div', { style: { marginTop: 6, fontSize: 11, lineHeight: 1.6, color: 'var(--dsw-alias-state-error-primary)' },
              },
                `${t('saveFailed')}: ${save.code === 'settings_unavailable' ? t('settingsUnavailable') : save.message}`)
              : null,
        h('div', { style: { marginTop: 10, ...mutedSmall, lineHeight: 1.7 } }, t('settingsHostNote')),
        h('div', { style: { marginTop: 14, paddingTop: 10, borderTop: '1px solid var(--dsw-alias-border-l3)' } },
          h('div', { style: { fontWeight: 600, fontSize: 13 } }, t('privacyTitle')),
          h('div', { style: { marginTop: 3, fontSize: 11, lineHeight: 1.7, color: 'var(--dsw-alias-label-secondary)' } }, t('privacyBody')),
          data.panel.privacy.path.length > 0 && data.privacy_available === true
            ? h('button', { type: 'button', style: { ...linkBase, marginTop: 4 }, onClick: () => onPrivacy(data.panel.privacy.path) }, t('privacyOpen'))
            : h('div', { style: { marginTop: 4, ...mutedSmall } },
              t('privacyMissing'),
              data.panel.privacy.path.length > 0 ? ` (${data.panel.privacy.path})` : '',
            ),
        ),
      )
    }

    // --- the tab body ----------------------------------------------------------

    function FlywheelPanel(props) {
      const { useTabInfo, readData: readDataProp, setSetting, runAction, sessionId, t } = props
      const { tab } = useTabInfo()
      const params = tab.navigation.params ?? {}
      const [query, setQuery] = useState(typeof params.q === 'string' ? params.q : '')
      const [view, setView] = useState('search')
      const [expanded, setExpanded] = useState('')
      const [state, setState] = useState({
        status: 'loading',
        data: emptyData(),
        error: '',
        // T10.7: the Dataset quality filter lives in the panel state object
        // (never browser storage) so a re-read keeps it and a remount resets it.
        qualityFilter: 'all',
      })
      const [save, setSave] = useState({ status: 'idle', code: '', message: '' })
      const [busyKey, setBusyKey] = useState('')
      const readRef = useRef(readDataProp)
      readRef.current = readDataProp
      const setRef = useRef(setSetting)
      setRef.current = setSetting
      const actionRef = useRef(runAction)
      actionRef.current = runAction

      const load = useCallback(async () => {
        setState((previous) => ({ ...previous, status: 'loading', error: '' }))
        try {
          const data = await readRef.current(tab.signal)
          setState((previous) => ({ ...previous, status: 'ready', data, error: '' }))
        } catch (error) {
          if (error?.name === 'AbortError') return
          setState((previous) => ({
            ...previous,
            status: 'error',
            data: emptyData(),
            error: error?.message ?? String(error),
          }))
        }
      }, [tab.signal])

      const setQualityFilter = useCallback((next) => {
        const value = String(next ?? '')
        if (!QUALITY_FILTERS.includes(value)) return
        setState((previous) => ({ ...previous, qualityFilter: value }))
      }, [])

      useEffect(() => {
        const next = typeof params.q === 'string' ? params.q : ''
        setQuery(next)
        if (next.length > 0) setView('search')
        void load()
      }, [tab.navigation.revision, load])

      useEffect(() => tab.actions.bindCommands({ refresh: () => { void load() } }), [tab.actions, load])

      const onToggle = useCallback(async (id, next) => {
        setBusyKey(id)
        setSave({ status: 'saving', code: '', message: '' })
        setState((previous) => ({
          ...previous,
          data: { ...previous.data, settings: { ...previous.data.settings, [id]: next } },
        }))
        try {
          await setRef.current(id, next, tab.signal)
          setSave({ status: 'saved', code: '', message: '' })
          await load()
        } catch (error) {
          if (error?.name === 'AbortError') return
          setSave({ status: 'error', code: String(error?.code ?? ''), message: error?.message ?? String(error) })
          setState((previous) => ({
            ...previous,
            data: { ...previous.data, settings: { ...previous.data.settings, [id]: !next } },
          }))
        } finally {
          setBusyKey('')
        }
      }, [load, tab.signal])

      const onOpenSource = useCallback((item) => {
        if (typeof sessionId !== 'string' || sessionId.length === 0) return
        if (typeof item?.source_path !== 'string' || item.source_path.length === 0) return
        try {
          tab.actions.openResource(fileAddress(sessionId, item.source_path), {
            params: { line: item.source_line },
          })
        } catch (error) {
          console.warn('flywheel: could not open source', error)
        }
      }, [sessionId, tab.actions])

      const onPrivacy = useCallback((path) => {
        if (typeof sessionId !== 'string' || sessionId.length === 0) return
        if (typeof path !== 'string' || path.length === 0) return
        try {
          tab.actions.openResource(fileAddress(sessionId, path))
        } catch (error) {
          console.warn('flywheel: could not open privacy document', error)
        }
      }, [sessionId, tab.actions])

      /** Execute one item action, then re-read panel.json (contract: load()). */
      const runItemAction = useCallback(async (action, id, text) => {
        const result = await actionRef.current(action, id, text, tab.signal)
        await load()
        return result
      }, [load, tab.signal])

      const views = useMemo(() => ([
        ['search', t('viewSearch')],
        ['dataset', t('viewDataset')],
        ['settings', t('viewSettings')],
      ]), [t])

      const data = state.data
      const listView = view === 'search' || view === 'dataset'
      const count = view === 'search'
        ? searchModel(data.panel, data.recall, query).items.length
        : filterByQuality(data.panel.items, state.qualityFilter).length

      return h('div', { style: panelStyle },
        h('div', { style: headerStyle },
          h('span', { style: { fontSize: 14, fontWeight: 600 } }, t('title')),
          listView
            ? h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' } },
              `${count} ${t('unit')}`)
            : null,
          h('span', { style: { flex: 1 } }),
          h('button', { type: 'button', style: linkBase, onClick: () => { void load() } }, t('refresh')),
        ),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6, padding: '8px 14px 6px' } },
          ...views.map(([id, label]) => h('button', {
            key: id,
            type: 'button',
            onClick: () => setView(id),
            style: {
              ...chipBase,
              color: view === id ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)',
              background: view === id ? 'var(--dsw-alias-interactive-bg-hover)' : 'transparent',
            },
          }, label)),
        ),
        h('div', { style: bodyStyle },
          state.status === 'error'
            ? h('div', { style: { padding: '18px 14px', fontSize: 12, lineHeight: 1.7, color: 'var(--dsw-alias-label-secondary)' } },
              `${t('failed')}: ${state.error}`)
            : state.status === 'loading' && data.missing.panel
              ? h('div', { style: { padding: '18px 14px', ...mutedSmall } }, t('loading'))
              : view === 'dataset'
                ? h(DatasetView, {
                  t,
                  data,
                  runAction: runItemAction,
                  expanded,
                  setExpanded,
                  sessionId,
                  onOpenSource,
                  qualityFilter: state.qualityFilter,
                  setQualityFilter,
                })
                : view === 'search'
                  ? h('div', null,
                    h('div', { style: { padding: '10px 14px 0', fontWeight: 600, fontSize: 13 } }, t('viewRecall')),
                    h(RecallView, { t, data, expanded, setExpanded, sessionId, onOpenSource }),
                    h('div', { style: { margin: '12px 14px 0', borderTop: '1px solid var(--dsw-alias-border-l3)' } }),
                    h(SearchView, { t, data, query, setQuery, expanded, setExpanded, sessionId, onOpenSource }))
                  : h(SettingsView, { t, data, save, busyKey, onToggle, onPrivacy }),
        ),
        h('div', {
          style: {
            padding: '8px 14px',
            borderTop: '1px solid var(--dsw-alias-border-l3)',
            ...mutedSmall,
          },
        }, t('hint')),
      )
    }

    const TEST_API = {
      TAB_ID,
      TAB_KIND,
      DATA_PATH,
      RECALL_PATH,
      SETTINGS_PATH,
      NS,
      VIEWS,
      SETTING_KEYS,
      I18N: { zh, en },
      ORIGINS,
      STATUSES,
      ITEM_ACTIONS,
      QUALITY_TIERS,
      QUALITY_FILTERS,
      ROLES,
      normalizePanel,
      normalizeRecall,
      normalizeSettings,
      normalizeBrief,
      normalizeDataset,
      normalizeItem,
      normalizeOrigin,
      normalizeStatus,
      normalizeQuality,
      normalizeRole,
      briefHashShort,
      briefPresent,
      formatRatio,
      actionCommand,
      confirmPromptKey,
      beginConfirm,
      isConfirming,
      cancelConfirm,
      applyItemAction,
      settingsModel,
      settingKeyFor,
      settingLine,
      filterItems,
      filterByQuality,
      searchModel,
      isFreshRecall,
      normalizeTier,
      formatBytes,
      formatDate,
      fileAddress,
      readJson,
      readData,
      applySetting,
      emptyData,
    }

    if (typeof window !== 'undefined' && window.__FLYWHEEL_CLIENT_TEST__ === true) {
      window.__flywheelClientTest = Object.freeze(TEST_API)
    }

    return {
      inject: ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs', 'remote', 'remote.commands', 'remote.workspaceFiles'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'flywheel: dictionaries')
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: TAB_ID,
          kind: TAB_KIND,
          keepMounted: true,
          title: () => t('title'),
          guide: [{
            id: 'memory',
            order: 10,
            title: () => t('title'),
            description: () => t('guideDescription'),
          }],
        }), 'flywheel: memory tab type')
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: TAB_ID,
          locale: NS,
          inject: (sessionId) => ({
            readData: (signal) => readData(ctx, sessionId, signal),
            setSetting: (key, value, signal) => applySetting({
              remote: ctx.remote,
              sessionId,
              key,
              value,
              signal,
            }),
            runAction: (action, id, text, signal) => applyItemAction({
              remote: ctx.remote,
              sessionId,
              action,
              id,
              text,
              signal,
            }),
          }),
        }, FlywheelPanel)), 'flywheel: memory panel body')
        ctx.effect(() => ctx.on('command/executed', (sessionId, name, result) => {
          if (name !== 'flywheel') return
          void openFromCommand(ctx, sessionId, result)
        }), 'flywheel: open panel after /flywheel')
      },
    }
  },
})
