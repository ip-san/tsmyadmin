import { type Conn, firstResult } from '../driver.ts'
import type { RunTracker } from '../sql-console.ts'
import { AdapterError } from '../types.ts'
import { parseJsonCell } from './explain-statement.ts'

/** A statement interrupted: by KILL QUERY or a time limit (ER_QUERY_INTERRUPTED, ER_QUERY_TIMEOUT, MariaDB's 1969). */
const INTERRUPTED: ReadonlySet<number> = new Set([1317, 3024, 1969])

/** Format 2 for this session; a server without the variable (before 8.3) cannot measure in JSON. */
async function jsonFormat2(conn: Conn): Promise<void> {
  try {
    await conn.query('SET SESSION explain_json_format_version = 2')
  } catch (err) {
    if (err instanceof AdapterError && err.nativeCode === 'ER_UNKNOWN_SYSTEM_VARIABLE') {
      throw new AdapterError('UNSUPPORTED', 'Measuring a plan needs MySQL 8.3 or later')
    }
    throw err
  }
}

/** The JSON of a plan the server measures by running `statement`, in a read-only transaction the caller's reset ends. */
export async function mysqlMeasuredPlan(
  conn: Conn,
  statement: string,
  run: RunTracker,
  mariadb: boolean
): Promise<unknown> {
  if (!mariadb) await jsonFormat2(conn)
  await conn.query('START TRANSACTION READ ONLY')
  await run.publish(conn)
  const sent = mariadb ? `ANALYZE FORMAT=JSON ${statement}` : `EXPLAIN ANALYZE FORMAT=JSON ${statement}`
  const raw = parseJsonCell(firstResult(await run.send(() => conn.query(sent))).rows[0]?.[0] ?? null)
  // KILL QUERY, like the time limit, may leave MySQL answering with the plan of a run cut short.
  if (run.cancelled) throw run.stopped()
  // MySQL stopped by its time limit still answers, with the plan of a run cut short (the steps it had not
  // reached say nothing, the top one says 0 rows): only a warning tells.
  const warnings = firstResult(await conn.query('SHOW WARNINGS')).rows
  if (warnings.some((w) => INTERRUPTED.has(Number(w[1])))) {
    throw new AdapterError('QUERY_FAILED', 'The statement was stopped before it finished (its time ran out)')
  }
  return raw
}

/** The JSON of an estimated plan; `needsFormat1` tells one that says nothing in the server's default format. */
export async function mysqlEstimatedPlan(
  conn: Conn,
  statement: string,
  needsFormat1: (raw: unknown) => boolean
): Promise<unknown> {
  const read = async () =>
    parseJsonCell(firstResult(await conn.query(`EXPLAIN FORMAT=JSON ${statement}`)).rows[0]?.[0] ?? null)
  await conn.query('START TRANSACTION')
  try {
    let raw = await read()
    // Format 2 (MySQL 9's default) has no plan for an UPDATE or DELETE; format 1 has.
    if (needsFormat1(raw)) {
      await conn.query('SET SESSION explain_json_format_version = 1')
      try {
        raw = await read()
      } finally {
        await conn.query('SET SESSION explain_json_format_version = DEFAULT')
      }
    }
    return raw
  } finally {
    await conn.query('ROLLBACK')
  }
}
