import { type ColumnSpec, type DdlOp, type Namespace, stripTrailingSemicolons } from '@tsmyadmin/shared'
import {
  addForeignKeySql,
  columnKeySql,
  createIndexSql,
  dropOrder,
  moveRepeatingGroupSql,
  mysqlAddIndexClause,
  splitTableSql,
} from '../sql/ddl-common.ts'
import { mysqlLiteral } from '../sql/literal.ts'
import { quoteIdent, quoteTable } from '../sql/quote.ts'
import { AdapterError, type DdlBuilder } from '../types.ts'

const id = (s: string) => quoteIdent('mysql', s)

/** CREATE DATABASE, keeping the source's default collation (a schema-validated identifier, so safe unquoted). */
function createDatabaseSql(name: string, collation: string | undefined): string {
  return collation ? `CREATE DATABASE ${id(name)} COLLATE ${collation}` : `CREATE DATABASE ${id(name)}`
}

type Op<K extends DdlOp['op']> = Extract<DdlOp, { op: K }>
/** One builder per operation: a missing one does not compile. */
type Builders = { [K in DdlOp['op']]: (ns: Namespace, op: Op<K>) => string[] }

const tableOf = (ns: Namespace, name: string) => quoteTable('mysql', ns, name)
/**
 * A builder for an operation on one table. The table's name is quoted before anything else, so a name that cannot
 * be quoted is what is reported, whatever else is wrong with the operation.
 */
const onTable =
  <O extends { table: string }>(build: (t: string, op: O, ns: Namespace) => string[]) =>
  (ns: Namespace, op: O): string[] =>
    build(tableOf(ns, op.table), op, ns)

/** `DEFINER = 'user'@'host'` (both parts quoted as literals). */
const definerClause = (d: { user: string; host: string } | undefined) =>
  d ? `DEFINER = ${mysqlLiteral(d.user)}@${mysqlLiteral(d.host)} ` : ''

const routineWord = (kind: 'function' | 'procedure') => (kind === 'function' ? 'FUNCTION' : 'PROCEDURE')
const objectWord = (kind: string | undefined) =>
  kind === 'table' ? 'TABLE' : kind === 'sequence' ? 'SEQUENCE' : 'VIEW'
/** A MySQL collation name begins with its character set: utf8mb4_0900_ai_ci → utf8mb4. */
const charsetOf = (collation: string) => (collation === 'binary' ? 'binary' : (collation.split('_')[0] ?? collation))
const noVacuum = () => new AdapterError('UNSUPPORTED', 'MySQL has no VACUUM; use OPTIMIZE TABLE')

function createRoutineSql(ns: Namespace, op: Op<'createRoutine'>): string {
  const params = op.params.map((p) => {
    // MySQL functions take IN parameters only, and do not spell the mode out.
    if (op.kind === 'function' && p.mode !== 'IN') {
      throw new AdapterError('UNSUPPORTED', 'MySQL functions take IN parameters only')
    }
    return `${op.kind === 'procedure' ? `${p.mode} ` : ''}${id(p.name)} ${p.type}`
  })
  const head = `CREATE ${definerClause(op.definer)}${routineWord(op.kind)} ${tableOf(ns, op.name)}(${params.join(', ')})`
  if (op.kind === 'function' && !op.returns) throw new AdapterError('UNSUPPORTED', 'A function needs a return type')
  const traits = [
    ...(op.kind === 'function' ? [`RETURNS ${op.returns}`] : []),
    ...(op.comment ? [`COMMENT ${mysqlLiteral(op.comment)}`] : []),
    op.deterministic ? 'DETERMINISTIC' : 'NOT DETERMINISTIC',
    ...(op.dataAccess ? [op.dataAccess] : []),
    ...(op.sqlSecurity ? [`SQL SECURITY ${op.sqlSecurity}`] : []),
  ]
  // The code is the statement's last part: a trailing `;` would end the statement early (the body of a
  // BEGIN … END block keeps its own).
  return `${head} ${traits.join(' ')} ${stripTrailingSemicolons(op.body)}`
}

/** Where an added or changed column goes: first, after a column, or where it is. */
function position(op: { first?: boolean | undefined; after?: string | undefined }): string {
  return op.first ? ' FIRST' : op.after ? ` AFTER ${id(op.after)}` : ''
}

/** What ends every column definition: its comment and its check. */
function columnTail(c: ColumnSpec): string[] {
  return [
    ...(c.comment !== null ? [`COMMENT ${mysqlLiteral(c.comment)}`] : []),
    // Carried verbatim from the catalog (the form cannot compose one) and shown in the preview before it runs.
    ...(c.check ? [`CHECK (${c.check})`] : []),
  ]
}

/**
 * A column the server computes: it takes no default, AUTO_INCREMENT or ON UPDATE. The expression is code, shown in
 * the preview before it runs.
 */
function generatedParts(c: ColumnSpec, generated: NonNullable<ColumnSpec['generated']>): string[] {
  return [
    `GENERATED ALWAYS AS (${generated.expression}) ${generated.stored ? 'STORED' : 'VIRTUAL'}`,
    // Nullable is the default; MariaDB's grammar has no NULL / NOT NULL for a generated column at all.
    ...(c.nullable ? [] : ['NOT NULL']),
  ]
}

function storedParts(c: ColumnSpec): string[] {
  const parts = [c.nullable ? 'NULL' : 'NOT NULL']
  if (c.default)
    parts.push(
      `DEFAULT ${c.default.kind === 'literal' ? mysqlLiteral(c.default.value) : defaultExpression(c.default.sql)}`
    )
  if (c.onUpdate) parts.push(`ON UPDATE ${c.onUpdate}`)
  if (c.autoIncrement) parts.push('AUTO_INCREMENT')
  return parts
}

function columnDef(c: ColumnSpec): string {
  // MODIFY COLUMN replaces the whole definition, so anything omitted here is dropped from the column. The
  // collation and ON UPDATE clauses are schema-validated patterns, hence safe to render unquoted.
  return [
    id(c.name),
    c.dataType,
    ...(c.collation ? [`COLLATE ${c.collation}`] : []),
    ...(c.generated ? generatedParts(c, c.generated) : storedParts(c)),
    ...columnTail(c),
  ].join(' ')
}

/** A column redefined in an ALTER TABLE: MODIFY keeps its name, CHANGE gives it another. */
const redefine = (name: string, column: ColumnSpec) =>
  name === column.name ? `MODIFY COLUMN ${columnDef(column)}` : `CHANGE COLUMN ${id(name)} ${columnDef(column)}`

/**
 * MySQL accepts a bare expression default only for `CURRENT_TIMESTAMP`; everything else (`uuid()`, `(a + b)`)
 * must be parenthesised — and that is how `information_schema` prints it back, so an already-wrapped
 * expression is left alone.
 */
function defaultExpression(sql: string): string {
  const s = sql.trim()
  if (/^CURRENT_TIMESTAMP(\(\d?\))?$/i.test(s) || s.startsWith('(')) return s
  // A binary / bit default is not an expression to the server: parentheses would be a syntax error.
  if (/^(?:0x[0-9A-Fa-f]*|[xX]'[0-9A-Fa-f]*'|[bB]'[01]*')$/.test(s)) return s
  return `(${s})`
}

/** A partition's bound as addPartition takes it, from PARTITIONS.PARTITION_DESCRIPTION ('100', 'MAXVALUE', '1,2'). */
export function mysqlPartitionBound(method: string, description: string | null): string {
  if (description === null) return ''
  if (method.startsWith('RANGE'))
    return description === 'MAXVALUE' ? 'VALUES LESS THAN MAXVALUE' : `VALUES LESS THAN (${description})`
  return method.startsWith('LIST') ? `VALUES IN (${description})` : ''
}

type CopyDatabase = Op<'copyDatabase'>
type CopiedTable = NonNullable<CopyDatabase['tables']>[number]

/** One table of a copied database: its structure, then its rows. */
function copiedTableSql(op: CopyDatabase, t: CopiedTable, structure: boolean): string[] {
  const source = tableOf({ database: op.name }, t.name)
  const target = tableOf({ database: op.newName }, t.name)
  const out: string[] = []
  // LIKE keeps indexes, keys and AUTO_INCREMENT; foreign keys are not copied (as in copyTable).
  if (structure) out.push(`CREATE TABLE ${target} LIKE ${source}`)
  if (op.withData && t.columns.length > 0) {
    const cols = t.columns.map((c) => quoteIdent('mysql', c)).join(', ')
    out.push(`INSERT INTO ${target} (${cols}) SELECT ${cols} FROM ${source}`)
  }
  return out
}

/** A key that pointed into the source database points at the copy's own table instead. */
function copiedForeignKeysSql(op: CopyDatabase, t: CopiedTable): string[] {
  return (t.foreignKeys ?? []).map((fk) =>
    addForeignKeySql(
      'mysql',
      { database: op.newName },
      {
        op: 'addForeignKey',
        table: t.name,
        ...fk,
        refDatabase: !fk.refDatabase || fk.refDatabase === op.name ? op.newName : fk.refDatabase,
      }
    )
  )
}

function copiedGrantsSql(op: CopyDatabase): string[] {
  return (op.grants ?? []).flatMap((g) => {
    const privs = g.privileges.filter((p) => /^[A-Z][A-Z ]*$/.test(p) && p !== 'GRANT OPTION')
    if (privs.length === 0) return []
    const to = `${mysqlLiteral(g.user)}@${mysqlLiteral(g.host)}`
    return [`GRANT ${privs.join(', ')} ON ${id(op.newName)}.* TO ${to}${g.grantable ? ' WITH GRANT OPTION' : ''}`]
  })
}

/** A copy of a database, table by table: the structure, the rows, then what depends on both. */
function copyDatabaseSql(op: CopyDatabase): string[] {
  const tables = op.tables
  if (!tables) throw new AdapterError('VALIDATION', 'copyDatabase needs the list of tables to copy')
  const structure = op.structure !== false
  if (!structure && !op.withData)
    throw new AdapterError('VALIDATION', 'Copying neither the structure nor the rows copies nothing')
  const counted = op.autoIncrement ? tables.filter((t) => t.autoIncrement) : []
  return [
    ...(structure ? [createDatabaseSql(op.newName, op.collation)] : []),
    ...tables.flatMap((t) => copiedTableSql(op, t, structure)),
    // After the rows, which would set the counter from their maximum: the source's own next value wins.
    ...counted.map(
      (t) => `ALTER TABLE ${tableOf({ database: op.newName }, t.name)} AUTO_INCREMENT = ${t.autoIncrement}`
    ),
    ...(op.foreignKeys && structure ? tables.flatMap((t) => copiedForeignKeysSql(op, t)) : []),
    ...(op.privileges && structure ? copiedGrantsSql(op) : []),
  ]
}

function copyTableSql(t: string, op: Op<'copyTable'>, ns: Namespace): string[] {
  const into = { database: op.toDatabase ?? ns.database }
  // Without another database or another name there is nothing to copy into: the server would refuse it later.
  if (op.newName === op.table && into.database === ns.database)
    throw new AdapterError('VALIDATION', 'A table cannot be copied onto itself')
  const target = tableOf(into, op.newName)
  // Rows only go into a table that is there: dropping it first would leave nothing to insert into.
  if (op.dropExisting && op.structure === false)
    throw new AdapterError('VALIDATION', 'A data-only copy cannot drop the table it copies into')
  const out = op.dropExisting ? [`DROP TABLE IF EXISTS ${target}`] : []
  // LIKE keeps indexes, keys and AUTO_INCREMENT; foreign keys are added after, when asked for.
  if (op.structure !== false) out.push(`CREATE TABLE ${target} LIKE ${t}`)
  if (op.withData) out.push(copyRowsSql(target, t, op.columns))
  // The keys still point where the source's do, even when the copy is in another database.
  for (const fk of op.foreignKeys ?? [])
    out.push(
      addForeignKeySql('mysql', into, {
        op: 'addForeignKey',
        table: op.newName,
        ...fk,
        refDatabase: fk.refDatabase ?? ns.database,
      })
    )
  return out
}

/** Generated columns cannot be inserted, so the caller lists the copyable columns. */
function copyRowsSql(target: string, source: string, columns: string[] | undefined): string {
  const cols = columns?.map((c) => quoteIdent('mysql', c)).join(', ')
  return cols
    ? `INSERT INTO ${target} (${cols}) SELECT ${cols} FROM ${source}`
    : `INSERT INTO ${target} SELECT * FROM ${source}`
}

/** A number or a keyword goes in as itself (`ON`, `1`), anything else as a string literal. */
function variableValue(value: string | undefined): string {
  if (value === undefined) return 'DEFAULT'
  const v = value.trim()
  return /^-?\d+(\.\d+)?$|^(ON|OFF|TRUE|FALSE|DEFAULT)$/i.test(v) ? v : mysqlLiteral(value)
}

function eventSchedule(s: Op<'createEvent'>['schedule']): string {
  if (s.kind === 'at') return `AT ${mysqlLiteral(s.at)}`
  return [
    `EVERY ${s.interval} ${s.unit}`,
    ...(s.starts ? [`STARTS ${mysqlLiteral(s.starts)}`] : []),
    ...(s.ends ? [`ENDS ${mysqlLiteral(s.ends)}`] : []),
  ].join(' ')
}

const onOff = (v: boolean) => (v ? 1 : 0)
/** engine / collation are schema-validated identifiers (`[A-Za-z0-9_]+`), so they are safe unquoted. */
function tableOptions(op: Op<'setTableOptions'>): string[] {
  const options: [string, string | number | undefined][] = [
    ['COMMENT', op.comment === undefined ? undefined : mysqlLiteral(op.comment ?? '')],
    ['ENGINE', op.engine],
    ['COLLATE', op.collation],
    ['AUTO_INCREMENT', op.autoIncrement],
    ['ROW_FORMAT', op.rowFormat],
    ['CHECKSUM', op.checksum === undefined ? undefined : onOff(op.checksum)],
    ['PACK_KEYS', op.packKeys],
    ['DELAY_KEY_WRITE', op.delayKeyWrite === undefined ? undefined : onOff(op.delayKeyWrite)],
    ['TRANSACTIONAL', op.transactional === undefined ? undefined : onOff(op.transactional)],
    ['PAGE_CHECKSUM', op.pageChecksum === undefined ? undefined : onOff(op.pageChecksum)],
    ['STATS_PERSISTENT', op.statsPersistent],
    ['STATS_AUTO_RECALC', op.statsAutoRecalc],
  ]
  return options.flatMap(([name, value]) => (value === undefined ? [] : [`${name} = ${value}`]))
}

function maintainTableSql(t: string, action: Op<'maintainTable'>['action']): string[] {
  switch (action) {
    case 'analyze':
      return [`ANALYZE TABLE ${t}`]
    case 'optimize':
      return [`OPTIMIZE TABLE ${t}`]
    case 'check':
      return [`CHECK TABLE ${t}`]
    case 'repair':
      // MyISAM / ARCHIVE / CSV only; InnoDB answers with a note saying so rather than an error.
      return [`REPAIR TABLE ${t}`]
    case 'vacuum':
      throw noVacuum()
    case 'checksum':
      return [`CHECKSUM TABLE ${t}`]
    case 'flush':
      // Needs the RELOAD privilege.
      return [`FLUSH TABLES ${t}`]
  }
}

function partitionTableSql(t: string, op: Op<'partitionTable'>): string[] {
  const by = `PARTITION BY ${op.method.toUpperCase()} (${op.expression})`
  if (op.method === 'hash' || op.method === 'key')
    return [`ALTER TABLE ${t} ${by}${op.count ? ` PARTITIONS ${op.count}` : ''}`]
  if (op.partitions.length === 0) throw new AdapterError('VALIDATION', 'RANGE / LIST partitioning needs its partitions')
  const parts = op.partitions.map((p) => `  PARTITION ${id(p.name)} ${p.bound}`.trimEnd())
  return [`ALTER TABLE ${t} ${by} (\n${parts.join(',\n')}\n)`]
}

function createTableSql(t: string, op: Op<'createTable'>): string[] {
  // MySQL declares RANGE / LIST partitions with the partitioning itself: partition the table once created.
  if (op.partitionBy) throw new AdapterError('UNSUPPORTED', 'MySQL: create the table, then partition it')
  const defs = op.columns.map(columnDef)
  if (op.primaryKey.length > 0) defs.push(`PRIMARY KEY (${op.primaryKey.map(id).join(', ')})`)
  // engine / collation are schema-validated identifiers (`[A-Za-z0-9_]+`), so they are safe unquoted.
  const options = [
    op.engine ? `ENGINE = ${op.engine}` : '',
    op.collation ? `COLLATE = ${op.collation}` : '',
    op.comment ? `COMMENT = ${mysqlLiteral(op.comment)}` : '',
  ].filter(Boolean)
  return [`CREATE TABLE ${t} (\n  ${defs.join(',\n  ')}\n)${options.length > 0 ? ` ${options.join(' ')}` : ''}`]
}

function createViewSql(ns: Namespace, op: Op<'createView'>): string[] {
  const cols = op.columns && op.columns.length > 0 ? ` (${op.columns.map(id).join(', ')})` : ''
  const check = op.checkOption ? `\nWITH ${op.checkOption} CHECK OPTION` : ''
  const head = [
    op.orReplace ? 'OR REPLACE ' : '',
    op.algorithm ? `ALGORITHM = ${op.algorithm} ` : '',
    definerClause(op.definer),
    op.sqlSecurity ? `SQL SECURITY ${op.sqlSecurity} ` : '',
  ].join('')
  return [`CREATE ${head}VIEW ${tableOf(ns, op.name)}${cols} AS ${stripTrailingSemicolons(op.select)}${check}`]
}

/**
 * MySQL has no RENAME DATABASE, so the tables move to a new one. The old database is deliberately NOT dropped:
 * DROP DATABASE would take whatever was not moved with it, and some of that cannot be seen from here — routines and
 * events the account has no privilege on are invisible to it yet dropped all the same, and a table created between
 * the preview and the run is not on the list. What is left is for the user to inspect and drop through the
 * ordinary, confirmed drop.
 */
function renameDatabaseSql(op: Op<'renameDatabase'>): string[] {
  if (!op.tables) throw new AdapterError('VALIDATION', 'renameDatabase needs the list of tables to move')
  const from = { database: op.name }
  const to = { database: op.newName }
  const create = createDatabaseSql(op.newName, op.collation)
  if (op.tables.length === 0) return [create]
  // One statement for every table: MySQL applies a multi-table RENAME TABLE atomically, so a failure leaves
  // nothing half-moved.
  return [create, `RENAME TABLE ${op.tables.map((t) => `${tableOf(from, t)} TO ${tableOf(to, t)}`).join(', ')}`]
}

function alterRoutineSql(ns: Namespace, op: Op<'alterRoutine'>): string[] {
  // Only characteristics: the body and the DEFINER cannot be altered, only replaced.
  const parts = [
    ...(op.comment !== undefined ? [`COMMENT ${mysqlLiteral(op.comment)}`] : []),
    ...(op.dataAccess ? [op.dataAccess] : []),
    ...(op.sqlSecurity ? [`SQL SECURITY ${op.sqlSecurity}`] : []),
  ]
  if (parts.length === 0) throw new AdapterError('VALIDATION', 'No routine characteristic to change')
  return [`ALTER ${routineWord(op.kind)} ${tableOf(ns, op.name)} ${parts.join(' ')}`]
}

function createEventSql(ns: Namespace, op: Op<'createEvent'>): string[] {
  const comment = op.comment ? ` COMMENT ${mysqlLiteral(op.comment)}` : ''
  return [
    `CREATE ${definerClause(op.definer)}EVENT ${tableOf(ns, op.name)} ON SCHEDULE ${eventSchedule(op.schedule)} ON COMPLETION ${op.preserve ? 'PRESERVE' : 'NOT PRESERVE'} ${op.enabled ? 'ENABLE' : 'DISABLE'}${comment} DO ${stripTrailingSemicolons(op.body)}`,
  ]
}

const dropRoutineSql = (ns: Namespace, kind: 'function' | 'procedure', name: string) =>
  `DROP ${routineWord(kind)} ${tableOf(ns, name)}`
const dropTriggerSql = (ns: Namespace, name: string) => `DROP TRIGGER ${tableOf(ns, name)}`
const dropEventSql = (ns: Namespace, name: string) => `DROP EVENT ${tableOf(ns, name)}`
function createTriggerSql(ns: Namespace, op: Op<'createTrigger'>): string[] {
  return [
    `CREATE ${definerClause(op.definer)}TRIGGER ${tableOf(ns, op.name)} ${op.timing} ${op.event} ON ${tableOf(ns, op.table)} FOR EACH ROW ${stripTrailingSemicolons(op.body)}`,
  ]
}

/** Operations on a database, a routine, a trigger, an event or several tables: none is about one table's own name. */
const BROAD = {
  createDatabase: (_ns, op) => [createDatabaseSql(op.name, op.collation)],
  // MySQL: database and schema are the same object.
  createSchema: (_ns, op) => [`CREATE DATABASE ${id(op.name)}`],
  dropDatabase: (_ns, op) => [`DROP DATABASE ${id(op.name)}`],
  setServerVariable: (_ns, op) => [`SET GLOBAL ${op.name} = ${variableValue(op.value)}`],
  dropDatabases: (_ns, op) => op.names.map((name) => `DROP DATABASE ${id(name)}`),
  dropRoutine: (ns, op) => [dropRoutineSql(ns, op.kind, op.name)],
  alterRoutine: alterRoutineSql,
  dropTrigger: (ns, op) => [dropTriggerSql(ns, op.name)],
  setDatabaseCollation: (_ns, op) => {
    const to = `CHARACTER SET ${charsetOf(op.collation)} COLLATE ${op.collation}`
    const tables = op.applyToTables ? (op.tables ?? []) : []
    return [
      `ALTER DATABASE ${id(op.name)} ${to}`,
      ...tables.map((x) => `ALTER TABLE ${tableOf({ database: op.name }, x)} CONVERT TO ${to}`),
    ]
  },
  renameDatabase: (_ns, op) => renameDatabaseSql(op),
  copyDatabase: (_ns, op) => copyDatabaseSql(op),
  replaceInColumn: (ns, op) => {
    const c = id(op.column)
    const replaced = `${op.regex ? 'REGEXP_REPLACE' : 'REPLACE'}(${c}, ${mysqlLiteral(op.find)}, ${mysqlLiteral(op.replace)})`
    // REPLACE matches bytes; `<>` would compare in the column's collation, where a case-only change
    // (ABC → abc under _ai_ci) is "equal" and the row that changes would be skipped. Compared as bytes.
    const changes = `CAST(${replaced} AS BINARY) <> CAST(${c} AS BINARY)`
    return [`UPDATE ${tableOf(ns, op.table)} SET ${c} = ${replaced} WHERE ${changes}`]
  },
  splitTable: (ns, op) => splitTableSql('mysql', ns, op),
  moveRepeatingGroup: (ns, op) => moveRepeatingGroupSql('mysql', ns, op),
  moveTable: (ns, op) => [`RENAME TABLE ${tableOf(ns, op.table)} TO ${tableOf({ database: op.to }, op.table)}`],
  createView: createViewSql,
  createRoutine: (ns, op) => [createRoutineSql(ns, op)],
  // MySQL has no CREATE OR REPLACE for routines, and DDL commits as it goes: the drop is not undone if the new
  // definition is refused, which is why the whole script is shown first.
  replaceRoutine: (ns, { replaces, op: _replace, ...rest }) => [
    dropRoutineSql(ns, replaces.kind, replaces.name),
    createRoutineSql(ns, { op: 'createRoutine', ...rest }),
  ],
  replaceTrigger: (ns, { replaces, op: _replace, ...rest }) => [
    dropTriggerSql(ns, replaces.name),
    ...createTriggerSql(ns, { op: 'createTrigger', ...rest }),
  ],
  replaceEvent: (ns, { replaces, op: _replace, ...rest }) => [
    dropEventSql(ns, replaces),
    ...createEventSql(ns, { op: 'createEvent', ...rest }),
  ],
  createTrigger: createTriggerSql,
  createEvent: createEventSql,
  enableEvent: (ns, op) => [`ALTER EVENT ${tableOf(ns, op.name)} ENABLE`],
  disableEvent: (ns, op) => [`ALTER EVENT ${tableOf(ns, op.name)} DISABLE`],
  dropEvent: (ns, op) => [dropEventSql(ns, op.name)],
  dropTables: (ns, op) => [`DROP TABLE ${op.tables.map((x) => tableOf(ns, x)).join(', ')}`],
  dropObjects: (ns, op) =>
    dropOrder(op.objects).map((o) => `DROP ${objectWord(o.kind)} IF EXISTS ${tableOf(ns, o.name)}`),
  truncateTables: (ns, op) => op.tables.map((x) => `TRUNCATE TABLE ${tableOf(ns, x)}`),
  maintainTables: (ns, op) => {
    if (op.action === 'vacuum') throw noVacuum()
    return [`${op.action.toUpperCase()} TABLE ${op.tables.map((x) => tableOf(ns, x)).join(', ')}`]
  },
  // One statement: MySQL renames the whole list atomically.
  renameTables: (ns, op) => [
    `RENAME TABLE ${op.renames.map((r) => `${tableOf(ns, r.from)} TO ${tableOf(ns, r.to)}`).join(', ')}`,
  ],
  copyTables: (ns, op) =>
    op.tables.flatMap((x) =>
      ONE_TABLE.copyTable(ns, {
        op: 'copyTable',
        table: x,
        newName: x,
        withData: op.withData,
        ...(op.toDatabase ? { toDatabase: op.toDatabase } : {}),
        ...(op.details?.[x]?.columns ? { columns: op.details[x].columns } : {}),
      })
    ),
} satisfies Partial<Builders>

/** Operations on one table, each given its quoted name. */
const ONE_TABLE = {
  createTable: onTable(createTableSql),
  partitionTable: onTable(partitionTableSql),
  addPartition: onTable((t, op) => [
    `ALTER TABLE ${t} ADD PARTITION (PARTITION ${id(op.partition.name)}${op.partition.bound ? ` ${op.partition.bound}` : ''})`,
  ]),
  dropPartition: onTable((t, op) => [`ALTER TABLE ${t} DROP PARTITION ${id(op.name)}`]),
  truncatePartition: onTable((t, op) => [`ALTER TABLE ${t} TRUNCATE PARTITION ${id(op.name)}`]),
  detachPartition: onTable(() => {
    throw new AdapterError('UNSUPPORTED', 'MySQL has no DETACH PARTITION')
  }),
  removePartitioning: onTable((t) => [`ALTER TABLE ${t} REMOVE PARTITIONING`]),
  maintainPartition: onTable((t, op) => [`ALTER TABLE ${t} ${op.action.toUpperCase()} PARTITION ${id(op.name)}`]),
  addColumn: onTable((t, op, ns) => [
    `ALTER TABLE ${t} ADD COLUMN ${columnDef(op.column)}${position(op)}`,
    ...columnKeySql('mysql', ns, op),
  ]),
  modifyColumn: onTable((t, op) => [`ALTER TABLE ${t} ${redefine(op.name, op.column)}${position(op)}`]),
  dropColumn: onTable((t, op) => [`ALTER TABLE ${t} DROP COLUMN ${id(op.name)}`]),
  dropColumns: onTable((t, op) => [`ALTER TABLE ${t} ${op.names.map((n) => `DROP COLUMN ${id(n)}`).join(', ')}`]),
  // One statement: the table is rebuilt once, and either every change lands or none does.
  modifyColumns: onTable((t, op) => [
    `ALTER TABLE ${t} ${op.changes.map((c) => redefine(c.name, c.column)).join(', ')}`,
  ]),
  // Each column rewritten in its new place, from its full definition (MODIFY replaces it).
  reorderColumns: onTable((t, op) => [
    `ALTER TABLE ${t} ${op.columns
      .map(
        (c, i) => `MODIFY COLUMN ${columnDef(c)} ${i === 0 ? 'FIRST' : `AFTER ${id(op.columns[i - 1]?.name ?? '')}`}`
      )
      .join(', ')}`,
  ]),
  setPrimaryKey: onTable((t, op) => [
    `ALTER TABLE ${t} ${op.current ? 'DROP PRIMARY KEY, ' : ''}ADD PRIMARY KEY (${op.columns.map(id).join(', ')})`,
  ]),
  addIndex: onTable((_t, op, ns) => [createIndexSql('mysql', ns, op)]),
  // MariaDB's DROP INDEX takes no ALGORITHM / LOCK; ALTER TABLE does on both servers.
  dropIndex: onTable((t, op) => [
    op.online
      ? `ALTER TABLE ${t} DROP INDEX ${id(op.name)}, ALGORITHM=INPLACE, LOCK=NONE`
      : `DROP INDEX ${id(op.name)} ON ${t}`,
  ]),
  renameIndex: onTable((t, op) => [`ALTER TABLE ${t} RENAME INDEX ${id(op.name)} TO ${id(op.newName)}`]),
  alterIndex: onTable((t, op) => {
    // One ALTER: the old index is never gone without the new one in place.
    const primary = op.name === 'PRIMARY'
    const drop = primary ? 'DROP PRIMARY KEY' : `DROP INDEX ${id(op.name)}`
    return [`ALTER TABLE ${t} ${drop}, ${mysqlAddIndexClause({ ...op.index, table: op.table }, primary)}`]
  }),
  addForeignKey: onTable((_t, op, ns) => [addForeignKeySql('mysql', ns, op)]),
  dropForeignKey: onTable((t, op) => [`ALTER TABLE ${t} DROP FOREIGN KEY ${id(op.name)}`]),
  dropTable: onTable((t, op) => [`DROP ${objectWord(op.kind)} ${t}`]),
  truncateTable: onTable((t) => [`TRUNCATE TABLE ${t}`]),
  renameTable: onTable((t, op, ns) => [`RENAME TABLE ${t} TO ${tableOf(ns, op.newName)}`]),
  setTableOptions: onTable((t, op) => {
    const parts = tableOptions(op)
    if (parts.length === 0) throw new AdapterError('VALIDATION', 'No table option to change')
    return [`ALTER TABLE ${t} ${parts.join(', ')}`]
  }),
  maintainTable: onTable((t, op) => maintainTableSql(t, op.action)),
  convertCollation: onTable((t, op) => [
    `ALTER TABLE ${t} CONVERT TO CHARACTER SET ${charsetOf(op.collation)} COLLATE ${op.collation}`,
  ]),
  orderTable: onTable((t, op) => {
    if (!op.column) throw new AdapterError('VALIDATION', 'MySQL orders a table by a column')
    return [`ALTER TABLE ${t} ORDER BY ${id(op.column)}${op.desc ? ' DESC' : ''}`]
  }),
  copyTable: onTable(copyTableSql),
} satisfies Partial<Builders>

const BUILDERS: Builders = { ...BROAD, ...ONE_TABLE }

export const mysqlDdl: DdlBuilder = {
  build(ns: Namespace, op: DdlOp): string[] {
    // Each builder takes the operation of its own name: the lookup by `op.op` is what pairs them.
    const build = BUILDERS[op.op] as (ns: Namespace, op: DdlOp) => string[]
    return build(ns, op)
  },
}
