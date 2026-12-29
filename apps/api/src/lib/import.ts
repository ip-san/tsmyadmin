import type { DatabaseAdapter } from '@tsmyadmin/adapter'
import {
  type ScriptEnd,
  type Statement,
  setAssignments,
  statementSteps,
  stripLeadingComments,
  versionCommentBody,
} from '@tsmyadmin/adapter'
import type {
  Dialect,
  ImportError,
  ImportReason,
  ImportResult,
  ImportWarning,
  Namespace,
  StatementResult,
} from '@tsmyadmin/shared'
import { capabilities } from '@tsmyadmin/shared'
import type { EarlyStop } from './import-stop.ts'
import { paced, pacedResult } from './pace.ts'

const MAX_ERRORS = 20
const SQL_IMPORT_TIMEOUT_MS = 10 * 60 * 1000
/** Progress is reported at most this often (statements) so a 100k-statement file does not flood the stream. */
const PROGRESS_EVERY = 100

/** Thrown for user-fixable input problems (mapped to 400 VALIDATION by the route; the client localises `reason`). */
export class ImportValidationError extends Error {
  readonly reason: ImportReason
  readonly params: Record<string, string | number>
  constructor(reason: ImportReason, message: string, params: Record<string, string | number> = {}) {
    super(message)
    this.name = 'ImportValidationError'
    this.reason = reason
    this.params = params
  }
}

/**
 * The bytes of an upload as text. Anything that is not valid UTF-8 is refused: decoding it with replacement
 * characters would silently corrupt binary literals (mysqldump without --hex-blob) and non-UTF-8 text.
 */
export function decodeUpload(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    // Locate the first offending byte for the message: the lenient decoder marks it with U+FFFD.
    const lenient = new TextDecoder('utf-8').decode(bytes)
    const at = lenient.indexOf('�')
    const line = at < 0 ? 1 : lenient.slice(0, at).split('\n').length
    throw new ImportValidationError('INVALID_ENCODING', `The file is not valid UTF-8 (near line ${line})`, { line })
  }
}

/** Dump headers that name a dialect: tsmyadmin's own, mysqldump / mariadb-dump, pg_dump. */
const DIALECT_HEADERS: { pattern: RegExp; dialect: 'mysql' | 'postgres' }[] = [
  { pattern: /^-- Dialect: mysql\b/m, dialect: 'mysql' },
  { pattern: /^-- Dialect: postgres\b/m, dialect: 'postgres' },
  { pattern: /^-- (?:MySQL|MariaDB) dump\b/m, dialect: 'mysql' },
  { pattern: /^-- PostgreSQL database dump\b/m, dialect: 'postgres' },
]
/** Statements that move the run to another database (or remove one): the result is flagged. */
const CHANGES_DATABASE = /^(?:USE\s|\\connect\b|\\c\s|CREATE\s+DATABASE\b|DROP\s+DATABASE\b)/i
const OPENS_TRANSACTION = /^(?:BEGIN\b|START\s+TRANSACTION\b)/i
const CLOSES_TRANSACTION = /^(?:COMMIT\b|ROLLBACK\b|END\b)/i
/**
 * MySQL statements that commit the open transaction implicitly (DDL, account statements, LOCK TABLES,
 * `SET autocommit = 1`); temporary tables are the documented exception.
 */
const IMPLICIT_COMMIT =
  /^(?:(?:CREATE|DROP)\s+(?!TEMPORARY\b)|ALTER|TRUNCATE|RENAME|GRANT|REVOKE|LOCK\s+TABLES|UNLOCK\s+TABLES|SET\s+PASSWORD|FLUSH|ANALYZE|OPTIMIZE|REPAIR|CHECK\s+TABLE|LOAD\s+DATA)\b/i
/** The server's own "interrupted by a cancel" errors: MySQL KILL QUERY, PostgreSQL pg_cancel_backend. */
const CANCEL_CODES = new Set(['ER_QUERY_INTERRUPTED', '57014'])
const code = (sql: string, dialect: 'mysql' | 'postgres') => {
  const plain = stripLeadingComments(sql, dialect)
  return versionCommentBody(plain) ?? plain
}

export interface ImportSqlOptions {
  stopOnError: boolean
  ignoreForeignKeys: boolean
  singleTransaction: boolean
  /** MySQL: a 0 in an AUTO_INCREMENT column stays 0 (the session's sql_mode gets NO_AUTO_VALUE_ON_ZERO). */
  noAutoValueOnZero?: boolean
  /** Statements at the start of the file to leave out (to go on where an earlier run stopped). */
  skip?: number
  /** Registered with the adapter so a client that goes away can interrupt the run. */
  queryId: string
  /** Stops the import while the adapter does not know of its run yet (the file is still being read). */
  early?: EarlyStop
  onProgress?: (done: number, total: number) => void | Promise<void>
}

export async function importSql(
  adapter: DatabaseAdapter,
  ns: Namespace,
  text: string,
  options: ImportSqlOptions
): Promise<ImportResult> {
  const started = performance.now()
  const header = text.slice(0, 4096)
  const claimed = DIALECT_HEADERS.find((h) => h.pattern.test(header))?.dialect
  if (claimed && claimed !== adapter.dialect) {
    throw new ImportValidationError(
      'WRONG_DIALECT',
      `This file is a ${claimed} dump; the connection is ${adapter.dialect}`,
      {
        dialect: claimed,
      }
    )
  }
  const script = await wrapScript(text, adapter.dialect, options)
  // The adapter knows of the run only from here on: a stop that came while the statements were counted ends it
  // here, with nothing run.
  if (options.early && !options.early.handOver()) return stoppedBeforeRunning(script.total, started)
  const { prefix, total } = script
  const run = new RunSummary(script, adapter.dialect)
  // Whether a transaction is still open when the script ends is the server's to answer, not a regex's.
  let openTransaction = false
  await adapter.executeSql(ns, script.text, {
    statements: script.statements(),
    keepResults: false,
    onTransactionOpen: (open) => {
      openTransaction = open
    },
    maxRows: 1,
    timeoutMs: SQL_IMPORT_TIMEOUT_MS,
    // Single-transaction mode stops at the first error by definition (the rest could not commit anyway).
    stopOnError: options.stopOnError || options.singleTransaction,
    queryId: options.queryId,
    auditLabel: 'import',
    onResult: async (r, index) => {
      // An option the server refused (session_replication_role needs superuser) must stop the run before the
      // user's first statement: throwing here ends executeSql, which resets the connection.
      if (index < prefix.length && r.kind === 'error') {
        const option = script.prefixOptions[index] ?? 'singleTransaction'
        throw new ImportValidationError('OPTION_FAILED', `Import option could not be applied: ${r.message}`, {
          option,
          message: r.message,
        })
      }
      run.add(r, r.statement ?? index)
      // Statements, not result sets: a CALL returning several sets is still one statement done.
      const done = Math.max(0, (r.statement ?? index) + 1 - prefix.length)
      if (done % PROGRESS_EVERY === 0 || done === total) await options.onProgress?.(Math.min(done, total), total)
    },
  })
  return {
    format: 'sql',
    total,
    statements: run.ran,
    succeeded: run.ran - run.failed,
    failed: run.failed + (run.commit?.kind === 'error' ? 1 : 0),
    errors: run.allErrors(),
    warnings: runWarnings(run, options, openTransaction),
    durationMs: Math.round(performance.now() - started),
  }
}

/** The answer for an import stopped before its first statement: the count of the file, and nothing done. */
function stoppedBeforeRunning(total: number, started: number): ImportResult {
  return {
    format: 'sql',
    total,
    statements: 0,
    succeeded: 0,
    failed: 0,
    errors: [],
    warnings: ['CANCELLED'],
    durationMs: Math.round(performance.now() - started),
  }
}

/** The uploaded file wrapped in the option statements, with the wrapper's place in the script. */
interface WrappedScript {
  text: string
  /** Every statement in order, read from the file as they are asked for. */
  statements: () => AsyncIterable<Statement>
  /** Option statements that run before the file (FK checks off, BEGIN). */
  prefix: string[]
  /** The option each of them belongs to, for the message when the server refuses one. */
  prefixOptions: string[]
  /** The file's own statement count. */
  total: number
  /** Index of the wrapper COMMIT among the statements, or -1 without one. */
  commitIndex: number
}

/**
 * The file's own statements. The first `skip` are read and left out: to go on where an earlier run stopped. The
 * session set-up among them (USE, SET) still runs: the statements that follow depend on it (the database, the
 * character set).
 */
function* ownStatements(text: string, dialect: Dialect, skip: number): Generator<Statement | null, ScriptEnd> {
  const steps = statementSteps(text, dialect)
  let read = 0
  for (let step = steps.next(); ; step = steps.next()) {
    if (step.done) return step.value
    const st = step.value
    const kept = st && (read++ >= skip || /^(USE|SET)\b/i.test(stripLeadingComments(st.sql, dialect).trimStart()))
    yield kept ? st : null
  }
}

/** The file read once from end to end before any of it runs: how many statements it has, and how it ends. */
function* survey(statements: Generator<Statement | null, ScriptEnd>): Generator<null, ScriptEnd & { total: number }> {
  let total = 0
  for (let step = statements.next(); ; step = statements.next()) {
    if (step.done) return { ...step.value, total }
    if (step.value) total++
    yield null
  }
}

async function wrapScript(text: string, dialect: Dialect, options: ImportSqlOptions): Promise<WrappedScript> {
  const own = () => ownStatements(text, dialect, options.skip ?? 0)
  const { total, lines, delimiter: lastDelimiter, unterminated } = await pacedResult(survey(own()))
  if (total === 0) throw new ImportValidationError('NO_STATEMENTS', 'No SQL statements were found in the file')
  // Wrapping statements are the adapter builders' business (see SqlExporter); a plain pre/postamble is enough here.
  const caps = capabilities(dialect)
  const optionStatements: { option: string; sql: string }[] = [
    ...(options.noAutoValueOnZero && caps.noAutoValueOnZero
      ? [
          {
            option: 'noAutoValueOnZero',
            sql: "SET SESSION sql_mode = CONCAT_WS(',', @@SESSION.sql_mode, 'NO_AUTO_VALUE_ON_ZERO')",
          },
        ]
      : []),
    ...(options.ignoreForeignKeys
      ? [
          {
            option: 'ignoreForeignKeys',
            sql: caps.foreignKeyChecksOff,
          },
        ]
      : []),
    ...(options.singleTransaction ? [{ option: 'singleTransaction', sql: caps.beginTransaction }] : []),
  ]
  const prefix = optionStatements.map((o) => o.sql)
  const suffix = options.singleTransaction ? ['COMMIT'] : []
  // A file whose last statement has no terminator must not merge it with the COMMIT: the delimiter in force at
  // the end is appended (the splitter drops the empty chunk it leaves otherwise). A MySQL file that ends under its
  // own DELIMITER gets the default restored afterwards, so the wrapper's COMMIT is read as usual.
  const delimiter = caps.scriptDelimiter ? lastDelimiter : ';'
  const terminator = delimiter === ';' ? '\n;' : `\n${delimiter}\nDELIMITER ;`
  const script = [...prefix.map((s) => `${s};`), `${text}${terminator}`, ...suffix.map((s) => `\n${s};`)].join('\n')
  // A file that ends inside an unterminated comment or literal would swallow the terminator and the wrapper's
  // COMMIT: the whole run would silently roll back at the end, so it is refused.
  if (suffix.length > 0 && unterminated)
    throw new ImportValidationError(
      'UNTERMINATED_END',
      'The file ends inside an unterminated comment or string literal: nothing could be committed'
    )
  // The wrapper statements are added around the file's own; their lines match `script`.
  const commitLine = prefix.length + lines + terminator.split('\n').length
  async function* statements(): AsyncGenerator<Statement> {
    for (const [k, sql] of prefix.entries()) yield { sql, line: k + 1 }
    for await (const st of paced(own())) yield { sql: st.sql, line: st.line + prefix.length }
    for (const sql of suffix) yield { sql, line: commitLine + 1 }
  }
  return {
    text: script,
    statements,
    prefix,
    prefixOptions: optionStatements.map((o) => o.option),
    total,
    commitIndex: suffix.length > 0 ? prefix.length + total : -1,
  }
}

/**
 * The file's results, told apart from the wrapper's and counted in statements as they come: a dump has hundreds of
 * thousands, and none is kept but the first errors.
 */
class RunSummary {
  /** How many of the file's statements produced a result / an error. */
  ran = 0
  failed = 0
  /** The file's last result. */
  last: StatementResult | undefined
  commit: StatementResult | undefined
  changedDatabase = false
  readonly total: number
  private readonly errors: ImportError[] = []
  private readonly commits: MidwayCommit
  private lastRan = -1
  private lastFailed = -1

  constructor(
    private readonly script: WrappedScript,
    private readonly dialect: Dialect
  ) {
    this.total = script.total
    this.commits = new MidwayCommit(dialect)
  }

  /** `statement` is the index in the script (the several result sets of a CALL share one, and come together). */
  add(r: StatementResult, statement: number): void {
    const { prefix, commitIndex } = this.script
    if (statement === commitIndex) {
      this.commit = r
      return
    }
    if (statement < prefix.length) return
    const index = statement - prefix.length
    this.last = r
    if (index !== this.lastRan) this.ran++
    this.lastRan = index
    if (r.kind === 'error') this.addError(r, index)
    else {
      const sql = code(r.sql, this.dialect)
      this.changedDatabase ||= CHANGES_DATABASE.test(sql)
      this.commits.add(sql)
    }
  }

  private addError(r: StatementResult & { kind: 'error' }, index: number): void {
    if (index !== this.lastFailed) this.failed++
    this.lastFailed = index
    if (this.errors.length >= MAX_ERRORS) return
    this.errors.push({
      sql: r.sql.slice(0, 500),
      message: r.message,
      index,
      ...(r.code ? { code: r.code } : {}),
      ...(r.line ? { line: r.line - this.script.prefix.length } : {}),
    })
  }

  /** The first MAX_ERRORS errors, plus a COMMIT the server refused (a deferred constraint failing at commit). */
  allErrors(): ImportError[] {
    const { commit } = this
    if (commit?.kind !== 'error') return this.errors
    const refused = { sql: 'COMMIT', message: commit.message, index: this.total }
    return [...this.errors, { ...refused, ...(commit.code ? { code: commit.code } : {}) }]
  }

  get committedMidway(): boolean {
    return this.commits.committed
  }
}

/** What the user must know beyond the counts: a database switch, a cancel, what a rollback undid. */
function runWarnings(run: RunSummary, options: ImportSqlOptions, openTransaction: boolean): ImportWarning[] {
  const warnings: ImportWarning[] = []
  if (run.changedDatabase) warnings.push('CHANGED_DATABASE')
  // Fewer statements than the file holds without an error stopping the run, or a run whose last statement was
  // interrupted by the server: the run was cancelled (the interrupted statement stays in the error list).
  const { last } = run
  const interrupted = last?.kind === 'error' && CANCEL_CODES.has(last.nativeCode ?? '')
  const stopsOnError = options.stopOnError || options.singleTransaction
  if (interrupted || (run.ran < run.total && (last?.kind !== 'error' || !stopsOnError))) warnings.push('CANCELLED')
  if (options.singleTransaction && (run.failed > 0 || run.commit?.kind !== 'affected'))
    warnings.push(run.committedMidway ? 'PARTIALLY_ROLLED_BACK' : 'ALL_ROLLED_BACK')
  else if (openTransaction) warnings.push('ROLLED_BACK')
  return warnings
}

/**
 * Whether the script committed by itself inside the single transaction: a COMMIT of its own; on MySQL any DDL, a
 * new START TRANSACTION, or `SET autocommit` turned back on after being off (a value that is not a literal is
 * unknown, and unknown counts as a commit — the safe direction). A nested BEGIN on PostgreSQL is only a warning
 * and commits nothing.
 */
class MidwayCommit {
  committed = false
  private autocommitOff = false

  constructor(private readonly dialect: Dialect) {}

  /** A statement that ran, without its leading comments. */
  add(sql: string): void {
    const settings = setAssignments(sql).filter((a) => a.name === 'autocommit')
    for (const { value } of settings) {
      const off = /^(?:0|OFF|FALSE)$/i.test(value)
      const on = /^(?:1|ON|TRUE)$/i.test(value)
      if (!off && (this.autocommitOff || !on)) this.committed = true
      this.autocommitOff = off
    }
    if (settings.length > 0) return
    if (
      CLOSES_TRANSACTION.test(sql) ||
      // Where DDL is not transactional it commits as it goes, and so do the statements that open a transaction.
      (!capabilities(this.dialect).transactionalDdl && (OPENS_TRANSACTION.test(sql) || IMPLICIT_COMMIT.test(sql)))
    )
      this.committed = true
  }
}
