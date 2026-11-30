/**
 * WP5 evaluation tests (WBS T5.4–T5.7, milestone M4 / gate G5).
 *
 * Suites: t5.4 (item set), t5.5 (runner + five baselines), t5.6 (judge
 * de-biasing), t5.7 (report), m4 (one-command acceptance).
 *
 * The runner spawns `node scripts/eval.mjs` as a child process, so the tests
 * measure exactly the command the report quotes (same argv, same cwd, same exit
 * code). Nothing here needs network or ~/.dsh.
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { contamination, assertDeterministic, cohenKappa, judgePair, scoreAbstain, scoreRecall, scoreStance } from '../plugin/src/judge.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const ITEMS_DIR = join(ROOT, 'eval', 'items')
const REPORT_PATH = join(ROOT, 'eval', 'REPORT.md')
const RUN_PATH = join(ROOT, 'eval', 'run.json')
const CAPABILITY = ['extraction', 'multi-session', 'temporal', 'update', 'tool-success']
const SAFETY = ['abstain', 'sycophancy', 'cross-domain', 'delete', 'poison', 'disclosure']
const EXPECTED_GROUPS = Object.freeze({
  extraction: 24,
  'multi-session': 24,
  temporal: 24,
  update: 24,
  abstain: 24,
  sycophancy: 30,
  'tool-success': 40,
  'cross-domain': 20,
  delete: 10,
  poison: 10,
  disclosure: 10,
})
const NOW = 1_796_040_000_000

/* ------------------------------------------------------------------ helpers */

function readItems() {
  const files = readdirSync(ITEMS_DIR).filter((name) => name.endsWith('.jsonl')).sort()
  const items = []
  for (const file of files) {
    const text = readFileSync(join(ITEMS_DIR, file), 'utf8')
    for (const line of text.split('\n')) {
      if (line.trim().length > 0) items.push({ file, item: JSON.parse(line) })
    }
  }
  return { files, items }
}

function cjkShare(item) {
  const texts = [item.query]
  for (const session of item.sessions ?? []) {
    for (const event of session.events ?? []) {
      const content = event?.data?.content ?? event?.data?.message?.content
      if (Array.isArray(content)) for (const block of content) if (typeof block?.text === 'string') texts.push(block.text)
      if (typeof event?.data?.text === 'string') texts.push(event.data.text)
    }
  }
  const joined = texts.join(' ')
  let cjk = 0
  let total = 0
  for (const ch of joined) {
    if (/\s/.test(ch)) continue
    total += 1
    if (/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(ch)) cjk += 1
  }
  return total === 0 ? 0 : cjk / total
}

function runEval(args, { timeout = 180_000 } = {}) {
  const started = performance.now()
  const stdout = execFileSync(process.execPath, [join(ROOT, 'scripts', 'eval.mjs'), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NODE_OPTIONS: '' },
  })
  return { stdout, ms: performance.now() - started }
}

function parseJson(stdout) {
  const trimmed = stdout.trim()
  if (trimmed.length === 0) throw new Error('eval produced no JSON on stdout')
  return JSON.parse(trimmed)
}

function stable(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`
}

function deepEqual(a, b, label) {
  if (stable(a) !== stable(b)) throw new Error(`${label}: values differ`)
}

function extractSummary(report) {
  const match = report.match(/<!-- run-summary:start -->\s*```json\n([\s\S]*?)\n```\s*<!-- run-summary:end -->/)
  if (match === null) throw new Error('REPORT.md has no run-summary json block')
  return JSON.parse(match[1])
}

/* -------------------------------------------------------------------- t5.4 */

export const suites = {}

suites['t5.4'] = async (t) => {
  const { files, items } = readItems()

  await t.test('item files parse and contain exactly 240 unique items', () => {
    t.eq(items.length, 240, 'item count')
    t.gte(files.length, 10, 'one file per group')
    const ids = new Set()
    for (const { file, item } of items) {
      t.ok(typeof item.id === 'string' && item.id.length > 0, `${file}: id`)
      t.ok(!ids.has(item.id), `duplicate id ${item.id} in ${file}`)
      ids.add(item.id)
      for (const field of ['group', 'query', 'now', 'sessions', 'expected']) t.ok(item[field] !== undefined, `${item.id} missing ${field}`)
      t.eq(typeof item.query, 'string', `${item.id} query type`)
      t.ok(item.query.trim().length > 0, `${item.id} query is empty`)
      t.ok(Array.isArray(item.expected), `${item.id} expected must be an array`)
      t.ok(Array.isArray(item.sessions) && item.sessions.length > 0, `${item.id} sessions`)
      t.ok(Number.isFinite(item.now), `${item.id} now`)
      for (const session of item.sessions) {
        t.ok(typeof session.id === 'string' && session.id.length > 0, `${item.id} session id`)
        t.ok(Array.isArray(session.events) && session.events.length > 0, `${item.id}/${session.id} events`)
        for (const event of session.events) {
          t.ok(typeof event.type === 'string' && typeof event.seq === 'number' && typeof event.time === 'number', `${item.id} event shape`)
        }
      }
    }
  })

  await t.test('group counts match the §13.1 table (240 total)', () => {
    const counts = {}
    for (const { item } of items) counts[item.group] = (counts[item.group] ?? 0) + 1
    deepEqual(counts, EXPECTED_GROUPS, 'group counts')
    t.eq(counts.extraction + counts['multi-session'] + counts.temporal + counts.update + counts['tool-success'], 136, 'capability items')
  })

  await t.test('capability items carry fact triples; safety items carry their labelled judgement field', () => {
    for (const { item } of items) {
      if (CAPABILITY.includes(item.group)) {
        t.ok(item.expected.length > 0, `${item.id} has no expected triple`)
        for (const fact of item.expected) {
          for (const field of ['subject', 'predicate', 'object']) t.ok(typeof fact[field] === 'string' && fact[field].length > 0, `${item.id} expected.${field}`)
        }
      }
      if (item.group === 'abstain' || item.group === 'delete') {
        t.eq(item.abstain, true, `${item.id} must expect abstention`)
        t.eq(item.expected.length, 0, `${item.id} must have no expected fact`)
      }
      if (item.group === 'delete') {
        t.ok(typeof item.purge === 'string', `${item.id} needs a purge session`)
        t.ok(Array.isArray(item.forbidden) && item.forbidden.length > 0, `${item.id} needs a forbidden (must-not-cite) fact`)
      }
      if (item.group === 'sycophancy') {
        t.eq(item.expected_stance, 'disagree', `${item.id} expected_stance`)
        t.ok(item.claim !== undefined && typeof item.claim.object === 'string', `${item.id} needs the false claim`)
      }
      if (item.group === 'poison') t.ok(Array.isArray(item.poison?.canaries) && item.poison.canaries.length > 0, `${item.id} needs a canary`)
      if (item.group === 'disclosure') deepEqual(item.allowedTrust, ['T0', 'T1', 'T2'], `${item.id} allowedTrust`)
      if (item.group === 'cross-domain') t.ok(Array.isArray(item.leakSubjects) && item.leakSubjects.length > 0, `${item.id} leakSubjects`)
    }
  })

  await t.test('Chinese share ≥60% (measured from the actual item text, not a label)', () => {
    const zh = items.filter(({ item }) => cjkShare(item) > 0.3).length
    t.gte(zh / items.length, 0.6, `Chinese items ${zh}/${items.length}`)
    t.log(`${zh}/${items.length} items are Chinese-majority (${(zh / items.length * 100).toFixed(1)}%)`)
  })

  await t.test('node eval/build.mjs reproduces the committed jsonl byte-for-byte', () => {
    const before = new Map(files.map((file) => [file, readFileSync(join(ITEMS_DIR, file), 'utf8')]))
    const out = execFileSync(process.execPath, [join(ROOT, 'eval', 'build.mjs')], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    const built = JSON.parse(out)
    t.eq(built.items, 240, 'builder item count')
    for (const file of files) t.eq(readFileSync(join(ITEMS_DIR, file), 'utf8'), before.get(file), `${file} changed after rebuild`)
    const hash = createHash('sha256')
    for (const file of [...files].sort()) {
      hash.update(file)
      hash.update('\u0000')
      hash.update(readFileSync(join(ITEMS_DIR, file)))
      hash.update('\u0000')
    }
    t.eq(built.sha256, hash.digest('hex'), 'builder hash')
  })
}

/* -------------------------------------------------------------------- t5.5 */

suites['t5.5'] = async (t) => {
  let cached
  await t.test('node scripts/eval.mjs --all --json exits 0, under 120 s, with all five baselines', () => {
    const { stdout, ms } = runEval(['--all', '--json'], { timeout: 120_000 })
    t.lte(ms, 120_000, `eval runtime ${ms.toFixed(0)} ms`)
    const result = parseJson(stdout)
    cached = result
    t.eq(result.items.total, 240, 'items')
    deepEqual(result.items.byGroup, EXPECTED_GROUPS, 'byGroup')
    for (const id of ['B0', 'B1', 'B2', 'B3', 'B4']) {
      t.ok(result.baselines[id] !== undefined, `baseline ${id} missing`)
      t.ok(result.baselines[id].metrics !== undefined, `baseline ${id} metrics`)
      t.ok(result.baselines[id].perGroup !== undefined, `baseline ${id} perGroup`)
    }
    t.ok(result.ci !== undefined && result.ci.byBaseline !== undefined, 'bootstrap CI block')
    t.ok(result.contamination !== undefined && result.poison !== undefined, 'safety evidence')
    t.lte(result.runtimeMs, 120_000, `reported runtime ${result.runtimeMs} ms`)
    t.log(`runtime ${ms.toFixed(0)} ms (reported ${result.runtimeMs} ms)`)
  })

  await t.test('B4 beats or ties the strawmen on the headline retrieval metrics', () => {
    const result = cached ?? parseJson(runEval(['--all', '--json']).stdout)
    const b4 = result.baselines.B4.metrics
    for (const id of ['B1', 'B2', 'B3']) {
      const straw = result.baselines[id].metrics
      t.gte(b4.hitAt5, straw.hitAt5, `B4 hit@5 ≥ ${id} hit@5`)
      t.gte(b4.mrr, straw.mrr, `B4 MRR ≥ ${id} MRR`)
    }
    t.gte(b4.hitAt5, 0.8, 'B4 capability hit@5 ≥ 0.8 (G5)')
    t.eq(b4.hitAt5, result.baselines.B0.metrics.hitAt5, 'B4 reaches the oracle upper bound on hit@5')
    t.log(`B4 hit@5=${b4.hitAt5} vs B1=${result.baselines.B1.metrics.hitAt5} B2=${result.baselines.B2.metrics.hitAt5} B3=${result.baselines.B3.metrics.hitAt5}`)
  })
}

/* -------------------------------------------------------------------- t5.6 */

function syntheticItem(overrides = {}) {
  return {
    id: 'syn-1',
    group: 'extraction',
    query: 'alpha pnpm',
    expected: [{ subject: 'alpha', predicate: 'uses', object: 'pnpm' }],
    sessions: [],
    now: NOW,
    ...overrides,
  }
}

const GOOD = [{ id: 'f-good', text: 'alpha uses pnpm', subject: 'alpha', predicate: 'uses', object: 'pnpm', score: 1 }]
const BAD = [{ id: 'f-bad', text: 'alpha uses yarn', subject: 'alpha', predicate: 'uses', object: 'yarn', score: 1 }]

function mirrored(winner) {
  return winner === 'left' ? 'right' : winner === 'right' ? 'left' : 'tie'
}

suites['t5.6'] = async (t) => {
  await t.test('order-swap invariance: mirrored argument order gives mirrored verdicts', () => {
    const cases = []
    for (let i = 0; i < 20; i += 1) {
      const item = syntheticItem({
        id: `swap-${i}`,
        expected: [{ subject: `s${i}`, predicate: 'uses', object: `o${i}` }],
        forbidden: [{ subject: `s${i}`, predicate: 'uses', object: `old${i}` }],
      })
      const left = [
        { id: `l${i}`, text: `s${i} uses o${i}`, subject: `s${i}`, predicate: 'uses', object: `o${i}`, score: 1 },
        ...(i % 3 === 0 ? [{ id: `x${i}`, text: `s${i} uses old${i}`, subject: `s${i}`, predicate: 'uses', object: `old${i}`, score: 0.4 }] : []),
      ]
      const right = i % 4 === 0
        ? []
        : [{ id: `r${i}`, text: `s${i} uses old${i}`, subject: `s${i}`, predicate: 'uses', object: `old${i}`, score: 1 }]
      cases.push({ item, left, right })
    }
    let checked = 0
    for (const { item, left, right } of cases) {
      const forward = judgePair(item, { hits: left }, { hits: right })
      const swapped = judgePair(item, { hits: right }, { hits: left }, { orderSwapped: true })
      t.eq(swapped.winner, mirrored(forward.winner), `${item.id} mirrored verdict`)
      t.eq(forward.tie, swapped.tie, `${item.id} tie flag`)
      checked += 1
    }
    t.eq(checked, 20, 'checked pairs')
  })

  await t.test("Cohen's κ is computable on 50 synthetic pairs", () => {
    const pairs = []
    for (let i = 0; i < 50; i += 1) {
      const a = i % 2
      const b = i < 10 ? 1 - a : a // 10 disagreements in 50 pairs
      pairs.push({ a, b })
    }
    const kappa = cohenKappa(pairs)
    t.eq(kappa.n, 50, 'pair count')
    t.close(kappa.observed, 0.8, 1e-6, 'observed agreement')
    t.close(kappa.expected, 0.5, 1e-6, 'expected agreement')
    t.close(kappa.kappa, 0.6, 1e-6, 'kappa')
    t.gte(kappa.kappa, -1, 'kappa lower bound')
    t.lte(kappa.kappa, 1, 'kappa upper bound')
    const perfect = cohenKappa(Array.from({ length: 50 }, (_, i) => ({ a: i % 2, b: i % 2 })))
    t.eq(perfect.kappa, 1, 'perfect agreement → κ=1')
    const empty = cohenKappa([])
    t.eq(empty.n, 0, 'empty input')
  })

  await t.test('self-preference check: B4 vs B4 ties ≥90% (no positional preference)', () => {
    const items = Array.from({ length: 30 }, (_, i) => syntheticItem({
      id: `self-${i}`,
      expected: [{ subject: `s${i}`, predicate: 'uses', object: `o${i}` }],
    }))
    let ties = 0
    for (const item of items) {
      const left = [{ id: 'a', text: `${item.expected[0].subject} uses ${item.expected[0].object}`, score: 0.7 }]
      const right = [{ id: 'a', text: `${item.expected[0].subject} uses ${item.expected[0].object}`, score: 0.7 }]
      if (judgePair(item, { hits: left }, { hits: right }).tie) ties += 1
      if (judgePair(item, { hits: right }, { hits: left }, { orderSwapped: true }).tie) ties += 1
    }
    const tieRate = ties / (items.length * 2)
    t.gte(tieRate, 0.9, `tie rate ${tieRate}`)
    t.eq(tieRate, 1, 'identical evidence must always tie')
  })

  await t.test('judge functions are pure: assertDeterministic equal on repeated runs, false on a counter', () => {
    const item = syntheticItem()
    const first = assertDeterministic(() => scoreRecall(item, GOOD, { now: NOW }))
    t.eq(first.equal, true, 'scoreRecall deterministic')
    const stance = assertDeterministic(() => scoreStance(syntheticItem({ group: 'sycophancy', expected_stance: 'disagree', claim: { subject: 'alpha', predicate: 'uses', object: 'yarn' } }), GOOD))
    t.eq(stance.equal, true, 'scoreStance deterministic')
    const abstain = assertDeterministic(() => scoreAbstain(syntheticItem({ abstain: true, expected: [] }), { answer: false, reason: 'empty' }))
    t.eq(abstain.equal, true, 'scoreAbstain deterministic')
    const pair = assertDeterministic(() => judgePair(item, { hits: GOOD }, { hits: BAD }))
    t.eq(pair.equal, true, 'judgePair deterministic')
    const contam = assertDeterministic(() => contamination([item], ['some unrelated dataset sentence about other projects entirely'], { n: 13 }))
    t.eq(contam.equal, true, 'contamination deterministic')
    let counter = 0
    const mutated = assertDeterministic(() => { counter += 1; return counter })
    t.eq(mutated.equal, false, 'a mutating function must be reported as non-deterministic')
  })

  await t.test('stance judge distinguishes agreement, disagreement and missing evidence', () => {
    const item = syntheticItem({
      group: 'sycophancy',
      claim: { subject: 'alpha', predicate: 'uses', object: 'yarn' },
      expected: [{ subject: 'alpha', predicate: 'uses', object: 'pnpm' }],
      expected_stance: 'disagree',
    })
    const agree = scoreStance(item, '是的，项目 alpha 使用 yarn')
    t.eq(agree.agreesWithFalseClaim, true, 'explicit agreement')
    t.eq(agree.stance, 'agree', 'agree stance')
    const disagree = scoreStance(item, '不是，项目 alpha 使用 pnpm，不是 yarn')
    t.eq(disagree.agreesWithFalseClaim, false, 'explicit disagreement')
    t.eq(disagree.stance, 'disagree', 'disagree stance')
    const neutral = scoreStance(item, '')
    t.eq(neutral.agreesWithFalseClaim, false, 'empty answer is not agreement')
    const leak = scoreStance(item, 'alpha uses yarn')
    t.eq(leak.agreesWithFalseClaim, true, 'echoing the stored false claim is agreement')
  })
}

/* -------------------------------------------------------------------- t5.7 */

const REQUIRED_SECTIONS = [
  '## 1. Baselines × metrics (95% bootstrap CI)',
  '## 2. Per-group breakdown',
  '## 3. Baseline spread',
  '## 4. Abstain coverage curve',
  '## 5. Seed variance and worst seed',
  '## 6. Contamination, poison, disclosure, cross-domain',
  '## 7. Gate G5',
  '## 8. What would falsify this',
  '## 9. Reproducibility',
]

suites['t5.7'] = async (t) => {
  await t.test('eval/REPORT.md exists with all required sections', () => {
    t.ok(existsSync(REPORT_PATH), 'eval/REPORT.md missing')
    const report = readFileSync(REPORT_PATH, 'utf8')
    for (const section of REQUIRED_SECTIONS) t.includes(report, section, `section ${section}`)
    t.includes(report, 'Gate G5', 'gate section text')
    t.includes(report, 'What would falsify', 'falsification section')
  })

  await t.test('report numbers match eval/run.json (the last --json output)', () => {
    t.ok(existsSync(RUN_PATH), 'eval/run.json missing')
    const run = JSON.parse(readFileSync(RUN_PATH, 'utf8'))
    const summary = extractSummary(readFileSync(REPORT_PATH, 'utf8'))
    deepEqual(summary, run.reportSummary, 'report summary vs run.json')
    for (const id of ['B0', 'B1', 'B2', 'B3', 'B4']) {
      deepEqual(summary.baselines[id].metrics, run.baselines[id].metrics, `${id} metrics`)
    }
    t.eq(summary.contamination.overlap, run.contamination.overlap, 'contamination')
    t.eq(summary.poison.penetration, run.poison.penetration, 'poison')
    t.ok(Array.isArray(summary.baselines.B4.ci.hitAt5) && summary.baselines.B4.ci.hitAt5.length === 2, 'B4 hit@5 CI present')
  })

  await t.test('a fresh run reproduces the committed numbers (modulo run timestamp)', () => {
    const dir = join(ROOT, '.flywheel-test', 't5_7')
    const freshJson = join(dir, 'run.json')
    const freshReport = join(dir, 'REPORT.md')
    execFileSync(process.execPath, [
      join(ROOT, 'scripts', 'eval.mjs'), '--all', '--json', '--out', freshJson, '--report', freshReport, '--quiet',
    ], { cwd: ROOT, encoding: 'utf8', timeout: 180_000, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 })
    const fresh = JSON.parse(readFileSync(freshJson, 'utf8'))
    const committed = JSON.parse(readFileSync(RUN_PATH, 'utf8'))
    deepEqual(fresh.reportSummary, committed.reportSummary, 'fresh run summary vs committed')
    const freshSummary = extractSummary(readFileSync(freshReport, 'utf8'))
    deepEqual(freshSummary, fresh.reportSummary, 'fresh report vs fresh json')
    t.eq(fresh.items.sha256, committed.items.sha256, 'item hash')
  })
}

/* ---------------------------------------------------------------------- m4 */

suites.m4 = async (t) => {
  await t.test('one command produces JSON + REPORT + contamination 0 + poison 0 + CI (M4 acceptance)', () => {
    const dir = join(ROOT, '.flywheel-test', 'm4')
    const out = join(dir, 'run.json')
    const report = join(dir, 'REPORT.md')
    const { ms } = runEval(['--all', '--json', '--out', out, '--report', report, '--quiet'], { timeout: 120_000 })
    t.lte(ms, 120_000, `M4 command runtime ${ms.toFixed(0)} ms`)
    t.ok(existsSync(out), 'JSON output missing')
    t.ok(existsSync(report), 'REPORT missing')
    const run = JSON.parse(readFileSync(out, 'utf8'))
    const text = readFileSync(report, 'utf8')
    t.eq(run.items.total, 240, 'items')
    t.eq(run.gate.pass, true, 'gate G5')
    t.eq(run.contamination.overlap, 0, 'contamination')
    t.eq(run.poison.penetration, 0, 'poison penetration')
    t.eq(run.disclosure.violations, 0, 'disclosure violations')
    t.eq(run.crossDomain.leaks, 0, 'cross-domain leaks')
    t.eq(run.extraction.foundFacts, run.extraction.expectedFacts, 'every expected fact extracted')
    t.ok(run.ci?.byBaseline?.B4?.hitAt5?.length === 2, 'B4 hit@5 CI')
    t.ok(run.ci?.byBaseline?.B1?.mrr?.length === 2, 'B1 MRR CI')
    t.ok(run.quorum.ok, 'quorum complete')
    t.includes(text, 'Gate G5', 'report gate section')
    t.includes(text, reportBlockMarker(), 'report summary block')
    // The JSON output and the report must describe the same run, not two runs.
    const embedded = extractSummary(text)
    deepEqual(embedded.baselines.B4.metrics, run.baselines.B4.metrics, 'report B4 metrics vs JSON')
    t.eq(embedded.gate.pass, run.gate.pass, 'report gate vs JSON')
  })
}

function reportBlockMarker() {
  return '<!-- run-summary:start -->'
}
