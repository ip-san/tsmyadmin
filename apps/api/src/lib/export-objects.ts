import type { DatabaseAdapter, DropTarget, ProgramStatement } from '@tsmyadmin/adapter'
import { AdapterError, commentText, splitStatements } from '@tsmyadmin/adapter'
import type { ExportQuery, Namespace, ObjectDependency, TableInfo } from '@tsmyadmin/shared'
import { capabilities } from '@tsmyadmin/shared'

/**
 * What a SQL dump holds besides its tables: routines, views, triggers, events and sequences, in an order that restores,
 * and what drops them first. The tables and their rows, and the order of the sections, are in `export.ts`.
 */

/** The parts of a PostgreSQL sequence's definition that are not structure (see showCreateTable). */
const SEQUENCE_OWNER = /^ALTER SEQUENCE .* OWNED BY /
export const SEQUENCE_VALUE = /^SELECT pg_catalog\.setval\(/

/** `CREATE TABLE` / `CREATE SEQUENCE` made `IF NOT EXISTS`: a dump restored over what is there leaves it alone. */
export function ifNotExists(statement: string): string {
  return statement.replace(
    /^(CREATE (?:(?:UNLOGGED|TEMPORARY|TEMP) )?(?:TABLE|SEQUENCE)) (?!IF NOT EXISTS)/i,
    '$1 IF NOT EXISTS '
  )
}

/** A section heading; a dump written without comments has none. */
export type Heading = (title: string) => string
export const section: Heading = (title) =>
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
export async function collectRoutines(
  adapter: DatabaseAdapter,
  ns: Namespace,
  stripDefiner: boolean,
  relationBound: Map<string, string[]>
): Promise<Routines> {
  const seen = new Set<string>()
  const out: Routines = { early: [], late: new Map(), skipped: [] }
  for (const r of await adapter.listRoutines(ns)) {
    if (seen.has(`${r.kind}:${r.name}`)) continue
    seen.add(`${r.kind}:${r.name}`)
    const def = await readableDefinition(adapter, ns, r)
    if (def === null) out.skipped.push(`${r.kind} ${r.name}`)
    else if (!capabilities(adapter.dialect).routineOverloads)
      out.early.push({ ...adapter.exporter.routine(ns, r.kind, r.name, def, stripDefiner), sqlMode: r.sqlMode })
    else placeOverloads(out, adapter, ns, r, def, stripDefiner, relationBound.get(r.name) ?? [])
  }
  return out
}

type ListedRoutine = Awaited<ReturnType<DatabaseAdapter['listRoutines']>>[number]

/** A routine's definition, or null when it was dropped between the listing and the SHOW CREATE. */
async function readableDefinition(adapter: DatabaseAdapter, ns: Namespace, r: ListedRoutine): Promise<string | null> {
  try {
    return await adapter.routineDefinition(ns, r.name, r.kind)
  } catch (err) {
    // Named in the dump rather than aborting the download.
    if (err instanceof AdapterError && err.code === 'NOT_FOUND') return null
    throw err
  }
}

/**
 * The overloads of one PostgreSQL routine, each before or after the tables. They arrive as one statement each; the
 * body style is decided per overload. A COMMENT ON that follows an overload stays with it.
 */
function placeOverloads(
  out: Routines,
  adapter: DatabaseAdapter,
  ns: Namespace,
  r: ListedRoutine,
  def: string,
  stripDefiner: boolean,
  relations: string[]
): void {
  let last: ProgramStatement | null = null
  for (const { sql } of splitStatements(def, 'postgres')) {
    if (/^COMMENT\s+ON\s/i.test(sql) && last) {
      last.sql += `;\n${sql}`
      continue
    }
    last = adapter.exporter.routine(ns, r.kind, r.name, sql, stripDefiner)
    if (isSqlStandardBody(sql) || signatureUses(sql, relations)) {
      const group = out.late.get(r.name) ?? []
      group.push(last)
      out.late.set(r.name, group)
    } else out.early.push(last)
  }
}

/**
 * Stored routines, triggers and events. With `tables` given (a table-level export) only the triggers of those
 * tables are included; a whole-database dump carries everything. Statement text comes from the adapter's
 * exporter (the server's own CREATE definitions).
 */
export function routinesBody(adapter: DatabaseAdapter, routines: Routines, heading: Heading): string {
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
export async function* triggersAndEventsBody(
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
export function orderObjects(objects: LateObject[], catalog: ObjectDependency[] | null): LateObject[] {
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

/**
 * What a dump does with one of its objects as a view: nothing (a table or a sequence, or a plain view in a data-only
 * dump), write it as a table of its own, only refresh it (a materialized view in a data-only dump, in dependency
 * order), or create it.
 */
function viewPart(info: TableInfo, q: ExportQuery): 'none' | 'table' | 'refresh' | 'create' {
  if (info.kind === 'table' || info.kind === 'sequence') return 'none'
  if (q.viewsAsTables === '1' && (info.kind === 'view' || info.kind === 'materialized_view')) return 'table'
  if (q.structure === '1') return 'create'
  return info.kind === 'materialized_view' ? 'refresh' : 'none'
}

/** The statements that create a view, or null when the account may not read its definition. */
async function viewStatements(
  adapter: DatabaseAdapter,
  ns: Namespace,
  table: string,
  info: TableInfo,
  q: ExportQuery
): Promise<string[] | null> {
  let created: string[]
  try {
    created = await adapter.showCreateTable(ns, table)
  } catch (err) {
    // SHOW VIEW privilege missing: named in the dump (like routines) instead of failing the download.
    if (err instanceof AdapterError && err.code === 'PERMISSION_DENIED') return null
    throw err
  }
  const statements = created.map((stmt) => (q.stripDefiner === '1' ? adapter.exporter.withoutDefiner(stmt) : stmt))
  // Like pg_dump: a materialized view is created empty and refreshed once its sources hold their rows, so a
  // structure-only dump followed by a data-only one does not leave it stale.
  if (info.kind === 'materialized_view' && capabilities(adapter.dialect).dump.materializedViews && statements[0])
    statements[0] = `${statements[0]}\nWITH NO DATA`
  return statements
}

/** The views of a dump, as text for after the tables; `viewTables` are those written as tables of their own instead. */
export async function collectViews(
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
    const part = viewPart(info, q)
    if (part === 'table') viewTables.add(table)
    // Listed without text: the refresh below goes by it.
    else if (part === 'refresh') late.push({ kind: 'view', name: table, statements: [], text: '' })
    if (part !== 'create') continue
    const statements = await viewStatements(adapter, ns, table, info, q)
    if (statements === null) {
      unreadableViews.push(table)
      continue
    }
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

/**
 * The objects a dump covers, from one listing: the requested names (a table that vanished since the request was
 * checked aborts the transfer — it must not vanish from a "complete" dump), the sequences OWNED BY a dumped
 * table's column (pg_dump -t includes them too: the column's default names one, and dropping the table drops it,
 * so a subset dump without it could not restore), and the tables in creation order (an inheritance child after
 * its parents, multi-level).
 */
export function resolveObjects(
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
export function dropSection(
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
export async function sequenceSections(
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
      ownership.push(...statements.filter((stmt) => SEQUENCE_OWNER.test(stmt)))
      const structure = statements.filter((stmt) => !SEQUENCE_OWNER.test(stmt) && !SEQUENCE_VALUE.test(stmt))
      text += structure.map((stmt) => `${opts.ifNotExists ? ifNotExists(stmt) : stmt};\n\n`).join('')
    }
    if (opts.data) positions.push(...statements.filter((s) => SEQUENCE_VALUE.test(s)))
  }
  return { text, ownership, positions }
}
