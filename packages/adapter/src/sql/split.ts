import type { Dialect } from '@tsmyadmin/shared'
import { lexicalRules } from './lexical-rules.ts'

export interface Statement {
  /** Statement text (leading comments are kept so the user sees what ran). */
  sql: string
  /** 1-based line of the statement's first code token in the original script (its leading comments sit above). */
  line: number
}

const DELIMITER_LINE = /^[ \t]*DELIMITER[ \t]+(\S+)[ \t]*(?:\r?\n|$)/i

/** `COPY table (cols) FROM stdin` — the data that follows is part of the statement (see splitStatements). */
const COPY_FROM_STDIN = /^COPY\b[\s\S]*?\bFROM\s+STDIN\b/i

/** What a MySQL version comment (`/*!40000 ALTER TABLE … *\/`) has the server run; null when the text is not just one. */
export function versionCommentBody(sql: string): string | null {
  if (!sql.startsWith('/*!') || !sql.endsWith('*/') || sql.length < 5) return null
  return sql.slice(3, -2).replace(/^\d+/, '').trim()
}

/**
 * The statement text without the comments a dump writes above it (a MySQL `/*!…*\/` version comment is code and
 * stays). An unterminated comment swallows the rest: nothing is left to run.
 */
export function stripLeadingComments(sql: string, dialect: Dialect): string {
  let i = 0
  for (;;) {
    while (i < sql.length && /\s/.test(sql[i] as string)) i++
    const token = scanToken(sql, i, dialect)
    if (!token || token.kind === 'literal' || token.kind === 'version-comment' || token.kind === 'word')
      return sql.slice(i)
    if (token.kind === 'comment' && !token.closed) return ''
    i = token.end + (token.kind === 'line-comment' ? 1 : 0)
  }
}
/**
 * One lexical span the splitter skips over: what it is, where it ends (exclusive), and whether it was closed.
 * A `word` is a PostgreSQL name, read whole so that a `$` or an `E` inside it is not taken for the start of a dollar
 * quote or an escape string.
 */
interface SqlToken {
  kind: 'literal' | 'comment' | 'line-comment' | 'version-comment' | 'word'
  end: number
  closed: boolean
}

/** A dollar-quote tag as PostgreSQL reads it: an identifier (letters, digits after the first, non-ASCII) or empty. */
const DOLLAR_TAG = /^\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/

/**
 * A name (or key word) as PostgreSQL reads it (`ident_start`, then `ident_cont`): every non-ASCII character is a
 * letter to it (a surrogate pair too), and `$` continues a name, so `é$t$` and `a$b$` are one name each.
 */
const PG_WORD = /[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*/y

/** The '…' (or "…", `…`) opening at `open`: a doubled quote stays inside, and so does an escaped one if `backslash`. */
function quotedSpan(input: string, open: number, backslash: boolean): SqlToken {
  const q = input[open]
  const n = input.length
  let j = open + 1
  while (j < n) {
    const c = input[j]
    if (c === '\\' && backslash) j += 2
    else if (c === q && input[j + 1] === q) j += 2
    else if (c === q) return { kind: 'literal', end: j + 1, closed: true }
    else j++
  }
  return { kind: 'literal', end: n, closed: false }
}

/**
 * The literal, comment or (PostgreSQL) name starting at `i`, read as the server reads it, or null when `i` is other
 * code:
 * - literals: '…' (doubled quotes; backslash escapes on MySQL unless NO_BACKSLASH_ESCAPES, and in a PostgreSQL
 *   `E'…'`), "…", MySQL `…`, PostgreSQL `$tag$…$tag$`
 * - comments: `/* *\/` (nested on PostgreSQL, first `*\/` on MySQL; a MySQL `/*!…*\/` is a version comment the
 *   server executes), `--` (MySQL needs whitespace after it: `2--2` is arithmetic), `#` (MySQL only)
 * - names, on PostgreSQL only (`E'…'` starts an escape string only where the `E` is a name of its own: `abcE'…'` and
 *   `éE'…'` are the name, then a plain string). MySQL has neither dollar quotes nor E-strings, and under
 *   `DELIMITER $$` its `END$$` must still end the statement.
 * Every consumer of SQL text — the splitter, comment stripping, the audit log's redaction — shares these rules.
 */
function scanToken(input: string, i: number, dialect: Dialect, noBackslash = false): SqlToken | null {
  const rules = lexicalRules(dialect)
  const n = input.length
  const ch = input[i]
  if (ch === "'" || ch === '"' || (ch === '`' && rules.backtickIdentifiers))
    return quotedSpan(input, i, rules.backslashEscapes && ch !== '`' && !noBackslash)
  if (rules.dollarQuotes || rules.escapeStrings) {
    PG_WORD.lastIndex = i
    const word = PG_WORD.exec(input)?.[0]
    if (word) {
      if (rules.escapeStrings && (word === 'E' || word === 'e') && input[i + 1] === "'")
        return quotedSpan(input, i + 1, true)
      return { kind: 'word', end: i + word.length, closed: true }
    }
  }
  if (ch === '$' && rules.dollarQuotes) {
    const tag = DOLLAR_TAG.exec(input.slice(i))?.[0]
    if (!tag) return null
    const end = input.indexOf(tag, i + tag.length)
    return end === -1
      ? { kind: 'literal', end: n, closed: false }
      : { kind: 'literal', end: end + tag.length, closed: true }
  }
  if (ch === '/' && input[i + 1] === '*') {
    const kind = rules.versionComments && input[i + 2] === '!' ? 'version-comment' : 'comment'
    let depth = 1
    let j = i + 2
    while (j < n && depth > 0) {
      if (rules.nestedBlockComments && input[j] === '/' && input[j + 1] === '*') {
        depth++
        j += 2
      } else if (input[j] === '*' && input[j + 1] === '/') {
        depth--
        j += 2
      } else j++
    }
    return { kind, end: depth === 0 ? j : n, closed: depth === 0 }
  }
  if (
    (ch === '-' && input[i + 1] === '-' && (!rules.dashCommentNeedsSpace || /\s/.test(input[i + 2] ?? '\n'))) ||
    (ch === '#' && rules.hashComments)
  ) {
    const end = input.indexOf('\n', i)
    return { kind: 'line-comment', end: end === -1 ? n : end, closed: true }
  }
  return null
}

/**
 * The text without its comments (literals copied verbatim); a MySQL version comment keeps its body, since the
 * server runs it. For reading, not for replay.
 */
export function stripComments(sql: string, dialect: Dialect): string {
  let out = ''
  let i = 0
  while (i < sql.length) {
    const token = scanToken(sql, i, dialect)
    if (!token) {
      out += sql[i]
      i++
      continue
    }
    if (token.kind === 'literal' || token.kind === 'word') out += sql.slice(i, token.end)
    else if (token.kind === 'version-comment')
      out += ` ${versionCommentBody(sql.slice(i, token.end)) ?? sql.slice(i + 2, token.end).replace(/\*\/$/, '')} `
    else if (token.kind === 'comment') out += ' '
    i = token.end
  }
  return out
}

/** The text with every string emptied (`''`) and quoted identifiers kept: what is left names things or is a key word. */
export function emptyStrings(sql: string, dialect: Dialect): string {
  const identifierQuote = lexicalRules(dialect).backtickIdentifiers ? '`' : '"'
  let out = ''
  let i = 0
  while (i < sql.length) {
    const token = scanToken(sql, i, dialect)
    const end = token?.end ?? i + 1
    out += token?.kind === 'literal' && sql[i] !== identifierQuote ? "''" : sql.slice(i, end)
    i = end
  }
  return out
}

/**
 * The text with every string, quoted identifier and comment (a version comment too) replaced by a space: a word that
 * is left is one the server reads as code. What never closes stays: where it ends is not known, so what it holds
 * counts (a statement is taken for a plain read by the words that are not in it).
 */
export function stripLiterals(sql: string, dialect: Dialect): string {
  let out = ''
  let i = 0
  while (i < sql.length) {
    const token = scanToken(sql, i, dialect)
    const end = token?.end ?? i + 1
    out += token?.closed && token.kind !== 'word' ? ' ' : sql.slice(i, end)
    i = end
  }
  return out
}

/** The text without its last line break and the blanks before it; as it is when it does not end in one. */
function withoutLineEnd(text: string): string {
  if (!text.endsWith('\n')) return text
  let end = text.length - 1
  if (text[end - 1] === '\r') end--
  while (text[end - 1] === ' ' || text[end - 1] === '\t') end--
  return text.slice(0, end)
}

/**
 * A COPY block as the splitter assembles it, in its two parts: the statement, then the data lines (each with its
 * newline, so an empty table and one empty-string row stay distinct) up to the closing `\.`. Null for anything else.
 */
export function copyBlock(sql: string): { statement: string; data: string } | null {
  const lineEnd = sql.indexOf('\n', COPY_FROM_STDIN.exec(sql)?.[0].length ?? sql.length)
  if (lineEnd === -1 || lineEnd > sql.length - 3 || !sql.endsWith('\\.')) return null
  const line = withoutLineEnd(sql.slice(0, lineEnd + 1))
  return {
    statement: line.endsWith(';') ? withoutLineEnd(`${line.slice(0, -1)}\n`) : line,
    data: sql.slice(lineEnd + 1, -2),
  }
}

/** One `name = value` pair of a SET list (the value runs to the next comma outside quotes / parentheses). */
const SET_ASSIGNMENT =
  /(?:^|,)\s*(?:(?:SESSION|LOCAL)\s+|@@(?:session\.|global\.|persist\.|persist_only\.)?)?(sql_mode|autocommit|@[A-Za-z0-9_$.]+)\s*:?=\s*((?:'[^']*'|"[^"]*"|\([^)]*\)|[^,'"()])*)/gi
const SQL_MODE_REF = /^@@(?:session\.)?sql_mode$/i

/**
 * The session-level `name = value` pairs of a MySQL SET statement (sql_mode, autocommit, user variables) —
 * `SET @@global.x = …, @@session.x = …` keeps only the session pair — with names lower-cased and values trimmed.
 * [] for any other statement. Comments above the statement and a `/*!…*\/` wrapper are ignored.
 */
export function setAssignments(statement: string): { name: string; value: string }[] {
  let sql = stripLeadingComments(statement, 'mysql')
  sql = versionCommentBody(sql) ?? sql
  if (!/^SET\s/i.test(sql) || /^SET\s+(?:GLOBAL|PERSIST|PERSIST_ONLY)\s/i.test(sql)) return []
  const out: { name: string; value: string }[] = []
  for (const m of sql.slice(3).matchAll(SET_ASSIGNMENT)) {
    if (/@@(?:global|persist|persist_only)\./i.test(m[0] ?? '')) continue
    out.push({ name: (m[1] ?? '').toLowerCase(), value: (m[2] ?? '').trim() })
  }
  return out
}

/**
 * Follows what a MySQL `SET` statement does to NO_BACKSLASH_ESCAPES: a literal value decides directly, a user
 * variable restores what it was saved from (`SET @saved = @@sql_mode`; the default mode when the script never saved
 * it), REPLACE / CONCAT of the token are read as removing / adding it, and any other expression leaves the flag
 * as it is rather than guessing. The mysql CLI
 * does not parse this at all (it reads the server status after each statement); this is the closest static form.
 */
function trackSqlMode(statement: string, current: boolean, saved: Map<string, boolean>): boolean {
  let next = current
  for (const { name, value } of setAssignments(statement)) {
    if (name.startsWith('@')) {
      // `SET @saved = @@sql_mode` remembers the mode in force now.
      if (SQL_MODE_REF.test(value)) saved.set(name, next)
      continue
    }
    if (name !== 'sql_mode') continue
    const literal = /^(['"])([\s\S]*)\1$/.exec(value)
    if (literal) next = /NO_BACKSLASH_ESCAPES/i.test(literal[2] ?? '')
    // The server default never has the flag; a single unquoted mode name is read like a literal.
    else if (/^DEFAULT$/i.test(value)) next = false
    else if (/^[A-Z_]+$/i.test(value)) next = /^NO_BACKSLASH_ESCAPES$/i.test(value)
    // An unknown variable was saved before the script started: restoring it means back to the usual mode.
    else if (value.startsWith('@') && !value.startsWith('@@')) next = saved.get(value.toLowerCase()) ?? false
    else if (/^REPLACE\s*\(\s*@@(?:session\.)?sql_mode\s*,\s*['"]NO_BACKSLASH_ESCAPES['"]/i.test(value)) next = false
    else if (/^CONCAT(?:_WS)?\s*\([^)]*NO_BACKSLASH_ESCAPES/i.test(value)) next = true
  }
  return next
}

/**
 * Splits a multi-statement script on top-level statement terminators (`;` by default).
 * Handles: '...' / "..." strings (with '' and MySQL backslash escapes), `...` identifiers (MySQL),
 * -- and # (MySQL) line comments, block comments, PostgreSQL dollar quoting ($$ / $tag$), and the MySQL client's
 * `DELIMITER xx` command (a line on its own; `DELIMITER ;` restores the default) so stored routines can be pasted as-is.
 * Chunks that contain only comments/whitespace are dropped.
 */
export function splitStatements(
  input: string,
  dialect: Dialect,
  /**
   * Receives the statement delimiter in force when the input ends (`;` unless a DELIMITER line changed it) and
   * whether the input ended inside a literal, comment or COPY block (whatever follows would be swallowed).
   */
  state?: { delimiter?: string; unterminated?: boolean }
): Statement[] {
  return scan(input, dialect, state, true).statements
}

/**
 * How many statements `splitStatements` would return, without keeping them. A dump of 64 MB has well over a million,
 * and it is the array of them, not the count, that costs the memory (several times the size of the dump).
 */
export function countStatements(input: string, dialect: Dialect): number {
  return scan(input, dialect, undefined, false).count
}

/** The scan behind both: `keepAll` false holds only the last statement (a COPY block's data is added to it). */
function scan(
  input: string,
  dialect: Dialect,
  state: { delimiter?: string; unterminated?: boolean } | undefined,
  keepAll: boolean
): { statements: Statement[]; count: number } {
  const rules = lexicalRules(dialect)
  let unterminated = false
  const out: Statement[] = []
  let count = 0
  const emit = (statement: Statement) => {
    count++
    if (!keepAll) out.length = 0
    out.push(statement)
  }
  const n = input.length
  let i = 0
  let start = 0
  let line = 1
  let startLine = 1
  let hasCode = false
  let delimiter = ';'
  // PostgreSQL SQL-standard function bodies: `BEGIN ATOMIC ... END` holds statements separated by `;`.
  // CASE ... END inside such a body must not close it.
  let atomicDepth = 0
  let caseDepth = 0
  // MySQL: a `SET sql_mode = '…NO_BACKSLASH_ESCAPES…'` statement changes how later string literals are read
  // (a dump wraps programs created under that mode in exactly such statements).
  let noBackslash = false
  // `SET @saved = @@sql_mode` … `SET sql_mode = @saved`: the value a user variable holds, when known.
  const savedModes = new Map<string, boolean>()

  /** After a `COPY … FROM stdin;` the data lines up to the `\.` terminator belong to that statement. */
  let copyData = false
  const flush = (end: number) => {
    const sql = input.slice(start, end).trim()
    if (hasCode && sql.length > 0) {
      // pg_dump / mysqldump put a comment block above every statement: errors point at the code below it.
      const body = stripLeadingComments(sql, dialect)
      const lead = sql.slice(0, sql.length - body.length)
      emit({ sql, line: startLine + lead.split('\n').length - 1 })
      if (rules.tracksSqlMode) noBackslash = trackSqlMode(sql, noBackslash, savedModes)
      if (rules.copyFromStdin && COPY_FROM_STDIN.test(body)) copyData = true
    }
    hasCode = false
  }
  const countLines = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (input[k] === '\n') line++
  }
  const skipTo = (stop: number) => {
    countLines(i, stop)
    i = stop
  }

  while (i < n) {
    const ch = input[i] as string
    if (copyData) {
      // The block ends at a line holding only `\.`; the data (tabs, backslashes, quotes) is not SQL.
      copyData = false
      // The data starts on the next line (CRLF files included: a leading `\r` would be a phantom empty row).
      const from = input.startsWith('\r\n', i) ? i + 2 : input[i] === '\n' ? i + 1 : i
      const m = /(?:^|\n)\\\.[ \t]*(?:\r?\n|$)/.exec(input.slice(from))
      const stop = m ? from + m.index + m[0].length : n
      if (!m) unterminated = true
      const last = out[out.length - 1]
      // The terminator line itself is kept (`\.`), minus its line ending, so the executor can find the block's end.
      if (last) last.sql = `${last.sql}\n${withoutLineEnd(input.slice(from, stop))}`
      skipTo(stop)
      start = i
      startLine = line
      continue
    }
    // psql meta-commands (`\restrict`, `\connect`, `\.`) are a line each, only between statements.
    if (rules.psqlMetaCommands && ch === '\\' && !hasCode && /(?:^|\n)[ \t]*$/.test(input.slice(start, i))) {
      const end = input.indexOf('\n', i)
      const stop = end < 0 ? n : end
      const command = input.slice(i, stop).trim()
      // pg_dump ≥ 17.6 brackets the file in \restrict / \unrestrict, which only psql understands: no-ops here.
      if (!/^\\(?:un)?restrict\b/.test(command)) emit({ sql: command, line })
      skipTo(stop)
      start = i
      startLine = line
      continue
    }
    if (i === start && /\s/.test(ch)) {
      if (ch === '\n') line++
      i++
      start = i
      startLine = line
      continue
    }
    // DELIMITER is a client command: it must start a line and no code of the current statement may precede it
    // (leading comments are fine — mysqldump routine dumps begin with them).
    if (
      !hasCode &&
      rules.delimiterCommand &&
      (ch === 'D' || ch === 'd') &&
      /(?:^|\n)[ \t]*$/.test(input.slice(start, i))
    ) {
      const m = DELIMITER_LINE.exec(input.slice(i))
      if (m) {
        delimiter = m[1] as string
        skipTo(i + m[0].length)
        start = i
        startLine = line
        continue
      }
    }
    const token = scanToken(input, i, dialect, noBackslash)
    if (token?.kind === 'word') {
      if (rules.beginAtomic) {
        const upper = input.slice(i, token.end).toUpperCase()
        if (upper === 'BEGIN' && /^\s+ATOMIC\b/i.test(input.slice(token.end))) atomicDepth++
        else if (atomicDepth > 0 && upper === 'CASE') caseDepth++
        else if (atomicDepth > 0 && upper === 'END') {
          if (caseDepth > 0) caseDepth--
          else atomicDepth--
        }
      }
      hasCode = true
      skipTo(token.end)
      continue
    }
    if (token) {
      // MySQL executes "/*!40014 ... */" version comments (mysqldump's whole preamble is written that way), so
      // such a chunk is real code and must not be dropped as comment-only; so is any literal.
      if (token.kind === 'literal' || token.kind === 'version-comment') hasCode = true
      if (!token.closed) unterminated = true
      skipTo(token.end)
      continue
    }
    if (atomicDepth === 0 && (delimiter.length === 1 ? ch === delimiter : input.startsWith(delimiter, i))) {
      flush(i)
      i += delimiter.length
      start = i
      startLine = line
      continue
    }
    if (ch === '\n') line++
    else if (!/\s/.test(ch)) hasCode = true
    i++
  }
  flush(n)
  if (state) {
    state.delimiter = delimiter
    state.unterminated = unterminated
  }
  return { statements: out, count }
}
