/**
 * Minimal test harness (WBS T0.4) — no dependencies, deterministic output.
 *
 * A suite module exports `suites = { <name>: async (t) => { ... } }`.
 * `t` exposes assertions, temp dirs and a database factory; every failing
 * assertion is collected so one run reports every problem, not the first.
 */

import { mkdirSync, rmSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openDb } from '../plugin/src/db.js'

const GREEN = '\u001b[32m'
const RED = '\u001b[31m'
const DIM = '\u001b[2m'
const RESET = '\u001b[0m'

export const TEST_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '.flywheel-test')

export function createSuiteRunner({ suite, keep = false, colour = process.stdout.isTTY }) {
  const results = []
  const render = (text, code) => (colour ? `${code}${text}${RESET}` : text)
  const dirs = []

  const t = {
    async test(name, fn) {
      const started = performance.now()
      try {
        await fn()
        const ms = performance.now() - started
        results.push({ name, ok: true, ms })
        console.log(`  ${render('✓', GREEN)} ${name} ${render(`(${ms.toFixed(0)}ms)`, DIM)}`)
      } catch (error) {
        const ms = performance.now() - started
        results.push({ name, ok: false, ms, error })
        console.log(`  ${render('✗', RED)} ${name} ${render(`(${ms.toFixed(0)}ms)`, DIM)}`)
        console.log(`      ${render(String(error?.stack ?? error).split('\n').slice(0, 6).join('\n      '), RED)}`)
      }
    },
    ok(value, message = 'expected truthy') {
      if (!value) throw new Error(message)
      return value
    },
    notOk(value, message = 'expected falsy') {
      if (value) throw new Error(`${message} (got ${JSON.stringify(value)})`)
    },
    eq(actual, expected, message = '') {
      if (actual !== expected) {
        throw new Error(`${message}${message ? ': ' : ''}expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
      }
    },
    close(actual, expected, tolerance = 1e-6, message = '') {
      if (Math.abs(Number(actual) - Number(expected)) > tolerance) {
        throw new Error(`${message}${message ? ': ' : ''}expected ${expected} ±${tolerance}, got ${actual}`)
      }
    },
    gte(actual, minimum, message = '') {
      if (!(Number(actual) >= Number(minimum))) throw new Error(`${message}: expected ≥${minimum}, got ${actual}`)
    },
    lte(actual, maximum, message = '') {
      if (!(Number(actual) <= Number(maximum))) throw new Error(`${message}: expected ≤${maximum}, got ${actual}`)
    },
    includes(haystack, needle, message = '') {
      const text = typeof haystack === 'string' ? haystack : JSON.stringify(haystack)
      if (!text.includes(needle)) throw new Error(`${message}: ${JSON.stringify(text.slice(0, 400))} does not include ${JSON.stringify(needle)}`)
    },
    throws(fn, matcher, message = '') {
      try {
        const result = fn()
        if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
          throw new Error(`${message}: expected a synchronous throw, got a promise`)
        }
      } catch (error) {
        if (matcher === undefined) return error
        const text = String(error?.message ?? error)
        if (typeof matcher === 'string' && !text.includes(matcher) && !String(error?.code ?? '').includes(matcher)) {
          throw new Error(`${message}: thrown message ${JSON.stringify(text)} does not match ${JSON.stringify(matcher)}`)
        }
        if (matcher instanceof RegExp && !matcher.test(text)) {
          throw new Error(`${message}: thrown message ${JSON.stringify(text)} does not match ${matcher}`)
        }
        return error
      }
      throw new Error(`${message}: expected a throw, none happened`)
    },
    /** Fresh directory under .flywheel-test/<suite>/<name> (workspace-local; /tmp is not shared). */
    tmp(name) {
      const dir = join(TEST_ROOT, suite.replace(/[^\w.-]+/g, '_'), name.replace(/[^\w.-]+/g, '_'))
      rmSync(dir, { recursive: true, force: true })
      mkdirSync(dir, { recursive: true })
      dirs.push(dir)
      return dir
    },
    /** Open a migrated database inside a temp dir. */
    db(name = 'db') {
      const dir = t.tmp(name)
      const db = openDb(join(dir, 'flywheel.db'))
      return { dir, db, path: join(dir, 'flywheel.db') }
    },
    log(message) {
      console.log(`    ${render(message, DIM)}`)
    },
    rel(path) {
      return relative(process.cwd(), path)
    },
  }

  return {
    t,
    results,
    finish() {
      if (!keep) for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
      const failed = results.filter((result) => !result.ok)
      return { suite, total: results.length, failed: failed.length, results }
    },
  }
}
