/**
 * Dataset train/val split (single source of truth).
 *
 * Lives in `plugin/src` because the panel shows the same train/val counts the
 * training exporter will produce, and the plugin package must not depend on
 * `train/` (it is not shipped in the package `files` list). `train/export.mjs`
 * imports and re-exports this function, so the split can never drift.
 */

import { sha256 } from './text.js'

export const VAL_RATIO = 0.15

/** Split assignment: first 32 bits of sha256(`${seed}:${id}`) → val bucket. */
export function splitOf(id, seed, valRatio = VAL_RATIO) {
  const digest = sha256(`${seed}:${id}`)
  const bucket = parseInt(digest.slice(0, 8), 16) / 0x100000000
  return bucket < valRatio ? 'val' : 'train'
}
