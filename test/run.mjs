#!/usr/bin/env node
/**
 * Test runner (WBS T0.4). `node test/run.mjs <suite> [suite...] | --all | --list`
 *
 * Suites are discovered from test/*.mjs (files exporting `suites`), so a new
 * work package adds a file and needs no edit here.
 *
 * Exit code 0 = every selected test passed. Evidence for PROGRESS.md is the
 * stdout of this command.
 */

import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createSuiteRunner } from './lib.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const SKIP = new Set(['run.mjs', 'lib.mjs', 'fixtures.mjs'])

const args = process.argv.slice(2)
const flags = new Set(args.filter((arg) => arg.startsWith('--')))
const names = args.filter((arg) => !arg.startsWith('--'))
const keep = flags.has('--keep')
const colour = process.stdout.isTTY && !flags.has('--no-color')

async function loadSuites() {
  const files = readdirSync(here).filter((file) => file.endsWith('.mjs') && !SKIP.has(file)).sort()
  const registry = new Map()
  const broken = []
  for (const file of files) {
    try {
      const mod = await import(pathToFileURL(join(here, file)).href)
      if (mod.suites === undefined || typeof mod.suites !== 'object') continue
      for (const [name, fn] of Object.entries(mod.suites)) {
        if (typeof fn !== 'function') continue
        registry.set(name, { fn, file })
      }
    } catch (error) {
      broken.push({ file, error })
    }
  }
  return { registry, broken, files }
}

const { registry, broken, files } = await loadSuites()

if (flags.has('--list')) {
  console.log(`suites in ${files.length} file(s):`)
  for (const [name, entry] of registry) console.log(`  ${name.padEnd(12)} ${entry.file}`)
  process.exit(0)
}

const selected = flags.has('--all') ? [...registry.keys()] : names
if (selected.length === 0) {
  console.error('usage: node test/run.mjs <suite> [suite...] | --all | --list')
  console.error(`known suites: ${[...registry.keys()].join(', ') || '(none)'}`)
  process.exit(2)
}
const unknown = selected.filter((name) => !registry.has(name))
if (unknown.length > 0) {
  console.error(`unknown suite(s): ${unknown.join(', ')}`)
  console.error(`known suites: ${[...registry.keys()].join(', ')}`)
  process.exit(2)
}

const startedAll = performance.now()
const summaries = []
for (const name of selected) {
  const entry = registry.get(name)
  console.log(`\n▶ ${name}  ${entry.file.replace(/^.*\/test\//, 'test/')}`)
  const runner = createSuiteRunner({ suite: name, keep, colour })
  try {
    await entry.fn(runner.t)
  } catch (error) {
    runner.results.push({ name: `${name} (suite crashed)`, ok: false, ms: 0, error })
    console.log(`  ✗ suite crashed: ${error?.stack ?? error}`)
  }
  const summary = runner.finish()
  summaries.push(summary)
  const status = summary.failed === 0 ? 'ok' : `${summary.failed} failed`
  console.log(`  ${summary.total - summary.failed}/${summary.total} passed — ${status}`)
}

const total = summaries.reduce((sum, item) => sum + item.total, 0)
const failed = summaries.reduce((sum, item) => sum + item.failed, 0)
const elapsed = ((performance.now() - startedAll) / 1000).toFixed(1)
console.log(`\n${total - failed}/${total} tests passed in ${elapsed}s` + (failed > 0 ? ` — ${failed} FAILED` : ''))
if (broken.length > 0) {
  console.log(`\n${broken.length} suite file(s) failed to import:`)
  for (const item of broken) console.log(`  ${item.file}: ${item.error?.message ?? item.error}`)
}
process.exit(failed === 0 && broken.length === 0 ? 0 : 1)
