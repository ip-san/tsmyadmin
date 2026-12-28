/**
 * The people of a load test (scripts/load-test.mjs runs this in a container beside the two tools): signs in to one
 * tool as many times as asked and repeats what a person does there. Prints one JSON line per measurement.
 *
 *   bun load-drive.mjs <tsmyadmin|phpmyadmin> <base url> <scenario> [postgres]
 *
 * An answer counts only when it holds the data asked for: a refusal is fast, and would look like speed.
 */
const [tool, base, scenario, server = 'mysql'] = process.argv.slice(2)
const POSTGRES = server === 'postgres'
const OURS = tool === 'tsmyadmin'
const ACCOUNT = POSTGRES
  ? { dialect: 'postgres', host: 'tsload-postgres', port: 5432, user: 'postgres', password: 'load', database: 'load' }
  : { dialect: 'mysql', host: 'tsload-mysql', port: 3306, user: 'root', password: 'load' }
const api = '/api/databases/load'

/** The cookies of `old` with those the response sets. */
function cookies(res, old = '') {
  const jar = new Map(
    old
      .split('; ')
      .filter(Boolean)
      .map((pair) => [pair.split('=')[0], pair])
  )
  for (const line of res.headers.getSetCookie()) {
    const pair = line.split(';')[0]
    jar.set(pair.split('=')[0], pair)
  }
  return [...jar.values()].join('; ')
}

async function signInHere() {
  const res = await fetch(`${base}/api/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify(ACCOUNT),
  })
  if (res.status !== 201) throw new Error(`sign-in failed: ${res.status} ${await res.text()}`)
  return { cookie: cookies(res), token: '' }
}

async function signInToPhpMyAdmin() {
  const page = await fetch(`${base}/index.php?route=/`)
  const html = await page.text()
  const field = (name) => html.match(new RegExp(`name="${name}" value="([^"]*)"`))?.[1] ?? ''
  const sent = await fetch(`${base}/index.php?route=/`, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie: cookies(page) },
    body: new URLSearchParams({
      pma_username: ACCOUNT.user,
      pma_password: ACCOUNT.password,
      server: '1',
      token: field('token'),
      set_session: field('set_session'),
    }),
  })
  await sent.text()
  const cookie = cookies(sent, cookies(page))
  const home = await fetch(`${base}/index.php?route=/`, { headers: { cookie } })
  const body = await home.text()
  const token = body.match(/token:"([^"]+)"/)?.[1]
  if (!token || !body.includes('logout')) throw new Error(`phpMyAdmin sign-in failed: ${sent.status}`)
  return { cookie: cookies(home, cookie), token }
}

/** Reads the whole answer without keeping it (an export is 180 MB); `ok` when `marker` is in it. */
async function read(res, marker) {
  const decoder = new TextDecoder()
  let tail = ''
  let found = false
  let bytes = 0
  for await (const chunk of res.body) {
    bytes += chunk.length
    const text = tail + decoder.decode(chunk, { stream: true })
    found ||= text.includes(marker)
    tail = text.slice(-marker.length)
  }
  return { ok: res.ok && found, status: res.status, bytes }
}

const get = (who, path) => fetch(base + path, { headers: { cookie: who.cookie }, timeout: false })
const page = (who, route, rest = '') =>
  get(who, `/index.php?route=${route}&server=1&db=load&ajax_request=true&token=${encodeURIComponent(who.token)}${rest}`)

function runSql(who, sql, marker) {
  const request = OURS
    ? fetch(`${base}${api}/sql/stream`, {
        method: 'POST',
        headers: { cookie: who.cookie, 'content-type': 'application/json', origin: base },
        body: JSON.stringify({ sql }),
        timeout: false,
      })
    : fetch(`${base}/index.php?route=/sql`, {
        method: 'POST',
        headers: { cookie: who.cookie },
        body: new URLSearchParams({ ajax_request: 'true', server: '1', db: 'load', token: who.token, sql_query: sql }),
        timeout: false,
      })
  return request.then((res) => read(res, marker))
}

/** What our page of rows asks for: the rows and the table's structure, together. */
async function browseHere(who, offset) {
  const parts = await Promise.all([
    get(who, `${api}/tables/big/rows?limit=25&offset=${offset}`).then((r) => read(r, `name ${offset + 1}`)),
    get(who, `${api}/tables/big/structure`).then((r) => read(r, 'email')),
  ])
  return parts.find((p) => !p.ok) ?? parts[0]
}

const PHPMYADMIN_EXPORT = {
  db: 'load',
  table: 'big',
  server: '1',
  export_type: 'table',
  export_method: 'quick',
  quick_or_custom: 'quick',
  what: 'sql',
  output_format: 'sendit',
  filename_template: '@TABLE@',
  charset: 'utf-8',
  compression: 'none',
  allrows: '1',
  sql_structure_or_data: 'structure_and_data',
  sql_insert_syntax: 'both',
  sql_max_query_size: '50000',
  sql_type: 'INSERT',
}

const ACTIONS = {
  /** The tables of a database. */
  list: (who) => (OURS ? get(who, `${api}/tables`) : page(who, '/database/structure')).then((r) => read(r, 't40')),
  /** A page of 25 rows out of a million. */
  browse: (who, n) => {
    const offset = (n % 200) * 25
    if (OURS) return browseHere(who, offset)
    return page(who, '/sql', `&table=big&pos=${offset}&session_max_rows=25`).then((r) => read(r, `name ${offset + 1}`))
  },
  /** A small SELECT in the SQL tab. */
  select: (who) => runSql(who, 'SELECT id, name FROM big WHERE id < 20', 'name 19'),
  /** A page of a table with 8 MB of text in each row. */
  cells: (who) =>
    (OURS ? get(who, `${api}/tables/cells/rows?limit=25`) : page(who, '/sql', '&table=cells&pos=0')).then((r) =>
      read(r, 'xxxx')
    ),
  /** A SELECT over a thousand rows of 100 kB, as text and as binary. */
  text: (who) => runSql(who, 'SELECT * FROM mid', 'c4ca4238a0b9'),
  binary: (who) =>
    runSql(
      who,
      `SELECT id, ${POSTGRES ? "convert_to(body, 'UTF8')" : 'CAST(body AS BINARY)'} AS body FROM mid`,
      OURS ? '$bin' : 'BLOB'
    ),
  /** A million rows as SQL. */
  export: (who) =>
    OURS
      ? get(who, `${api}/export?tables=big&format=sql`).then((r) => read(r, 'name 1000000'))
      : fetch(`${base}/index.php?route=/export`, {
          method: 'POST',
          headers: { cookie: who.cookie },
          body: new URLSearchParams({ ...PHPMYADMIN_EXPORT, token: who.token }),
          timeout: false,
        }).then((r) => read(r, 'name 1000000')),
}

async function people(count) {
  const all = []
  for (let i = 0; i < count; i++) all.push(await (OURS ? signInHere() : signInToPhpMyAdmin()))
  return all
}

const attempt = (action, who, n) =>
  ACTIONS[action](who, n).catch((err) => ({ ok: false, status: 0, bytes: 0, error: String(err) }))

const at = (sorted, share) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? 0)

/** Everybody repeats `action` for `ms`. */
async function repeat(who, action, ms) {
  const started = performance.now()
  const times = []
  let failed = 0
  let n = 0
  await Promise.all(
    who.map(async (person) => {
      while (performance.now() - started < ms) {
        const sent = performance.now()
        const answer = await attempt(action, person, n++)
        if (answer.ok) times.push(performance.now() - sent)
        else {
          failed++
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
      }
    })
  )
  times.sort((a, b) => a - b)
  const perSecond = Math.round((times.length / (performance.now() - started)) * 1000)
  return { action, people: who.length, perSecond, p50: at(times, 0.5), p99: at(times, 0.99), ok: times.length, failed }
}

const report = (row) => console.log(JSON.stringify(row))
const [kind, count] = scenario.split('-')
if (kind === 'light') {
  const who = await people(Number(count))
  for (const action of ['list', 'browse', 'select']) report(await repeat(who, action, 4000))
} else {
  // Five people browse while `count` others do the heavy thing once.
  const front = await people(5)
  const back = await people(Number(count))
  const started = performance.now()
  const heavy = Promise.all(back.map((who) => attempt(kind, who, 0))).then((answers) =>
    report({
      action: kind,
      people: answers.length,
      ok: answers.filter((a) => a.ok).length,
      failed: answers.filter((a) => !a.ok).length,
      seconds: Math.round((performance.now() - started) / 100) / 10,
    })
  )
  await new Promise((resolve) => setTimeout(resolve, 300))
  report(await repeat(front, 'browse', 6000))
  await Promise.race([heavy, new Promise((resolve) => setTimeout(resolve, 60_000))])
}
process.exit(0)
