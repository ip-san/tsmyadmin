import { type DdlOp, isGeneratedColumn, type Namespace } from '@tsmyadmin/shared'
import { checkDatabaseOp, type DatabaseOp } from '../sql/database-op.ts'
import { AdapterError, type DatabaseAdapter } from '../types.ts'

/** Columns of `table` fed by a sequence of their own (serial, or a sequence OWNED BY the column). */
async function ownedSequenceColumns(
  adapter: DatabaseAdapter,
  ns: Namespace,
  table: string,
  columns: string[]
): Promise<string[]> {
  const schema = await adapter.describeTable(ns, table)
  const own = new Set(schema.columns.filter((col) => col.extra === 'serial').map((col) => col.name))
  for (const t of await adapter.listTables(ns))
    if (t.kind === 'sequence' && t.ownedBy?.table === table && columns.includes(t.ownedBy.column))
      own.add(t.ownedBy.column)
  return [...own]
}

type Op<K extends DdlOp['op']> = Extract<DdlOp, { op: K }>
type Columns = Awaited<ReturnType<DatabaseAdapter['describeTable']>>['columns']

/** The columns a copy may write: generated columns cannot be (INSERT ... SELECT * would fail after the empty copy
 * was already created, since DDL autocommits). */
const insertable = (columns: Columns) => columns.filter((col) => !isGeneratedColumn(col.extra)).map((col) => col.name)
const identity = (columns: Columns) => columns.filter((col) => col.extra.startsWith('identity')).map((col) => col.name)

async function prepareCopyTable(adapter: DatabaseAdapter, ns: Namespace, op: Op<'copyTable'>): Promise<DdlOp> {
  const { columns } = await adapter.describeTable(ns, op.table)
  const names = columns.map((col) => col.name)
  return {
    ...op,
    columns: op.columns ?? insertable(columns),
    identityColumns: op.identityColumns ?? identity(columns),
    // A renamed serial sequence (or CREATE SEQUENCE … OWNED BY) is not `serial` by name but pins the copy to the
    // source's sequence all the same: the owned sequences of the source name those columns.
    serialColumns: op.serialColumns ?? (await ownedSequenceColumns(adapter, ns, op.table, names)),
  }
}

/** The tables as they are now, and their text columns: the preview lists every statement. */
async function prepareCollation(
  adapter: DatabaseAdapter,
  ns: Namespace,
  op: Op<'setDatabaseCollation'>
): Promise<DdlOp> {
  if (!op.applyToTables || op.tables !== undefined) return op
  const listed = (await adapter.listTables(ns)).filter((t) => t.kind === 'table').map((t) => t.name)
  const tables: string[] = []
  const columns: Record<string, { name: string; dataType: string }[]> = {}
  for (const table of listed) {
    try {
      columns[table] = (await adapter.describeTable(ns, table)).columns
        .filter((col) => /char|text|citext/i.test(col.dataType) && col.generated === null)
        .map((col) => ({ name: col.name, dataType: col.dataType }))
      tables.push(table)
    } catch (err) {
      // Dropped by someone else between the list and now: nothing is left to convert, and the preview goes on.
      if (err instanceof AdapterError && err.code === 'NOT_FOUND') continue
      throw err
    }
  }
  return { ...op, tables, columns }
}

/** Each table as copyTable would get it: the insertable columns, and its sequences. */
async function prepareCopyTables(adapter: DatabaseAdapter, ns: Namespace, op: Op<'copyTables'>): Promise<DdlOp> {
  if (!op.withData || op.details !== undefined) return op
  const details: Record<string, { columns: string[]; identityColumns: string[]; serialColumns: string[] }> = {}
  for (const table of op.tables) {
    const { columns } = await adapter.describeTable(ns, table)
    const names = columns.map((col) => col.name)
    details[table] = {
      columns: insertable(columns),
      identityColumns: identity(columns),
      serialColumns: await ownedSequenceColumns(adapter, ns, table, names),
    }
  }
  return { ...op, details }
}

async function prepareAddIndex(adapter: DatabaseAdapter, ns: Namespace, op: Op<'addIndex'>): Promise<DdlOp> {
  const { partitioned, unusableIndexes } = await adapter.describeTable(ns, op.table)
  // Refused here, at the preview, rather than by the server once confirmed.
  if (op.online && partitioned)
    throw new AdapterError('UNSUPPORTED', 'PostgreSQL cannot build an index on a partitioned table concurrently')
  // An unusable index of the name, left by a build cut short (as the table's structure names them): dropped first,
  // in the preview, or the build fails on the name. Always as the server is now, whatever the request carried.
  const { replacesUnusable: _, ...asked } = op
  return unusableIndexes?.includes(op.name) ? { ...asked, replacesUnusable: true } : asked
}

/**
 * Fills in what only the server can say before the SQL of an op is built, for the ops that need it (see
 * `mysqlPrepareDdl`). PostgreSQL's copies also say which columns are identity columns, whose sequence must be advanced
 * past the copied values, and which are serial, whose copy gets a sequence of its own instead of sharing the source's.
 */
export async function pgPrepareDdl(adapter: DatabaseAdapter, ns: Namespace, op: DdlOp): Promise<DdlOp> {
  switch (op.op) {
    case 'copyTable':
      return prepareCopyTable(adapter, ns, op)
    case 'setDatabaseCollation':
      return prepareCollation(adapter, ns, op)
    case 'copyTables':
      return prepareCopyTables(adapter, ns, op)
    case 'renameDatabase':
    case 'copyDatabase':
      return prepareDatabaseOp(adapter, op)
    case 'addIndex':
      return prepareAddIndex(adapter, ns, op)
    default:
      return op
  }
}

/** The checks both servers share, and this one's: it cannot rename or copy the database the session is connected through. */
async function prepareDatabaseOp(adapter: DatabaseAdapter, op: DatabaseOp): Promise<DatabaseOp> {
  await checkDatabaseOp(adapter, op)
  // Both statements run on the connection's own database, and PostgreSQL cannot rename or copy that one.
  if (op.name === adapter.serverNamespace.database)
    throw new AdapterError(
      'VALIDATION',
      `"${op.name}" is the database this session is connected through; sign in to another database to change it`
    )
  return op
}
