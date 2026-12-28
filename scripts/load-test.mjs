#!/usr/bin/env node
/**
 * tsmyadmin and phpMyAdmin under the same load: production images, the same CPU and memory limits, the same MySQL.
 *
 *   bun run load-test                       every scenario, three rounds, the two tools by turns (about 25 minutes)
 *   bun run load-test -- cells-12 --rounds=1
 *   bun run load-test -- --postgres         tsmyadmin alone on PostgreSQL, which phpMyAdmin does not support
 *
 * A scenario is `<action>-<people>` (scripts/load-drive.mjs lists the actions): `light-100` is a hundred people doing
 * light things, any other is that many people doing one heavy thing while five more browse.
 *
 * It needs Docker with about 4 GB free. Everything it starts is named `tsload-*`, is reached from inside Docker only
 * and is removed at the end. Numbers depend on the machine: compare the two tools of one run, not two runs.
 */
import { spawnSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'

const NETWORK = 'tsload'
const MYSQL = 'tsload-mysql'
const POSTGRES = 'tsload-postgres'
const LIMITS = ['--cpus', '2', '--memory', '1g', '--memory-swap', '1g']
const SCENARIOS = ['light-1', 'light-100', 'export-4', 'cells-6', 'cells-12', 'cells-20', 'text-12', 'binary-12']
const TOOLS = {
  tsmyadmin: {
    url: 'http://tsload-tsmyadmin:3100',
    image: 'tsmyadmin-load',
    env: {
      SESSION_SECRET: 'a-secret-for-the-load-test-only-0123456789',
      TSMYADMIN_ALLOWED_HOSTS: `${MYSQL}:3306,${POSTGRES}:5432`,
      COOKIE_SECURE: '0',
      // Everybody signs in from one address with one account here, which is what these two are there to limit.
      LOGIN_RATE_LIMIT: '100000',
      SESSION_MAX_PER_IDENTITY: '1000',
    },
  },
  phpmyadmin: { url: 'http://tsload-phpmyadmin', image: 'phpmyadmin:5', env: { PMA_HOST: MYSQL } },
}

const SEED = `
SET SESSION cte_max_recursion_depth = 2000000;
CREATE TABLE big (id INT PRIMARY KEY AUTO_INCREMENT, name VARCHAR(80), email VARCHAR(120), note VARCHAR(200),
  amount DECIMAL(10,2), created DATETIME, KEY (created));
INSERT INTO big (name, email, note, amount, created)
  WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000000)
  SELECT CONCAT('name ', i), CONCAT('user', i, '@example.com'), REPEAT(MD5(i), 3), i % 10000 / 7,
    '2024-01-01' + INTERVAL i MINUTE FROM n;
CREATE TABLE cells (id INT PRIMARY KEY AUTO_INCREMENT, body LONGTEXT);
INSERT INTO cells (body)
  WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 30) SELECT REPEAT('x', 8000000) FROM n;
CREATE TABLE mid (id INT PRIMARY KEY AUTO_INCREMENT, body LONGTEXT);
INSERT INTO mid (body)
  WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000) SELECT REPEAT(MD5(i), 3200) FROM n;
${Array.from({ length: 40 }, (_, i) => `CREATE TABLE t${i + 1} (id INT PRIMARY KEY, a INT, KEY (a));`).join('\n')}
`

const POSTGRES_SEED = `
CREATE TABLE big (id INT PRIMARY KEY GENERATED ALWAYS AS IDENTITY, name VARCHAR(80), email VARCHAR(120),
  note VARCHAR(200), amount DECIMAL(10,2), created TIMESTAMP);
INSERT INTO big (name, email, note, amount, created)
  SELECT 'name ' || i, 'user' || i || '@example.com', repeat(md5(i::text), 3), i % 10000 / 7.0,
    timestamp '2024-01-01' + i * interval '1 minute' FROM generate_series(1, 1000000) i;
CREATE INDEX ON big (created);
CREATE TABLE cells (id INT PRIMARY KEY, body TEXT);
INSERT INTO cells SELECT i, repeat('x', 8000000) FROM generate_series(1, 30) i;
CREATE TABLE mid (id INT PRIMARY KEY, body TEXT);
INSERT INTO mid SELECT i, repeat(md5(i::text), 3200) FROM generate_series(1, 1000) i;
${Array.from({ length: 40 }, (_, i) => `CREATE TABLE t${i + 1} (id INT PRIMARY KEY, a INT);`).join('\n')}
ANALYZE;
`

function docker(args, options = {}) {
  const run = spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 1 << 26, ...options })
  return { ok: run.status === 0, out: (run.stdout ?? '').trim(), err: (run.stderr ?? '').trim() }
}

function must(args, options) {
  const run = docker(args, options)
  if (!run.ok) throw new Error(`docker ${args.slice(0, 3).join(' ')} failed: ${run.err}`)
  return run.out
}

async function until(what, ready) {
  for (let i = 0; i < 120; i++) {
    if (ready()) return
    await sleep(500)
  }
  throw new Error(`${what} did not start`)
}

const sql = (text) => docker(['exec', '-i', MYSQL, 'mysql', '-h127.0.0.1', '-uroot', '-pload', 'load'], { input: text })
const remove = (...names) => docker(['rm', '-f', '-v', ...names])

async function startMysql() {
  must(['network', 'create', NETWORK])
  const settings = ['--innodb-buffer-pool-size=512M', '--skip-log-bin']
  const account = ['-e', 'MYSQL_ROOT_PASSWORD=load', '-e', 'MYSQL_DATABASE=load']
  const limits = ['--cpus', '3', '--memory', '2500m']
  must(['run', '-d', '--name', MYSQL, '--network', NETWORK, ...limits, ...account, 'mysql:8.4', ...settings])
  await until('MySQL', () => sql('SELECT 1').ok)
  const seeded = sql(SEED)
  if (!seeded.ok) throw new Error(`the test tables could not be made: ${seeded.err}`)
}

const psql = (text) =>
  docker(['exec', '-i', POSTGRES, 'psql', '-h127.0.0.1', '-Upostgres', '-dload', '-qv', 'ON_ERROR_STOP=1'], {
    input: text,
  })

async function startPostgres() {
  must(['network', 'create', NETWORK])
  const account = ['-e', 'POSTGRES_PASSWORD=load', '-e', 'POSTGRES_DB=load']
  const limits = ['--cpus', '3', '--memory', '2500m']
  must(['run', '-d', '--name', POSTGRES, '--network', NETWORK, ...limits, ...account, 'postgres:17'])
  await until('PostgreSQL', () => psql('SELECT 1').ok)
  const seeded = psql(POSTGRES_SEED)
  if (!seeded.ok) throw new Error(`the test tables could not be made: ${seeded.err}`)
}

/** One tool by itself, fresh: the connections and memory of a previous run would count against it. */
async function startTool(name) {
  remove(...Object.keys(TOOLS).map((tool) => `tsload-${tool}`))
  const { image, env, url } = TOOLS[name]
  const variables = Object.entries(env).flatMap(([key, value]) => ['-e', `${key}=${value}`])
  must(['run', '-d', '--name', `tsload-${name}`, '--network', NETWORK, ...LIMITS, ...variables, image])
  const probe = `fetch('${url}').then((r) => process.exit(r.status < 500 ? 0 : 1), () => process.exit(1))`
  await until(name, () => docker(['run', '--rm', '--network', NETWORK, 'oven/bun:1.5', 'bun', '-e', probe]).ok)
}

function measure(name, scenario) {
  const box = `tsload-${name}`
  const mount = `${import.meta.dirname}:/load:ro`
  const drive = [
    'oven/bun:1.5',
    'bun',
    '/load/load-drive.mjs',
    name,
    TOOLS[name].url,
    scenario,
    postgres ? 'postgres' : 'mysql',
  ]
  const run = docker(['run', '--rm', '--network', NETWORK, '--cpus', '3', '--memory', '1g', '-v', mount, ...drive])
  const peak = Number(docker(['exec', box, 'cat', '/sys/fs/cgroup/memory.peak']).out)
  const died = docker(['inspect', '-f', '{{.State.Running}}', box]).out !== 'true'
  const memory = died ? 'the whole tool was killed' : `peak ${Math.round(peak / 1048576)} MB`
  for (const line of run.out.split('\n').filter((l) => l.startsWith('{'))) {
    const { action, people, ok, failed, ...numbers } = JSON.parse(line)
    const rest = Object.entries(numbers).map(([key, value]) => `${key} ${value}`)
    console.log([scenario, name, `${action} x${people}`, `ok ${ok}`, `failed ${failed}`, ...rest, memory].join(' | '))
  }
  if (!run.ok)
    console.log(`${scenario} | ${name} | could not be measured: ${run.err.split('\n').at(-3) ?? ''} | ${memory}`)
}

const args = process.argv.slice(2)
const rounds = Number(args.find((a) => a.startsWith('--rounds='))?.slice(9) ?? 3)
const named = args.filter((a) => !a.startsWith('--'))
const postgres = args.includes('--postgres')
const tools = postgres ? ['tsmyadmin'] : Object.keys(TOOLS)
const scenarios = named.length > 0 ? named : SCENARIOS
try {
  must(['build', '-q', '-t', TOOLS.tsmyadmin.image, '.'], { cwd: `${import.meta.dirname}/..` })
  await (postgres ? startPostgres() : startMysql())
  for (let round = 1; round <= rounds; round++)
    for (const scenario of scenarios)
      for (const name of tools) {
        await startTool(name)
        measure(name, scenario)
      }
} finally {
  remove(MYSQL, POSTGRES, ...Object.keys(TOOLS).map((tool) => `tsload-${tool}`))
  docker(['network', 'rm', NETWORK])
}
