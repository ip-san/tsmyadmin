import { gunzipSync } from 'node:zlib'
import type { DatabaseAdapter } from '@tsmyadmin/adapter'
import type {
  ApiError,
  ExportCharset,
  ImportEvent,
  ImportForm,
  ImportReason,
  ImportResult,
  Namespace,
} from '@tsmyadmin/shared'
import type { Context, MiddlewareHandler } from 'hono'
import iconv from 'iconv-lite'
import { type ConcurrencyLimit, limitConcurrency } from './concurrency.ts'
import { apiError, toApiError } from './errors.ts'
import { decodeUpload, ImportValidationError, importSql } from './import.ts'
import { csvSource, importRows, type RowsSource } from './import-load.ts'
import { odsTables, pickSheet, type ReadOptions, RowsParseError, wikiTables, xmlTables } from './import-rows.ts'
import { type EarlyStop, trackImport } from './import-stop.ts'
import type { Logger } from './logging.ts'
import { ndjsonResponse } from './ndjson.ts'
import { paced, pacedResult } from './pace.ts'
import { MAX_UNPACKED, readZip, UnpackLimitError } from './zip.ts'

/**
 * From the bytes a browser sent to a run: compressed files opened, text decoded in the character set chosen,
 * a spreadsheet / XML / wiki file turned into rows, and the run streamed back as NDJSON.
 */

/**
 * One of the places for imports (IMPORT_MAX_CONCURRENT), taken before the upload is read and kept until the streamed
 * answer is over. An import holds the upload, what it unpacks to and the decoded text at once, about 0.6 GB for a
 * file at the limits, so a few in parallel could take the process down; the others are told to come back shortly.
 */
export function importSlot(limit: ConcurrencyLimit | undefined, logger?: Logger): MiddlewareHandler {
  return limitConcurrency(limit, (c, l) => {
    logger?.log('warn', 'import.refused', { requestId: c.get('requestId'), active: l.active, max: l.max })
    c.header('Retry-After', '5')
    return c.json(apiError('RATE_LIMITED', 'Too many imports are running at once; try again in a moment'), 429)
  })
}

export const validationError = (err: ImportValidationError): ApiError => ({
  ...apiError('VALIDATION', err.message),
  reason: err.reason,
  params: err.params,
})

const isGzip = (b: Uint8Array) => b[0] === 0x1f && b[1] === 0x8b
/** A ZIP starts with a file header (`PK\\x03\\x04`), or, when it holds no file, with its end record (`PK\\x05\\x06`). */
const isZip = (b: Uint8Array) =>
  b[0] === 0x50 && b[1] === 0x4b && ((b[2] === 0x03 && b[3] === 0x04) || (b[2] === 0x05 && b[3] === 0x06))

/**
 * The bytes of the file itself: a gzip file inflated, and a ZIP opened (its only file, or several SQL files run
 * one after the other). A spreadsheet is a ZIP already and is left as it is.
 */
export function unpack(bytes: Uint8Array, format: ImportForm['format']): Uint8Array {
  const mb = Math.floor(MAX_UNPACKED / 1024 / 1024)
  let out = bytes
  if (isGzip(out)) {
    try {
      out = new Uint8Array(gunzipSync(out, { maxOutputLength: MAX_UNPACKED }))
    } catch (err) {
      const tooBig = err instanceof RangeError || (err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE'
      throw tooBig
        ? new ImportValidationError('ARCHIVE_TOO_LARGE', `The file unpacks to more than ${mb} MB`, { mb })
        : new ImportValidationError('ARCHIVE_INVALID', 'The gzip file could not be opened', {
            message: err instanceof Error ? err.message : String(err),
          })
    }
  }
  if (format === 'ods' || !isZip(out)) return out
  let files: ReturnType<typeof readZip>
  try {
    files = readZip(out).filter((f) => !f.name.startsWith('__MACOSX/') && !f.name.endsWith('.DS_Store'))
  } catch (err) {
    throw new ImportValidationError('ARCHIVE_INVALID', 'The zip file could not be opened', {
      message: err instanceof Error ? err.message : String(err),
    })
  }
  // One budget for the whole zip: the entries together may not unpack to more than the limit either.
  let budget = MAX_UNPACKED
  const open = (f: (typeof files)[number]) => {
    try {
      if (budget <= 0) throw new UnpackLimitError('The zip unpacks past the limit')
      const out = f.bytes(budget)
      budget -= out.length + 1
      return out
    } catch (err) {
      throw err instanceof UnpackLimitError
        ? new ImportValidationError('ARCHIVE_TOO_LARGE', `The file unpacks to more than ${mb} MB`, { mb })
        : new ImportValidationError('ARCHIVE_INVALID', 'A file in the zip is damaged', {
            message: err instanceof Error ? err.message : String(err),
          })
    }
  }
  if (files.length === 1 && files[0]) return open(files[0])
  if (files.length > 1 && format === 'sql' && files.every((f) => f.name.toLowerCase().endsWith('.sql'))) {
    // Run in the order of their names: a dump split into parts numbers them.
    const parts = [...files].sort((a, b) => a.name.localeCompare(b.name)).map(open)
    return new Uint8Array(Buffer.concat(parts.flatMap((p) => [Buffer.from(p), Buffer.from('\n')])))
  }
  throw new ImportValidationError(
    'ARCHIVE_MULTIPLE',
    files.length === 0
      ? 'The zip file is empty'
      : 'The zip file holds several files: only SQL files can be run together'
  )
}

/** Text in the chosen character set. Anything the set cannot make sense of is refused, not replaced. */
export function decodeText(bytes: Uint8Array, charset: ExportCharset): string {
  if (charset === 'utf-8') return decodeUpload(bytes)
  const text = iconv.decode(Buffer.from(bytes), charset)
  const at = text.indexOf('�')
  if (at >= 0)
    throw new ImportValidationError(
      'INVALID_ENCODING',
      `The file is not valid ${charset} (near line ${text.slice(0, at).split('\n').length})`,
      {
        line: text.slice(0, at).split('\n').length,
      }
    )
  return text.startsWith('﻿') ? text.slice(1) : text
}

/** What the form chose about how a spreadsheet, XML or wiki file is read. */
function readOptions(form: ImportForm): ReadOptions {
  return {
    skipBlank: form.skipBlank !== '0',
    odsText: {
      percentage: form.odsPercent === 'text',
      currency: form.odsCurrency === 'text',
      date: form.odsDate === 'text',
    },
  }
}

/** What the user is told, by why the rows could not be read. */
const ROWS_REASONS = {
  NO_SHEET: 'ROWS_NO_SHEET',
  PARSE: 'ROWS_PARSE',
  TOO_MANY_CELLS: 'ROWS_TOO_MANY_CELLS',
} as const satisfies Record<RowsParseError['kind'], ImportReason>

/** The rows of a spreadsheet, XML or wiki file. */
async function rowsSource(
  format: 'ods' | 'xml' | 'mediawiki',
  bytes: Uint8Array,
  form: ImportForm
): Promise<RowsSource> {
  try {
    const options = readOptions(form)
    const tables =
      format === 'ods'
        ? odsTables(bytes, options)
        : (format === 'xml' ? xmlTables : wikiTables)(decodeText(bytes, form.charset), options)
    const { header, records } = pickSheet(await pacedResult(tables), form.sheet)
    return { header, format, records: () => paced(records()) }
  } catch (err) {
    if (err instanceof UnpackLimitError) {
      const mb = Math.floor(MAX_UNPACKED / 1024 / 1024)
      throw new ImportValidationError('ARCHIVE_TOO_LARGE', `The file unpacks to more than ${mb} MB`, { mb })
    }
    if (err instanceof RowsParseError) {
      throw new ImportValidationError(ROWS_REASONS[err.kind], err.message, err.params)
    }
    throw err
  }
}

export interface PreparedImport {
  run: (
    adapter: DatabaseAdapter,
    ns: Namespace,
    queryId: string,
    onProgress: (done: number, total: number) => void,
    early?: EarlyStop
  ) => Promise<ImportResult>
}

/** The upload made ready to run (decompressed and decoded), or the user-fixable reason it cannot be. */
export async function prepareImport(bytes: Uint8Array, form: ImportForm): Promise<PreparedImport> {
  const data = unpack(bytes, form.format)
  if (form.format === 'sql') {
    const text = decodeText(data, form.charset)
    return {
      run: (adapter, ns, queryId, onProgress, early) =>
        importSql(adapter, ns, text, {
          stopOnError: form.stopOnError === '1',
          ignoreForeignKeys: form.ignoreForeignKeys === '1',
          singleTransaction: form.singleTransaction === '1',
          noAutoValueOnZero: form.noAutoValueOnZero === '1',
          skip: form.skip,
          queryId,
          onProgress,
          ...(early ? { early } : {}),
        }),
    }
  }
  const source =
    form.format === 'csv' ? csvSource(decodeText(data, form.charset), form) : await rowsSource(form.format, data, form)
  return { run: (adapter, ns) => importRows(adapter, ns, form, source) }
}

/** Runs the import and answers as NDJSON: progress while it goes, then the result or the reason it failed. */
export function importResponse(
  c: Context,
  adapter: DatabaseAdapter,
  namespace: Namespace,
  form: ImportForm,
  prepared: PreparedImport
): Response {
  // A client that goes away cancels the statement instead of leaving it to run on an abandoned connection.
  const queryId = form.queryId ?? crypto.randomUUID()
  // Until the statements run, the cancel route stops the import through this (`stopImportEarly`).
  const { early, forget } = trackImport(adapter, queryId)
  return ndjsonResponse<ImportEvent>(c, {
    run: async (send) => {
      try {
        const result = await prepared.run(
          adapter,
          namespace,
          queryId,
          (done, total) => {
            void send({ type: 'progress', done, total })
          },
          early
        )
        await send({ type: 'result', result })
      } finally {
        forget()
      }
    },
    fatal: (err) => ({
      type: 'fatal',
      error: err instanceof ImportValidationError ? validationError(err) : toApiError(err).body,
    }),
    onCancel: async () => {
      // Still being read: nothing is running yet, and nothing will.
      if (early.stop()) return forget()
      await adapter.cancelQuery(queryId)
    },
  })
}
