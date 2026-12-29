/**
 * Loading the rows of a file (CSV, spreadsheet, XML, wiki) into a table, which may be made from them first. The rows
 * are never held: each step that needs them (the type of each column, the widest row, the insert) reads the file again.
 */
import type { DatabaseAdapter } from '@tsmyadmin/adapter'
import { AdapterError } from '@tsmyadmin/adapter'
import type { Dialect, ImportForm, ImportResult, InputCell, Namespace, TableSchema } from '@tsmyadmin/shared'
import {
  CsvParseError,
  isBinaryDataType,
  isGeneratedColumn,
  parseColumnMapping,
  parseCsvRecords,
} from '@tsmyadmin/shared'
import { ImportValidationError } from './import.ts'
import { ColumnInference, columnNames } from './import-create.ts'
import type { RowCell, SourceRow } from './import-rows.ts'
import { paced } from './pace.ts'

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/** Rows to load, wherever they came from: the file's own header (if it has one), and the records, in order. */
export interface RowsSource {
  header: string[] | null
  /** Called more than once (a positional import counts the widest row first): each call starts again. */
  records: () => Iterable<SourceRow> | AsyncIterable<SourceRow>
  /** The result's format. */
  format: 'csv' | 'ods' | 'xml' | 'mediawiki'
}

type CsvForm = Pick<ImportForm, 'delimiter' | 'enclosure' | 'escape' | 'nullMarker'> &
  Partial<Pick<ImportForm, 'lineEnd' | 'skipBlank'>>

function* csvRows(text: string, form: CsvForm): Generator<SourceRow | null> {
  const options = {
    delimiter: form.delimiter,
    quote: form.enclosure,
    escape: form.escape,
    lineEnd: form.lineEnd ?? 'auto',
  }
  const skipBlank = form.skipBlank !== '0'
  for (const r of parseCsvRecords(text, options)) {
    // Blank lines (a common artefact of hand-edited files) carry no row; they are skipped like LOAD DATA does,
    // unless asked to keep them (then a blank line is a row whose first field is empty).
    const blank = r.fields.length === 1 && r.fields[0] === '' && !r.quoted[0]
    yield skipBlank && blank
      ? null
      : { line: r.line, cells: r.fields.map((v, i) => (v === form.nullMarker && !r.quoted[i] ? null : v)) }
  }
}

/** A CSV file as rows: a value is NULL when it is the marker written without quotes (a quoted one is the text). */
export function csvSource(text: string, form: CsvForm): RowsSource {
  return { header: null, format: 'csv', records: () => paced(csvRows(text, form)) }
}

const cellText = (cell: RowCell | undefined): string | null =>
  cell === undefined || cell === null
    ? null
    : typeof cell === 'string'
      ? cell
      : Buffer.from(cell.base64, 'base64').toString('utf8')

/** The rows of a table read from a spreadsheet, XML or wiki file are loaded like a CSV's. */
export async function importCsv(
  adapter: DatabaseAdapter,
  ns: Namespace,
  form: ImportForm,
  text: string
): Promise<ImportResult> {
  return importRows(adapter, ns, form, csvSource(text, form))
}

export async function importRows(
  adapter: DatabaseAdapter,
  ns: Namespace,
  form: ImportForm,
  source: RowsSource
): Promise<ImportResult> {
  const made = { table: false }
  try {
    return await loadRows(adapter, ns, form, source, made)
  } catch (err) {
    // The table was made for this file and nothing was loaded into it: leave no empty table that turns a retry into
    // "exists already".
    if (made.table && form.table) {
      await adapter
        .executeSql(ns, adapter.ddl.build(ns, { op: 'dropTable', table: form.table, kind: 'table' }).join(';\n'), {
          maxRows: 1,
          timeoutMs: 60_000,
          stopOnError: true,
        })
        .catch(() => undefined)
    }
    if (err instanceof CsvParseError)
      throw new ImportValidationError('CSV_UNTERMINATED_QUOTE', err.message, { line: err.line })
    throw err
  }
}

async function firstRecord(source: RowsSource): Promise<SourceRow> {
  for await (const r of source.records()) return r
  throw new ImportValidationError('CSV_EMPTY', 'The CSV file is empty')
}

/** Makes `table` with the columns of the file, each of the narrowest type that every value of it fits. */
async function createTable(
  adapter: DatabaseAdapter,
  ns: Namespace,
  table: string,
  source: RowsSource,
  header: string[] | null,
  headerConsumed: boolean
): Promise<{ names: string[]; created: { name: string; dataType: string }[] }> {
  if ((await adapter.listTables(ns)).some((t) => t.name === table))
    throw new ImportValidationError('TABLE_EXISTS', `The table ${table} exists already`, { table })
  const inference = new ColumnInference()
  let isHeader = headerConsumed
  for await (const r of source.records()) {
    if (!isHeader) inference.add(r.cells)
    isHeader = false
  }
  const names = columnNames(header, Math.max(header?.length ?? 0, inference.width), adapter.dialect)
  const columns = inference.columns(names, adapter.dialect)
  const statements = adapter.ddl.build(ns, { op: 'createTable', table, columns, primaryKey: [] })
  const outcome = await adapter.executeSql(ns, statements.join(';\n'), {
    maxRows: 1,
    timeoutMs: 60_000,
    stopOnError: true,
  })
  const failure = outcome.find((r) => r.kind === 'error')
  if (failure?.kind === 'error')
    throw new ImportValidationError('CREATE_INVALID_NAME', `The table could not be created: ${failure.message}`, {
      name: table,
      message: failure.message,
    })
  return { names, created: columns.map((c) => ({ name: c.name, dataType: c.dataType })) }
}

/** Where the fields of a row go. */
interface Layout {
  /** The table's columns, in the order of the fields that fill them. */
  columns: string[]
  /** Where each column's value is in the file's row: the fields themselves, but for those the mapping leaves out. */
  fieldOf: number[]
  /** How many fields a row of the file may have. */
  fieldCount: number
}

/** The columns the names of a header (or a mapping, where a blank leaves the field out) stand for. */
function namedLayout(header: string[], mapped: boolean, schema: TableSchema): Layout {
  const known = new Set(schema.columns.map((c) => c.name))
  // MySQL column names are case-insensitive; PostgreSQL's are not, unless the header matches exactly one column.
  const matches = (name: string): string[] =>
    known.has(name)
      ? [name]
      : schema.columns.filter((c) => c.name.toLowerCase() === name.toLowerCase()).map((c) => c.name)
  const fieldOf = header.map((_, j) => j).filter((j) => !mapped || (header[j] ?? '').trim() !== '')
  const names = fieldOf.map((j) => header[j] ?? '')
  const hits = names.map(matches)
  const vague = names.filter((_, i) => (hits[i]?.length ?? 0) > 1)
  if (vague.length > 0) {
    throw new ImportValidationError(
      'CSV_AMBIGUOUS_COLUMNS',
      `Header column(s) match several table columns (case differs): ${vague.join(', ')}`,
      { columns: vague.slice(0, 5).join(', ') }
    )
  }
  const columns = hits.flat()
  const duplicates = columns.filter((c, i) => columns.indexOf(c) !== i)
  if (duplicates.length > 0) {
    throw new ImportValidationError('CSV_DUPLICATE_COLUMNS', `Header names a column twice: ${duplicates.join(', ')}`, {
      columns: [...new Set(duplicates)].slice(0, 5).join(', '),
    })
  }
  const unknown = names.filter((_, i) => hits[i]?.length === 0)
  if (unknown.length > 0) {
    // Bounded: a wrong file (a .sql renamed .csv, a binary) would otherwise echo its whole first line back.
    const shown = unknown.slice(0, 5).map((c) => (c === '' ? '(empty)' : c.length > 64 ? `${c.slice(0, 64)}…` : c))
    const more = unknown.length > shown.length ? ` (+${unknown.length - shown.length})` : ''
    throw new ImportValidationError('CSV_UNKNOWN_COLUMNS', `Unknown column(s) in header: ${shown.join(', ')}${more}`, {
      columns: `${shown.join(', ')}${more}`,
    })
  }
  return { columns, fieldOf, fieldCount: header.length }
}

/** As many table columns as the widest row (a short row is padded with NULL, the rest keep their defaults). */
async function positionalLayout(source: RowsSource, schema: TableSchema): Promise<Layout> {
  let width = 0
  for await (const r of source.records()) width = Math.max(width, r.cells.length)
  const columns = schema.columns.slice(0, width).map((c) => c.name)
  return { columns, fieldOf: columns.map((_, j) => j), fieldCount: columns.length }
}

/** A column that is written, and the field of the file it is written from. */
interface TargetColumn {
  name: string
  field: number
  binary: boolean
}

function targetColumns(layout: Layout, schema: TableSchema, dialect: Dialect) {
  const known = new Map(schema.columns.map((c) => [c.name, c]))
  // Generated columns are the server's to compute: the header may name them (a CSV export does), the INSERT may not.
  const skipped = layout.columns.filter((c) => isGeneratedColumn(known.get(c)?.extra ?? ''))
  const target: TargetColumn[] = []
  for (const [j, name] of layout.columns.entries()) {
    if (skipped.includes(name)) continue
    const dataType = known.get(name)?.dataType
    // Binary columns are exported as base64 (see csvField) and must come back as binary cells, not as that text.
    const binary = dataType !== undefined && isBinaryDataType(dataType, dialect)
    target.push({ name, field: layout.fieldOf[j] ?? j, binary })
  }
  return { target, skipped, overriding: target.some((c) => known.get(c.name)?.extra === 'identity always') }
}

/** The value of a field as its column takes it. */
function inputCell(value: RowCell | undefined, column: TargetColumn, line: number): InputCell {
  if (value === undefined || value === null) return null
  // Bytes from an XML export: a binary column takes them, any other column takes their text.
  if (typeof value !== 'string') return column.binary ? { $bin: value.base64 } : cellText(value)
  if (!column.binary) return value
  if (BASE64.test(value)) return { $bin: value }
  throw new ImportValidationError('CSV_BINARY', `Line ${line}: column ${column.name} expects base64 binary data`, {
    line,
    column: column.name,
  })
}

/** How many of the last rows handed to the insert keep their line: far more than one of its statements holds. */
const KEPT_LINES = 10_000

/** The line of the file each row came from, for the message of a failed insert: only of the latest rows. */
class RowLines {
  private lines: number[] = []
  private dropped = 0

  add(line: number): void {
    this.lines.push(line)
    if (this.lines.length < 2 * KEPT_LINES) return
    this.lines = this.lines.slice(KEPT_LINES)
    this.dropped += KEPT_LINES
  }

  /** The line of the row at `index` (counted from the first), or its number where it is not known. */
  of(index: number): number {
    return this.lines[index - this.dropped] ?? index + 1
  }
}

/** The error of a failed insert, by the lines of the file it names. */
function rowsFailure(err: AdapterError, rows: readonly [number, number], lines: RowLines): ImportValidationError {
  const from = lines.of(rows[0])
  const to = lines.of(rows[1])
  const message = err.detail ?? err.message
  return rows[0] === rows[1]
    ? new ImportValidationError('CSV_ROW_FAILED', `Line ${from}: ${message}`, { line: from, message })
    : new ImportValidationError('CSV_ROWS_FAILED', `Lines ${from}–${to}: ${message}`, { from, to, message })
}

async function loadRows(
  adapter: DatabaseAdapter,
  ns: Namespace,
  form: ImportForm,
  source: RowsSource,
  made: { table: boolean }
): Promise<ImportResult> {
  const table = form.table
  if (!table) throw new ImportValidationError('CSV_NO_TABLE', 'CSV import requires a target table')
  const started = performance.now()
  const first = await firstRecord(source)
  // A file that names its columns itself (XML) needs no header row; one that does not (CSV without a header) is positional.
  const headerConsumed = source.header === null && form.header === '1'
  let header = headerConsumed ? first.cells.map((c) => (cellText(c) ?? '').trim()) : source.header
  // The columns the fields go into, when the user named them: they take the place of the header's names. A table
  // made from the file keeps the file's own names (there is nothing to map to yet).
  const mapping = form.createTable === '1' ? null : parseColumnMapping(form.columns)
  if (mapping !== null) header = mapping
  let created: { name: string; dataType: string }[] | undefined
  if (form.createTable === '1') {
    const outcome = await createTable(adapter, ns, table, source, header, headerConsumed)
    made.table = true
    created = outcome.created
    header = outcome.names
  }
  const schema = await adapter.describeTable(ns, table)
  const layout =
    header === null ? await positionalLayout(source, schema) : namedLayout(header, mapping !== null, schema)
  const { target, skipped, overriding } = targetColumns(layout, schema, adapter.dialect)
  if (target.length === 0) throw new ImportValidationError('CSV_NO_COLUMNS', 'No columns to import')
  const lines = new RowLines()
  let skippedRows = 0
  async function* rows(): AsyncGenerator<InputCell[]> {
    let isHeader = headerConsumed
    for await (const r of source.records()) {
      if (isHeader) isHeader = false
      else if (skippedRows < form.skip) skippedRows++
      else {
        if (r.cells.length > layout.fieldCount) {
          throw new ImportValidationError(
            'CSV_FIELD_COUNT',
            `Line ${r.line} has ${r.cells.length} fields but ${layout.fieldCount} columns`,
            { line: r.line, fields: r.cells.length, columns: layout.fieldCount }
          )
        }
        const cells = target.map((c) => inputCell(r.cells[c.field], c, r.line))
        lines.add(r.line)
        yield cells
      }
    }
  }
  const columns = target.map((c) => c.name)
  let result: { affectedRows: number; warnings?: string[] }
  try {
    result = await adapter.insertRows(ns, table, columns, rows(), {
      overriding,
      ...(form.onDuplicate !== 'error' ? { onDuplicate: form.onDuplicate, keyColumns: schema.primaryKey } : {}),
    })
  } catch (err) {
    if (err instanceof AdapterError && err.rows) throw rowsFailure(err, err.rows, lines)
    throw err
  }
  return {
    format: source.format,
    table,
    columns,
    skippedColumns: skipped,
    inserted: result.affectedRows,
    warnings: result.warnings ?? [],
    ...(created ? { created } : {}),
    skipped: skippedRows,
    durationMs: Math.round(performance.now() - started),
  }
}
