/**
 * T10.3 — deterministic quality classifier + the 100-row gold set.
 *
 * Gate G10.3: macro-F1 ≥ 0.95 on 100 human-labelled rows (25 A / 25 B / 25 C /
 * 25 D), A-class false-kill ≤ 2 % (a real note must never be demoted to C/D),
 * and every call is a pure function — same text → same tier on any machine,
 * zero model/network calls (axiom A1).
 *
 * The gold file is `test/golden/quality-labels.jsonl`; it is intentionally
 * frozen data, not generated during the test run.
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  QUALITY_TIERS,
  averageLength,
  classifyQuality,
  headingRatio,
  isCompleteSentence,
  isHeading,
  normalizeQuality,
  qualityRank,
  usageForTier,
} from '../plugin/src/quality.js'

const here = dirname(fileURLToPath(import.meta.url))
const GOLD = join(here, 'golden', 'quality-labels.jsonl')

function loadGold() {
  return readFileSync(GOLD, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line))
}

function predict(row) {
  return classifyQuality(row.text, {
    source_kind: row.source_kind,
    source_ref: row.source_ref,
    valid_from: row.valid_from,
  }).tier
}

/** Per-class precision/recall/F1 plus macro-F1 and accuracy. */
function scores(rows, predicted) {
  const per = {}
  for (const tier of QUALITY_TIERS) {
    let tp = 0
    let fp = 0
    let fn = 0
    rows.forEach((row, index) => {
      if (predicted[index] === tier && row.label === tier) tp += 1
      else if (predicted[index] === tier) fp += 1
      else if (row.label === tier) fn += 1
    })
    const precision = tp + fp === 0 ? 0 : tp / (tp + fp)
    const recall = tp + fn === 0 ? 0 : tp / (tp + fn)
    per[tier] = { tp, fp, fn, precision, recall, f1: precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall) }
  }
  const macro = QUALITY_TIERS.reduce((sum, tier) => sum + per[tier].f1, 0) / QUALITY_TIERS.length
  const correct = rows.reduce((sum, row, index) => sum + (row.label === predicted[index] ? 1 : 0), 0)
  return { per, macro, accuracy: correct / rows.length }
}

export const suites = {
  async 't10.3'(t) {
    await t.test('gold set: 100 rows, 25 per tier, unique ids', () => {
      const rows = loadGold()
      t.eq(rows.length, 100, '100 labelled rows')
      for (const tier of QUALITY_TIERS) {
        t.eq(rows.filter((row) => row.label === tier).length, 25, `${tier} has 25 labels`)
      }
      t.eq(new Set(rows.map((row) => row.id)).size, 100, 'unique ids')
      for (const row of rows) t.ok(row.source_ref.length > 0, `${row.id} has provenance`)
    })

    await t.test('gate G10.3: macro-F1 ≥ 0.95, A false-kill ≤ 2%', () => {
      const rows = loadGold()
      const predicted = rows.map(predict)
      const result = scores(rows, predicted)
      t.gte(result.macro, 0.95, `macro-F1 ${result.macro.toFixed(3)}`)
      t.gte(result.accuracy, 0.95, `accuracy ${result.accuracy.toFixed(3)}`)
      for (const tier of QUALITY_TIERS) {
        t.gte(result.per[tier].f1, 0.95, `${tier} F1 ${result.per[tier].f1.toFixed(3)}`)
      }
      const aRows = rows.filter((row) => row.label === 'A')
      const falseKill = aRows.filter((row) => {
        const index = rows.indexOf(row)
        return ['C', 'D'].includes(predicted[index])
      }).length
      t.lte(falseKill / aRows.length, 0.02, 'A-class false-kill ≤ 2%')
    })

    await t.test('deterministic: three calls, same tier + score', () => {
      const rows = loadGold()
      for (const row of rows) {
        const meta = { source_kind: row.source_kind, source_ref: row.source_ref, valid_from: row.valid_from }
        const a = classifyQuality(row.text, meta)
        const b = classifyQuality(row.text, meta)
        const c = classifyQuality(row.text, meta)
        t.eq(a.tier, b.tier, `${row.id} tier stable`)
        t.eq(a.tier, c.tier, `${row.id} tier stable again`)
        t.eq(a.score, b.score, `${row.id} score stable`)
      }
    })

    await t.test('rules: headings C, junk D, complete notes A, docs B', () => {
      const meta = { source_kind: 'doc', source_ref: 'f:x.md#L1', valid_from: 1_700_000_000_000 }
      for (const heading of ['1.1 观察清单', '4. 动作', '## 安装', '一、工具观察', '7.1 组件表', '观察清单：']) {
        t.eq(classifyQuality(heading, meta).tier, 'C', `heading ${JSON.stringify(heading)}`)
        t.ok(isHeading(heading), `isHeading ${JSON.stringify(heading)}`)
      }
      for (const junk of ['', '—— ——', 'TODO', '待定', '...', 'n/a', '占位']) {
        t.eq(classifyQuality(junk, meta).tier, 'D', `junk ${JSON.stringify(junk)}`)
      }
      const note =
        '导出流水线在本地运行，只读取数据库中的既有行，不调用任何模型，也不联网，任何一步失败都会留下可复现的记录。'
      t.eq(classifyQuality(note, { ...meta, source_kind: 'note' }).tier, 'A', 'complete note is A')
      t.eq(classifyQuality(note, meta).tier, 'B', 'complete doc paragraph is B')
      t.ok(isCompleteSentence(note), 'complete sentence detected')
      t.eq(classifyQuality('短标签', meta).tier, 'D', '< 8 chars is junk')
      t.eq(usageForTier('A'), 'brief+dataset')
      t.eq(usageForTier('C'), 'reference')
      t.eq(qualityRank('A') > qualityRank('B') && qualityRank('B') > qualityRank('C') && qualityRank('C') > qualityRank('D'), true, 'rank order')
    })

    await t.test('explicit tier wins; usage follows tier; helpers are deterministic', () => {
      t.eq(normalizeQuality('a'), 'A', 'case-insensitive')
      t.eq(normalizeQuality('bogus'), 'C', 'unknown → C')
      t.eq(normalizeQuality(undefined, 'B'), 'B', 'fallback honoured')
      t.eq(qualityRank('bogus'), qualityRank('C'), 'unknown quality falls back to C rank')
      const rows = loadGold()
      for (const row of rows) {
        const result = classifyQuality(row.text, {
          source_kind: row.source_kind,
          source_ref: row.source_ref,
          valid_from: row.valid_from,
        })
        t.eq(result.usage, usageForTier(result.tier), `${row.id} usage matches tier`)
        t.ok(result.score >= 0 && result.score <= 1, `${row.id} score in [0,1]`)
      }
      const headings = ['1.1 观察清单', '4. 动作', '## 安装']
      t.eq(headingRatio(headings), 1, 'all headings')
      t.eq(headingRatio(['这是一段完整句子，包含逗号。']), 0, 'no headings')
      t.eq(averageLength(['abcd', 'abcdef']), 5, 'average code-point length')
    })
  },
}
