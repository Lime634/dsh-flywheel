/**
 * T10.5 — Brief: quality A/B + authored only, bans first, hard caps, 0 headings.
 *
 * Gate G10.1: pass one leaked 503-row dsh-stack index at the Brief and require
 * 0 heading lines, ≤ 2000 tokens, and the fixed section order with 禁项 first.
 */

import {
  BRIEF_BANS_MAX,
  BRIEF_CARDS_MAX,
  BRIEF_MANUAL_MAX,
  BRIEF_MANUAL_MIN,
  BRIEF_MAX_TOKENS,
  BRIEF_SECTIONS,
  BRIEF_STATUS_MAX,
  BRIEF_TITLE,
  BRIEF_TRIM_ORDER,
  compileBrief,
} from '../plugin/src/brief.js'

const NOW = Date.UTC(2026, 11, 2)
const LIVE = 'active'
let counter = 0

function addFact(db, spec) {
  counter += 1
  db.run(
    `INSERT INTO fact(id, subject, predicate, object, polarity, confidence, source_kind, source_ref,
                      origin, quality, usage, role, domain, trust, quarantine, valid_from, valid_to,
                      recorded_at, status, hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    spec.id ?? `f_${counter}`,
    spec.subject ?? '项目',
    spec.predicate ?? 'note',
    spec.object,
    1,
    spec.confidence ?? 0.9,
    spec.source_kind ?? 'note',
    spec.source_ref ?? `f:notes.md#L${counter + 2}`,
    spec.origin ?? 'authored',
    spec.quality ?? 'A',
    spec.usage ?? 'brief+dataset',
    spec.role ?? 'user',
    spec.domain ?? null,
    'T2',
    spec.quarantine ?? 0,
    spec.valid_from ?? NOW - 1000,
    spec.valid_to ?? null,
    spec.valid_from ?? NOW - 1000,
    spec.status ?? LIVE,
    `h_${spec.id ?? counter}`,
  )
}

function seedIndex(db, count = 503) {
  for (let index = 0; index < count; index += 1) {
    addFact(db, {
      id: `stack_${index}`,
      subject: `stack:${index}`,
      predicate: 'heading',
      object: `${index % 12}.${index % 7} 观察清单：${['工具观察', '迁移记录', '组件表', '风险清单'][index % 4]}`,
      source_kind: 'doc',
      source_ref: `f:import-stack.md#L${index + 3}`,
      quality: 'C',
      usage: 'reference',
    })
  }
}

function seedReal(db) {
  const notes = [
    '当出站网络请求被阻断时，通过 ClashVerge 的本地控制接口调整系统代理设置，禁止模拟点击。',
    '导出流水线在本地运行，只读取数据库中的既有行，不调用任何模型，也不联网。',
    '迁移前先把旧库只读打开并核对行数，迁移后保留原库三十天，确认召回质量不降再删除。',
    '训练集默认只导出 role=user 或 tool 的行，assistant 输出需要显式开关，防止递归退化。',
  ]
  notes.forEach((object, index) => addFact(db, { id: `note_${index}`, object }))
  addFact(db, {
    id: 'doc_0',
    subject: 'docs:OPS.md:5',
    predicate: 'note',
    object: '部署到 staging 前先运行 node scripts/apply-migration.sh，确认迁移输出没有错误再继续。',
    source_kind: 'doc',
    source_ref: 'f:docs/OPS.md#L5',
    quality: 'B',
  })
  addFact(db, {
    id: 'doc_1',
    subject: 'docs:OPS.md:25',
    predicate: 'note',
    object: '回滚时先还原备份，再重启服务，最后核对健康检查结果并记录时间，确认无异常后再恢复流量。',
    source_kind: 'doc',
    source_ref: 'f:docs/OPS.md#L25',
    quality: 'B',
  })
  addFact(db, {
    id: 'obs_0',
    object: '会话自动提取：编译在 build/12 失败，需要清理缓存。',
    origin: 'observed',
    source_kind: 'user_assert',
    quality: 'B',
  })
  addFact(db, {
    id: 'c_note',
    object: '这是一条人工笔记但被错误标成 C，绝不能进入交接包。',
    quality: 'C',
  })
}

export const suites = {
  async 't10.5'(t) {
    await t.test('constants: section order, bans first, trim order, hard caps', () => {
      t.eq(BRIEF_TITLE, '# 交接包 Brief（quality A/B）', 'title states the quality gate')
      t.eq(BRIEF_SECTIONS.join(','), '禁项,名片,操作手册,项目状态,来源与日期', 'section order')
      t.eq(BRIEF_SECTIONS[0], '禁项', 'bans first')
      t.eq(BRIEF_TRIM_ORDER.join(','), 'status,manual,bans,cards', 'status trimmed before bans')
      t.eq(BRIEF_MAX_TOKENS, 2000, 'budget')
      t.eq(BRIEF_CARDS_MAX, 5, 'cards cap')
      t.eq(BRIEF_MANUAL_MAX, 5, 'manual max')
      t.eq(BRIEF_MANUAL_MIN, 3, 'manual min')
      t.eq(BRIEF_BANS_MAX, 5, 'bans cap')
      t.eq(BRIEF_STATUS_MAX, 5, 'status cap')
    })

    await t.test('a 503-row index is excluded: 0 headings, A/B only, authored only', () => {
      const { db } = t.db('brief-t10')
      seedIndex(db)
      seedReal(db)
      const result = compileBrief(db, { now: NOW, maxTokens: 2000 })
      t.lte(result.tokens, 2000, 'token budget')
      t.eq(result.headings, 0, 'no heading-shaped body rendered')
      t.eq(result.counts.excluded_quality, 504, '503 index + 1 mislabelled C excluded')
      t.eq(result.counts.authored_ab, 6, '4 A notes + 2 B docs')
      t.eq(result.counts.by_quality.A, 4, 'four A')
      t.eq(result.counts.by_quality.B, 2, 'two B')
      t.eq(result.counts.excluded_observed, 1, 'observed stays out of the Brief')
      t.includes(result.markdown, 'ClashVerge', 'first real note present')
      t.includes(result.markdown, 'apply-migration', 'docs paragraph present')
      t.ok(!result.markdown.includes('观察清单'), 'no index heading text')
      t.ok(!result.markdown.includes('会话自动提取'), 'no observed text')
      t.ok(!result.markdown.includes('错误标成 C'), 'no C text')
      db.close()
    })

    await t.test('section order is fixed and 禁项 comes first', () => {
      const { db } = t.db('brief-order')
      addFact(db, { id: 'ord_ban', object: '禁止通过控制屏幕模拟点击，以避免误操作。', predicate: 'rejects' })
      addFact(db, { id: 'ord_man', object: '部署前先运行迁移脚本，确认输出没有错误再继续。', predicate: 'note' })
      addFact(db, { id: 'ord_status', object: '项目状态：目标是在本季度完成迁移，当前进行中。', predicate: 'is' })
      addFact(db, { id: 'ord_card', subject: '用户', object: '用户身份：后端工程师，偏好简洁中文。', predicate: 'is' })
      const result = compileBrief(db, { now: NOW })
      const positions = BRIEF_SECTIONS.map((title) => result.markdown.indexOf(`## ${title}`))
      for (let index = 1; index < positions.length; index += 1) {
        t.ok(positions[index] > positions[index - 1], `${BRIEF_SECTIONS[index]} follows ${BRIEF_SECTIONS[index - 1]}`)
      }
      t.ok(positions[0] < positions[1], '禁项 is the first section heading')
      const bans = result.sections.find((section) => section.title === '禁项')
      t.eq(bans.lines.length, 1, 'ban line')
      t.includes(bans.lines[0], '禁止', 'ban wording preserved')
      const manual = result.sections.find((section) => section.title === '操作手册')
      t.eq(manual.lines.length, 1, 'manual line')
      db.close()
    })

    await t.test('defence: a B-labelled heading never becomes a Brief line', () => {
      const { db } = t.db('brief-heading')
      addFact(db, {
        id: 'fake_heading',
        object: '## 动作',
        predicate: 'note',
        quality: 'B',
        source_ref: 'f:fake.md#L1',
      })
      addFact(db, { id: 'real', object: '这是一条真实经验，必须进入交接包 Brief 并保留来源与日期。' })
      const result = compileBrief(db, { now: NOW })
      t.eq(result.headings, 0, 'rendered heading count is 0')
      t.eq(result.counts.excluded_headings, 1, 'heading-shaped body audited and dropped')
      t.ok(!result.markdown.includes('## 动作'), 'heading body absent')
      t.includes(result.markdown, '真实经验', 'real note survives')
      db.close()
    })

    await t.test('quotas: cards ≤5, bans ≤5, status ≤5, manual 3–5', () => {
      const { db } = t.db('brief-quota')
      for (let index = 0; index < 8; index += 1) {
        addFact(db, {
          id: `card_${index}`,
          subject: '用户',
          predicate: 'is',
          object: `用户身份第${index}条：后端工程师，偏好简洁中文，习惯先看结论再看细节。`,
        })
      }
      for (let index = 0; index < 8; index += 1) {
        addFact(db, {
          id: `ban_${index}`,
          predicate: 'rejects',
          object: `禁止做法第${index}条：不要通过模拟点击绕开代理设置，避免触发不可逆操作。`,
        })
      }
      for (let index = 0; index < 8; index += 1) {
        addFact(db, {
          id: `status_${index}`,
          predicate: 'is',
          object: `项目状态第${index}条：目标是在本季度完成迁移，当前进行中，里程碑待复核。`,
        })
      }
      for (let index = 0; index < 8; index += 1) {
        addFact(db, {
          id: `manual_${index}`,
          predicate: 'note',
          object: `操作步骤第${index}条：先备份数据库，再运行迁移脚本，然后核对行数与召回结果。`,
        })
      }
      const result = compileBrief(db, { now: NOW, maxTokens: 100_000 })
      const byTitle = Object.fromEntries(result.sections.map((section) => [section.title, section.lines]))
      t.eq(byTitle['名片'].length, BRIEF_CARDS_MAX, 'cards capped at 5')
      t.eq(byTitle['禁项'].length, BRIEF_BANS_MAX, 'bans capped at 5')
      t.eq(byTitle['项目状态'].length, BRIEF_STATUS_MAX, 'status capped at 5')
      t.gte(byTitle['操作手册'].length, BRIEF_MANUAL_MIN, 'manual at least 3')
      t.lte(byTitle['操作手册'].length, BRIEF_MANUAL_MAX, 'manual at most 5')
      db.close()
    })

    await t.test('budget: 2000 token ceiling holds and trim protects bans', () => {
      const { db } = t.db('brief-budget')
      for (let index = 0; index < 80; index += 1) {
        addFact(db, {
          id: `long_${index}`,
          predicate: index % 10 === 0 ? 'rejects' : 'note',
          object:
            index % 10 === 0
              ? `禁止做法第${index}条：不要直接修改线上数据库，必须先备份并在本地验证迁移脚本，确认可回滚后再执行。`
              : `操作记录第${index}条：先备份数据库，再运行迁移脚本，然后核对行数与召回结果，失败时保留现场并记录哈希。`,
          source_ref: `f:notes.md#L${index + 10}`,
        })
      }
      const result = compileBrief(db, { now: NOW, maxTokens: 2000 })
      t.lte(result.tokens, 2000, 'budget enforced')
      const kept = result.sections.flatMap((section) => section.lines).filter((line) => line !== '（暂无）')
      t.ok(kept.length > 0, 'some content kept')
      t.ok(!result.markdown.includes('\n\n\n'), 'no broken section structure')
      t.eq(result.hash, compileBrief(db, { now: NOW, maxTokens: 2000 }).hash, 'deterministic hash')
      db.close()
    })
  },
}
