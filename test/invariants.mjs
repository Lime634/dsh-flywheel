/**
 * T1.4 — the five invariants (ARCHITECTURE §5.3) must pass on healthy data and
 * must *catch* deliberately corrupted data. A checker that never fails is not
 * a check.
 */

import { openDb } from '../plugin/src/db.js'
import { checkInvariants, INVARIANT_DEFINITIONS, formatViolations } from '../plugin/src/invariants.js'
import { createCapture } from '../plugin/src/capture.js'
import { mixedLog, session } from './fixtures.mjs'

const FACT_INSERT = `INSERT INTO fact(id, subject, predicate, object, polarity, confidence, source_kind, source_ref, valid_from, recorded_at, status, hash)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`

function insertFact(db, { id, subject = '项目X', predicate = '使用', object = 'pnpm', validFrom = 1, sourceRef = 's:sess_flywheel_test:1', status = 'active' }) {
  db.run(FACT_INSERT, id, subject, predicate, object, 1, 0.9, 'user_assert', sourceRef, validFrom, 1, status, `h_${id}`)
}

export const suites = {
  async t1_4(t) {
    await t.test('healthy database: 5/5 hold', async () => {
      const { db } = t.db('healthy')
      const capture = createCapture({ db, timer: false })
      for (const event of mixedLog(20)) capture.observe(session(), event)
      await capture.flush()
      db.tx(() => insertFact(db, { id: 'f_ok' }))
      const report = checkInvariants(db)
      t.ok(report.ok, formatViolations(report))
      t.eq(report.violations.length, 0, 'no violations')
      db.close()
    })

    await t.test('invariant 1 catches two active versions at the same valid_from', async () => {
      const { db } = t.db('break1')
      db.tx(() => {
        insertFact(db, { id: 'f_a' })
        insertFact(db, { id: 'f_b', object: 'npm' })
      })
      const report = checkInvariants(db)
      const violation = report.violations.find((item) => item.id === 1)
      t.ok(violation, 'invariant 1 reported')
      t.eq(violation.rows[0].n, 2, 'two rows in the group')
      db.close()
    })

    await t.test('invariant 1 allows one active + one closed row', async () => {
      const { db } = t.db('break1-fixed')
      db.tx(() => {
        insertFact(db, { id: 'f_old', status: 'expired' })
        insertFact(db, { id: 'f_new', object: 'npm' })
      })
      t.notOk(checkInvariants(db).violations.some((item) => item.id === 1), 'closed row is not a violation')
      db.close()
    })

    await t.test('invariant 2 catches a dangling source_ref', async () => {
      const { db } = t.db('break2')
      db.tx(() => insertFact(db, { id: 'f_dangling', sourceRef: 's:never_seen:999' }))
      const violation = checkInvariants(db).violations.find((item) => item.id === 2)
      t.ok(violation, 'invariant 2 reported')
      t.includes(JSON.stringify(violation.rows), 'f_dangling', 'offending fact named')
      db.close()
    })

    await t.test('invariant 3 catches a profile slot citing a missing fact', async () => {
      const { db } = t.db('break3')
      db.tx(() => insertFact(db, { id: 'f_real' }))
      db.tx(() => db.run(
        'INSERT INTO profile_slot(slot, content, tokens, version, updated_at, source_fact_ids) VALUES (?, ?, ?, ?, ?, ?)',
        'stack', '用 pnpm', 4, 1, 1, '["f_real","f_ghost"]',
      ))
      const violation = checkInvariants(db).violations.find((item) => item.id === 3)
      t.ok(violation, 'invariant 3 reported')
      t.includes(JSON.stringify(violation.rows), 'f_ghost', 'missing id named')
      db.close()
    })

    await t.test('invariant 3 accepts expired facts as explainable history', async () => {
      const { db } = t.db('break3-ok')
      db.tx(() => insertFact(db, { id: 'f_hist', status: 'expired' }))
      db.tx(() => db.run(
        'INSERT INTO profile_slot(slot, content, tokens, version, updated_at, source_fact_ids) VALUES (?, ?, ?, ?, ?, ?)',
        'stack', '旧值', 4, 1, 1, '["f_hist"]',
      ))
      t.notOk(checkInvariants(db).violations.some((item) => item.id === 3), 'expired is explainable')
      db.close()
    })

    await t.test('invariant 4 catches a tampered observation id', async () => {
      const { db } = t.db('break4')
      const capture = createCapture({ db, timer: false })
      for (const event of mixedLog(8)) capture.observe(session(), event)
      await capture.flush()
      const row = db.get('SELECT id FROM observation LIMIT 1')
      db.tx(() => db.run('UPDATE observation SET id = ? WHERE id = ?', 'o_tampered', row.id))
      const violation = checkInvariants(db).violations.find((item) => item.id === 4)
      t.ok(violation, 'invariant 4 reported')
      t.eq(violation.rows[0].id, 'o_tampered', 'offending id named')
      db.close()
    })

    await t.test('invariant 5 catches rows left behind after purge', async () => {
      const { db } = t.db('break5')
      const capture = createCapture({ db, timer: false })
      for (const event of mixedLog(8)) capture.observe(session(), event)
      await capture.flush()
      // Mark purged but keep children — exactly the bug the invariant exists for.
      db.tx(() => db.run('UPDATE session_meta SET purged_at = ? WHERE session_id = ?', Date.now(), 'sess_flywheel_test'))
      const violation = checkInvariants(db).violations.find((item) => item.id === 5)
      t.ok(violation, 'invariant 5 reported')
      t.gte(violation.rows[0].counts.utterance + violation.rows[0].counts.observation, 1, 'leftover rows counted')
      db.close()
    })

    await t.test('checker reports all violations at once with stable ids', async () => {
      const { db } = t.db('all-broken')
      db.tx(() => {
        insertFact(db, { id: 'f_1', subject: 'A' })
        insertFact(db, { id: 'f_2', subject: 'A', object: 'npm' })
        insertFact(db, { id: 'f_3', subject: 'B', sourceRef: 's:gone:1' })
      })
      const report = checkInvariants(db)
      const ids = report.violations.map((item) => item.id).sort()
      t.includes(ids, 1, 'invariant 1 id')
      t.includes(ids, 2, 'invariant 2 id')
      t.eq(INVARIANT_DEFINITIONS.length, 5, 'five definitions')
      db.close()
    })

    await t.test('an in-memory database with no schema does not throw', async () => {
      const raw = openDb(':memory:')
      raw.close()
      // Reopening a closed in-memory database is meaningless; the point above is
      // that opening/creating never depends on filesystem state.
      t.ok(true, 'openDb(":memory:") works')
    })
  },
}
