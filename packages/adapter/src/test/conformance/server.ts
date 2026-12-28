import { describe, expect, it } from 'vitest'
import { mysqlAccount } from '../../mysql/users.ts'
import { quoteIdent } from '../../sql/quote.ts'
import type { ConformanceEnv } from './env.ts'
import { EXEC } from './helpers.ts'

/** Conformance: the blocks of `server` (in the order they have always run in). */
export function describeServer(env: ConformanceEnv): void {
  const { ctx, ns, dialect, scratch, exec, execOk, isMariaDb } = env
  /**
   * Whether the server preloads pg_stat_statements; when it does, the extension is made in the database (like HypoPG,
   * by the tests, so the fixtures stay plain SQL).
   */
  const pgStatStatements = async () => {
    const first = (await exec('SHOW shared_preload_libraries'))[0]
    const loaded = first?.kind === 'rows' ? String(first.result.rows[0]?.[0] ?? '') : ''
    if (!/\bpg_stat_statements\b/.test(loaded)) return false
    await execOk('CREATE EXTENSION IF NOT EXISTS pg_stat_statements')
    return true
  }
  describe('serverInfo', () => {
    it('reports version, uptime and the connected user', async () => {
      const info = await env.db.serverInfo()
      expect(info.dialect).toBe(dialect)
      expect(info.version).toMatch(/^\d+\./)
      expect(info.uptimeSec === null || info.uptimeSec >= 0).toBe(true)
      expect(info.currentUser).toContain('tsmyadmin')
    })
  })

  describe('serverCatalog', () => {
    it('lists collations, engines (access methods) and plugins (extensions), row by row as wide as the columns', async () => {
      const find = async (kind: 'collations' | 'engines' | 'plugins', column: string) => {
        const catalog = await env.db.serverCatalog(kind)
        for (const row of catalog.rows) expect(row).toHaveLength(catalog.columns.length)
        const at = catalog.columns.indexOf(column as never)
        expect(at, `${kind} has ${column}`).toBeGreaterThanOrEqual(0)
        return catalog.rows.map((r) => r[at])
      }
      // Something every server of the dialect has.
      expect(await find('collations', 'collation')).toContain(dialect === 'mysql' ? 'utf8mb4_bin' : 'C')
      expect(await find('engines', 'name')).toContain(dialect === 'mysql' ? 'InnoDB' : 'btree')
      expect(await find('plugins', 'name')).toContain(dialect === 'mysql' ? 'InnoDB' : 'plpgsql')
    })
  })

  describe('diagnostics', () => {
    it('answers with a status instead of an error for what this server lacks or the account may not read', async () => {
      if (dialect === 'postgres') {
        // The compose and CI servers preload pg_stat_statements (an older local image does not: rebuild it); everything
        // else is MySQL's.
        if (await pgStatStatements()) {
          expect((await env.db.diagnostics('statements')).status).toBe('ok')
          expect((await env.db.diagnostics('recentStatements')).status).toBe('ok')
        } else {
          expect(['noExtension', 'denied']).toContain((await env.db.diagnostics('statements')).status)
          expect(['noExtension', 'denied']).toContain((await env.db.diagnostics('recentStatements')).status)
        }
        for (const kind of ['slowLog', 'generalLog', 'engineStatus', 'binlogEvents'] as const)
          expect((await env.db.diagnostics(kind)).status).toBe('unsupported')
        return
      }
      // performance_schema's digests: on by default in MySQL 8 (the compose and CI servers), off in MariaDB (and no
      // sample of a statement there).
      const statements = (await env.db.diagnostics('statements')).status
      if (await isMariaDb()) expect(['disabled', 'unsupported']).toContain(statements)
      else expect(statements).toBe('ok')
      const engine = await env.db.diagnostics('engineStatus')
      expect(['ok', 'denied']).toContain(engine.status)
      if (engine.status === 'ok') expect(engine.text).toMatch(/INNODB/i)

      // MariaDB keeps no binary log until asked; MySQL 8 does.
      const events = await env.db.diagnostics('binlogEvents')
      expect(['ok', 'disabled', 'denied']).toContain(events.status)
      if (events.status === 'ok') {
        expect(events.columns).toEqual(['logName', 'position', 'eventType', 'serverId', 'endPosition', 'info'])
        expect(events.rows.length).toBeGreaterThan(0)
        // The file name is only taken from what SHOW BINARY LOGS lists.
        await expect(env.db.diagnostics('binlogEvents', { file: "nope'; SELECT 1 -- " })).rejects.toThrow(
          /Unknown binary log/
        )
      }

      // A log that is off, or goes to a file, says so.
      expect(['ok', 'disabled', 'notTable', 'denied']).toContain((await env.db.diagnostics('slowLog')).status)
      expect(['ok', 'disabled', 'notTable', 'denied']).toContain((await env.db.diagnostics('generalLog')).status)
    })

    it('lists what another connection ran, newest first, and leaves out its own statements', async () => {
      if (dialect === 'postgres') {
        if (!(await pgStatStatements())) return
        // pg_stat_statements is loaded: a statement counted once shows with its call count, the tool's own do not.
        const other = ctx.create()
        const marker = `recentmark_${scratch}`
        try {
          // A statement the console does not wrap (a read is wrapped in `_tsmyadmin`, which the history hides as
          // this tool's own), and an identifier, which pg_stat_statements' normalising of literals leaves alone.
          await other.executeSql(ns, `CREATE TEMP TABLE ${marker} (a int)`, EXEC)
          const after = await env.db.diagnostics('recentStatements')
          expect(after.columns).toEqual(['statement', 'runs'])
          expect(after.rows.some((r) => r[0]?.includes(marker) && Number(r[1]) >= 1)).toBe(true)
          expect(after.rows.some((r) => /^\s*(discard|rollback)/i.test(r[0] ?? ''))).toBe(false)
        } finally {
          await other.close()
        }
        return
      }
      const value = async (sql: string) => {
        const first = (await exec(sql))[0]
        return first?.kind === 'rows' ? first.result.rows[0]?.[0] : undefined
      }
      const on = await value('SELECT @@GLOBAL.general_log')
      const output = await value('SELECT @@GLOBAL.log_output')
      const set = await exec("SET GLOBAL log_output = 'TABLE'; SET GLOBAL general_log = 1", { stopOnError: false })
      // The account may not change server variables (the CI MariaDB user): nothing to enable, nothing to check.
      if (set.some((r) => r.kind === 'error')) return
      const other = ctx.create()
      try {
        const app = `appmark_${scratch}`
        const own = `ownmark_${scratch}`
        await other.executeSql(ns, `SELECT '${app}'`, EXEC)
        // A statement of this adapter's own connections is what the history leaves out.
        await exec(`SELECT '${own}'`)
        const report = await env.db.diagnostics('recentStatements')
        expect(report.status).toBe('ok')
        expect(report.columns).toEqual(['time', 'statement'])
        const seen = report.rows.map((r) => r[1] ?? '')
        expect(seen.some((sql) => sql.includes(app))).toBe(true)
        expect(seen.some((sql) => sql.includes(own))).toBe(false)
        // Newest first, and `since` asks only for what came after it.
        const times = report.rows.map((r) => r[0] ?? '')
        expect([...times].sort().reverse()).toEqual(times)
        const newest = times[0] ?? ''
        // The general log is the whole server's: another suite running at the same time writes to it too, so what
        // must be absent after `newest` is what this suite ran, not every row.
        const after = await env.db.diagnostics('recentStatements', { since: newest })
        expect(after.rows.filter((r) => r[1]?.includes(scratch))).toEqual([])
        await other.executeSql(ns, `SELECT '${app}_2'`, EXEC)
        const later = await env.db.diagnostics('recentStatements', { since: newest })
        expect(later.rows.some((r) => r[1]?.includes(`${app}_2`))).toBe(true)
      } finally {
        await other.close()
        await exec(
          `SET GLOBAL general_log = ${on === 1 || on === '1' ? 1 : 0}; SET GLOBAL log_output = '${String(output).replaceAll("'", '')}'`,
          { stopOnError: false }
        )
      }
    })

    it('lists the costly statements with the database each ran in and its values, where the server keeps them', async () => {
      if (dialect !== 'mysql') return
      // The same text in every run: the server adds the runs up for as long as it is up, and keeps one of them as the
      // sample, so a marker of this run's own might not be the one shown.
      const marker = 'digestmark'
      // A second long: among the costliest 50 (they are ranked by time) on the test servers.
      const statement = `SELECT SLEEP(1) AS slept, '${marker}' AS mark`
      const runsSoFar = async () => {
        const before = await env.db.diagnostics('statements')
        if (before.status !== 'ok') return 0
        return Number(before.rows.find((r) => r[0] === statement && r[1] === ns.database)?.[2] ?? 0)
      }
      const before = await runsSoFar()
      await execOk(statement)
      const report = await env.db.diagnostics('statements')
      // MariaDB keeps no digests by default, nor a sample of a statement: nothing to check there.
      if (report.status !== 'ok') return
      expect(report.columns).toEqual(['statement', 'database', 'runs', 'totalSeconds', 'maxSeconds', 'rowsExamined'])
      // A server whose digest table filled up counts new statements in one row with no text (a long-used one, not CI's).
      const lost = (await execOk("SHOW GLOBAL STATUS LIKE 'Performance_schema_digest_lost'"))[0]
      const full = lost?.kind === 'rows' && Number(lost.result.rows[0]?.[1] ?? 0) > 0
      // As it ran, values and all, in the database it ran in: its plan can be read there.
      const row = report.rows.find((r) => r[0] === statement && r[1] === ns.database)
      if (!full) expect(row?.slice(0, 3)).toEqual([statement, ns.database, String(before + 1)])
      // What this tool asks the server about itself is not among them.
      expect(report.rows.some((r) => /^\s*(SHOW|SET|EXPLAIN)\b/i.test(r[0] ?? ''))).toBe(false)
    })

    it('groups the statements of the slow log table when it is switched on', async () => {
      if (dialect !== 'mysql') return
      const value = async (sql: string) => {
        const first = (await exec(sql))[0]
        return first?.kind === 'rows' ? first.result.rows[0]?.[0] : undefined
      }
      const on = await value('SELECT @@GLOBAL.slow_query_log')
      const output = await value('SELECT @@GLOBAL.log_output')
      const marker = `slowmark_${scratch}`
      const set = await exec("SET GLOBAL log_output = 'TABLE'; SET GLOBAL slow_query_log = 1", { stopOnError: false })
      // The account may not change server variables (the CI MariaDB user): nothing to enable, nothing to check.
      if (set.some((r) => r.kind === 'error')) return
      try {
        await exec(`SET SESSION long_query_time = 0; SELECT '${marker}'`, { stopOnError: false })
        const report = await env.db.diagnostics('slowLog')
        expect(report.status).toBe('ok')
        expect(report.columns).toEqual(['statement', 'database', 'runs', 'totalSeconds', 'maxSeconds', 'rowsExamined'])
        // Said with the database it ran in, where its plan is read.
        expect(report.rows.some((r) => r[0]?.includes(marker) && r[1] === ns.database && Number(r[2]) >= 1)).toBe(true)
      } finally {
        await exec(
          `SET GLOBAL slow_query_log = ${on === 1 || on === '1' ? 1 : 0}; SET GLOBAL log_output = '${String(output).replaceAll("'", '')}'`,
          {
            stopOnError: false,
          }
        )
      }
    })
  })

  describe('replicationInfo', () => {
    it('reports a lone server as standalone, with its logs, and hides what an account may not read', async () => {
      const info = await env.db.replicationInfo()
      // The compose servers replicate nothing.
      expect(info.role).toBe('standalone')
      expect(info.source ?? []).toEqual([])
      expect(info.replicas ?? []).toEqual([])
      // MySQL 8 keeps binary logs by default (MariaDB does not: null there); PostgreSQL always has WAL.
      if (dialect === 'postgres' || !(await isMariaDb())) {
        expect(info.logs?.length ?? 0).toBeGreaterThan(0)
        expect(info.logs?.[0]?.name).toMatch(dialect === 'mysql' ? /\.\d+$/ : /^[0-9A-F]{24}$/)
      }
      // An account without the privilege gets the parts it cannot read as null, not an error.
      const name = `rep_${scratch}`
      if (dialect === 'mysql') {
        await execOk(
          `CREATE USER ${mysqlAccount({ name, host: '%' })} IDENTIFIED BY 'rp-pw'; GRANT SELECT ON ${quoteIdent(dialect, ns.database)}.* TO ${mysqlAccount({ name, host: '%' })}`
        )
      } else {
        await execOk(
          `CREATE ROLE ${quoteIdent(dialect, name)} LOGIN PASSWORD 'rp-pw'; GRANT CONNECT ON DATABASE ${quoteIdent(dialect, ns.database)} TO ${quoteIdent(dialect, name)}`
        )
      }
      const plain = ctx.createAs(name, 'rp-pw')
      try {
        const limited = await plain.replicationInfo()
        // MySQL keeps the replication state from such an account, so its role cannot be told (PostgreSQL shows
        // the views to anyone, with the details blanked, and the role stays known).
        expect(limited.role).toBe(dialect === 'mysql' ? 'unknown' : 'standalone')
        expect(limited.logs).toBeNull()
      } finally {
        await plain.close()
        if (dialect === 'mysql') await exec(`DROP USER IF EXISTS ${mysqlAccount({ name, host: '%' })}`)
        else await exec(`DROP OWNED BY ${quoteIdent(dialect, name)}; DROP ROLE IF EXISTS ${quoteIdent(dialect, name)}`)
      }
    })
  })

  describe('listVariables', () => {
    it('includes max_connections', async () => {
      const vars = await env.db.listVariables()
      const mc = vars.find((v) => v.name === 'max_connections')
      expect(mc).toBeDefined()
      expect(Number(mc?.value)).toBeGreaterThan(0)
    })
  })

  describe('listStatus', () => {
    it('returns numeric counters', async () => {
      const status = await env.db.listStatus()
      expect(status.length).toBeGreaterThan(5)
      expect(status.every((s) => typeof s.name === 'string' && typeof s.value === 'string')).toBe(true)
    })
  })

  describe('listProcesses', () => {
    it('lists at least this connection', async () => {
      const procs = await env.db.listProcesses()
      expect(procs.length).toBeGreaterThan(0)
      expect(procs.every((p) => /^\d+$/.test(p.id))).toBe(true)
      expect(procs.some((p) => p.user?.includes('tsmyadmin'))).toBe(true)
    })
  })

  describe('killProcess', () => {
    it('terminates another connection running a slow query', async () => {
      const victim = ctx.create()
      const marker = `slow_${scratch}`
      const slow = victim.executeSql(ns, `${ctx.slowSql} /* ${marker} */`, { ...EXEC, timeoutMs: 60_000 })
      let target: string | undefined
      for (let i = 0; i < 40 && !target; i++) {
        await new Promise((r) => setTimeout(r, 100))
        target = (await env.db.listProcesses()).find((p) => p.query?.includes(marker))?.id
      }
      expect(target).toBeDefined()
      await env.db.killProcess(target as string)
      const results = await slow
      expect(results[0]?.kind).toBe('error')
      await victim.close()
    })

    it("cancels only the statement in 'query' mode, leaving the connection usable", async () => {
      const victim = ctx.create()
      const marker = `cancel_${scratch}`
      const slow = victim.executeSql(ns, `${ctx.slowSql} /* ${marker} */`, { ...EXEC, timeoutMs: 60_000 })
      let target: string | undefined
      for (let i = 0; i < 40 && !target; i++) {
        await new Promise((r) => setTimeout(r, 100))
        target = (await env.db.listProcesses()).find((p) => p.query?.includes(marker))?.id
      }
      expect(target).toBeDefined()
      await env.db.killProcess(target as string, 'query')
      await slow
      // The connection itself is still there — that is the whole difference from a connection kill.
      const alive = async () => (await env.db.listProcesses()).some((p) => p.id === target)
      expect(await alive()).toBe(true)

      // ...and killing the connection does remove it.
      await env.db.killProcess(target as string, 'connection')
      let gone = false
      for (let i = 0; i < 40 && !gone; i++) {
        await new Promise((r) => setTimeout(r, 100))
        gone = !(await alive())
      }
      expect(gone).toBe(true)
      await victim.close()
    })

    it('rejects non-numeric ids and unknown backends', async () => {
      await expect(env.db.killProcess('1; DROP TABLE users')).rejects.toMatchObject({ name: 'AdapterError' })
      await expect(env.db.killProcess('999999999')).rejects.toMatchObject({ name: 'AdapterError' })
    })
  })

  describe('lockWaits', () => {
    it('pairs a session waiting on a row lock with the session holding it, which the kill flow then ends', async () => {
      const t = `${scratch}_lockwait`
      await execOk(`CREATE TABLE ${t} (id INT PRIMARY KEY, v INT)`)
      await execOk(`INSERT INTO ${t} VALUES (1, 0)`)
      const holder = ctx.create()
      const waiter = ctx.create()
      const holdMark = `lockhold_${scratch}`
      const waitMark = `lockwait_${scratch}`
      try {
        // A transaction cannot outlive one executeSql call (each ends in ROLLBACK), so the holder keeps its row
        // lock by sleeping inside the same script; the waiter gives up on its own after a few seconds at most.
        const holding = holder.executeSql(
          ns,
          `${dialect === 'mysql' ? 'START TRANSACTION' : 'BEGIN'};
UPDATE ${t} SET v = 1 WHERE id = 1;
SELECT ${dialect === 'mysql' ? 'SLEEP(20)' : 'pg_sleep(20)'} /* ${holdMark} */`,
          { ...EXEC, timeoutMs: 60_000 }
        )
        let holderId: string | undefined
        for (let i = 0; i < 50 && !holderId; i++) {
          await new Promise((r) => setTimeout(r, 100))
          holderId = (await env.db.listProcesses()).find((p) => p.query?.includes(holdMark))?.id
        }
        expect(holderId).toBeDefined()
        const waiting = waiter.executeSql(
          ns,
          `${dialect === 'mysql' ? 'SET SESSION innodb_lock_wait_timeout = 15' : "SET lock_timeout = '15s'"};
UPDATE ${t} SET v = 2 WHERE id = 1 /* ${waitMark} */`,
          { ...EXEC, timeoutMs: 30_000 }
        )
        let wait: Awaited<ReturnType<typeof env.db.lockWaits>>['waits'][number] | undefined
        let report: Awaited<ReturnType<typeof env.db.lockWaits>> | undefined
        for (let i = 0; i < 50 && !wait; i++) {
          await new Promise((r) => setTimeout(r, 100))
          report = await env.db.lockWaits()
          // Other suites share the server: only the pair this test made counts.
          wait = report.waits.find((w) => w.blocked.query?.includes(waitMark))
        }
        expect(report?.status).toBe('ok')
        expect(wait).toBeDefined()
        expect(wait?.blocking.id).toBe(holderId)
        expect(wait?.blocking.user).toContain('tsmyadmin')
        expect(wait?.blocking.query).toContain(holdMark)
        expect(wait?.blocking.transactionSec).toBeGreaterThanOrEqual(0)
        expect(wait?.blocked.user).toContain('tsmyadmin')
        expect(wait?.blocked.database).toBe(ns.database)
        expect(wait?.blocked.waitSec).toBeGreaterThanOrEqual(0)
        expect(wait?.table).toContain(t)
        expect(wait?.mode).toBeTruthy()
        expect(report?.connections.current).toBeGreaterThanOrEqual(2)
        expect(report?.connections.max).toBeGreaterThan(0)

        // PostgreSQL hides other roles' statements, states and wait events from an account without
        // pg_read_all_stats: the sessions and the wait between them are listed all the same, and said to be hidden.
        if (dialect === 'postgres') {
          const name = `ns_${scratch}`
          const role = quoteIdent(dialect, name)
          await execOk(
            `CREATE ROLE ${role} LOGIN PASSWORD 'ns-pw'; GRANT CONNECT ON DATABASE ${quoteIdent(dialect, ns.database)} TO ${role}`
          )
          const plain = ctx.createAs(name, 'ns-pw')
          try {
            const seen = (await plain.lockWaits()).waits.find((w) => w.blocking.id === holderId)
            expect(seen?.blocked).toMatchObject({ id: wait?.blocked.id, query: null, hidden: true })
            expect(seen?.blocking).toMatchObject({ user: wait?.blocking.user, query: null, hidden: true })
            expect(seen?.table).toContain(t)
            expect(seen?.mode).toBe(wait?.mode)
            expect((await plain.listProcesses()).find((p) => p.id === holderId)).toMatchObject({
              query: null,
              hidden: true,
            })
          } finally {
            await plain.close()
            await exec(`DROP OWNED BY ${role}; DROP ROLE IF EXISTS ${role}`, { stopOnError: false })
          }
        }

        // Ending the holder releases the lock: its script fails, the waiting UPDATE goes through.
        await env.db.killProcess(holderId as string)
        expect((await holding).some((r) => r.kind === 'error')).toBe(true)
        expect((await waiting).map((r) => r.kind)).not.toContain('error')
        // InnoDB serves its information_schema tables from a cache refreshed every 0.1 s (MariaDB reads them).
        let cleared = false
        for (let i = 0; i < 20 && !cleared; i++) {
          cleared = !(await env.db.lockWaits()).waits.some((w) => w.blocked.query?.includes(waitMark))
          if (!cleared) await new Promise((r) => setTimeout(r, 100))
        }
        expect(cleared).toBe(true)
      } finally {
        await holder.close()
        await waiter.close()
        await exec(`DROP TABLE IF EXISTS ${t}`, { stopOnError: false })
      }
    })
  })
}
