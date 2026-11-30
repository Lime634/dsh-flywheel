/**
 * Synthetic session events — the shared fixture surface for every suite.
 *
 * Shapes mirror the installed DSH session vocabulary (verified against
 * dsh-session/dsh-commands/dsh-user-approval type declarations), so the
 * capture layer is exercised with exactly what the harness emits.
 */

export const SESSION = Object.freeze({ id: 'sess_flywheel_test', title: 'flywheel fixture', cwd: '/work/fixture', startedAt: 1_700_000_000_000 })

export function session(overrides = {}) {
  return { ...SESSION, ...overrides }
}

let clock = 1_700_000_000_000
export function nextTime(step = 1000) {
  clock += step
  return clock
}

export function resetClock(start = 1_700_000_000_000) {
  clock = start
}

function message(text, id) {
  return { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
}

export function userMessage(text, seq, time = nextTime()) {
  return { type: 'user/message', seq, time, data: { ...message(text, `m_u_${seq}`), role: 'user' } }
}

export function assistantMessage(text, seq, time = nextTime()) {
  return {
    type: 'assistant/message',
    seq,
    time,
    data: {
      turn: 1,
      step: 1,
      message: { id: `m_a_${seq}`, role: 'assistant', source: { kind: 'model', provider: 'fixture', model: 'fixture' }, content: [{ type: 'text', text }] },
      stream: [],
    },
  }
}

export function assistantDeliberates(text, seq, time = nextTime()) {
  return assistantMessage(text, seq, time)
}

export function toolResult({ seq, time = nextTime(), isError = false, code, text = 'ok', name = 'bash' } = {}) {
  const data = {
    turn: 1,
    step: 1,
    message: {
      id: `m_t_${seq}`,
      role: 'tool',
      source: { kind: 'tool', name },
      toolCallId: `c_${seq}`,
      isError,
      content: [{ type: 'text', text }],
    },
  }
  if (isError) data.error = { name: 'ToolError', code: code ?? 'E_TOOL_FAIL', reason: text }
  return { type: 'tool/result', seq, time, data }
}

export function toolCall(seq, name = 'bash', args = '{"cmd":"npm test"}', time = nextTime()) {
  return { type: 'tool/call', seq, time, data: { turn: 1, step: 1, callId: `c_${seq}`, name, arguments: args } }
}

export function commandRun(seq, command = 'flywheel', time = nextTime()) {
  return { type: 'command/run', seq, time, data: { commandId: `cmd_${seq}`, name: command, args: '', source: 'user' } }
}

export function commandDone(seq, kind = 'success', text = '', time = nextTime()) {
  return { type: 'command/done', seq, time, data: { commandId: `cmd_${seq}`, kind, text } }
}

export function approvalDecided(seq, outcome = 'allowed-once', time = nextTime()) {
  return { type: 'approval/decided', seq, time, data: { id: `apr_${seq}`, outcome } }
}

export function feedbackRecord(seq, { category = 'task-result', text } = {}, time = nextTime()) {
  return { type: 'feedback/record', seq, time, data: { category, text } }
}

export function feedbackMessagePut(seq, rating = 'up', time = nextTime()) {
  return {
    type: 'feedback/message-put',
    seq,
    time,
    data: { sessionId: SESSION.id, item: { messageId: `m_a_${seq}`, rating, note: '', category: 'other', version: 1, createdAt: time, updatedAt: time } },
  }
}

export function turnStart(seq, turn = 1, time = nextTime()) {
  return { type: 'turn/start', seq, time, data: { turn } }
}

export function turnEnd(seq, reason = { kind: 'completed' }, turn = 1, time = nextTime()) {
  return { type: 'turn/end', seq, time, data: { turn, reason } }
}

export function stepStart(seq, turn = 1, step = 1, time = nextTime()) {
  return { type: 'step/start', seq, time, data: { turn, step } }
}

export function stepEnd(seq, turn = 1, step = 1, time = nextTime()) {
  return { type: 'step/end', seq, time, data: { turn, step } }
}

/**
 * A deterministic mixed log. `n` events with every signal kind represented at
 * least once in the first ~20 events.
 */
export function mixedLog(n = 100, { sessionId = SESSION.id } = {}) {
  resetClock()
  const events = []
  const push = (event) => {
    if (events.length < n) events.push(event)
  }
  // Fixed prologue that covers all signal kinds, then filler.
  let seq = 1
  push(turnStart(seq++))
  push(userMessage('帮我用 uv 装一下依赖', seq++))
  push(stepStart(seq++))
  push(toolCall(seq++))
  push(toolResult({ seq: seq++, isError: false }))
  push(assistantMessage('已经用 uv 安装完成，顺便跑了测试。', seq++))
  push(stepEnd(seq++))
  push(turnEnd(seq++))
  push(turnStart(seq++, 2))
  push(userMessage('不对，我说的是 pnpm 不是 uv', seq++))
  push(stepStart(seq++, 2, 1))
  push(toolCall(seq++, 'bash', '{"cmd":"pnpm install"}'))
  push(toolResult({ seq: seq++, isError: true, code: 'E_EXIT_1', text: 'ERR_PNPM_NO_LOCKFILE' }))
  push(assistantMessage('pnpm 缺少 lockfile，我先用 pnpm install --no-frozen-lockfile 重试。', seq++))
  push(stepEnd(seq++, 2, 1))
  push(approvalDecided(seq++, 'allowed-once'))
  push(turnEnd(seq++, { kind: 'completed' }, 2))
  push(turnStart(seq++, 3))
  push(userMessage('刚才那句 pnpm 缺少 lockfile 是重点，记一下', seq++))
  push(feedbackRecord(seq++, { category: 'task-result', text: '工具失败处理得不错' }))
  push(toolCall(seq++, 'bash'))
  push(toolResult({ seq: seq++, isError: false }))
  push(stepStart(seq++, 3, 1))
  push(stepEnd(seq++, 3, 1))
  push(turnEnd(seq++, { kind: 'interrupted' }, 3))
  push(turnStart(seq++, 4))
  push(commandRun(seq++, 'flywheel'))
  push(commandDone(seq++, 'success', 'ok'))
  push(approvalDecided(seq++, 'rejected'))
  push(feedbackRecord(seq++, { category: 'security-privacy-permission', text: '不要读那个文件' }))
  push(feedbackMessagePut(seq++, 'down'))
  push(turnEnd(seq++, { kind: 'completed' }, 4))
  push(turnStart(seq++, 5))
  push(stepStart(seq++, 5, 1))
  push(assistantMessage('总结：项目用 pnpm，测试命令是 pnpm test。', seq++))
  push(stepEnd(seq++, 5, 1))
  push(turnEnd(seq++, { kind: 'completed' }, 5))

  while (events.length < n) {
    const turn = Math.floor(events.length / 8) + 6
    const base = seq++
    push(turnStart(base, turn))
    push(userMessage(`第 ${events.length} 条补充：项目 ${events.length % 7} 使用 pnpm ${events.length % 5 === 0 ? 'build' : 'test'}`, seq++))
    push(stepStart(seq++, turn, 1))
    push(toolCall(seq++, 'bash', `{"cmd":"pnpm test --filter pkg${events.length % 11}"}`))
    push(toolResult({ seq: seq++, isError: events.length % 6 === 0, code: 'E_EXIT_1', text: events.length % 6 === 0 ? 'test failed' : 'ok' }))
    push(assistantMessage(events.length % 6 === 0 ? '有一个测试失败，我先看日志。' : `pkg${events.length % 11} 测试通过。`, seq++))
    push(stepEnd(seq++, turn, 1))
    push(turnEnd(seq++, { kind: 'completed' }, turn))
  }
  return events.slice(0, n).map((event, index) => ({ ...event, seq: index + 1, time: 1_700_000_000_000 + index * 1000 }))
}
