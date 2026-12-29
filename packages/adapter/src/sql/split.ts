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
export function splitStatements(input: string, dialect: Dialect): Statement[] {
  const statements: Statement[] = []
  for (const st of statementSteps(input, dialect)) if (st) statements.push(st)
  return statements
}

/** What is known of a script once all of it was read. */
export interface ScriptEnd {
  /** The statement delimiter in force where the input ends (`;` unless a DELIMITER line changed it). */
  delimiter: string
  /** The input ends inside a literal, comment or COPY block: whatever follows would be swallowed. */
  unterminated: boolean
  /** How many lines the input has. */
  lines: number
}

/**
 * The statements `splitStatements` returns, one by one as they are read, for a script too large to hold them all: a
 * dump of 64 MB has well over a million, and the array of them weighs several times the dump. A `null` is a point
 * where the reader may be paused, with no statement to hand over yet.
 */
export function* statementSteps(input: string, dialect: Dialect): Generator<Statement | null, ScriptEnd> {
  const splitter = new Splitter(input, dialect)
  yield* splitter.steps()
  return splitter.end
}

/** What is before the cursor on its line is blank: where a client command may start. */
const LINE_START = /(?:^|\n)[ \t]*$/

/** How many tokens the splitter reads before it lets its reader pause. */
const STEP = 1000

/** The scan behind both: one pass over the script, with the cursor (`i`) always between two tokens. */
class Splitter {
  /** The statement delimiter in force (a DELIMITER line changes it). */
  private delimiter = ';'
  private unterminated = false
  /** The statement just read, until it is handed over: a COPY block's only once its data was added to it. */
  private ready: Statement | null = null

  private readonly rules: ReturnType<typeof lexicalRules>
  private i = 0
  private line = 1
  /** Where the statement being read starts, and its line. */
  private start = 0
  private startLine = 1
  /** Whether it holds anything but comments and blanks so far. */
  private hasCode = false
  // PostgreSQL SQL-standard function bodies: `BEGIN ATOMIC ... END` holds statements separated by `;`.
  // CASE ... END inside such a body must not close it.
  private atomicDepth = 0
  private caseDepth = 0
  // MySQL: a `SET sql_mode = '…NO_BACKSLASH_ESCAPES…'` statement changes how later string literals are read
  // (a dump wraps programs created under that mode in exactly such statements).
  private noBackslash = false
  /** `SET @saved = @@sql_mode` … `SET sql_mode = @saved`: the value a user variable holds, when known. */
  private readonly savedModes = new Map<string, boolean>()
  /** After a `COPY … FROM stdin;` the data lines up to the `\.` terminator belong to that statement. */
  private copyData = false

  constructor(
    private readonly input: string,
    private readonly dialect: Dialect
  ) {
    this.rules = lexicalRules(dialect)
  }

  *steps(): Generator<Statement | null, void> {
    const { input } = this
    let tokens = 0
    while (this.i < input.length) {
      if (++tokens % STEP === 0) yield null
      const ch = input[this.i] as string
      if (this.copyData) this.readCopyData()
      else if (!this.readMetaCommand(ch) && !this.skipLeadingBlank(ch) && !this.readDelimiterCommand(ch))
        this.readCode(ch)
      if (this.ready && !this.copyData) {
        yield this.ready
        this.ready = null
      }
    }
    this.flush(input.length)
    if (this.ready) yield this.ready
  }

  get end(): ScriptEnd {
    return { delimiter: this.delimiter, unterminated: this.unterminated, lines: this.line }
  }

  /** Ends the statement being read at `end`; one of only comments and blanks is dropped. */
  private flush(end: number): void {
    const sql = this.input.slice(this.start, end).trim()
    if (this.hasCode && sql.length > 0) {
      // pg_dump / mysqldump put a comment block above every statement: errors point at the code below it.
      const body = stripLeadingComments(sql, this.dialect)
      const lead = sql.slice(0, sql.length - body.length)
      this.ready = { sql, line: this.startLine + lead.split('\n').length - 1 }
      if (this.rules.tracksSqlMode) this.noBackslash = trackSqlMode(sql, this.noBackslash, this.savedModes)
      if (this.rules.copyFromStdin && COPY_FROM_STDIN.test(body)) this.copyData = true
    }
    this.hasCode = false
  }

  /** Moves the cursor to `stop`, counting the lines it passes. */
  private skipTo(stop: number): void {
    for (let k = this.i; k < stop; k++) if (this.input[k] === '\n') this.line++
    this.i = stop
  }

  /** The next statement starts at the cursor. */
  private startHere(): void {
    this.start = this.i
    this.startLine = this.line
  }

  /** The data of a COPY block: up to a line holding only `\.`; what is in it (tabs, backslashes, quotes) is not SQL. */
  private readCopyData(): void {
    const { input, i } = this
    this.copyData = false
    // The data starts on the next line (CRLF files included: a leading `\r` would be a phantom empty row).
    const from = input.startsWith('\r\n', i) ? i + 2 : input[i] === '\n' ? i + 1 : i
    const m = /(?:^|\n)\\\.[ \t]*(?:\r?\n|$)/.exec(input.slice(from))
    const stop = m ? from + m.index + m[0].length : input.length
    if (!m) this.unterminated = true
    const { ready } = this
    // The terminator line itself is kept (`\.`), minus its line ending, so the executor can find the block's end.
    if (ready) ready.sql = `${ready.sql}\n${withoutLineEnd(input.slice(from, stop))}`
    this.skipTo(stop)
    this.startHere()
  }

  /** Only blanks precede the cursor on its line, and no code of the current statement precedes it. */
  private atCommandStart(): boolean {
    return !this.hasCode && LINE_START.test(this.input.slice(this.start, this.i))
  }

  /** psql meta-commands (`\restrict`, `\connect`, `\.`) are a line each, only between statements. */
  private readMetaCommand(ch: string): boolean {
    if (ch !== '\\' || !this.rules.psqlMetaCommands || !this.atCommandStart()) return false
    const end = this.input.indexOf('\n', this.i)
    const stop = end < 0 ? this.input.length : end
    const command = this.input.slice(this.i, stop).trim()
    // pg_dump ≥ 17.6 brackets the file in \restrict / \unrestrict, which only psql understands: no-ops here.
    if (!/^\\(?:un)?restrict\b/.test(command)) this.ready = { sql: command, line: this.line }
    this.skipTo(stop)
    this.startHere()
    return true
  }

  private skipLeadingBlank(ch: string): boolean {
    if (this.i !== this.start || !/\s/.test(ch)) return false
    this.skipTo(this.i + 1)
    this.startHere()
    return true
  }

  /**
   * DELIMITER is a client command: it must start a line and no code of the current statement may precede it
   * (leading comments are fine — mysqldump routine dumps begin with them).
   */
  private readDelimiterCommand(ch: string): boolean {
    if ((ch !== 'D' && ch !== 'd') || !this.rules.delimiterCommand || !this.atCommandStart()) return false
    const m = DELIMITER_LINE.exec(this.input.slice(this.i))
    if (!m) return false
    this.delimiter = m[1] as string
    this.skipTo(this.i + m[0].length)
    this.startHere()
    return true
  }

  /** One token of a statement, the delimiter that ends it, or one other character. */
  private readCode(ch: string): void {
    const token = scanToken(this.input, this.i, this.dialect, this.noBackslash)
    if (token) {
      if (token.kind === 'word' && this.rules.beginAtomic) this.trackAtomicBody(token.end)
      // MySQL executes "/*!40014 ... */" version comments (mysqldump's whole preamble is written that way), so
      // such a chunk is real code and must not be dropped as comment-only; so is any literal.
      if (token.kind !== 'comment' && token.kind !== 'line-comment') this.hasCode = true
      if (!token.closed) this.unterminated = true
      this.skipTo(token.end)
    } else if (this.atDelimiter(ch)) {
      this.flush(this.i)
      this.i += this.delimiter.length
      this.startHere()
    } else {
      if (ch === '\n') this.line++
      else if (!/\s/.test(ch)) this.hasCode = true
      this.i++
    }
  }

  private atDelimiter(ch: string): boolean {
    if (this.atomicDepth > 0) return false
    return this.delimiter.length === 1 ? ch === this.delimiter : this.input.startsWith(this.delimiter, this.i)
  }

  /** Follows the word that ends at `end` into and out of a `BEGIN ATOMIC … END` body. */
  private trackAtomicBody(end: number): void {
    const word = this.input.slice(this.i, end).toUpperCase()
    if (word === 'BEGIN' && /^\s+ATOMIC\b/i.test(this.input.slice(end))) this.atomicDepth++
    else if (this.atomicDepth === 0) return
    else if (word === 'CASE') this.caseDepth++
    else if (word === 'END') {
      if (this.caseDepth > 0) this.caseDepth--
      else this.atomicDepth--
    }
  }
}
