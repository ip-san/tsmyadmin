import { type Cell, isBinaryCell, isCutBinaryCell, isTruncatedCell } from '@tsmyadmin/shared'
import { locale } from '@/config/locale.ts'
import { ApiError } from './api.ts'

export type CellDisplay =
  | { kind: 'null' }
  /** `bytes` is the size of the whole value; `shown` how many of them the page holds, where the server cut it. */
  | { kind: 'binary'; bytes: number; shown?: number }
  /** Text the server cut to its display limit: `text` is the head, `length` the full character count. */
  | { kind: 'truncated'; text: string; length: number }
  | { kind: 'text'; text: string; empty: boolean }

/** Cells the page holds no complete text for (binary, or text cut to the display limit): shown, never edited. */
export function isOpaqueCell(cell: Cell): boolean {
  return isBinaryCell(cell) || isTruncatedCell(cell)
}

/** How a wire Cell should be rendered. */
export function describeCell(cell: Cell): CellDisplay {
  if (cell === null) return { kind: 'null' }
  if (isBinaryCell(cell)) {
    const held =
      Math.floor((cell.$bin.length * 3) / 4) - (cell.$bin.endsWith('==') ? 2 : cell.$bin.endsWith('=') ? 1 : 0)
    return isCutBinaryCell(cell) ? { kind: 'binary', bytes: cell.size, shown: held } : { kind: 'binary', bytes: held }
  }
  if (isTruncatedCell(cell)) return { kind: 'truncated', text: cell.$text, length: cell.length }
  const text = typeof cell === 'string' ? cell : String(cell)
  return { kind: 'text', text, empty: text.length === 0 }
}

/** A binary value in words: its size, and how much of it the page holds where that is not all. */
export function binaryText(d: { bytes: number; shown?: number }): string {
  return d.shown === undefined ? locale.common.binary(d.bytes) : locale.common.cutBinary(d.bytes, d.shown)
}

/** What the cell is rendered as (a cut text carries its note); not a value to write anywhere. */
export function cellToText(cell: Cell): string {
  const d = describeCell(cell)
  switch (d.kind) {
    case 'null':
      return locale.common.null
    case 'binary':
      return binaryText(d)
    case 'truncated':
      return `${d.text}${locale.common.truncatedText(d.length)}`
    case 'text':
      return d.text
  }
}

/** Value to put in an <input> when editing (NULL handled separately). */
export function cellToEditable(cell: Cell): string {
  if (cell === null || isOpaqueCell(cell)) return ''
  return typeof cell === 'string' ? cell : String(cell)
}

/** Codes whose Japanese text says everything; the server's English message would only repeat it. */
const SELF_EXPLANATORY = new Set<string>([
  'INTERNAL',
  'AUTH_FAILED',
  'DB_TLS_REQUIRED',
  'DB_TLS_FAILED',
  'UNAUTHENTICATED',
  'RATE_LIMITED',
  'SECOND_FACTOR_REQUIRED',
  'SECOND_FACTOR_INVALID',
  'NETWORK',
  'HOST_NOT_ALLOWED',
  'PAYLOAD_TOO_LARGE',
])

export function errorMessage(err: unknown): string {
  // fetch() itself failed: the server is unreachable, not broken.
  if (err instanceof ApiError && err.status === 0) return locale.errors.NETWORK
  if (err && typeof err === 'object' && 'code' in err && typeof err.code === 'string') {
    // A reason the server named is rendered in the user's language, with its parameters.
    if ('reason' in err && typeof err.reason === 'string' && Object.hasOwn(locale.reasons, err.reason)) {
      const render = locale.reasons[err.reason as keyof typeof locale.reasons]
      const params = 'params' in err && err.params && typeof err.params === 'object' ? err.params : {}
      return render(params as Record<string, string | number>)
    }
    // A proxy answers for a server that is down or starting again: unreachable too, with the status as the clue.
    if (err instanceof ApiError && /^HTTP 50[234]$/.test(err.message)) return `${locale.errors.NETWORK}: ${err.message}`
    const code = err.code as keyof typeof locale.errors
    const base = locale.errors[code] ?? locale.errors.INTERNAL
    const message = 'message' in err && typeof err.message === 'string' ? err.message : ''
    // A DB-native message (QUERY_FAILED, …) is kept verbatim: DBAs want it. Generic codes drop the English echo,
    // except the bare status of a non-JSON upstream reply (`HTTP 502` from a proxy), which is the only clue.
    const detail =
      'detail' in err && typeof err.detail === 'string'
        ? err.detail
        : !SELF_EXPLANATORY.has(code) || /^HTTP \d{3}$/.test(message)
          ? message
          : ''
    const native = 'nativeCode' in err && typeof err.nativeCode === 'string' ? ` [${err.nativeCode}]` : ''
    return detail ? `${base}: ${detail}${native}` : `${base}${native}`
  }
  if (err instanceof Error) return err.message
  // A thrown plain object that carries a message but no API code (a parsed body, a library's own error shape):
  // its message says more than `[object Object]` would.
  if (typeof err === 'object' && err !== null && 'message' in err && typeof err.message === 'string') return err.message
  return String(err)
}
