/** Conversion between driver values and the wire `Cell`, and how much of a large value a read keeps. */
import type { Cell } from '@tsmyadmin/shared'
import { isBinaryCell, isCutCell, MAX_BINARY_BYTES, MAX_TEXT_CHARS } from '@tsmyadmin/shared'
import { AdapterError } from '../types.ts'

/** Per-query options handed to the driver layer. */
export interface QueryOptions {
  /** Bytes kept of each binary value (default MAX_BINARY_BYTES for display; Infinity for exports). */
  binaryLimit?: number
  /**
   * Characters kept of each text value. Unlimited by default: catalog reads (a view definition, a routine body,
   * SHOW CREATE TABLE) must arrive whole. Only the rows shown to the user (browse pages, console results) pass
   * DISPLAY.
   */
  textLimit?: number
  /**
   * Bytes of binary values one result keeps; the row that goes past it and those after it are left out, and the
   * result says so (`cutShort`): each value is already cut to `binaryLimit`, so it is the rows that give way.
   */
  resultBinaryLimit?: number
  /**
   * A name for a statement asked again and again with other parameters (the catalog read behind every page of
   * rows). PostgreSQL keeps it prepared on the connection under that name, which saves planning it each time: for
   * the statement that describes a table that was most of its cost. A constant, never text from a request; a
   * dialect that gains nothing ignores it.
   */
  prepared?: string
}

/** Export reads: whole values, whatever their size. */
export const UNCAPPED: QueryOptions = { binaryLimit: Number.POSITIVE_INFINITY, textLimit: Number.POSITIVE_INFINITY }
/** Rows rendered on a page: a multi-megabyte TEXT / JSON cell travels as its head plus its length. */
export const DISPLAY: QueryOptions = { textLimit: MAX_TEXT_CHARS }
/** A result of the SQL console: up to thousands of rows, of which the person is told when only the first are shown. */
export const CONSOLE: QueryOptions = { ...DISPLAY, resultBinaryLimit: 8 * 1024 * 1024 }

/** Converts a wire Cell into a driver parameter. */
export function toDbValue(cell: Cell): unknown {
  // The schemas already reject it at the API; this guards adapter-internal callers (row keys built from a page).
  if (isCutCell(cell)) throw new AdapterError('VALIDATION', 'a value cut for display cannot be written back')
  if (isBinaryCell(cell)) return Buffer.from(cell.$bin, 'base64')
  return cell
}

/** The head of a text too long to show, copied out of it (see `cutOnArrival`), with the length it had. */
class CutText {
  constructor(
    readonly head: string,
    readonly length: number
  ) {}
}

/** The head of a binary value too long to show, copied out of it (see `cutOnArrival`), with the size it had. */
class CutBinary {
  constructor(
    readonly head: Buffer,
    readonly size: number
  ) {}
}

/**
 * How much text one result shows at MAX_TEXT_CHARS a value. Past it a long value keeps CROWDED_TEXT_CHARS: a thousand
 * rows of 100 kB would otherwise be a 64 MB answer, held for each person who asks.
 */
export const RESULT_TEXT_CHARS = 8 * 1024 * 1024
export const CROWDED_TEXT_CHARS = 1024

/** Large values let go of since the last collection, in this process. */
let discarded = 0
const COLLECT_EVERY = 64 * 1024 * 1024

/**
 * Tells the runtime about memory it is slow to notice. Its collector paces itself by the memory of the machine, not
 * by the container's limit, so a few people reading 8 MB values had a gigabyte of dead ones waiting. Only values cut
 * here count: everyday rows never cause a collection.
 */
function discard(size: number): void {
  discarded += size
  if (discarded < COLLECT_EVERY) return
  discarded = 0
  const runtime = (globalThis as { Bun?: { gc(sync: boolean): void } }).Bun
  runtime?.gc(true)
}

/** In place of a binary value past `resultBinaryLimit`. */
const PAST_LIMIT = Symbol('past the limit of the result')

function cutText(value: string, limit: number): string | CutText {
  if (value.length <= limit) return value
  // Cut between code points: a high surrogate at the edge would leave a lone half of a character.
  const last = value.charCodeAt(limit - 1)
  const end = last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit
  return new CutText(Buffer.from(value.slice(0, end), 'utf16le').toString('utf16le'), value.length)
}

/**
 * A copy of the bytes a display read keeps: all of a value within the limit, the head of a longer one. Nothing of a
 * value `past` the limit of the result is copied.
 */
function cutBinary(value: Uint8Array, limit: number, past: boolean): Buffer | CutBinary | typeof PAST_LIMIT {
  if (value.byteLength > limit) discard(value.byteLength)
  if (past) return PAST_LIMIT
  if (value.byteLength <= limit) return Buffer.from(value)
  return new CutBinary(Buffer.from(value.subarray(0, limit)), value.byteLength)
}

/**
 * Lets go of what a display read will not show, value by value as the driver parses the rows of one result. Cutting
 * the finished result instead would hold every value of the page whole at once: a page of 25 rows with 8 MB in each
 * is 200 MB for the 1.6 MB it shows, and a few people opening it together end the process for everybody.
 *
 * What is kept is a copy: a slice of a string, or a view of a buffer, keeps the whole of it (for a buffer, the whole
 * packet) alive.
 */
export function cutOnArrival(options: QueryOptions): (value: unknown) => unknown {
  const textLimit = options.textLimit ?? Number.POSITIVE_INFINITY
  const binaryLimit = options.binaryLimit ?? MAX_BINARY_BYTES
  const resultBinaryLimit = options.resultBinaryLimit ?? Number.POSITIVE_INFINITY
  let shown = 0
  let binary = 0
  return (value) => {
    if (typeof value === 'string' && textLimit !== Number.POSITIVE_INFINITY) {
      const kept = cutText(value, shown > RESULT_TEXT_CHARS ? Math.min(CROWDED_TEXT_CHARS, textLimit) : textLimit)
      shown += kept instanceof CutText ? kept.head.length : kept.length
      if (kept instanceof CutText) discard(kept.length)
      return kept
    }
    if (value instanceof Uint8Array && binaryLimit !== Number.POSITIVE_INFINITY) {
      binary += Math.min(value.byteLength, binaryLimit)
      return cutBinary(value, binaryLimit, binary > resultBinaryLimit)
    }
    return value
  }
}

/** The driver's rows as wire cells, up to the first one `cutOnArrival` left something out of. */
export function toRows(rows: unknown[][], options?: QueryOptions): { rows: Cell[][]; cutShort?: true } {
  const end = options?.resultBinaryLimit === undefined ? -1 : rows.findIndex((r) => r.includes(PAST_LIMIT))
  const kept = end === -1 ? rows : rows.slice(0, end)
  return {
    rows: kept.map((r) => r.map((v) => driverValueToCell(v, options))),
    ...(end === -1 ? {} : { cutShort: true }),
  }
}

/** Binary cell for the wire, cut at `limit` bytes with its full size (display) or kept whole (`Infinity`, exports). */
export function bufferToCell(buf: Uint8Array, limit = MAX_BINARY_BYTES): Cell {
  if (buf.byteLength <= limit) return { $bin: Buffer.from(buf).toString('base64') }
  return { $bin: Buffer.from(buf.subarray(0, limit)).toString('base64'), size: buf.byteLength }
}

/**
 * Converts a driver value into a wire Cell (both drivers are configured to return BIGINT/DECIMAL/dates as
 * strings already; binaries arrive as Buffers, JSON as text or objects).
 */
export function driverValueToCell(value: unknown, options: QueryOptions = {}): Cell {
  if (value === null || value === undefined) return null
  if (value instanceof CutText) return { $text: value.head, length: value.length }
  if (value instanceof CutBinary) return { $bin: value.head.toString('base64'), size: value.size }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return bufferToCell(value, options.binaryLimit)
  switch (typeof value) {
    case 'string': {
      const kept = cutText(value, options.textLimit ?? Number.POSITIVE_INFINITY)
      return kept instanceof CutText ? driverValueToCell(kept) : value
    }
    case 'number':
    case 'boolean':
      return value
    case 'bigint':
      return value.toString()
    default:
      return JSON.stringify(value)
  }
}
