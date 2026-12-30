import { stripTrailingSemicolons } from '@tsmyadmin/shared'

/** `EXPLAIN <sql>`; a statement that already starts with EXPLAIN is returned as it is (`EXPLAIN EXPLAIN` is a syntax error). */
export function explainStatement(sql: string): string {
  const body = stripTrailingSemicolons(sql)
  return /^EXPLAIN\b/i.test(body) ? body : `EXPLAIN ${body}`
}

/**
 * The closing quote of the string or quoted name that opens at `i` (a doubled quote and a backslash do not close
 * it); the end of the text when it never closes. Deliberately not the adapter's lexer: `apps/web` may not import it
 * (`check:arch`), and its callers only blank literals out before looking for keywords.
 */
export function literalEnd(text: string, i: number, quote: string): number {
  let j = i + 1
  while (j < text.length) {
    if (text[j] === '\\') j += 2
    else if (text[j] === quote && text[j + 1] === quote) j += 2
    else if (text[j] === quote) break
    else j++
  }
  return Math.min(j, text.length)
}
