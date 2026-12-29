import type { ExportCharset } from '@tsmyadmin/shared'
import iconv from 'iconv-lite'
import { decodeUpload, ImportValidationError } from './import.ts'
import { pacedResult } from './pace.ts'

/**
 * The bytes of an upload as text, decoded a piece at a time: between two pieces the other requests get their turn
 * (see `pace.ts`). In one go, 64 MB of Shift_JIS held the process for 0.6 s.
 */

/** Bytes decoded between two places where the work can pause. */
const PIECE = 1024 * 1024

function* pieces(bytes: Uint8Array, size: number): Generator<Uint8Array> {
  for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size)
}

/** UTF-8. With `fatal`, bytes that are not UTF-8 are refused (with the line they are near), else replaced. */
export function* utf8Steps(bytes: Uint8Array, fatal: boolean, size = PIECE): Generator<null, string> {
  const decoder = new TextDecoder('utf-8', { fatal })
  const parts: string[] = []
  try {
    for (const piece of pieces(bytes, size)) {
      parts.push(decoder.decode(piece, { stream: true }))
      yield null
    }
    parts.push(decoder.decode())
  } catch {
    // Read once more in one go, for the message: it names the line of the first byte that is not UTF-8.
    return decodeUpload(bytes)
  }
  return parts.join('')
}

/**
 * Pieces of about `size` bytes that end after a line break. A line break is never part of a longer character in the
 * sets on offer (their second bytes start at 0x30), so no character is cut in two: iconv-lite loses characters of
 * Big5 when one is (found by comparing with decoding in one go). A file of one line is one piece.
 */
function* linePieces(bytes: Uint8Array, size: number): Generator<Uint8Array> {
  for (let at = 0; at < bytes.length; ) {
    const lineEnd = bytes.indexOf(0x0a, at + size - 1)
    const end = lineEnd < 0 ? bytes.length : lineEnd + 1
    yield bytes.subarray(at, end)
    at = end
  }
}

function* charsetSteps(bytes: Uint8Array, charset: ExportCharset, size: number): Generator<null, string> {
  const decoder = iconv.getDecoder(charset)
  const parts: string[] = []
  for (const piece of linePieces(bytes, size)) {
    parts.push(decoder.write(Buffer.from(piece.buffer, piece.byteOffset, piece.byteLength)))
    yield null
  }
  parts.push(decoder.end() ?? '')
  const text = parts.join('')
  const at = text.indexOf('�')
  if (at >= 0) {
    const line = text.slice(0, at).split('\n').length
    throw new ImportValidationError('INVALID_ENCODING', `The file is not valid ${charset} (near line ${line})`, {
      line,
    })
  }
  return text.startsWith('﻿') ? text.slice(1) : text
}

/** The steps of `decodeText` (`size` is the bytes between two pauses: small in tests, to cut in many places). */
export function decodeSteps(bytes: Uint8Array, charset: ExportCharset, size = PIECE): Generator<null, string> {
  return charset === 'utf-8' ? utf8Steps(bytes, true, size) : charsetSteps(bytes, charset, size)
}

/** Text in the chosen character set. Anything the set cannot make sense of is refused, not replaced. */
export function decodeText(bytes: Uint8Array, charset: ExportCharset): Promise<string> {
  return pacedResult(decodeSteps(bytes, charset))
}
