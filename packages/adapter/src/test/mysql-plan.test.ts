import { describe, expect, it, vi } from 'vitest'
import { needsFormat1 } from '../mysql/explain.ts'
import { mysqlEstimatedPlan, mysqlMeasuredPlan } from '../sql/mysql-plan.ts'
import type { RunTracker } from '../sql-console.ts'
import { AdapterError } from '../types.ts'
import { type Answer, fail, rows, scripted } from './scripted-conn.ts'

/**
 * The statements that read a plan from MySQL and MariaDB, and what is made of the answers one server gives in only one
 * way: a version that cannot measure, a run cut short, a plan that says nothing in the default format.
 */

const PLAN = { query_plan: { operation: 'Table scan on t' } }
const planRow = (plan: unknown = PLAN) => rows([[JSON.stringify(plan)]])
const NO_WARNINGS: [RegExp, Answer] = [/^SHOW WARNINGS$/, rows([])]
const DONE: [RegExp, Answer] = [/^(SET SESSION explain_json_format_version = |START TRANSACTION|ROLLBACK$)/, rows([])]

function measure(rules: [RegExp, Answer][], { mariadb = false, cancelled = false } = {}) {
  const { conn, asked } = scripted([...rules, DONE, NO_WARNINGS])
  const order: string[] = []
  const run: RunTracker = {
    publish: vi.fn(async () => void order.push(`publish after ${asked.length}`)),
    send: async (fn) => {
      order.push(`send after ${asked.length}`)
      return fn()
    },
    cancelled,
    stopped: () => new AdapterError('QUERY_FAILED', 'The statement was stopped'),
    release: () => undefined,
    end: () => undefined,
  }
  return {
    plan: mysqlMeasuredPlan(conn, 'SELECT 1', run, mariadb),
    texts: () => asked.map((q) => q.text),
    order,
    run,
    conn,
  }
}

describe('mysqlMeasuredPlan', () => {
  it('asks MySQL for format 2, then runs the statement in a read-only transaction', async () => {
    const m = measure([[/^EXPLAIN ANALYZE/, planRow()]])
    expect(await m.plan).toEqual(PLAN)
    expect(m.texts()).toEqual([
      'SET SESSION explain_json_format_version = 2',
      'START TRANSACTION READ ONLY',
      'EXPLAIN ANALYZE FORMAT=JSON SELECT 1',
      'SHOW WARNINGS',
    ])
  })

  it('uses the ANALYZE of MariaDB, which has no format to set', async () => {
    const m = measure([[/^ANALYZE/, planRow()]], { mariadb: true })
    expect(await m.plan).toEqual(PLAN)
    expect(m.texts()).toEqual(['START TRANSACTION READ ONLY', 'ANALYZE FORMAT=JSON SELECT 1', 'SHOW WARNINGS'])
  })

  it('lets a cancel find the connection before the statement is sent, and sends it through the run', async () => {
    const m = measure([[/^EXPLAIN ANALYZE/, planRow()]])
    await m.plan
    expect(m.order).toEqual(['publish after 2', 'send after 2'])
    expect(m.run.publish).toHaveBeenCalledWith(m.conn)
  })

  it('says a server without the format setting is too old, and passes any other error on', async () => {
    const old = measure([[/^SET SESSION/, fail('QUERY_FAILED', 'ER_UNKNOWN_SYSTEM_VARIABLE')]])
    await expect(old.plan).rejects.toMatchObject({
      code: 'UNSUPPORTED',
      message: 'Measuring a plan needs MySQL 8.3 or later',
    })
    expect(old.texts()).toHaveLength(1)
    const denied = fail('PERMISSION_DENIED', 'ER_SPECIFIC_ACCESS_DENIED_ERROR')
    await expect(measure([[/^SET SESSION/, denied]]).plan).rejects.toBe(denied)
    // Not an adapter's error, whatever it carries.
    const foreign = Object.assign(new Error('x'), { nativeCode: 'ER_UNKNOWN_SYSTEM_VARIABLE' })
    await expect(measure([[/^SET SESSION/, foreign]]).plan).rejects.toBe(foreign)
  })

  it('refuses the plan of a run that was cancelled, though the server answered', async () => {
    const m = measure([[/^EXPLAIN ANALYZE/, planRow()]], { cancelled: true })
    await expect(m.plan).rejects.toMatchObject({ message: 'The statement was stopped' })
    expect(m.texts()).not.toContain('SHOW WARNINGS')
  })

  it.each([1317, 3024, 1969, '3024'])(
    'refuses the plan of a run cut short, which only warning %s tells',
    async (code) => {
      const warnings: [RegExp, Answer] = [
        /^SHOW WARNINGS$/,
        rows([
          ['Note', 1003, 'the statement as rewritten'],
          ['Warning', code, 'interrupted'],
        ]),
      ]
      await expect(measure([[/^EXPLAIN ANALYZE/, planRow()], warnings]).plan).rejects.toMatchObject({
        code: 'QUERY_FAILED',
        message: 'The statement was stopped before it finished (its time ran out)',
      })
    }
  )

  it('keeps the plan when the warnings are about something else', async () => {
    const note: [RegExp, Answer] = [/^SHOW WARNINGS$/, rows([['Note', 1003, 'the statement as rewritten']])]
    expect(await measure([[/^EXPLAIN ANALYZE/, planRow()], note]).plan).toEqual(PLAN)
  })

  it('answers null, not a crash, when the server gives no row', async () => {
    expect(await measure([[/^EXPLAIN ANALYZE/, rows([])]]).plan).toBeNull()
  })
})

describe('mysqlEstimatedPlan', () => {
  const SAYS_NOTHING = { query_plan: { operation: '<not executable by iterator executor>' } }
  /** A connection whose answers to EXPLAIN come one after another. */
  const explaining = (...answers: Answer[]) => {
    const s = scripted([DONE])
    const query = s.conn.query
    s.conn.query = async (text: string, params?: unknown[]) => {
      if (!text.startsWith('EXPLAIN')) return query(text, params)
      s.asked.push({ text, params })
      const answer = answers.shift() ?? rows([])
      if (answer instanceof Error) throw answer
      return answer
    }
    return { conn: s.conn, texts: () => s.asked.map((q) => q.text) }
  }

  it('explains in a transaction that is rolled back', async () => {
    const e = explaining(planRow())
    expect(await mysqlEstimatedPlan(e.conn, 'SELECT 1', needsFormat1)).toEqual(PLAN)
    expect(e.texts()).toEqual(['START TRANSACTION', 'EXPLAIN FORMAT=JSON SELECT 1', 'ROLLBACK'])
  })

  it('asks again in format 1 when the default format says nothing, and puts the format back', async () => {
    const format1 = { query_block: { select_id: 1 } }
    const e = explaining(planRow(SAYS_NOTHING), planRow(format1))
    expect(await mysqlEstimatedPlan(e.conn, 'DELETE FROM t', needsFormat1)).toEqual(format1)
    expect(e.texts()).toEqual([
      'START TRANSACTION',
      'EXPLAIN FORMAT=JSON DELETE FROM t',
      'SET SESSION explain_json_format_version = 1',
      'EXPLAIN FORMAT=JSON DELETE FROM t',
      'SET SESSION explain_json_format_version = DEFAULT',
      'ROLLBACK',
    ])
  })

  it('puts the format back and rolls back when the server refuses the statement', async () => {
    const refused = fail('QUERY_FAILED', 'ER_NO_SUCH_TABLE')
    const second = explaining(planRow(SAYS_NOTHING), refused)
    await expect(mysqlEstimatedPlan(second.conn, 'DELETE FROM t', needsFormat1)).rejects.toBe(refused)
    expect(second.texts().slice(-2)).toEqual(['SET SESSION explain_json_format_version = DEFAULT', 'ROLLBACK'])
    const first = explaining(refused)
    await expect(mysqlEstimatedPlan(first.conn, 'SELECT 1', needsFormat1)).rejects.toBe(refused)
    expect(first.texts().at(-1)).toBe('ROLLBACK')
  })

  it('answers null, not a crash, when the server gives no row', async () => {
    expect(await mysqlEstimatedPlan(explaining(rows([])).conn, 'SELECT 1', needsFormat1)).toBeNull()
  })
})
