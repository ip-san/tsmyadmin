/**
 * Lays statements out over lines: a clause to a line, and the select list, the conditions and the rows of a VALUES
 * list one to a line under it. Only whitespace between tokens changes. Words keep their case and the text of a
 * string, an identifier or a comment stays exactly as written, so formatting never alters what a statement means.
 * A subquery in parentheses stays on its line.
 */

export interface SqlToken {
  kind: 'word' | 'quoted' | 'comment' | 'punct'
  text: string
  /** Whitespace came before it in the source. */
  gap: boolean
  /** A blank line came before it in the source. */
  blank: boolean
  /** Where in the source it starts. */
  start: number
}

const PATTERNS: [RegExp, SqlToken['kind']][] = [
  [/^(?:--[^\n]*|#[^\n]*|\/\*[\s\S]*?(?:\*\/|$))/, 'comment'],
  [/^\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/, 'quoted'],
  [/^[\p{L}_][\w$\p{L}]*/u, 'word'],
  [/^\d[\d.]*(?:[eE][+-]?\d+)?/, 'word'],
]

/** The end of a quoted run that starts at `start`: a doubled quote (and, in strings, a backslash) is inside it. */
function quotedEnd(sql: string, start: number): number {
  const quote = sql.charAt(start)
  let i = start + 1
  while (i < sql.length) {
    if (sql.charAt(i) === '\\' && quote !== '`') i += 2
    else if (sql.charAt(i) === quote && sql.charAt(i + 1) === quote) i += 2
    else if (sql.charAt(i) === quote) return i + 1
    else i++
  }
  return sql.length
}

/** The statement as tokens (strings, identifiers, comments, words, punctuation), each with where it starts. */
export function tokenizeSql(sql: string): SqlToken[] {
  const out: SqlToken[] = []
  let i = 0
  let gap = false
  let blank = false
  while (i < sql.length) {
    const rest = sql.slice(i)
    const space = /^\s+/.exec(rest)
    if (space) {
      gap = true
      if ((space[0].match(/\n/g) ?? []).length >= 2) blank = true
      i += space[0].length
      continue
    }
    const ch = sql.charAt(i)
    let text: string
    let kind: SqlToken['kind']
    if (ch === "'" || ch === '"' || ch === '`') {
      text = sql.slice(i, quotedEnd(sql, i))
      kind = 'quoted'
    } else {
      const hit = PATTERNS.map(([re, k]) => ({ m: re.exec(rest), k })).find((x) => x.m)
      text = hit?.m?.[0] ?? ch
      kind = hit?.k ?? 'punct'
    }
    out.push({ kind, text, gap, blank, start: i })
    gap = false
    blank = false
    i += text.length
  }
  return out
}

/** Clauses that start a line at the top level. */
const CLAUSE = new Set([
  'from',
  'where',
  'having',
  'limit',
  'offset',
  'values',
  'set',
  'returning',
  'union',
  'intersect',
  'except',
])
const JOIN_LEAD = new Set(['inner', 'left', 'right', 'full', 'cross', 'natural', 'straight_join'])
/** Statement keywords that only start a line when they start a statement (`FOR UPDATE`, `ON DELETE` do not). */
const STATEMENT = new Set(['insert', 'update', 'delete', 'replace', 'with'])
/** Clauses whose comma-separated items go one to a line. */
const LISTED = new Set(['select', 'set', 'group', 'order', 'values'])

/** Whether a word opens a join: `LEFT` (not the function `left(`), or a `JOIN` that no such word came before. */
const startsJoin = (word: string, prevWord: string, call: boolean) =>
  (JOIN_LEAD.has(word) && !call) || (word === 'join' && !JOIN_LEAD.has(prevWord) && prevWord !== 'outer')

/**
 * The clause that `word` (in lower case, outside parentheses) starts on a line of its own; null when it starts none.
 * `clause` is the one the word is in.
 */
function clauseStarting(
  word: string,
  around: { prev: SqlToken | undefined; next: SqlToken | undefined; clause: string }
): string | null {
  const { prev, next, clause } = around
  const prevWord = lower(prev)
  const call = next?.text === '('
  if (word === 'select') return word
  if (STATEMENT.has(word) && (prev === undefined || prev.text === ';')) return word
  if ((word === 'group' || word === 'order') && next?.text.toLowerCase() === 'by') return word
  if (startsJoin(word, prevWord, call)) return 'join'
  if (!CLAUSE.has(word) || (word === 'from' && clause === 'delete')) return null
  // `VALUES (…)` is the row list of an INSERT, but `values(col)` elsewhere is a function.
  return !call || (word === 'values' && (clause === 'insert' || clause === 'replace')) ? word : null
}

const lower = (t: SqlToken | undefined) => (t?.kind === 'word' ? t.text.toLowerCase() : '')
/** Clauses in which AND / OR start a line. */
const CONDITIONS = new Set(['where', 'join', 'having'])

/** The text being written, and where in the statement the writer is. */
class Formatter {
  /** Finished lines, and the one being written: trimming the whole text at every line would take its length squared. */
  private readonly lines: string[] = []
  private line = ''
  private atLineStart = true
  private depth = 0
  private clause = ''
  private between = false

  private breakLine(indent: number): void {
    // Already at the start of a line (a line comment ended it, indented for the next item): a clause that follows
    // takes its own indent rather than the one left there.
    if (!this.atLineStart) this.lines.push(this.line.trimEnd())
    this.line = '  '.repeat(indent)
    this.atLineStart = true
  }

  private emit(t: SqlToken): void {
    this.line += this.atLineStart || !t.gap ? t.text : ` ${t.text}`
    this.atLineStart = false
  }

  private get listed(): boolean {
    return this.depth === 0 && LISTED.has(this.clause)
  }

  private comment(t: SqlToken): void {
    this.emit(t)
    if (t.text.startsWith('--') || t.text.startsWith('#')) this.breakLine(this.listed ? 1 : 0)
  }

  private punct(t: SqlToken): void {
    if (t.text === '(') this.depth++
    if (t.text === ')') this.depth = Math.max(0, this.depth - 1)
    this.emit(t)
    if (t.text === ';' && this.depth === 0) {
      this.breakLine(0)
      this.lines.push('')
      this.clause = ''
    } else if (t.text === ',' && this.listed) this.breakLine(1)
  }

  /** A word outside parentheses: the line break it calls for, if any. */
  private topLevelWord(word: string, prev: SqlToken | undefined, next: SqlToken | undefined): void {
    const started = clauseStarting(word, { prev, next, clause: this.clause })
    if (started !== null) {
      this.breakLine(0)
      this.clause = started
    } else if (word === 'between') this.between = true
    else if ((word === 'and' || word === 'or') && CONDITIONS.has(this.clause)) {
      // The AND of `BETWEEN a AND b` belongs to it.
      if (word === 'and' && this.between) this.between = false
      else this.breakLine(1)
    }
  }

  take(t: SqlToken, prev: SqlToken | undefined, next: SqlToken | undefined): void {
    if (t.blank && !this.atLineStart) this.breakLine(0)
    if (t.kind === 'comment') return this.comment(t)
    if (t.kind === 'punct') return this.punct(t)
    const word = lower(t)
    if (this.depth === 0 && word !== '') this.topLevelWord(word, prev, next)
    this.emit(t)
  }

  text(): string {
    return [...this.lines, this.line].join('\n').trim()
  }
}

export function formatSql(sql: string): string {
  const tokens = tokenizeSql(sql)
  const formatter = new Formatter()
  tokens.forEach((t, i) => {
    formatter.take(t, tokens[i - 1], tokens[i + 1])
  })
  return formatter.text()
}
