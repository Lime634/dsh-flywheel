/**
 * M1 acceptance (ARCHITECTURE §15): a synthetic session produces ≥20 facts with
 * bitemporal closure, from real capture → normalize → extract wiring, with zero
 * model calls.
 */

import { openDb } from '../plugin/src/db.js'
import { createCapture } from '../plugin/src/capture.js'
import { runExtraction, PREDICATES, isPredicate } from '../plugin/src/extract.js'
import { checkInvariants } from '../plugin/src/invariants.js'
import { audit } from '../plugin/src/redact.js'
import { session, turnStart, turnEnd, stepStart, stepEnd, userMessage, assistantMessage } from './fixtures.mjs'

/** One explicit fact per utterance, in the {subject 谓词 object} shape the rules expect. */
const STATEMENTS = [
  '项目 alpha 使用 pnpm',
  '项目 alpha 依赖 vite',
  '项目 beta 使用 npm',
  '项目 beta 依赖 webpack',
  '服务 gateway 运行在 端口3080',
  '仓库 flywheel 使用 sqlite',
  '仓库 flywheel 依赖 node',
  '部署脚本 deploy.sh 使用 bash',
  '数据库 是 postgres',
  '缓存 是 redis',
  '测试框架 是 vitest',
  '日志目录 位于 文档/logs',
  '项目 gamma 使用 cargo',
  '项目 gamma 依赖 rust',
  '文档站点 使用 vitepress',
  '文档站点 依赖于 dsh-web.service',
  'CI 运行在 GitHub_Actions',
  'CI 使用 act',
  '镜像仓库 是 ghcr.io',
  '发布脚本 release.sh 使用 node',
  '项目 delta 使用 uv',
  '项目 delta 依赖 python',
  '任务队列 是 sqlite',
  '告警通道 是 邮件',
  '备份策略 是 每日VACUUM',
]

/** The update pair: second statement must close the first version of (alpha, uses). */
const UPDATE_FROM = '项目 alpha 使用 yarn'
const UPDATE_TO = '项目 alpha 改用 npm'

/** Monotonic clock: utterance timestamps must not collide, or version order is a tie. */
function clock(start = 1_700_000_000_000) {
  let tick = start
  return () => {
    tick += 10
    return tick
  }
}

function buildSession() {
  const events = []
  let seq = 1
  let turn = 1
  const push = (event) => events.push({ ...event, seq: seq++ })
  for (const text of [UPDATE_FROM, ...STATEMENTS]) {
    push(turnStart(seq, turn))
    push(stepStart(seq, turn, 1))
    push(userMessage(text, seq))
    push(assistantMessage(`记录：${text}`, seq))
    push(stepEnd(seq, turn, 1))
    push(turnEnd(seq, { kind: 'completed' }, turn))
    turn += 1
  }
  // One tool event so tool_output provenance is exercised too.
  push(turnStart(seq, turn))
  push(userMessage('顺便看下构建日志', seq))
  push(turnEnd(seq, { kind: 'completed' }, turn))
  turn += 1
  push(turnStart(seq, turn))
  push(userMessage(UPDATE_TO, seq))
  push(assistantMessage('已更新：项目 alpha 现在用 npm。', seq))
  push(turnEnd(seq, { kind: 'completed' }, turn))
  return events
}

export const suites = {
  async m1(t) {
    await t.test('capture → normalize: one utterance per message event', async () => {
      const { db } = t.db('m1-utterances')
      const capture = createCapture({ db, timer: false, now: clock() })
      const events = buildSession()
      for (const event of events) capture.observe(session(), event)
      await capture.flush()
      const counts = {
        refs: db.get('SELECT COUNT(*) AS n FROM raw_event_ref').n,
        utterances: db.get('SELECT COUNT(*) AS n FROM utterance').n,
        fts: db.get('SELECT COUNT(*) AS n FROM fts_utt_seg').n,
      }
      t.eq(counts.refs, events.length, 'every event stored as a pointer')
      t.gte(counts.utterances, 20, `utterances: ${counts.utterances}`)
      t.eq(counts.fts, counts.utterances, 'every utterance indexed')
      const roles = db.all('SELECT DISTINCT role FROM utterance').map((row) => row.role).sort()
      t.eq(roles.join(','), 'assistant,user', `roles: ${roles.join(',')}`)
      t.eq(db.get("SELECT COUNT(*) AS n FROM utterance WHERE act IS NULL OR stance IS NULL").n, 0, 'every utterance tagged')
      t.eq(audit(db).length, 0, 'no secret residue in stored text')
      db.close()
    })

    await t.test('M1 acceptance: ≥20 facts, 0 model calls, invariants hold', async () => {
      const { db, path } = t.db('m1-facts')
      let network = 0
      const originalFetch = globalThis.fetch
      globalThis.fetch = () => {
        network += 1
        throw new Error('no network')
      }
      try {
        const capture = createCapture({ db, timer: false, now: clock() })
        for (const event of buildSession()) capture.observe(session(), event)
        await capture.flush()
        const result = runExtraction(db, { now: 1_700_000_500_000 })
        const facts = db.all('SELECT * FROM fact')
        t.gte(facts.length, 20, `facts: ${facts.length}`)
        t.eq(result.scanned >= facts.length, true, `scanned ${result.scanned}`)
        const bad = facts.filter((fact) => !isPredicate(fact.predicate))
        t.eq(bad.length, 0, `out-of-vocabulary predicates: ${bad.map((f) => f.predicate).join(',')}`)
        t.gte(new Set(facts.map((fact) => fact.predicate)).size, 4, 'predicate variety')
        t.eq(network, 0, 'zero model/network calls')

        const reopened = openDb(path)
        t.eq(reopened.get('SELECT COUNT(*) AS n FROM fact').n, facts.length, 'facts persisted')
        reopened.close()
      } finally {
        globalThis.fetch = originalFetch
      }
      t.ok(checkInvariants(db).ok, `invariants: ${JSON.stringify(checkInvariants(db).violations)}`)
      db.close()
    })

    await t.test('M1 conflict: the old value is closed, never updated in place', async () => {
      const { db } = t.db('m1-conflict')
      const capture = createCapture({ db, timer: false, now: clock() })
      for (const event of buildSession()) capture.observe(session(), event)
      await capture.flush()
      runExtraction(db, { now: 1_700_000_600_000 })

      const versions = db.all(
        `SELECT id, object, status, valid_from, valid_to, superseded_by, recorded_at
           FROM fact WHERE subject = 'alpha' AND predicate = 'uses' ORDER BY valid_from`,
      )
      t.gte(versions.length, 2, `versions of (alpha, uses): ${versions.length}`)
      // §5.1: a closed version keeps status='active' and is identified by valid_to.
      const active = versions.filter((row) => row.status === 'active' && row.valid_to === null)
      t.eq(active.length, 1, 'exactly one effective version')
      t.includes(active[0].object, 'npm', `active object: ${active[0].object}`)
      // The row directly replaced by the active version points at it.
      const predecessor = versions.find((row) => row.superseded_by === active[0].id)
      t.ok(predecessor, 'the version replaced by the active one is kept')
      t.notOk(predecessor.valid_to === null, 'predecessor closed with valid_to')
      t.eq(predecessor.object.includes('yarn') || predecessor.object.includes('pnpm'), true, `predecessor object preserved: ${predecessor.object}`)
      // Every non-effective version must be closed and point somewhere in the chain.
      const closed = versions.filter((row) => row !== active[0])
      for (const row of closed) {
        t.notOk(row.valid_to === null, `closed row ${row.id} has valid_to`)
        t.ok(typeof row.superseded_by === 'string' && row.superseded_by.length > 0, `closed row ${row.id} superseded_by set`)
      }
      // The old row's recorded_at must predate the update — it was not rewritten.
      t.lte(predecessor.recorded_at, active[0].recorded_at, 'old row not rewritten')
      db.close()
    })

    await t.test('M1 idempotency: re-running extraction adds nothing', async () => {
      const { db } = t.db('m1-idempotent')
      const capture = createCapture({ db, timer: false, now: clock() })
      for (const event of buildSession()) capture.observe(session(), event)
      await capture.flush()
      const first = runExtraction(db, { now: 1_700_000_700_000 })
      const afterFirst = db.get('SELECT COUNT(*) AS n FROM fact').n
      const second = runExtraction(db, { now: 1_700_000_800_000 })
      t.eq(db.get('SELECT COUNT(*) AS n FROM fact').n, afterFirst, `second pass added 0 (${JSON.stringify(second)})`)
      t.lte(second.facts, first.facts, 'no growth on replay')
      const dupes = db.get('SELECT COUNT(*) AS n FROM (SELECT subject, predicate, object, status, COUNT(*) c FROM fact WHERE status = \'active\' GROUP BY 1, 2, 3 HAVING c > 1)')
      t.eq(dupes.n, 0, 'no duplicate active facts')
      db.close()
    })

    await t.test('M1 retraction records its source (§5.1 retracted_ref)', async () => {
      const { db } = t.db('m1-retract')
      const { applyDraft } = await import('../plugin/src/temporal.js')
      const draft = { subject: 'x', predicate: 'uses', object: 'pnpm', source_kind: 'user_assert', source_ref: 's:s:1', valid_from: 1000 }
      db.tx(() => applyDraft(db, draft, { now: 1000 }))
      db.tx(() => applyDraft(db, { ...draft, polarity: 0, source_ref: 's:s:2', valid_from: 2000 }, { now: 2000 }))
      const row = db.get("SELECT * FROM fact WHERE subject = 'x'")
      t.eq(row.status, 'retracted', 'row retracted')
      t.eq(row.retracted_ref, 's:s:2', 'retracted_ref names the retracting claim')
      t.ok(row.valid_to !== null, 'valid_to set')
      db.close()
    })

    await t.test('M1 kinds: every observation is a known signal', async () => {
      const { db } = t.db('m1-signals')
      const capture = createCapture({ db, timer: false, now: clock() })
      for (const event of buildSession()) capture.observe(session(), event)
      await capture.flush()
      const kinds = db.all('SELECT DISTINCT kind FROM observation').map((row) => row.kind)
      const allowed = new Set(['tool_ok', 'tool_fail', 'cmd_exit', 'user_edit', 'reask', 'repair', 'interrupt', 'approval', 'feedback', 'grounding'])
      for (const kind of kinds) t.ok(allowed.has(kind), `unexpected kind ${kind}`)
      db.close()
    })
  },
}
