import type { Cell } from '@tsmyadmin/shared'
import { isBinaryCell } from '@tsmyadmin/shared'

const NAMES = [
  '',
  'POINT',
  'LINESTRING',
  'POLYGON',
  'MULTIPOINT',
  'MULTILINESTRING',
  'MULTIPOLYGON',
  'GEOMETRYCOLLECTION',
]

/** Coordinates as WKT writes them: the shortest form that reads back as the same double. */
const num = (v: number) => (Object.is(v, -0) ? '0' : String(v))

/** What a geometry says about itself before its coordinates. */
interface Header {
  little: boolean
  /** 1 POINT … 7 GEOMETRYCOLLECTION. */
  base: number
  name: string
  z: boolean
  m: boolean
  /** Numbers to a point: 2, and one more for each of Z and M. */
  dims: number
}

/** A place in (E)WKB, and the geometries read from it. */
class WkbReader {
  private at = 0
  private readonly view: DataView
  /** The SRID the outermost geometry carries, or the one given. */
  srid: number

  constructor(
    private readonly bytes: Uint8Array,
    srid: number
  ) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    this.srid = srid
  }

  private need(n: number): void {
    if (this.at + n > this.bytes.byteLength) throw new Error('short')
  }

  private u32(little: boolean): number {
    this.need(4)
    const v = this.view.getUint32(this.at, little)
    this.at += 4
    return v
  }

  private f64(little: boolean): number {
    this.need(8)
    const v = this.view.getFloat64(this.at, little)
    this.at += 8
    return v
  }

  /** A count of things that take `each` bytes at least: refused when the value cannot hold that many. */
  private count(each: number, little: boolean): number {
    const n = this.u32(little)
    this.need(n * each)
    return n
  }

  private header(depth: number): Header {
    this.need(5)
    const little = this.view.getUint8(this.at) === 1
    this.at += 1
    const raw = this.u32(little)
    if (raw & 0x20000000) {
      const s = this.u32(little)
      if (depth === 0) this.srid = s
    }
    const iso = raw & 0x0fffffff
    const base = iso % 1000
    const z = Boolean(raw & 0x80000000) || [1, 3].includes(Math.floor(iso / 1000))
    const m = Boolean(raw & 0x40000000) || [2, 3].includes(Math.floor(iso / 1000))
    const name = NAMES[base]
    if (!name) throw new Error(`unsupported type ${base}`)
    return { little, base, name, z, m, dims: 2 + (z ? 1 : 0) + (m ? 1 : 0) }
  }

  private coords(h: Header): number[] {
    return Array.from({ length: h.dims }, () => this.f64(h.little))
  }

  /** A line or a ring: `(x y, x y)`. */
  private list(h: Header): string {
    const points = Array.from({ length: this.count(h.dims * 8, h.little) }, () => this.coords(h).map(num).join(' '))
    return `(${points.join(', ')})`
  }

  /** What follows the type name: the coordinates in parentheses, or `EMPTY`. */
  private body(h: Header, depth: number): string {
    if (h.base === 1) {
      const p = this.coords(h)
      return p.every(Number.isNaN) ? 'EMPTY' : `(${p.map(num).join(' ')})`
    }
    if (h.base === 2) {
      const line = this.list(h)
      return line === '()' ? 'EMPTY' : line
    }
    if (h.base === 3) {
      const n = this.count(4, h.little)
      return n === 0 ? 'EMPTY' : `(${Array.from({ length: n }, () => this.list(h)).join(', ')})`
    }
    const n = this.count(5, h.little)
    // MULTIPOINT ((1 2), (3 4)) and the like: each part without its own type name, except in a collection.
    const parts = Array.from({ length: n }, () => this.geometry(depth + 1, h.base === 7))
    return n === 0 ? 'EMPTY' : `(${parts.join(', ')})`
  }

  geometry(depth: number, tagged: boolean): string {
    if (depth > 32) throw new Error('too deep')
    const h = this.header(depth)
    const body = this.body(h, depth)
    if (!tagged) return body
    const suffix = h.z && h.m ? ' ZM' : h.z ? ' Z' : h.m ? ' M' : ''
    return `${h.name}${suffix}${body === 'EMPTY' ? ` ${body}` : body}`
  }
}

/**
 * (E)WKB as WKT, keeping the MULTI* types, Z / M coordinates and a non-zero SRID (written EWKT-style, `SRID=n;`).
 * Throws on a value that does not read (cut off, or not WKB at all).
 */
export function wkbToWkt(bytes: Uint8Array, srid = 0): string {
  const reader = new WkbReader(bytes, srid)
  const wkt = reader.geometry(0, true)
  return reader.srid ? `SRID=${reader.srid};${wkt}` : wkt
}

function base64Bytes(b64: string): Uint8Array {
  const raw = atob(b64)
  const out = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}

/**
 * A spatial cell as WKT: MySQL's value (4-byte little-endian SRID, then WKB) or PostGIS's hex EWKB. Null when the
 * cell is not one of those, or does not read — the cell is then shown as it would be anyway.
 */
export function spatialCellToWkt(cell: Cell): string | null {
  try {
    if (isBinaryCell(cell)) {
      const bytes = base64Bytes(cell.$bin)
      if (bytes.byteLength < 9) return null
      const srid = new DataView(bytes.buffer).getUint32(0, true)
      return wkbToWkt(bytes.subarray(4), srid)
    }
    if (typeof cell === 'string' && /^(?:[0-9a-f]{2})+$/i.test(cell)) {
      const bytes = new Uint8Array(cell.length / 2)
      for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(cell.slice(i * 2, i * 2 + 2), 16)
      return wkbToWkt(bytes)
    }
    return null
  } catch {
    return null
  }
}
