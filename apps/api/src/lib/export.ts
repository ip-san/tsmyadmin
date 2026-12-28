import type { DatabaseAdapter, DropTarget, ProgramStatement } from '@tsmyadmin/adapter'
import {
  AdapterError,
  commentText,
  createNamespaceStatements,
  createTableFromColumns,
  dropTableIfExists,
  quoteIdent,
  quoteTable,
  splitStatements,
} from '@tsmyadmin/adapter'
import type { ExportQuery, Namespace, ObjectDependency, TableInfo, TableSchema } from '@tsmyadmin/shared'
import { CSV_DELIMITERS, capabilities, csvField, EXPORT_BATCH_SIZE, isGeneratedColumn } from '@tsmyadmin/shared'
import { DATA_ONLY, docOptions, htmlBody, latexBody, mediawikiBody, texyBody } from './export-documents.ts'
import { markdownBody, xmlBody, yamlBody } from './export-formats.ts'
import { OFFICE_TYPES, type OfficeKind, officeBody } from './export-office.ts'

export const DUMP_COMPLETE_MARKER = '-- tsmyadmin dump complete'
/** The parts of a PostgreSQL sequence's definition that are not structure (see showCreateTable). */
const SEQUENCE_OWNER = /^ALTER SEQUENCE .* OWNED BY /
export const SEQUENCE_VALUE = /^SELECT pg_catalog\.setval\(/
const FK_STATEMENT = /^ALTER TABLE .* ADD CONSTRAINT .* FOREIGN KEY/i
const ITER_OPTS = { batchSize: EXPORT_BATCH_SIZE }

export interface ExportFile {
  /** Chunks are produced lazily so a large table never has to fit in memory at once. */
  body: AsyncIterable<string | Uint8Array>
  contentType: string
  filename: string
}

async function* csvBody(
  adapter: DatabaseAdapter,
  ns: Namespace,
  table: string,
  bom: boolean,
  safe: boolean,
  delimiter: string,
  style: { header: boolean; quoteAll: boolean; stripEol: boolean }
): AsyncIterable<string> {
  const field = (c: Parameters<typeof csvField>[0]) => csvField(c, safe, delimiter, style)
  if (bom) yield '﻿'
  let header = false
  for await (const b of adapter.iterateRows(ns, table, ITER_OPTS)) {
    if (!header) {
      // The names are text like any value, so they follow the same quoting; the line itself is the setting's.
      if (style.header) yield `${b.columns.map((c) => field(c.name)).join(delimiter)}\r\n`
      header = true
    }
    if (b.rows.length > 0) yield `${b.rows.map((row) => row.map(field).join(delimiter)).join('\r\n')}\r\n`
  }
}

async function* jsonBody(
  adapter: DatabaseAdapter,
  ns: Namespace,
  tables: string[],
  compact = false
): AsyncIterable<string> {
  if (compact) {
    // One line, no spaces: the smallest file, for a program rather than a person.
    yield '{'
    for (const [t, table] of tables.entries()) {
      yield `${t > 0 ? ',' : ''}${JSON.stringify(table)}:[`
      let first = true
      for await (const b of adapter.iterateRows(ns, table, ITER_OPTS)) {
        if (b.rows.length === 0) continue
        const objects = b.rows.map((row) =>
          JSON.stringify(Object.fromEntries(b.columns.map((c, i) => [c.name, row[i] ?? null])))
        )
        yield `${first ? '' : ','}${objects.join(',')}`
        first = false
      }
      yield ']'
    }
    yield '}\n'
    return
  }
  yield '{\n'
  for (const [t, table] of tables.entries()) {
    yield `${t > 0 ? ',\n' : ''}  ${JSON.stringify(table)}: [`
    let first = true
    // One chunk per batch (like CSV) rather than per row: far fewer stream pulls for large tables.
    for await (const b of adapter.iterateRows(ns, table, ITER_OPTS)) {
      if (b.rows.length === 0) continue
      const lines = b.rows.map(
        (row) => `    ${JSON.stringify(Object.fromEntries(b.columns.map((c, i) => [c.name, row[i] ?? null])))}`
      )
      yield `${first ? '\n' : ',\n'}${lines.join(',\n')}`
      first = false
    }
    yield first ? ']' : '\n  ]'
  }
  yield '\n}\n'
}

/** `CREATE TABLE` / `CREATE SEQUENCE` made `IF NOT EXISTS`: a dump restored over what is there leaves it alone. */
function ifNotExists(statement: string): string {
  return statement.replace(
    /^(CREATE (?:(?:UNLOGGED|TEMPORARY|TEMP) )?(?:TABLE|SEQUENCE)) (?!IF NOT EXISTS)/i,
    '$1 IF NOT EXISTS '
  )
}

/** A section heading; a dump written without comments has none. */
type Heading = (title: string) => string
const section: Heading = (title) =>
  `-- ----------------------------------------\n-- ${title}\n-- ----------------------------------------\n\n`

/**
 * PostgreSQL SQL-standard function bodies (`BEGIN ATOMIC` / bare `RETURN`) are parsed at CREATE time, so a body
 * that reads a view can only be created after the view; string bodies (`AS $$…$$`) are not validated
 * (check_function_bodies = false) and go first, where views can call them.
 */
function isSqlStandardBody(statement: string): boolean {
  return !/\sAS\s+\$/i.test(statement) && /\b(?:BEGIN\s+ATOMIC|RETURN)\b/i.test(statement)
}

interface Routines {
  /** Emitted before the tables (every MySQL routine; PostgreSQL string bodies, which DEFAULTs and indexes may call). */
  early: ProgramStatement[]
  /**
   * PostgreSQL routines that need a relation first — SQL-standard bodies, and signatures built on a table's row
   * type — by name: ordered after the tables, with the views they read or are read by.
   */
  late: Map<string, ProgramStatement[]>
  skipped: string[]
}

/** Whether a PostgreSQL routine's signature (the CREATE and RETURNS lines) names one of the relations. */
function signatureUses(statement: string, relations: string[]): boolean {
  const header = statement.split('\n').slice(0, 2).join('\n')
  return relations.some((r) =>
    new RegExp(`(?<![\\w])${r.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w])`).test(header)
  )
}

/**
 * Routines of the namespace, read once (one definition per name and kind: PostgreSQL overloads share one).
 * `relationBound` maps a routine name to the tables / views the catalog ties it to: an overload whose
 * signature uses one of them (a row type) is created after that relation.
 */
async function collectRoutines(
  adapter: DatabaseAdapter,
  ns: Namespace,
  stripDefiner: boolean,
  relationBound: Map<string, string[]>
): Promise<Routines> {
  const x = adapter.exporter
  const seen = new Set<string>()
  const out: Routines = { early: [], late: new Map(), skipped: [] }
  for (const r of await adapter.listRoutines(ns)) {
    if (seen.has(`${r.kind}:${r.name}`)) continue
    seen.add(`${r.kind}:${r.name}`)
    let def: string | null
    try {
      def = await adapter.routineDefinition(ns, r.name, r.kind)
    } catch (err) {
      // Dropped between the listing and the SHOW CREATE: named in the dump rather than aborting the download.
      if (err instanceof AdapterError && err.code === 'NOT_FOUND') def = null
      else throw err
    }
    if (def === null) {
      out.skipped.push(`${r.kind} ${r.name}`)
      continue
    }
    if (!capabilities(adapter.dialect).routineOverloads) {
      out.early.push({ ...x.routine(ns, r.kind, r.name, def, stripDefiner), sqlMode: r.sqlMode })
      continue
    }
    // Overloads arrive as one statement each; the body style is decided per overload. A COMMENT ON that follows
    // an overload stays with it.
    let last: ProgramStatement | null = null
    for (const { sql } of splitStatements(def, 'postgres')) {
      if (/^COMMENT\s+ON\s/i.test(sql) && last) {
        last.sql += `;\n${sql}`
        continue
      }
      last = x.routine(ns, r.kind, r.name, sql, stripDefiner)
      if (isSqlStandardBody(sql) || signatureUses(sql, relationBound.get(r.name) ?? [])) {
        const group = out.late.get(r.name) ?? []
        group.push(last)
        out.late.set(r.name, group)
      } else out.early.push(last)
    }
  }
  return out
}

/**
 * Stored routines, triggers and events. With `tables` given (a table-level export) only the triggers of those
 * tables are included; a whole-database dump carries everything. Statement text comes from the adapter's
 * exporter (the server's own CREATE definitions).
 */
function routinesBody(adapter: DatabaseAdapter, routines: Routines, heading: Heading): string {
  const parts: string[] = []
  if (routines.early.length > 0 || routines.skipped.length > 0) parts.push(heading('Routines'))
  // A routine the account may not read is named rather than silently missing from the backup.
  for (const name of routines.skipped)
    parts.push(`-- skipped (definition not readable, or dropped meanwhile): ${commentText(name)}\n`)
  if (routines.skipped.length > 0) parts.push('\n')
  if (routines.early.length > 0) parts.push(adapter.exporter.programBlock(routines.early))
  return parts.join('')
}

/**
 * Where a relation reference starts in a view definition: after FROM / JOIN (optionally database-qualified) or
 * after `,` / `(`; a qualified name after `,` or `(` is a column reference, not a relation.
 */
const RELATION_REF = /(?:\b(?:from|join|straight_join)\s+(?:`[^`]*`\.)?|[,(]\s*)/

/** A view, or a PostgreSQL SQL-standard-body routine, emitted after the tables in dependency order. */
interface LateObject {
  kind: 'view' | 'routine'
  name: string
  text: string
  /** Its definition text, for the mention fallback. */
  statements: string[]
}

/** Triggers (of the given tables, or all) and, for a whole-database dump, events. */
async function* triggersAndEventsBody(
  adapter: DatabaseAdapter,
  ns: Namespace,
  tables: string[] | null,
  stripDefiner: boolean,
  heading: Heading
): AsyncIterable<string> {
  const x = adapter.exporter
  const listed = (await adapter.listTriggers(ns)).filter((t) => tables === null || tables.includes(t.table))
  const triggers = listed.filter((t) => t.definition !== null).map((t) => x.trigger(ns, t, stripDefiner))
  // A trigger listed without a readable body is named rather than silently missing.
  const unreadable = listed.filter((t) => t.definition === null)
  if (triggers.length > 0 || unreadable.length > 0) yield heading('Triggers')
  for (const t of unreadable) yield `-- skipped (definition not readable): trigger ${commentText(t.name)}\n`
  if (unreadable.length > 0) yield '\n'
  if (triggers.length > 0) yield x.programBlock(triggers)
  if (tables === null && capabilities(adapter.dialect).events) {
    const events = (await adapter.listEvents(ns))
      .filter((e) => e.definition !== null)
      .map((e) => x.event(ns, e, stripDefiner))
    if (events.length > 0) {
      yield heading('Events')
      yield x.programBlock(events)
    }
  }
}

/**
 * Views and SQL-standard routines ordered so that each comes after what it depends on. The server catalog
 * decides where it exists (PostgreSQL pg_depend, MySQL 8 VIEW_*_USAGE); MariaDB keeps no such catalog, so there
 * a view follows the views its definition mentions (routines with parsed bodies do not exist on MariaDB).
 * Unrelated objects keep their name order; a cycle (impossible in a consistent catalog) is cut where found.
 */
function orderObjects(objects: LateObject[], catalog: ObjectDependency[] | null): LateObject[] {
  const key = (o: { kind: string; name: string }) => `${o.kind}:${o.name}`
  const byKey = new Map(objects.map((o) => [key(o), o]))
  // A relation reference follows FROM / JOIN / `,` / `(` (optionally database-qualified); an alias or a column
  // named like a view sits elsewhere. Backticks are optional so unnormalised definitions still match.
  const mentions = (o: LateObject, other: string) => {
    const name = other.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(`${RELATION_REF.source}(?:\`${name}\`|${name}(?![\\w$]))(?!\\s*\\.)`, 'i')
    return o.statements.some((s) => re.test(s))
  }
  const catalogByKey = new Map((catalog ?? []).map((d) => [key(d), d]))
  const dependencies = (o: LateObject): LateObject[] => {
    if (catalog) {
      const deps = catalogByKey.get(key(o))?.dependsOn ?? []
      return deps.map((d) => byKey.get(key(d))).filter((d): d is LateObject => d !== undefined && d !== o)
    }
    return objects.filter((dep) => dep !== o && dep.kind === 'view' && mentions(o, dep.name))
  }
  const out: LateObject[] = []
  const done = new Set<LateObject>()
  const emit = (o: LateObject) => {
    done.add(o)
    out.push(o)
  }
  // Returns false when `o` sits in a cycle with something still being visited. Routine entries are per name, so
  // a view that calls one overload (a string body, emitted long ago) and a SQL-standard overload that reads the
  // view look circular: the view goes first and the routine is picked up again from the outer loop.
  const visit = (o: LateObject, stack: Set<LateObject>): boolean => {
    if (done.has(o)) return true
    if (stack.has(o)) return false
    stack.add(o)
    let blocked = false
    for (const dep of dependencies(o)) if (!visit(dep, stack)) blocked = true
    stack.delete(o)
    if (blocked && o.kind === 'routine') return false
    emit(o)
    return true
  }
  for (const o of objects) visit(o, new Set())
  for (const o of objects) if (!done.has(o)) emit(o)
  return out
}

/** The views of a dump, as text for after the tables; `viewTables` are those written as tables of their own instead. */
async function collectViews(
  adapter: DatabaseAdapter,
  ns: Namespace,
  infos: Map<string, TableInfo>,
  q: ExportQuery,
  heading: Heading
): Promise<{ late: LateObject[]; unreadableViews: string[]; viewTables: Set<string> }> {
  const { dump } = capabilities(adapter.dialect)
  const structure = q.structure === '1'
  const drops = structure && q.dropTable === '1'
  const late: LateObject[] = []
  const unreadableViews: string[] = []
  // Views written as tables of their own (their columns, and their rows as data).
  const viewTables = new Set<string>()
  for (const [table, info] of infos) {
    if (info.kind === 'table' || info.kind === 'sequence') continue
    if (q.viewsAsTables === '1' && (info.kind === 'view' || info.kind === 'materialized_view')) {
      viewTables.add(table)
      continue
    }
    // A data-only dump still refreshes its materialized views, in dependency order: listed without text.
    if (!structure) {
      if (info.kind === 'materialized_view') late.push({ kind: 'view', name: table, statements: [], text: '' })
      continue
    }
    let created: string[]
    try {
      created = await adapter.showCreateTable(ns, table)
    } catch (err) {
      // SHOW VIEW privilege missing: named in the dump (like routines) instead of failing the download.
      if (err instanceof AdapterError && err.code === 'PERMISSION_DENIED') {
        unreadableViews.push(table)
        continue
      }
      throw err
    }
    const statements = created.map((stmt) => (q.stripDefiner === '1' ? adapter.exporter.withoutDefiner(stmt) : stmt))
    // Like pg_dump: a materialized view is created empty and refreshed once its sources hold their rows (below),
    // so a structure-only dump followed by a data-only one does not leave it stale.
    if (info.kind === 'materialized_view' && dump.materializedViews && statements[0])
      statements[0] = `${statements[0]}\nWITH NO DATA`
    const all = drops && !dump.dropsInOneSection ? [adapter.exporter.dropIfExists(ns, info), ...statements] : statements
    late.push({
      kind: 'view',
      name: table,
      statements,
      text: `${heading(`View: ${commentText(table)}`)}${all.map((stmt) => `${stmt};\n\n`).join('')}`,
    })
  }
  return { late, unreadableViews, viewTables }
}

/** What drops a table before it is made, where the dump does so table by table; empty where it has a section for it. */
function tableDrop(adapter: DatabaseAdapter, ns: Namespace, schema: TableSchema, asTable: boolean): string {
  // A view written as a table replaces a table of that name; PostgreSQL's Drop section has no entry for it.
  if (asTable) return `${dropTableIfExists(adapter.dialect, schema.name)};\n`
  if (capabilities(adapter.dialect).dump.dropsInOneSection) return ''
  return `${adapter.exporter.dropIfExists(ns, schema)};\n`
}

/** The rows of one table as INSERT statements, a batch at a time. */
async function* tableRows(
  adapter: DatabaseAdapter,
  ns: Namespace,
  schema: TableSchema,
  q: ExportQuery
): AsyncIterable<string> {
  // Generated columns are computed by the server and rejected in INSERT; identity ALWAYS columns need
  // OVERRIDING SYSTEM VALUE; sequences are advanced afterwards so the next insert does not collide.
  const generated = new Set(schema.columns.filter((c) => isGeneratedColumn(c.extra)).map((c) => c.name))
  const overriding = schema.columns.some((c) => c.extra === 'identity always')
  // LOCK TABLES is MySQL's, and only where rows are written.
  const lock = q.lockTables === '1' && capabilities(adapter.dialect).dump.lockTables
  if (lock) yield `LOCK TABLES ${quoteIdent('mysql', schema.name)} WRITE;\n`
  // Generated columns cannot be written, so a positional VALUES list would be short: names are kept then.
  const insertOptions = {
    overriding,
    kind: q.statement,
    ignore: q.ignore === '1',
    columnNames: q.columnNames === '1' || generated.size > 0 || q.statement !== 'insert',
    extended: q.extended === '1',
    maxQuery: q.maxQuery,
    keyColumns: schema.primaryKey,
  }
  for await (const b of adapter.iterateRows(ns, schema.name, { ...ITER_OPTS, schema, utc: q.utc === '1' })) {
    const keep = b.columns.map((c, i) => (generated.has(c.name) ? -1 : i)).filter((i) => i >= 0)
    const stmt = adapter.exporter.insert(
      ns,
      schema.name,
      keep.map((i) => b.columns[i]?.name ?? ''),
      b.rows.map((row) => keep.map((i) => row[i] ?? null)),
      insertOptions
    )
    if (stmt) yield `${stmt}\n\n`
  }
  if (lock) yield 'UNLOCK TABLES;\n\n'
  for (const stmt of adapter.exporter.afterData(ns, schema)) yield `${stmt}\n\n`
}

async function* sqlBody(
  adapter: DatabaseAdapter,
  ns: Namespace,
  tables: string[],
  q: ExportQuery,
  everything: boolean,
  listing?: TableInfo[]
): AsyncIterable<string> {
  const comments = q.comments === '1'
  const heading: Heading = comments ? section : () => ''
  const inTransaction = q.transaction === '1'
  const caps = capabilities(adapter.dialect)
  const { dump } = caps
  const utc = q.utc === '1'
  yield [
    ...(comments
      ? [
          '-- tsmyadmin SQL dump',
          `-- Dialect: ${adapter.dialect}`,
          `-- Database: ${commentText(ns.database)}${ns.schema ? ` / schema ${commentText(ns.schema)}` : ''}`,
          `-- Generated: ${new Date().toISOString()}`,
          '',
        ]
      : []),
    // The database (or schema) the dump creates and works in.
    ...(q.createDatabase === '1' ? createNamespaceStatements(adapter.dialect, ns) : []),
    ...adapter.exporter.preamble(ns).filter((line) => comments || !line.startsWith('--')),
    ...(utc ? [`${dump.utc.set};`] : []),
    ...(inTransaction ? [`${caps.beginTransaction};`] : []),
    '',
    '',
  ].join('\n')
  const deferred: string[] = []
  const structure = q.structure === '1'
  const drops = structure && q.dropTable === '1'
  const { infos, tableOrder } = resolveObjects(listing ?? (await adapter.listTables(ns)), tables)
  // Routines go before the tables: a DEFAULT, a CHECK or a functional index may call one (PostgreSQL parses
  // string bodies only when called, see check_function_bodies in the preamble).
  const programs = structure && q.routines === '1'
  // PostgreSQL: the catalog says which routines are tied to a table or view (row-type signatures, SQL-standard
  // bodies) and must follow it; MySQL has no such catalog and needs none (routines cannot appear in DDL).
  const catalog = dump.dependencyCatalog && (programs || infos.size > 1) ? await adapter.listDependencies(ns) : null
  const relationBound = new Map(
    (catalog ?? [])
      .filter((d) => d.kind === 'routine')
      .map((d) => [d.name, d.dependsOn.filter((x) => x.kind !== 'routine').map((x) => x.name)])
  )
  const routines =
    programs && everything ? await collectRoutines(adapter, ns, q.stripDefiner === '1', relationBound) : null
  // Views and SQL-standard routines are emitted after every table, in dependency order (decided up front so a
  // PostgreSQL dump can also drop them first, dependents before their dependencies).
  const { late, unreadableViews, viewTables } = await collectViews(adapter, ns, infos, q, heading)
  for (const [name, statements] of routines?.late ?? []) {
    late.push({
      kind: 'routine',
      name,
      statements: statements.map((s) => s.sql),
      text: `${heading(`Routine: ${commentText(name)}`)}${adapter.exporter.programBlock(statements)}`,
    })
  }
  const ordered = orderObjects(late, catalog ?? (late.length > 1 ? await adapter.listDependencies(ns) : null))
  // A view written as a table is dropped as one (the drop section names objects by their kind).
  if (drops && dump.dropsInOneSection) yield dropSection(adapter, ns, infos, ordered, heading, inTransaction)
  const sequences = await sequenceSections(adapter, ns, infos, {
    structure,
    drops: drops && !dump.dropsInOneSection,
    data: q.data === '1',
    heading,
    ifNotExists: q.ifNotExists === '1',
  })
  yield sequences.text
  const { positions, ownership } = sequences
  if (routines) yield routinesBody(adapter, routines, heading)
  for (const table of [...tableOrder, ...viewTables]) {
    const asTable = viewTables.has(table)
    if (infos.get(table)?.kind !== 'table' && !asTable) continue
    // Described only now (columns, keys, constraints), shared by the DDL reconstruction and the row scan.
    const schema = await adapter.describeTable(ns, table)
    yield heading(`Table: ${commentText(table)}`)
    if (structure) {
      if (drops) yield tableDrop(adapter, ns, schema, asTable)
      const statements = asTable
        ? [createTableFromColumns(adapter.dialect, table, schema.columns)]
        : await adapter.showCreateTable(ns, table, schema)
      for (const raw of statements) {
        const stmt = q.ifNotExists === '1' ? ifNotExists(raw) : raw
        // PostgreSQL has no FOREIGN_KEY_CHECKS: constraints are emitted after every table exists and is loaded.
        if (dump.deferForeignKeys && FK_STATEMENT.test(stmt)) deferred.push(stmt)
        else yield `${stmt};\n\n`
      }
    }
    if (q.data === '1' && (schema.kind === 'table' || asTable)) yield* tableRows(adapter, ns, schema, q)
  }
  if (deferred.length > 0) {
    yield heading('Foreign keys')
    for (const stmt of deferred) yield `${stmt};\n\n`
  }
  if (positions.length > 0) {
    yield heading('Sequence values')
    for (const stmt of positions) yield `${stmt};\n\n`
  }
  if (ownership.length > 0) {
    yield heading('Sequence ownership')
    for (const stmt of ownership) yield `${stmt};\n\n`
  }
  for (const o of ordered) yield o.text
  const refresh = q.data === '1' ? ordered.filter((o) => infos.get(o.name)?.kind === 'materialized_view') : []
  if (refresh.length > 0) {
    yield heading('Materialized view data')
    for (const o of refresh) yield `REFRESH MATERIALIZED VIEW ${quoteTable(adapter.dialect, ns, o.name)};\n`
    yield '\n'
  }
  if (unreadableViews.length > 0) {
    yield heading('Views')
    for (const v of unreadableViews) yield `-- skipped (definition not readable): view ${commentText(v)}\n`
    yield '\n'
  }
  if (programs) yield* triggersAndEventsBody(adapter, ns, everything ? null : tables, q.stripDefiner === '1', heading)
  if (inTransaction) yield 'COMMIT;\n\n'
  const postamble = [...adapter.exporter.postamble(), ...(utc && dump.utc.restore ? [`${dump.utc.restore};`] : [])]
  if (postamble.length > 0) yield `${postamble.join('\n')}\n\n`
  // Terminal marker: a dump that lacks this line was cut short (the transfer is also aborted on errors).
  yield `${DUMP_COMPLETE_MARKER} (${infos.size} object${infos.size === 1 ? '' : 's'})\n`
}

/**
 * The objects a dump covers, from one listing: the requested names (a table that vanished since the request was
 * checked aborts the transfer — it must not vanish from a "complete" dump), the sequences OWNED BY a dumped
 * table's column (pg_dump -t includes them too: the column's default names one, and dropping the table drops it,
 * so a subset dump without it could not restore), and the tables in creation order (an inheritance child after
 * its parents, multi-level).
 */
function resolveObjects(
  listing: TableInfo[],
  tables: string[]
): { infos: Map<string, TableInfo>; tableOrder: string[] } {
  const listed = new Map(listing.map((t) => [t.name, t]))
  const infos = new Map(tables.flatMap((t) => (listed.has(t) ? [[t, listed.get(t) as TableInfo] as const] : [])))
  const gone = tables.filter((t) => !infos.has(t))
  if (gone.length > 0) throw new AdapterError('NOT_FOUND', `Table not found: ${gone.join(', ')}`)
  for (const t of listed.values())
    if (t.kind === 'sequence' && t.ownedBy && infos.get(t.ownedBy.table)?.kind === 'table' && !infos.has(t.name))
      infos.set(t.name, t)
  const tableOrder: string[] = []
  const placed = new Set<string>()
  const place = (table: string, stack: Set<string>) => {
    if (placed.has(table) || stack.has(table)) return
    stack.add(table)
    for (const parent of infos.get(table)?.inherits ?? []) if (infos.has(parent)) place(parent, stack)
    placed.add(table)
    tableOrder.push(table)
  }
  for (const table of tables) place(table, new Set())
  return { infos, tableOrder }
}

/**
 * PostgreSQL's Drop section: dependents before what they depend on (views and routines in reverse creation
 * order, then the tables in one statement, then the sequences the tables' defaults called), in one transaction so
 * a DROP refused because of an object outside the dump leaves nothing half-dropped.
 */
function dropSection(
  adapter: DatabaseAdapter,
  ns: Namespace,
  infos: Map<string, TableInfo>,
  ordered: LateObject[],
  heading: Heading,
  /** The dump is one transaction already: a BEGIN / COMMIT of its own would end that one early. */
  inTransaction: boolean
): string {
  const targets: DropTarget[] = [...ordered].reverse().map((o) => {
    if (o.kind === 'routine') return { kind: 'routine', name: o.name, statements: o.statements }
    return { kind: infos.get(o.name)?.kind === 'materialized_view' ? 'materialized_view' : 'view', name: o.name }
  })
  for (const t of infos.values()) if (t.kind === 'table') targets.push({ kind: 'table', name: t.name })
  for (const t of infos.values()) if (t.kind === 'sequence') targets.push({ kind: 'sequence', name: t.name })
  const statements = adapter.exporter.dropAll(ns, targets)
  return statements.length > 0
    ? `${heading('Drop')}${inTransaction ? '' : 'BEGIN;\n'}${statements.map((stmt) => `${stmt};\n`).join('')}${inTransaction ? '' : 'COMMIT;\n'}\n`
    : ''
}

/**
 * The sequences' sections. A sequence is created before the tables whose defaults call nextval() on it; PostgreSQL
 * adds the OWNED BY link (after the table exists, with the foreign keys) and the current position — after the
 * table data, like pg_dump's SEQUENCE SET, so the source's exact position wins over the per-table advance.
 */
async function sequenceSections(
  adapter: DatabaseAdapter,
  ns: Namespace,
  infos: Map<string, TableInfo>,
  opts: { structure: boolean; drops: boolean; data: boolean; heading: Heading; ifNotExists: boolean }
): Promise<{ text: string; ownership: string[]; positions: string[] }> {
  let text = ''
  const ownership: string[] = []
  const positions: string[] = []
  for (const [table, info] of infos) {
    if (info.kind !== 'sequence') continue
    const statements = await adapter.showCreateTable(ns, table)
    if (opts.structure) {
      text += opts.heading(`Sequence: ${commentText(table)}`)
      if (opts.drops) text += `${adapter.exporter.dropIfExists(ns, info)};\n`
      for (const stmt of statements) {
        if (SEQUENCE_OWNER.test(stmt)) ownership.push(stmt)
        else if (!SEQUENCE_VALUE.test(stmt)) text += `${opts.ifNotExists ? ifNotExists(stmt) : stmt};\n\n`
      }
    }
    if (opts.data) positions.push(...statements.filter((s) => SEQUENCE_VALUE.test(s)))
  }
  return { text, ownership, positions }
}

/** Response body for a chunk stream. A failing chunk errors the stream (the client sees a failed transfer). */
export function toReadableStream(
  body: AsyncIterable<string | Uint8Array>,
  onError?: (err: unknown) => void
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  const iterator = body[Symbol.asyncIterator]()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let next: IteratorResult<string | Uint8Array>
      try {
        next = await iterator.next()
      } catch (err) {
        onError?.(err)
        throw err
      }
      if (next.done) controller.close()
      else controller.enqueue(typeof next.value === 'string' ? encoder.encode(next.value) : next.value)
    },
    async cancel() {
      await iterator.return?.()
    },
  })
}

/**
 * Builds a dump of `tables` in the requested format as a lazy chunk stream.
 * `baseName` is the file name without extension (db, or db_table when one table was requested explicitly).
 */
export function buildExport(
  adapter: DatabaseAdapter,
  ns: Namespace,
  tables: string[],
  q: ExportQuery,
  baseName: string = ns.database,
  /** True for a whole-namespace dump (routines and events included); false when tables were named. */
  everything = true,
  /** The namespace's listing when the caller already has it (saves the catalog pass a second time). */
  listing?: TableInfo[]
): ExportFile {
  if (q.format === 'csv' || q.format === 'csvExcel') {
    const table = tables[0]
    if (tables.length !== 1 || !table) throw new Error('CSV export needs exactly one table')
    // "CSV for Excel": semicolons and a byte-order mark, whatever the form says about either.
    const excel = q.format === 'csvExcel'
    return {
      body: csvBody(
        adapter,
        ns,
        table,
        excel || q.bom === '1',
        q.csvSafe === '1',
        excel ? CSV_DELIMITERS.semicolon : CSV_DELIMITERS[q.csvDelimiter],
        { header: q.csvHeader === '1', quoteAll: q.csvQuoteAll === '1', stripEol: q.csvStripEol === '1' }
      ),
      contentType: 'text/csv; charset=utf-8',
      filename: `${baseName}.csv`,
    }
  }
  if (q.format === 'ods' || q.format === 'odt' || q.format === 'docx') {
    const kind: OfficeKind = q.format
    return {
      // A spreadsheet is the rows: its structure/data switches are not offered, and a sheet of columns would come back as data.
      body: officeBody(
        kind,
        adapter,
        ns,
        tables,
        kind === 'ods' ? DATA_ONLY : docOptions(q),
        kind === 'ods' ? q.odsNull : ''
      ),
      contentType: OFFICE_TYPES[kind],
      filename: `${baseName}.${kind}`,
    }
  }
  if (q.format === 'latex')
    return {
      body: latexBody(adapter, ns, tables, docOptions(q)),
      contentType: 'application/x-latex; charset=utf-8',
      filename: `${baseName}.tex`,
    }
  if (q.format === 'texy')
    return {
      body: texyBody(adapter, ns, tables, docOptions(q)),
      contentType: 'text/plain; charset=utf-8',
      filename: `${baseName}.texy`,
    }
  if (q.format === 'mediawiki')
    return {
      body: mediawikiBody(adapter, ns, tables, docOptions(q)),
      contentType: 'text/plain; charset=utf-8',
      filename: `${baseName}.wiki`,
    }
  if (q.format === 'html')
    return {
      body: htmlBody(adapter, ns, tables, docOptions(q)),
      contentType: 'text/html; charset=utf-8',
      filename: `${baseName}.html`,
    }
  if (q.format === 'xml') {
    return {
      body: xmlBody(adapter, ns, tables, docOptions(q), {
        views: q.xmlViews === '1',
        routines: q.xmlRoutines === '1',
        triggers: q.xmlTriggers === '1',
      }),
      contentType: 'application/xml; charset=utf-8',
      filename: `${baseName}.xml`,
    }
  }
  if (q.format === 'yaml') {
    return {
      body: yamlBody(adapter, ns, tables, docOptions(q)),
      contentType: 'application/yaml; charset=utf-8',
      filename: `${baseName}.yaml`,
    }
  }
  if (q.format === 'markdown') {
    return {
      body: markdownBody(adapter, ns, tables, docOptions(q)),
      contentType: 'text/markdown; charset=utf-8',
      filename: `${baseName}.md`,
    }
  }
  if (q.format === 'json') {
    return {
      body: jsonBody(adapter, ns, tables, q.jsonCompact === '1'),
      contentType: 'application/json; charset=utf-8',
      filename: `${baseName}.json`,
    }
  }
  return {
    body: sqlBody(adapter, ns, tables, q, everything, listing),
    contentType: 'application/sql; charset=utf-8',
    filename: `${baseName}.sql`,
  }
}

/** Collects a chunk stream into one string (tests, small exports); bytes are read as UTF-8. */
export async function collect(body: AsyncIterable<string | Uint8Array>): Promise<string> {
  const decoder = new TextDecoder()
  let out = ''
  for await (const chunk of body) out += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
  return out
}

/** RFC 6266 / 5987 Content-Disposition with an ASCII fallback for non-Latin names. */
export function contentDisposition(filename: string): string {
  // Quoted-string fallback: printable ASCII only, no quote or backslash (both would end/escape the string).
  const ascii = filename.replaceAll(/[^\x20-\x7E]/g, '_').replaceAll(/["\\]/g, '')
  // RFC 8187 attr-char excludes `!'()*`, which encodeURIComponent leaves bare.
  const encoded = encodeURIComponent(filename).replaceAll(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  )
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}
