import { type ChildProcess, spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, expect, it } from 'vitest'

/**
 * The API is one process: when it is killed (out of memory), everybody is cut off until it runs again. What makes that
 * a pause and not a loss is checked here on the real process: with the store production uses, a session outlives a
 * SIGKILL, and a transaction that was running is not half kept.
 */
const target = new URL(process.env.TEST_MYSQL_URL ?? 'mysql://tsmyadmin:tsmyadmin@127.0.0.1:13306/tsmyadmin_test')
const DATABASE = target.pathname.slice(1)
const ACCOUNT = {
  dialect: 'mysql',
  host: target.hostname,
  port: Number(target.port),
  user: decodeURIComponent(target.username),
  password: decodeURIComponent(target.password),
}
const TABLE = 'it_crash'
const dir = mkdtempSync(path.join(tmpdir(), 'tsmyadmin-crash-'))
let running: ChildProcess | undefined

afterAll(() => {
  running?.kill('SIGKILL')
  rmSync(dir, { recursive: true, force: true })
})

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      probe.close(() => resolve(typeof address === 'object' && address ? address.port : 0))
    })
  })

async function start(port: number): Promise<ChildProcess> {
  const child = spawn('bun', [path.join(import.meta.dirname, 'index.ts')], {
    stdio: 'ignore',
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NODE_ENV: 'production',
      API_PORT: String(port),
      SESSION_SECRET: 'a-secret-for-the-crash-test-only-0123456789',
      SESSION_DB_PATH: path.join(dir, 'sessions.db'),
      TSMYADMIN_ALLOWED_HOSTS: `${ACCOUNT.host}:${ACCOUNT.port}`,
    },
  })
  running = child
  await expect
    .poll(
      () =>
        fetch(`http://127.0.0.1:${port}/readyz`).then(
          (r) => r.status,
          () => 0
        ),
      { timeout: 15_000, interval: 50 }
    )
    .toBe(200)
  return child
}

it('keeps the session, and nothing of an open transaction, when the process is killed and started again', async () => {
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  const headers: Record<string, string> = { 'content-type': 'application/json', origin: base }
  const sql = (text: string) =>
    fetch(`${base}/api/databases/${DATABASE}/sql`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sql: text }),
    })

  const first = await start(port)
  const login = await fetch(`${base}/api/session`, { method: 'POST', headers, body: JSON.stringify(ACCOUNT) })
  expect(login.status).toBe(201)
  headers.cookie = login.headers.get('set-cookie')?.split(';')[0] ?? ''
  await sql(`DROP TABLE IF EXISTS ${TABLE}; CREATE TABLE ${TABLE} (id INT PRIMARY KEY)`)
  try {
    const cut = sql(`START TRANSACTION; INSERT INTO ${TABLE} VALUES (1); SELECT SLEEP(20); COMMIT`).then(
      () => 'answered',
      () => 'cut off'
    )
    // The row is there for a reader that looks past the transaction: the script has reached its SLEEP.
    const dirty = `SET SESSION TRANSACTION ISOLATION LEVEL READ UNCOMMITTED; SELECT COUNT(*) AS n FROM ${TABLE}`
    await expect.poll(async () => (await sql(dirty)).text(), { timeout: 10_000 }).toContain('[[1]]')
    const gone = new Promise((resolve) => first.once('exit', resolve))
    first.kill('SIGKILL')
    await gone
    expect(await cut).toBe('cut off')

    await start(port)
    const again = await fetch(`${base}/api/session`, { headers })
    expect(again.status).toBe(200)
    expect(await again.json()).toMatchObject({ user: ACCOUNT.user })
    await expect.poll(async () => (await sql(dirty)).text(), { timeout: 10_000 }).toContain('[[0]]')
  } finally {
    await sql(`DROP TABLE IF EXISTS ${TABLE}`).catch(() => undefined)
  }
}, 60_000)
