import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import type { DatabaseAdapter } from '@tsmyadmin/adapter'
import type { ApiError, ImportEvent, ImportForm, ImportReason, ImportResult, Namespace } from '@tsmyadmin/shared'
import type { Context, MiddlewareHandler } from 'hono'
import { type ConcurrencyLimit, limitConcurrency } from './concurrency.ts'
import { decodeText } from './decode.ts'
import { apiError, toApiError } from './errors.ts'
import { ImportValidationError, importSql } from './import.ts'
import { csvSource, importRows, type RowsSource } from './import-load.ts'
import {
  odsContent,
  odsTables,
  pickSheet,
  type ReadOptions,
  RowsParseError,
  wikiTables,
  xmlTables,
} from './import-rows.ts'
import { type EarlyStop, trackImport } from './import-stop.ts'
import type { Logger } from './logging.ts'
import { ndjsonResponse } from './ndjson.ts'
import { paced, pacedResult } from './pace.ts'
import { MAX_UNPACKED, readZip, UnpackLimitError, type ZipFile } from './zip.ts'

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

const gunzipAsync = promisify(gunzip)

function tooLarge(): ImportValidationError {
  const mb = Math.floor(MAX_UNPACKED / 1024 / 1024)
  return new ImportValidationError('ARCHIVE_TOO_LARGE', `The file unpacks to more than ${mb} MB`, { mb })
}

function invalidArchive(message: string, err: unknown): ImportValidationError {
  return new ImportValidationError('ARCHIVE_INVALID', message, {
    message: err instanceof Error ? err.message : String(err),
  })
}

/** A gzip file inflated; anything else as it is. */
async function gunzipped(bytes: Uint8Array): Promise<Uint8Array> {
  if (!isGzip(bytes)) return bytes
  try {
    const out = await gunzipAsync(bytes, { maxOutputLength: MAX_UNPACKED })
    // A view, not a copy: copying 64 MB is itself a stop of some 20 ms.
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength)
  } catch (err) {
    const tooBig = err instanceof RangeError || (err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE'
    throw tooBig ? tooLarge() : invalidArchive('The gzip file could not be opened', err)
  }
}

/** The files of a ZIP that are somebody's data (not what macOS adds beside them). */
function zipFiles(archive: Uint8Array): ZipFile[] {
  try {
    return readZip(archive).filter((f) => !f.name.startsWith('__MACOSX/') && !f.name.endsWith('.DS_Store'))
  } catch (err) {
    throw invalidArchive('The zip file could not be opened', err)
  }
}

/** Opens the files of one ZIP against one budget: together they may not unpack to more than the limit either. */
function opener(): (file: ZipFile) => Promise<Uint8Array> {
  let budget = MAX_UNPACKED
  return async (file) => {
    try {
      if (budget <= 0) throw new UnpackLimitError('The zip unpacks past the limit')
      const out = await file.read(budget)
      budget -= out.length + 1
      return out
    } catch (err) {
      throw err instanceof UnpackLimitError ? tooLarge() : invalidArchive('A file in the zip is damaged', err)
    }
  }
}

/**
 * The bytes of the file itself: a gzip file inflated, and a ZIP opened (its only file, or several SQL files run
 * one after the other). A spreadsheet is a ZIP already and is left as it is. Inflating runs off the thread the
 * requests share: 64 MB took 0.1 s of it.
 */
export async function unpack(bytes: Uint8Array, format: ImportForm['format']): Promise<Uint8Array> {
  const out = await gunzipped(bytes)
  if (format === 'ods' || !isZip(out)) return out
  const files = zipFiles(out)
  const open = opener()
  if (files.length === 1 && files[0]) return open(files[0])
  if (files.length > 1 && format === 'sql' && files.every((f) => f.name.toLowerCase().endsWith('.sql'))) {
    // Run in the order of their names: a dump split into parts numbers them.
    const parts: Uint8Array[] = []
    for (const file of [...files].sort((a, b) => a.name.localeCompare(b.name))) parts.push(await open(file))
    return new Uint8Array(Buffer.concat(parts.flatMap((p) => [Buffer.from(p), Buffer.from('\n')])))
  }
  throw new ImportValidationError(
    'ARCHIVE_MULTIPLE',
    files.length === 0
      ? 'The zip file is empty'
      : 'The zip file holds several files: only SQL files can be run together'
  )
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
        ? odsTables(await odsContent(bytes), options)
        : (format === 'xml' ? xmlTables : wikiTables)(await decodeText(bytes, form.charset), options)
    const { header, records } = pickSheet(await pacedResult(tables), form.sheet)
    return { header, format, records: () => paced(records()) }
  } catch (err) {
    if (err instanceof UnpackLimitError) throw tooLarge()
    if (err instanceof RowsParseError) {
      throw new ImportValidationError(ROWS_REASONS[err.kind], err.message, err.params)
    }
    throw err
  }
}

export interface PreparedImport {
  /** The id the run can be cancelled by: the form's, or one made here. */
  queryId: string
  /**
   * Stops the import until its statements run: also while it is still being made ready. Only a SQL import has one:
   * the rows of the other formats go in as one transaction that nothing stops, and saying "stopped" would be false.
   */
  early?: EarlyStop
  /** Called when the import is over: its id stops nothing any more. */
  forget: () => void
  run: (
    adapter: DatabaseAdapter,
    ns: Namespace,
    queryId: string,
    onProgress: (done: number, total: number) => void,
    early?: EarlyStop
  ) => Promise<ImportResult>
}

/** How the prepared file is run. */
type Run = PreparedImport['run']

/**
 * The upload made ready to run (decompressed and decoded), or the user-fixable reason it cannot be. The cancel route
 * can stop it from here on (`stopImportEarly`), not only once it runs: making a large file ready takes a moment.
 */
export async function prepareImport(
  adapter: DatabaseAdapter,
  bytes: Uint8Array,
  form: ImportForm
): Promise<PreparedImport> {
  const queryId = form.queryId ?? crypto.randomUUID()
  const tracked = form.format === 'sql' ? trackImport(adapter, queryId) : { forget: () => undefined }
  try {
    return { queryId, ...tracked, run: await prepareRun(bytes, form) }
  } catch (err) {
    tracked.forget()
    throw err
  }
}

async function prepareRun(bytes: Uint8Array, form: ImportForm): Promise<Run> {
  const data = await unpack(bytes, form.format)
  if (form.format === 'sql') {
    const text = await decodeText(data, form.charset)
    return (adapter, ns, queryId, onProgress, early) =>
      importSql(adapter, ns, text, {
        stopOnError: form.stopOnError === '1',
        ignoreForeignKeys: form.ignoreForeignKeys === '1',
        singleTransaction: form.singleTransaction === '1',
        noAutoValueOnZero: form.noAutoValueOnZero === '1',
        skip: form.skip,
        queryId,
        onProgress,
        ...(early ? { early } : {}),
      })
  }
  const source =
    form.format === 'csv'
      ? csvSource(await decodeText(data, form.charset), form)
      : await rowsSource(form.format, data, form)
  return (adapter, ns) => importRows(adapter, ns, form, source)
}

/** Runs the import and answers as NDJSON: progress while it goes, then the result or the reason it failed. */
export function importResponse(
  c: Context,
  adapter: DatabaseAdapter,
  namespace: Namespace,
  prepared: PreparedImport
): Response {
  // A client that goes away cancels the statement instead of leaving it to run on an abandoned connection. Until
  // the statements run, it and the cancel route stop the import through `early`.
  const { queryId, early, forget } = prepared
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
      if (early?.stop()) return forget()
      await adapter.cancelQuery(queryId)
    },
  })
}
