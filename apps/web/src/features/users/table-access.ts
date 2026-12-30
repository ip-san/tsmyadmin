import type { Dialect, Privilege } from '@tsmyadmin/shared'
import { capabilities, PRIVILEGES } from '@tsmyadmin/shared'

/** Where a privilege on a table comes from: the whole server, the database, the table itself, or some of its columns. */
export type Grant = { scope: 'server' | 'database' | 'table' } | { scope: 'columns'; columns: string[] }
export type TableAccess = Record<Privilege, Grant[]>

interface ParsedGrant {
  /** MySQL prints a partial revoke (`partial_revokes`) as a REVOKE line beside the global GRANT it narrows. */
  verb: 'GRANT' | 'REVOKE'
  privileges: { name: string; columns: string[] | null }[]
  /** `*` for a wildcard part; identifiers unquoted. */
  object: [string, string]
}

/** A place in a statement, and the pieces read from it one after another. */
class Scanner {
  i = 0

  constructor(
    private readonly s: string,
    private readonly quote: string
  ) {}

  space(): void {
    while (this.i < this.s.length && /\s/.test(this.s[this.i] ?? '')) this.i++
  }

  /** The keyword here, in upper case; null when none starts here. */
  word(): string | null {
    const m = /^[A-Za-z_]+/.exec(this.s.slice(this.i))
    if (!m) return null
    this.i += m[0].length
    return m[0].toUpperCase()
  }

  /** The quoted identifier here, unquoted; null when none starts here or it never ends. */
  ident(): string | null {
    const { s, quote } = this
    if (s[this.i] !== quote) return null
    let out = ''
    for (this.i++; this.i < s.length; this.i++) {
      if (s[this.i] !== quote) out += s[this.i]
      else if (s[this.i + 1] === quote) {
        out += quote
        this.i++
      } else {
        this.i++
        return out
      }
    }
    return null
  }

  /** Steps over `ch` when it is what comes next. */
  take(ch: string): boolean {
    if (this.s[this.i] !== ch) return false
    this.i++
    return true
  }

  /** `*`, or an identifier. */
  part(): string | null {
    return this.take('*') ? '*' : this.ident()
  }
}

/** The words of one privilege (`SELECT`, `CREATE TEMPORARY TABLES`): up to what is not a word, or to `ON`. */
function privilegeWords(sc: Scanner): string[] {
  const words: string[] = []
  for (;;) {
    sc.space()
    const at = sc.i
    const w = sc.word()
    if (w === null) return words
    if (w === 'ON') {
      sc.i = at
      return words
    }
    words.push(w)
  }
}

/** The columns a privilege is limited to: null when it names none, undefined when the list is not one. */
function columnList(sc: Scanner): string[] | null | undefined {
  if (!sc.take('(')) return null
  const columns: string[] = []
  for (;;) {
    sc.space()
    const c = sc.ident()
    if (c === null) return undefined
    columns.push(c)
    sc.space()
    if (!sc.take(',')) return sc.take(')') ? columns : undefined
  }
}

/** The privileges of a statement, each with its columns; null when they cannot be read. */
function privilegeList(sc: Scanner): ParsedGrant['privileges'] | null {
  const privileges: ParsedGrant['privileges'] = []
  for (;;) {
    const words = privilegeWords(sc)
    if (words.length === 0) return null
    sc.space()
    const columns = columnList(sc)
    if (columns === undefined) return null
    privileges.push({ name: words.join(' '), columns })
    sc.space()
    if (!sc.take(',')) return privileges
  }
}

/**
 * One `GRANT <privileges> ON <a>.<b> TO …` (or `REVOKE … FROM …`) statement as showGrants prints it (MySQL's SHOW GRANTS; the
 * statements the PostgreSQL adapter builds from the catalog). Anything else — role memberships, `ON SCHEMA`,
 * `ON DATABASE`, PROXY — gives null. Scanned rather than matched with one pattern because identifiers, column lists
 * included, may contain any character, `ON` and `,` among them.
 */
export function parseGrant(dialect: Dialect, statement: string): ParsedGrant | null {
  const sc = new Scanner(statement, capabilities(dialect).identifierQuote)
  const verb = sc.word()
  if (verb !== 'GRANT' && verb !== 'REVOKE') return null
  const privileges = privilegeList(sc)
  if (!privileges) return null
  sc.space()
  if (sc.word() !== 'ON') return null
  sc.space()
  const a = sc.part()
  if (a === null || !sc.take('.')) return null
  const b = sc.part()
  if (b === null) return null
  sc.space()
  return sc.word() === (verb === 'GRANT' ? 'TO' : 'FROM') ? { verb, privileges, object: [a, b] } : null
}

/** Whether a MySQL database-level grant's name (`_` and `%` are wildcards unless escaped) covers `db`. */
function coversDatabase(pattern: string, db: string): boolean {
  let source = ''
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i] ?? ''
    if (c === '\\' && i + 1 < pattern.length) {
      i++
      source += (pattern[i] ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    } else if (c === '_') source += '.'
    else if (c === '%') source += '[\\s\\S]*'
    else source += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${source}$`).test(db)
}

const EVERYTHING = new Set(['ALL', 'ALL PRIVILEGES'])
const sameGrant = (a: Grant, b: Grant) => JSON.stringify(a) === JSON.stringify(b)

/** Notes a grant under each of the privileges the names stand for. */
function addGrant(access: TableAccess, names: readonly string[], grant: Grant): void {
  for (const name of names) {
    for (const p of PRIVILEGES) {
      // Two database patterns covering this one say the same thing: listed once.
      if ((EVERYTHING.has(name) || name === p) && !access[p].some((g) => sameGrant(g, grant))) access[p].push(grant)
    }
  }
}

/** The table that is asked about. */
interface Place {
  dialect: Dialect
  db: string
  schema: string | undefined
  table: string
}

/** Notes what one GRANT gives on the table: by the whole server, by its database, or by itself and its columns. */
function addGranted(access: TableAccess, g: ParsedGrant, at: Place): void {
  const caps = capabilities(at.dialect)
  const [a, b] = g.object
  const whole = g.privileges.filter((p) => p.columns === null).map((p) => p.name)
  if (caps.serverWideGrants && a === '*' && b === '*') addGrant(access, whole, { scope: 'server' })
  else if (at.dialect === 'mysql' && b === '*' && coversDatabase(a, at.db))
    addGrant(access, whole, { scope: 'database' })
  else if (a === (caps.databasesAreSchemas ? at.db : (at.schema ?? 'public')) && b === at.table) {
    addGrant(access, whole, { scope: 'table' })
    for (const p of g.privileges)
      if (p.columns !== null) addGrant(access, [p.name], { scope: 'columns', columns: p.columns })
  }
}

/**
 * The privileges a MySQL partial revoke takes away from the global grant, for this database: it names one database
 * exactly (no wildcards) and narrows only the grant on *.*.
 */
function revokedHere(g: ParsedGrant, at: Place): string[] {
  const [a, b] = g.object
  return capabilities(at.dialect).serverWideGrants && b === '*' && a === at.db ? g.privileges.map((p) => p.name) : []
}

/**
 * What each account may do to one table, privilege by privilege, and why: a grant on the table or on some of its
 * columns, one on the whole database (MySQL), or the whole server (MySQL `*.*`, a PostgreSQL superuser).
 */
export function tableAccess(
  dialect: Dialect,
  db: string,
  schema: string | undefined,
  table: string,
  statements: readonly string[]
): TableAccess {
  const access = Object.fromEntries(PRIVILEGES.map((p) => [p, [] as Grant[]])) as TableAccess
  const at: Place = { dialect, db, schema, table }
  const revoked = new Set<string>()
  for (const statement of statements) {
    if (dialect === 'postgres' && /^ALTER ROLE "(?:[^"]|"")*" SUPERUSER\b/.test(statement)) {
      addGrant(access, ['ALL'], { scope: 'server' })
      continue
    }
    const g = parseGrant(dialect, statement)
    if (g?.verb === 'REVOKE') for (const name of revokedHere(g, at)) revoked.add(name)
    else if (g) addGranted(access, g, at)
  }
  const everything = [...EVERYTHING].some((name) => revoked.has(name))
  for (const p of PRIVILEGES) {
    if (everything || revoked.has(p)) access[p] = access[p].filter((g) => g.scope !== 'server')
  }
  return access
}
