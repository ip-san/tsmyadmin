import type {
  ColumnDef,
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
  TableUsageReport,
} from '@tsmyadmin/shared'
import { type Conn, firstResult } from '../driver.ts'
import { str, strOrNull } from '../sql/format.ts'
import { PG_DESCRIBE_TABLE } from '../sql/pg-describe.ts'
import { SEQUENCE_BEHIND_COLUMN } from '../sql/pg-sequence.ts'
import { quoteTable } from '../sql/quote.ts'
import { AdapterError } from '../types.ts'

/**
 * Names the catalog gave as a JSON array (`json_agg(…)::text`). JSON, not a separator character: a name may hold any
 * character but NUL, so whatever separates them can also be part of one.
 */
const list = (v: unknown): string[] => {
  if (typeof v !== 'string' || v === '') return []
  const parsed: unknown = JSON.parse(v)
  return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
}
const bool = (v: unknown): boolean => v === true || v === 't'

const FK_ACTIONS: Record<string, string> = {
  a: 'NO ACTION',
  r: 'RESTRICT',
  c: 'CASCADE',
  n: 'SET NULL',
  d: 'SET DEFAULT',
}

export async function pgListSchemas(conn: Conn): Promise<string[]> {
  const r = firstResult(
    await conn.query(
      `SELECT nspname FROM pg_namespace
       WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
         AND nspname NOT LIKE 'pg_temp_%' AND nspname NOT LIKE 'pg_toast_temp_%'
       ORDER BY nspname`
    )
  )
  return r.rows.map((row) => str(row[0]))
}

/**
 * The sequence behind an identity column (internal dependency) or a `serial` column (auto dependency on the
 * column, named `<table>_<column>_seq` as CREATE TABLE names it). Such sequences belong to their column: the
 * column is dumped as IDENTITY / serial and the sequence is not an object of its own. Any other sequence — made
 * with CREATE SEQUENCE, even when later OWNED BY a column — is listed with the tables and dumped as itself.
 */
const SERIAL_SEQUENCE_DEPENDENCY = SEQUENCE_BEHIND_COLUMN

export async function pgListTables(conn: Conn, ns: Namespace): Promise<TableInfo[]> {
  const r = firstResult(
    await conn.query(
      `SELECT c.relname, c.relkind,
              CASE WHEN c.reltuples < 0 THEN s.n_live_tup::float8 ELSE c.reltuples::float8 END,
              obj_description(c.oid, 'pg_class'),
              CASE WHEN c.relkind IN ('r', 'p', 'm') THEN pg_total_relation_size(c.oid) END,
              (SELECT json_agg(p.relname ORDER BY i.inhseqno)::text FROM pg_inherits i JOIN pg_class p ON p.oid = i.inhparent
                 WHERE i.inhrelid = c.oid AND p.relnamespace = c.relnamespace),
              own.relname, own.attname
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
       LEFT JOIN LATERAL (SELECT o.relname, a.attname FROM pg_depend d
                            JOIN pg_class o ON o.oid = d.refobjid
                            JOIN pg_attribute a ON a.attrelid = o.oid AND a.attnum = d.refobjsubid
                          WHERE c.relkind = 'S' AND d.objid = c.oid AND d.classid = 'pg_class'::regclass
                            AND d.refclassid = 'pg_class'::regclass AND d.deptype = 'a' AND o.relnamespace = c.relnamespace
                          LIMIT 1) own ON true
       WHERE n.nspname = $1 AND NOT c.relispartition
         AND (c.relkind IN ('r', 'p', 'v', 'm', 'f')
              OR (c.relkind = 'S' AND NOT EXISTS (${SERIAL_SEQUENCE_DEPENDENCY})))
       ORDER BY c.relname`,
      [ns.schema ?? 'public']
    )
  )
  return r.rows.map(tableRow)
}

/** What pg_class calls the kinds that are not a table (`r`, `p` and `f` are listed as one). */
const RELATION_KINDS = new Map<string, TableInfo['kind']>([
  ['v', 'view'],
  ['m', 'materialized_view'],
  ['S', 'sequence'],
])

/**
 * One row of the table list. Columns: name, relkind, estimated rows, comment, size, the tables it inherits from, and
 * for a sequence the table and column that own it.
 */
function tableRow(row: unknown[]): TableInfo {
  const kind = str(row[1])
  const est = Number(row[2])
  const owned = typeof row[6] === 'string' && typeof row[7] === 'string' ? { table: row[6], column: row[7] } : null
  return {
    name: str(row[0]),
    kind: RELATION_KINDS.get(kind) ?? 'table',
    // A plain view has no rows of its own (reltuples is 0, not an estimate).
    rowEstimate: kind !== 'v' && Number.isFinite(est) && est >= 0 ? Math.round(est) : null,
    engine: null,
    comment: strOrNull(row[3]),
    sizeBytes: row[4] === null || row[4] === undefined ? null : Number(row[4]),
    inherits: list(row[5]),
    ...(owned ? { ownedBy: owned } : {}),
  }
}

/**
 * One pg_constraint row as a key. Columns: name, referenced schema, referenced table, ON UPDATE code, ON DELETE
 * code, key columns, referenced columns, holding table (NULL when the query is for one table).
 */
function foreignKeyRow(ns: Namespace, row: unknown[]): RelationDef {
  return {
    table: row[7] === null ? '' : str(row[7]),
    name: str(row[0]),
    columns: list(row[5]),
    refNamespace: { database: ns.database, schema: str(row[1]) },
    refTable: str(row[2]),
    refColumns: list(row[6]),
    onUpdate: FK_ACTIONS[str(row[3])] ?? null,
    onDelete: FK_ACTIONS[str(row[4])] ?? null,
  }
}

/**
 * Every foreign key held by a table of the schema, ordered by table and constraint name. Partitions are left out,
 * as listTables leaves them out; a key declared on a partitioned table is listed there once.
 *
 * Both this and describeTable skip the constraints PostgreSQL adds for a key that *references* a partitioned
 * table: one per partition, on the same referencing table, each with the key it copies as its parent. Listed,
 * one key would appear once per partition.
 */
export async function pgListForeignKeys(conn: Conn, ns: Namespace): Promise<RelationDef[]> {
  const fk = firstResult(
    await conn.query(
      `SELECT con.conname, nr.nspname, cr.relname, con.confupdtype, con.confdeltype,
              (SELECT json_agg(a.attname ORDER BY x.ord)::text FROM unnest(con.conkey) WITH ORDINALITY AS x(attnum, ord)
                 JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = x.attnum),
              (SELECT json_agg(a.attname ORDER BY x.ord)::text FROM unnest(con.confkey) WITH ORDINALITY AS x(attnum, ord)
                 JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = x.attnum),
              c.relname
       FROM pg_constraint con
       JOIN pg_class c ON c.oid = con.conrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_class cr ON cr.oid = con.confrelid
       JOIN pg_namespace nr ON nr.oid = cr.relnamespace
       WHERE n.nspname = $1 AND con.contype = 'f' AND NOT c.relispartition
         AND NOT EXISTS (SELECT 1 FROM pg_constraint p WHERE p.oid = con.conparentid AND p.conrelid = con.conrelid)
       ORDER BY c.relname, con.conname`,
      [ns.schema ?? 'public']
    )
  )
  return fk.rows.map((row) => foreignKeyRow(ns, row))
}

/** Every usable index of the schema's tables that has a comment (not a partition's own: partitions are not listed). */
export async function pgListIndexComments(conn: Conn, ns: Namespace): Promise<IndexComment[]> {
  const r = firstResult(
    await conn.query(
      `SELECT c.relname, ic.relname, d.description, c.relkind = 'p'
       FROM pg_index i
       JOIN pg_class ic ON ic.oid = i.indexrelid
       JOIN pg_class c ON c.oid = i.indrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_description d ON d.objoid = i.indexrelid AND d.classoid = 'pg_class'::regclass AND d.objsubid = 0
       WHERE n.nspname = $1 AND i.indisvalid AND NOT c.relispartition AND d.description <> ''
       ORDER BY c.relname, ic.relname`,
      [ns.schema ?? 'public']
    )
  )
  return r.rows.map((row) => ({
    table: str(row[0]),
    name: str(row[1]),
    comment: str(row[2]),
    partitioned: bool(row[3]),
  }))
}

const tableNotFound = (ns: Namespace, table: string) =>
  new AdapterError('NOT_FOUND', `Table not found: ${ns.schema ?? 'public'}.${table}`)

type Rows = (string | number | boolean | null)[][]

async function describeParts(conn: Conn, ns: Namespace, table: string): Promise<[Rows, Rows, Rows, Rows, Rows]> {
  const params = [ns.schema ?? 'public', table, quoteTable('postgres', ns, table)]
  // Kept prepared: planning this statement took longer than running it, on every page of rows.
  const res = await conn.query(PG_DESCRIBE_TABLE, params, { prepared: 'describe' }).catch((err: unknown) => {
    // undefined_table / invalid_schema_name: the regclass of a table that is not there.
    if (err instanceof AdapterError && /^(42P01|3F000)$/.test(err.nativeCode ?? '')) throw tableNotFound(ns, table)
    throw err
  })
  const [info, cols, idx, fk, refs] = (firstResult(res).rows[0] ?? []).map((part) => JSON.parse(String(part)) as Rows)
  return [info ?? [], cols ?? [], idx ?? [], fk ?? [], refs ?? []]
}

export async function pgDescribeTable(conn: Conn, ns: Namespace, table: string): Promise<TableSchema> {
  const [info, cols, idx, fk, refs] = await describeParts(conn, ns, table)
  const infoRow = info[0]
  if (!infoRow) throw tableNotFound(ns, table)

  const columns: ColumnDef[] = cols.map((row) => {
    const identity = str(row[4])
    const generated = str(row[5])
    let extra = ''
    if (identity === 'a') extra = 'identity always'
    else if (identity === 'd') extra = 'identity by default'
    // 's' = stored, 'v' = virtual (PostgreSQL 18). Both are computed by the server and not writable.
    else if (generated === 's') extra = 'generated stored'
    else if (generated === 'v') extra = 'generated virtual'
    // serial: the column's own conventionally named sequence, and the one its default calls. A nextval() of any
    // other sequence stays a plain default (that sequence is dumped as an object of its own, so the default
    // restores as written), and an owned sequence the default does not use is listed like any other.
    else if (str(row[3]).startsWith('nextval(') && bool(row[8])) extra = 'serial'
    return {
      name: str(row[0]),
      dataType: str(row[1]),
      nullable: !bool(row[2]),
      default: strOrNull(row[3]),
      defaultIsExpression: strOrNull(row[3]) !== null,
      // PostgreSQL always records a CHECK as a table constraint, so a column rewrite never drops one.
      check: null,
      extra,
      comment: strOrNull(row[6]),
      collation: strOrNull(row[7]),
      // The generation expression is what pg_attrdef holds for such a column (also in `default`, which the
      // dump reads).
      generated: generated === 's' || generated === 'v' ? { expression: str(row[3]), stored: generated === 's' } : null,
    }
  })

  // An index a concurrent build left unusable is named apart: nothing reads through it, so no caller may count on it.
  // One still being built is neither: it is not there yet, and dropping it would wait for the build and undo it.
  const unusableIndexes = idx.filter((row) => !bool(row[7]) && !bool(row[9])).map((row) => str(row[0]))
  const indexes: IndexDef[] = idx
    .filter((row) => bool(row[7]))
    .map((row) => ({
      name: str(row[0]),
      unique: bool(row[1]),
      primary: bool(row[2]),
      columns: list(row[4]),
      type: strOrNull(row[3]),
      predicate: strOrNull(row[5]),
      lengths: {},
      definition: strOrNull(row[6]),
      comment: strOrNull(row[8]),
    }))
  const primaryKey = indexes.find((i) => i.primary)?.columns ?? []

  const foreignKeys = fk.map((row): ForeignKeyDef => {
    const { table: _, ...key } = foreignKeyRow(ns, row)
    return key
  })

  const referencedBy: ReferencingKeyDef[] = refs.map((row) => ({
    name: str(row[0]),
    fromNamespace: { database: ns.database, schema: str(row[1]) },
    fromTable: str(row[2]),
    fromColumns: list(row[3]),
    columns: list(row[4]),
  }))

  const relkind = str(infoRow[0])
  // reltuples is -1 until the table has been analysed/vacuumed.
  const tuples = Number(infoRow[2])
  return {
    name: table,
    kind: relkind === 'v' ? 'view' : relkind === 'm' ? 'materialized_view' : relkind === 'S' ? 'sequence' : 'table',
    comment: strOrNull(infoRow[1]),
    engine: null,
    rowEstimate: Number.isFinite(tuples) && tuples >= 0 ? Math.round(tuples) : null,
    partitioned: relkind === 'p',
    hasChildren: bool(infoRow[3]),
    inherits: list(infoRow[4]),
    collation: null,
    autoIncrement: null,
    columns,
    primaryKey,
    indexes,
    ...(unusableIndexes.length > 0 ? { unusableIndexes } : {}),
    foreignKeys,
    referencedBy,
  }
}

/**
 * Space and row statistics. A partitioned table holds nothing itself: its sizes add up its partitions. TOAST is
 * what the total holds beyond the heap and the indexes.
 */
export async function pgTableStats(conn: Conn, ns: Namespace, table: string): Promise<TableStats> {
  const r = firstResult(
    await conn.query(
      `SELECT c.relkind,
              CASE WHEN c.relkind = 'p' THEN (SELECT sum(pg_relation_size(t.relid)) FROM pg_partition_tree(c.oid) t) ELSE pg_relation_size(c.oid) END::float8,
              CASE WHEN c.relkind = 'p' THEN (SELECT sum(pg_indexes_size(t.relid)) FROM pg_partition_tree(c.oid) t) ELSE pg_indexes_size(c.oid) END::float8,
              CASE WHEN c.relkind = 'p' THEN (SELECT sum(pg_total_relation_size(t.relid)) FROM pg_partition_tree(c.oid) t) ELSE pg_total_relation_size(c.oid) END::float8,
              CASE WHEN c.reltuples < 0 THEN s.n_live_tup::float8 ELSE c.reltuples::float8 END,
              s.n_dead_tup::float8,
              greatest(s.last_vacuum, s.last_autovacuum)::text,
              greatest(s.last_analyze, s.last_autoanalyze)::text
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_stat_all_tables s ON s.relid = c.oid
       WHERE n.nspname = $1 AND c.relname = $2`,
      [ns.schema ?? 'public', table]
    )
  )
  const row = r.rows[0]
  if (!row) throw new AdapterError('NOT_FOUND', `Table not found: ${ns.schema ?? 'public'}.${table}`)
  const stored = ['r', 'p', 'm'].includes(str(row[0]))
  const n = (v: unknown) => (stored && v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : null)
  const data = n(row[1])
  const index = n(row[2])
  const total = n(row[3])
  const rows = n(row[4])
  return {
    dataBytes: data,
    indexBytes: index,
    freeBytes: null,
    toastBytes: total === null || data === null || index === null ? null : Math.max(0, total - data - index),
    totalBytes: total,
    rowEstimate: rows,
    avgRowBytes: data !== null && rows !== null && rows > 0 ? Math.round(data / rows) : null,
    rowFormat: null,
    createdAt: null,
    updatedAt: null,
    checkedAt: null,
    deadRows: n(row[5]),
    lastVacuum: stored ? strOrNull(row[6]) : null,
    lastAnalyze: stored ? strOrNull(row[7]) : null,
  }
}

/** A partitioned table's key and its partitions (direct children), each with its bound as pg_get_expr prints it. */
export async function pgListPartitions(conn: Conn, ns: Namespace, table: string): Promise<Partitioning> {
  const parent = firstResult(
    await conn.query(
      `SELECT c.oid::int8, CASE WHEN c.relkind = 'p' THEN pg_get_partkeydef(c.oid) END
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = $2`,
      [ns.schema ?? 'public', table]
    )
  )
  const row = parent.rows[0]
  if (!row) throw new AdapterError('NOT_FOUND', `Table not found: ${ns.schema ?? 'public'}.${table}`)
  const key = strOrNull(row[1])
  if (key === null) return { method: null, expression: null, partitions: [] }
  // "RANGE (created_at)" → method and the key list without its parentheses.
  const m = /^(\w+)\s*\((.*)\)$/s.exec(key)
  const method = (m?.[1] ?? '').toLowerCase()
  const children = firstResult(
    await conn.query(
      `SELECT c.relname, pg_get_expr(c.relpartbound, c.oid),
              CASE WHEN c.reltuples < 0 THEN NULL ELSE c.reltuples::float8 END, pg_total_relation_size(c.oid)::float8
       FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
       WHERE i.inhparent = $1::int8::oid
       ORDER BY pg_get_expr(c.relpartbound, c.oid) = 'DEFAULT', c.relname`,
      [str(row[0])]
    )
  )
  const n = (v: unknown) => (v === null || v === undefined ? null : Number(v))
  return {
    method: method === 'range' || method === 'list' || method === 'hash' ? method : null,
    expression: m?.[2] ?? key,
    partitions: children.rows.map((c) => ({
      name: str(c[0]),
      bound: str(c[1]),
      rowEstimate: n(c[2]),
      sizeBytes: n(c[3]),
    })),
  }
}

/**
 * How the tables of a schema are read, from the statistics collector: sequential scans (`seq_scan`) against index
 * scans, and the scans of each index. The counts run since the last statistics reset; one that was never reset has
 * no start to give (PostgreSQL keeps its statistics across a clean restart), so `since` is then null. A partitioned
 * table's reads are counted on its partitions, which are tables of their own here.
 */
export async function pgTableUsage(conn: Conn, ns: Namespace): Promise<TableUsageReport> {
  const schema = ns.schema ?? 'public'
  const tables = firstResult(
    await conn.query(
      'SELECT relname, seq_scan::float8, COALESCE(idx_scan, 0)::float8 FROM pg_stat_user_tables WHERE schemaname = $1 ORDER BY 1',
      [schema]
    )
  ).rows
  const indexes = firstResult(
    await conn.query(
      `SELECT s.relname, s.indexrelname, s.idx_scan::float8, i.indisunique
         FROM pg_stat_user_indexes s JOIN pg_index i ON i.indexrelid = s.indexrelid
        WHERE s.schemaname = $1 ORDER BY 1, 2`,
      [schema]
    )
  ).rows
  const since = firstResult(
    await conn.query(
      `SELECT to_char(stats_reset AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
         FROM pg_stat_database WHERE datname = current_database()`
    )
  ).rows[0]?.[0]
  return {
    status: 'ok',
    unit: 'scans',
    since: strOrNull(since),
    tables: tables.map((r) => ({ table: str(r[0]), fullReads: Number(r[1] ?? 0), indexReads: Number(r[2] ?? 0) })),
    indexes: indexes.map((r) => ({
      table: str(r[0]),
      index: str(r[1]),
      reads: Number(r[2] ?? 0),
      unique: r[3] === true || r[3] === 't',
    })),
  }
}
