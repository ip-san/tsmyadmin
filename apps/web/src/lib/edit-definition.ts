import { type Dialect, quoteIdentifier as quote } from '@tsmyadmin/shared'

/** A complete single-quoted literal, quotes doubled — never interpolated next to a quote in a template. */
function literal(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

/** What is being edited; each needs a different way of putting the new definition in place. */
type DefinitionKind = 'procedure' | 'function' | 'trigger' | 'view' | 'event'

export interface EditDefinitionOptions {
  dialect: Dialect
  kind: DefinitionKind
  name: string
  /** The statement the server printed for the object. */
  definition: string
  /** MySQL: the sql_mode the routine was created under — the body may not parse under another one. */
  sqlMode?: string | null
  /** Triggers: MySQL drops by name alone, PostgreSQL needs the table. */
  table?: string | undefined
  schema?: string | undefined
}

const REPLACEABLE = /^\s*CREATE\s+OR\s+REPLACE/i
const asReplace = (body: string) => body.replace(/^\s*CREATE\s+/i, 'CREATE OR REPLACE ')
type Quote = (name: string) => string

/** PostgreSQL: pg_get_functiondef / pg_get_viewdef already produce a replaceable statement; a trigger has to be dropped. */
function pgScript(o: EditDefinitionOptions, body: string, q: Quote): string {
  if (o.kind === 'trigger') {
    const on = o.table ? ` ON ${o.schema ? `${q(o.schema)}.` : ''}${q(o.table)}` : ''
    return `DROP TRIGGER IF EXISTS ${q(o.name)}${on};\n${body};\n`
  }
  if (o.kind === 'view' && !REPLACEABLE.test(body)) return `${asReplace(body)};\n`
  return `${body};\n`
}

/** MySQL: the words that name what is dropped before it is created again. */
const MYSQL_DROPPED: Record<Exclude<DefinitionKind, 'view'>, string> = {
  trigger: 'TRIGGER',
  event: 'EVENT',
  function: 'FUNCTION',
  procedure: 'PROCEDURE',
}

/**
 * MySQL / MariaDB: the body runs between DELIMITER lines because it contains its own `;`, and under the sql_mode it
 * was written for — restored afterwards so the rest of the session is unaffected.
 */
function mysqlScript(o: EditDefinitionOptions, body: string, q: Quote): string {
  if (o.kind === 'view') return `${asReplace(body)};\n`
  const mode = o.sqlMode
    ? [`SET @tsmyadmin_sql_mode = @@session.sql_mode;`, `SET SESSION sql_mode = ${literal(o.sqlMode)};`]
    : []
  const lines = [
    ...mode,
    `DROP ${MYSQL_DROPPED[o.kind]} IF EXISTS ${q(o.name)};`,
    'DELIMITER ;;',
    `${body} ;;`,
    'DELIMITER ;',
    ...(o.sqlMode ? [`SET SESSION sql_mode = @tsmyadmin_sql_mode;`] : []),
  ]
  return `${lines.join('\n')}\n`
}

/**
 * A runnable script that replaces an object's definition, for the user to edit and run in the SQL tab.
 *
 * There is deliberately no structured editor: a routine body is arbitrary code in the server's own dialect, and
 * the console already previews exactly what will run. PostgreSQL replaces in place; MySQL has no
 * `CREATE OR REPLACE` for routines and triggers, so the old one is dropped first — which is why the whole thing
 * is shown to the user before anything runs.
 */
export function editDefinitionSql(o: EditDefinitionOptions): string {
  const q = (n: string) => quote(o.dialect, n)
  const body = o.definition.trim().replace(/;\s*$/, '')
  return o.dialect === 'postgres' ? pgScript(o, body, q) : mysqlScript(o, body, q)
}
