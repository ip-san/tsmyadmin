import type { Namespace, UserInfo, UserOp, UserRef } from '@tsmyadmin/shared'
import { PASSWORD_MASK } from '@tsmyadmin/shared'
import { type Conn, firstResult } from '../driver.ts'
import { pgLiteral } from '../sql/literal.ts'
import { privilegeList } from '../sql/privileges.ts'
import { quoteIdent } from '../sql/quote.ts'
import { AdapterError, type UserSqlBuilder, type UserStatement } from '../types.ts'

const id = (s: string) => quoteIdent('postgres', s)

/** The attributes a role is listed with: those it holds, and the two it lacks that every role has by default. */
function roleAttributes(row: unknown[]): string[] {
  const held: [unknown, string][] = [
    [row[1] === true, 'SUPERUSER'],
    [row[2] === true, 'CREATEROLE'],
    [row[3] === true, 'CREATEDB'],
    [row[7] === true, 'REPLICATION'],
    [row[8] === true, 'BYPASSRLS'],
    [row[9] !== true, 'NOINHERIT'],
    [row[4] !== true, 'NOLOGIN'],
  ]
  const until = row[5]
  const expires = until !== null && until !== undefined && String(until) !== 'infinity'
  return [...held.flatMap(([on, name]) => (on ? [name] : [])), ...(expires ? [`VALID UNTIL ${String(until)}`] : [])]
}

export async function pgListUsers(conn: Conn): Promise<UserInfo[]> {
  const r = firstResult(
    await conn.query(
      `SELECT rolname, rolsuper, rolcreaterole, rolcreatedb, rolcanlogin, rolvaliduntil, rolconnlimit, rolreplication, rolbypassrls, rolinherit
       FROM pg_roles WHERE rolname NOT LIKE 'pg\\_%' ORDER BY rolname`
    )
  )
  return r.rows.map((row) => {
    const limit = Number(row[6] ?? -1)
    return {
      name: String(row[0]),
      host: null,
      canLogin: row[4] === true,
      attributes: roleAttributes(row),
      limits: {
        require: 'NONE',
        maxQueries: 0,
        maxUpdates: 0,
        maxConnections: 0,
        maxUserConnections: Math.max(limit, 0),
      },
    }
  })
}

/**
 * Superuser, or CREATEROLE over a role that is not a superuser — from PostgreSQL 16, only one this role holds
 * ADMIN OPTION on (which its creator gets). A name with no role behind it is left to superusers.
 */
export async function pgCanManageAccount(conn: Conn, name: string): Promise<boolean> {
  const r = firstResult(
    await conn.query(
      `SELECT me.rolsuper OR (me.rolcreaterole AND t.oid IS NOT NULL AND NOT t.rolsuper
                AND (current_setting('server_version_num')::int < 160000
                     OR pg_has_role(me.oid, t.oid, 'MEMBER WITH ADMIN OPTION')))
       FROM pg_roles me LEFT JOIN pg_roles t ON t.rolname = $1
       WHERE me.rolname = current_user`,
      [name]
    )
  )
  return r.rows[0]?.[0] === true
}

/**
 * Column grants, one per table and privilege. The rows arrive grouped by table and privilege, so each run of them is
 * one GRANT with its columns in table order. Walked in order rather than collected into a keyed map: any separator
 * a key could use is a character an identifier is allowed to contain.
 */
function columnGrants(rows: unknown[][]): { table: string; privilege: string; columns: string[] }[] {
  const grants: { table: string; privilege: string; columns: string[] }[] = []
  for (const row of rows) {
    const table = `${id(String(row[0]))}.${id(String(row[1]))}`
    const privilege = String(row[2])
    const column = id(String(row[3]))
    const open = grants.at(-1)
    if (open && open.table === table && open.privilege === privilege) open.columns.push(column)
    else grants.push({ table, privilege, columns: [column] })
  }
  return grants
}

/** Role attributes, memberships and table/schema grants in the current database, as SQL. */
export async function pgShowGrants(conn: Conn, user: UserRef): Promise<string[]> {
  const role = firstResult(
    await conn.query(
      `SELECT rolsuper, rolcreaterole, rolcreatedb, rolcanlogin, rolinherit,
              current_database(), has_database_privilege($1, current_database(), 'CREATE'), rolreplication
       FROM pg_roles WHERE rolname = $1`,
      [user.name]
    )
  )
  const attrs = role.rows[0]
  if (!attrs) return []
  const flags = [
    attrs[0] === true ? 'SUPERUSER' : 'NOSUPERUSER',
    attrs[1] === true ? 'CREATEROLE' : 'NOCREATEROLE',
    attrs[2] === true ? 'CREATEDB' : 'NOCREATEDB',
    attrs[3] === true ? 'LOGIN' : 'NOLOGIN',
    attrs[4] === true ? 'INHERIT' : 'NOINHERIT',
    // Only when held: a copy of an account keeps it, and every other account's grants read as they always did.
    ...(attrs[7] === true ? ['REPLICATION'] : []),
  ]
  const out = [`ALTER ROLE ${id(user.name)} ${flags.join(' ')}`]
  const members = firstResult(
    await conn.query(
      `SELECT b.rolname FROM pg_auth_members m JOIN pg_roles b ON b.oid = m.roleid JOIN pg_roles r ON r.oid = m.member
       WHERE r.rolname = $1 ORDER BY b.rolname`,
      [user.name]
    )
  )
  for (const row of members.rows) out.push(`GRANT ${id(String(row[0]))} TO ${id(user.name)}`)
  if (attrs[6] === true) out.push(`GRANT CREATE ON DATABASE ${id(String(attrs[5]))} TO ${id(user.name)}`)
  const schemas = firstResult(
    await conn.query(
      `SELECT nspname FROM pg_namespace WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') AND nspname NOT LIKE 'pg\\_%'
         AND has_schema_privilege($1, nspname, 'USAGE') ORDER BY nspname`,
      [user.name]
    )
  )
  for (const row of schemas.rows) out.push(`GRANT USAGE ON SCHEMA ${id(String(row[0]))} TO ${id(user.name)}`)
  // Read the ACLs directly: information_schema.role_table_grants only shows rows where the *connecting* role is
  // the grantor, the grantee or a member of it, so grants made by another owner would be silently missing.
  const tables = firstResult(
    await conn.query(
      `SELECT n.nspname, c.relname, string_agg(a.privilege_type, ', ' ORDER BY a.privilege_type), a.is_grantable
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       CROSS JOIN LATERAL aclexplode(c.relacl) a
       WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = $1)
         AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') AND n.nspname NOT LIKE 'pg\\_%'
       GROUP BY n.nspname, c.relname, a.is_grantable ORDER BY n.nspname, c.relname, a.is_grantable`,
      [user.name]
    )
  )
  for (const row of tables.rows)
    out.push(
      `GRANT ${String(row[2])} ON ${id(String(row[0]))}.${id(String(row[1]))} TO ${id(user.name)}${row[3] === true ? ' WITH GRANT OPTION' : ''}`
    )
  // Column privileges live in pg_attribute.attacl, not in the table's relacl, so a column grant is invisible to
  // the query above. One row per column rather than a string_agg: the names are quoted here with the same
  // helper as every other identifier in this function, instead of by the server's quote_ident (which quotes
  // only when it has to and would mix bare and quoted names inside one statement).
  const columns = firstResult(
    await conn.query(
      `SELECT n.nspname, c.relname, acl.privilege_type, a.attname
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       CROSS JOIN LATERAL aclexplode(a.attacl) acl
       WHERE a.attacl IS NOT NULL AND acl.grantee = (SELECT oid FROM pg_roles WHERE rolname = $1)
         AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') AND n.nspname NOT LIKE 'pg\\_%'
       ORDER BY n.nspname, c.relname, acl.privilege_type, a.attnum`,
      [user.name]
    )
  )
  const grants = columnGrants(columns.rows)
  for (const g of grants) out.push(`GRANT ${g.privilege} (${g.columns.join(', ')}) ON ${g.table} TO ${id(user.name)}`)
  return out
}

const plain = (sql: string): UserStatement => ({ sql, display: sql })
/** Statement with a password: `display` carries the mask, `sql` the real value. */
const secret = (template: (password: string) => string, password: string): UserStatement => ({
  sql: template(pgLiteral(password)),
  display: template(pgLiteral(PASSWORD_MASK)),
})

type Op<K extends UserOp['op']> = Extract<UserOp, { op: K }>
/** One builder per operation: a missing one does not compile. */
type Builders = { [K in UserOp['op']]: (op: Op<K>) => UserStatement[] }
/**
 * A builder for an operation on one role. Its name is quoted before anything else, so a name that cannot be quoted
 * is what is reported, whatever else is wrong with the operation.
 */
const onRole =
  <O extends { user: UserRef }>(build: (role: string, op: O) => UserStatement[]) =>
  (op: O): UserStatement[] =>
    build(id(op.user.name), op)

function dropUsers(op: Op<'dropUsers'>): UserStatement[] {
  if (op.dropSameNameDatabases)
    throw new AdapterError(
      'UNSUPPORTED',
      'Dropping a same-named database is MySQL’s option: PostgreSQL cannot drop a database inside the transaction that drops the roles'
    )
  const roles = op.users.map((u) => id(u.name))
  return [
    // A role that owns objects or holds grants cannot be dropped: what it owns goes to the acting role first, then its
    // grants (in the connected database; another database's are for its own operation).
    ...(op.revokeFirst
      ? roles.flatMap((r) => [plain(`REASSIGN OWNED BY ${r} TO CURRENT_USER`), plain(`DROP OWNED BY ${r}`)])
      : []),
    plain(`DROP ROLE ${roles.join(', ')}`),
  ]
}

function createUser(role: string, op: Op<'createUser'>): UserStatement[] {
  if (op.plugin !== undefined || op.createDatabase || op.grantWildcard)
    throw new AdapterError(
      'UNSUPPORTED',
      'A password plugin, a same-named database and a wildcard grant are MySQL options'
    )
  const flags = [
    'LOGIN',
    ...(op.attributes.superuser ? ['SUPERUSER'] : []),
    ...(op.attributes.createdb ? ['CREATEDB'] : []),
    ...(op.attributes.createrole ? ['CREATEROLE'] : []),
    ...(op.replication ? ['REPLICATION'] : []),
  ]
  return [secret((pw) => `CREATE ROLE ${role} ${flags.join(' ')} PASSWORD ${pw}`, op.password)]
}

function copyUser(role: string, op: Op<'copyUser'>): UserStatement[] {
  if (!op.grants) throw new AdapterError('VALIDATION', 'copyUser needs the grants of the role to copy')
  const target = id(op.newUser.name)
  // What pgShowGrants prints for the source: `… TO "r"`, with or without ` WITH GRANT OPTION` after the name.
  const toRole = new RegExp(` TO ${role.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( WITH GRANT OPTION)?$`)
  const retarget = (g: string) =>
    g.startsWith(`ALTER ROLE ${role} `)
      ? `ALTER ROLE ${target} ${g.slice(`ALTER ROLE ${role} `.length)}`
      : g.replace(toRole, (_m, option: string | undefined) => ` TO ${target}${option ?? ''}`)
  return [
    secret((pw) => `CREATE ROLE ${target} LOGIN PASSWORD ${pw}`, op.password),
    ...op.grants.map((g) => plain(retarget(g))),
  ]
}

function setAccountLimits(role: string, op: Op<'setAccountLimits'>): UserStatement[] {
  const mysqlOnly = [op.require, op.maxQueries, op.maxUpdates, op.maxConnections]
  if (mysqlOnly.some((v) => v !== undefined))
    throw new AdapterError('UNSUPPORTED', 'PostgreSQL limits only the simultaneous connections of a role')
  if (op.maxUserConnections === undefined) throw new AdapterError('VALIDATION', 'No account limit to change')
  return [plain(`ALTER ROLE ${role} CONNECTION LIMIT ${op.maxUserConnections === 0 ? -1 : op.maxUserConnections}`)]
}

function alterRole(role: string, op: Op<'alterRole'>): UserStatement[] {
  const attributes: [boolean | undefined, string][] = [
    [op.superuser, 'SUPERUSER'],
    [op.createdb, 'CREATEDB'],
    [op.createrole, 'CREATEROLE'],
    [op.replication, 'REPLICATION'],
    [op.bypassrls, 'BYPASSRLS'],
    [op.inherit, 'INHERIT'],
    [op.login, 'LOGIN'],
  ]
  const flags = attributes.flatMap(([on, name]) => (on === undefined ? [] : [on ? name : `NO${name}`]))
  if (flags.length === 0) throw new AdapterError('VALIDATION', 'No role attribute to change')
  return [plain(`ALTER ROLE ${role} ${flags.join(' ')}`)]
}

function routinePrivileges(
  role: string,
  op: Op<'grantRoutinePrivileges' | 'revokeRoutinePrivileges'>
): UserStatement[] {
  if (op.privileges.some((p) => p !== 'EXECUTE'))
    throw new AdapterError(
      'UNSUPPORTED',
      'PostgreSQL has EXECUTE on a routine; ALTER ROUTINE and GRANT OPTION are MySQL’s'
    )
  const routine = `${op.kind} ${id(op.schema ?? 'public')}.${id(op.routine)}(${op.parameters ?? ''})`
  return [
    plain(
      op.op === 'grantRoutinePrivileges'
        ? `GRANT EXECUTE ON ${routine} TO ${role}`
        : `REVOKE EXECUTE ON ${routine} FROM ${role}`
    ),
  ]
}

function grantAll(role: string, op: Op<'grantAll'>): UserStatement[] {
  const schema = id(op.schema ?? 'public')
  return [
    `GRANT CONNECT, TEMP ON DATABASE ${id(op.database)} TO ${role}`,
    `GRANT USAGE, CREATE ON SCHEMA ${schema} TO ${role}`,
    `GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA ${schema} TO ${role}`,
    `GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA ${schema} TO ${role}`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT ALL PRIVILEGES ON TABLES TO ${role}`,
  ].map(plain)
}

function grantPrivileges(role: string, op: Op<'grantPrivileges'>): UserStatement[] {
  const schema = id(op.schema ?? 'public')
  const list = privilegeList('postgres', op.privileges, op.columns)
  const withOption = op.grantOption ? ' WITH GRANT OPTION' : ''
  // Without CONNECT and USAGE the role cannot reach the table at all, so a table grant implies them.
  const reach = [
    `GRANT CONNECT ON DATABASE ${id(op.database)} TO ${role}`,
    `GRANT USAGE ON SCHEMA ${schema} TO ${role}`,
  ]
  const grants = op.table
    ? [`GRANT ${list} ON ${schema}.${id(op.table)} TO ${role}${withOption}`]
    : [
        `GRANT ${list} ON ALL TABLES IN SCHEMA ${schema} TO ${role}${withOption}`,
        // Tables created later would otherwise be invisible to the role.
        `ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT ${list} ON TABLES TO ${role}${withOption}`,
      ]
  return [...reach, ...grants].map(plain)
}

function revokePrivileges(role: string, op: Op<'revokePrivileges'>): UserStatement[] {
  const schema = id(op.schema ?? 'public')
  const list = privilegeList('postgres', op.privileges, op.columns)
  // CONNECT and USAGE stay: they may be carrying other grants the caller did not ask about.
  const revoke = op.grantOption ? `REVOKE GRANT OPTION FOR ${list}` : `REVOKE ${list}`
  const out = op.table
    ? [`${revoke} ON ${schema}.${id(op.table)} FROM ${role}`]
    : [
        `ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} ${revoke} ON TABLES FROM ${role}`,
        `${revoke} ON ALL TABLES IN SCHEMA ${schema} FROM ${role}`,
      ]
  return out.map(plain)
}

function revokeAll(role: string, op: Op<'revokeAll'>): UserStatement[] {
  const schema = id(op.schema ?? 'public')
  return [
    `ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} REVOKE ALL PRIVILEGES ON TABLES FROM ${role}`,
    `REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA ${schema} FROM ${role}`,
    `REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA ${schema} FROM ${role}`,
    `REVOKE ALL PRIVILEGES ON SCHEMA ${schema} FROM ${role}`,
    `REVOKE ALL PRIVILEGES ON DATABASE ${id(op.database)} FROM ${role}`,
  ].map(plain)
}

const BUILDERS: Builders = {
  dropUsers,
  createUser: onRole(createUser),
  dropUser: onRole((role) => [plain(`DROP ROLE ${role}`)]),
  lockUser: onRole((role, op) => [plain(`ALTER ROLE ${role} ${op.locked ? 'NOLOGIN' : 'LOGIN'}`)]),
  renameUser: onRole((role, op) => [plain(`ALTER ROLE ${role} RENAME TO ${id(op.newUser.name)}`)]),
  copyUser: onRole(copyUser),
  setAccountLimits: onRole(setAccountLimits),
  changeGlobalPrivileges: onRole(() => {
    throw new AdapterError('UNSUPPORTED', 'Global privileges are MySQL’s: PostgreSQL has role attributes')
  }),
  alterRole: onRole(alterRole),
  grantRoutinePrivileges: onRole(routinePrivileges),
  revokeRoutinePrivileges: onRole(routinePrivileges),
  setPassword: onRole((role, op) => [secret((pw) => `ALTER ROLE ${role} PASSWORD ${pw}`, op.password)]),
  grantAll: onRole(grantAll),
  grantPrivileges: onRole(grantPrivileges),
  revokePrivileges: onRole(revokePrivileges),
  revokeAll: onRole(revokeAll),
}

export const pgUsers: UserSqlBuilder = {
  namespace(op: UserOp, serverNamespace: Namespace): Namespace {
    if (
      op.op === 'grantAll' ||
      op.op === 'revokeAll' ||
      op.op === 'grantPrivileges' ||
      op.op === 'revokePrivileges' ||
      op.op === 'grantRoutinePrivileges' ||
      op.op === 'revokeRoutinePrivileges'
    )
      return op.schema ? { database: op.database, schema: op.schema } : { database: op.database }
    return serverNamespace
  },
  build(op: UserOp): UserStatement[] {
    // Each builder takes the operation of its own name: the lookup by `op.op` is what pairs them.
    const build = BUILDERS[op.op] as (op: UserOp) => UserStatement[]
    return build(op)
  },
}
