import { stripTrailingSemicolons } from '@tsmyadmin/shared'

/**
 * EXPLAIN only makes sense for exactly one statement. A `;` before the end means several — a conservative
 * check (a `;` inside a string literal also disables the button), which is fine for a convenience action.
 */
export function isSingleStatement(sql: string): boolean {
  const body = stripTrailingSemicolons(sql)
  return body.length > 0 && !body.includes(';')
}

/**
 * The text with comments and string / identifier literals blanked out, so keywords are looked for in code only.
 * Deliberately not the adapter's lexer: `apps/web` may not import it (`check:arch`), and this powers an advisory
 * warning, not a correctness decision — over-blanking costs a confirmation, never a wrong answer.
 */
function codeOnly(sql: string): string {
  let out = ''
  for (let i = 0; i < sql.length; i++) {
    const end = blankedEnd(sql, i)
    if (end === null) out += sql[i]
    else {
      out += ' '
      i = end
    }
  }
  return out
}

/** The last character of the comment or literal that starts at `i`; null when none starts there. */
function blankedEnd(sql: string, i: number): number | null {
  const c = sql[i] as string
  if ((c === '-' && sql[i + 1] === '-') || c === '#') {
    const end = sql.indexOf('\n', i)
    return end === -1 ? sql.length : end
  }
  if (c === '/' && sql[i + 1] === '*') {
    const end = sql.indexOf('*/', i + 2)
    return end === -1 ? sql.length : end + 1
  }
  return c === "'" || c === '"' || c === '`' ? literalEnd(sql, i, c) : null
}

/** The closing quote of the literal that opens at `i` (a doubled quote and a backslash do not close it). */
function literalEnd(sql: string, i: number, quote: string): number {
  let j = i + 1
  while (j < sql.length) {
    if (sql[j] === '\\') j += 2
    else if (sql[j] === quote && sql[j + 1] === quote) j += 2
    else if (sql[j] === quote) break
    else j++
  }
  return Math.min(j, sql.length)
}

/**
 * Statements in `sql` that would change every row: an `UPDATE` or `DELETE` without a `WHERE`. Advisory only —
 * it asks for a confirmation, so a false positive costs a click and a miss is merely today's behaviour. A
 * `LIMIT` without `WHERE` still counts: it bounds the damage but not which rows.
 */
export function unboundedWrites(sql: string): string[] {
  const code = codeOnly(sql)
  const found: string[] = []
  for (const part of code.split(';')) {
    const body = part.trim()
    if (body === '') continue
    if (/^(?:UPDATE|DELETE)\b/i.test(body) && !/\bWHERE\b/i.test(body)) found.push(body.split(/\s+/)[0] ?? '')
  }
  return found
}
