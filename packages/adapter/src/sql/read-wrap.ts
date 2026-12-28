/**
 * The row cap of the SQL console for PostgreSQL: a plain read is run as a subquery with a LIMIT.
 * (MySQL sets `sql_select_limit` for the script instead; see `capResultRows` in mysql/adapter.ts.)
 */
import { type Dialect, stripTrailingSemicolons } from '@tsmyadmin/shared'
import { stripLeadingComments, stripLiterals } from './split.ts'

const READ_START = /^\s*(?:\(|(?:SELECT|WITH|VALUES|TABLE)\b)/i
const NOT_WRAPPABLE =
  /\b(?:INTO|FOR\s+(?:UPDATE|SHARE|NO\s+KEY\s+UPDATE|KEY\s+SHARE)|LOCK\s+IN\s+SHARE\s+MODE|INSERT|UPDATE|DELETE|MERGE)\b/i

/**
 * A plain read: it starts as one (SELECT, WITH, VALUES, TABLE, a parenthesis), and writes, locks or stores nothing
 * (no INTO, FOR UPDATE / SHARE, LOCK IN SHARE MODE, nor INSERT / UPDATE / DELETE / MERGE, also inside a WITH).
 * Leading comments must be gone; a word in a literal or a comment does not count.
 */
export function isPlainRead(code: string, dialect: Dialect): boolean {
  return READ_START.test(code) && !NOT_WRAPPABLE.test(stripLiterals(code, dialect))
}

export const WRAP_PREFIX = 'SELECT * FROM (\n'

/**
 * Subquery form of a plain read with a row cap, or null when the statement must run as written. The body is
 * placed on its own line so a trailing `--` comment cannot swallow the closing parenthesis; data-modifying
 * statements (also inside a WITH) are never wrapped.
 */
export function wrapReadOnly(sql: string, limit: number, dialect: Dialect = 'postgres'): string | null {
  const body = stripTrailingSemicolons(sql)
  // Leading comments stay in the text the user sees, but do not count when deciding whether this is a read.
  const code = stripLeadingComments(body, dialect)
  if (!isPlainRead(code, dialect)) return null
  return `${WRAP_PREFIX}${body}\n) AS _tsmyadmin LIMIT ${Math.max(1, Math.floor(limit))}`
}
