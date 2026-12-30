import { promisify } from 'node:util'
import { inflateRaw, inflateRawSync, crc32 as zlibCrc32 } from 'node:zlib'

/**
 * A ZIP writer that streams (an entry is compressed as it is produced, its size and checksum following it in a data
 * descriptor) and a reader for the archives it and office programs make. No ZIP64: an entry or an archive of 4 GiB
 * or more is refused rather than written wrongly.
 */

const encoder = new TextEncoder()
const LIMIT = 0xffff_ffff

/**
 * CRC-32 of `bytes`, continuing from `crc` (a running value starts at 0). The runtime's own: a loop over the bytes
 * here took 1.5 s for 64 MB, with every other request waiting.
 */
export function crc32(bytes: Uint8Array, crc = 0): number {
  return zlibCrc32(bytes, crc)
}

/** Bytes of a chunk that may be text. */
export const toBytes = (chunk: string | Uint8Array): Uint8Array =>
  typeof chunk === 'string' ? encoder.encode(chunk) : chunk

/** Compresses a chunk stream (`gzip` for a .gz file, `deflate-raw` for the inside of a ZIP entry). */
export async function* compressStream(
  format: 'gzip' | 'deflate-raw',
  input: AsyncIterable<string | Uint8Array> | Iterable<string | Uint8Array>
): AsyncIterable<Uint8Array> {
  const stream = new CompressionStream(format)
  const writer = stream.writable.getWriter()
  const reader = stream.readable.getReader()
  // Feeding and draining run side by side: the compressor holds output back until it has input, and stops
  // taking input while its output is not read.
  const feed = (async () => {
    try {
      for await (const chunk of input) await writer.write(toBytes(chunk) as Uint8Array<ArrayBuffer>)
      await writer.close()
    } catch (err) {
      await writer.abort(err)
    }
  })()
  let finished = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      yield value
    }
    finished = true
  } finally {
    // A consumer that leaves early (a client that went away) must not wait for a feeder that is blocked on
    // backpressure: cancelling the reader and aborting the writer frees it, and closes the input in turn.
    if (!finished) {
      await reader.cancel().catch(() => undefined)
      await writer.abort().catch(() => undefined)
    }
    await feed
  }
}

export interface ZipEntry {
  name: string
  /** Bytes (or text) known up front, or a stream whose length is not known until it ends. */
  data: string | Uint8Array | AsyncIterable<string | Uint8Array>
  /** Keep the bytes as they are, uncompressed (`mimetype` of an OpenDocument file must be). */
  store?: boolean
}

const dosTime = (d: Date) => ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xffff
const dosDate = (d: Date) => (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff

function view(size: number): { bytes: Uint8Array; dv: DataView } {
  const bytes = new Uint8Array(size)
  return { bytes, dv: new DataView(bytes.buffer) }
}

interface Written {
  name: Uint8Array
  method: number
  flags: number
  crc: number
  compressed: number
  size: number
  offset: number
}

/** When the archive was written, as its records hold it. */
interface Stamp {
  time: number
  date: number
}
/** What is known of an entry's bytes once they are all read. */
interface Sizes {
  crc: number
  compressed: number
  size: number
}
const NO_SIZES: Sizes = { crc: 0, compressed: 0, size: 0 }

/** The record before an entry's data. `sizes`: zero where they come after the data (a stream's). */
function localHeader(name: Uint8Array, flags: number, method: number, stamp: Stamp, sizes: Sizes): Uint8Array {
  const head = view(30 + name.length)
  head.dv.setUint32(0, 0x0403_4b50, true)
  head.dv.setUint16(4, 20, true)
  head.dv.setUint16(6, flags, true)
  head.dv.setUint16(8, method, true)
  head.dv.setUint16(10, stamp.time, true)
  head.dv.setUint16(12, stamp.date, true)
  head.dv.setUint32(14, sizes.crc, true)
  head.dv.setUint32(18, sizes.compressed, true)
  head.dv.setUint32(22, sizes.size, true)
  head.dv.setUint16(26, name.length, true)
  head.bytes.set(name, 30)
  return head.bytes
}

/** The record after a stream's data: the sizes its header could not say. */
function dataDescriptor(sizes: Sizes): Uint8Array {
  const tail = view(16)
  tail.dv.setUint32(0, 0x0807_4b50, true)
  tail.dv.setUint32(4, sizes.crc, true)
  tail.dv.setUint32(8, sizes.compressed, true)
  tail.dv.setUint32(12, sizes.size, true)
  return tail.bytes
}

/** An entry's record in the directory at the end of the archive. */
function directoryRecord(w: Written, stamp: Stamp): Uint8Array {
  const record = view(46 + w.name.length)
  record.dv.setUint32(0, 0x0201_4b50, true)
  record.dv.setUint16(4, 20, true)
  record.dv.setUint16(6, 20, true)
  record.dv.setUint16(8, w.flags, true)
  record.dv.setUint16(10, w.method, true)
  record.dv.setUint16(12, stamp.time, true)
  record.dv.setUint16(14, stamp.date, true)
  record.dv.setUint32(16, w.crc, true)
  record.dv.setUint32(20, w.compressed, true)
  record.dv.setUint32(24, w.size, true)
  record.dv.setUint16(28, w.name.length, true)
  record.dv.setUint32(42, w.offset, true)
  record.bytes.set(w.name, 46)
  return record.bytes
}

/** The last record: how many entries, and where their directory is. */
function endRecord(entries: number, directoryStart: number, directoryEnd: number): Uint8Array {
  const end = view(22)
  end.dv.setUint32(0, 0x0605_4b50, true)
  end.dv.setUint16(8, entries, true)
  end.dv.setUint16(10, entries, true)
  end.dv.setUint32(12, directoryEnd - directoryStart, true)
  end.dv.setUint32(16, directoryStart, true)
  return end.bytes
}

/** Bytes known up front as they go into the archive: as they are, or deflated in one piece. */
async function packed(bytes: Uint8Array, stored: boolean): Promise<Uint8Array> {
  if (stored) return bytes
  const parts: Uint8Array[] = []
  for await (const part of compressStream('deflate-raw', [bytes])) parts.push(part)
  return Buffer.concat(parts)
}

/** A stream deflated, its sizes and checksum counted into `sizes` as it goes. */
async function* deflated(data: AsyncIterable<string | Uint8Array>, sizes: Sizes): AsyncIterable<Uint8Array> {
  const counted = (async function* () {
    for await (const chunk of data) {
      const b = toBytes(chunk)
      sizes.crc = crc32(b, sizes.crc)
      sizes.size += b.length
      yield b
    }
  })()
  for await (const part of compressStream('deflate-raw', counted)) {
    sizes.compressed += part.length
    yield part
  }
}

/**
 * One entry as it goes into the archive: its header, its data, and for a stream the sizes after. Gives what the
 * directory says of it, and how many bytes it took.
 */
async function* entryParts(
  entry: ZipEntry,
  stamp: Stamp
): AsyncGenerator<Uint8Array, { record: Omit<Written, 'offset'>; length: number }> {
  const name = encoder.encode(entry.name)
  const known = typeof entry.data === 'string' || entry.data instanceof Uint8Array
  // Bit 11: names are UTF-8. Bit 3: the sizes come after the data (a stream's are not known before).
  const flags = 0x0800 | (known ? 0 : 0x0008)
  const method = entry.store === true ? 0 : 8
  const sizes: Sizes = { ...NO_SIZES }
  if (known) {
    const bytes = toBytes(entry.data as string | Uint8Array)
    const data = await packed(bytes, entry.store === true)
    Object.assign(sizes, { crc: crc32(bytes), size: bytes.length, compressed: data.length })
    const head = localHeader(name, flags, method, stamp, sizes)
    yield head
    yield data
    return { record: { name, method, flags, ...sizes }, length: head.length + data.length }
  }
  const head = localHeader(name, flags, method, stamp, NO_SIZES)
  yield head
  yield* deflated(entry.data as AsyncIterable<string | Uint8Array>, sizes)
  const tail = dataDescriptor(sizes)
  yield tail
  return { record: { name, method, flags, ...sizes }, length: head.length + sizes.compressed + tail.length }
}

/** The entries as one ZIP file, chunk by chunk. */
export async function* zipStream(
  entries: Iterable<ZipEntry> | AsyncIterable<ZipEntry>,
  now: Date = new Date()
): AsyncIterable<Uint8Array> {
  const written: Written[] = []
  let offset = 0
  const stamp: Stamp = { time: dosTime(now), date: dosDate(now) }
  for await (const entry of entries) {
    const { record, length } = yield* entryParts(entry, stamp)
    const start = offset
    offset += length
    if (record.compressed >= LIMIT || record.size >= LIMIT || offset >= LIMIT)
      throw new Error('A ZIP entry of 4 GiB or more is not supported')
    written.push({ ...record, offset: start })
  }
  const directoryStart = offset
  for (const w of written) {
    const record = directoryRecord(w, stamp)
    yield record
    offset += record.length
  }
  if (written.length > 0xffff || offset >= LIMIT) throw new Error('A ZIP archive this large is not supported')
  yield endRecord(written.length, directoryStart, offset)
}

/** What a compressed upload may unpack to (a zip bomb of a few kilobytes must not fill the memory). */
export const MAX_UNPACKED = 256 * 1024 * 1024

/** An entry (or a run of them) inflates past the size the caller allows. */
export class UnpackLimitError extends Error {}

export interface ZipFile {
  name: string
  /** The entry's bytes, checked against its checksum; `max` refuses one that inflates past it (UnpackLimitError). */
  bytes: (max?: number) => Uint8Array
  /** The same, inflated off the thread the requests share: for an entry that may be large. */
  read: (max?: number) => Promise<Uint8Array>
}

const inflateRawAsync = promisify(inflateRaw)

/** One entry as the directory describes it, and the checks its bytes must pass. */
class Entry {
  constructor(
    readonly name: string,
    private readonly method: number,
    private readonly crc: number,
    private readonly size: number,
    private readonly raw: () => Uint8Array
  ) {}

  /** The bytes of an entry stored as it is, or null for one that has to be inflated first. */
  private stored(max: number | undefined): Uint8Array | null {
    if (this.method === 8) return null
    if (this.method !== 0) throw new Error(`ZIP compression method ${this.method} is not supported`)
    const raw = this.raw()
    if (max !== undefined && raw.length > max)
      throw new UnpackLimitError(`The entry ${this.name} is larger than ${max} bytes`)
    return raw
  }

  private failure(err: unknown, max: number | undefined): unknown {
    const tooBig = err instanceof RangeError || (err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE'
    return tooBig ? new UnpackLimitError(`The entry ${this.name} inflates to more than ${max} bytes`) : err
  }

  private checked(out: Uint8Array): Uint8Array {
    if (out.length !== this.size || crc32(out) !== this.crc) throw new Error(`ZIP entry ${this.name} is damaged`)
    return out
  }

  bytes(max?: number): Uint8Array {
    const stored = this.stored(max)
    if (stored) return this.checked(stored)
    // Outside the `try`: a directory that points past the end of the file is damage, not a size past the limit.
    const raw = this.raw()
    let out: Buffer
    try {
      out = inflateRawSync(raw, max === undefined ? {} : { maxOutputLength: max })
    } catch (err) {
      throw this.failure(err, max)
    }
    return this.checked(new Uint8Array(out))
  }

  async read(max?: number): Promise<Uint8Array> {
    const stored = this.stored(max)
    if (stored) return this.checked(stored)
    const raw = this.raw()
    let out: Buffer
    try {
      out = await inflateRawAsync(raw, max === undefined ? {} : { maxOutputLength: max })
    } catch (err) {
      throw this.failure(err, max)
    }
    return this.checked(new Uint8Array(out.buffer, out.byteOffset, out.byteLength))
  }
}

/** A ZIP file's entries (directories left out). Throws for anything that is not a plain ZIP. */
export function readZip(archive: Uint8Array): ZipFile[] {
  const dv = new DataView(archive.buffer, archive.byteOffset, archive.byteLength)
  // The end-of-central-directory record is within the last 64 KiB + 22 bytes (a comment may follow it).
  let end = -1
  for (let i = archive.length - 22; i >= Math.max(0, archive.length - 22 - 0xffff); i--) {
    if (dv.getUint32(i, true) === 0x0605_4b50) {
      end = i
      break
    }
  }
  if (end < 0) throw new Error('Not a ZIP file')
  const count = dv.getUint16(end + 10, true)
  let at = dv.getUint32(end + 16, true)
  const files: ZipFile[] = []
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(at, true) !== 0x0201_4b50) throw new Error('Damaged ZIP directory')
    const method = dv.getUint16(at + 10, true)
    const crc = dv.getUint32(at + 16, true)
    const compressed = dv.getUint32(at + 20, true)
    const size = dv.getUint32(at + 24, true)
    const nameLength = dv.getUint16(at + 28, true)
    const extraLength = dv.getUint16(at + 30, true)
    const commentLength = dv.getUint16(at + 32, true)
    const local = dv.getUint32(at + 42, true)
    const name = new TextDecoder('utf-8').decode(archive.subarray(at + 46, at + 46 + nameLength))
    at += 46 + nameLength + extraLength + commentLength
    if (name.endsWith('/')) continue
    const entry = new Entry(name, method, crc, size, () => {
      const dataStart = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true)
      return archive.subarray(dataStart, dataStart + compressed)
    })
    files.push({ name, bytes: (max) => entry.bytes(max), read: (max) => entry.read(max) })
  }
  return files
}
