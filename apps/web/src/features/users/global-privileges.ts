import { GLOBAL_PRIVILEGES, type GlobalPrivilege } from '@tsmyadmin/shared'

/** The privileges one name of a GRANT stands for: every one but GRANT OPTION for `ALL`, none for a name not listed. */
function privilegesNamed(name: string): GlobalPrivilege[] {
  if (name === 'ALL PRIVILEGES' || name === 'ALL') return GLOBAL_PRIVILEGES.filter((p) => p !== 'GRANT OPTION')
  return GLOBAL_PRIVILEGES.filter((p) => p === name).slice(0, 1)
}

/**
 * The global privileges an account holds, read from its SHOW GRANTS lines: the `GRANT … ON *.* TO …` ones, with
 * `ALL PRIVILEGES` meaning every privilege but GRANT OPTION (which a trailing `WITH GRANT OPTION` gives). Names this
 * screen does not list (MySQL 8's dynamic privileges) are left out rather than guessed at.
 */
export function heldGlobalPrivileges(statements: readonly string[]): Set<GlobalPrivilege> {
  const held = new Set<GlobalPrivilege>()
  for (const statement of statements) {
    const m = /^GRANT (.+?) ON \*\.\* TO /.exec(statement)
    if (!m?.[1]) continue
    const names = m[1].split(',').map((p) => p.trim().toUpperCase())
    for (const p of names.flatMap(privilegesNamed)) held.add(p)
    if (/ WITH GRANT OPTION\s*$/.test(statement)) held.add('GRANT OPTION')
  }
  return held
}

/** What has to be granted and revoked to turn `before` into `after`. */
export function globalPrivilegeChange(
  before: ReadonlySet<GlobalPrivilege>,
  after: ReadonlySet<GlobalPrivilege>
): { grant: GlobalPrivilege[]; revoke: GlobalPrivilege[] } {
  return {
    grant: GLOBAL_PRIVILEGES.filter((p) => after.has(p) && !before.has(p)),
    revoke: GLOBAL_PRIVILEGES.filter((p) => before.has(p) && !after.has(p)),
  }
}
