import type { Cell, Dialect, InputCell, Namespace, RowValues } from '@tsmyadmin/shared'
import { type Conn, firstResult } from '../driver.ts'
import { AdapterError, type InsertRowsOptions } from '../types.ts'
import { toDbValue } from './cells.ts'
import { writeValue } from './conditions.ts'
import { Params, quoteIdent, quoteTable } from './quote.ts'

/** MySQL's error number for a duplicate key. */
const DUPLICATE_ENTRY = 1062
/** Warnings an insert reports back at most (a file with a thousand bad values must not return a thousand lines). */
const MAX_INSERT_WARNINGS = 20

/** One row, its values as parameters. */
export function insertStatement(
  d: Dialect,
  ns: Namespace,
  table: string,
  values: RowValues,
  ignore: boolean
): { sql: string; params: unknown[] } {
  const names = Object.keys(values)
  const params = new Params(d)
  const verb = d === 'mysql' && ignore ? 'INSERT IGNORE' : 'INSERT'
  const head =
    names.length === 0
      ? d === 'mysql'
        ? `${verb} INTO ${quoteTable(d, ns, table)} () VALUES ()`
        : `${verb} INTO ${quoteTable(d, ns, table)} DEFAULT VALUES`
      : `${verb} INTO ${quoteTable(d, ns, table)} (${names.map((n) => quoteIdent(d, n)).join(', ')}) VALUES (${names
          .map((n) => writeValue(d, params, values[n] ?? null))
          .join(', ')})`
  return { sql: d === 'postgres' && ignore ? `${head} ON CONFLICT DO NOTHING` : head, params: params.values }
}

/** Rows per INSERT statement, bounded so PostgreSQL's 65535-parameter limit is never hit. */
export function chunkSize(columnCount: number): number {
  return Math.max(1, Math.min(500, Math.floor(30_000 / Math.max(1, columnCount))))
}

interface RowsStatement {
  /** What goes before and after the rows. */
  head: string
  tail: string
  /** INSERT IGNORE: what it let pass is read back. */
  warns: boolean
}

/** The many-row INSERT, without its rows. */
export function insertRowsSql(
  d: Dialect,
  ns: Namespace,
  table: string,
  columns: string[],
  options: InsertRowsOptions
): RowsStatement {
  // A PostgreSQL identity column declared ALWAYS refuses explicit values without OVERRIDING SYSTEM VALUE.
  const overriding = d === 'postgres' && options.overriding ? ' OVERRIDING SYSTEM VALUE' : ''
  const mysqlVerb =
    options.onDuplicate === 'replace' ? 'REPLACE' : options.onDuplicate === 'ignore' ? 'INSERT IGNORE' : 'INSERT'
  const verb = d === 'mysql' ? mysqlVerb : 'INSERT'
  const head = `${verb} INTO ${quoteTable(d, ns, table)} (${columns.map((c) => quoteIdent(d, c)).join(', ')})${overriding} VALUES `
  // PostgreSQL has neither: a conflicting row is skipped, or its key's other columns are rewritten.
  const rest = columns.filter((c) => !(options.keyColumns ?? []).includes(c))
  if (d === 'postgres' && options.onDuplicate === 'replace' && (options.keyColumns ?? []).length === 0)
    throw new AdapterError('VALIDATION', 'Replacing rows needs a primary key on the table')
  const tail =
    d !== 'postgres' || !options.onDuplicate
      ? ''
      : options.onDuplicate === 'ignore' || rest.length === 0
        ? ' ON CONFLICT DO NOTHING'
        : ` ON CONFLICT (${(options.keyColumns ?? []).map((c) => quoteIdent(d, c)).join(', ')}) DO UPDATE SET ${rest.map((c) => `${quoteIdent(d, c)} = EXCLUDED.${quoteIdent(d, c)}`).join(', ')}`
  return { head, tail, warns: verb === 'INSERT IGNORE' }
}

interface RowsToInsert {
  dialect: Dialect
  statement: RowsStatement
  columns: string[]
  /** The first row, already taken from `rest`: whether there is one decides that a transaction is opened at all. */
  first: IteratorResult<InputCell[]>
  rest: Iterator<InputCell[]> | AsyncIterator<InputCell[]>
  toAdapterError: (err: unknown) => AdapterError
}

/**
 * The error of a statement, with the rows of the file it is about. MySQL names the failing row of the statement;
 * PostgreSQL does not — the batch is the best it gets.
 */
function withRows(e: AdapterError, offset: number, count: number): AdapterError {
  const at = /\bat row (\d+)/i.exec(e.detail ?? e.message)
  return new AdapterError(e.code, e.message, e.detail, {
    ...(e.nativeCode ? { nativeCode: e.nativeCode } : {}),
    ...(e.position ? { position: e.position } : {}),
    rows: at ? [offset + Number(at[1]) - 1, offset + Number(at[1]) - 1] : [offset, offset + count - 1],
  })
}

/** Adds what INSERT IGNORE let pass in the last statement, besides the duplicate keys, up to the most that are kept. */
async function addWarnings(conn: Conn, warnings: string[]): Promise<void> {
  for (const w of firstResult(await conn.query('SHOW WARNINGS')).rows) {
    // 1062 is the duplicate key itself, which is what was asked to be left out.
    if (Number(w[1]) !== DUPLICATE_ENTRY && warnings.length < MAX_INSERT_WARNINGS) warnings.push(String(w[2]))
  }
}

/** Sends the rows, a chunk at a time, on a connection whose transaction the caller has opened. */
export async function insertRowsOn(
  conn: Conn,
  { dialect, statement, columns, first: taken, rest, toAdapterError }: RowsToInsert
): Promise<{ affectedRows: number; warnings?: string[] }> {
  const chunk = chunkSize(columns.length)
  let first = taken
  let affected = 0
  let offset = 0
  // INSERT IGNORE turns more than a key clash into a warning (a value cut to fit, a bad conversion): what it let
  // pass is read back after each statement and handed to the caller, which says so rather than saying nothing.
  const warnings: string[] = []
  while (!first.done) {
    const batch: Cell[][] = []
    while (!first.done && batch.length < chunk) {
      batch.push(first.value)
      first = await rest.next()
    }
    const params = new Params(dialect)
    const values = batch
      .map((row) => `(${columns.map((_, j) => params.add(toDbValue(row[j] ?? null))).join(', ')})`)
      .join(', ')
    try {
      const r = firstResult(await conn.query(statement.head + values + statement.tail, params.values))
      affected += r.affectedRows
      if (statement.warns) await addWarnings(conn, warnings)
    } catch (err) {
      throw withRows(err instanceof AdapterError ? err : toAdapterError(err), offset, batch.length)
    }
    offset += batch.length
  }
  return { affectedRows: affected, ...(warnings.length > 0 ? { warnings } : {}) }
}
