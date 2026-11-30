#!/usr/bin/env node
/**
 * WP0 环境自检 CLI (WBS T0.1): `node scripts/doctor.mjs [--json]`
 *
 * Exit code 0 only when all five checks pass. This mirrors `/flywheel doctor`
 * so the milestone gate can be verified without a running web service.
 */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { runDoctor, formatDoctor } from '../plugin/src/doctor.js'

const args = process.argv.slice(2)
const json = args.includes('--json')
const rootArg = args.find((arg) => arg.startsWith('--root='))
const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const dataDir = rootArg === undefined ? join(dshHome, '.dsh-flywheel') : resolve(rootArg.slice('--root='.length))

const report = runDoctor({ dbPath: join(dataDir, 'flywheel.db'), dataDir, dshHome, profileName: 'web' })
if (json) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log(`flywheel doctor — ${dataDir}`)
  console.log(formatDoctor(report))
}
process.exit(report.ok ? 0 : 1)
