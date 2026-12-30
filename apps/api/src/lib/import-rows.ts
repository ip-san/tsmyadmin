import type { RowCell } from '@tsmyadmin/shared'
import { utf8Steps } from './decode.ts'
import { pacedResult } from './pace.ts'
import { MAX_UNPACKED, readZip, UnpackLimitError } from './zip.ts'

/**
 * Rows read from a file that is not CSV: an OpenDocument spreadsheet, an XML export (this tool's or phpMyAdmin's),
 * or a MediaWiki table. Each comes out as the same thing — an optional header, then rows of text (or NULL) — so the
 * importer treats them all alike. XML is read by a tokenizer that never expands an entity it was not given, so a
 * hostile file cannot pull in another file or grow without bound. No reader holds the rows: a first pass finds the tables,
 * and each use of a table's rows reads the file again.
 */

/** A value of a cell: text, NULL, or bytes as base64 (an XML export carries binary that way). */
export type { RowCell }

export interface SourceRow {
  /** 1-based line of the file (ODS: the row number of the sheet). */
  line: number
  cells: RowCell[]
}

export class RowsParseError extends Error {
  constructor(
    readonly kind: 'NO_SHEET' | 'PARSE' | 'TOO_MANY_CELLS',
    message: string,
    readonly params: Record<string, string> = {}
  ) {
    super(message)
    this.name = 'RowsParseError'
  }
}

const MAX_CELLS_PER_ROW = 5000

/**
 * The most a file's rows may come to, in cells (each row counted as one more): a few hundred bytes can claim a value
 * repeated over a billion rows, or name another column in every row of a table. A file that writes each cell out
 * reaches the limit on its unpacked size (256 MB) before this one: the shortest row of one cell takes some 37 bytes.
 */
export const MAX_CELLS = 20_000_000

/** Counts what the rows of one file come to, before they are made; refuses the file once it is more than `max`. */
function cellBudget(max = MAX_CELLS): (rows: number, width: number) => void {
  let used = 0
  return (rows, width) => {
    used += rows * (width + 1)
    if (used > max)
      throw new RowsParseError('TOO_MANY_CELLS', `The file holds more than ${max} cells`, {
        max: String(max),
      })
  }
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
/** `&amp;` and its like, and numeric references. Any other entity is left as written (never expanded). */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name.startsWith('#')) {
      const code = name[1] === 'x' || name[1] === 'X' ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1))
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    return ENTITIES[name] ?? whole
  })
}

type XmlEvent =
  | { type: 'start'; name: string; attrs: Record<string, string>; selfClosing: boolean }
  | { type: 'end'; name: string }
  | { type: 'text'; text: string }

/** An opening or closing tag with its attributes, matched at one position (sticky), so a failed match costs one tag. */
const TAG = /<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/y
const ATTR = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g

/**
 * The events of an XML document, in order. Comments, processing instructions and a DOCTYPE are skipped. A hand-written
 * scan (`indexOf` for each terminator) rather than one big pattern: an unterminated `<!--` repeated a hundred thousand
 * times would make a lazy pattern rescan the rest of the file each time.
 */
function* xmlEvents(xml: string): Generator<XmlEvent> {
  const at = { i: 0 }
  while (at.i < xml.length) {
    // Where the next piece starts is settled before its events go out: the tag pattern is shared, and whoever takes
    // an event may read another document.
    const event = eventAt(xml, at)
    if (event === null) continue
    yield event
    if (selfClosed(event)) yield { type: 'end', name: event.name }
  }
}

/** The event of the piece that starts at `at.i` (null for one that is skipped), moving `at.i` past the piece. */
function eventAt(xml: string, at: { i: number }): XmlEvent | null {
  const i = at.i
  if (xml[i] !== '<') {
    const end = endOf(xml.indexOf('<', i), xml)
    at.i = end
    return { type: 'text', text: decodeEntities(xml.slice(i, end)) }
  }
  const past = pastMarkup(xml, i)
  if (past !== null) {
    at.i = past
    return null
  }
  if (xml.startsWith('<![CDATA[', i)) {
    const end = endOf(xml.indexOf(']]>', i + 9), xml)
    at.i = Math.min(end + 3, xml.length)
    return { type: 'text', text: xml.slice(i + 9, end) }
  }
  TAG.lastIndex = i
  const tag = TAG.exec(xml)
  at.i = tag ? TAG.lastIndex : i + 1
  return tag ? tagEvent(tag) : null
}

/** A place `indexOf` found, or the end of the document where it found none. */
const endOf = (found: number, xml: string) => (found < 0 ? xml.length : found)

/** Where what ends with `end` ends, looked for from `from`; the end of the document when it never does. */
function skipTo(xml: string, from: number, end: string): number {
  const at = xml.indexOf(end, from)
  return at < 0 ? xml.length : at + end.length
}

/** Where a comment, a processing instruction or a declaration that starts at `i` ends; null when none starts there. */
function pastMarkup(xml: string, i: number): number | null {
  if (xml.startsWith('<!--', i)) return skipTo(xml, i + 4, '-->')
  if (xml.startsWith('<?', i)) return skipTo(xml, i + 2, '?>')
  if (xml.startsWith('<![CDATA[', i)) return null
  return xml.startsWith('<!', i) ? skipTo(xml, i + 2, '>') : null
}

const selfClosed = (event: XmlEvent): event is XmlEvent & { type: 'start' } =>
  event.type === 'start' && event.selfClosing

/** The event of one tag: its end, or its start (a tag that closes itself ends right after). */
function tagEvent(m: RegExpExecArray): XmlEvent {
  const name = m[2] as string
  if (m[1] === '/') return { type: 'end', name }
  const attrs: Record<string, string> = {}
  for (const a of (m[3] ?? '').matchAll(ATTR)) attrs[a[1] as string] = decodeEntities(a[2] ?? a[3] ?? '')
  return { type: 'start', name, attrs, selfClosing: m[4] === '/' }
}

/** Adds `value` to a row `times` times, up to the most cells a row may have. */
function addCells(row: RowCell[], value: RowCell, times: number): void {
  const end = Math.min(row.length + times, MAX_CELLS_PER_ROW)
  while (row.length < end) row.push(value)
}

/** How a file's rows are read where a format leaves a choice. */
export interface ReadOptions {
  /** A blank row is not a row of the file (default). Off: it is one with no values. */
  skipBlank?: boolean
  /** ODS and XML: the most cells the rows may come to (`MAX_CELLS`). */
  maxCells?: number
  /** ODS: read a percentage, currency amount or date as it is shown instead of as the number / date it holds. */
  odsText?: { percentage?: boolean; currency?: boolean; date?: boolean }
}

/** The attribute that holds a cell's value, by the type the cell says it has. */
const ODS_VALUE_ATTRIBUTE: Readonly<Record<string, string>> = {
  float: 'office:value',
  percentage: 'office:value',
  currency: 'office:value',
  date: 'office:date-value',
  time: 'office:time-value',
  boolean: 'office:boolean-value',
  string: 'office:string-value',
}

/** The XML of an OpenDocument spreadsheet's cells, opened without holding the other requests up. */
export async function odsContent(bytes: Uint8Array): Promise<string> {
  try {
    const file = readZip(bytes).find((f) => f.name === 'content.xml')
    if (!file) throw new Error('content.xml is missing')
    return await pacedResult(utf8Steps(await file.read(MAX_UNPACKED), false))
  } catch (err) {
    if (err instanceof UnpackLimitError) throw err
    throw new RowsParseError('PARSE', err instanceof Error ? err.message : String(err), {
      message: err instanceof Error ? err.message : String(err),
    })
  }
}

interface OdsCell {
  value: RowCell
  /** How many columns in a row hold it. */
  repeat: number
  /** Its value is its paragraphs, which follow, not `value`. */
  typed: boolean
}

function odsCell(attrs: Record<string, string>, shown: NonNullable<ReadOptions['odsText']>): OdsCell {
  const type = attrs['office:value-type']
  // As it is shown: the cell's own paragraphs, read like a string's.
  const asShown =
    (type === 'percentage' && shown.percentage === true) ||
    (type === 'currency' && shown.currency === true) ||
    (type === 'date' && shown.date === true)
  const value = asShown || type === undefined ? null : (attrs[ODS_VALUE_ATTRIBUTE[type] ?? ''] ?? null)
  return {
    value,
    repeat: Math.max(Number(attrs['table:number-columns-repeated'] ?? 1) || 1, 1),
    typed: (type === 'string' && value === null) || asShown,
  }
}

/** How often a reader that has no row to hand over says so (see `paced`), in events or lines of the file. */
const STEP = 1000

/**
 * A table of a file. Its rows are not held: `records` reads the file again from the start, as often as it is called
 * (`null` where it has no row to hand over yet, see `paced`).
 */
export interface FileTable {
  name: string
  header: string[] | null
  records: () => Iterable<SourceRow | null>
}

/** A row and which table of the file (by its position) it is of. */
interface TableRow {
  table: number
  row: SourceRow
}

function* rowsOf(rows: Iterable<TableRow | null>, table: number): Generator<SourceRow | null> {
  for (const r of rows) yield r?.table === table ? r.row : null
}

/** Reads the cells of an OpenDocument spreadsheet, handing over each row as it ends. */
class OdsReader {
  readonly sheets: string[] = []
  private readonly skipBlank: boolean
  private readonly shown: NonNullable<ReadOptions['odsText']>
  private readonly spend: ReturnType<typeof cellBudget>
  /** How many rows of the sheet are behind the reader, and the last one it handed over. */
  private rowNumber = 0
  private lastLine = 0
  private row: RowCell[] | null = null
  private rowRepeat = 1
  /** Empty cells since the row's last value. */
  private gap = 0
  private cell: OdsCell | null = null
  private paragraphs: string[] = []
  /** The text of the paragraph being read; null outside one. */
  private paragraph: string | null = null
  // What the file writes as a count (runs of spaces, copies of a row or cell): its unpacked size says nothing of it.
  private spaces = 0
  private copied = 0

  constructor(options: ReadOptions) {
    this.skipBlank = options.skipBlank !== false
    this.shown = options.odsText ?? {}
    this.spend = cellBudget(options.maxCells)
  }

  *read(content: string): Generator<TableRow | null> {
    let events = 0
    for (const e of xmlEvents(content)) {
      if (++events % STEP === 0) yield null
      if (e.type === 'start') this.open(e.name, e.attrs)
      else if (e.type === 'text') this.addText(e.text)
      else if (e.name === 'table:table-row') yield* this.finishRow()
      else this.close(e.name)
    }
  }

  private open(name: string, attrs: Record<string, string>): void {
    switch (name) {
      case 'table:table':
        this.sheets.push(attrs['table:name'] ?? `Sheet${this.sheets.length + 1}`)
        this.rowNumber = 0
        this.lastLine = 0
        break
      case 'table:table-row':
        this.row = []
        this.gap = 0
        this.rowRepeat = Math.max(Number(attrs['table:number-rows-repeated'] ?? 1) || 1, 1)
        break
      case 'table:table-cell':
      case 'table:covered-table-cell':
        this.cell = odsCell(attrs, this.shown)
        this.paragraphs = []
        break
      case 'text:p':
      case 'text:h':
        this.paragraph = ''
        break
      case 'text:s':
        this.addSpaces(Number(attrs['text:c'] ?? 1) || 1)
        break
      case 'text:tab':
        this.addText('\t')
        break
      case 'text:line-break':
        this.addText('\n')
        break
    }
  }

  private close(name: string): void {
    switch (name) {
      case 'text:p':
      case 'text:h':
        if (this.paragraph !== null) this.paragraphs.push(this.paragraph)
        this.paragraph = null
        break
      case 'table:table-cell':
      case 'table:covered-table-cell':
        this.finishCell()
        break
    }
  }

  private addText(text: string): void {
    if (this.paragraph !== null) this.paragraph += text
  }

  private addSpaces(count: number): void {
    const blanks = ' '.repeat(Math.min(Math.max(count, 1), 1000))
    this.spaces += blanks.length
    if (this.spaces > MAX_UNPACKED) throw new UnpackLimitError('The runs of spaces unpack past the limit')
    this.addText(blanks)
  }

  private finishCell(): void {
    const { cell, row } = this
    this.cell = null
    if (!cell || !row) return
    // A string cell's value is its paragraphs; an empty one is NULL, as an unfilled cell is.
    const text = cell.typed ? this.paragraphs.join('\n') : cell.value
    // Empty cells are only counted: a gap in the middle is columns, made with the value that follows it, and the
    // padding at the end of a row is not.
    if (text === null || text === '') this.gap += cell.repeat
    else if (row.length + this.gap < MAX_CELLS_PER_ROW) {
      addCells(row, null, this.gap)
      addCells(row, text, cell.repeat)
      this.gap = 0
    }
  }

  private *finishRow(): Generator<TableRow> {
    const { row: cells, rowNumber, rowRepeat } = this
    const table = this.sheets.length - 1
    if (table < 0 || !cells) return
    this.row = null
    this.rowNumber += rowRepeat
    // Empty rows are only counted (a sheet is padded to a million): where they are kept, the next row that holds a
    // value hands over those before it, so the padding after the last one is never made.
    if (cells.length === 0) return
    if (!this.skipBlank) {
      this.spend(rowNumber - this.lastLine, 0)
      for (let line = this.lastLine + 1; line <= rowNumber; line++) yield { table, row: { line, cells: [] } }
    }
    this.spend(rowRepeat, cells.length)
    // The copies share the text here; the statements that insert them do not.
    this.copied += rowRepeat * cells.reduce<number>((n, v) => n + (typeof v === 'string' ? v.length : 0), 0)
    if (this.copied > MAX_UNPACKED) throw new UnpackLimitError('The copies of a row unpack past the limit')
    for (let r = 1; r <= rowRepeat; r++) yield { table, row: { line: rowNumber + r, cells } }
    this.lastLine = rowNumber + rowRepeat
  }
}

/** The sheets of an OpenDocument spreadsheet, each as rows of text (a value's own text, dates and numbers included). */
export function* odsTables(content: string, options: ReadOptions = {}): Generator<null, FileTable[]> {
  const survey = new OdsReader(options)
  for (const _ of survey.read(content)) yield null
  return survey.sheets.map((name, i) => ({
    name,
    header: null,
    records: () => rowsOf(new OdsReader(options).read(content), i),
  }))
}

/** Which of the named things is meant: by name, or by 1-based number, or the first. */
export function pickSheet<T extends { name: string }>(sheets: T[], wanted: string | undefined): T {
  if (sheets.length === 0) throw new RowsParseError('NO_SHEET', 'The file holds no table', { sheet: wanted ?? '' })
  if (wanted === undefined || wanted.trim() === '') return sheets[0] as T
  const byName = sheets.find((s) => s.name === wanted)
  const number = /^\d+$/.test(wanted.trim()) ? sheets[Number(wanted) - 1] : undefined
  const found = byName ?? number
  if (!found) throw new RowsParseError('NO_SHEET', `No sheet or table named ${wanted}`, { sheet: wanted })
  return found
}

interface XmlRow {
  table: string
  line: number
  cells: Map<string, RowCell>
}

/** What is open while an XML export is read: the table, the row and the column an event belongs to. */
class XmlReader {
  /** The tables that had a row so far: one without a name is numbered after them. */
  readonly seen = new Set<string>()
  table = ''
  private direct: Map<string, RowCell> | null = null
  private rowCells: Map<string, RowCell> | null = null
  private column: { name: string; isNull: boolean; base64: boolean; text: string } | null = null
  /** This tool's export may hold a table's structure (its columns as `<column>` elements): not rows. */
  private inStructure = false

  /** Takes one event; gives the cells of the row it ended, if it ended one. */
  take(e: XmlEvent): Map<string, RowCell> | null {
    if (e.type === 'text') {
      if (this.column) this.column.text += e.text
      return null
    }
    if (e.name === 'structure') {
      this.inStructure = e.type === 'start'
      return null
    }
    if (e.type === 'start') {
      this.open(e.name, e.attrs)
      return null
    }
    return this.close(e.name)
  }

  private open(name: string, attrs: Record<string, string>): void {
    if (name === 'table') {
      this.table = attrs.name ?? `table${this.seen.size + 1}`
      this.direct = new Map()
    } else if (name === 'row') this.rowCells = new Map()
    else if (name === 'column' && attrs.name !== undefined && !this.inStructure)
      this.column = { name: attrs.name, isNull: attrs.null === 'true', base64: attrs.encoding === 'base64', text: '' }
  }

  private close(name: string): Map<string, RowCell> | null {
    const column = this.column
    if (name === 'column' && column) {
      const target = this.rowCells ?? this.direct
      target?.set(column.name, column.isNull ? null : column.base64 ? { base64: column.text.trim() } : column.text)
      this.column = null
      return null
    }
    if (name === 'row') {
      const ended = this.rowCells
      this.rowCells = null
      return ended
    }
    if (name !== 'table') return null
    // A `<table>` that holds `<row>` elements has no columns of its own: only phpMyAdmin's form does.
    const ended = this.direct && this.direct.size > 0 ? this.direct : null
    this.direct = null
    return ended
  }
}

/** The rows of every table of an XML export, in the order of the file. */
function* xmlRows(xml: string, options: ReadOptions): Generator<XmlRow | null> {
  const skipBlank = options.skipBlank !== false
  const reader = new XmlReader()
  let line = 0
  let events = 0
  for (const e of xmlEvents(xml)) {
    if (++events % STEP === 0) yield null
    const ended = reader.take(e)
    if (ended && (ended.size > 0 || !skipBlank)) {
      reader.seen.add(reader.table)
      yield { table: reader.table, line: ++line, cells: ended }
    }
  }
}

/**
 * Tables of an XML export. Both forms are read: this tool's (`<table name><row><column name>…`) and
 * phpMyAdmin's (`<table name><column name>…` — one `<table>` element per row). `null="true"` is NULL and
 * `encoding="base64"` carries bytes.
 */
export function* xmlTables(xml: string, options: ReadOptions = {}): Generator<null, FileTable[]> {
  const tables = new Map<string, { columns: Set<string>; rows: number }>()
  for (const r of xmlRows(xml, options)) {
    yield null
    if (!r) continue
    const t = tables.get(r.table) ?? { columns: new Set<string>(), rows: 0 }
    tables.set(r.table, t)
    for (const name of r.cells.keys()) t.columns.add(name)
    t.rows++
  }
  // A row that lacks a column the table has elsewhere is NULL there: every row is as wide as its table.
  const spend = cellBudget(options.maxCells)
  for (const t of tables.values()) spend(t.rows, t.columns.size)
  return [...tables].map(([name, { columns }]) => {
    const header = [...columns]
    return {
      name,
      header,
      *records() {
        for (const r of xmlRows(xml, options))
          yield r?.table === name ? { line: r.line, cells: header.map((h) => r.cells.get(h) ?? null) } : null
      },
    }
  })
}

/** An unquoted value ends at a blank (it may hold `=`): were that optional, the ways to read `a=b=c…` would double with each. */
const WIKI_ATTRIBUTES = /^\s*(?:[\w-]+\s*=\s*(?:"[^"]*"\s*|'[^']*'\s*|[^\s"'|]+(?:\s+|$)))+$/
const wikiText = (raw: string): RowCell => {
  const text = decodeEntities(raw.trim().replace(/<br\s*\/?>/gi, '\n'))
  return text === "''NULL''" ? null : text
}

/** A cell as written after its `|` / `!`: the text, without the `style="…" |` a wiki may put before it. */
function wikiCell(part: string): string {
  const bar = part.indexOf('|')
  return bar > 0 && WIKI_ATTRIBUTES.test(part.slice(0, bar)) ? part.slice(bar + 1) : part
}

function* linesOf(text: string): Generator<string> {
  let from = 0
  for (const m of text.matchAll(/\r\n|\r|\n/g)) {
    yield text.slice(from, m.index)
    from = m.index + m[0].length
  }
  yield text.slice(from)
}

type WikiTable = { name: string; header: string[] | null }

/** What is open while MediaWiki markup is read: the table and the row a line belongs to. */
class WikiReader {
  private table: WikiTable | null = null
  private row: RowCell[] | null = null
  private headerRow: string[] | null = null
  private rowLine = 0

  constructor(
    private readonly tables: WikiTable[],
    private readonly skipBlank: boolean
  ) {}

  /** Ends the row being read: the row, where it is one of the table's. */
  private finish(): TableRow | null {
    const cells = this.row
    const names = this.headerRow
    this.row = null
    this.headerRow = null
    if (names && this.table && !this.table.header) this.table.header = names
    else if (this.table && cells && (cells.length > 0 || !this.skipBlank))
      return { table: this.tables.length - 1, row: { line: this.rowLine, cells } }
    return null
  }

  /** Takes one line; gives what it ended (a row, or null for a row that is none), or undefined when it ended nothing. */
  take(line: string, number: number): TableRow | null | undefined {
    if (line.startsWith('{|')) {
      this.table = { name: `table${this.tables.length + 1}`, header: null }
      this.tables.push(this.table)
      this.row = null
      this.headerRow = null
      return undefined
    }
    const table = this.table
    if (!table) return undefined
    if (line.startsWith('|}')) {
      const ended = this.finish()
      this.table = null
      return ended
    }
    if (line.startsWith('|+')) table.name = String(wikiText(line.slice(2)) ?? table.name)
    else if (line.startsWith('|-')) {
      const ended = this.finish()
      this.row = []
      this.rowLine = number
      return ended
    } else this.cells(line, number)
    return undefined
  }

  /** A line of header cells, of cells, or of a cell's text going on. */
  private cells(line: string, number: number): void {
    if (line.startsWith('!')) {
      const names = line.slice(1).split('!!')
      this.headerRow = [...(this.headerRow ?? []), ...names.map((p) => String(wikiText(wikiCell(p)) ?? ''))]
      this.row ??= []
      this.rowLine ||= number
    } else if (line.startsWith('|')) {
      this.row ??= []
      if (this.rowLine === 0 || this.row.length === 0) this.rowLine = number
      for (const p of line.slice(1).split('||')) this.row.push(wikiText(wikiCell(p)))
    } else if (this.row && this.row.length > 0 && line !== '') {
      // A cell's text goes on over several lines.
      const last: RowCell | undefined = this.row.at(-1)
      this.row[this.row.length - 1] = typeof last === 'string' ? `${last}\n${wikiText(line) as string}` : wikiText(line)
    }
  }
}

/**
 * The rows of every table of MediaWiki markup, in the order of the file. `tables` takes the tables as they open; their
 * names and headers are complete only at the end.
 */
function* wikiRows(text: string, options: ReadOptions, tables: WikiTable[]): Generator<TableRow | null> {
  const reader = new WikiReader(tables, options.skipBlank !== false)
  let number = 0
  for (const raw of linesOf(text)) {
    if (++number % STEP === 0) yield null
    const ended = reader.take(raw.trimEnd(), number)
    if (ended !== undefined) yield ended
  }
}

/** The tables of MediaWiki markup: `{|` … `|}`, rows by `|-`, header cells `!`, cells `|` (or `||` on one line). */
export function* wikiTables(text: string, options: ReadOptions = {}): Generator<null, FileTable[]> {
  const tables: { name: string; header: string[] | null }[] = []
  for (const _ of wikiRows(text, options, tables)) yield null
  return tables.map((t, i) => ({ ...t, records: () => rowsOf(wikiRows(text, options, []), i) }))
}
