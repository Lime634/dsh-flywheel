/**
 * T7.1 — scale regression gate. Runs the real stress harness at 100k rows and
 * checks the §7.3 budget; the 300k sweep is documented by `bench/stress.json`.
 */

import { runStress } from '../scripts/stress.mjs'

export const suites = {
  async 't7.1'(t) {
    await t.test('T7.1 100k facts + 100k utterances: search p95 < 50 ms', async () => {
      const report = runStress({ rowsList: [100_000], budget: { 100000: 50 } })
      const entry = report.results[0]
      t.eq(entry.rows, 100_000, 'row count')
      t.lte(entry.latency.p95, 50, `p95 ${entry.latency.p95.toFixed(1)}ms < 50ms`)
      t.lte(entry.latency.p99, 120, `p99 ${entry.latency.p99.toFixed(1)}ms < 120ms`)
      t.gte(entry.writeRate, 10_000, `write ${entry.writeRate}/s`)
      t.lte(entry.dbMB, 400, `db ${entry.dbMB} MB`)
      for (const query of entry.latency.perQuery) {
        t.lte(query.p95, 200, `"${query.query}" p95 ${query.p95.toFixed(1)}ms`)
      }
    })
  },
}
