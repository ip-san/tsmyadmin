#!/usr/bin/env node
/**
 * Regular expressions that some input can hold for seconds or for ever (ReDoS), found by recheck.
 *
 * The API runs on one thread: a pattern that backtracks over a long text stops every session, not only the one that
 * sent it. A person does not see these by reading (`/;+$/` is one: it starts again at every `;` of a run in the middle).
 *
 * - `apps/api` and `packages`: any pattern whose time grows faster than its input fails, unless ACCEPTED says why no
 *   long input reaches it. Better: anchor it, make its parts exclude one another, or scan in one pass (`scanToken`).
 * - `apps/web`: only exponential ones fail. A quadratic one costs the person who typed the text a moment, no one else.
 *
 * Only literals are read (`new RegExp(…)` is not), and tests are skipped. `--self-test` checks the finder and the rule.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { parseSync } from 'oxc-parser'

// The checker's own programme, not Java (tried first where it is installed) and not the slower JavaScript build.
process.env.RECHECK_BACKEND ??= 'native'
const require = createRequire(import.meta.url)
const { check } = require('recheck')
const RECHECK_VERSION = require('recheck/package.json').version
const CACHE_FILE = 'node_modules/.cache/check-regex.json'

const SCOPES = ['apps/api/src', 'apps/web/src', 'packages/adapter/src', 'packages/shared/src']
const SKIP_DIRS = new Set(['node_modules', 'dist', 'test', 'testing'])
const SKIP_FILE = /\.test\.tsx?$|\.gen\.ts$/
const PARALLEL = 8
const TIMEOUT_MS = 20_000

/** [file, the pattern's beginning, why no long text reaches it]. */
const ACCEPTED = [
  ['apps/api/src/lib/export.ts', '/^ALTER TABLE .* ADD CONSTRAINT', 'a constraint as the server prints it'],
  [
    'apps/api/src/lib/import-rows.ts',
    '/([\\w:.-]+)\\s*=',
    'attributes TAG has already matched: no failed start to repeat',
  ],
  ['apps/api/src/lib/snapshot-diff.ts', '/^(\\)[^\\n]*?) AUTO_INCREMENT', 'the options line of SHOW CREATE TABLE'],
  ['apps/api/src/lib/totp.ts', '/=+$/', 'a secret this server made'],
  ['packages/adapter/src/mysql/create-statements.ts', '/^\\)(?:[^', 'the options line of SHOW CREATE TABLE'],
  ['packages/adapter/src/mysql/users.ts', '/(`(?:[^`]|``)*`', 'the account at the end of a line of SHOW GRANTS'],
  ['packages/adapter/src/postgres/export.ts', '/\\s+DEFAULT\\s', 'an argument as pg_get_functiondef prints it'],
  ['packages/adapter/src/postgres/program-detail.ts', '/^(?:(IN|OUT|INOUT)', 'an argument as the catalog prints it'],
  ['packages/adapter/src/sql/search.ts', '/^bytea', 'the name of a column type'],
  [
    'packages/shared/src/sql-secrets.ts',
    '/^([\\s\\S]*?\\b(?:\\w+_)?',
    'its end matches anything: the first keyword is taken, never retried',
  ],
]

/** The regular expression literals of a source text, with the line of each. */
export function literals(name, text) {
  const { program, errors } = parseSync(name, text)
  if (errors.length > 0) throw new Error(`${name}: ${errors[0].message}`)
  const out = []
  const visit = (node) => {
    if (node === null || typeof node !== 'object') return
    if (node.type === 'Literal' && node.regex)
      out.push({ literal: node.raw, line: text.slice(0, node.start).split('\n').length })
    else for (const child of Object.values(node)) visit(child)
  }
  visit(program)
  return out
}

/** The kind of growth when it is one the file's side may not have; null when the pattern is fine there. */
export function refused(file, result) {
  if (result.status === 'unknown') return 'not decided in time'
  if (result.status !== 'vulnerable') return null
  const { type } = result.complexity
  return file.startsWith('apps/web/') && type !== 'exponential' ? null : type
}

async function judge(literal) {
  const end = literal.lastIndexOf('/')
  // recheck knows `u`, not `v`; nothing here uses what only `v` has.
  return check(literal.slice(1, end), literal.slice(end + 1).replace('v', 'u'), { timeout: TIMEOUT_MS })
}

/**
 * The verdicts already reached on this machine: the same pattern and the same recheck give the same one, and all of
 * them together take about 20 seconds. Kept with the installed packages, so CI starts from none.
 */
function readVerdicts() {
  try {
    const kept = JSON.parse(readFileSync(CACHE_FILE, 'utf8'))
    if (kept.recheck === RECHECK_VERSION) return new Map(Object.entries(kept.verdicts))
  } catch {
    // None yet, or not readable: every pattern is judged.
  }
  return new Map()
}

function writeVerdicts(verdicts) {
  mkdirSync(dirname(CACHE_FILE), { recursive: true })
  writeFileSync(CACHE_FILE, JSON.stringify({ recheck: RECHECK_VERSION, verdicts: Object.fromEntries(verdicts) }))
}

/** Every item through `run`, a few at a time. */
async function each(items, run) {
  const queue = [...items]
  await Promise.all(
    Array.from({ length: PARALLEL }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await run(item)
    })
  )
}

function* sources(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) yield* sources(path)
    } else if (/\.tsx?$/.test(entry.name) && !SKIP_FILE.test(entry.name)) yield path
  }
}

async function selfTest() {
  const failed = []
  const expect = (name, got, wanted) => {
    if (JSON.stringify(got) !== JSON.stringify(wanted))
      failed.push(`${name}: got ${JSON.stringify(got)}, expected ${JSON.stringify(wanted)}`)
  }
  expect('finds literals only', literals('a.tsx', 'const a = b / c / d\nconst r = <p x={/a+$/g}>/no/</p> // /no/'), [
    { literal: '/a+$/g', line: 2 },
  ])
  for (const [file, literal, wanted] of [
    ['apps/api/src/a.ts', '/^[a-z]+$/', null],
    ['apps/api/src/a.ts', '/;+$/', 'polynomial'],
    ['apps/web/src/a.ts', '/;+$/', null],
    ['apps/web/src/a.ts', "/^(?:[^']|'(?:[^']|'')*')*x$/", 'exponential'],
  ])
    expect(`${file} ${literal}`, refused(file, await judge(literal)), wanted)
  if (failed.length === 0) return console.log('✓ regex self-test passed (5 cases)')
  console.error(`✗ regex self-test FAILED\n  - ${failed.join('\n  - ')}`)
  process.exitCode = 1
}

async function main() {
  if (process.argv.includes('--self-test')) return selfTest()
  /** The pattern → where it stands. */
  const found = new Map()
  for (const file of SCOPES.flatMap((dir) => [...sources(dir)]))
    for (const { literal, line } of literals(file, readFileSync(file, 'utf8')))
      found.set(literal, [...(found.get(literal) ?? []), { file, line }])
  const problems = []
  const used = new Set()
  const known = readVerdicts()
  const verdicts = new Map()
  await each([...found], async ([literal, places]) => {
    const result = known.get(literal) ?? (await judge(literal))
    if (result.status !== 'unknown')
      verdicts.set(literal, {
        status: result.status,
        complexity: result.complexity,
        attack: { pattern: result.attack?.pattern },
      })
    for (const { file, line } of places) {
      const kind = refused(file, result)
      if (kind === null) continue
      const accepted = ACCEPTED.find(([path, start]) => path === file && literal.startsWith(start))
      if (accepted) used.add(accepted)
      else
        problems.push(`${file}:${line}: ${kind}: ${literal}\n      slow on ${result.attack?.pattern ?? '(no example)'}`)
    }
  })
  writeVerdicts(verdicts)
  for (const entry of ACCEPTED)
    if (!used.has(entry))
      problems.push(`${entry[0]}: ${entry[1]}… is no longer slow or no longer there: take it out of ACCEPTED`)
  if (problems.length === 0) return console.log(`✓ regex check passed (${found.size} patterns, ${used.size} accepted)`)
  console.error(`✗ regex check FAILED (${problems.length})\n  - ${problems.sort().join('\n  - ')}`)
  process.exitCode = 1
}

await main()
