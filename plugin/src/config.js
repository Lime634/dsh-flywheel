/**
 * Configuration defaults and validation (ARCHITECTURE 附录 A).
 *
 * Load-time validation: an illegal config throws instead of degrading silently.
 * Pure module: no ctx, no env, no db.
 */

import { FlywheelError } from './errors.js'

export const DEFAULTS = Object.freeze({
  root: '.dsh-flywheel',
  enabled: true,
  capture: {
    enabled: true,
    redact: true,
    flushMs: 1000,
    batchSize: 64,
    maxBuffer: 10000,
    ttlDays: 365,
    // T9.2: `/flywheel note` may spend one model call to review the entry
    // before it enters the Brief. Explicit human action only; research (a
    // second call + web search) stays off unless the user opts in.
    review: { enabled: true, research: false },
  },
  recall: {
    // T9.6 / §14.6: resident injection is OFF by default. The Brief is pull
    // (`/flywheel brief`), not a per-turn prefix; `/flywheel set
    // recall.resident.enabled true` opts in for one session when wanted.
    resident: { enabled: false, maxTokens: 200 },
    tool: { enabled: true, maxTokens: 400, k: 5, deep: true },
    trigger: { enabled: true, maxTokens: 180, threshold: null },
    fusion: { method: 'rrf', k: 60, dynamicAlpha: false },
    abstain: { coverage: 0.9, margin: 0.05 },
    diversity: { mmr: 0.7 },
    vector: { enabled: false },
    windowDays: 180,
    dfPruneRatio: 0.05,
  },
  curation: {
    allowApi: false,
    dailyTokenBudget: 200000,
    minConfidence: 0.5,
    calibrate: { enabled: true, windowDays: 30 },
    idleBacklog: 200,
  },
  // T9.5: docs sources indexed into the Brief (authored). Each entry is
  // { name, path, match?, kind: 'headings' | 'entries' } and is validated by
  // plugin/src/sources.js at sync time (invalid entries are skipped, not fatal).
  sources: [],
  privacy: { ttlDays: 365, encryptSensitive: true, trustTiers: true, piiMask: true },
  // Kept as an explicit config surface for the dsh-stack mutual-exclusion rule
  // (§14.6); it mirrors recall.resident.enabled and both default to off.
  inject: { resident: false },
  schedule: { dailyHour: 3 },
})

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function mergeConfig(base, patch) {
  if (!isPlainObject(patch)) return structuredClone(base)
  const out = Array.isArray(base) ? [...base] : { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (isPlainObject(value) && isPlainObject(base[key])) out[key] = mergeConfig(base[key], value)
    else if (value !== undefined) out[key] = value
  }
  return out
}

function requireBoolean(cfg, path, value) {
  if (typeof value !== 'boolean') throw new FlywheelError(`config.${path} must be a boolean`, { code: 'config_invalid' })
}

function requireNumber(cfg, path, value, { min = -Infinity, max = Infinity, integer = false } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new FlywheelError(`config.${path} must be a finite number`, { code: 'config_invalid' })
  }
  if (integer && !Number.isInteger(value)) throw new FlywheelError(`config.${path} must be an integer`, { code: 'config_invalid' })
  if (value < min || value > max) throw new FlywheelError(`config.${path} out of range [${min}, ${max}]`, { code: 'config_invalid' })
}

export function normalizeConfig(raw) {
  if (raw !== undefined && raw !== null && !isPlainObject(raw)) {
    throw new FlywheelError('config must be an object', { code: 'config_invalid' })
  }
  const cfg = mergeConfig(DEFAULTS, raw ?? {})
  if (typeof cfg.root !== 'string' || cfg.root.length === 0) {
    throw new FlywheelError('config.root must be a non-empty string', { code: 'config_invalid' })
  }
  requireBoolean(cfg, 'enabled', cfg.enabled)
  requireBoolean(cfg, 'capture.enabled', cfg.capture.enabled)
  requireBoolean(cfg, 'capture.redact', cfg.capture.redact)
  requireBoolean(cfg, 'capture.review.enabled', cfg.capture.review.enabled)
  requireBoolean(cfg, 'capture.review.research', cfg.capture.review.research)
  requireNumber(cfg, 'capture.flushMs', cfg.capture.flushMs, { min: 10, max: 60000 })
  requireNumber(cfg, 'capture.batchSize', cfg.capture.batchSize, { min: 1, max: 5000, integer: true })
  requireNumber(cfg, 'capture.maxBuffer', cfg.capture.maxBuffer, { min: 100, max: 200000, integer: true })
  requireNumber(cfg, 'recall.resident.maxTokens', cfg.recall.resident.maxTokens, { min: 0, max: 2000 })
  requireNumber(cfg, 'recall.tool.maxTokens', cfg.recall.tool.maxTokens, { min: 0, max: 4000 })
  requireNumber(cfg, 'recall.tool.k', cfg.recall.tool.k, { min: 1, max: 20, integer: true })
  requireNumber(cfg, 'recall.trigger.maxTokens', cfg.recall.trigger.maxTokens, { min: 0, max: 2000 })
  requireNumber(cfg, 'recall.fusion.k', cfg.recall.fusion.k, { min: 1, max: 1000, integer: true })
  requireNumber(cfg, 'recall.abstain.coverage', cfg.recall.abstain.coverage, { min: 0.5, max: 0.999 })
  requireNumber(cfg, 'recall.abstain.margin', cfg.recall.abstain.margin, { min: 0, max: 1 })
  requireNumber(cfg, 'recall.diversity.mmr', cfg.recall.diversity.mmr, { min: 0, max: 1 })
  requireNumber(cfg, 'recall.windowDays', cfg.recall.windowDays, { min: 1, max: 3650, integer: true })
  requireNumber(cfg, 'recall.dfPruneRatio', cfg.recall.dfPruneRatio, { min: 0, max: 1 })
  if (cfg.recall.fusion.method !== 'rrf') {
    throw new FlywheelError("config.recall.fusion.method must be 'rrf' (fixed weights are rejected by §2.7)", { code: 'config_invalid' })
  }
  requireBoolean(cfg, 'curation.allowApi', cfg.curation.allowApi)
  if (cfg.curation.allowApi) {
    throw new FlywheelError(
      'config.curation.allowApi=true is not supported in M0–M7 (online path must stay at zero model calls)',
      { code: 'config_invalid' },
    )
  }
  requireNumber(cfg, 'curation.dailyTokenBudget', cfg.curation.dailyTokenBudget, { min: 0, max: 10000000, integer: true })
  requireNumber(cfg, 'curation.minConfidence', cfg.curation.minConfidence, { min: 0, max: 1 })
  requireNumber(cfg, 'privacy.ttlDays', cfg.privacy.ttlDays, { min: 1, max: 36500, integer: true })
  requireBoolean(cfg, 'privacy.trustTiers', cfg.privacy.trustTiers)
  return cfg
}

/** Human-readable config summary for `/flywheel status`. */
export function describeConfig(cfg) {
  return [
    `root=${cfg.root}`,
    `capture=${cfg.capture.enabled ? 'on' : 'off'}`,
    `resident=${cfg.recall.resident.enabled ? `${cfg.recall.resident.maxTokens}tok` : 'off'}`,
    `tool=${cfg.recall.tool.enabled ? `${cfg.recall.tool.k}x${cfg.recall.tool.maxTokens}tok` : 'off'}`,
    `curation=${cfg.curation.allowApi ? 'api' : 'local-rules'}`,
  ].join(' ')
}
