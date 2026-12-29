#!/usr/bin/env node
/**
 * Functions too tangled to follow.
 *
 * Biome measures each function's cognitive complexity (branches and loops, the nested ones counted for more). Past
 * LIMIT a reader has to keep too many cases in mind at once. The repository has many such functions already, so this
 * is a ratchet on each file, by two numbers: `worst` (its most complex function) and `excess` (what all its functions
 * have above LIMIT, added up). Splitting a function lowers both, and a rename changes neither.
 *
 * - a file that is not in `scripts/complexity-baseline.json` may have no function past LIMIT;
 * - a file in the baseline fails if either number grew;
 * - it also fails while the baseline says more than the file has, so the numbers only go down. `--update-baseline`
 *   writes them; it refuses while the repository as a whole got worse, so code can move between files, but not grow.
 *
 * Tests are exempt: a `describe` counts all it holds, so one more plain case would make it "complex".
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const LIMIT = 15
const RULE = 'complexity/noExcessiveCognitiveComplexity'
const EXEMPT = /\.(?:test|spec)\.tsx?$|(?:^|\/)test\//
const BASELINE_FILE = 'scripts/complexity-baseline.json'
const UPDATE = 'bun run check:complexity -- --update-baseline'

/**
 * @typedef {{ path: string, line: number, score: number }} Found
 * @typedef {{ worst: number, excess: number }} Numbers
 */

/**
 * The two numbers of every file that has a function past the limit.
 * @param {Found[]} found
 * @returns {Record<string, Numbers>}
 */
export function byFile(found) {
  /** @type {Record<string, Numbers>} */
  const out = {}
  for (const { path, score } of [...found].sort((a, b) => a.path.localeCompare(b.path, 'en'))) {
    const n = out[path] ?? { worst: 0, excess: 0 }
    out[path] = { worst: Math.max(n.worst, score), excess: n.excess + score - LIMIT }
  }
  return out
}

/**
 * What is wrong, given the functions past the limit and the baseline.
 * @param {Found[]} found
 * @param {Record<string, Numbers>} baseline
 * @returns {string[]}
 */
export function evaluate(found, baseline) {
  const now = byFile(found)
  const problems = []
  for (const path of new Set([...Object.keys(now), ...Object.keys(baseline)])) {
    const n = now[path] ?? { worst: 0, excess: 0 }
    const known = baseline[path] ?? { worst: 0, excess: 0 }
    if (n.worst > known.worst || n.excess > known.excess) {
      const where = found.filter((f) => f.path === path).sort((a, b) => b.score - a.score)
      const was = baseline[path] ? ` (worst ${known.worst} → ${n.worst}, excess ${known.excess} → ${n.excess})` : ''
      problems.push(
        `${path}: more complex than before${was}. Split the function you changed (limit ${LIMIT}):\n` +
          where.map((f) => `    ${f.path}:${f.line}  ${f.score}`).join('\n')
      )
    } else if (n.worst < known.worst || n.excess < known.excess) {
      problems.push(`${path}: simpler than the baseline says; lower it (${UPDATE})`)
    }
  }
  return problems
}

/** @param {Record<string, Numbers>} files */
function whole(files) {
  const all = Object.values(files)
  return { worst: Math.max(0, ...all.map((n) => n.worst)), excess: all.reduce((sum, n) => sum + n.excess, 0) }
}

/**
 * The baseline as it should be now, or null where the repository as a whole got worse.
 * @param {Found[]} found
 * @param {Record<string, Numbers>} baseline
 */
export function updated(found, baseline) {
  const now = byFile(found)
  const [a, b] = [whole(now), whole(baseline)]
  return a.worst > b.worst || a.excess > b.excess ? null : now
}

/** @param {string} root @returns {Found[]} */
function measure(root) {
  const args = ['lint', `--only=${RULE}`, '--reporter=json', '--max-diagnostics=none', '.']
  const out = execFileSync(join(root, 'node_modules/.bin/biome'), args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  const { diagnostics, summary } = JSON.parse(out)
  // The reporter is experimental: an answer in another form must not pass for "nothing found".
  if (!Array.isArray(diagnostics) || summary?.diagnosticsNotPrinted !== 0 || !(summary.unchanged > 0))
    throw new Error('Biome did not report as expected; see measure() in scripts/check-complexity.mjs')
  return diagnostics
    .map(({ message, location }) => {
      const score = Number(/complexity of (\d+)/.exec(message)?.[1])
      if (!score) throw new Error(`Biome's message has no score: ${message}`)
      return { path: location.path, line: location.start.line, score }
    })
    .filter((f) => !EXEMPT.test(f.path))
}

const at = (path, ...scores) => scores.map((score, i) => ({ path, line: i + 1, score }))
const SELF_TEST = [
  { name: 'nothing past the limit', found: [], baseline: {}, problems: 0, update: true },
  { name: 'a new complex function', found: at('a.ts', 16), baseline: {}, problems: 1, update: false },
  {
    name: 'as before',
    found: at('a.ts', 40),
    baseline: { 'a.ts': { worst: 40, excess: 25 } },
    problems: 0,
    update: true,
  },
  {
    name: 'a function grew',
    found: at('a.ts', 41),
    baseline: { 'a.ts': { worst: 40, excess: 25 } },
    problems: 1,
    update: false,
  },
  {
    name: 'a second one appeared beside the worst',
    found: at('a.ts', 40, 16),
    baseline: { 'a.ts': { worst: 40, excess: 25 } },
    problems: 1,
    update: false,
  },
  {
    name: 'split in two that are still past the limit: better, so the baseline must follow',
    found: at('a.ts', 20, 18),
    baseline: { 'a.ts': { worst: 40, excess: 25 } },
    problems: 1,
    update: true,
  },
  { name: 'cleared', found: [], baseline: { 'a.ts': { worst: 40, excess: 25 } }, problems: 1, update: true },
  {
    name: 'moved to another file',
    found: at('b.ts', 40),
    baseline: { 'a.ts': { worst: 40, excess: 25 } },
    problems: 2,
    update: true,
  },
]

function selfTest() {
  const failed = SELF_TEST.filter(
    (c) => evaluate(c.found, c.baseline).length !== c.problems || (updated(c.found, c.baseline) !== null) !== c.update
  )
  for (const c of failed) console.error(`  - ${c.name}: got ${JSON.stringify(evaluate(c.found, c.baseline))}`)
  if (failed.length) {
    console.error('✗ complexity self-test FAILED')
    process.exit(1)
  }
  console.log(`✓ complexity self-test passed (${SELF_TEST.length} cases)`)
}

function main() {
  const args = process.argv.slice(2)
  if (args.includes('--self-test')) return selfTest()
  const root = process.cwd()
  const found = measure(root)
  const baseline = JSON.parse(readFileSync(join(root, BASELINE_FILE), 'utf8')).files
  if (args.includes('--update-baseline')) {
    const files = updated(found, baseline)
    if (files) {
      writeFileSync(join(root, BASELINE_FILE), `${JSON.stringify({ limit: LIMIT, files }, null, 2)}\n`)
      console.log(`✓ ${BASELINE_FILE} updated (${Object.keys(files).length} files)`)
      return
    }
    console.error(`✗ not updated: the repository as a whole got more complex. The baseline only goes down.`)
  }
  const problems = evaluate(found, baseline)
  for (const p of problems) console.error(`✗ ${p}`)
  if (problems.length) {
    console.error(`✗ complexity check FAILED (${problems.length})`)
    process.exit(1)
  }
  console.log(
    `✓ complexity check passed (${found.length} functions past ${LIMIT} on the baseline, excess ${whole(baseline).excess})`
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
