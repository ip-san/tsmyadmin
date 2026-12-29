import { ADAPTER_METHOD_NAMES, AdapterError } from '@tsmyadmin/adapter'
import { FakeAdapter, fakeTable } from '@tsmyadmin/adapter/testing'
import { describe, expect, it } from 'vitest'
import { AUDITED_METHODS, PASSTHROUGH_METHODS, SQL_SUMMARY_MAX, summarise, withAudit } from './audit.ts'
import { createLogger } from './logging.ts'
import { withRequestContext } from './request-context.ts'

const who = { dialect: 'mysql' as const, host: 'db', port: 3306, user: 'root' }
const ns = { database: 'shop' }

function setup() {
  const lines: Record<string, unknown>[] = []
  const logger = createLogger('json', (l) => lines.push(JSON.parse(l)))
  const inner = new FakeAdapter({
    databases: { shop: { tables: { users: fakeTable('users', ['id', 'name'], [{ id: 1, name: 'A' }]) } } },
  })
  return { lines, inner, adapter: withAudit(inner, who, logger) }
}

describe('audit spec consistency', () => {
  it('classifies every DatabaseAdapter method as audited or pass-through', () => {
    expect([...AUDITED_METHODS, ...PASSTHROUGH_METHODS].sort()).toEqual([...ADAPTER_METHOD_NAMES].sort())
  })
})

describe('withAudit', () => {
  it('logs mutating calls with identity, request id and a value-free summary', async () => {
    const { lines, adapter } = setup()
    await withRequestContext({ requestId: 'req-1', redact: [] }, () =>
      adapter.updateRow(ns, 'users', { kind: 'pk', values: { id: 1 } }, { name: 'secret-value' })
    )
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      event: 'audit',
      action: 'updateRow',
      requestId: 'req-1',
      dbUser: 'root',
      dbHost: 'db:3306',
      database: 'shop',
      table: 'users',
      key: 'pk(id)',
      columns: ['name'],
      ok: true,
    })
    expect(JSON.stringify(lines[0])).not.toContain('secret-value')
  })

  it('does not log read-only calls and keeps their behaviour', async () => {
    const { lines, adapter, inner } = setup()
    expect(await adapter.listDatabases()).toMatchObject([{ name: 'shop' }])
    expect((await adapter.browseRows(ns, 'users', { offset: 0, limit: 10, sort: [], filters: [] })).total).toBe(1)
    expect(lines).toHaveLength(0)
    expect(inner.calls.map((c) => c.method)).toEqual(['listDatabases', 'browseRows'])
  })

  it('truncates SQL, counts statements/errors and scrubs redacted secrets', async () => {
    const { lines, adapter } = setup()
    const long = `SELECT '${'x'.repeat(SQL_SUMMARY_MAX)}'`
    await adapter.executeSql(ns, long, { maxRows: 1, timeoutMs: 1000, stopOnError: true })
    expect(String(lines[0]?.sql).length).toBeLessThanOrEqual(SQL_SUMMARY_MAX + 1)
    expect(lines[0]).toMatchObject({ sqlLength: long.length, statements: 1, errors: 0 })
    await withRequestContext({ requestId: 'r', redact: ['hunter2'] }, () =>
      adapter.executeSql(ns, "ALTER USER 'a'@'%' IDENTIFIED BY 'hunter2'", {
        maxRows: 1,
        timeoutMs: 1000,
        stopOnError: true,
      })
    )
    expect(JSON.stringify(lines[1])).not.toContain('hunter2')
    expect(lines[1]?.sql).toContain('****')
  })

  it('redacts passwords containing quotes, E-strings and dollar quoting', async () => {
    const { lines, adapter } = setup()
    const script = [
      "CREATE USER 'u'@'%' IDENTIFIED BY 'ab''cd-secret'",
      "CREATE ROLE r PASSWORD E'x\\'y-secret'",
      'ALTER ROLE r PASSWORD $$dollar-secret$$',
      'ALTER ROLE r PASSWORD $q$tagged-secret$q$',
      'SET PASSWORD = "dq""secret"',
    ].join(';\n')
    await adapter.executeSql(ns, script, { maxRows: 1, timeoutMs: 1000, stopOnError: true })
    const logged = String(lines[0]?.sql)
    for (const secret of ['cd-secret', 'y-secret', 'dollar-secret', 'tagged-secret', 'dq', 'secret"']) {
      expect(logged).not.toContain(secret)
    }
    expect(logged.match(/\*\*\*\*/g)).toHaveLength(5)
  })

  it('redacts password literals typed directly into SQL (no request context needed)', async () => {
    const { lines, adapter } = setup()
    const script = [
      "CREATE USER 'app'@'%' IDENTIFIED BY 'Sup3r!'",
      "ALTER USER 'app'@'%' IDENTIFIED WITH caching_sha2_password BY \"Qu0te\"",
      "CREATE ROLE r LOGIN PASSWORD 'pgpass'",
      "SET PASSWORD FOR 'x'@'%' = 'legacy'",
      "SELECT PASSWORD('fn')",
      "SELECT * FROM t WHERE note = 'password is fine here'",
      "ALTER USER 'a'@'%' IDENTIFIED BY 'newpw1' REPLACE 'currentpw'",
      "SET PASSWORD = 'newpw2' REPLACE 'currentpw2'",
      "CREATE USER 'h'@'%' IDENTIFIED WITH mysql_native_password AS '*HASHVALUE'",
      "REPLACE INTO t (a) VALUES ('kept')",
    ].join(';\n')
    await adapter.executeSql(ns, script, { maxRows: 1, timeoutMs: 1000, stopOnError: true })
    const logged = String(lines[0]?.sql)
    for (const secret of ['Sup3r!', 'Qu0te', 'pgpass', 'legacy', "'fn'", 'currentpw', 'newpw', '*HASHVALUE'])
      expect(logged).not.toContain(secret)
    expect(logged).toContain("REPLACE INTO t (a) VALUES ('kept')")
    expect(logged).toContain("IDENTIFIED BY '****'")
    expect(logged).toContain("PASSWORD '****'")
    expect(logged).toContain("note = 'password is fine here'")
  })

  it('redacts credentials hidden behind comments, Unicode / charset literals and unknown syntax', async () => {
    const { lines, adapter } = setup()
    const script = [
      "CREATE USER 'u'@'%' IDENTIFIED /*c*/ BY 'cmt-secret'",
      "ALTER ROLE r WITH PASSWORD U&'uni-secret'",
      "ALTER ROLE r PASSWORD --x\n'line-secret'",
      "ALTER USER 'u'@'%' IDENTIFIED WITH caching_sha2_password BY _utf8mb4'intro-secret'",
      "CREATE ROLE r2 LOGIN ENCRYPTED PASSWORD 'md5abc-secret' VALID UNTIL '2030-01-01'",
      "SELECT * FROM t WHERE note = 'a -- not a comment'",
    ].join(';\n')
    await adapter.executeSql(ns, script, { maxRows: 1, timeoutMs: 1000, stopOnError: true })
    const logged = String(lines[0]?.sql)
    for (const secret of ['cmt-secret', 'uni-secret', 'line-secret', 'intro-secret', 'md5abc-secret'])
      expect(logged).not.toContain(secret)
    // Comments are dropped from the summary, but a `--` inside a string is data and stays.
    expect(logged).not.toContain('/*c*/')
    expect(logged).toContain("note = 'a -- not a comment'")
  })

  it('redacts credentials nested in strings, replication / connection passwords and hex hashes', async () => {
    const { lines, adapter } = setup()
    const script = [
      "PREPARE s FROM 'CREATE USER u IDENTIFIED BY ''nested-secret'''",
      "DO $$ BEGIN EXECUTE 'ALTER ROLE r PASSWORD ''do-secret'''; END $$",
      "DO $$ BEGIN EXECUTE format('ALTER ROLE r PASSWORD %L', 'fmt-secret'); END $$",
      "CHANGE REPLICATION SOURCE TO SOURCE_HOST = 'h', SOURCE_PASSWORD = 'repl-secret'",
      "CREATE SUBSCRIPTION s CONNECTION 'host=x password=conn-secret dbname=d' PUBLICATION p",
      "SELECT dblink_connect('host=x password=link-secret')",
      "ALTER USER 'u'@'%' IDENTIFIED WITH caching_sha2_password AS 0x2441303024ABCDEF",
      "GRANT ALL ON *.* TO 'g'@'%' IDENTIFIED BY 'grant-secret' WITH GRANT OPTION",
      "PREPARE s2 FROM 'CREATE USER u2 IDENTIFIED BY ''semi;colon-secret'''",
      "SET @s = CONCAT('CREATE USER u3 IDENTIFIED BY ''', 'var;secret', '''')",
      "CREATE USER u4 IDENTIFIED BY 'open-secret",
    ].join(';\n')
    await adapter.executeSql(ns, script, { maxRows: 1, timeoutMs: 1000, stopOnError: true })
    const logged = String(lines[0]?.sql)
    for (const secret of [
      'semi;colon-secret',
      'var;secret',
      'open-secret',
      'nested-secret',
      'do-secret',
      'fmt-secret',
      'repl-secret',
      'conn-secret',
      'link-secret',
      '2441303024ABCDEF',
      'grant-secret',
    ])
      expect(logged).not.toContain(secret)
    // The tail after the last quote survives (the summary is cut at SQL_SUMMARY_MAX).
    expect(logged).toMatch(/IDENTIFIED BY '\*+' WI/)
  })

  it('reads comments and literals the way each server does', () => {
    const pg = (sql: string) => String(summarise('executeSql', [ns, sql], 'postgres').sql)
    const my = (sql: string) => String(summarise('executeSql', [ns, sql], 'mysql').sql)
    // Dollar tags may hold digits and non-ASCII letters; `#` is an operator on PostgreSQL, `--` needs no space.
    expect(pg('CREATE USER u PASSWORD $a1$se;cret$a1$')).not.toContain('cret')
    expect(pg("SELECT 5 # 3; CREATE USER u PASSWORD\n'hash-secret'")).not.toContain('hash-secret')
    expect(pg("SELECT 5 # 3; CREATE USER u PASSWORD\n'hash-secret'")).toContain('CREATE USER u PASSWORD')
    expect(pg("SELECT 'a\\'; SELECT 'b'; CREATE USER u PASSWORD /* x */ 'se;cret'")).not.toContain('cret')
    // MySQL: `1--1` is arithmetic; a versioned comment is a statement the server runs.
    expect(my("SELECT 1--1; CREATE USER u IDENTIFIED BY\n'dash-secret'")).not.toContain('dash-secret')
    expect(my("SELECT 1--1; CREATE USER u IDENTIFIED BY\n'dash-secret'")).toContain('SELECT 1--1')
    expect(my("SELECT 1; /*!80000 CREATE USER v IDENTIFIED BY 'ver-secret' */")).toContain('CREATE USER v')
    expect(my("SELECT 1; /*!80000 CREATE USER v IDENTIFIED BY 'ver-secret' */")).not.toContain('ver-secret')
    // PostgreSQL nests block comments: a statement after `/* /* */ */` is still a statement.
    expect(pg('/* /* */ -- */ CREATE TABLE hidden (id int); SELECT 1')).toContain('CREATE TABLE hidden')
    expect(pg("/* /* */ ' */ CREATE USER u PASSWORD 'nest-secret'")).not.toContain('nest-secret')
  })

  it('logs none of the leaks the property tests found (audit.property.test.ts)', () => {
    const pg = (sql: string) => String(summarise('executeSql', [ns, sql], 'postgres').sql)
    const my = (sql: string) => String(summarise('executeSql', [ns, sql], 'mysql').sql)
    // A closed literal, then one that never closes: the span used to end at the unclosed one's opening quote.
    expect(my("ALTER USER u IDENTIFIED BY 'new' REPLACE 'old-secret")).not.toContain('old-secret')
    // PostgreSQL ends `'a\'` at the quote; the pattern read `\'` as MySQL's escape and kept what followed.
    expect(pg("CREATE USER u PASSWORD 'a\\''pg-secret")).not.toContain('pg-secret')
    // A password in a connection URL, with no keyword around it.
    expect(pg("CREATE SUBSCRIPTION s CONNECTION 'postgresql://u:url-secret@h/db' PUBLICATION p")).not.toContain(
      'url-secret'
    )
    expect(my("CREATE TABLE f (id INT) ENGINE=FEDERATED CONNECTION='mysql://u:url-secret@h/db/t'")).not.toContain(
      'url-secret'
    )
  })

  it('logs an import as a labelled size, never its text', async () => {
    const { lines, adapter } = setup()
    await adapter.executeSql(ns, "INSERT INTO t VALUES (1, 'row value')", {
      maxRows: 1,
      timeoutMs: 1000,
      stopOnError: true,
      auditLabel: 'import',
    })
    expect(lines[0]).toMatchObject({ sql: '<import>', sqlLength: 37 })
    expect(JSON.stringify(lines[0])).not.toContain('row value')
  })

  it('counts the statements and errors of a run that returns no results', async () => {
    const lines: Record<string, unknown>[] = []
    const inner = new FakeAdapter({
      onSql: () => [
        { kind: 'affected', sql: 'a', affectedRows: 1, durationMs: 1 },
        { kind: 'error', sql: 'b', message: 'no', code: 'QUERY_FAILED' },
      ],
    })
    const logger = createLogger('json', (l) => lines.push(JSON.parse(l)))
    const who = { dialect: 'mysql', host: 'db', port: 3306, user: 'root' } as Parameters<typeof withAudit>[1]
    const seen: string[] = []
    const run = { maxRows: 1, timeoutMs: 1000, stopOnError: false, auditLabel: 'import', keepResults: false }
    const onResult = (r: { sql: string }) => void seen.push(r.sql)
    expect(await withAudit(inner, who, logger).executeSql(ns, 'a;b', { ...run, onResult })).toEqual([])
    expect(seen).toEqual(['a', 'b'])
    expect(lines[0]).toMatchObject({ action: 'executeSql', statements: 2, errors: 1, ok: true })
  })

  it('logs failures with ok=false and rethrows', async () => {
    const { lines, adapter } = setup()
    await expect(adapter.deleteRows(ns, 'users', [{ kind: 'pk', values: { id: 99 } }])).rejects.toBeInstanceOf(
      AdapterError
    )
    expect(lines[0]).toMatchObject({ action: 'deleteRows', rows: 1, key: 'pk(id)', ok: false, error: 'KEY_MISMATCH' })
    // The server's message would quote the offending value; only the error class reaches the log.
    expect(JSON.stringify(lines[0])).not.toContain('matched 0 rows')
  })

  it('logs a failed insert by error code, never by the message that quotes the value', async () => {
    const lines: Record<string, unknown>[] = []
    const logger = createLogger('json', (l) => lines.push(JSON.parse(l)))
    const inner = {
      ...new FakeAdapter({ databases: { shop: { tables: {} } } }),
      insertRow: () =>
        Promise.reject(
          new AdapterError('QUERY_FAILED', "ER_DUP_ENTRY: Duplicate entry 'alice@example.com'", undefined, {
            nativeCode: 'ER_DUP_ENTRY',
          })
        ),
    } as unknown as FakeAdapter
    const adapter = withAudit(inner, who, logger)
    await expect(adapter.insertRow(ns, 'users', { email: 'alice@example.com' })).rejects.toBeInstanceOf(AdapterError)
    expect(lines[0]).toMatchObject({
      action: 'insertRow',
      ok: false,
      error: 'QUERY_FAILED',
      nativeCode: 'ER_DUP_ENTRY',
    })
    expect(JSON.stringify(lines[0])).not.toContain('alice')
  })

  it('summarises every audited method without values', () => {
    expect(summarise('insertRow', [ns, 't', { a: 1, b: 'v' }])).toEqual({
      database: 'shop',
      table: 't',
      rows: 1,
      columns: ['a', 'b'],
    })
    expect(summarise('insertRows', [ns, 't', ['a'], [[1], [2]]])).toEqual({
      database: 'shop',
      table: 't',
      rows: 2,
      columns: ['a'],
    })
    // A measured run: how long it may run, never the statement (its literals are values).
    expect(summarise('analyzePlan', [ns, "SELECT * FROM t WHERE email = 'a@b'", 5_000])).toEqual({
      database: 'shop',
      sqlLength: 35,
      timeoutMs: 5_000,
    })
    expect(summarise('killProcess', ['42'])).toEqual({ processId: '42', killMode: 'connection' })
    expect(summarise('killProcess', ['42', 'query'])).toEqual({ processId: '42', killMode: 'query' })
    expect(summarise('deleteRows', [{ database: 'd', schema: 's' }, 't', [{ kind: 'ctid', value: '(0,1)' }]])).toEqual({
      database: 'd',
      schema: 's',
      table: 't',
      rows: 1,
      key: 'ctid',
    })
  })
})
