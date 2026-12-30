import type {
  ColumnDef,
  DatabaseGrant,
  DatabaseInfo,
  ForeignKeyDef,
  IndexComment,
  IndexDef,
  Namespace,
  Partitioning,
  ReferencingKeyDef,
  RelationDef,
  TableInfo,
  TableSchema,
  TableStats,
} from '@tsmyadmin/shared'

import { type Conn, firstResult } from '../driver.ts'
import { str, strOrNull } from '../sql/format.ts'
import { AdapterError } from '../types.ts'
import { mysqlPartitionBound } from './ddl.ts'

const num = (v: unknown): number | null => {
  if (v === null || v === undefined) return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/** information_schema TABLE_TYPE → kind ('SEQUENCE' is MariaDB's sequence object). */
function mysqlKind(tableType: string): TableInfo['kind'] {
  return tableType.includes('VIEW') ? 'view' : tableType === 'SEQUENCE' ? 'sequence' : 'table'
}

/** Every database; `read` runs a statement outside any of them. */
export async function mysqlListDatabases(
  read: (sql: string) => Promise<unknown[][]>,
  withStats: boolean
): Promise<DatabaseInfo[]> {
  const rows = await read('SHOW DATABASES')
  // One aggregate over the catalog for every database (sizes are the storage engine's estimates).
  const stats = withStats
    ? await read(
        'SELECT TABLE_SCHEMA, SUM(COALESCE(DATA_LENGTH, 0) + COALESCE(INDEX_LENGTH, 0)), COUNT(*) FROM information_schema.TABLES GROUP BY TABLE_SCHEMA'
      )
    : []
  const byName = new Map(stats.map((r) => [String(r[0]), { size: Number(r[1]), count: Number(r[2]) }]))
  const schemata = await read('SELECT SCHEMA_NAME, DEFAULT_COLLATION_NAME FROM information_schema.SCHEMATA')
  const collations = new Map(schemata.map((r) => [String(r[0]), r[1] === null ? null : String(r[1])]))
  return rows
    .map((r) => {
      const name = String(r[0])
      const s = byName.get(name)
      return {
        name,
        sizeBytes: withStats ? (s ? s.size : 0) : null,
        tableCount: withStats ? (s ? s.count : 0) : null,
        collation: collations.get(name) ?? null,
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name))
}

export async function mysqlListTables(conn: Conn, ns: Namespace): Promise<TableInfo[]> {
  const r = firstResult(
    await conn.query(
      'SELECT TABLE_NAME, TABLE_TYPE, TABLE_ROWS, ENGINE, TABLE_COMMENT, DATA_LENGTH + INDEX_LENGTH, TABLE_COLLATION, CREATE_TIME, UPDATE_TIME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME',
      [ns.database]
    )
  )
  if (r.rows.length === 0) {
    // A pooled connection still "on" a database that was dropped meanwhile lists nothing: tell the two apart.
    const exists = firstResult(
      await conn.query('SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [ns.database])
    )
    if (exists.rows.length === 0) throw new AdapterError('NOT_FOUND', `Database not found: ${ns.database}`)
  }
  return r.rows.map((row) => ({
    name: str(row[0]),
    kind: mysqlKind(str(row[1])),
    rowEstimate: num(row[2]),
    engine: strOrNull(row[3]),
    comment: strOrNull(row[4]) || null,
    sizeBytes: str(row[1]).includes('VIEW') ? null : num(row[5]),
    collation: strOrNull(row[6]),
    createdAt: strOrNull(row[7]),
    updatedAt: strOrNull(row[8]),
    inherits: [],
  }))
}

const INDEX_COLUMNS = 'SELECT INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME, INDEX_TYPE, SUB_PART'
const INDEX_FROM =
  'FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX'

/** Connections whose server has no STATISTICS.EXPRESSION (MariaDB): the MySQL form is not retried on them. */
const NO_EXPRESSION_COLUMN = new WeakSet<object>()

/** STATISTICS.EXPRESSION (functional indexes) exists on MySQL 8.0.13+ only; MariaDB gets the column as NULL. */
async function queryIndexes(conn: Conn, ns: Namespace, table: string) {
  if (!NO_EXPRESSION_COLUMN.has(conn.id)) {
    try {
      return await conn.query(`${INDEX_COLUMNS}, EXPRESSION, INDEX_COMMENT ${INDEX_FROM}`, [ns.database, table])
    } catch (err) {
      if (!(err instanceof AdapterError) || err.nativeCode !== 'ER_BAD_FIELD_ERROR') throw err
      NO_EXPRESSION_COLUMN.add(conn.id)
    }
  }
  return conn.query(`${INDEX_COLUMNS}, NULL AS EXPRESSION, INDEX_COMMENT ${INDEX_FROM}`, [ns.database, table])
}

/**
 * MySQL hands an expression default back with its UTF-8 bytes reinterpreted as latin1, so `concat('日本')`
 * arrives as `concat(_utf8mb4'æ—¥æœ¬')`. Rewriting that as-is would store mojibake, so the bytes are put back —
 * but only when the string really is a mis-decoded one: every character must fit in a byte AND those bytes must
 * form different, valid UTF-8. A genuine latin1-range default (`café`) is not valid UTF-8 as bytes and is left
 * alone, and so is correct output from a server that stops doing this.
 */
function repairEncoding(sql: string): string {
  for (let i = 0; i < sql.length; i++) if ((sql.codePointAt(i) ?? 0) > 0xff) return sql
  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(Uint8Array.from(sql, (c) => c.charCodeAt(0)))
  return decoded === sql || decoded.includes('\ufffd') ? sql : decoded
}

/**
 * `information_schema.COLUMNS.COLUMN_DEFAULT` escapes backslashes and quotes inside an expression default
 * (`DEFAULT ('{}')` reads back as `_utf8mb4\\'{}\\'`). One left-to-right pass restores the executable form.
 */
function unescapeDefault(sql: string): string {
  let out = ''
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i] as string
    if (c === '\\' && (sql[i + 1] === '\\' || sql[i + 1] === "'")) {
      out += sql[i + 1]
      i++
    } else out += c
  }
  return out
}

/**
 * The column types whose default the catalog prints in a form that only replays unquoted (`0xFF`, `b'101'`).
 * Decided by type, never by the text: MySQL prints a `VARCHAR` default of the string `0xFF` identically.
 */
const BINARY_TYPE = /^(?:var)?binary\b|^bit\b/i

/**
 * MariaDB escapes five things inside a quoted default (`''`, `\\`, `\n`, `\r`, `\0`). One left-to-right pass is
 * required: replacing them in sequence would turn a stored `a\nb` (backslash, n) into a line feed.
 */
function unquoteMariaDefault(quoted: string): string {
  const body = quoted.slice(1, -1)
  let out = ''
  for (let i = 0; i < body.length; i++) {
    const c = body[i] as string
    const next = body[i + 1]
    if (c === "'" && next === "'") {
      out += "'"
      i++
    } else if (c === '\\' && next !== undefined) {
      out += MARIA_ESCAPES.get(next) ?? next
      i++
    } else out += c
  }
  return out
}

/** What follows a backslash in a MariaDB default, where it is not the character itself. */
const MARIA_ESCAPES = new Map([
  ['n', '\n'],
  ['r', '\r'],
  ['0', '\0'],
])

/**
 * MariaDB (10.2.7+) reports `COLUMN_DEFAULT` in its own format: a literal is quoted (`'abc'`), "no default" is
 * the unquoted word `NULL`, and an expression is printed bare with nothing in `EXTRA` to say so. MySQL 8 does
 * the opposite — literals bare, expressions flagged `DEFAULT_GENERATED`. Both are normalised to "the text to
 * replay" plus a flag.
 */
function normaliseDefault(
  raw: string | null,
  extra: string,
  columnType: string,
  mariadb: boolean
): { text: string | null; expr: boolean } {
  if (raw === null) return { text: null, expr: false }
  if (mariadb) {
    if (raw === 'NULL') return { text: null, expr: false }
    if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) {
      return { text: unquoteMariaDefault(raw), expr: false }
    }
    return { text: raw, expr: true }
  }
  if (/\bDEFAULT_GENERATED\b/i.test(extra)) return { text: unescapeDefault(repairEncoding(raw)), expr: true }
  // A binary or bit default is a literal to the server but only replays in its unquoted form.
  return { text: raw, expr: BINARY_TYPE.test(columnType) }
}

/**
 * A generated column's expression, as it replays. MySQL 8 escapes it the way it escapes an expression default
 * (and hands its UTF-8 back as latin1); MariaDB prints it as written. `EXTRA` says which kind it is (`VIRTUAL
 * GENERATED` / `STORED GENERATED`; MariaDB also `PERSISTENT GENERATED`).
 */
function generatedOf(extra: string, expression: string | null, mariadb: boolean): ColumnDef['generated'] {
  if (!/\bGENERATED\b/i.test(extra) || /\bDEFAULT_GENERATED\b/i.test(extra) || !expression) return null
  return {
    expression: mariadb ? expression : unescapeDefault(repairEncoding(expression)),
    stored: /\b(?:STORED|PERSISTENT)\b/i.test(extra),
  }
}

/**
 * Rows of KEY_COLUMN_USAGE ⨝ REFERENTIAL_CONSTRAINTS — one per key column, in constraint then ordinal order — as
 * keys. Columns: constraint, column, referenced schema, referenced table, referenced column, ON UPDATE, ON DELETE,
 * table.
 */
function groupForeignKeys(rows: unknown[][]): RelationDef[] {
  const keys = new Map<string, RelationDef>()
  for (const row of rows) {
    // Keyed by table as well as name, so two keys are never merged into one whatever a server allows for names.
    const id = JSON.stringify([str(row[7]), str(row[0])])
    const entry = keys.get(id) ?? {
      table: str(row[7]),
      name: str(row[0]),
      columns: [],
      refNamespace: { database: str(row[2]) },
      refTable: str(row[3]),
      refColumns: [],
      onUpdate: strOrNull(row[5]),
      onDelete: strOrNull(row[6]),
    }
    entry.columns.push(str(row[1]))
    entry.refColumns.push(str(row[4]))
    keys.set(id, entry)
  }
  return [...keys.values()]
}

/** Every foreign key held by a table of the database, ordered by table and constraint name. */
export async function mysqlListForeignKeys(conn: Conn, ns: Namespace): Promise<RelationDef[]> {
  const fk = firstResult(
    await conn.query(
      `SELECT k.CONSTRAINT_NAME, k.COLUMN_NAME, k.REFERENCED_TABLE_SCHEMA, k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME, r.UPDATE_RULE, r.DELETE_RULE, k.TABLE_NAME
       FROM information_schema.KEY_COLUMN_USAGE k
       JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
       WHERE k.TABLE_SCHEMA = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL
       ORDER BY k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
      [ns.database]
    )
  )
  return groupForeignKeys(fk.rows)
}

/** Every index of the database's tables that has a comment (one row per index, not per column). */
export async function mysqlListIndexComments(conn: Conn, ns: Namespace): Promise<IndexComment[]> {
  const r = firstResult(
    await conn.query(
      `SELECT DISTINCT TABLE_NAME, INDEX_NAME, INDEX_COMMENT FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = ? AND INDEX_COMMENT <> ''
       ORDER BY TABLE_NAME, INDEX_NAME`,
      [ns.database]
    )
  )
  return r.rows.map((row) => ({
    table: String(row[0] ?? ''),
    name: String(row[1] ?? ''),
    comment: String(row[2] ?? ''),
    partitioned: false,
  }))
}

/**
 * Rows of STATISTICS, one per indexed column in order, as indexes: the primary key first, the others by name.
 * Columns: index, NON_UNIQUE, (unused), column, type, SUB_PART, EXPRESSION, comment.
 */
function groupIndexes(rows: unknown[][]): IndexDef[] {
  const indexMap = new Map<string, IndexDef>()
  for (const row of rows) {
    const name = str(row[0])
    const entry = indexMap.get(name) ?? {
      name,
      unique: num(row[1]) === 0,
      primary: name === 'PRIMARY',
      predicate: null,
      definition: null,
      columns: [],
      type: strOrNull(row[4]),
      lengths: {},
      // An index without one says '' (MySQL keeps no NULL here).
      comment: strOrNull(row[7]) || null,
    }
    // SUB_PART is the prefix length of a column indexed by its first N characters; EXPRESSION a functional part.
    if (row[3] !== null && row[5] !== null) entry.lengths[str(row[3])] = num(row[5]) ?? 0
    entry.columns.push(row[3] === null ? `(${str(row[6])})` : str(row[3]))
    indexMap.set(name, entry)
  }
  return [...indexMap.values()].sort((a, b) => (a.primary ? -1 : b.primary ? 1 : a.name.localeCompare(b.name)))
}

/**
 * Rows of KEY_COLUMN_USAGE for the keys that refer to a table, one per key column in order, as keys. Columns:
 * constraint, holding schema, holding table, column, referenced column.
 */
function groupReferencingKeys(rows: unknown[][]): Map<string, ReferencingKeyDef> {
  const refMap = new Map<string, ReferencingKeyDef>()
  for (const row of rows) {
    const key = `${str(row[1])}.${str(row[2])}.${str(row[0])}`
    const entry = refMap.get(key) ?? {
      name: str(row[0]),
      fromNamespace: { database: str(row[1]) },
      fromTable: str(row[2]),
      fromColumns: [],
      columns: [],
    }
    entry.fromColumns.push(str(row[3]))
    entry.columns.push(str(row[4]))
    refMap.set(key, entry)
  }
  return refMap
}

/**
 * One row of information_schema.COLUMNS as a column. Columns: name, type, IS_NULLABLE, default, EXTRA, comment,
 * collation, COLUMN_KEY, GENERATION_EXPRESSION. `checks` are MariaDB's column-level CHECKs, by column.
 */
function columnOf(row: unknown[], checks: ReadonlyMap<string, string>, mariadb: boolean): ColumnDef {
  const extra = str(row[4])
  const { text, expr } = normaliseDefault(strOrNull(row[3]), extra, str(row[1]), mariadb)
  return {
    name: str(row[0]),
    dataType: str(row[1]),
    nullable: str(row[2]) === 'YES',
    default: text,
    defaultIsExpression: expr,
    extra,
    comment: strOrNull(row[5]) || null,
    collation: strOrNull(row[6]),
    check: checks.get(str(row[0])) ?? null,
    generated: generatedOf(extra, strOrNull(row[8]), mariadb),
  }
}

export async function mysqlDescribeTable(
  conn: Conn,
  ns: Namespace,
  table: string,
  mariadb = false
): Promise<TableSchema> {
  const info = firstResult(
    await conn.query(
      'SELECT TABLE_TYPE, ENGINE, TABLE_COMMENT, TABLE_ROWS, TABLE_COLLATION, AUTO_INCREMENT FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
      [ns.database, table]
    )
  )
  const infoRow = info.rows[0]
  if (!infoRow) throw new AdapterError('NOT_FOUND', `Table not found: ${ns.database}.${table}`)

  const cols = firstResult(
    await conn.query(
      'SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA, COLUMN_COMMENT, COLLATION_NAME, COLUMN_KEY, GENERATION_EXPRESSION FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION',
      [ns.database, table]
    )
  )
  // MariaDB keeps column-level CHECKs; `MODIFY COLUMN` replaces the whole definition, so they have to travel
  // with it. MySQL 8 promotes them to named table constraints, which a column rewrite leaves alone.
  const checks = new Map<string, string>()
  if (mariadb) {
    const rows = firstResult(
      await conn.query(
        "SELECT CONSTRAINT_NAME, CHECK_CLAUSE FROM information_schema.CHECK_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = ? AND TABLE_NAME = ? AND LEVEL = 'Column'",
        [ns.database, table]
      )
    )
    for (const row of rows.rows) checks.set(str(row[0]), str(row[1]))
  }
  const columns: ColumnDef[] = cols.rows.map((row) => columnOf(row, checks, mariadb))

  const idx = firstResult(await queryIndexes(conn, ns, table))
  const indexes = groupIndexes(idx.rows)
  const primaryKey = indexes.find((i) => i.primary)?.columns ?? []

  const fk = firstResult(
    await conn.query(
      `SELECT k.CONSTRAINT_NAME, k.COLUMN_NAME, k.REFERENCED_TABLE_SCHEMA, k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME, r.UPDATE_RULE, r.DELETE_RULE, k.TABLE_NAME
       FROM information_schema.KEY_COLUMN_USAGE k
       JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
       WHERE k.TABLE_SCHEMA = ? AND k.TABLE_NAME = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL
       ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
      [ns.database, table]
    )
  )
  const foreignKeys = groupForeignKeys(fk.rows).map(({ table: _, ...key }): ForeignKeyDef => key)

  const refs = firstResult(
    await conn.query(
      `SELECT CONSTRAINT_NAME, TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, REFERENCED_COLUMN_NAME
       FROM information_schema.KEY_COLUMN_USAGE
       WHERE REFERENCED_TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME = ?
       ORDER BY TABLE_SCHEMA, TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION`,
      [ns.database, table]
    )
  )
  const refMap = groupReferencingKeys(refs.rows)

  return {
    name: table,
    kind: mysqlKind(str(infoRow[0])),
    comment: strOrNull(infoRow[2]) || null,
    engine: strOrNull(infoRow[1]),
    rowEstimate: num(infoRow[3]),
    partitioned: false,
    hasChildren: false,
    inherits: [],
    collation: strOrNull(infoRow[4]),
    autoIncrement: infoRow[5] === null || infoRow[5] === undefined ? null : String(infoRow[5]),
    columns,
    primaryKey,
    indexes,
    foreignKeys,
    referencedBy: [...refMap.values()],
  }
}

/** Space and row statistics from information_schema.TABLES (connection sets information_schema_stats_expiry = 0). */
export async function mysqlTableStats(conn: Conn, ns: Namespace, table: string): Promise<TableStats> {
  const r = firstResult(
    await conn.query(
      'SELECT TABLE_TYPE, DATA_LENGTH, INDEX_LENGTH, DATA_FREE, TABLE_ROWS, AVG_ROW_LENGTH, ROW_FORMAT, CREATE_TIME, UPDATE_TIME, CHECK_TIME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
      [ns.database, table]
    )
  )
  const row = r.rows[0]
  if (!row) throw new AdapterError('NOT_FOUND', `Table not found: ${ns.database}.${table}`)
  const view = mysqlKind(str(row[0])) === 'view'
  const data = view ? null : num(row[1])
  const index = view ? null : num(row[2])
  return {
    dataBytes: data,
    indexBytes: index,
    freeBytes: view ? null : num(row[3]),
    toastBytes: null,
    totalBytes: data === null || index === null ? null : data + index,
    rowEstimate: view ? null : num(row[4]),
    avgRowBytes: view ? null : num(row[5]),
    rowFormat: strOrNull(row[6]),
    createdAt: strOrNull(row[7]),
    updatedAt: strOrNull(row[8]),
    checkedAt: strOrNull(row[9]),
    deadRows: null,
    lastVacuum: null,
    lastAnalyze: null,
  }
}

/** Partitions in definition order (information_schema.PARTITIONS; one NULL-named row for a plain table). */
export async function mysqlListPartitions(conn: Conn, ns: Namespace, table: string): Promise<Partitioning> {
  const r = firstResult(
    await conn.query(
      'SELECT PARTITION_NAME, PARTITION_METHOD, PARTITION_EXPRESSION, PARTITION_DESCRIPTION, TABLE_ROWS, DATA_LENGTH + INDEX_LENGTH FROM information_schema.PARTITIONS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY PARTITION_ORDINAL_POSITION',
      [ns.database, table]
    )
  )
  if (r.rows.length === 0) throw new AdapterError('NOT_FOUND', `Table not found: ${ns.database}.${table}`)
  const first = r.rows[0] ?? []
  if (first[0] === null) return { method: null, expression: null, partitions: [] }
  // 'RANGE COLUMNS' / 'LINEAR HASH' / 'LINEAR KEY' read as their base method.
  const method = str(first[1]).toUpperCase()
  const base = method.includes('RANGE')
    ? 'range'
    : method.includes('LIST')
      ? 'list'
      : method.includes('KEY')
        ? 'key'
        : 'hash'
  return {
    method: base,
    expression: strOrNull(first[2]),
    partitions: r.rows.map((row) => ({
      name: str(row[0]),
      bound: mysqlPartitionBound(method, strOrNull(row[3])),
      rowEstimate: num(row[4]),
      sizeBytes: num(row[5]),
    })),
  }
}

/** `'user'@'host'` as information_schema prints a grantee, with the quotes and doubled quotes undone. */
function parseGrantee(grantee: string): { user: string; host: string } | null {
  const m = /^'((?:[^']|'')*)'@'((?:[^']|'')*)'$/.exec(grantee)
  return m ? { user: (m[1] ?? '').replaceAll("''", "'"), host: (m[2] ?? '').replaceAll("''", "'") } : null
}

/** Database-level privileges on one database (exact name; grants on a name pattern are not this database's own). */
export async function mysqlDatabaseGrants(conn: Conn, database: string): Promise<DatabaseGrant[]> {
  const r = firstResult(
    await conn.query(
      'SELECT GRANTEE, PRIVILEGE_TYPE, IS_GRANTABLE FROM information_schema.SCHEMA_PRIVILEGES WHERE TABLE_SCHEMA = ? ORDER BY GRANTEE, PRIVILEGE_TYPE',
      [database]
    )
  )
  const out = new Map<string, DatabaseGrant>()
  for (const row of r.rows) {
    const who = parseGrantee(str(row[0]))
    if (!who) continue
    const key = `${who.user}@${who.host}`
    const grant = out.get(key) ?? { ...who, privileges: [], grantable: false }
    grant.privileges.push(str(row[1]))
    // IS_GRANTABLE is per row but the same for every row of one grant.
    if (str(row[2]) === 'YES') grant.grantable = true
    out.set(key, grant)
  }
  return [...out.values()]
}
