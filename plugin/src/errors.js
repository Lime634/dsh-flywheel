/** Unified error type (ARCHITECTURE §4.1: `FlywheelError` with `code` and `cause`). */

export class FlywheelError extends Error {
  constructor(message, { code = 'flywheel_error', cause } = {}) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'FlywheelError'
    this.code = code
  }
}

export function flywheelError(code, message, cause) {
  return new FlywheelError(message, { code, cause })
}
