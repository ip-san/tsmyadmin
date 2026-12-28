import type {
  ColumnMeta,
  DatabaseGrant,
  DatabaseInfo,
  DdlOp,
  DiagnosticKind,
  DiagnosticQuery,
  DiagnosticReport,
  EventDetail,
  EventInfo,
  ExplainResult,
  HypotheticalIndex,
  IndexComment,
  KeyValue,
  KillMode,
  LockWaitReport,
  Namespace,
  ObjectDependency,
  Partitioning,
  ProcessInfo,
  RelationDef,
  ReplicationInfo,
  RoutineDetail,
  RoutineInfo,
  RoutineKind,
  ServerCatalog,
  ServerCatalogKind,
  ServerInfo,
  TableInfo,
  TableSchema,
  TableStats,
  TableUsageReport,
  TriggerDetail,
  TriggerInfo,
  UserInfo,
  UserRef,
} from '@tsmyadmin/shared'
import { isViewKind } from '@tsmyadmin/shared'
import pg, { type FieldDef, type PoolClient, type QueryResult } from 'pg'
import { from as copyFrom } from 'pg-copy-streams'
import { BaseAdapter } from '../base.ts'
import { ACQUIRE_TIMEOUT_MS, type Canceller, type Conn, firstResult, poolBusyError, type RawResult } from '../driver.ts'
import { POOL_SIZE, type ServerSlots, slotsFor } from '../server-slots.ts'
import { cutOnArrival, type QueryOptions, toRows, UNCAPPED } from '../sql/cells.ts'
import { pgIndexCommentSql } from '../sql/ddl-common.ts'
import { explainableStatement, explainResult, measurableStatement, parseJsonCell } from '../sql/explain-statement.ts'
import { hypopgSchema, pgHypotheticalPlan } from '../sql/hypopg.ts'
import { pgLiteral } from '../sql/literal.ts'
import { quoteIdent, quoteTable } from '../sql/quote.ts'
import { pgTransport, tlsError } from '../tls.ts'
import {
  AdapterError,
  type AdapterErrorCode,
  type ConnectionConfig,
  type ExplainOptions,
  type RowBatch,
} from '../types.ts'
import { pgCreateStatements, pgTableCatalog } from './create-statements.ts'
import { pgDdl } from './ddl.ts'
import { parsePgPlan, pgExecutionMs } from './explain.ts'
import { pgExporter } from './export.ts'
import {
  pgDescribeTable,
  pgListForeignKeys,
  pgListIndexComments,
  pgListPartitions,
  pgListSchemas,
  pgListTables,
  pgTableStats,
  pgTableUsage,
} from './introspect.ts'
import { pgPrepareDdl } from './prepare-ddl.ts'
import { pgRoutineDetail, pgTriggerDetail } from './program-detail.ts'
import { pgListDependencies, pgListRoutines, pgListTriggers, pgRoutineDefinition } from './routines.ts'
import {
  pgDiagnostics,
  pgKillProcess,
  pgListProcesses,
  pgListStatus,
  pgListVariables,
  pgLockWaits,
  pgReplicationInfo,
  pgServerCatalog,
  pgServerInfo,
} from './server.ts'
import { pgCanManageAccount, pgListUsers, pgShowGrants, pgUsers } from './users.ts'
import { PG_TYPE_NAMES, pgTypes } from './values.ts'

const AUTH_CODES = new Set(['28P01', '28000'])
/** Socket-level failures reported without a SQLSTATE (e.g. after pg_terminate_backend). */
const CONNECTION_MESSAGES = /terminat|closed|ECONNRESET|not queryable/i
const NOT_FOUND_CODES = new Set(['3D000', '3F000', '42P01', '42703'])
/** insufficient_privilege */
const PERMISSION_CODES = new Set(['42501'])
const CONNECTION_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EHOSTUNREACH',
  '57P01',
  '57P03',
  // too_many_connections: the server has no slot to give (max_connections, or the role's connection limit). A capacity
  // problem on the server's side, not a mistake in the request: CONNECTION_FAILED (502) rather than QUERY_FAILED (400).
  '53300',
])

type ArrayResult = QueryResult<unknown[]>

/** `pg` exposes the transaction status of the last ReadyForQuery through this method. */
interface PgTxStatus {
  getTransactionStatus?(): string | null
}

const SERVER_VERSION_NUM = "SELECT current_setting('server_version_num')"
const EXPLAIN_ESTIMATE = 'EXPLAIN (FORMAT JSON)'
const EXPLAIN_GENERIC = 'EXPLAIN (GENERIC_PLAN, FORMAT JSON)'

/** For a read whose values are cut for display: cut as each one is parsed, not once the whole result is in memory. */
function cutting(options: QueryOptions | undefined): { types?: pg.CustomTypesConfig } {
  if (!options) return {}
  const cut = cutOnArrival(options)
  return {
    types: {
      getTypeParser: (oid, format) => {
        const parse = pgTypes.getTypeParser(oid, format)
        return (text: string) => cut(parse(text))
      },
    },
  }
}

export class PostgresAdapter extends BaseAdapter {
  readonly dialect = 'postgres' as const
  readonly ddl = pgDdl
  readonly exporter = pgExporter
  readonly users = pgUsers
  private readonly pools = new Map<string, pg.Pool>()
  /** search_path each pooled client currently has (skips redundant SET). */
  private readonly currentSchema = new WeakMap<PoolClient, string>()
  private readonly typeNames = new Map<number, string>(Object.entries(PG_TYPE_NAMES).map(([k, v]) => [Number(k), v]))

  private readonly slots: ServerSlots

  constructor(private readonly config: ConnectionConfig) {
    super()
    this.slots = slotsFor(config)
  }

  private defaultDatabase(): string {
    return this.config.database ?? 'postgres'
  }

  private poolFor(database: string): pg.Pool {
    const existing = this.pools.get(database)
    if (existing) return existing
    const pool = new pg.Pool({
      host: this.config.host,
      port: this.config.port,
      user: this.config.user,
      password: this.config.password,
      ...pgTransport(this.config),
      database,
      // Visible in pg_stat_activity: the process list marks the tool's own connections.
      application_name: 'tsmyadmin',
      max: POOL_SIZE,
      idleTimeoutMillis: 60_000,
      connectionTimeoutMillis: 10_000,
      types: pgTypes,
    })
    pool.on('error', () => undefined)
    const closed = new WeakMap<object, () => void>()
    pool.on('connect', (client) => closed.set(client, this.slots.opened()))
    pool.on('remove', (client) => closed.get(client)?.())
    // One pool per browsed database: drop it once its last idle client timed out so a session that walked
    // through many databases does not keep a pool object (and its 'remove' timers) per database forever.
    pool.on('remove', () => {
      if (database === this.defaultDatabase() || this.pools.get(database) !== pool) return
      if (pool.totalCount === 0 && pool.waitingCount === 0) {
        this.pools.delete(database)
        pool.end().catch(() => undefined)
      }
    })
    this.pools.set(database, pool)
    return pool
  }

  private async columnMetas(client: PoolClient, fields: FieldDef[]): Promise<ColumnMeta[]> {
    const unknown = [...new Set(fields.map((f) => f.dataTypeID).filter((oid) => !this.typeNames.has(oid)))]
    if (unknown.length > 0) {
      // Through run() so a failure is an AdapterError and a dead client is marked broken like any other query.
      // NB: run() → toRaw() → columnMetas() recurses; it terminates because this SELECT's own column types
      // (text = 25, name = 19) are in the static PG_TYPE_NAMES table — keep them there. oid::text avoids the
      // int4 wraparound of OIDs ≥ 2^31.
      const res = firstResult(
        await this.run(client, 'SELECT oid::text AS oid, typname FROM pg_type WHERE oid = ANY($1::oid[])', [unknown])
      )
      for (const row of res.rows) this.typeNames.set(Number(row[0]), String(row[1]))
    }
    return fields.map((f) => ({ name: f.name, dataType: this.typeNames.get(f.dataTypeID) ?? `oid:${f.dataTypeID}` }))
  }

  private async toRaw(client: PoolClient, res: ArrayResult, options?: QueryOptions): Promise<RawResult> {
    const hasRows = res.fields.length > 0
    return {
      columns: hasRows ? await this.columnMetas(client, res.fields) : [],
      ...(hasRows ? toRows(res.rows, options) : { rows: [] }),
      affectedRows: res.rowCount ?? 0,
      hasRows,
    }
  }

  /** Clients whose socket died (e.g. pg_terminate_backend); they must be discarded, not returned to the pool. */
  private readonly broken = new WeakSet<PoolClient>()
  private readonly guarded = new WeakSet<PoolClient>()

  private async run(
    client: PoolClient,
    text: string,
    params?: unknown[],
    options?: QueryOptions
  ): Promise<RawResult | RawResult[]> {
    let res: ArrayResult | ArrayResult[]
    // A GRANT by a non-owner "succeeds" with WARNING: no privileges were granted — the caller must see that.
    const notices: string[] = []
    const onNotice = (n: { severity?: string | undefined; message?: string | undefined }) => {
      if (n.message && n.severity !== 'DEBUG' && n.severity !== 'LOG') {
        notices.push(`${n.severity ?? 'NOTICE'}: ${n.message}`)
      }
    }
    client.on('notice', onNotice)
    try {
      res = params
        ? await client.query<unknown[]>({ text, values: params, rowMode: 'array', ...cutting(options) })
        : ((await client.query<unknown[]>({ text, rowMode: 'array', ...cutting(options) })) as
            | ArrayResult
            | ArrayResult[])
    } catch (err) {
      const mapped = this.toAdapterError(err)
      if (mapped.code === 'CONNECTION_FAILED') this.broken.add(client)
      throw mapped
    } finally {
      client.off('notice', onNotice)
    }
    if (Array.isArray(res)) {
      const out: RawResult[] = []
      for (const r of res) out.push(await this.toRaw(client, r, options))
      return out
    }
    const raw = await this.toRaw(client, res, options)
    return notices.length > 0 ? { ...raw, notices } : raw
  }

  protected async acquire(ns: Namespace): Promise<Conn> {
    let client: PoolClient
    const pool = this.poolFor(ns.database)
    const leave = await this.slots.take({ session: this, account: this.config.user }, ACQUIRE_TIMEOUT_MS)
    if (!leave) throw poolBusyError()
    try {
      client = await pool.connect()
    } catch (err) {
      leave()
      // pg-pool emits no 'remove' for a failed connect, so an unreachable database would keep its pool forever.
      if (ns.database !== this.defaultDatabase() && pool.totalCount === 0 && pool.waitingCount === 0) {
        this.pools.delete(ns.database)
        pool.end().catch(() => undefined)
      }
      throw this.toAdapterError(err)
    }
    if (!this.guarded.has(client)) {
      // A terminated backend emits 'error' asynchronously; without a listener Node treats it as unhandled.
      client.on('error', () => this.broken.add(client))
      this.guarded.add(client)
    }
    const release = () => {
      client.release(this.broken.has(client) ? new Error('connection terminated') : this.slots.crowded || undefined)
      leave()
    }
    const schema = ns.schema ?? 'public'
    // SET search_path only when the pooled client is not already on that schema (one round trip per request saved).
    if (this.currentSchema.get(client) !== schema) {
      try {
        await this.run(client, `SET search_path TO ${quoteIdent('postgres', schema)}`)
        this.currentSchema.set(client, schema)
      } catch (err) {
        this.currentSchema.delete(client)
        release()
        throw err
      }
    }
    const forget = () => this.currentSchema.delete(client)
    // DISCARD ALL = RESET ALL + SET SESSION AUTHORIZATION DEFAULT + DEALLOCATE/CLOSE/UNLISTEN + temp tables.
    // It cannot run inside a transaction; executeSql issues ROLLBACK first. run() marks a dead client broken.
    const reset = async () => {
      forget()
      try {
        await this.run(client, 'DISCARD ALL')
      } catch {
        this.broken.add(client)
      }
    }
    return {
      query: (text, params, options) => this.run(client, text, params, options),
      release,
      id: client,
      reset,
      forget,
      discard: () => this.broken.add(client),
      // 'I' idle, 'T' in a transaction, 'E' in one that failed — the failed one still holds work that the
      // rollback below is about to discard, so it counts as open. Tested for the open states rather than
      // against 'I' so a driver that stops reporting it says "nothing open" instead of warning on every run.
      inTransaction: async () => {
        const status = (client as unknown as PgTxStatus).getTransactionStatus?.()
        return status === 'T' || status === 'E'
      },
      copyFrom: (sql, data) => this.copyFrom(client, sql, data),
    }
  }

  /** Streams a COPY block's data (already in memory) to the server; resolves to the number of rows copied. */
  private async copyFrom(client: PoolClient, sql: string, data: string): Promise<number> {
    try {
      const stream = client.query(copyFrom(sql))
      await new Promise<void>((resolve, reject) => {
        stream.on('error', reject)
        stream.on('finish', () => resolve())
        stream.end(data)
      })
      return stream.rowCount ?? 0
    } catch (err) {
      throw this.toAdapterError(err)
    }
  }

  /**
   * Server-side cursor instead of keyset paging: O(N) for every relation (a ctid keyset rescans the heap per
   * batch, and key-less relations would otherwise be read in one unbounded SELECT), memory bounded to one
   * batch, and `ONLY` so an inheritance parent yields its own rows exactly once — pg_dump semantics. Rows are
   * ordered by the primary key when there is one (an index scan; cursors favour fast-start plans).
   */
  override async *iterateRows(
    ns: Namespace,
    table: string,
    opts: { batchSize: number; schema?: TableSchema; utc?: boolean }
  ): AsyncIterable<RowBatch> {
    const schema = opts.schema ?? (await this.describeTable(ns, table))
    const columns = schema.columns.map((c) => quoteIdent('postgres', c.name)).join(', ')
    // A partitioned parent holds no rows itself; every other relation kind accepts ONLY (views included).
    const source = `${schema.partitioned ? '' : 'ONLY '}${quoteTable('postgres', ns, table)}`
    const key = this.resolveRowKey(schema)
    const orderBy =
      key.keyKind === 'pk' ? ` ORDER BY ${key.keyColumns.map((c) => quoteIdent('postgres', c)).join(', ')}` : ''
    const batchSize = Math.max(1, Math.floor(opts.batchSize))
    const { conn, done } = await this.borrow(ns, 0)
    // A consumer that stops early (a cancelled download) resumes the generator with return(): only this finally
    // runs, so the transaction must be closed here or the pooled connection would go back "idle in transaction"
    // with the cursor open and a lock on the table.
    let committed = false
    try {
      await conn.query('BEGIN')
      if (opts.utc) await conn.query("SET LOCAL TIME ZONE 'UTC'")
      await conn.query(`DECLARE tsmyadmin_export NO SCROLL CURSOR FOR SELECT ${columns} FROM ${source}${orderBy}`)
      let first = true
      for (;;) {
        const r = firstResult(await conn.query(`FETCH ${batchSize} FROM tsmyadmin_export`, undefined, UNCAPPED))
        // An empty table still yields one batch so callers learn the column list.
        if (r.rows.length > 0 || first) yield { columns: r.columns, rows: r.rows }
        first = false
        if (r.rows.length < batchSize) break
      }
      await conn.query('CLOSE tsmyadmin_export')
      await conn.query('COMMIT')
      committed = true
    } finally {
      if (!committed) await conn.query('ROLLBACK').catch(() => undefined)
      await done()
    }
  }

  protected async setStatementTimeout(conn: Conn, ms: number): Promise<void> {
    await conn.query(`SET statement_timeout = ${Math.max(0, Math.floor(ms))}`)
  }

  protected async backendId(conn: Conn): Promise<string> {
    const r = firstResult(await conn.query('SELECT pg_backend_pid()'))
    return String(r.rows[0]?.[0] ?? '')
  }

  /** pg_cancel_backend interrupts the statement but keeps the session (pg_terminate_backend would drop it). */
  protected async openCanceller(_ns: Namespace): Promise<Canceller> {
    // A dedicated connection: the pools may be saturated by the very scripts being cancelled, and
    // pg_cancel_backend works from any database.
    const client = new pg.Client({
      host: this.config.host,
      port: this.config.port,
      user: this.config.user,
      password: this.config.password,
      ...pgTransport(this.config),
      database: this.defaultDatabase(),
      connectionTimeoutMillis: 10_000,
    })
    try {
      await client.connect()
    } catch (err) {
      await client.end().catch(() => undefined)
      throw this.toAdapterError(err)
    }
    return {
      cancel: async (id) => {
        try {
          await client.query('SELECT pg_cancel_backend($1::int)', [Number(id)])
        } catch (err) {
          throw this.toAdapterError(err)
        }
      },
      close: () => client.end().catch(() => undefined),
    }
  }

  protected nullSafeEq(): string {
    return 'IS NOT DISTINCT FROM'
  }

  protected fallbackKeyKind(): 'ctid' {
    return 'ctid'
  }

  protected fallbackKeySelect(): string {
    return 'ctid::text AS "ctid"'
  }

  async ping(): Promise<void> {
    try {
      await this.poolFor(this.defaultDatabase()).query('SELECT 1')
    } catch (err) {
      throw this.toAdapterError(err)
    }
  }

  async close(): Promise<void> {
    const pools = [...this.pools.values()]
    this.pools.clear()
    await Promise.all(pools.map((p) => p.end()))
  }

  async listDatabases({ stats = true }: { stats?: boolean } = {}): Promise<DatabaseInfo[]> {
    try {
      // pg_database_size needs CONNECT on the database; others are reported without a size.
      const res = await this.poolFor(this.defaultDatabase()).query<{ datname: string; size: string | null }>(
        `SELECT datname,
                CASE WHEN $1 AND has_database_privilege(datname, 'CONNECT') THEN pg_database_size(datname) END AS size
         FROM pg_database WHERE datistemplate = false ORDER BY datname`,
        [stats]
      )
      return res.rows.map((r) => ({
        name: r.datname,
        sizeBytes: r.size === null ? null : Number(r.size),
        tableCount: null,
        collation: null,
      }))
    } catch (err) {
      throw this.toAdapterError(err)
    }
  }

  listSchemas(database: string): Promise<string[]> {
    return this.withConn({ database }, (conn) => pgListSchemas(conn))
  }

  listTables(ns: Namespace): Promise<TableInfo[]> {
    return this.withConn(ns, (conn) => pgListTables(conn, ns))
  }

  listRoutines(ns: Namespace): Promise<RoutineInfo[]> {
    return this.withConn(ns, (conn) => pgListRoutines(conn, ns))
  }

  routineDefinition(ns: Namespace, name: string, kind: RoutineKind): Promise<string | null> {
    return this.withConn(ns, (conn) => pgRoutineDefinition(conn, ns, name, kind))
  }

  routineDetail(ns: Namespace, name: string, kind: RoutineKind, parameters?: string): Promise<RoutineDetail | null> {
    return this.withConn(ns, (conn) => pgRoutineDetail(conn, ns, name, kind, parameters))
  }

  triggerDetail(ns: Namespace, table: string, name: string): Promise<TriggerDetail | null> {
    return this.withConn(ns, (conn) => pgTriggerDetail(conn, ns, table, name))
  }

  eventDetail(_ns: Namespace, _name: string): Promise<EventDetail | null> {
    // PostgreSQL has no built-in event scheduler.
    return Promise.resolve(null)
  }

  listTriggers(ns: Namespace, table?: string): Promise<TriggerInfo[]> {
    return this.withConn(ns, (conn) => pgListTriggers(conn, ns, table))
  }

  listEvents(_ns: Namespace): Promise<EventInfo[]> {
    // PostgreSQL has no built-in event scheduler.
    return Promise.resolve([])
  }

  listDependencies(ns: Namespace): Promise<ObjectDependency[] | null> {
    return this.withConn(ns, (conn) => pgListDependencies(conn, ns))
  }

  prepareDdl(ns: Namespace, op: DdlOp): Promise<DdlOp> {
    return pgPrepareDdl(this, ns, op)
  }

  listPartitions(ns: Namespace, table: string): Promise<Partitioning> {
    return this.withConn(ns, (conn) => pgListPartitions(conn, ns, table))
  }

  // Privileges are per object in PostgreSQL, and a database copied from a template keeps them.
  async databaseGrants(_database: string): Promise<DatabaseGrant[]> {
    return []
  }

  tableStats(ns: Namespace, table: string): Promise<TableStats> {
    return this.withConn(ns, (conn) => pgTableStats(conn, ns, table))
  }

  describeTable(ns: Namespace, table: string): Promise<TableSchema> {
    const read = () => this.withConn(ns, (conn) => pgDescribeTable(conn, ns, table))
    return this.structures.read(JSON.stringify([ns.database, ns.schema ?? 'public', table]), read)
  }

  listForeignKeys(ns: Namespace): Promise<RelationDef[]> {
    return this.withConn(ns, (conn) => pgListForeignKeys(conn, ns))
  }

  listIndexComments(ns: Namespace): Promise<IndexComment[]> {
    return this.withConn(ns, (conn) => pgListIndexComments(conn, ns))
  }

  tableUsage(ns: Namespace): Promise<TableUsageReport> {
    return this.withConn(ns, (conn) => pgTableUsage(conn, ns))
  }

  /** READ ONLY, which EXPLAIN without ANALYZE keeps to even for an UPDATE: a function the planner folds cannot write. */
  async explainPlan(ns: Namespace, sql: string, opts?: ExplainOptions): Promise<ExplainResult> {
    const statement = explainableStatement(sql, 'postgres')
    return this.withConn(ns, async (conn) => {
      // GENERIC_PLAN is PostgreSQL 16's: an older server would refuse the option with a syntax error.
      if (opts?.generic && Number(firstResult(await conn.query(SERVER_VERSION_NUM)).rows[0]?.[0]) < 160000)
        throw new AdapterError('UNSUPPORTED', 'A plan without values needs PostgreSQL 16 or later')
      const explain = opts?.generic ? EXPLAIN_GENERIC : EXPLAIN_ESTIMATE
      await conn.query('BEGIN READ ONLY')
      try {
        const raw = parseJsonCell(firstResult(await conn.query(`${explain} ${statement}`)).rows[0]?.[0] ?? null)
        // Whether the same plan can be read with indexes assumed (HypoPG in this database).
        // Not knowing (the catalog not readable) leaves it unsaid, rather than failing the estimate.
        const hypopg = await hypopgSchema(conn).then(
          (s) => s !== null,
          () => undefined
        )
        return { ...explainResult(parsePgPlan(raw), raw), ...(hypopg === undefined ? {} : { canAssume: hypopg }) }
      } finally {
        await conn.query('ROLLBACK')
      }
    })
  }

  hypotheticalPlan(ns: Namespace, sql: string, indexes: HypotheticalIndex[]): Promise<ExplainResult> {
    const statement = explainableStatement(sql, 'postgres')
    return this.withConn(ns, (conn) => pgHypotheticalPlan(conn, ns, statement, indexes, parsePgPlan))
  }

  /**
   * READ ONLY, which the statement keeps to as it runs: a function that writes, or nextval(), is refused. A read can
   * still take what a rollback keeps (a session's advisory lock): the session is reset after, as the SQL tab's is.
   */
  async analyzePlan(ns: Namespace, sql: string, timeoutMs: number, queryId?: string): Promise<ExplainResult> {
    const statement = measurableStatement(sql, 'postgres')
    const run = this.scripts.track(ns, queryId)
    try {
      return await this.withConn(
        ns,
        async (conn) => {
          try {
            await conn.query('BEGIN READ ONLY')
            await run.publish(conn)
            const sent = `EXPLAIN (ANALYZE, FORMAT JSON) ${statement}`
            const raw = parseJsonCell(firstResult(await run.send(() => conn.query(sent))).rows[0]?.[0] ?? null)
            return explainResult(parsePgPlan(raw), raw, { ms: pgExecutionMs(raw) })
          } catch (err) {
            throw run.cancelled ? run.stopped() : err
          } finally {
            // Stopped: dropped at once, as a script's run is (its signal may still land on what is sent next). Else
            // ROLLBACK, then DISCARD ALL (advisory locks too); a reset that fails drops the connection.
            if (run.cancelled) conn.discard()
            else {
              await conn.query('ROLLBACK').catch(() => undefined)
              await conn.reset().catch(() => undefined)
            }
            this.forgetSessionState(conn)
            run.release(conn)
          }
        },
        timeoutMs
      )
    } finally {
      run.end()
    }
  }

  get serverNamespace(): Namespace {
    return { database: this.defaultDatabase() }
  }

  private serverNs(): Namespace {
    return this.serverNamespace
  }

  serverInfo(): Promise<ServerInfo> {
    return this.withConn(this.serverNs(), (conn) => pgServerInfo(conn))
  }

  replicationInfo(): Promise<ReplicationInfo> {
    return this.withConn(this.serverNs(), (conn) => pgReplicationInfo(conn))
  }

  diagnostics(kind: DiagnosticKind, query?: DiagnosticQuery): Promise<DiagnosticReport> {
    return this.withConn(this.serverNs(), (conn) => pgDiagnostics(conn, kind, query))
  }

  serverCatalog(kind: ServerCatalogKind): Promise<ServerCatalog> {
    return this.withConn(this.serverNs(), (conn) => pgServerCatalog(conn, kind))
  }

  listVariables(): Promise<KeyValue[]> {
    return this.withConn(this.serverNs(), (conn) => pgListVariables(conn))
  }

  listStatus(): Promise<KeyValue[]> {
    return this.withConn(this.serverNs(), (conn) => pgListStatus(conn))
  }

  listProcesses(): Promise<ProcessInfo[]> {
    return this.withConn(this.serverNs(), (conn) => pgListProcesses(conn))
  }

  killProcess(id: string, mode: KillMode = 'connection'): Promise<void> {
    return this.withConn(this.serverNs(), (conn) => pgKillProcess(conn, id, mode))
  }

  lockWaits(): Promise<LockWaitReport> {
    return this.withConn(this.serverNs(), (conn) => pgLockWaits(conn))
  }

  listUsers(): Promise<UserInfo[]> {
    return this.withConn(this.serverNs(), (conn) => pgListUsers(conn))
  }

  showGrants(user: UserRef, ns?: Namespace): Promise<string[]> {
    // Role attributes are cluster-wide, but schema/table ACLs live in the database being inspected.
    return this.withConn(ns ? { database: ns.database } : this.serverNs(), (conn) => pgShowGrants(conn, user))
  }

  canManageAccount(name: string): Promise<boolean> {
    return this.withConn(this.serverNs(), (conn) => pgCanManageAccount(conn, name))
  }

  /**
   * PostgreSQL has no SHOW CREATE TABLE; the DDL is reconstructed from the catalog (columns, defaults,
   * collations, identity options, PK, indexes, constraints as the server prints them, UNLOGGED, storage
   * parameters, INHERITS, PARTITION BY with the partitions, comments on the table, its columns and its indexes). Not covered: ownership/grants, policies,
   * tablespaces, user-defined types (a domain or composite type is not dumped, so a routine built on one cannot be
   * restored into an empty database).
   */
  showCreateTable(ns: Namespace, table: string, known?: TableSchema): Promise<string[]> {
    return this.withConn(ns, async (conn) => {
      const schema = known ?? (await pgDescribeTable(conn, ns, table))
      if (schema.kind === 'sequence') return this.createSequence(conn, ns, table)
      if (isViewKind(schema.kind)) {
        const t = quoteTable('postgres', ns, table)
        const r = firstResult(
          await conn.query(
            "SELECT pg_get_viewdef(c.oid, true), c.reloptions, obj_description(c.oid, 'pg_class') FROM pg_class c WHERE c.oid = $1::regclass",
            [t]
          )
        )
        const row = r.rows[0]
        const keyword = schema.kind === 'materialized_view' ? 'CREATE MATERIALIZED VIEW' : 'CREATE VIEW'
        // reloptions carry check_option / security_barrier / security_invoker (text[] arrives as its literal).
        const options = String(row?.[1] ?? '')
          .replace(/^\{|\}$/g, '')
          .split(',')
          .map((o) => o.trim())
          .filter((o) => o.length > 0)
        const checkOption = options.find((o) => o.startsWith('check_option='))?.slice('check_option='.length)
        const withOptions = options.filter((o) => /^(security_barrier|security_invoker)=/.test(o))
        const withClause = withOptions.length > 0 ? ` WITH (${withOptions.join(', ')})` : ''
        const check = checkOption ? `\nWITH ${checkOption.toUpperCase()} CHECK OPTION` : ''
        // pg_get_viewdef ends with `;`, which must not sit between the body and the CHECK OPTION clause.
        const body = String(row?.[0] ?? '').replace(/;\s*$/, '')
        const out = [`${keyword} ${t}${withClause} AS\n${body}${check}`]
        const comment = row?.[2]
        if (typeof comment === 'string' && comment.length > 0) {
          out.push(
            `COMMENT ON ${schema.kind === 'materialized_view' ? 'MATERIALIZED VIEW' : 'VIEW'} ${t} IS ${pgLiteral(comment)}`
          )
        }
        // A materialized view's indexes (REFRESH … CONCURRENTLY needs its unique index back), with their comments.
        if (schema.kind === 'materialized_view') {
          const idx = firstResult(
            await conn.query(
              // Not one a failed concurrent build left unusable (as the tables' indexes in the dump).
              `SELECT x.indexdef, x.indexname, obj_description(i.indexrelid, 'pg_class') FROM pg_indexes x
               JOIN pg_index i ON i.indexrelid = format('%I.%I', x.schemaname, x.indexname)::regclass
               WHERE x.schemaname = $1 AND x.tablename = $2 AND i.indisvalid ORDER BY x.indexname`,
              [ns.schema ?? 'public', table]
            )
          )
          for (const r of idx.rows) {
            out.push(String(r[0] ?? ''))
            const comment = typeof r[2] === 'string' ? r[2] : undefined
            out.push(...pgIndexCommentSql(ns, { name: String(r[1] ?? ''), comment }))
          }
        }
        return out
      }
      return pgCreateStatements(ns, schema, await pgTableCatalog(conn, quoteTable('postgres', ns, table)))
    })
  }

  /**
   * A standalone sequence: its definition, then (when a column owns it) the OWNED BY link — which needs the table,
   * so a dump defers it — and its current position as pg_dump's SEQUENCE SET writes it.
   */
  private async createSequence(conn: Conn, ns: Namespace, name: string): Promise<string[]> {
    const t = quoteTable('postgres', ns, name)
    const r = firstResult(
      await conn.query(
        `SELECT format_type(s.seqtypid, NULL), s.seqstart, s.seqincrement, s.seqmin, s.seqmax, s.seqcache, s.seqcycle,
                own.relname, own.attname,
                (SELECT last_value FROM ${t}), (SELECT is_called FROM ${t}), obj_description(s.seqrelid, 'pg_class')
         FROM pg_sequence s
         LEFT JOIN LATERAL (SELECT o.relname, a.attname FROM pg_depend d
                              JOIN pg_class o ON o.oid = d.refobjid
                              JOIN pg_attribute a ON a.attrelid = o.oid AND a.attnum = d.refobjsubid
                            WHERE d.objid = s.seqrelid AND d.classid = 'pg_class'::regclass
                              AND d.refclassid = 'pg_class'::regclass AND d.deptype = 'a' LIMIT 1) own ON true
         WHERE s.seqrelid = $1::regclass`,
        [t]
      )
    )
    const row = r.rows[0]
    if (!row) throw new AdapterError('NOT_FOUND', `Sequence not found: ${name}`)
    const [type, start, inc, min, max, cache] = [row[0], row[1], row[2], row[3], row[4], row[5]].map((v) =>
      String(v ?? '')
    )
    const out = [
      `CREATE SEQUENCE ${t} AS ${type} INCREMENT BY ${inc} MINVALUE ${min} MAXVALUE ${max} START WITH ${start} CACHE ${cache}${row[6] === true ? ' CYCLE' : ''}`,
    ]
    if (typeof row[7] === 'string' && typeof row[8] === 'string') {
      out.push(`ALTER SEQUENCE ${t} OWNED BY ${quoteTable('postgres', ns, row[7])}.${quoteIdent('postgres', row[8])}`)
    }
    if (typeof row[11] === 'string' && row[11].length > 0) out.push(`COMMENT ON SEQUENCE ${t} IS ${pgLiteral(row[11])}`)
    out.push(
      `SELECT pg_catalog.setval(${pgLiteral(t)}, ${String(row[9] ?? '1')}, ${row[10] === true ? 'true' : 'false'})`
    )
    return out
  }

  toAdapterError(err: unknown): AdapterError {
    if (err instanceof AdapterError) return err
    const tls = tlsError(err)
    if (tls) return tls
    const e = err as { code?: unknown; message?: unknown; detail?: unknown; hint?: unknown; position?: unknown }
    // pg-pool's wording when every connection stayed busy (or a new one did not open) for connectionTimeoutMillis.
    if (e.code === undefined && e.message === 'timeout exceeded when trying to connect') return poolBusyError()
    const code = typeof e.code === 'string' ? e.code : 'UNKNOWN'
    const message = typeof e.message === 'string' ? e.message : String(err)
    let kind: AdapterErrorCode = 'QUERY_FAILED'
    if (AUTH_CODES.has(code)) kind = 'AUTH_FAILED'
    else if (CONNECTION_CODES.has(code) || (code === 'UNKNOWN' && CONNECTION_MESSAGES.test(message)))
      kind = 'CONNECTION_FAILED'
    else if (PERMISSION_CODES.has(code)) kind = 'PERMISSION_DENIED'
    else if (NOT_FOUND_CODES.has(code)) kind = 'NOT_FOUND'
    const extra = [e.detail, e.hint].filter((x): x is string => typeof x === 'string' && x.length > 0)
    const detail = extra.length > 0 ? `${message} (${extra.join('; ')})` : message
    const position = Number(e.position)
    return new AdapterError(kind, `${code}: ${message}`, detail, {
      ...(code === 'UNKNOWN' ? {} : { nativeCode: code }),
      ...(Number.isInteger(position) && position > 0 ? { position } : {}),
    })
  }
}
