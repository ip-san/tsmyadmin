import type {
  ApiErrorCode,
  BrowseOptions,
  BrowseResult,
  Cell,
  ColumnMeta,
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
  KillMode,
  LockWaitReport,
  Namespace,
  ObjectDependency,
  Partitioning,
  ProcessInfo,
  QueryBuilderResult,
  QueryBuilderSpec,
  ReferenceCheck,
  RelationDef,
  ReplicationInfo,
  RoutineDetail,
  RoutineInfo,
  RoutineKind,
  RowKey,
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
  UserOp,
  UserRef,
} from '@tsmyadmin/shared'
import type { Statement } from './sql/split.ts'

export interface ConnectionConfig {
  dialect: Dialect
  host: string
  port: number
  user: string
  password: string
  /** Initial database. Required for PostgreSQL (defaults to `user` when omitted). */
  database?: string | undefined
  /** MySQL: the connection's collation (default utf8mb4_unicode_ci); its character set is the part before the first `_`. */
  collation?: string | undefined
  /** Connect over TLS only, with the certificate checked against `ca` (PEM; default: the runtime's CAs) and the host. */
  tls?: { ca?: string } | undefined
  /** MySQL without `tls`: let the driver ask the server for the key the password is encrypted with (default: no). */
  allowPublicKeyRetrieval?: boolean | undefined
  /** Connections in use at once on this server, by every adapter of the process together (see server-slots.ts). */
  maxInUse?: number | undefined
}

export interface ExecuteOptions {
  maxRows: number
  timeoutMs: number
  stopOnError: boolean
  /** When set, the run is registered under this id so cancelQuery(id) can interrupt it from another connection. */
  queryId?: string
  /** Called as each statement finishes (before the next starts); lets callers stream results per statement. */
  onResult?: (result: StatementResult, index: number) => void | Promise<void>
  /** Logged in place of the script text (`<import>`): an uploaded file carries row values, which never reach a log. */
  auditLabel?: string
  /**
   * Called once when the script has finished, with the server's answer to "is a transaction still open?".
   * Each run is autocommitted on its own pooled connection, so anything still open is about to be rolled back.
   */
  onTransactionOpen?: (open: boolean) => void
  /** Time each statement's stages where the server can (MySQL / MariaDB); ignored elsewhere. */
  profile?: boolean
  /**
   * The script already split (a caller that had to split it anyway), possibly as it is being read; `script` is then
   * only the audited text.
   */
  statements?: Iterable<Statement> | AsyncIterable<Statement>
  /** False: results go to `onResult` only and none are returned (a script of a million statements has as many). */
  keepResults?: boolean
}

export type AdapterErrorCode = Extract<
  ApiErrorCode,
  | 'CONNECTION_FAILED'
  | 'AUTH_FAILED'
  | 'DB_TLS_REQUIRED'
  | 'DB_TLS_FAILED'
  | 'NOT_FOUND'
  | 'QUERY_FAILED'
  | 'KEY_MISMATCH'
  | 'UNSUPPORTED'
  | 'PERMISSION_DENIED'
  | 'VALIDATION'
>

export interface AdapterErrorExtra {
  /** Driver / server error code (MySQL ER_*, PostgreSQL SQLSTATE). */
  nativeCode?: string
  /** 1-based character offset in the statement (PostgreSQL). */
  position?: number
  rows?: readonly [number, number]
}

export interface InsertRowsOptions {
  /** PostgreSQL: values for a GENERATED ALWAYS AS IDENTITY column are given (OVERRIDING SYSTEM VALUE). */
  overriding?: boolean
  /** A row whose key exists already: left out (`ignore`) or written over the old one (`replace`). Default: an error. */
  onDuplicate?: 'ignore' | 'replace'
  /** The primary key, which `replace` needs on PostgreSQL. */
  keyColumns?: string[]
}

export class AdapterError extends Error {
  readonly code: AdapterErrorCode
  /** Human-readable server message without the code prefix. */
  readonly detail: string | undefined
  readonly nativeCode: string | undefined
  readonly position: number | undefined
  /** 0-based inclusive range of the input rows a bulk insert failed on (a single row when the server names it). */
  readonly rows: readonly [number, number] | undefined
  constructor(code: AdapterErrorCode, message: string, detail?: string, extra: AdapterErrorExtra = {}) {
    super(message)
    this.name = 'AdapterError'
    this.code = code
    this.detail = detail
    this.nativeCode = extra.nativeCode
    this.position = extra.position
    this.rows = extra.rows
  }
}

/** Builds dialect-specific DDL. Returns SQL strings only; execution goes through executeSql after user preview. */
export interface DdlBuilder {
  build(ns: Namespace, op: DdlOp): string[]
}

/** One account-management statement: `sql` is executed, `display` (passwords masked) is what the user sees. */
export interface UserStatement {
  sql: string
  display: string
}

/** Builds account-management SQL. */
export interface UserSqlBuilder {
  build(op: UserOp): UserStatement[]
  /** Namespace the statements must run in (PostgreSQL GRANTs are per database). */
  namespace(op: UserOp, serverNamespace: Namespace): Namespace
}

export interface RowBatch {
  columns: ColumnMeta[]
  rows: Cell[][]
}

export type DropTarget =
  | { kind: 'table' | 'view' | 'materialized_view' | 'sequence'; name: string }
  | { kind: 'routine'; name: string; statements: string[] }

/** One program object for the dump with the session settings it must be created under. */
export interface ProgramStatement {
  sql: string
  sqlMode?: string | null
  timeZone?: string | null
}

/** How a table's rows are written into a dump. */
export interface InsertOptions {
  /** PostgreSQL identity ALWAYS columns need OVERRIDING SYSTEM VALUE. */
  overriding?: boolean
  /** `insert` (default), `replace` (MySQL REPLACE; PostgreSQL ON CONFLICT … DO UPDATE) or `update` (by primary key). */
  kind?: 'insert' | 'replace' | 'update'
  /** INSERT IGNORE (MySQL) / ON CONFLICT DO NOTHING (PostgreSQL). */
  ignore?: boolean
  /** Name the columns in every INSERT (default true). False writes VALUES in table order. */
  columnNames?: boolean
  /** Several rows to an INSERT (default true); false writes one statement per row. */
  extended?: boolean
  /** With `extended`: the most bytes of one statement (a row that is longer alone still goes out alone). */
  maxQuery?: number
  /** The primary key, for `update` and `replace`. */
  keyColumns?: string[]
}

/** Renders dialect-specific SQL for dumps (INSERT statements with properly escaped literals). */
export interface SqlExporter {
  /**
   * Statements emitted once at the top / bottom of a SQL dump so it restores the way it was written
   * (MySQL: save + neutralise sql_mode so backslash escapes stay valid, disable FK checks during load).
   */
  preamble(ns: Namespace): string[]
  postamble(): string[]
  /** `DROP TABLE|VIEW IF EXISTS` statement (no trailing semicolon) for a dump that restores over existing objects. */
  dropIfExists(ns: Namespace, object: Pick<TableSchema, 'name' | 'kind'>): string
  /**
   * DROP … IF EXISTS for everything a dump recreates, in the order given (dependents first), without CASCADE:
   * an object outside the dump that depends on one inside it stops the restore instead of vanishing silently
   * (pg_dump --clean behaves the same). Tables are dropped in one statement so foreign keys among them do not
   * matter; a routine's overloads are identified from their CREATE statements. PostgreSQL only (MySQL restores
   * with FOREIGN_KEY_CHECKS off and drops each object in place).
   */
  dropAll(ns: Namespace, objects: DropTarget[]): string[]
  /**
   * One multi-row INSERT for `rows` (empty string when rows is empty). Includes the trailing semicolon.
   * `overriding` (PostgreSQL) adds OVERRIDING SYSTEM VALUE so GENERATED ALWAYS AS IDENTITY values are kept.
   */
  insert(ns: Namespace, table: string, columns: string[], rows: Cell[][], options?: InsertOptions): string
  /** Statements to run after a table's data (PostgreSQL: advance identity/serial sequences past the loaded ids). */
  afterData(ns: Namespace, schema: TableSchema): string[]
  /** SQL literal for a wire cell. */
  literal(cell: Cell): string
  /**
   * DROP + CREATE for a routine / trigger / event (no trailing terminator). `definition` is the server's own
   * CREATE text for routines, the trigger body (MySQL) or full CREATE TRIGGER (PostgreSQL); `stripDefiner`
   * removes MySQL `DEFINER=` clauses so the dump restores under another account.
   */
  routine(ns: Namespace, kind: RoutineKind, name: string, definition: string, stripDefiner: boolean): ProgramStatement
  trigger(ns: Namespace, trigger: TriggerInfo, stripDefiner: boolean): ProgramStatement
  event(ns: Namespace, event: EventInfo, stripDefiner: boolean): ProgramStatement
  /**
   * Wraps program statements for the dump: a DELIMITER block on MySQL (bodies contain `;`) with each program's
   * sql_mode / time zone set around it (MySQL stores the creating session's mode into the program), `;` on
   * PostgreSQL.
   */
  programBlock(statements: ProgramStatement[]): string
  /** The header `DEFINER=` clause removed from a CREATE VIEW / routine statement (MySQL); identity elsewhere. */
  withoutDefiner(sql: string): string
}

/** How a plan is estimated (`explainPlan`). */
export interface ExplainOptions {
  /** Planned for any value of the statement's `$1`, `$2`… (PostgreSQL 16 and later). */
  generic?: boolean
}

export interface DatabaseAdapter {
  readonly dialect: Dialect
  ping(): Promise<void>
  close(): Promise<void>
  /** `stats: false` skips the size and table-count aggregates (they read the whole catalog); those fields are then null. */
  listDatabases(options?: { stats?: boolean }): Promise<DatabaseInfo[]>
  /** PostgreSQL schemas inside `database`; MySQL returns []. */
  listSchemas(database: string): Promise<string[]>
  listTables(ns: Namespace): Promise<TableInfo[]>
  describeTable(ns: Namespace, table: string): Promise<TableSchema>
  /** Database-level privileges accounts hold on a database (MySQL; none on PostgreSQL, whose grants are per object). */
  databaseGrants(database: string): Promise<DatabaseGrant[]>
  /** The exact number of rows (COUNT(*)), for a table whose listed count is the catalog's estimate. */
  countRows(ns: Namespace, table: string): Promise<number>
  /** Space used and row statistics from the catalog (sizes are null for a view). */
  tableStats(ns: Namespace, table: string): Promise<TableStats>
  /** How a table is partitioned and its partitions; `method` null for a table that is not. */
  listPartitions(ns: Namespace, table: string): Promise<Partitioning>
  /** Stored procedures and functions in the namespace (metadata only; see routineDefinition). */
  listRoutines(ns: Namespace): Promise<RoutineInfo[]>
  /** CREATE statement of one routine; null when the account may not read it, NOT_FOUND when it does not exist. */
  routineDefinition(ns: Namespace, name: string, kind: RoutineKind): Promise<string | null>
  /**
   * One routine as the create form takes it, to edit it. `parameters` (as the list prints them) picks an overload
   * (PostgreSQL). null for what the form cannot say, or when the account may not read the definition.
   */
  routineDetail(ns: Namespace, name: string, kind: RoutineKind, parameters?: string): Promise<RoutineDetail | null>
  /** One trigger as the create form takes it (null: edit it in the SQL tab). */
  triggerDetail(ns: Namespace, table: string, name: string): Promise<TriggerDetail | null>
  /** One event as the create form takes it (MySQL; PostgreSQL has none, so null). */
  eventDetail(ns: Namespace, name: string): Promise<EventDetail | null>
  /** Triggers in the namespace, optionally only for one table. */
  listTriggers(ns: Namespace, table?: string): Promise<TriggerInfo[]>
  /** Scheduled events (MySQL). PostgreSQL returns []. */
  listEvents(ns: Namespace): Promise<EventInfo[]>
  /**
   * Which views / routines of the namespace depend on which objects, from the catalog (PostgreSQL pg_depend,
   * MySQL 8 VIEW_TABLE_USAGE / VIEW_ROUTINE_USAGE); null when the server keeps no such catalog (MariaDB).
   */
  listDependencies(ns: Namespace): Promise<ObjectDependency[] | null>
  browseRows(ns: Namespace, table: string, opts: BrowseOptions): Promise<BrowseResult>
  /** Rows containing `term` in any searchable column (case-insensitive), for the database-wide search. */
  searchTable(ns: Namespace, table: string, term: string, options?: SearchOptions): Promise<TableSearchResult>
  /**
   * An op with what only the server can say filled in, before `ddl.build` writes its SQL (the builders are pure): the
   * insertable columns of a copy, the tables of a collation change, what moves in a whole-database rename or copy.
   * Throws `VALIDATION` / `NOT_FOUND` for an op that will not be built. Reads only; ops that need nothing come back as given.
   */
  prepareDdl(ns: Namespace, op: DdlOp): Promise<DdlOp>
  /** Per foreign key of the table, the rows that name a parent which is not there (the constraint may be unenforced, or disabled). */
  checkReferences(ns: Namespace, table: string): Promise<ReferenceCheck[]>
  /** How each table and index of the namespace has been read, by the server's own counters. Reads only. */
  tableUsage(ns: Namespace): Promise<TableUsageReport>
  /**
   * What deleting the rows `keys` name would reach through the foreign keys of this namespace that refer to them
   * (ON DELETE), counted depth by depth without deleting anything. Reads only.
   */
  deleteImpact(ns: Namespace, table: string, keys: RowKey[]): Promise<DeleteImpact>
  /** The distinct values of one column with their counts, most frequent first (at most `DISTINCT_VALUES_LIMIT`). */
  distinctValues(ns: Namespace, table: string, column: string): Promise<DistinctValues>
  /** How many NULLs and distinct values each column holds, in a sample of the table's first rows. Reads only. */
  columnProfile(ns: Namespace, table: string): Promise<ColumnProfile>
  /**
   * A SELECT over the given tables for the SQL tab, joined along the foreign keys between them. Only reads
   * structure; refuses tables that no foreign key connects to the rest.
   */
  buildQuery(ns: Namespace, spec: QueryBuilderSpec): Promise<QueryBuilderResult>
  /** Every foreign key held by a table of the namespace, ordered by table and constraint name (the designer). */
  listForeignKeys(ns: Namespace): Promise<RelationDef[]>
  /**
   * Every index of the namespace's tables that has a comment, ordered by table and index name, in one catalog query.
   * Usable indexes only (PostgreSQL: one a failed concurrent build left is not listed). Reads only.
   */
  listIndexComments(ns: Namespace): Promise<IndexComment[]>
  insertRow(
    ns: Namespace,
    table: string,
    values: RowValues,
    options?: { ignore?: boolean }
  ): Promise<{ affectedRows: number }>
  /** The INSERT that insertRow would run (values apart, as they are bound), without running it. */
  insertPreview(ns: Namespace, table: string, values: RowValues, options?: { ignore?: boolean }): InsertPreview
  /**
   * Bulk insert (imports): parameterised multi-row INSERTs in one transaction (all or nothing); `rows` may be lazy, so a large file is not held as rows.
   * A failure names the 0-based row(s) of `rows` it came from (`AdapterError.rows`).
   */
  insertRows(
    ns: Namespace,
    table: string,
    columns: string[],
    rows: Iterable<InputCell[]> | AsyncIterable<InputCell[]>,
    options?: InsertRowsOptions
  ): Promise<{ affectedRows: number; warnings?: string[] }>
  updateRow(ns: Namespace, table: string, key: RowKey, values: RowValues): Promise<{ affectedRows: number }>
  /**
   * One value of one row, whole (browse pages cut binary values at 64 KB and long texts too): a BLOB to download.
   * For binary and text columns. Refuses a value over READ_CELL_MAX_BYTES, and a key that matches other than one row.
   */
  readCell(ns: Namespace, table: string, key: RowKey, column: string): Promise<Cell>
  deleteRows(ns: Namespace, table: string, keys: RowKey[]): Promise<{ affectedRows: number }>
  executeSql(ns: Namespace, sql: string, opts: ExecuteOptions): Promise<StatementResult[]>
  /**
   * The plan the server would follow for one statement, read into the tree both servers share. Estimated only (never
   * ANALYZE), in a transaction that is rolled back. Refuses (`VALIDATION`) more than one statement, or one EXPLAIN
   * does not take. `generic`: the statement has `$1`, `$2`… with no values, and the plan is made for any value
   * (PostgreSQL 16 and later, `EXPLAIN (GENERIC_PLAN)`); `UNSUPPORTED` where the server cannot.
   */
  explainPlan(ns: Namespace, sql: string, opts?: ExplainOptions): Promise<ExplainResult>
  /**
   * The estimated plan of one statement as if these indexes were built, without building them (PostgreSQL with the
   * HypoPG extension installed in the database; `canAssume` on an estimate says so). The plan names an index assumed by
   * the name given, and `assumed` lists those it reads through. Nothing is left on the connection. `UNSUPPORTED`
   * where the server cannot (MySQL, or no HypoPG); `VALIDATION` as explainPlan.
   */
  hypotheticalPlan(ns: Namespace, sql: string, indexes: HypotheticalIndex[]): Promise<ExplainResult>
  /**
   * The plan of one statement, measured by running it (`EXPLAIN ANALYZE`): each step says the rows it gave and the
   * time it took (`actual`), and the result the time of the whole run (`measured`). Only a plain read is run
   * (`VALIDATION` otherwise: a write's sequence, trigger or lock would outlive the rollback), in a read-only
   * transaction that is rolled back, stopped after `timeoutMs`. Needs MySQL 8.3+ (`UNSUPPORTED` before), any
   * MariaDB or PostgreSQL. With `queryId`, `cancelQuery(queryId)` stops it as it stops a script's run (it then fails).
   */
  analyzePlan(ns: Namespace, sql: string, timeoutMs: number, queryId?: string): Promise<ExplainResult>
  /** Interrupts a running executeSql (or analyzePlan) registered with `queryId`. Resolves false when nothing is running under that id. */
  cancelQuery(queryId: string): Promise<boolean>
  /**
   * DDL statements that recreate the table (MySQL: SHOW CREATE TABLE; PostgreSQL: reconstructed from the catalog).
   * Pass an already-fetched `schema` to avoid a second catalog round trip.
   */
  showCreateTable(ns: Namespace, table: string, schema?: TableSchema): Promise<string[]>
  /**
   * Reads every row in stable order, `batchSize` rows at a time (for exports). An empty table yields one
   * batch with `columns` and no rows, so callers always learn the column list.
   */
  iterateRows(
    ns: Namespace,
    table: string,
    opts: { batchSize: number; schema?: TableSchema; utc?: boolean }
  ): AsyncIterable<RowBatch>
  /** Namespace that any account can use for server-level statements (MySQL: information_schema; PostgreSQL: the login database). */
  readonly serverNamespace: Namespace
  serverInfo(): Promise<ServerInfo>
  /** Configuration variables (SHOW GLOBAL VARIABLES / pg_settings). */
  listVariables(): Promise<KeyValue[]>
  /** Collations, engines (PostgreSQL: access methods) or plugins (PostgreSQL: extensions), as a table to show. */
  serverCatalog(kind: ServerCatalogKind): Promise<ServerCatalog>
  /** Replication role and state, and the binary logs / WAL segments; each part null where it cannot be read. */
  replicationInfo(): Promise<ReplicationInfo>
  /** Logged statements, engine status and binary log events (see DiagnosticKind); never throws for a missing feature. */
  diagnostics(kind: DiagnosticKind, query?: DiagnosticQuery): Promise<DiagnosticReport>
  /** Runtime counters (SHOW GLOBAL STATUS / pg_stat_*). */
  listStatus(): Promise<KeyValue[]>
  listProcesses(): Promise<ProcessInfo[]>
  /**
   * Stops a server-side process (KILL / pg_terminate_backend; `id` must be numeric): `query` cancels its running
   * statement, `connection` closes it outright.
   */
  killProcess(id: string, mode?: KillMode): Promise<void>
  /**
   * Sessions waiting for a lock and the session holding it (MySQL 8 performance_schema.data_lock_waits, MariaDB
   * INNODB_LOCK_WAITS, PostgreSQL pg_blocking_pids), with the connection count against max_connections. Lock tables
   * the account may not read, or the server lacks, are a `status`, not an error.
   */
  lockWaits(): Promise<LockWaitReport>
  /** Login accounts (MySQL mysql.user, PostgreSQL pg_roles). Requires read privileges on the catalog. */
  listUsers(): Promise<UserInfo[]>
  /**
   * Effective grants as SQL statements (MySQL SHOW GRANTS; PostgreSQL reconstructed from the catalog).
   * PostgreSQL privileges are per database: `ns` selects which database's schema/table ACLs are listed
   * (default: the login database). MySQL grants are global and ignore `ns`.
   */
  showGrants(user: UserRef, ns?: Namespace): Promise<string[]>
  /**
   * Whether the account this connection logged in as could change the password of the login `name` — the test
   * for taking a decision about that account's sign-in (resetting its second factor) that the database would let
   * it take anyway. MySQL: global CREATE USER, and SYSTEM_USER where the server has it (without it, accounts that
   * hold it cannot be altered). PostgreSQL: superuser, or CREATEROLE over a non-superuser role (from 16 on, only
   * one it has ADMIN OPTION on). Fails closed: anything it cannot establish is `false`.
   */
  canManageAccount(name: string): Promise<boolean>
  readonly ddl: DdlBuilder
  readonly exporter: SqlExporter
  readonly users: UserSqlBuilder
}

export type { Cell }

type AdapterMethodName = {
  [K in keyof DatabaseAdapter]: DatabaseAdapter[K] extends (...args: never[]) => unknown ? K : never
}[keyof DatabaseAdapter]

/**
 * Names of every DatabaseAdapter method. Used by spec-consistency tests to detect untested methods and by the
 * audit wrapper to classify calls. The `Record<AdapterMethodName, true>` check makes a method added to the
 * interface but missing here a compile error (a bare `satisfies` on the array would only reject unknown names).
 */
export const ADAPTER_METHOD_NAMES = [
  'ping',
  'close',
  'listDatabases',
  'listSchemas',
  'listTables',
  'describeTable',
  'tableStats',
  'countRows',
  'databaseGrants',
  'listPartitions',
  'listRoutines',
  'routineDefinition',
  'routineDetail',
  'triggerDetail',
  'eventDetail',
  'listTriggers',
  'listEvents',
  'listDependencies',
  'browseRows',
  'searchTable',
  'distinctValues',
  'columnProfile',
  'checkReferences',
  'tableUsage',
  'deleteImpact',
  'prepareDdl',
  'buildQuery',
  'listForeignKeys',
  'listIndexComments',
  'insertRow',
  'insertPreview',
  'insertRows',
  'updateRow',
  'readCell',
  'deleteRows',
  'executeSql',
  'explainPlan',
  'hypotheticalPlan',
  'analyzePlan',
  'cancelQuery',
  'showCreateTable',
  'iterateRows',
  'listUsers',
  'canManageAccount',
  'showGrants',
  'serverInfo',
  'listVariables',
  'serverCatalog',
  'replicationInfo',
  'diagnostics',
  'listStatus',
  'listProcesses',
  'killProcess',
  'lockWaits',
] as const satisfies readonly AdapterMethodName[]

const _exhaustive: Record<AdapterMethodName, true> = Object.fromEntries(
  ADAPTER_METHOD_NAMES.map((n) => [n, true])
) as Record<(typeof ADAPTER_METHOD_NAMES)[number], true>
void _exhaustive
