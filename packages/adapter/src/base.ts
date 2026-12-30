import type {
  BrowseOptions,
  BrowseResult,
  Cell,
  ColumnProfile,
  DatabaseGrant,
  DatabaseInfo,
  DdlOp,
  DeleteImpact,
  DiagnosticKind,
  DiagnosticQuery,
  DiagnosticReport,
  Dialect,
  DistinctValues,
  EventDetail,
  EventInfo,
  ExplainResult,
  HypotheticalIndex,
  IndexComment,
  InputCell,
  InsertPreview,
  KeyValue,
  LockWaitReport,
  Namespace,
  ObjectDependency,
  Partitioning,
  ProcessInfo,
  ProfileStage,
  QueryBuilderResult,
  QueryBuilderSpec,
  ReferenceCheck,
  RelationDef,
  ReplicationInfo,
  RoutineDetail,
  RoutineInfo,
  RoutineKind,
  RowKey,
  RowKeyKind,
  RowValues,
  SearchOptions,
  ServerCatalog,
  ServerCatalogKind,
  ServerInfo,
  StatementResult,
  TableInfo,
  TableSchema,
  TableSearchResult,
  TableStats,
  TableUsageReport,
  TriggerDetail,
  TriggerInfo,
  UserInfo,
  UserRef,
} from '@tsmyadmin/shared'
import {
  BROWSE_ALL_MAX,
  DISTINCT_VALUES_LIMIT,
  EXACT_COUNT_MAX_ROWS,
  isViewKind,
  MAX_BINARY_BYTES,
} from '@tsmyadmin/shared'
import { type Canceller, type Conn, firstResult } from './driver.ts'
import { SharedReads } from './shared-reads.ts'
import { bufferToCell, DISPLAY, UNCAPPED } from './sql/cells.ts'
import { columnProfileOn } from './sql/column-profile.ts'
import { buildKeyWhere, buildWhere, type ConditionHooks, writeValue } from './sql/conditions.ts'
import { deleteImpactOn } from './sql/delete-impact.ts'
import { insertRowsOn, insertRowsSql, insertStatement } from './sql/insert.ts'
import { querySql } from './sql/query-builder.ts'
import { Params, quoteIdent, quoteTable } from './sql/quote.ts'
import { checkReferencesOn } from './sql/references.ts'
import { searchSql } from './sql/search.ts'
import { ScriptRunner } from './sql-console.ts'
import {
  AdapterError,
  type DatabaseAdapter,
  type DdlBuilder,
  type ExecuteOptions,
  type ExplainOptions,
  type InsertRowsOptions,
  type RowBatch,
  type SqlExporter,
  type UserSqlBuilder,
} from './types.ts'

const NO_CODES: ReadonlySet<string> = new Set()

const DEFAULT_TIMEOUT_MS = 30_000

export { MAX_BINARY_BYTES }
/** The largest single value readCell hands over (a download, held in memory while it is sent). */
export const READ_CELL_MAX_BYTES = 64 * 1024 * 1024

/** Exact COUNT(*) unless the catalog says the table is large (callers pass null when the browse is filtered). */
/** A sort or filter on a column the table does not have is refused before any SQL is built. */
function refuseUnknownColumns(schema: TableSchema, opts: BrowseOptions): void {
  const known = new Set(schema.columns.map((c) => c.name))
  for (const s of opts.sort)
    if (!known.has(s.column)) throw new AdapterError('NOT_FOUND', `Unknown column: ${s.column}`)
  for (const f of opts.filters)
    if (!known.has(f.column)) throw new AdapterError('NOT_FOUND', `Unknown column: ${f.column}`)
}

/**
 * The total a bounded COUNT answered (a number, or a string from a driver that keeps big counts as text): exact, or
 * the threshold as a lower bound when the count ran past it. Unknown (null) for anything that is not a number.
 */
function boundedTotal(cell: unknown): { total: number | null; count: 'exact' | 'lower_bound' } {
  const counted = typeof cell === 'number' ? cell : typeof cell === 'string' ? Number(cell) : null
  const total = counted !== null && Number.isFinite(counted) ? counted : null
  const bounded = total !== null && total > EXACT_COUNT_MAX_ROWS
  return { total: bounded ? EXACT_COUNT_MAX_ROWS : total, count: bounded ? 'lower_bound' : 'exact' }
}

export function countMode(estimate: number | null, threshold = EXACT_COUNT_MAX_ROWS): 'exact' | 'estimate' {
  return estimate !== null && estimate > threshold ? 'estimate' : 'exact'
}

/**
 * Dialect-independent implementation of browsing, row mutation and script execution.
 * Subclasses provide connections, value conversion, introspection and DDL.
 */
export abstract class BaseAdapter implements DatabaseAdapter {
  abstract readonly dialect: Dialect
  abstract readonly ddl: DdlBuilder
  abstract readonly exporter: SqlExporter
  abstract readonly users: UserSqlBuilder

  abstract ping(): Promise<void>
  abstract close(): Promise<void>
  abstract listDatabases(options?: { stats?: boolean }): Promise<DatabaseInfo[]>
  abstract listSchemas(database: string): Promise<string[]>
  abstract listTables(ns: Namespace): Promise<TableInfo[]>
  abstract listForeignKeys(ns: Namespace): Promise<RelationDef[]>
  abstract listIndexComments(ns: Namespace): Promise<IndexComment[]>
  abstract tableUsage(ns: Namespace): Promise<TableUsageReport>
  abstract explainPlan(ns: Namespace, sql: string, opts?: ExplainOptions): Promise<ExplainResult>
  abstract hypotheticalPlan(ns: Namespace, sql: string, indexes: HypotheticalIndex[]): Promise<ExplainResult>
  abstract analyzePlan(ns: Namespace, sql: string, timeoutMs: number, queryId?: string): Promise<ExplainResult>
  protected readonly structures = new SharedReads<TableSchema>()
  abstract describeTable(ns: Namespace, table: string): Promise<TableSchema>
  abstract tableStats(ns: Namespace, table: string): Promise<TableStats>
  abstract databaseGrants(database: string): Promise<DatabaseGrant[]>
  abstract listPartitions(ns: Namespace, table: string): Promise<Partitioning>
  abstract listRoutines(ns: Namespace): Promise<RoutineInfo[]>
  abstract routineDefinition(ns: Namespace, name: string, kind: RoutineKind): Promise<string | null>
  abstract routineDetail(
    ns: Namespace,
    name: string,
    kind: RoutineKind,
    parameters?: string
  ): Promise<RoutineDetail | null>
  abstract triggerDetail(ns: Namespace, table: string, name: string): Promise<TriggerDetail | null>
  abstract eventDetail(ns: Namespace, name: string): Promise<EventDetail | null>
  abstract listTriggers(ns: Namespace, table?: string): Promise<TriggerInfo[]>
  abstract listEvents(ns: Namespace): Promise<EventInfo[]>
  abstract listDependencies(ns: Namespace): Promise<ObjectDependency[] | null>
  abstract prepareDdl(ns: Namespace, op: DdlOp): Promise<DdlOp>
  abstract readonly serverNamespace: Namespace
  abstract showCreateTable(ns: Namespace, table: string, schema?: TableSchema): Promise<string[]>
  abstract serverInfo(): Promise<ServerInfo>
  abstract listVariables(): Promise<KeyValue[]>
  abstract serverCatalog(kind: ServerCatalogKind): Promise<ServerCatalog>
  abstract replicationInfo(): Promise<ReplicationInfo>
  abstract diagnostics(kind: DiagnosticKind, query?: DiagnosticQuery): Promise<DiagnosticReport>
  abstract listStatus(): Promise<KeyValue[]>
  abstract listProcesses(): Promise<ProcessInfo[]>
  abstract killProcess(id: string): Promise<void>
  abstract lockWaits(): Promise<LockWaitReport>
  abstract listUsers(): Promise<UserInfo[]>
  abstract showGrants(user: UserRef, ns?: Namespace): Promise<string[]>
  abstract canManageAccount(name: string): Promise<boolean>

  /** Checks a connection out of the pool for `ns` (MySQL: `USE db` applied; PG: pool of that database). */
  protected abstract acquire(ns: Namespace): Promise<Conn>
  /** Applies / clears a per-session statement timeout. 0 clears. */
  protected abstract setStatementTimeout(conn: Conn, ms: number): Promise<void>
  /** Backend/connection id of `conn` as seen by the server (CONNECTION_ID() / pg_backend_pid()). */
  protected abstract backendId(conn: Conn): Promise<string>
  /**
   * Opens one dedicated connection for cancel signals (KILL QUERY / pg_cancel_backend). Dedicated, because the
   * session's pool may be fully occupied by the very statements being cancelled; one per cancel (not per
   * signal), because the retry loop would otherwise open a fresh connection every 50 ms.
   */
  protected abstract openCanceller(ns: Namespace): Promise<Canceller>
  /** NULL-safe equality operator used for all-columns keys. */
  protected abstract nullSafeEq(): string
  /**
   * Called once per executeSql before the first statement (and again after a statement that touched the
   * setting). A dialect that can cap result sets session-wide (MySQL / MariaDB `sql_select_limit`) does it
   * here and returns true so plain reads are not wrapped in a derived table — MariaDB drops the inner ORDER BY
   * of a merged derived table, MySQL rejects duplicate column names and top-level-only modifiers inside one.
   * A statement with its own LIMIT overrides the session cap and is still wrapped (a derived table with a
   * LIMIT is materialised, so its ORDER BY survives). The session reset after the script clears the setting.
   */
  protected async capResultRows(_conn: Conn, _maxRows: number): Promise<boolean> {
    return false
  }
  /** Turns on per-statement profiling for this run; false where the server has none. Reset with the session. */
  protected async startProfiling(_conn: Conn): Promise<boolean> {
    return false
  }
  /** The stages of the statement just run, when profiling is on. */
  protected async readProfile(_conn: Conn): Promise<ProfileStage[] | null> {
    return null
  }
  /** Native error codes that mean "the read-only wrapper broke this statement", after which it is re-run unwrapped. */
  protected wrapperOnlyErrors(): ReadonlySet<string> {
    return NO_CODES
  }
  /** Row-identity fallback when a table has no PK / NOT NULL unique key. */
  protected abstract fallbackKeyKind(): Extract<RowKeyKind, 'ctid' | 'all-columns'>
  /** Extra SELECT-list expression that exposes the fallback key (PG: ctid), or null. */
  protected abstract fallbackKeySelect(): string | null
  /**
   * Wraps a key-value placeholder so it compares as the column's own type (`dataType` as reported by describeTable).
   * Dialects whose placeholders reach the server as untyped literals override this (MySQL JSON / FLOAT / DECIMAL).
   */
  protected keyParam(placeholder: string, _type: string): string {
    return placeholder
  }
  /**
   * Both sides of an all-columns key comparison, wrapped so the match is exact rather than collation-equal.
   * The default is no wrapping (PostgreSQL addresses rows by ctid and never takes this path).
   */
  protected keyMatchExpr(expr: string, _type: string): string {
    return expr
  }

  /** Whether keyParam needs the column types (saves the describeTable round trips on dialects that never cast). */
  protected readonly castsKeyParams: boolean = false

  /** What the condition builders of `sql/conditions.ts` need of this adapter: the dialect and its overridable hooks. */
  private conditionHooks: ConditionHooks | undefined
  private get hooks(): ConditionHooks {
    this.conditionHooks ??= {
      dialect: this.dialect,
      keyParam: (placeholder, type) => this.keyParam(placeholder, type),
      keyMatchExpr: (expr, type) => this.keyMatchExpr(expr, type),
      nullSafeEq: () => this.nullSafeEq(),
    }
    return this.conditionHooks
  }

  /** Column name → declared type, for keyParam; empty when the dialect never casts. */
  private async keyColumnTypes(ns: Namespace, table: string): Promise<Map<string, string>> {
    if (!this.castsKeyParams) return new Map()
    const schema = await this.describeTable(ns, table)
    return new Map(schema.columns.map((c) => [c.name, c.dataType]))
  }

  /**
   * Statement timeout currently applied to each pooled driver connection. The timeout is left in place on
   * release and only re-sent when the next borrower needs a different value, so the common path (every call
   * using the default timeout) costs no extra round trips. Entries are dropped when user SQL may have changed it.
   */
  private readonly appliedTimeout = new WeakMap<object, number>()

  /** Checks out a connection with the statement timeout applied; `done()` mirrors withConn's cleanup. */
  protected async borrow(ns: Namespace, timeoutMs: number): Promise<{ conn: Conn; done: () => Promise<void> }> {
    const conn = await this.acquire(ns)
    if (this.appliedTimeout.get(conn.id) !== timeoutMs) {
      try {
        await this.setStatementTimeout(conn, timeoutMs)
        this.appliedTimeout.set(conn.id, timeoutMs)
      } catch (err) {
        this.appliedTimeout.delete(conn.id)
        conn.release()
        throw err
      }
    }
    return { conn, done: () => Promise.resolve(conn.release()) }
  }

  /**
   * Forgets the cached session state of `conn` (after user-controlled SQL that may have issued its own SET /
   * USE / search_path change): the timeout cache here and the dialect's namespace cache via `conn.forget()`.
   */
  protected forgetSessionState(conn: Conn): void {
    this.appliedTimeout.delete(conn.id)
    conn.forget()
  }

  protected async withConn<T>(
    ns: Namespace,
    fn: (conn: Conn) => Promise<T>,
    timeoutMs = DEFAULT_TIMEOUT_MS
  ): Promise<T> {
    const { conn, done } = await this.borrow(ns, timeoutMs)
    try {
      return await fn(conn)
    } finally {
      await done()
    }
  }

  protected async withTransaction<T>(ns: Namespace, fn: (conn: Conn) => Promise<T>): Promise<T> {
    return this.withConn(ns, async (conn) => {
      await conn.query('BEGIN')
      try {
        const result = await fn(conn)
        await conn.query('COMMIT')
        return result
      } catch (err) {
        await conn.query('ROLLBACK').catch(() => undefined)
        throw err
      }
    })
  }

  /** Resolves how rows of `schema` can be addressed. */
  resolveRowKey(schema: TableSchema): { keyKind: RowKeyKind; keyColumns: string[] } {
    if (isViewKind(schema.kind)) return { keyKind: 'none', keyColumns: [] }
    if (schema.primaryKey.length > 0) return { keyKind: 'pk', keyColumns: schema.primaryKey }
    const notNull = new Set(schema.columns.filter((c) => !c.nullable).map((c) => c.name))
    // A partial unique index does not identify every row (duplicates are allowed outside its predicate).
    const unique = schema.indexes.find(
      (i) => i.unique && i.predicate === null && i.columns.every((c) => notNull.has(c))
    )
    if (unique) return { keyKind: 'pk', keyColumns: unique.columns }
    const kind = this.fallbackKeyKind()
    // ctid is unique per physical relation only: a partitioned / inheritance parent repeats it across children.
    if (kind === 'ctid' && (schema.partitioned || schema.hasChildren)) return { keyKind: 'none', keyColumns: [] }
    return { keyKind: kind, keyColumns: kind === 'ctid' ? ['ctid'] : schema.columns.map((c) => c.name) }
  }

  async checkReferences(ns: Namespace, table: string): Promise<ReferenceCheck[]> {
    const schema = await this.describeTable(ns, table)
    return this.withConn(ns, (conn) => checkReferencesOn(conn, this.dialect, ns, table, schema.foreignKeys))
  }

  async deleteImpact(ns: Namespace, table: string, keys: RowKey[]): Promise<DeleteImpact> {
    const [types, relations] = await Promise.all([this.keyColumnTypes(ns, table), this.listForeignKeys(ns)])
    return this.withConn(ns, (conn) => deleteImpactOn(conn, { hooks: this.hooks, ns, table, keys, types, relations }))
  }

  async distinctValues(ns: Namespace, table: string, column: string): Promise<DistinctValues> {
    const schema = await this.describeTable(ns, table)
    if (!schema.columns.some((c) => c.name === column)) throw new AdapterError('NOT_FOUND', `Unknown column: ${column}`)
    const d = this.dialect
    const col = quoteIdent(d, column)
    const params = new Params(d)
    const sql = `SELECT ${col}, COUNT(*) AS n FROM ${quoteTable(d, ns, table)} GROUP BY ${col} ORDER BY n DESC, ${col} LIMIT ${params.add(DISTINCT_VALUES_LIMIT + 1)}`
    return this.withConn(ns, async (conn) => {
      const rows = firstResult(await conn.query(sql, params.values)).rows
      return {
        values: rows.slice(0, DISTINCT_VALUES_LIMIT).map((r) => ({ value: r[0] ?? null, count: Number(r[1]) })),
        truncated: rows.length > DISTINCT_VALUES_LIMIT,
      }
    })
  }

  async columnProfile(ns: Namespace, table: string): Promise<ColumnProfile> {
    const schema = await this.describeTable(ns, table)
    return this.withConn(ns, (conn) => columnProfileOn(conn, this.dialect, ns, table, schema.columns))
  }

  async searchTable(
    ns: Namespace,
    table: string,
    term: string,
    options: SearchOptions = {}
  ): Promise<TableSearchResult> {
    const schema = await this.describeTable(ns, table)
    const search = searchSql(this.dialect, ns, table, schema.columns, term, options)
    if (!search) return { total: 0, count: 'exact', columns: [], sql: '', deleteSql: '' }
    const { columns, countSql, params, sql, deleteSql } = search
    return this.withConn(ns, async (conn) => {
      const cell = firstResult(await conn.query(countSql, params)).rows[0]?.[0]
      const counted = typeof cell === 'number' ? cell : Number(cell ?? 0)
      const bounded = counted > EXACT_COUNT_MAX_ROWS
      return {
        total: bounded ? EXACT_COUNT_MAX_ROWS : counted,
        count: bounded ? 'lower_bound' : 'exact',
        columns,
        sql,
        deleteSql,
      }
    })
  }

  async browseRows(ns: Namespace, table: string, opts: BrowseOptions): Promise<BrowseResult> {
    const schema = await this.describeTable(ns, table)
    refuseUnknownColumns(schema, opts)

    const d = this.dialect
    const key = this.resolveRowKey(schema)
    const types = new Map(schema.columns.map((c) => [c.name, c.dataType]))
    const tableSql = quoteTable(d, ns, table)
    const selectList = schema.columns.map((c) => quoteIdent(d, c.name))
    const fallback = this.fallbackKeySelect()
    if (key.keyKind === 'ctid' && fallback) selectList.push(fallback)
    // Without a user sort the rows still come in a stable order (LIMIT / OFFSET paging over heap order can
    // skip or repeat rows): the primary key (an index scan), or ctid on PostgreSQL — which is a full scan plus
    // a sort per page, so only while the table is small enough to be counted exactly anyway.
    const defaultOrder =
      key.keyKind === 'pk'
        ? key.keyColumns.map((c) => quoteIdent(d, c)).join(', ')
        : key.keyKind === 'ctid' && countMode(schema.rowEstimate) === 'exact'
          ? `${tableSql}.ctid`
          : ''
    const order =
      opts.sort.length > 0
        ? ` ORDER BY ${opts.sort.map((s) => `${quoteIdent(d, s.column)} ${s.direction === 'desc' ? 'DESC' : 'ASC'}`).join(', ')}`
        : defaultOrder
          ? ` ORDER BY ${defaultOrder}`
          : ''
    // Built twice from the same pieces: with placeholders (what runs) and with the values written in (what is shown
    // to edit, explain or save).
    const build = (p: Params) =>
      `SELECT ${selectList.join(', ')} FROM ${tableSql}${buildWhere(this.hooks, opts.filters, p, types)}${order} LIMIT ${p.add(opts.limit === 0 ? BROWSE_ALL_MAX : opts.limit)} OFFSET ${p.add(opts.limit === 0 ? 0 : opts.offset)}`
    const params = new Params(d)
    const dataSql = build(params)
    const literalSql = build(new Params(d, true))

    // The count stops at the threshold: a filter matching millions of rows costs one bounded scan, and the page
    // then says "100,000+" instead of the exact figure.
    const countParams = new Params(d)
    const countWhere = buildWhere(this.hooks, opts.filters, countParams, types)
    const countSql = `SELECT COUNT(*) FROM (SELECT 1 FROM ${tableSql}${countWhere} LIMIT ${countParams.add(EXACT_COUNT_MAX_ROWS + 1)}) AS tsmyadmin_count`

    return this.withConn(ns, async (conn) => {
      const profiling = opts.profile ? await this.startProfiling(conn) : false
      const started = performance.now()
      const data = firstResult(await conn.query(dataSql, params.values, DISPLAY))
      const duration = performance.now() - started
      // Read before anything else runs: the profile is of the most recent statement.
      const stages = profiling ? await this.readProfile(conn).catch(() => null) : null
      const statement = {
        sql: dataSql,
        literal: literalSql,
        ...(stages && stages.length > 0 ? { profile: stages } : {}),
        // Bound values go back as cells: a binary filter was turned into a Buffer for the driver.
        params: params.values.map((v) => (v instanceof Uint8Array ? bufferToCell(v) : (v as Cell))),
        durationMs: duration,
      }
      // Large unfiltered tables: COUNT(*) is a full scan on InnoDB / PostgreSQL, so use the catalog estimate
      // that describeTable already fetched (no extra round trip).
      const estimate = opts.filters.length === 0 ? schema.rowEstimate : null
      if (countMode(estimate) === 'estimate') {
        return {
          columns: data.columns,
          rows: data.rows,
          truncated: false,
          total: estimate,
          count: 'estimate',
          keyKind: key.keyKind,
          keyColumns: key.keyColumns,
          foreignKeys: schema.foreignKeys,
          referencedBy: schema.referencedBy,
          statement,
        }
      }
      const count = firstResult(await conn.query(countSql, countParams.values))
      return {
        columns: data.columns,
        rows: data.rows,
        truncated: false,
        ...boundedTotal(count.rows[0]?.[0]),
        keyKind: key.keyKind,
        keyColumns: key.keyColumns,
        foreignKeys: schema.foreignKeys,
        referencedBy: schema.referencedBy,
        statement,
      }
    })
  }

  async buildQuery(ns: Namespace, spec: QueryBuilderSpec): Promise<QueryBuilderResult> {
    if (new Set(spec.tables).size !== spec.tables.length)
      throw new AdapterError('VALIDATION', 'Each table can be listed only once')
    const schemas = new Map<string, TableSchema>()
    // One at a time: the session's pool is small, and structure reads are quick.
    for (const table of spec.tables) schemas.set(table, await this.describeTable(ns, table))
    return querySql(this.hooks, ns, spec, schemas)
  }

  async insertRow(
    ns: Namespace,
    table: string,
    values: RowValues,
    options: { ignore?: boolean } = {}
  ): Promise<{ affectedRows: number }> {
    const { sql, params } = insertStatement(this.dialect, ns, table, values, options.ignore === true)
    return this.withConn(ns, async (conn) => {
      const r = firstResult(await conn.query(sql, params))
      return { affectedRows: r.affectedRows }
    })
  }

  insertPreview(ns: Namespace, table: string, values: RowValues, options: { ignore?: boolean } = {}): InsertPreview {
    const { sql, params } = insertStatement(this.dialect, ns, table, values, options.ignore === true)
    // What the driver would be given, as wire cells: bytes as base64, the rest as they are.
    return {
      sql,
      params: params.map((p) => (Buffer.isBuffer(p) ? { $bin: p.toString('base64') } : (p as Cell))),
    }
  }

  async insertRows(
    ns: Namespace,
    table: string,
    columns: string[],
    rows: Iterable<InputCell[]> | AsyncIterable<InputCell[]>,
    options: InsertRowsOptions = {}
  ): Promise<{ affectedRows: number; warnings?: string[] }> {
    if (columns.length === 0) throw new AdapterError('QUERY_FAILED', 'insertRows requires at least one column')
    const statement = insertRowsSql(this.dialect, ns, table, columns, options)
    const it = Symbol.asyncIterator in rows ? rows[Symbol.asyncIterator]() : rows[Symbol.iterator]()
    const first = await it.next()
    if (first.done) return { affectedRows: 0 }
    // One transaction for the whole batch (all or nothing); rows are consumed as they come, a chunk at a time.
    return this.withTransaction(ns, (conn) =>
      insertRowsOn(conn, {
        dialect: this.dialect,
        statement,
        columns,
        first,
        rest: it,
        toAdapterError: (err) => this.toAdapterError(err),
      })
    )
  }

  async updateRow(ns: Namespace, table: string, key: RowKey, values: RowValues): Promise<{ affectedRows: number }> {
    const d = this.dialect
    const names = Object.keys(values)
    if (names.length === 0) return { affectedRows: 0 }
    const params = new Params(d)
    const set = names
      .map((n) => `${quoteIdent(d, n)} = ${writeValue(this.dialect, params, values[n] ?? null)}`)
      .join(', ')
    const where = buildKeyWhere(this.hooks, key, params, await this.keyColumnTypes(ns, table))
    const limit = key.kind === 'all-columns' && d === 'mysql' ? ' LIMIT 1' : ''
    const sql = `UPDATE ${quoteTable(d, ns, table)} SET ${set}${where}${limit}`
    return this.withTransaction(ns, async (conn) => {
      const r = firstResult(await conn.query(sql, params.values))
      if (r.affectedRows !== 1) {
        throw new AdapterError(
          'KEY_MISMATCH',
          `Expected to update exactly 1 row but matched ${r.affectedRows}; rolled back`
        )
      }
      return { affectedRows: r.affectedRows }
    })
  }

  async countRows(ns: Namespace, table: string): Promise<number> {
    const r = await this.withConn(ns, async (conn) =>
      firstResult(await conn.query(`SELECT COUNT(*) FROM ${quoteTable(this.dialect, ns, table)}`))
    )
    return Number(r.rows[0]?.[0] ?? 0)
  }

  async readCell(ns: Namespace, table: string, key: RowKey, column: string): Promise<Cell> {
    const d = this.dialect
    const schema = await this.describeTable(ns, table)
    const def = schema.columns.find((c) => c.name === column)
    if (!def) throw new AdapterError('NOT_FOUND', `Unknown column: ${column}`)
    const params = new Params(d)
    const where = buildKeyWhere(this.hooks, key, params, await this.keyColumnTypes(ns, table))
    const col = quoteIdent(d, column)
    // PostgreSQL's octet_length takes only text, bytea and bit: any other type is measured by its text form.
    const measured =
      d === 'postgres' && !/^(bytea|bit|text|character|varchar)\b/i.test(def.dataType) ? `${col}::text` : col
    // The size first, so a value too large to hand over is refused before it is read into memory.
    const sql = `SELECT OCTET_LENGTH(${measured}) FROM ${quoteTable(d, ns, table)}${where} LIMIT 2`
    return this.withConn(ns, async (conn) => {
      const sized = firstResult(await conn.query(sql, params.values))
      if (sized.rows.length !== 1)
        throw new AdapterError('KEY_MISMATCH', `Expected exactly 1 row but matched ${sized.rows.length}`)
      if (Number(sized.rows[0]?.[0] ?? 0) > READ_CELL_MAX_BYTES)
        throw new AdapterError('VALIDATION', `The value is larger than ${READ_CELL_MAX_BYTES} bytes`)
      const read = firstResult(
        await conn.query(`SELECT ${col} FROM ${quoteTable(d, ns, table)}${where} LIMIT 2`, params.values, UNCAPPED)
      )
      if (read.rows.length !== 1)
        throw new AdapterError('KEY_MISMATCH', `Expected exactly 1 row but matched ${read.rows.length}`)
      return read.rows[0]?.[0] ?? null
    })
  }

  async deleteRows(ns: Namespace, table: string, keys: RowKey[]): Promise<{ affectedRows: number }> {
    const d = this.dialect
    const types = await this.keyColumnTypes(ns, table)
    return this.withTransaction(ns, async (conn) => {
      let affected = 0
      for (const key of keys) {
        const params = new Params(d)
        const where = buildKeyWhere(this.hooks, key, params, types)
        const limit = key.kind === 'all-columns' && d === 'mysql' ? ' LIMIT 1' : ''
        const r = firstResult(
          await conn.query(`DELETE FROM ${quoteTable(d, ns, table)}${where}${limit}`, params.values)
        )
        if (r.affectedRows !== 1) {
          throw new AdapterError(
            'KEY_MISMATCH',
            `Expected to delete exactly 1 row but matched ${r.affectedRows}; rolled back`
          )
        }
        affected += r.affectedRows
      }
      return { affectedRows: affected }
    })
  }

  /**
   * Full scan of a table for a dump, in batches of `batchSize` rows and with bounded memory. How a scan pages
   * differs by dialect (MySQL: keyset paging or a streamed read; PostgreSQL: a server-side cursor), so each one
   * implements it. An empty table still yields one batch so callers learn the column list.
   */
  abstract iterateRows(
    ns: Namespace,
    table: string,
    opts: { batchSize: number; schema?: TableSchema; utc?: boolean }
  ): AsyncIterable<RowBatch>

  /**
   * The SQL console's runs and their cancellation (see sql-console.ts). Built on first use, because the subclass
   * sets `dialect` after this constructor has run.
   */
  private scriptRunner: ScriptRunner | undefined

  protected get scripts(): ScriptRunner {
    this.scriptRunner ??= new ScriptRunner({
      dialect: this.dialect,
      withConn: (ns, fn, timeoutMs) => this.withConn(ns, fn, timeoutMs),
      forgetSessionState: (conn) => this.forgetSessionState(conn),
      capResultRows: (conn, maxRows) => this.capResultRows(conn, maxRows),
      startProfiling: (conn) => this.startProfiling(conn),
      readProfile: (conn) => this.readProfile(conn),
      backendId: (conn) => this.backendId(conn),
      openCanceller: (ns) => this.openCanceller(ns),
      wrapperOnlyErrors: () => this.wrapperOnlyErrors(),
      toAdapterError: (err) => this.toAdapterError(err),
    })
    return this.scriptRunner
  }

  executeSql(ns: Namespace, script: string, opts: ExecuteOptions): Promise<StatementResult[]> {
    // What it changed must not be answered from a read that began before.
    return this.scripts.execute(ns, script, opts).finally(() => this.structures.forget())
  }

  /** Cancels a registered run. Waits up to `waitMs` for the run to reach the server (pool acquisition). */
  cancelQuery(queryId: string, waitMs = 10_000): Promise<boolean> {
    return this.scripts.cancel(queryId, waitMs)
  }

  /** Maps a driver error to AdapterError. */
  abstract toAdapterError(err: unknown): AdapterError
}
