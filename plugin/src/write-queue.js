/**
 * Single-writer serialized queue with a hard buffer bound (WBS T1.7/T2.4).
 *
 * Contract:
 * - `push()` never awaits and never throws.
 * - A full batch is flushed **synchronously** when the flush function is
 *   synchronous (the SQLite path is), so a SIGKILL loses at most
 *   `batchSize - 1` events even when the timer never fires (T1.8).
 * - Asynchronous flushes are ordered on one promise chain, so concurrent
 *   callers can never interleave writes.
 * - `maxBuffer` is enforced: past the bound the oldest item is dropped and
 *   counted, never accumulated without limit.
 */

function isThenable(value) {
  return value !== null && typeof value === 'object' && typeof value.then === 'function'
}

export function createWriteQueue({
  flush,
  maxBuffer = 10000,
  batchSize = 64,
  flushMs = 1000,
  now = () => Date.now(),
  timer = true,
} = {}) {
  if (typeof flush !== 'function') throw new TypeError('createWriteQueue: flush(fn) is required')
  let buffer = []
  let chain = Promise.resolve()
  let timerHandle
  let closed = false
  let lastError
  const stats = { pushed: 0, flushedItems: 0, batches: 0, dropped: 0, errors: 0, lastFlushAt: undefined, maxDepth: 0 }

  const account = (items) => {
    stats.flushedItems += items.length
    stats.batches += 1
    stats.lastFlushAt = now()
  }

  /** Flush the current buffer. Returns undefined (done) or a promise (async sink). */
  const performFlush = () => {
    if (buffer.length === 0) return undefined
    const items = buffer
    buffer = []
    let result
    try {
      result = flush(items)
    } catch (error) {
      buffer = items.concat(buffer)
      stats.errors += 1
      lastError = error
      throw error
    }
    if (isThenable(result)) {
      const promise = Promise.resolve(result).then(
        () => account(items),
        (error) => {
          stats.errors += 1
          lastError = error
        },
      )
      chain = chain.then(() => promise)
      return promise
    }
    account(items)
    return undefined
  }

  const schedule = () => {
    if (!timer || timerHandle !== undefined) return
    timerHandle = setTimeout(() => {
      timerHandle = undefined
      try {
        performFlush()
      } catch {
        /* counted; the next push or flush retries */
      }
    }, flushMs)
    timerHandle.unref?.()
  }

  return {
    push(item) {
      if (closed) {
        stats.dropped += 1
        return false
      }
      buffer.push(item)
      stats.pushed += 1
      stats.maxDepth = Math.max(stats.maxDepth, buffer.length)
      if (buffer.length >= batchSize) {
        try {
          performFlush()
        } catch {
          // The sink refused the batch: keep the bound by dropping the oldest
          // item (the retry path is the next push / explicit flush).
          buffer.shift()
          stats.dropped += 1
          return false
        }
      } else {
        schedule()
      }
      if (buffer.length >= maxBuffer) {
        buffer.shift()
        stats.dropped += 1
        return false
      }
      return true
    },
    /** Resolves once every accepted item is flushed; rejects if a flush failed. */
    flush() {
      if (timerHandle !== undefined) {
        clearTimeout(timerHandle)
        timerHandle = undefined
      }
      const errorsBefore = stats.errors
      try {
        performFlush()
      } catch (error) {
        return Promise.reject(error)
      }
      return chain.then(() => {
        if (stats.errors > errorsBefore) throw lastError
      })
    },
    size() {
      return buffer.length
    },
    stats() {
      return { ...stats, depth: buffer.length, maxBuffer, batchSize, flushMs }
    },
    close() {
      closed = true
      if (timerHandle !== undefined) {
        clearTimeout(timerHandle)
        timerHandle = undefined
      }
      try {
        performFlush()
      } catch {
        /* shutdown must not throw (§14.2) */
      }
      return chain
    },
  }
}
