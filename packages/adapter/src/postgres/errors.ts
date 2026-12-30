import { poolBusyError } from '../driver.ts'
import { tlsError } from '../tls.ts'
import { AdapterError, type AdapterErrorCode } from '../types.ts'

const AUTH_CODES = new Set(['28P01', '28000'])
/** Socket-level failures reported without a SQLSTATE (e.g. after pg_terminate_backend). */
const CONNECTION_MESSAGES = /terminat|closed|ECONNRESET|not queryable/i
const NOT_FOUND_CODES = new Set(['3D000', '3F000', '42P01', '42703'])
/** insufficient_privilege */
const PERMISSION_CODES = new Set(['42501'])
const CONNECTION_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EHOSTUNREACH',
  '57P01',
  '57P03',
  // too_many_connections: the server has no slot to give (max_connections, or the role's connection limit). A capacity
  // problem on the server's side, not a mistake in the request: CONNECTION_FAILED (502) rather than QUERY_FAILED (400).
  '53300',
])

function kindOf(code: string, message: string): AdapterErrorCode {
  if (AUTH_CODES.has(code)) return 'AUTH_FAILED'
  if (CONNECTION_CODES.has(code) || (code === 'UNKNOWN' && CONNECTION_MESSAGES.test(message)))
    return 'CONNECTION_FAILED'
  if (PERMISSION_CODES.has(code)) return 'PERMISSION_DENIED'
  return NOT_FOUND_CODES.has(code) ? 'NOT_FOUND' : 'QUERY_FAILED'
}

/** A failure of the driver or the server, as the error the API answers with. */
export function mapPgError(err: unknown): AdapterError {
  if (err instanceof AdapterError) return err
  const tls = tlsError(err)
  if (tls) return tls
  const e = (err ?? {}) as {
    code?: unknown
    message?: unknown
    detail?: unknown
    hint?: unknown
    position?: unknown
  }
  // pg-pool's wording when every connection stayed busy (or a new one did not open) for connectionTimeoutMillis.
  if (e.code === undefined && e.message === 'timeout exceeded when trying to connect') return poolBusyError()
  const code = typeof e.code === 'string' ? e.code : 'UNKNOWN'
  const message = typeof e.message === 'string' ? e.message : String(err)
  const kind = kindOf(code, message)
  const extra = [e.detail, e.hint].filter((x): x is string => typeof x === 'string' && x.length > 0)
  const detail = extra.length > 0 ? `${message} (${extra.join('; ')})` : message
  const position = Number(e.position)
  return new AdapterError(kind, `${code}: ${message}`, detail, {
    ...(code === 'UNKNOWN' ? {} : { nativeCode: code }),
    ...(Number.isInteger(position) && position > 0 ? { position } : {}),
  })
}
