import type { RowCell } from '@tsmyadmin/shared'
import { MAX_UNPACKED, readZip, UnpackLimitError } from './zip.ts'

/**
 * Rows read from a file that is not CSV: an OpenDocument spreadsheet, an XML export (this tool's or phpMyAdmin's),
 * or a MediaWiki table. Each comes out as the same thing — an optional header, then rows of text (or NULL) — so the
 * importer treats them all alike. XML is read by a tokenizer that never expands an entity it was not given, so a
 * hostile file cannot pull in another file or grow without bound.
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
  const skipTo = (from: number, end: string) => {
    const at = xml.indexOf(end, from)
    return at < 0 ? xml.length : at + end.length
  }
  let i = 0
  while (i < xml.length) {
    if (xml[i] !== '<') {
      const next = xml.indexOf('<', i)
      const end = next < 0 ? xml.length : next
      yield { type: 'text', text: decodeEntities(xml.slice(i, end)) }
      i = end
    } else if (xml.startsWith('<!--', i)) i = skipTo(i + 4, '-->')
    else if (xml.startsWith('<?', i)) i = skipTo(i + 2, '?>')
    else if (xml.startsWith('<![CDATA[', i)) {
      const end = xml.indexOf(']]>', i + 9)
      yield { type: 'text', text: xml.slice(i + 9, end < 0 ? xml.length : end) }
      i = end < 0 ? xml.length : end + 3
    } else if (xml.startsWith('<!', i)) i = skipTo(i + 2, '>')
    else {
      TAG.lastIndex = i
      const m = TAG.exec(xml)
      if (!m) {
        i++
        continue
      }
      const name = m[2] as string
      if (m[1] === '/') yield { type: 'end', name }
      else {
        const attrs: Record<string, string> = {}
        for (const a of (m[3] ?? '').matchAll(ATTR)) attrs[a[1] as string] = decodeEntities(a[2] ?? a[3] ?? '')
        yield { type: 'start', name, attrs, selfClosing: m[4] === '/' }
        if (m[4] === '/') yield { type: 'end', name }
      }
      i = TAG.lastIndex
    }
  }
}

/** Adds `value` to a row `times` times, up to the most cells a row may have. */
function addCells(row: RowCell[], value: RowCell, times: number): void {
  const end = Math.min(row.length + times, MAX_CELLS_PER_ROW)
  while (row.length < end) row.push(value)
}

/** Fills a row with NULL up to `width` cells. */
function padRow(row: RowCell[], width: number): void {
  while (row.length < width) row.push(null)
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

/** The XML of an OpenDocument spreadsheet's cells. */
function odsContent(bytes: Uint8Array): string {
  try {
    const file = readZip(bytes).find((f) => f.name === 'content.xml')
    if (!file) throw new Error('content.xml is missing')
    return new TextDecoder().decode(file.bytes(MAX_UNPACKED))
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

/** The sheets of an OpenDocument spreadsheet, each as rows of text (a value's own text, dates and numbers included). */
export function readOds(bytes: Uint8Array, options: ReadOptions = {}): { name: string; rows: SourceRow[] }[] {
  const skipBlank = options.skipBlank !== false
  const shown = options.odsText ?? {}
  const content = odsContent(bytes)
  const sheets: { name: string; rows: SourceRow[] }[] = []
  let sheet: { name: string; rows: SourceRow[] } | null = null
  let rowNumber = 0
  let row: RowCell[] | null = null
  let rowRepeat = 1
  let gap = 0
  let cell: OdsCell | null = null
  let paragraphs: string[] = []
  let inParagraph = false
  let current = ''
  // What the file writes as a count (runs of spaces, copies of a row or cell): its unpacked size says nothing of it.
  let spaces = 0
  let copied = 0
  const spend = cellBudget(options.maxCells)
  const finishRow = () => {
    if (!sheet || !row) return
    const cells = row
    row = null
    // Empty rows are only counted (a sheet is padded to a million): where they are kept, the next row that holds a
    // value adds those before it, so the padding after the last one is never made.
    if (cells.length > 0) {
      const { rows } = sheet
      if (!skipBlank) {
        const from = rows.at(-1)?.line ?? 0
        spend(rowNumber - from, 0)
        for (let line = from + 1; line <= rowNumber; line++) rows.push({ line, cells: [] })
      }
      spend(rowRepeat, cells.length)
      // The copies share the text here; the statements that insert them do not.
      copied += rowRepeat * cells.reduce<number>((n, v) => n + (typeof v === 'string' ? v.length : 0), 0)
      if (copied > MAX_UNPACKED) throw new UnpackLimitError('The copies of a row unpack past the limit')
      for (let r = 1; r <= rowRepeat; r++) rows.push({ line: rowNumber + r, cells })
    }
    rowNumber += rowRepeat
  }
  for (const e of xmlEvents(content)) {
    if (e.type === 'start') {
      switch (e.name) {
        case 'table:table':
          sheet = { name: e.attrs['table:name'] ?? `Sheet${sheets.length + 1}`, rows: [] }
          sheets.push(sheet)
          rowNumber = 0
          break
        case 'table:table-row':
          row = []
          gap = 0
          rowRepeat = Math.max(Number(e.attrs['table:number-rows-repeated'] ?? 1) || 1, 1)
          break
        case 'table:table-cell':
        case 'table:covered-table-cell':
          cell = odsCell(e.attrs, shown)
          paragraphs = []
          break
        case 'text:p':
        case 'text:h':
          inParagraph = true
          current = ''
          break
        case 'text:s':
          if (inParagraph) {
            const blanks = ' '.repeat(Math.min(Math.max(Number(e.attrs['text:c'] ?? 1) || 1, 1), 1000))
            spaces += blanks.length
            if (spaces > MAX_UNPACKED) throw new UnpackLimitError('The runs of spaces unpack past the limit')
            current += blanks
          }
          break
        case 'text:tab':
          if (inParagraph) current += '\t'
          break
        case 'text:line-break':
          if (inParagraph) current += '\n'
          break
      }
    } else if (e.type === 'text') {
      if (inParagraph) current += e.text
    } else {
      switch (e.name) {
        case 'text:p':
        case 'text:h':
          if (inParagraph) paragraphs.push(current)
          inParagraph = false
          break
        case 'table:table-cell':
        case 'table:covered-table-cell': {
          if (cell && row) {
            // A string cell's value is its paragraphs; an empty one is NULL, as an unfilled cell is.
            const text = cell.typed ? paragraphs.join('\n') : cell.value
            const value: RowCell = text === '' ? null : text
            // Empty cells are only counted: a gap in the middle is columns, made with the value that follows it, and
            // the padding at the end of a row is not.
            if (value === null) gap += cell.repeat
            else if (row.length + gap < MAX_CELLS_PER_ROW) {
              addCells(row, null, gap)
              addCells(row, value, cell.repeat)
              gap = 0
            }
          }
          cell = null
          break
        }
        case 'table:table-row':
          finishRow()
          break
      }
    }
  }
  return sheets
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

/**
 * Tables of an XML export. Both forms are read: this tool's (`<table name><row><column name>…`) and
 * phpMyAdmin's (`<table name><column name>…` — one `<table>` element per row). `null="true"` is NULL and
 * `encoding="base64"` carries bytes.
 */
export function readXmlTables(
  xml: string,
  options: ReadOptions = {}
): { name: string; header: string[]; rows: SourceRow[] }[] {
  const skipBlank = options.skipBlank !== false
  /** By name: where each column is in a row, and the rows, each as long as its last column needs so far. */
  const tables = new Map<string, { columns: Map<string, number>; rows: SourceRow[] }>()
  const spend = cellBudget(options.maxCells)
  let table = ''
  let direct: Map<string, RowCell> | null = null
  let rowCells: Map<string, RowCell> | null = null
  let column: { name: string; isNull: boolean; base64: boolean; text: string } | null = null
  let count = 0
  // This tool's export may hold a table's structure (its columns as `<column>` elements): not rows.
  let inStructure = false
  const emit = (cells: Map<string, RowCell>) => {
    if (cells.size === 0 && skipBlank) return
    const t = tables.get(table) ?? { columns: new Map<string, number>(), rows: [] }
    tables.set(table, t)
    const row: RowCell[] = []
    for (const [name, value] of cells) {
      const at = t.columns.get(name) ?? t.columns.size
      t.columns.set(name, at)
      padRow(row, at)
      row[at] = value
    }
    // As the rows are read, not once they are all held.
    spend(1, row.length)
    count++
    t.rows.push({ line: count, cells: row })
  }
  for (const e of xmlEvents(xml)) {
    if (e.type === 'start') {
      if (e.name === 'table') {
        table = e.attrs.name ?? `table${tables.size + 1}`
        direct = new Map()
      } else if (e.name === 'structure') inStructure = true
      else if (e.name === 'row') rowCells = new Map()
      else if (e.name === 'column' && e.attrs.name !== undefined && !inStructure)
        column = {
          name: e.attrs.name,
          isNull: e.attrs.null === 'true',
          base64: e.attrs.encoding === 'base64',
          text: '',
        }
    } else if (e.type === 'text') {
      if (column) column.text += e.text
    } else if (e.name === 'structure') inStructure = false
    else if (e.name === 'column' && column) {
      const target = rowCells ?? direct
      target?.set(column.name, column.isNull ? null : column.base64 ? { base64: column.text.trim() } : column.text)
      column = null
    } else if (e.name === 'row' && rowCells) {
      emit(rowCells)
      rowCells = null
    } else if (e.name === 'table') {
      // A `<table>` that holds `<row>` elements has no columns of its own: only phpMyAdmin's form does.
      if (direct && direct.size > 0) emit(direct)
      direct = null
    }
  }
  // A row that lacks a column the table has elsewhere is NULL there: the header is complete only at the end.
  const spendWhole = cellBudget(options.maxCells)
  for (const t of tables.values()) spendWhole(t.rows.length, t.columns.size)
  return [...tables].map(([name, { columns, rows }]) => {
    for (const row of rows) padRow(row.cells, columns.size)
    return { name, header: [...columns.keys()], rows }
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

/** The tables of MediaWiki markup: `{|` … `|}`, rows by `|-`, header cells `!`, cells `|` (or `||` on one line). */
export function readWikiTables(
  text: string,
  options: ReadOptions = {}
): { name: string; header: string[] | null; rows: SourceRow[] }[] {
  const skipBlank = options.skipBlank !== false
  const tables: { name: string; header: string[] | null; rows: SourceRow[] }[] = []
  let table: { name: string; header: string[] | null; rows: SourceRow[] } | null = null
  let row: RowCell[] | null = null
  let headerRow: string[] | null = null
  let rowLine = 0
  const finish = () => {
    if (!table) return
    if (headerRow && !table.header) table.header = headerRow
    else if (row && (row.length > 0 || !skipBlank)) table.rows.push({ line: rowLine, cells: row })
    row = null
    headerRow = null
  }
  const lines = text.split(/\r\n|\r|\n/)
  for (const [i, raw] of lines.entries()) {
    const line = raw.trimEnd()
    if (line.startsWith('{|')) {
      table = { name: `table${tables.length + 1}`, header: null, rows: [] }
      tables.push(table)
      row = null
      headerRow = null
    } else if (!table) continue
    else if (line.startsWith('|}')) {
      finish()
      table = null
    } else if (line.startsWith('|+')) table.name = String(wikiText(line.slice(2)) ?? table.name)
    else if (line.startsWith('|-')) {
      finish()
      row = []
      rowLine = i + 1
    } else if (line.startsWith('!')) {
      headerRow = [
        ...(headerRow ?? []),
        ...line
          .slice(1)
          .split('!!')
          .map((p) => String(wikiText(wikiCell(p)) ?? '')),
      ]
      row ??= []
      rowLine ||= i + 1
    } else if (line.startsWith('|')) {
      row ??= []
      if (rowLine === 0 || row.length === 0) rowLine = i + 1
      for (const p of line.slice(1).split('||')) row.push(wikiText(wikiCell(p)))
    } else if (row && row.length > 0 && line !== '') {
      // A cell's text goes on over several lines.
      const last = row.at(-1)
      row[row.length - 1] = typeof last === 'string' ? `${last}\n${wikiText(line) as string}` : wikiText(line)
    }
  }
  return tables
}
