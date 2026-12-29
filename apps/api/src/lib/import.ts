import type { DatabaseAdapter } from '@tsmyadmin/adapter'
import {
  type Statement,
  setAssignments,
  splitStatements,
  stripLeadingComments,
  versionCommentBody,
} from '@tsmyadmin/adapter'
import type {
  ImportError,
  ImportReason,
  ImportResult,
  ImportWarning,
  Namespace,
  StatementResult,
} from '@tsmyadmin/shared'
import { capabilities } from '@tsmyadmin/shared'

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
  const script = wrapScript(text, adapter.dialect, options)
  const { prefix, total } = script
  // Whether a transaction is still open when the script ends is the server's to answer, not a regex's.
  let openTransaction = false
  const results = await adapter.executeSql(ns, script.text, {
    statements: script.statements,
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
      // Statements, not result sets: a CALL returning several sets is still one statement done.
      const done = Math.max(0, (r.statement ?? index) + 1 - prefix.length)
      if (done % PROGRESS_EVERY === 0 || done === total) await options.onProgress?.(Math.min(done, total), total)
    },
  })
  const run = summariseRun(results, script)
  const warnings = runWarnings(run, adapter.dialect, options, openTransaction)
  return {
    format: 'sql',
    total,
    statements: run.ran.size,
    succeeded: run.ran.size - run.failed.size,
    failed: run.failed.size + (run.commit?.kind === 'error' ? 1 : 0),
    errors: run.errors,
    warnings,
    durationMs: Math.round(performance.now() - started),
  }
}

/** The uploaded file wrapped in the option statements, split once, with the wrapper's place in the script. */
interface WrappedScript {
  text: string
  statements: Statement[]
  /** Option statements that run before the file (FK checks off, BEGIN). */
  prefix: string[]
  /** The option each of them belongs to, for the message when the server refuses one. */
  prefixOptions: string[]
  /** The file's own statement count. */
  total: number
  /** Index of the wrapper COMMIT among `statements`, or -1 without one. */
  commitIndex: number
}

function wrapScript(text: string, dialect: 'mysql' | 'postgres', options: ImportSqlOptions): WrappedScript {
  const splitState: { delimiter?: string; unterminated?: boolean } = {}
  // The first `skip` statements are read and left out: to go on where an earlier run stopped. The session set-up
  // among them (USE, SET) still runs: the statements that follow depend on it (the database, the character set).
  const every = splitStatements(text, dialect, splitState)
  const skip = options.skip ?? 0
  const own = [
    ...every.slice(0, skip).filter((st) => /^(USE|SET)\b/i.test(stripLeadingComments(st.sql, dialect).trimStart())),
    ...every.slice(skip),
  ]
  const total = own.length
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
  const delimiter = caps.scriptDelimiter ? (splitState.delimiter ?? ';') : ';'
  const terminator = delimiter === ';' ? '\n;' : `\n${delimiter}\nDELIMITER ;`
  const script = [...prefix.map((s) => `${s};`), `${text}${terminator}`, ...suffix.map((s) => `\n${s};`)].join('\n')
  // A file that ends inside an unterminated comment or literal would swallow the terminator and the wrapper's
  // COMMIT: the whole run would silently roll back at the end, so it is refused.
  if (suffix.length > 0 && splitState.unterminated)
    throw new ImportValidationError(
      'UNTERMINATED_END',
      'The file ends inside an unterminated comment or string literal: nothing could be committed'
    )
  // The file was split once above; the wrapper statements are added around it (their lines match `script`) so the
  // adapter does not tokenise a 64 MB upload a second time.
  const commitLine = script.split('\n').length
  const statements: Statement[] = [
    ...prefix.map((sql, k) => ({ sql, line: k + 1 })),
    ...own.map((st) => ({ sql: st.sql, line: st.line + prefix.length })),
    ...suffix.map((sql) => ({ sql, line: commitLine })),
  ]
  return {
    text: script,
    statements,
    prefix,
    prefixOptions: optionStatements.map((o) => o.option),
    total,
    commitIndex: suffix.length > 0 ? prefix.length + total : -1,
  }
}

/** The file's results, told apart from the wrapper's, counted in statements. */
interface RunSummary {
  /** The file's own results with their statement index (0-based within the file), in order. */
  own: { r: StatementResult; index: number }[]
  /** Statement indices that produced a result / an error. */
  ran: Set<number>
  failed: Set<number>
  /** The first MAX_ERRORS errors, plus a failing wrapper COMMIT. */
  errors: ImportError[]
  commit: StatementResult | undefined
  total: number
}

function summariseRun(results: StatementResult[], script: WrappedScript): RunSummary {
  const { prefix, total, commitIndex } = script
  // Every result carries its statement's index (the several result sets of a CALL share one), which tells the
  // wrapper statements apart and keeps the counts in statements; results without it (test doubles) are taken one
  // per statement, in order. One pass: a dump of hundreds of thousands of single-row INSERTs must not cost a
  // quadratic post-processing, nor an error entry per failed statement when only the first MAX_ERRORS are shown.
  const own: RunSummary['own'] = []
  const ran = new Set<number>()
  const failed = new Set<number>()
  const errors: ImportError[] = []
  let commit: StatementResult | undefined
  for (const [i, r] of results.entries()) {
    const index = r.statement ?? i
    if (index === commitIndex) {
      commit = r
      continue
    }
    if (index < prefix.length) continue
    const ownIndex = index - prefix.length
    own.push({ r, index: ownIndex })
    ran.add(ownIndex)
    if (r.kind === 'error') {
      failed.add(ownIndex)
      if (errors.length < MAX_ERRORS)
        errors.push({
          sql: r.sql.slice(0, 500),
          message: r.message,
          index: ownIndex,
          ...(r.code ? { code: r.code } : {}),
          ...(r.line ? { line: r.line - prefix.length } : {}),
        })
    }
  }
  // A COMMIT refused by the server (a deferred constraint failing at commit) is the run's error: listed as such.
  if (commit?.kind === 'error')
    errors.push({ sql: 'COMMIT', message: commit.message, index: total, ...(commit.code ? { code: commit.code } : {}) })
  return { own, ran, failed, errors, commit, total }
}

/** What the user must know beyond the counts: a database switch, a cancel, what a rollback undid. */
function runWarnings(
  run: RunSummary,
  dialect: 'mysql' | 'postgres',
  options: ImportSqlOptions,
  openTransaction: boolean
): ImportWarning[] {
  const warnings: ImportWarning[] = []
  const ran = run.own.filter((o) => o.r.kind !== 'error').map((o) => code(o.r.sql, dialect))
  if (ran.some((sql) => CHANGES_DATABASE.test(sql))) warnings.push('CHANGED_DATABASE')
  // Fewer statements than the file holds without an error stopping the run, or a run whose last statement was
  // interrupted by the server: the run was cancelled (the interrupted statement stays in the error list).
  const last = run.own[run.own.length - 1]?.r
  const interrupted = last?.kind === 'error' && CANCEL_CODES.has(last.nativeCode ?? '')
  const stopsOnError = options.stopOnError || options.singleTransaction
  if (interrupted || (run.ran.size < run.total && (last?.kind !== 'error' || !stopsOnError))) warnings.push('CANCELLED')
  if (options.singleTransaction && (run.errors.length > 0 || run.commit?.kind !== 'affected'))
    warnings.push(committedMidway(ran, dialect) ? 'PARTIALLY_ROLLED_BACK' : 'ALL_ROLLED_BACK')
  else if (openTransaction) warnings.push('ROLLED_BACK')
  return warnings
}

/**
 * Whether the script committed by itself inside the single transaction: a COMMIT of its own; on MySQL any DDL, a
 * new START TRANSACTION, or `SET autocommit` turned back on after being off (a value that is not a literal is
 * unknown, and unknown counts as a commit — the safe direction). A nested BEGIN on PostgreSQL is only a warning
 * and commits nothing.
 */
function committedMidway(ran: string[], dialect: 'mysql' | 'postgres'): boolean {
  let committed = false
  let autocommitOff = false
  for (const sql of ran) {
    const settings = setAssignments(sql)
      .filter((a) => a.name === 'autocommit')
      .map((a) => a.value)
    if (settings.length > 0) {
      for (const value of settings) {
        const off = /^(?:0|OFF|FALSE)$/i.test(value)
        const on = /^(?:1|ON|TRUE)$/i.test(value)
        if (!off && (autocommitOff || !on)) committed = true
        autocommitOff = off
      }
    } else if (
      CLOSES_TRANSACTION.test(sql) ||
      // Where DDL is not transactional it commits as it goes, and so do the statements that open a transaction.
      (!capabilities(dialect).transactionalDdl && (OPENS_TRANSACTION.test(sql) || IMPLICIT_COMMIT.test(sql)))
    )
      committed = true
  }
  return committed
}
