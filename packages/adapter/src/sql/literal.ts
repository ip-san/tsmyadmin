import type { Cell, Dialect } from '@tsmyadmin/shared'
import { isBinaryCell, isCutCell, quoteLiteral } from '@tsmyadmin/shared'

/** MySQL string literal (backslash escapes are active unless NO_BACKSLASH_ESCAPES). */
export function mysqlLiteral(value: string): string {
  return quoteLiteral('mysql', value)
}

/** PostgreSQL string literal (standard_conforming_strings: backslash is literal). */
export function pgLiteral(value: string): string {
  return quoteLiteral('postgres', value)
}

function hex(base64: string): string {
  return Buffer.from(base64, 'base64').toString('hex')
}

/** A binary value: MySQL's hex literal, PostgreSQL's bytea in hex. */
const binaryLiteral = (dialect: Dialect, base64: string) =>
  dialect === 'mysql' ? `X'${hex(base64)}'` : `'\\x${hex(base64)}'::bytea`

/** MySQL has no boolean literal of its own: 1 and 0. */
function booleanLiteral(dialect: Dialect, value: boolean): string {
  if (dialect === 'mysql') return value ? '1' : '0'
  return value ? 'TRUE' : 'FALSE'
}

/** SQL literal for a wire cell, per dialect. Used only by the dump exporters. */
export function cellLiteral(dialect: Dialect, cell: Cell): string {
  if (cell === null) return 'NULL'
  // Dumps read with no cap, so a cut cell here is a programming error, not a value to write cut.
  if (isCutCell(cell)) throw new Error('a cut value cannot be written to a dump')
  if (isBinaryCell(cell)) return binaryLiteral(dialect, cell.$bin)
  switch (typeof cell) {
    case 'number':
      return Number.isFinite(cell) ? String(cell) : 'NULL'
    case 'boolean':
      return booleanLiteral(dialect, cell)
    default:
      return dialect === 'mysql' ? mysqlLiteral(cell) : pgLiteral(cell)
  }
}
