import type { Dialect } from '@tsmyadmin/shared'
import { quoteIdentifier } from '@tsmyadmin/shared'

/** What a bookmarked statement may name with `[NAME]`: the place it is loaded into (phpMyAdmin's bookmark variables). */
export interface BookmarkContext {
  db: string
  schema?: string | undefined
  user: string
  host: string
  dialect: Dialect
}

const PLAIN = /^[A-Za-z_][A-Za-z0-9_$]*$/
const VARIABLE = /^\[(DB|SCHEMA|USER|HOST)\]/

const identifier = (name: string, dialect: Dialect) => {
  if (PLAIN.test(name)) return name
  return quoteIdentifier(dialect, name)
}

/** What one place of the statement writes, how many characters it read, and the quote that is open after it. */
interface Piece {
  text: string
  length: number
  /** The quote character we are inside of, or '' for code. */
  inside: string
}
/** A `[NAME]` that is known here. */
interface Found {
  name: string
  value: string
  length: number
}
type Find = (at: number) => Found | null

/** A place in code: a quote opens a literal, and a name stands as an identifier (or, for the user and host, as it is). */
function codePiece(sql: string, i: number, find: Find, dialect: Dialect): Piece {
  const ch = sql[i] as string
  if (ch === "'" || ch === '"' || ch === '`') return { text: ch, length: 1, inside: ch }
  const found = ch === '[' ? find(i) : null
  if (!found) return { text: ch, length: 1, inside: '' }
  const asIdentifier = found.name === 'DB' || found.name === 'SCHEMA'
  return { text: asIdentifier ? identifier(found.value, dialect) : found.value, length: found.length, inside: '' }
}

/** A place inside a literal: doubling and backslashes end it only on a lone quote, and a name is written into the text. */
function literalPiece(sql: string, i: number, find: Find, inside: string): Piece {
  const ch = sql[i] as string
  if (ch === '\\' && inside !== '`') return { text: ch + (sql[i + 1] ?? ''), length: 2, inside }
  if (ch === inside) {
    return sql[i + 1] === inside ? { text: ch + ch, length: 2, inside } : { text: ch, length: 1, inside: '' }
  }
  const found = ch === '[' ? find(i) : null
  if (!found) return { text: ch, length: 1, inside }
  return { text: found.value.replaceAll(inside, inside + inside), length: found.length, inside }
}

/**
 * `[DB]`, `[SCHEMA]`, `[USER]` and `[HOST]` replaced by where the statement is loaded, so one bookmark serves every
 * database. Where the name stands as an identifier (`[DB].orders`) it is quoted the way the server wants unless it is
 * a plain name; inside a string literal (`'[DB]'`) it is written into the text with the quote doubled. `[USER]` and
 * `[HOST]` are values, written as they are. A name it does not know is left alone, and so is `[DB` without its bracket.
 * The statement is shown in the editor for the user to read before it runs.
 */
export function expandVariables(sql: string, context: BookmarkContext): string {
  const values: Record<string, string | undefined> = {
    DB: context.db,
    SCHEMA: context.schema,
    USER: context.user,
    HOST: context.host,
  }
  const find: Find = (at) => {
    const m = VARIABLE.exec(sql.slice(at))
    const name = m?.[1]
    const value = name === undefined ? undefined : values[name]
    return m && name !== undefined && value !== undefined ? { name, value, length: m[0].length } : null
  }
  let out = ''
  let inside = ''
  for (let i = 0; i < sql.length; ) {
    const piece = inside === '' ? codePiece(sql, i, find, context.dialect) : literalPiece(sql, i, find, inside)
    out += piece.text
    i += piece.length
    inside = piece.inside
  }
  return out
}
