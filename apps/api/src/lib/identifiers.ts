import { type ApiError, capabilities, type Dialect } from '@tsmyadmin/shared'
import { apiError } from './errors.ts'

const NAME_KEYS = new Set(['name', 'newName', 'table', 'database', 'schema', 'refTable', 'user', 'valueColumn'])
const encoder = new TextEncoder()
/** MariaDB allows 128 characters in an account name where MySQL allows 32 (checked on MariaDB 10.11 and 11.8). */
const MARIADB_ACCOUNT_MAX = 128

type TooLong = { name: string; max: number }
/** What a name is measured against: its length in the server's unit, and the limits of a name and of an account. */
interface Limits {
  length: (s: string) => number
  max: number
  accountMax: number | null
}
/** The keys whose arrays hold column names. */
const COLUMN_LISTS = new Set(['columns', 'refColumns', 'keyColumns'])

function checkName(value: string, key: string | null, limits: Limits): TooLong | null {
  if (key === null || !NAME_KEYS.has(key)) return null
  const limit = key === 'user' && limits.accountMax !== null ? limits.accountMax : limits.max
  return limits.length(value) > limit ? { name: value, max: limit } : null
}

/** The first of `values` that holds a name over the limit, each looked at under the key `keyOf` gives it. */
function firstTooLong<T>(
  values: Iterable<T>,
  limits: Limits,
  entry: (v: T) => [unknown, string | null]
): TooLong | null {
  for (const v of values) {
    const hit = visit(...entry(v), limits)
    if (hit) return hit
  }
  return null
}

function visit(value: unknown, key: string | null, limits: Limits): TooLong | null {
  if (typeof value === 'string') return checkName(value, key, limits)
  if (Array.isArray(value)) {
    const itemKey = key !== null && COLUMN_LISTS.has(key) ? 'name' : null
    return firstTooLong(value, limits, (v) => [v, itemKey])
  }
  if (!value || typeof value !== 'object') return null
  // `user: { name, host }` — the host is a pattern, not an identifier.
  return firstTooLong(Object.entries(value), limits, ([k, v]) => [
    v,
    k === 'user' && v && typeof v === 'object' ? null : k,
  ])
}

/**
 * The first identifier in an operation (a DDL or account op) longer than the server allows, or null. Objects are
 * walked recursively; only the keys that carry object names are considered (a host, a comment or a default value
 * may legitimately be long). `serverVersion` tells MariaDB from MySQL, which share a dialect but not the account limit.
 */
export function tooLongIdentifier(op: unknown, dialect: Dialect, serverVersion = ''): TooLong | null {
  const { max, unit, accountMax: dialectAccountMax } = capabilities(dialect).identifier
  const accountMax =
    dialectAccountMax !== null && /mariadb/i.test(serverVersion) ? MARIADB_ACCOUNT_MAX : dialectAccountMax
  const length = (s: string) => (unit === 'bytes' ? encoder.encode(s).length : [...s].length)
  return visit(op, null, { length, max, accountMax })
}

/** The 400 body for an identifier over the limit (the client renders `reason` with `params`). */
export function identifierTooLong(long: TooLong): ApiError {
  return {
    ...apiError('VALIDATION', `Identifier "${long.name}" is longer than ${long.max}`),
    reason: 'IDENTIFIER_TOO_LONG',
    params: { name: long.name.slice(0, 80), max: long.max },
  }
}
