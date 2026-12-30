import type { Namespace, TableSchema } from '@tsmyadmin/shared'
import { isViewKind } from '@tsmyadmin/shared'
import { type Conn, firstResult } from '../driver.ts'
import { pgIndexCommentSql } from '../sql/ddl-common.ts'
import { pgLiteral } from '../sql/literal.ts'
import { OPTIONS_SEQUENCE_OF_COLUMN } from '../sql/pg-sequence.ts'
import { quoteIdent, quoteTable } from '../sql/quote.ts'
import { AdapterError } from '../types.ts'
import { pgDescribeTable } from './introspect.ts'

/**
 * The CREATE statements of a PostgreSQL table, from what the catalog says it is made of: `pgTableCatalog` reads the
 * parts `TableSchema` does not carry, `pgCreateStatements` writes them out.
 */
const id = (s: string) => quoteIdent('postgres', s)
/** Index entries are real column names (from pg_attribute, unquoted) or expressions (from pg_get_indexdef). */
const indexCol = (columns: Set<string>) => (c: string) => (columns.has(c) ? id(c) : c)

/** What TableSchema does not carry but a faithful CREATE needs; read by `pgTableCatalog` in a few extra round trips. */
export interface PgTableCatalog {
  /**
   * The table's own (not inherited) CHECK / UNIQUE / EXCLUDE / FOREIGN KEY constraints as `pg_get_constraintdef`
   * prints them (MATCH, actions, DEFERRABLE, NOT VALID included), with the index each one owns.
   */
  constraints: { name: string; definition: string; index: string | null }[]
  /** Identity sequence options per column, already rendered (`START WITH 1000 CACHE 10`). */
  identityOptions: Map<string, string>
  /** Parents of an inheritance child, rendered for `INHERITS (…)` (schema-qualified, in order). */
  inherits: string | null
  /** `PARTITION BY …` of a partitioned table. */
  partitionKey: string | null
  /**
   * Partitions (all levels, parents first): created as `PARTITION OF` right after the table, each with the
   * indexes and constraints of its own (inherited ones are created by the parent's).
   */
  partitions: {
    schema: string
    name: string
    parentSchema: string
    parent: string
    bound: string
    partitionKey: string | null
    indexes: string[]
    /** Comments on the partition's own indexes (not the ones the parent's cascade makes). */
    indexComments: { name: string; comment: string }[]
    constraints: { name: string; definition: string }[]
    unlogged: boolean
    storage: string | null
    comment: string | null
  }[]
  /** Columns declared on this table itself (an inheritance child repeats none of the inherited ones). */
  localColumns: Set<string> | null
  unlogged: boolean
  /** Storage parameters as a rendered list (`fillfactor='70', toast.autovacuum_enabled='false'`). */
  storage: string | null
}

/** `CREATE INDEX … ON ONLY t` → `ON t`: the index must reach the partitions on restore. */
const withoutOnly = (definition: string) =>
  definition.replace(/^(CREATE (?:UNIQUE )?INDEX (?:"(?:[^"]|"")*"|\S+) ON) ONLY /, '$1 ')

/** Storage parameters of pg_class row `c` (its TOAST table's included), rendered for `WITH (…)`. */
const STORAGE_SQL = `(SELECT string_agg(o.name || '=' || quote_literal(o.value), ', ') FROM (
   SELECT quote_ident(option_name) AS name, option_value AS value FROM pg_options_to_table(c.reloptions)
   UNION ALL
   SELECT 'toast.' || quote_ident(option_name), option_value
   FROM pg_class t, pg_options_to_table(t.reloptions) WHERE t.oid = c.reltoastrelid) AS o)`

/** Type bounds an ascending identity sequence takes by default: MAXVALUE is only printed when it differs. */
const IDENTITY_MAX = new Set(['32767', '2147483647', '9223372036854775807'])

/** A catalog text, or null where it is empty or absent. */
const text = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null)

/**
 * What the catalog gave as a JSON array (`json_agg(…)::text`). JSON, not a separator character: an index definition,
 * a constraint's name and a comment may hold any character but NUL, so whatever separates two of them can also be
 * inside one — and a definition cut in two would be written out as two statements.
 */
function jsonList(v: unknown): unknown[] {
  if (typeof v !== 'string' || v === '') return []
  const parsed: unknown = JSON.parse(v)
  return Array.isArray(parsed) ? parsed : []
}

/** `[[name, text], …]`; anything else in the list is left out. */
function namedTexts(v: unknown): [string, string][] {
  return jsonList(v).flatMap((x): [string, string][] =>
    Array.isArray(x) && typeof x[0] === 'string' && typeof x[1] === 'string' ? [[x[0], x[1]]] : []
  )
}

async function tableConstraints(conn: Conn, regclass: string): Promise<PgTableCatalog['constraints']> {
  const con = firstResult(
    await conn.query(
      `SELECT con.conname, pg_get_constraintdef(con.oid, false), ic.relname
       FROM pg_constraint con LEFT JOIN pg_class ic ON ic.oid = con.conindid AND con.contype IN ('u', 'x')
       WHERE con.conrelid = $1::regclass AND con.contype IN ('c', 'u', 'x', 'f') AND con.conislocal
       ORDER BY con.contype, con.conname`,
      [regclass]
    )
  )
  return con.rows.map((row) => ({
    name: String(row[0] ?? ''),
    definition: String(row[1] ?? ''),
    index: typeof row[2] === 'string' ? row[2] : null,
  }))
}

async function tableRelation(
  conn: Conn,
  regclass: string
): Promise<Pick<PgTableCatalog, 'unlogged' | 'storage' | 'partitionKey' | 'inherits'>> {
  const rel = firstResult(
    await conn.query(
      `SELECT c.relpersistence, ${STORAGE_SQL}, pg_get_partkeydef(c.oid),
              (SELECT string_agg(quote_ident(pn.nspname) || '.' || quote_ident(p.relname), ', ' ORDER BY i.inhseqno)
                 FROM pg_inherits i JOIN pg_class p ON p.oid = i.inhparent JOIN pg_namespace pn ON pn.oid = p.relnamespace
                 WHERE i.inhrelid = c.oid AND NOT c.relispartition)
       FROM pg_class c WHERE c.oid = $1::regclass`,
      [regclass]
    )
  )
  const row = rel.rows[0]
  return {
    unlogged: String(row?.[0]) === 'u',
    storage: text(row?.[1]),
    partitionKey: text(row?.[2]),
    inherits: text(row?.[3]),
  }
}

/** Inherited columns come with INHERITS; only the child's own declarations belong in its column list. */
async function ownColumns(conn: Conn, regclass: string): Promise<Set<string>> {
  const local = firstResult(
    await conn.query(
      'SELECT a.attname FROM pg_attribute a WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attislocal',
      [regclass]
    )
  )
  return new Set(local.rows.map((row) => String(row[0] ?? '')))
}

/** Every partition below a table, parents before their sub-partitions. */
async function tablePartitions(conn: Conn, regclass: string): Promise<PgTableCatalog['partitions']> {
  const parts = firstResult(
    await conn.query(
      `WITH RECURSIVE tree AS (
           SELECT i.inhrelid, i.inhparent, 1 AS depth FROM pg_inherits i WHERE i.inhparent = $1::regclass
           UNION ALL
           SELECT i.inhrelid, i.inhparent, t.depth + 1 FROM pg_inherits i JOIN tree t ON i.inhparent = t.inhrelid
         )
         SELECT c.relname, p.relname, pg_get_expr(c.relpartbound, c.oid), pg_get_partkeydef(c.oid),
                cn.nspname, pn.nspname,
                c.relpersistence, ${STORAGE_SQL}, obj_description(c.oid, 'pg_class'),
                (SELECT json_agg(pg_get_indexdef(i.indexrelid) ORDER BY ic.relname)::text
                   FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
                   WHERE i.indrelid = c.oid AND i.indisvalid
                     AND NOT EXISTS (SELECT 1 FROM pg_inherits ih WHERE ih.inhrelid = i.indexrelid)
                     AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid AND k.conrelid = c.oid)),
                (SELECT json_agg(json_build_array(k.conname, pg_get_constraintdef(k.oid, false)) ORDER BY k.conname)::text
                   FROM pg_constraint k WHERE k.conrelid = c.oid AND k.conislocal AND k.contype IN ('p', 'c', 'u', 'x', 'f')),
                (SELECT json_agg(json_build_array(ic.relname, obj_description(i.indexrelid, 'pg_class')) ORDER BY ic.relname)::text
                   FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
                   WHERE i.indrelid = c.oid AND i.indisvalid AND obj_description(i.indexrelid, 'pg_class') <> ''
                     AND NOT EXISTS (SELECT 1 FROM pg_inherits ih WHERE ih.inhrelid = i.indexrelid))
         FROM tree JOIN pg_class c ON c.oid = tree.inhrelid JOIN pg_class p ON p.oid = tree.inhparent
         JOIN pg_namespace cn ON cn.oid = c.relnamespace JOIN pg_namespace pn ON pn.oid = p.relnamespace
         WHERE c.relispartition ORDER BY tree.depth, c.relname`,
      [regclass]
    )
  )
  return parts.rows.map((row) => ({
    name: String(row[0] ?? ''),
    parent: String(row[1] ?? ''),
    bound: String(row[2] ?? ''),
    partitionKey: text(row[3]),
    schema: String(row[4] ?? ''),
    parentSchema: String(row[5] ?? ''),
    unlogged: String(row[6]) === 'u',
    storage: text(row[7]),
    comment: text(row[8]),
    indexes: jsonList(row[9]).filter((x): x is string => typeof x === 'string'),
    indexComments: namedTexts(row[11]).map(([name, comment]) => ({ name, comment })),
    constraints: namedTexts(row[10]).map(([name, definition]) => ({ name, definition })),
  }))
}

/** The options of one identity sequence that differ from the defaults, rendered. */
function identityOptions(row: unknown[]): string {
  const [start, inc, min, max, cache] = [row[1], row[2], row[3], row[4], row[5]].map((v) => String(v ?? ''))
  return [
    start !== '1' ? `START WITH ${start}` : '',
    inc !== '1' ? `INCREMENT BY ${inc}` : '',
    min !== '1' ? `MINVALUE ${min}` : '',
    max && !IDENTITY_MAX.has(max) ? `MAXVALUE ${max}` : '',
    cache !== '1' ? `CACHE ${cache}` : '',
    row[6] === true ? 'CYCLE' : '',
  ]
    .filter((p) => p.length > 0)
    .join(' ')
}

async function tableIdentityOptions(conn: Conn, regclass: string): Promise<Map<string, string>> {
  const seq = firstResult(
    await conn.query(
      `SELECT a.attname, s.seqstart, s.seqincrement, s.seqmin, s.seqmax, s.seqcache, s.seqcycle
       FROM pg_attribute a
       JOIN pg_depend d ON d.refclassid = 'pg_class'::regclass AND d.refobjid = a.attrelid AND d.refobjsubid = a.attnum
                         AND d.deptype IN ('i', 'a') AND d.classid = 'pg_class'::regclass
       JOIN pg_sequence s ON s.seqrelid = d.objid
       WHERE a.attrelid = $1::regclass AND ${OPTIONS_SEQUENCE_OF_COLUMN}`,
      [regclass]
    )
  )
  const out = new Map<string, string>()
  for (const row of seq.rows) {
    const options = identityOptions(row)
    if (options.length > 0) out.set(String(row[0] ?? ''), options)
  }
  return out
}

export async function pgTableCatalog(conn: Conn, regclass: string): Promise<PgTableCatalog> {
  // One after another, on the one connection.
  const constraints = await tableConstraints(conn, regclass)
  const relation = await tableRelation(conn, regclass)
  const localColumns = relation.inherits ? await ownColumns(conn, regclass) : null
  const partitions = relation.partitionKey ? await tablePartitions(conn, regclass) : []
  return {
    constraints,
    identityOptions: await tableIdentityOptions(conn, regclass),
    ...relation,
    partitions,
    localColumns,
  }
}

/** Longest name PostgreSQL keeps (NAMEDATALEN - 1), in bytes. */
const MAX_NAME_BYTES = 63

/**
 * The name PostgreSQL gives a table's primary key when none is written: `<table>_pkey`, the table's name cut (on a
 * character boundary) so the whole fits in 63 bytes. Taken, it would add a number: such a name is written out.
 * Bytes as UTF-8: in a database of another encoding the server's cut may differ, and the name is then written out
 * (restored the same, only longer to read).
 */
export function defaultPkeyName(table: string): string {
  const room = MAX_NAME_BYTES - Buffer.byteLength('_pkey')
  let cut = ''
  for (const ch of table) {
    if (Buffer.byteLength(cut + ch) > room) break
    cut += ch
  }
  return `${cut}_pkey`
}

type Column = TableSchema['columns'][number]

function columnDefinition(c: Column, catalog: PgTableCatalog | undefined): string {
  const identity = c.extra.startsWith('identity') || c.extra === 'serial'
  const generated = c.extra.startsWith('generated ')
  const parts = [id(c.name), c.dataType]
  // A non-default collation is part of the type (ordering and index semantics change without it).
  if (c.collation !== null) parts.push(`COLLATE ${id(c.collation)}`)
  if (identity) {
    const options = catalog?.identityOptions.get(c.name)
    parts.push(c.extra === 'identity always' ? 'GENERATED ALWAYS AS IDENTITY' : 'GENERATED BY DEFAULT AS IDENTITY')
    if (options) parts.push(`(${options})`)
  }
  // describeTable stores the generation expression in `default`; it is not a DEFAULT (it may reference siblings).
  if (generated && c.default !== null)
    parts.push(`GENERATED ALWAYS AS (${c.default}) ${c.extra === 'generated virtual' ? 'VIRTUAL' : 'STORED'}`)
  if (!c.nullable) parts.push('NOT NULL')
  if (c.default !== null && !identity && !generated) parts.push(`DEFAULT ${c.default}`)
  return parts.join(' ')
}

function primaryKeyClause(schema: TableSchema): string[] {
  if (schema.primaryKey.length === 0) return []
  // Named only where the server would not give it that name: a dump without it restores another name.
  const pk = schema.indexes.find((i) => i.primary)?.name
  const named = pk && pk !== defaultPkeyName(schema.name) ? `CONSTRAINT ${id(pk)} ` : ''
  return [`${named}PRIMARY KEY (${schema.primaryKey.map(id).join(', ')})`]
}

function createTableStatement(t: string, defs: string[], catalog: PgTableCatalog | undefined): string {
  const inherits = catalog?.inherits ? ` INHERITS (${catalog.inherits})` : ''
  const partitionBy = catalog?.partitionKey ? ` PARTITION BY ${catalog.partitionKey}` : ''
  const storage = catalog?.storage ? ` WITH (${catalog.storage})` : ''
  return `CREATE ${catalog?.unlogged ? 'UNLOGGED ' : ''}TABLE ${t} (\n  ${defs.join(',\n  ')}\n)${inherits}${partitionBy}${storage}`
}

/** What an inherited column has of its own: repeating the column would make it local (see pgCreateStatements). */
function inheritedColumnStatements(t: string, c: Column): string[] {
  const out: string[] = []
  // A serial parent's nextval() default is inherited as a plain default (identity is not inherited).
  if (c.default !== null && (!c.extra || c.extra === 'serial'))
    out.push(`ALTER TABLE ONLY ${t} ALTER COLUMN ${id(c.name)} SET DEFAULT ${c.default}`)
  if (!c.nullable) out.push(`ALTER TABLE ONLY ${t} ALTER COLUMN ${id(c.name)} SET NOT NULL`)
  return out
}

/** One partition, with the indexes, constraints and comments of its own (inherited ones come with the parent's). */
function partitionStatements(ns: Namespace, p: PgTableCatalog['partitions'][number]): string[] {
  const part = quoteTable('postgres', { database: ns.database, schema: p.schema }, p.name)
  const parent = quoteTable('postgres', { database: ns.database, schema: p.parentSchema }, p.parent)
  const partitionBy = p.partitionKey ? ` PARTITION BY ${p.partitionKey}` : ''
  const storage = p.storage ? ` WITH (${p.storage})` : ''
  return [
    // relpartbound prints as `FOR VALUES …` or `DEFAULT`. Storage parameters live on the leaves only.
    `CREATE ${p.unlogged ? 'UNLOGGED ' : ''}TABLE ${part} PARTITION OF ${parent} ${p.bound}${partitionBy}${storage}`,
    ...p.indexes.map(withoutOnly),
    ...p.constraints.map((c) => `ALTER TABLE ${part} ADD CONSTRAINT ${id(c.name)} ${c.definition}`),
    ...(p.comment !== null ? [`COMMENT ON TABLE ${part} IS ${pgLiteral(p.comment)}`] : []),
    ...p.indexComments.flatMap((i) => pgIndexCommentSql({ database: ns.database, schema: p.schema }, i)),
  ]
}

function indexStatements(t: string, schema: TableSchema, catalog: PgTableCatalog | undefined): string[] {
  const names = new Set(schema.columns.map((c) => c.name))
  // An index owned by a UNIQUE / EXCLUDE constraint is created by the constraint, not on its own.
  const owned = new Set(catalog?.constraints.map((c) => c.index).filter((i): i is string => i !== null))
  return schema.indexes
    .filter((i) => !i.primary && !owned.has(i.name))
    .map((i) => {
      // The server's own statement keeps access method, direction, opclass and INCLUDE; reconstruct only without
      // it. pg_get_indexdef prints `ON ONLY` for a partitioned table's index, which would create an invalid parent
      // index without the partitions'; the partitions exist by now, so the plain form cascades.
      if (i.definition) return catalog?.partitionKey ? withoutOnly(i.definition) : i.definition
      const where = i.predicate ? ` WHERE ${i.predicate}` : ''
      return `CREATE ${i.unique ? 'UNIQUE ' : ''}INDEX ${id(i.name)} ON ${t} (${i.columns.map(indexCol(names)).join(', ')})${where}`
    })
}

function foreignKeyStatement(t: string, fk: TableSchema['foreignKeys'][number]): string {
  const ref = quoteTable('postgres', fk.refNamespace, fk.refTable)
  const actions = [fk.onUpdate ? ` ON UPDATE ${fk.onUpdate}` : '', fk.onDelete ? ` ON DELETE ${fk.onDelete}` : ''].join(
    ''
  )
  return `ALTER TABLE ${t} ADD CONSTRAINT ${id(fk.name)} FOREIGN KEY (${fk.columns.map(id).join(', ')}) REFERENCES ${ref} (${fk.refColumns.map(id).join(', ')})${actions}`
}

function commentStatements(ns: Namespace, t: string, schema: TableSchema): string[] {
  return [
    ...(schema.comment !== null ? [`COMMENT ON TABLE ${t} IS ${pgLiteral(schema.comment)}`] : []),
    ...schema.columns.flatMap((c) =>
      c.comment !== null ? [`COMMENT ON COLUMN ${t}.${id(c.name)} IS ${pgLiteral(c.comment)}`] : []
    ),
    // An index's comment (a tried index's mark among them), after the constraints that create some of them (the
    // primary key's keeps its name above).
    ...schema.indexes.flatMap((i) => pgIndexCommentSql(ns, { name: i.name, comment: i.comment ?? undefined })),
  ]
}

/**
 * Reconstructs CREATE TABLE + indexes + constraints + foreign keys + comments from catalog metadata (see
 * PostgresAdapter.showCreateTable). Without `catalog` (DDL previews) constraints and identity options are omitted.
 */
export function pgCreateStatements(ns: Namespace, schema: TableSchema, catalog?: PgTableCatalog): string[] {
  const t = quoteTable('postgres', ns, schema.name)
  // An inheritance child declares only its own columns; inherited ones with a default / NOT NULL of their own are
  // adjusted afterwards (repeating them would make them local, and a later DROP COLUMN on the parent would skip them).
  const local = catalog?.localColumns
  const inherited = local ? schema.columns.filter((c) => !local.has(c.name)) : []
  const own = local ? schema.columns.filter((c) => local.has(c.name)) : schema.columns
  const defs = [...own.map((c) => columnDefinition(c, catalog)), ...primaryKeyClause(schema)]
  return [
    createTableStatement(t, defs, catalog),
    ...inherited.flatMap((c) => inheritedColumnStatements(t, c)),
    // Partitions carry no columns of their own; sub-partitions come after their parent.
    ...(catalog?.partitions ?? []).flatMap((p) => partitionStatements(ns, p)),
    ...indexStatements(t, schema, catalog),
    // With the catalog, the server's own text: it keeps MATCH, action column lists, DEFERRABLE and NOT VALID.
    ...(catalog
      ? catalog.constraints.map((c) => `ALTER TABLE ${t} ADD CONSTRAINT ${id(c.name)} ${c.definition}`)
      : schema.foreignKeys.map((fk) => foreignKeyStatement(t, fk))),
    ...commentStatements(ns, t, schema),
  ]
}

/**
 * A standalone sequence: its definition, then (when a column owns it) the OWNED BY link — which needs the table,
 * so a dump defers it — and its current position as pg_dump's SEQUENCE SET writes it.
 */
async function createSequence(conn: Conn, ns: Namespace, name: string): Promise<string[]> {
  const t = quoteTable('postgres', ns, name)
  const r = firstResult(
    await conn.query(
      `SELECT format_type(s.seqtypid, NULL), s.seqstart, s.seqincrement, s.seqmin, s.seqmax, s.seqcache, s.seqcycle,
              own.relname, own.attname,
              (SELECT last_value FROM ${t}), (SELECT is_called FROM ${t}), obj_description(s.seqrelid, 'pg_class')
       FROM pg_sequence s
       LEFT JOIN LATERAL (SELECT o.relname, a.attname FROM pg_depend d
                            JOIN pg_class o ON o.oid = d.refobjid
                            JOIN pg_attribute a ON a.attrelid = o.oid AND a.attnum = d.refobjsubid
                          WHERE d.objid = s.seqrelid AND d.classid = 'pg_class'::regclass
                            AND d.refclassid = 'pg_class'::regclass AND d.deptype = 'a' LIMIT 1) own ON true
       WHERE s.seqrelid = $1::regclass`,
      [t]
    )
  )
  const row = r.rows[0]
  if (!row) throw new AdapterError('NOT_FOUND', `Sequence not found: ${name}`)
  const [type, start, inc, min, max, cache] = [row[0], row[1], row[2], row[3], row[4], row[5]].map((v) =>
    String(v ?? '')
  )
  const out = [
    `CREATE SEQUENCE ${t} AS ${type} INCREMENT BY ${inc} MINVALUE ${min} MAXVALUE ${max} START WITH ${start} CACHE ${cache}${row[6] === true ? ' CYCLE' : ''}`,
  ]
  if (typeof row[7] === 'string' && typeof row[8] === 'string') {
    out.push(`ALTER SEQUENCE ${t} OWNED BY ${quoteTable('postgres', ns, row[7])}.${quoteIdent('postgres', row[8])}`)
  }
  if (typeof row[11] === 'string' && row[11].length > 0) out.push(`COMMENT ON SEQUENCE ${t} IS ${pgLiteral(row[11])}`)
  out.push(
    `SELECT pg_catalog.setval(${pgLiteral(t)}, ${String(row[9] ?? '1')}, ${row[10] === true ? 'true' : 'false'})`
  )
  return out
}

/** The options of a view: its CHECK OPTION, and those written in WITH (…). */
function viewOptions(reloptions: unknown): { withClause: string; check: string } {
  // reloptions carry check_option / security_barrier / security_invoker (text[] arrives as its literal).
  const options = String(reloptions ?? '')
    .replace(/^\{|\}$/g, '')
    .split(',')
    .map((o) => o.trim())
    .filter((o) => o.length > 0)
  const checkOption = options.find((o) => o.startsWith('check_option='))?.slice('check_option='.length)
  const withOptions = options.filter((o) => /^(security_barrier|security_invoker)=/.test(o))
  return {
    withClause: withOptions.length > 0 ? ` WITH (${withOptions.join(', ')})` : '',
    check: checkOption ? `\nWITH ${checkOption.toUpperCase()} CHECK OPTION` : '',
  }
}

/** A materialized view's indexes (REFRESH … CONCURRENTLY needs its unique index back), with their comments. */
async function materializedViewIndexes(conn: Conn, ns: Namespace, table: string): Promise<string[]> {
  const idx = firstResult(
    await conn.query(
      // Not one a failed concurrent build left unusable (as the tables' indexes in the dump).
      `SELECT x.indexdef, x.indexname, obj_description(i.indexrelid, 'pg_class') FROM pg_indexes x
           JOIN pg_index i ON i.indexrelid = format('%I.%I', x.schemaname, x.indexname)::regclass
           WHERE x.schemaname = $1 AND x.tablename = $2 AND i.indisvalid ORDER BY x.indexname`,
      [ns.schema ?? 'public', table]
    )
  )
  return idx.rows.flatMap((r) => {
    const comment = typeof r[2] === 'string' ? r[2] : undefined
    return [String(r[0] ?? ''), ...pgIndexCommentSql(ns, { name: String(r[1] ?? ''), comment })]
  })
}

async function createView(conn: Conn, ns: Namespace, table: string, materialized: boolean): Promise<string[]> {
  const t = quoteTable('postgres', ns, table)
  const r = firstResult(
    await conn.query(
      "SELECT pg_get_viewdef(c.oid, true), c.reloptions, obj_description(c.oid, 'pg_class') FROM pg_class c WHERE c.oid = $1::regclass",
      [t]
    )
  )
  const row = r.rows[0]
  const word = materialized ? 'MATERIALIZED VIEW' : 'VIEW'
  const { withClause, check } = viewOptions(row?.[1])
  // pg_get_viewdef ends with `;`, which must not sit between the body and the CHECK OPTION clause.
  const body = String(row?.[0] ?? '').replace(/;\s*$/, '')
  const comment = text(row?.[2])
  return [
    `CREATE ${word} ${t}${withClause} AS\n${body}${check}`,
    ...(comment !== null ? [`COMMENT ON ${word} ${t} IS ${pgLiteral(comment)}`] : []),
    ...(materialized ? await materializedViewIndexes(conn, ns, table) : []),
  ]
}

/**
 * PostgreSQL has no SHOW CREATE TABLE; the DDL is reconstructed from the catalog (columns, defaults,
 * collations, identity options, PK, indexes, constraints as the server prints them, UNLOGGED, storage
 * parameters, INHERITS, PARTITION BY with the partitions, comments on the table, its columns and its indexes). Not covered: ownership/grants, policies,
 * tablespaces, user-defined types (a domain or composite type is not dumped, so a routine built on one cannot be
 * restored into an empty database).
 */
export async function pgShowCreateTable(
  conn: Conn,
  ns: Namespace,
  table: string,
  known?: TableSchema
): Promise<string[]> {
  const schema = known ?? (await pgDescribeTable(conn, ns, table))
  if (schema.kind === 'sequence') return createSequence(conn, ns, table)
  if (isViewKind(schema.kind)) return createView(conn, ns, table, schema.kind === 'materialized_view')
  return pgCreateStatements(ns, schema, await pgTableCatalog(conn, quoteTable('postgres', ns, table)))
}
