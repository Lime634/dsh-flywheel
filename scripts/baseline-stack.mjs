#!/usr/bin/env node
/**
 * T0.2 — dsh-stack behaviour baseline: 10 queries, result snapshot on disk.
 *
 * The baseline is what flywheel must beat (ARCHITECTURE §13.3 baseline #3). It is
 * read from the superseded plugin's own SQLite file, read-only, so the old
 * plugin keeps working untouched.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findStackDb, queryStack } from './lib-stack.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..')

export const BASELINE_QUERIES = [
  { id: 'q01', q: '重启 web 服务', lang: 'zh' },
  { id: 'q02', q: '记忆库在哪', lang: 'zh' },
  { id: 'q03', q: '插件怎么安装', lang: 'zh' },
  { id: 'q04', q: '为什么不用 poetry', lang: 'zh' },
  { id: 'q05', q: '上次那个编译报错', lang: 'zh' },
  { id: 'q06', q: 'linker error', lang: 'en' },
  { id: 'q07', q: 'pnpm lockfile', lang: 'en' },
  { id: 'q08', q: 'dsh-web.service', lang: 'code' },
  { id: 'q09', q: '重启', lang: 'zh-1char' },
  { id: 'q10', q: '别用 emoji', lang: 'zh' },
]

const target = findStackDb(process.argv.slice(2))
if (target === undefined) {
  console.error('baseline-stack: no readable dsh-stack memory.db found')
  process.exit(1)
}

const queries = BASELINE_QUERIES.map(({ id, q, lang }) => ({ id, q, lang, hits: queryStack(target.path, q) }))
const snapshot = {
  source: 'dsh-stack',
  dbPath: target.path,
  rows: target.count,
  capturedAt: new Date().toISOString(),
  queries,
}
const outDir = join(repoRoot, 'baseline')
mkdirSync(outDir, { recursive: true })
const outFile = join(outDir, 'stack.json')
writeFileSync(outFile, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')

console.log(`baseline-stack: ${target.count} memories from ${target.path}`)
for (const query of queries) {
  console.log(`  ${query.id} ${query.q.padEnd(18)} → ${query.hits.length} hit(s)${query.hits[0] ? `: ${query.hits[0].text.slice(0, 60)}` : ''}`)
}
console.log(`wrote ${outFile}`)
