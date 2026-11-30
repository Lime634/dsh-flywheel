/**
 * WP2 — capture & signals (WBS T2.1–T2.7, quality gate G2).
 *
 * Suites: `wp2` (everything) plus one suite per DoD (`t2.1` … `t2.7`).
 * All tests are deterministic: injected `now()`, synthetic session events from
 * `fixtures.mjs`, temp dirs only under `.flywheel-test/` via `t.tmp()`.
 *
 * G2 evidence: hook p95 < 5 ms (T2.6 in-process + bench/capture-bench.mjs) and
 * a byte-identical replay of the same event log (T2.5).
 */

import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openDb } from '../plugin/src/db.js'
import { createCapture } from '../plugin/src/capture.js'
import { createWriteQueue } from '../plugin/src/write-queue.js'
import { fromEvent, KINDS } from '../plugin/src/signals.js'
import { redact, audit, isClean, prepareUtterance } from '../plugin/src/redact.js'
import { deadJobCount, listDeadJobs, recordCaptureDeadJobs, MAX_FLUSH_ATTEMPTS } from '../plugin/src/dead-letter.js'
import { checkInvariants } from '../plugin/src/invariants.js'
import { messageText } from '../plugin/src/text.js'
import {
  mixedLog,
  session,
  toolResult,
  commandDone,
  approvalDecided,
  feedbackRecord,
  feedbackMessagePut,
  turnEnd,
} from './fixtures.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const FIXED_NOW = 1_700_000_000_000
const fixedNow = () => FIXED_NOW
const projectRoot = join(here, '..')

/* ------------------------------------------------------------------ helpers */

function percentile(values, q) {
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1))
  return sorted[index]
}

/** Deterministic synthetic event stream (generator: 20k events without a big array). */
function* streamEvents(n, { base = FIXED_NOW } = {}) {
  for (let i = 0; i < n; i += 1) {
    const seq = i + 1
    const time = base + seq * 1000
    const turn = Math.floor(i / 8) + 1
    switch (i % 8) {
      case 0:
        yield { type: 'turn/start', seq, time, data: { turn } }
        break
      case 1:
        yield {
          type: 'user/message',
          seq,
          time,
          data: { turn, content: [{ type: 'text', text: `第 ${i} 条：继续用 pnpm 跑测试 pkg${i % 13}` }] },
        }
        break
      case 2:
        yield {
          type: 'tool/result',
          seq,
          time,
          data: {
            turn,
            step: 1,
            message: { id: `m_t_${seq}`, role: 'tool', isError: i % 16 === 0, content: [{ type: 'text', text: 'ok' }] },
            ...(i % 16 === 0 ? { error: { name: 'ToolError', code: 'E_EXIT_1' } } : {}),
          },
        }
        break
      case 3:
        yield {
          type: 'assistant/message',
          seq,
          time,
          data: { turn, step: 1, message: { id: `m_a_${seq}`, role: 'assistant', content: [{ type: 'text', text: `第 ${i} 步完成` }] }, stream: [] },
        }
        break
      case 4:
        yield { type: 'turn/end', seq, time, data: { turn, reason: { kind: 'completed' } } }
        break
      case 5:
        yield { type: 'command/done', seq, time, data: { turn, commandId: `cmd_${i}`, kind: 'success', text: 'ok' } }
        break
      case 6:
        yield { type: 'approval/decided', seq, time, data: { turn, id: `apr_${i}`, outcome: i % 2 === 0 ? 'allowed-once' : 'rejected' } }
        break
      default:
        yield { type: 'feedback/record', seq, time, data: { turn, category: i % 3 === 0 ? 'task-result' : 'product-interaction', text: `反馈 ${i}` } }
        break
    }
  }
}

function observeAll(capture, events, sess = session()) {
  const latencies = []
  for (const event of events) {
    const started = performance.now()
    const returned = capture.observe(sess, event)
    latencies.push(performance.now() - started)
    if (returned !== undefined) throw new Error(`observe() must return undefined (got ${returned})`)
  }
  return latencies
}

/** Mirror capture's recent-event window to predict the observation count exactly. */
function expectedObservationCount(events, limit = 8) {
  const recent = []
  let total = 0
  for (const event of events) {
    total += fromEvent(event, { recent }).length
    const text = event.type === 'assistant/message'
      ? messageText(event.data?.message)
      : event.type === 'user/message'
        ? messageText(event.data)
        : undefined
    recent.push({ type: event.type, text, seq: event.seq })
    while (recent.length > limit) recent.shift()
  }
  return total
}

function contentSnapshot(db) {
  return JSON.stringify({
    refs: db.all('SELECT session_id, seq, type, time, turn FROM raw_event_ref ORDER BY session_id, seq'),
    observations: db.all('SELECT id, session_id, seq, turn, kind, value, weight FROM observation ORDER BY id'),
    sessions: db.all('SELECT session_id, title, cwd, started_at, last_seq, last_event_at, event_count FROM session_meta ORDER BY session_id'),
    meta: db.all('SELECT key, value FROM meta ORDER BY key'),
  })
}

function count(db, table) {
  return Number(db.get(`SELECT COUNT(*) AS n FROM ${table}`)?.n ?? 0)
}

/**
 * A database handle whose first `failures` transactions throw. The 4th call
 * (the dead-letter write) succeeds, which is exactly the recovery path.
 */
function flakyDb(inner, { failures = MAX_FLUSH_ATTEMPTS } = {}) {
  let txCalls = 0
  return {
    get txCalls() {
      return txCalls
    },
    tx(fn) {
      txCalls += 1
      if (txCalls <= failures) throw new Error('disk I/O error (simulated)')
      return inner.tx(fn)
    },
    run: (...args) => inner.run(...args),
    get: (...args) => inner.get(...args),
    all: (...args) => inner.all(...args),
    exec: (...args) => inner.exec(...args),
    incrMeta: (...args) => inner.incrMeta(...args),
    setMeta: (...args) => inner.setMeta(...args),
    meta: (...args) => inner.meta(...args),
  }
}

/* ---------------------------------------------------------------- T2.1 tests */

async function t21(t) {
  await t.test('T2.1 capture: 100 events become 100 pointers + observations after flush', async () => {
    const { db } = t.db('t21-ingest')
    const capture = createCapture({ db, timer: false, now: fixedNow })
    const events = mixedLog(100)
    const latencies = observeAll(capture, events)
    await capture.flush()

    t.eq(count(db, 'raw_event_ref'), 100, '100 event pointers stored')
    t.eq(db.get('SELECT event_count FROM session_meta WHERE session_id = ?', session().id)?.event_count, 100, 'session_meta.event_count')
    t.eq(count(db, 'observation'), capture.stats().observations, 'observation rows match counter')
    t.eq(count(db, 'observation'), expectedObservationCount(events), 'observation rows match the pure-function prediction')
    t.gte(capture.stats().observations, 8, 'signal observations derived')
    t.eq(capture.stats().queue.depth, 0, 'buffer empty after flush')
    t.eq(capture.stats().replayed, 0, 'fresh ingest has no replays')
    t.ok(checkInvariants(db).ok, JSON.stringify(checkInvariants(db).violations))
    t.log(`100 events in ${latencies.reduce((a, b) => a + b, 0).toFixed(1)}ms total, ${capture.stats().observations} observations, ${new Set(db.all('SELECT kind FROM observation').map((row) => row.kind)).size} kinds`)
    db.close()
  })

  await t.test('T2.1 capture: observe() returns synchronously (hook never awaits)', async () => {
    const { db } = t.db('t21-sync')
    const capture = createCapture({ db, timer: false, now: fixedNow })
    const event = mixedLog(1)[0]
    const returned = capture.observe(session(), event)
    t.eq(returned, undefined, 'observe returns undefined')
    t.notOk(typeof returned?.then === 'function', 'observe is not thenable')
    // A batch-filled capture still returns synchronously: the sync sink flushes inline.
    const events = mixedLog(70)
    for (const item of events) t.eq(capture.observe(session(), item), undefined, 'observe return value under flush pressure')
    await capture.flush()
    t.eq(count(db, 'raw_event_ref'), 70, 'all 70 stored')
    db.close()
  })

  await t.test('T2.1 capture: flush row counts are exact for a partial batch', async () => {
    const { db } = t.db('t21-partial')
    const capture = createCapture({ db, timer: false, batchSize: 7, now: fixedNow })
    const events = mixedLog(20)
    const expectedObservations = expectedObservationCount(events)
    for (const event of events) capture.observe(session(), event)
    t.eq(capture.stats().queue.depth, 6, '6 events buffered (< batchSize) before flush')
    await capture.flush()
    t.eq(capture.stats().queue.depth, 0, 'flush drains the buffer')
    t.eq(count(db, 'raw_event_ref'), 20, 'row count after flush')
    t.eq(count(db, 'observation'), expectedObservations, 'observation row count after flush')
    db.close()
  })

  await t.test('T2.1 capture: handler never throws on malformed events', async () => {
    const { db } = t.db('t21-malformed')
    const capture = createCapture({ db, timer: false, now: fixedNow })
    const throwing = { type: 'user/message', get seq() { throw new Error('boom') }, data: {} }
    const inputs = [
      [session(), undefined],
      [session(), null],
      [session(), {}],
      [session(), { seq: 'nope', type: 'user/message' }],
      [session(), { seq: 1 }],
      [session(), throwing],
      [undefined, { seq: 2, type: 'user/message', data: { content: [] } }],
    ]
    for (const [index, [sess, event]] of inputs.entries()) {
      let thrown
      try {
        capture.observe(sess, event)
      } catch (error) {
        thrown = error
      }
      t.eq(thrown, undefined, `observe threw for malformed input #${index}`)
    }
    await capture.flush()
    t.gte(capture.stats().errors, 4, 'malformed events counted as errors')
    // An unknown session id is still captured (degraded, not thrown).
    t.eq(count(db, 'raw_event_ref'), 1, 'valid-but-sessionless event captured')
    db.close()
  })

  await t.test('T2.1 capture: disabled capture is a no-op', async () => {
    const { db } = t.db('t21-disabled')
    const capture = createCapture({ db, enabled: false, timer: false, now: fixedNow })
    observeAll(capture, mixedLog(10))
    await capture.flush()
    t.eq(count(db, 'raw_event_ref'), 0, 'nothing stored when disabled')
    t.eq(capture.stats().events, 0, 'disabled observe does not count')
    db.close()
  })
}

/* ---------------------------------------------------------------- T2.2 tests */

async function t22(t) {
  const seen = new Set()
  const record = (observations) => {
    for (const item of observations) seen.add(item.kind)
    return observations
  }
  const userEvent = (text, seq, turn) => ({ type: 'user/message', seq, time: FIXED_NOW, data: { turn, content: [{ type: 'text', text }] } })
  const assistantRecent = (text) => [{ type: 'assistant/message', text, seq: 90 }]

  await t.test('T2.2 signals: tool_ok / tool_fail (isError, structured error, timeout)', async () => {
    const ok = record(fromEvent(toolResult({ seq: 5, isError: false }), {}))
    t.eq(ok.length, 1, 'one observation')
    t.eq(ok[0].kind, 'tool_ok', 'kind')
    t.eq(ok[0].weight, 0.5, 'weight')
    t.eq(ok[0].turn, 1, 'turn')

    const fail = record(fromEvent(toolResult({ seq: 6, isError: true, code: 'E_EXIT_1' }), {}))
    t.eq(fail[0].kind, 'tool_fail', 'error kind')
    t.eq(fail[0].weight, 1, 'error weight')
    t.eq(fail[0].value, 'E_EXIT_1', 'error code stored')
    t.eq(fail[0].turn, 1, 'error turn')

    const timeout = record(fromEvent({ type: 'tool/result', seq: 7, time: FIXED_NOW, data: { turn: 2, message: { isError: false }, timeout: true } }, {}))
    t.eq(timeout[0].kind, 'tool_fail', 'timeout is a failure')
    t.eq(timeout[0].value, 'timeout', 'timeout value')
  })

  await t.test('T2.2 signals: cmd_exit (success/error + exitCode + command hash)', async () => {
    const success = record(fromEvent(commandDone(10, 'success'), {}))
    t.eq(success[0].kind, 'cmd_exit', 'kind')
    t.eq(success[0].weight, 1, 'success weight')
    t.ok(success[0].value.startsWith('0:'), `success value ${success[0].value}`)
    t.eq(success[0].value.length, '0:'.length + 8, 'value carries an 8-char command hash')

    const error = record(fromEvent(commandDone(11, 'error'), {}))
    t.eq(error[0].kind, 'cmd_exit', 'error kind')
    t.eq(error[0].weight, 1.5, 'error weight')
    t.ok(error[0].value.startsWith('1:'), `error value ${error[0].value}`)

    const explicit = record(fromEvent({ type: 'command/done', seq: 12, time: FIXED_NOW, data: { turn: 9, commandId: 'c_12', exitCode: 2 } }, {}))
    t.eq(explicit[0].weight, 1.5, 'non-zero exit weight')
    t.ok(explicit[0].value.startsWith('2:'), `exitCode preserved: ${explicit[0].value}`)
    t.eq(explicit[0].turn, 9, 'turn from data')
  })

  await t.test('T2.2 signals: user_edit (message-put rating, message-delete)', async () => {
    const negative = record(fromEvent(feedbackMessagePut(20, 'down'), {}))
    t.eq(negative[0].kind, 'user_edit', 'kind')
    t.eq(negative[0].weight, 2, 'negative rating weight')
    t.includes(negative[0].value, 'down:', 'rating stored')

    const positive = record(fromEvent(feedbackMessagePut(21, 'positive'), {}))
    t.eq(positive[0].kind, 'user_edit', 'kind')
    t.eq(positive[0].weight, 1, 'positive rating weight')

    const deleted = record(fromEvent({ type: 'feedback/message-delete', seq: 22, time: FIXED_NOW, data: { sessionId: session().id, messageId: 'm_a_1' } }, {}))
    t.eq(deleted[0].kind, 'user_edit', 'delete kind')
    t.eq(deleted[0].weight, 2, 'delete weight')
    t.includes(deleted[0].value, 'deleted:', 'delete marker')
  })

  await t.test('T2.2 signals: reask / repair (corrective neighbours, weight ×2)', async () => {
    const reask = record(fromEvent(userEvent('没听懂，能再说一遍吗', 30, 3), {}))
    t.eq(reask[0].kind, 'reask', 'kind')
    t.eq(reask[0].weight, 2, 'weight')
    t.eq(reask[0].turn, 3, 'turn')

    const repair = record(fromEvent(userEvent('不对，应该是 pnpm 不是 uv', 31, 4), { recent: assistantRecent('已经用 uv 安装完成') }))
    t.eq(repair[0].kind, 'repair', 'kind')
    t.eq(repair[0].weight, 2, 'weight')
    t.eq(repair[0].turn, 4, 'turn')

    // The same marker before any assistant answer is a re-ask, not a repair.
    const noAnswer = record(fromEvent(userEvent('不对，应该是 pnpm', 32, 1), {}))
    t.eq(noAnswer[0].kind, 'reask', 'marker without an answer → reask')

    // A plain instruction is not a correction (no marker word at all).
    t.eq(record(fromEvent(userEvent('跑一下 pnpm test 看看结果', 33, 5), {})).length, 0, 'no false reask on plain command')
  })

  await t.test('T2.2 signals: interrupt (interrupted reason + completed turn without assistant)', async () => {
    const aborted = record(fromEvent(turnEnd(40, { kind: 'interrupted' }, 3), {}))
    t.eq(aborted[0].kind, 'interrupt', 'kind')
    t.eq(aborted[0].weight, 1, 'weight')
    t.eq(aborted[0].value, 'interrupted', 'reason')
    t.eq(aborted[0].turn, 3, 'turn')

    const silent = record(fromEvent(turnEnd(41, { kind: 'completed' }, 4), { recent: [{ type: 'turn/start', seq: 39 }, { type: 'tool/result', seq: 40 }] }))
    t.eq(silent[0].kind, 'interrupt', 'completed without assistant/message is an interrupt')
    t.eq(silent[0].value, 'no_assistant_message', 'value')

    const normal = fromEvent(turnEnd(42, { kind: 'completed' }, 5), { recent: [{ type: 'turn/start', seq: 41 }, { type: 'assistant/message', text: '完成', seq: 42 }] })
    t.eq(normal.length, 0, 'normal completed turn yields no interrupt')

    const failed = record(fromEvent(turnEnd(43, { kind: 'error', error: { code: 'X' } }, 6), {}))
    t.eq(failed[0].kind, 'interrupt', 'error turn is an interrupt')
  })

  await t.test('T2.2 signals: approval (deny weight ×2, fail-closed)', async () => {
    const allowed = record(fromEvent(approvalDecided(50, 'allowed-once'), {}))
    t.eq(allowed[0].kind, 'approval', 'kind')
    t.eq(allowed[0].weight, 1, 'allow weight')
    t.eq(allowed[0].value, 'allowed-once', 'outcome stored')

    const rejected = record(fromEvent(approvalDecided(51, 'rejected'), {}))
    t.eq(rejected[0].weight, 2, 'deny weight ×2')

    const unavailable = record(fromEvent(approvalDecided(52, 'unavailable'), {}))
    t.eq(unavailable[0].weight, 2, 'unavailable fails closed (weight ×2)')

    const cancelled = record(fromEvent(approvalDecided(53, 'cancelled'), {}))
    t.eq(cancelled[0].weight, 2, 'cancelled is deny-ish')
  })

  await t.test('T2.2 signals: feedback (negative category weight ×3, text hashed not stored)', async () => {
    const security = record(fromEvent(feedbackRecord(60, { category: 'security-privacy-permission', text: '不要读那个文件，里面是密码' }), {}))
    t.eq(security[0].kind, 'feedback', 'kind')
    t.eq(security[0].weight, 3, 'security/privacy weight ×3')
    t.includes(security[0].value, 'security-privacy-permission:', 'category prefix')
    t.notOk(security[0].value.includes('密码'), 'feedback text is never stored verbatim')
    t.eq(security[0].value.split(':')[1].length, 8, 'text replaced by 8-char hash')

    const taskResult = record(fromEvent(feedbackRecord(61, { category: 'task-result', text: '工具失败处理得不错' }), {}))
    t.eq(taskResult[0].weight, 3, 'task-result weight ×3')

    const neutral = record(fromEvent(feedbackRecord(62, { category: 'product-interaction' }), {}))
    t.eq(neutral[0].weight, 1, 'neutral category weight 1')
  })

  await t.test('T2.2 signals: grounding (restated conclusion, positive)', async () => {
    const grounding = record(fromEvent(userEvent('OK so the build command is pnpm test --filter core, got it', 70, 5), {
      recent: assistantRecent('The build command is pnpm test --filter core.'),
    }))
    t.eq(grounding[0].kind, 'grounding', 'kind')
    t.eq(grounding[0].weight, 1, 'positive weight')
    t.eq(grounding[0].turn, 5, 'turn')

    const unrelated = fromEvent(userEvent('明天把文档补一下', 71, 6), { recent: assistantRecent('The build command is pnpm test --filter core.') })
    t.eq(unrelated.length, 0, 'unrelated follow-up is not grounding')
  })

  await t.test('T2.2 signals: 10/10 kinds covered, pure and deterministic', async () => {
    t.eq(KINDS.length, 10, 'frozen KINDS list')
    const missing = KINDS.filter((kind) => !seen.has(kind))
    t.eq(missing.length, 0, `kinds without a positive assertion: ${missing.join(',')}`)
    const event = userEvent('不对，应该是 pnpm', 80, 7)
    const ctx = { recent: assistantRecent('已经用 uv 安装完成') }
    t.eq(JSON.stringify(fromEvent(event, ctx)), JSON.stringify(fromEvent(event, ctx)), 'deterministic output')
    t.eq(fromEvent({ type: 'meta/unknown', seq: 81, data: {} }, {}).length, 0, 'unknown event → no observation')
    t.eq(fromEvent(undefined, {}).length, 0, 'missing event → no observation')
  })
}

/* ---------------------------------------------------------------- T2.3 tests */

// Token-shaped strings are assembled at runtime: GitHub push protection blocks
// fixtures that contain literal credentials, even fake ones.
const FAKE = {
  openai: ['sk', 'proj', 'abcdefghijklmnopqrstuvwx123456'].join('-'),
  github: ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_'),
  slack: ['xoxb', '123456789012', 'abcdefghijklmnop'].join('-'),
  jwtHeader: ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'].join(''),
  jwt: ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'].join('.'),
}

const SECRET_SAMPLES = [
  { kind: 'openai_sk', text: `调用 OpenAI 时用了 ${FAKE.openai} 这个 key`, leak: FAKE.openai },
  { kind: 'github_pat', text: `github token 是 ${FAKE.github}`, leak: FAKE.github },
  { kind: 'aws_akid', text: '配置里写着 AKIAIOSFODNN7EXAMPLE', leak: 'AKIAIOSFODNN7EXAMPLE' },
  { kind: 'pem_header', text: '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234567890abcdef\n-----END RSA PRIVATE KEY-----', leak: 'MIIEowIBAAKCAQEA1234567890abcdef' },
  { kind: 'env_line', text: 'DATABASE_URL=postgres://app:secretpass@db.internal:5432/prod', leak: 'postgres://app:secretpass@db.internal:5432/prod' },
  { kind: 'bearer', text: `请求头 Authorization: Bearer ${FAKE.jwtHeader}.payload.sig`, leak: `${FAKE.jwtHeader}.payload.sig` },
  { kind: 'password', text: '数据库 password=Hunter2! 不要外传', leak: 'Hunter2!' },
  { kind: 'password', text: '{"password":"s3cr3t-value-42"}', leak: 's3cr3t-value-42' },
  { kind: 'secret_assignment', text: 'client_secret = "AbCdEf0123456789XyZ"', leak: 'AbCdEf0123456789XyZ' },
  { kind: 'email', text: '联系 zhang.san+dev@example.com 处理', leak: 'zhang.san+dev@example.com' },
  { kind: 'phone_cn', text: '手机号 13812345678 打给我', leak: '13812345678' },
  { kind: 'id_card_cn', text: '身份证 11010119900307123X 已登记', leak: '11010119900307123X' },
  { kind: 'bank_card', text: '卡号 6222 0000 1111 2222 尾号', leak: '6222 0000 1111 2222' },
  { kind: 'home_path', text: '日志在 /home/lime/projects/app/build.log', leak: '/home/lime' },
  { kind: 'user_at_host', text: 'lime@devbox:~$ tail -f app.log', leak: 'lime@devbox' },
  { kind: 'high_entropy', text: '响应里回显了 Zx8Qm2Lp9Rt4Vw7Ks1Nb5Hc3Jd6Fg0A 这个串', leak: 'Zx8Qm2Lp9Rt4Vw7Ks1Nb5Hc3Jd6Fg0A' },
  { kind: 'high_entropy', text: 'aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', leak: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' },
  { kind: 'jwt', text: `JWT 是 ${FAKE.jwt}`, leak: FAKE.jwtHeader },
  { kind: 'slack_token', text: `slack token ${FAKE.slack} 泄露`, leak: FAKE.slack },
  { kind: 'pem_header', text: '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU=\n-----END OPENSSH PRIVATE KEY-----', leak: 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmU=' },
]

const NORMAL_SAMPLES = [
  '今天把 pnpm 依赖装好了，测试也过了。',
  'The build command is pnpm test --filter core; all 42 tests passed.',
  '版本号 v1.2.3，发布分支 release/2026-11。',
  '把 timeout 从 30s 调整到 60s，重试 3 次。',
  '项目根目录是 dsh-workspace/flywheel（相对路径，不是绝对路径）。',
  'npm install --no-frozen-lockfile 之后 lockfile 生成了。',
  '函数 estimateTokens 按 CJK 与拉丁字符比例估算 token 数。',
  '用 Intl.Segmenter("zh", {granularity:"word"}) 做中文分词。',
  '这个方案的风险是 4 GB 显存不够跑 0.6B 的 QLoRA。',
  '明天 10:30 继续看 FTS5 的 df 剪枝效果，记得带上 bench 报告。',
]

async function t23(t) {
  await t.test('T2.3 redact: 20 secret/PII samples, 0 leaks', async () => {
    t.eq(SECRET_SAMPLES.length, 20, 'sample count')
    const failures = []
    for (const sample of SECRET_SAMPLES) {
      const { text, hits } = redact(sample.text)
      const kinds = hits.map((hit) => hit.kind)
      if (text.includes(sample.leak)) failures.push({ leak: sample.leak, kinds, text })
      if (!kinds.includes(sample.kind)) failures.push({ expected: sample.kind, kinds, text })
      const shapeOk = sample.kind === 'home_path' || sample.kind === 'user_at_host' ? text !== sample.text : text.includes('«redacted:')
      if (!shapeOk) failures.push({ reason: 'mask marker missing', text })
    }
    t.eq(failures.length, 0, `redaction failures: ${JSON.stringify(failures.slice(0, 3))}`)
    const covered = new Set(SECRET_SAMPLES.map((sample) => sample.kind))
    t.gte(covered.size, 12, `distinct rule kinds covered: ${[...covered].join(',')}`)
    t.log(`${SECRET_SAMPLES.length}/${SECRET_SAMPLES.length} samples masked across ${covered.size} rule kinds, 0 leaks`)
    // §6.3 asks for `user@host` masking beyond a shell prompt too (ssh targets).
    const ssh = redact('ssh deploy@buildhost -p 22')
    t.ok(ssh.hits.some((hit) => hit.kind === 'user_at_host'), `ssh target masked: ${JSON.stringify(ssh.text)}`)
    t.notOk(ssh.text.includes('deploy@buildhost'), 'ssh target value not stored')
  })

  await t.test('T2.3 redact: 10 normal texts, 0 false positives', async () => {
    t.eq(NORMAL_SAMPLES.length, 10, 'sample count')
    for (const text of NORMAL_SAMPLES) {
      const result = redact(text)
      t.eq(result.hits.length, 0, `false positive on ${JSON.stringify(text)}: ${JSON.stringify(result.hits)}`)
      t.eq(result.text, text, 'normal text is unchanged')
      t.eq(isClean(text), true, 'isClean agrees')
    }
  })

  await t.test('T2.3 redact: fingerprints link repeats without storing the value', async () => {
    const secret = ['sk','abcdefghijklmnopqrstuvwx0000'].join('-')
    const first = redact(`token ${secret}`)
    const second = redact(`again ${secret}`)
    t.eq(first.hits[0].fingerprint, second.hits[0].fingerprint, 'same secret → same fingerprint')
    t.ok(first.text.includes(`«redacted:openai_sk:${first.hits[0].fingerprint}»`), 'mask carries the fingerprint')
    t.notOk(first.text.includes(secret), 'value not stored')
    t.eq(redact(`token ${secret}`).text, first.text, 'masked form is stable for the same input')
    t.eq(redact(first.text).hits.length, 0, 'redaction is idempotent (audit cannot re-flag its own output)')
    t.eq(redact('没有任何秘密的正常文本。').hits.length, 0, 'clean text has no hits')
  })

  await t.test('T2.3 audit(db): stored utterance.text has zero residue', async () => {
    const { db } = t.db('t23-audit')
    let seq = 0
    for (const sample of SECRET_SAMPLES) {
      seq += 1
      const { row } = prepareUtterance({
        id: `u_${seq}`,
        session_id: session().id,
        seq,
        role: 'user',
        text: sample.text,
        created_at: FIXED_NOW,
      })
      db.run('INSERT INTO utterance(id, session_id, seq, role, text, created_at) VALUES (?, ?, ?, ?, ?, ?)', row.id, row.session_id, row.seq, row.role, row.text, row.created_at)
    }
    t.eq(count(db, 'utterance'), 20, '20 utterances stored')
    t.eq(audit(db).length, 0, 'audit finds no secret/PII residue')

    // Negative control: a write path that bypasses redact() must be caught.
    db.run('INSERT INTO utterance(id, session_id, seq, role, text, created_at) VALUES (?, ?, ?, ?, ?, ?)', 'u_bypass', session().id, 99, 'user', 'sk-bypass-abcdefghijklmnopqrstuvwx', FIXED_NOW)
    const leaks = audit(db)
    t.eq(leaks.length, 1, 'audit catches a bypass')
    t.eq(leaks[0].id, 'u_bypass', 'leaking row identified')
    t.ok(leaks[0].hits.includes('openai_sk'), `leak kind: ${leaks[0].hits}`)
    db.run('DELETE FROM utterance WHERE id = ?', 'u_bypass')
    t.eq(audit(db).length, 0, 'audit clean again after removal')
    db.close()
  })
}

/* ---------------------------------------------------------------- T2.4 tests */

async function t24(t) {
  await t.test('T2.4 backpressure: 20,000 events through a real db, bounded RSS, no loss', async () => {
    const { db } = t.db('t24-backpressure')
    const capture = createCapture({ db, timer: false, batchSize: 256, maxBuffer: 10000, now: fixedNow })
    const rssBefore = process.memoryUsage().rss
    let observed = 0
    for (const event of streamEvents(20_000)) {
      capture.observe(session(), event)
      observed += 1
    }
    await capture.flush()
    const rssAfter = process.memoryUsage().rss
    const stats = capture.stats()
    const rssDeltaMb = (rssAfter - rssBefore) / 1024 / 1024

    t.eq(observed, 20_000, 'events injected')
    t.eq(count(db, 'raw_event_ref'), 20_000, 'all 20k events stored')
    t.eq(stats.dropped, 0, 'nothing dropped without pressure')
    t.eq(stats.queue.depth, 0, 'buffer drained')
    t.lte(stats.queue.maxDepth, stats.queue.maxBuffer, `maxDepth ${stats.queue.maxDepth} ≤ maxBuffer ${stats.queue.maxBuffer}`)
    t.lte(rssDeltaMb, 120, `RSS grew ${rssDeltaMb.toFixed(1)} MB while ingesting 20k events`)
    t.ok(checkInvariants(db).ok, JSON.stringify(checkInvariants(db).violations))
    t.log(`20k events: rss +${rssDeltaMb.toFixed(1)}MB, depth ${stats.queue.depth}, maxDepth ${stats.queue.maxDepth}, dropped ${stats.dropped}`)
    db.close()
  })

  await t.test('T2.4 backpressure: a failing sink drops oldest items, never grows past maxBuffer', async () => {
    const maxBuffer = 1000
    const pushed = 20_000
    const queue = createWriteQueue({
      flush: () => {
        throw new Error('sink unavailable (simulated)')
      },
      maxBuffer,
      batchSize: maxBuffer,
      flushMs: 60_000,
      timer: false,
      now: fixedNow,
    })
    const rssBefore = process.memoryUsage().rss
    let rejected = 0
    for (let i = 0; i < pushed; i += 1) {
      if (!queue.push({ seq: i, type: 'user/message', data: { text: `事件 ${i}` } })) rejected += 1
    }
    const rssAfter = process.memoryUsage().rss
    const stats = queue.stats()
    t.lte(stats.maxDepth, maxBuffer, `maxDepth ${stats.maxDepth} ≤ maxBuffer ${maxBuffer}`)
    t.ok(rejected > 0, 'pressure rejected pushes')
    t.eq(stats.pushed, stats.flushedItems + stats.dropped + stats.depth, 'accounting: pushed = flushed + dropped + depth')
    t.eq(stats.pushed, pushed, 'every push counted')
    t.lte((rssAfter - rssBefore) / 1024 / 1024, 80, `RSS grew ${((rssAfter - rssBefore) / 1024 / 1024).toFixed(1)} MB`)
    t.log(`failing sink: maxDepth=${stats.maxDepth} (cap ${maxBuffer}), dropped=${stats.dropped}, flushed=${stats.flushedItems}, depth=${stats.depth}`)
  })

  await t.test('T2.4 dead-letter: three consecutive flush failures park events in dead_job', async () => {
    const { db: inner } = t.db('t24-deadletter')
    const db = flakyDb(inner)
    const capture = createCapture({ db, timer: false, batchSize: 4, maxFlushAttempts: MAX_FLUSH_ATTEMPTS, now: fixedNow })
    const events = mixedLog(6)
    for (const event of events) capture.observe(session(), event)
    await capture.flush()

    const stats = capture.stats()
    t.eq(stats.flushFailures, 3, 'three consecutive flush failures counted')
    t.eq(stats.deadLettered, 4, 'the failed batch went to dead_job')
    t.eq(deadJobCount(inner), 4, 'dead_job row count')
    t.eq(count(inner, 'raw_event_ref'), 2, 'the following batch still writes')
    const dead = listDeadJobs(inner)
    t.eq(dead.length, 4, 'listDeadJobs rows')
    for (const row of dead) {
      t.eq(row.attempts, 3, 'attempts recorded')
      t.includes(row.last_error, 'disk I/O error', 'last_error recorded')
      t.eq(row.kind, 'capture', 'kind')
      t.eq(typeof row.payload, 'object', 'payload parsed as JSON pointers')
      t.eq(
        JSON.stringify(Object.keys(row.payload).sort()),
        JSON.stringify(['seq', 'session_id', 'time', 'turn', 'type']),
        'payload holds pointers only (no event body)',
      )
      t.eq(row.created_at, FIXED_NOW, 'created_at uses the injected clock')
    }
    // The dead-lettered events never reached raw_event_ref.
    const parkedSeqs = dead.map((row) => row.payload.seq).sort((a, b) => a - b)
    const storedSeqs = inner.all('SELECT seq FROM raw_event_ref ORDER BY seq').map((row) => row.seq).sort((a, b) => a - b)
    t.eq(JSON.stringify(parkedSeqs), JSON.stringify([1, 2, 3, 4]), 'first batch parked')
    t.eq(JSON.stringify(storedSeqs), JSON.stringify([5, 6]), 'second batch stored')
    // Idempotent: re-parking the same failing events replaces the same rows.
    const retryItems = events.slice(0, 4).map((event) => ({ session: session(), sessionId: session().id, event }))
    recordCaptureDeadJobs(inner, retryItems, { error: new Error('disk I/O error (again)'), now: fixedNow })
    t.eq(deadJobCount(inner), 4, 'replayed dead letters replace rather than duplicate')
    t.eq(listDeadJobs(inner).every((row) => row.attempts === 3), true, 'attempts stay at 3 on replace')
    t.log(`dead_job rows=${deadJobCount(inner)}, attempts=3, last_error="${dead[0].last_error}", payload keys=${Object.keys(dead[0].payload).join(',')}`)
    inner.close()
  })
}

/* ---------------------------------------------------------------- T2.5 tests */

async function t25(t) {
  await t.test('T2.5 idempotency: replaying the same log leaves the database byte-identical', async () => {
    const { db, path } = t.db('t25-replay')
    const events = mixedLog(100)
    const first = createCapture({ db, timer: false, batchSize: 64, now: fixedNow })
    for (const event of events) first.observe(session(), event)
    await first.flush()
    const before = contentSnapshot(db)
    const countsBefore = {
      refs: count(db, 'raw_event_ref'),
      observations: count(db, 'observation'),
      sessions: count(db, 'session_meta'),
    }

    // Second delivery of the exact same log on the same handle.
    const second = createCapture({ db, timer: false, batchSize: 64, now: fixedNow })
    for (const event of events) second.observe(session(), event)
    await second.flush()
    t.eq(second.stats().replayed, 100, 'every event recognised as a replay')
    t.eq(second.stats().observations, 0, 'no new observations')
    t.eq(contentSnapshot(db), before, 'raw_event_ref/observation/session_meta/meta unchanged')

    // Third delivery after a reopen (the realistic restart path).
    db.close()
    const reopened = openDb(path)
    const third = createCapture({ db: reopened, timer: false, batchSize: 64, now: fixedNow })
    for (const event of events) third.observe(session(), event)
    await third.flush()
    t.eq(contentSnapshot(reopened), before, 'unchanged (every table) after reopen + replay')
    t.log('100 events replayed twice (once after reopen): raw_event_ref/observation/session_meta/meta identical')
    t.eq(
      JSON.stringify({ refs: count(reopened, 'raw_event_ref'), observations: count(reopened, 'observation'), sessions: count(reopened, 'session_meta') }),
      JSON.stringify(countsBefore),
      'counts unchanged',
    )
    t.ok(checkInvariants(reopened).ok, JSON.stringify(checkInvariants(reopened).violations))
    reopened.close()
  })

  await t.test('T2.5 idempotency: duplicate delivery inside one batch is collapsed', async () => {
    const { db } = t.db('t25-dup')
    const capture = createCapture({ db, timer: false, batchSize: 1000, now: fixedNow })
    const [event] = mixedLog(1)
    for (let i = 0; i < 50; i += 1) capture.observe(session(), event)
    await capture.flush()
    t.eq(count(db, 'raw_event_ref'), 1, 'one pointer')
    t.eq(capture.stats().replayed, 49, '49 duplicates counted')
    db.close()
  })
}

/* ---------------------------------------------------------------- T2.6 tests */

async function t26(t) {
  await t.test('T2.6 latency: 1,000 observe() calls, p95 < 5 ms (gate G2)', async () => {
    const { db } = t.db('t26-latency')
    const capture = createCapture({ db, timer: false, batchSize: 64, now: fixedNow })
    const events = mixedLog(1000)
    const latencies = observeAll(capture, events)
    await capture.flush()

    const p50 = percentile(latencies, 0.5)
    const p95 = percentile(latencies, 0.95)
    const p99 = percentile(latencies, 0.99)
    t.eq(latencies.length, 1000, 'samples')
    t.lte(p95, 5, `capture hook p95 ${p95.toFixed(3)}ms must be < 5ms`)
    t.lte(p99, 20, `capture hook p99 ${p99.toFixed(3)}ms`)
    t.eq(count(db, 'raw_event_ref'), 1000, 'all measured events stored')
    t.log(`observe p50=${p50.toFixed(3)}ms p95=${p95.toFixed(3)}ms p99=${p99.toFixed(3)}ms (n=${latencies.length})`)
    db.close()
  })

  await t.test('T2.6 latency: bench script exists and is self-contained', async () => {
    const bench = join(projectRoot, 'bench', 'capture-bench.mjs')
    t.ok(existsSync(bench), 'bench/capture-bench.mjs exists')
    const source = readFileSync(bench, 'utf8')
    t.includes(source, 'p95', 'bench reports p95')
    t.includes(source, 'p99', 'bench reports p99')
    t.includes(source, 'observe', 'bench measures observe()')
    t.includes(source, 'p95 < 5', 'bench states the G2 threshold')
  })
}

/* ---------------------------------------------------------------- T2.7 tests */

async function t27(t) {
  await t.test('T2.7 privacy doc: user-readable, complete and accurate', async () => {
    const doc = join(projectRoot, 'docs', 'privacy.md')
    t.ok(existsSync(doc), 'docs/privacy.md exists')
    const text = readFileSync(doc, 'utf8')
    for (const needle of ['采集哪些字段', '永不入库', '打码', 'audit', 'purge', 'TTL', 'sk-', '邮箱', '手机号', '身份证', '银行卡', '私钥', '原始事件只存指针']) {
      t.includes(text, needle, `privacy doc mentions ${JSON.stringify(needle)}`)
    }
    t.includes(text, 'redact.audit', 'audit entry point documented')
    t.includes(text, '/flywheel purge', 'purge command documented')
    t.ok(text.length > 1500, `doc length ${text.length}`)
  })
}

/* ------------------------------------------------------------------- suites */

export const suites = {
  async wp2(t) {
    await t21(t)
    await t22(t)
    await t23(t)
    await t24(t)
    await t25(t)
    await t26(t)
    await t27(t)
  },
  't2.1': t21,
  't2.2': t22,
  't2.3': t23,
  't2.4': t24,
  't2.5': t25,
  't2.6': t26,
  't2.7': t27,
}
