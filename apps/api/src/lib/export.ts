import type { DatabaseAdapter } from '@tsmyadmin/adapter'
import {
  commentText,
  createNamespaceStatements,
  createTableFromColumns,
  dropTableIfExists,
  quoteIdent,
  quoteTable,
} from '@tsmyadmin/adapter'
import type { ExportQuery, Namespace, TableInfo, TableSchema } from '@tsmyadmin/shared'
import { CSV_DELIMITERS, capabilities, csvField, EXPORT_BATCH_SIZE, isGeneratedColumn } from '@tsmyadmin/shared'
import { DATA_ONLY, docOptions, htmlBody, latexBody, mediawikiBody, texyBody } from './export-documents.ts'
import { markdownBody, xmlBody, yamlBody } from './export-formats.ts'
import {
  collectRoutines,
  collectViews,
  dropSection,
  type Heading,
  ifNotExists,
  orderObjects,
  resolveObjects,
  routinesBody,
  section,
  sequenceSections,
  triggersAndEventsBody,
} from './export-objects.ts'
import { OFFICE_TYPES, type OfficeKind, officeBody } from './export-office.ts'

export const DUMP_COMPLETE_MARKER = '-- tsmyadmin dump complete'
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

/** How a JSON export is laid out: what goes between and around its parts. */
interface JsonLayout {
  open: string
  /** Between two tables, and between two rows. */
  between: string
  tableIndent: string
  colon: string
  rowIndent: string
  /** Before the first row of a table, and after its last. */
  firstRow: string
  lastRow: string
  close: string
}
const JSON_PRETTY: JsonLayout = {
  open: '{\n',
  between: ',\n',
  tableIndent: '  ',
  colon: ': ',
  rowIndent: '    ',
  firstRow: '\n',
  lastRow: '\n  ]',
  close: '\n}\n',
}
/** One line, no spaces: the smallest file, for a program rather than a person. */
const JSON_COMPACT: JsonLayout = {
  open: '{',
  between: ',',
  tableIndent: '',
  colon: ':',
  rowIndent: '',
  firstRow: '',
  lastRow: ']',
  close: '}\n',
}

async function* jsonBody(
  adapter: DatabaseAdapter,
  ns: Namespace,
  tables: string[],
  compact = false
): AsyncIterable<string> {
  const layout = compact ? JSON_COMPACT : JSON_PRETTY
  yield layout.open
  for (const [t, table] of tables.entries()) {
    yield `${t > 0 ? layout.between : ''}${layout.tableIndent}${JSON.stringify(table)}${layout.colon}[`
    let first = true
    // One chunk per batch (like CSV) rather than per row: far fewer stream pulls for large tables.
    for await (const b of adapter.iterateRows(ns, table, ITER_OPTS)) {
      if (b.rows.length === 0) continue
      const lines = b.rows.map(
        (row) =>
          `${layout.rowIndent}${JSON.stringify(Object.fromEntries(b.columns.map((c, i) => [c.name, row[i] ?? null])))}`
      )
      yield `${first ? layout.firstRow : layout.between}${lines.join(layout.between)}`
      first = false
    }
    yield first ? ']' : layout.lastRow
  }
  yield layout.close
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

/** What a dump opens with: who made it and of what, then the session it runs in. */
function sqlHeader(adapter: DatabaseAdapter, ns: Namespace, q: ExportQuery): string {
  const comments = q.comments === '1'
  const caps = capabilities(adapter.dialect)
  const schema = ns.schema ? ` / schema ${commentText(ns.schema)}` : ''
  const banner = [
    '-- tsmyadmin SQL dump',
    `-- Dialect: ${adapter.dialect}`,
    `-- Database: ${commentText(ns.database)}${schema}`,
    `-- Generated: ${new Date().toISOString()}`,
    '',
  ]
  return [
    ...(comments ? banner : []),
    // The database (or schema) the dump creates and works in.
    ...(q.createDatabase === '1' ? createNamespaceStatements(adapter.dialect, ns) : []),
    ...adapter.exporter.preamble(ns).filter((line) => comments || !line.startsWith('--')),
    ...(q.utc === '1' ? [`${caps.dump.utc.set};`] : []),
    ...(q.transaction === '1' ? [`${caps.beginTransaction};`] : []),
    '',
    '',
  ].join('\n')
}

/** What a dump is of, read before any of it is written: the objects, and the order the late ones go in. */
async function sqlObjects(
  adapter: DatabaseAdapter,
  ns: Namespace,
  tables: string[],
  q: ExportQuery,
  everything: boolean,
  listing: TableInfo[] | undefined,
  heading: Heading
) {
  const { dump } = capabilities(adapter.dialect)
  const { infos, tableOrder } = resolveObjects(listing ?? (await adapter.listTables(ns)), tables)
  // Routines go before the tables: a DEFAULT, a CHECK or a functional index may call one (PostgreSQL parses
  // string bodies only when called, see check_function_bodies in the preamble).
  const programs = q.structure === '1' && q.routines === '1'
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
  return { infos, tableOrder, programs, routines, ordered, unreadableViews, viewTables }
}

/** The statements that make a table, but for its foreign keys where those wait for every table (`deferred`). */
async function* tableStructure(
  adapter: DatabaseAdapter,
  ns: Namespace,
  schema: TableSchema,
  table: string,
  asTable: boolean,
  q: ExportQuery,
  deferred: string[]
): AsyncIterable<string> {
  if (q.dropTable === '1') yield tableDrop(adapter, ns, schema, asTable)
  const statements = asTable
    ? [createTableFromColumns(adapter.dialect, table, schema.columns)]
    : await adapter.showCreateTable(ns, table, schema)
  for (const raw of statements) {
    const stmt = q.ifNotExists === '1' ? ifNotExists(raw) : raw
    // PostgreSQL has no FOREIGN_KEY_CHECKS: constraints are emitted after every table exists and is loaded.
    if (capabilities(adapter.dialect).dump.deferForeignKeys && FK_STATEMENT.test(stmt)) deferred.push(stmt)
    else yield `${stmt};\n\n`
  }
}

/** One table (or a view written as one, `asTable`): its structure, then its rows. */
async function* tableSection(
  adapter: DatabaseAdapter,
  ns: Namespace,
  table: string,
  asTable: boolean,
  q: ExportQuery,
  heading: Heading,
  deferred: string[]
): AsyncIterable<string> {
  // Described only now (columns, keys, constraints), shared by the DDL reconstruction and the row scan.
  const schema = await adapter.describeTable(ns, table)
  yield heading(`Table: ${commentText(table)}`)
  if (q.structure === '1') yield* tableStructure(adapter, ns, schema, table, asTable, q, deferred)
  if (q.data === '1' && (schema.kind === 'table' || asTable)) yield* tableRows(adapter, ns, schema, q)
}

/** Statements under a heading; nothing where there are none. */
function* statementSection(title: string, statements: string[], heading: Heading): Generator<string> {
  if (statements.length === 0) return
  yield heading(title)
  for (const stmt of statements) yield `${stmt};\n\n`
}

/** Lines under a heading, closed by a blank one; nothing where there are none. */
function* lineSection(title: string, lines: string[], heading: Heading): Generator<string> {
  if (lines.length === 0) return
  yield heading(title)
  for (const line of lines) yield `${line}\n`
  yield '\n'
}

/** What a dump closes with: the end of its transaction, the session put back, and the marker that it is whole. */
function* sqlFooter(adapter: DatabaseAdapter, q: ExportQuery, objects: number): Generator<string> {
  const { utc } = capabilities(adapter.dialect).dump
  if (q.transaction === '1') yield 'COMMIT;\n\n'
  const postamble = [...adapter.exporter.postamble(), ...(q.utc === '1' && utc.restore ? [`${utc.restore};`] : [])]
  if (postamble.length > 0) yield `${postamble.join('\n')}\n\n`
  // Terminal marker: a dump that lacks this line was cut short (the transfer is also aborted on errors).
  yield `${DUMP_COMPLETE_MARKER} (${objects} object${objects === 1 ? '' : 's'})\n`
}

async function* sqlBody(
  adapter: DatabaseAdapter,
  ns: Namespace,
  tables: string[],
  q: ExportQuery,
  everything: boolean,
  listing?: TableInfo[]
): AsyncIterable<string> {
  const heading: Heading = q.comments === '1' ? section : () => ''
  const { dump } = capabilities(adapter.dialect)
  yield sqlHeader(adapter, ns, q)
  const deferred: string[] = []
  const structure = q.structure === '1'
  const drops = structure && q.dropTable === '1'
  const data = q.data === '1'
  const objects = await sqlObjects(adapter, ns, tables, q, everything, listing, heading)
  const { infos, ordered, viewTables } = objects
  // A view written as a table is dropped as one (the drop section names objects by their kind).
  if (drops && dump.dropsInOneSection) yield dropSection(adapter, ns, infos, ordered, heading, q.transaction === '1')
  const sequences = await sequenceSections(adapter, ns, infos, {
    structure,
    drops: drops && !dump.dropsInOneSection,
    data,
    heading,
    ifNotExists: q.ifNotExists === '1',
  })
  yield sequences.text
  if (objects.routines) yield routinesBody(adapter, objects.routines, heading)
  for (const table of [...objects.tableOrder, ...viewTables]) {
    const asTable = viewTables.has(table)
    if (infos.get(table)?.kind === 'table' || asTable)
      yield* tableSection(adapter, ns, table, asTable, q, heading, deferred)
  }
  yield* statementSection('Foreign keys', deferred, heading)
  yield* statementSection('Sequence values', sequences.positions, heading)
  yield* statementSection('Sequence ownership', sequences.ownership, heading)
  for (const o of ordered) yield o.text
  const refresh = data ? ordered.filter((o) => infos.get(o.name)?.kind === 'materialized_view') : []
  const refreshes = refresh.map((o) => `REFRESH MATERIALIZED VIEW ${quoteTable(adapter.dialect, ns, o.name)};`)
  yield* lineSection('Materialized view data', refreshes, heading)
  const skipped = objects.unreadableViews.map((v) => `-- skipped (definition not readable): view ${commentText(v)}`)
  yield* lineSection('Views', skipped, heading)
  if (objects.programs)
    yield* triggersAndEventsBody(adapter, ns, everything ? null : tables, q.stripDefiner === '1', heading)
  yield* sqlFooter(adapter, q, infos.size)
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

/** The formats that write the tables as a document, each from the same options. */
const DOCUMENTS = {
  latex: { body: latexBody, contentType: 'application/x-latex; charset=utf-8', extension: 'tex' },
  texy: { body: texyBody, contentType: 'text/plain; charset=utf-8', extension: 'texy' },
  mediawiki: { body: mediawikiBody, contentType: 'text/plain; charset=utf-8', extension: 'wiki' },
  html: { body: htmlBody, contentType: 'text/html; charset=utf-8', extension: 'html' },
  yaml: { body: yamlBody, contentType: 'application/yaml; charset=utf-8', extension: 'yaml' },
  markdown: { body: markdownBody, contentType: 'text/markdown; charset=utf-8', extension: 'md' },
} as const

function csvExport(
  adapter: DatabaseAdapter,
  ns: Namespace,
  tables: string[],
  q: ExportQuery,
  baseName: string
): ExportFile {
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

function officeExport(
  kind: OfficeKind,
  adapter: DatabaseAdapter,
  ns: Namespace,
  tables: string[],
  q: ExportQuery,
  baseName: string
): ExportFile {
  // A spreadsheet is the rows: its structure/data switches are not offered, and a sheet of columns would come back as data.
  const sheet = kind === 'ods'
  return {
    body: officeBody(kind, adapter, ns, tables, sheet ? DATA_ONLY : docOptions(q), sheet ? q.odsNull : ''),
    contentType: OFFICE_TYPES[kind],
    filename: `${baseName}.${kind}`,
  }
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
  const { format } = q
  if (format === 'csv' || format === 'csvExcel') return csvExport(adapter, ns, tables, q, baseName)
  if (format === 'ods' || format === 'odt' || format === 'docx')
    return officeExport(format, adapter, ns, tables, q, baseName)
  if (format === 'xml') {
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
  if (format === 'json') {
    return {
      body: jsonBody(adapter, ns, tables, q.jsonCompact === '1'),
      contentType: 'application/json; charset=utf-8',
      filename: `${baseName}.json`,
    }
  }
  if (format === 'sql') {
    return {
      body: sqlBody(adapter, ns, tables, q, everything, listing),
      contentType: 'application/sql; charset=utf-8',
      filename: `${baseName}.sql`,
    }
  }
  const document = DOCUMENTS[format]
  return {
    body: document.body(adapter, ns, tables, docOptions(q)),
    contentType: document.contentType,
    filename: `${baseName}.${document.extension}`,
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
