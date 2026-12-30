import type { Dialect } from './schemas/dialect.ts'

/** A cell as the import reads it: text, NULL, or bytes as base64. */
export type RowCell = string | null | { base64: string }

/**
 * The columns of a table made from a file: a name for each, and the narrowest type every value of it fits.
 * Read from all the rows (a column that looks like integers for a thousand rows and then holds text must not be an
 * INT). Dates are checked as calendar dates and the sizes against what the server holds, so the data fits the type
 * it was given; a file can still hold a value only the server can judge, which then fails the load (the table made
 * for it is dropped again).
 */

const INT = /^-?(?:0|[1-9]\d*)$/
const DECIMAL = /^-?(?:0|[1-9]\d*)\.\d+$/
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/
const DATETIME = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/
const INT32 = 2_147_483_647n
const INT64 = 9_223_372_036_854_775_807n
/** Digits a DECIMAL may carry: past this the text is safer than a column that could reject a later value. */
const MAX_PRECISION = 38
/** MySQL's largest DECIMAL scale. */
const MAX_SCALE = 30
const VARCHAR_LENGTH = 255
const MYSQL_TEXT_BYTES = 65_535
const MYSQL_MEDIUMTEXT_BYTES = 16_777_215
const ENCODER = new TextEncoder()

/** A real calendar date in the range both servers keep (MySQL DATETIME: years 1000 to 9999). */
function calendarDate(year: string, month: string, day: string): boolean {
  const y = Number(year)
  const m = Number(month)
  const d = Number(day)
  if (y < 1000 || m < 1 || m > 12 || d < 1) return false
  return d <= new Date(Date.UTC(y, m, 0)).getUTCDate()
}

const isDate = (text: string) => {
  const m = DATE.exec(text)
  return m !== null && calendarDate(m[1] as string, m[2] as string, m[3] as string)
}

/** The fraction digits of a valid date-time, or -1 when the text is not one. */
function dateTimeFraction(text: string): number {
  const m = DATETIME.exec(text)
  if (!m || !calendarDate(m[1] as string, m[2] as string, m[3] as string)) return -1
  if (Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6]) > 59) return -1
  return (m[7] ?? '').length
}

export type InferredType = 'int' | 'bigint' | 'decimal' | 'date' | 'datetime' | 'varchar' | 'text'

/** The narrowest type every value of a column fits, found by looking at each value once. */
export class TypeInference {
  private values = 0
  private ints = true
  private decimals = true
  private dates = true
  private datetimes = true
  private int32 = true
  private int64 = true
  private maxInt = 0
  private maxScale = 0
  private maxLength = 0
  private maxBytes = 0
  private maxFraction = 0

  add(cell: RowCell | undefined): void {
    if (cell === null || cell === undefined) return
    this.values++
    if (typeof cell !== 'string') {
      // Bytes: only a text column can hold them.
      this.ints = this.decimals = this.dates = this.datetimes = false
      this.maxLength = Math.max(this.maxLength, cell.base64.length)
      this.maxBytes = Math.max(this.maxBytes, cell.base64.length)
      return
    }
    this.addSize(cell)
    this.addNumber(cell)
    if (this.dates && !isDate(cell)) this.dates = false
    if (this.datetimes) {
      const fraction = dateTimeFraction(cell)
      if (fraction < 0) this.datetimes = false
      else this.maxFraction = Math.max(this.maxFraction, fraction)
    }
  }

  private addSize(text: string): void {
    // Counted in characters and bytes only where that could matter: no text has more characters than code units, nor
    // more than three bytes for each.
    this.maxLength = Math.max(this.maxLength, text.length <= VARCHAR_LENGTH ? text.length : [...text].length)
    if (text.length * 3 > MYSQL_TEXT_BYTES) this.maxBytes = Math.max(this.maxBytes, ENCODER.encode(text).length)
  }

  private addNumber(text: string): void {
    // A value that is no number settles it: neither type can come back.
    if (!this.decimals) return
    const isInt = INT.test(text)
    if (!isInt) this.ints = false
    if (!isInt && !DECIMAL.test(text)) {
      this.decimals = false
      return
    }
    if (isInt) {
      const n = BigInt(text)
      if (n > INT32 || n < -INT32 - 1n) this.int32 = false
      if (n > INT64 || n < -INT64 - 1n) this.int64 = false
    }
    const [whole = '', fraction = ''] = text.replace('-', '').split('.')
    this.maxInt = Math.max(this.maxInt, whole.length)
    this.maxScale = Math.max(this.maxScale, fraction.length)
  }

  /** The type and its SQL, for the dialect. */
  type(dialect: Dialect): { type: InferredType; dataType: string } {
    if (this.values === 0) return { type: 'varchar', dataType: 'VARCHAR(255)' }
    if (this.ints && this.int32) return { type: 'int', dataType: 'INT' }
    if (this.ints && this.int64) return { type: 'bigint', dataType: 'BIGINT' }
    const decimal = this.decimalType()
    if (decimal) return { type: 'decimal', dataType: decimal }
    if (this.dates) return { type: 'date', dataType: 'DATE' }
    if (this.datetimes) {
      // MySQL's DATETIME rounds away fractional seconds unless it is told to keep them.
      const mysqlType = this.maxFraction > 0 ? `DATETIME(${this.maxFraction})` : 'DATETIME'
      return { type: 'datetime', dataType: dialect === 'mysql' ? mysqlType : 'TIMESTAMP' }
    }
    if (this.maxLength <= VARCHAR_LENGTH) return { type: 'varchar', dataType: 'VARCHAR(255)' }
    return { type: 'text', dataType: dialect === 'mysql' ? this.mysqlText() : 'TEXT' }
  }

  /** `DECIMAL(p,s)` for numbers with a fraction that fit one; null for anything else (whole numbers too wide included). */
  private decimalType(): string | null {
    if (!this.decimals || this.ints) return null
    const precision = this.maxInt + this.maxScale
    const fits = precision <= MAX_PRECISION && this.maxScale > 0 && this.maxScale <= MAX_SCALE
    return fits ? `DECIMAL(${precision},${this.maxScale})` : null
  }

  /** MySQL sizes TEXT in bytes (a multi-byte character takes up to four). */
  private mysqlText(): string {
    if (this.maxBytes > MYSQL_MEDIUMTEXT_BYTES) return 'LONGTEXT'
    return this.maxBytes > MYSQL_TEXT_BYTES ? 'MEDIUMTEXT' : 'TEXT'
  }
}

/** The type of one column of rows that are at hand. */
export function inferType(
  rows: readonly (readonly RowCell[])[],
  column: number,
  dialect: Dialect
): { type: InferredType; dataType: string } {
  const inference = new TypeInference()
  for (const row of rows) inference.add(row[column])
  return inference.type(dialect)
}
