/** What the database-wide search and the LIKE filters need to know about column types and user text. */
import type { ColumnDef, Dialect, Namespace, SearchOptions } from '@tsmyadmin/shared'
import { EXACT_COUNT_MAX_ROWS, quoteLiteral } from '@tsmyadmin/shared'
import { Params, quoteIdent, quoteTable } from './quote.ts'

/**
 * Column types the database-wide search skips, per dialect, matched on the type name as the catalog prints it.
 *
 * MySQL: binary strings, BIT and the spatial types store bytes, so their text form is raw WKB or binary and a
 * match would be noise (CAST to CHAR accepts them; it just compares bytes). GEOMETRYCOLLECTION is printed as
 * `geomcollection` since 8.0; VECTOR is binary too.
 * PostgreSQL: bytea (and arrays of it), and PostGIS geometry / geography / raster, whose text form is hex EWKB —
 * a short term like "01" would match every row. The built-in bit, point, polygon and the like have a readable
 * `::text` form ("1010", "(1.5,2)") that is worth searching.
 */
const UNSEARCHABLE_TYPE: Record<Dialect, RegExp> = {
  mysql:
    /^(tiny|medium|long)?blob\b|^(var)?binary\b|^bit\b|^vector\b|^(multi)?(point|linestring|polygon)\b|^geometry\b|^geometrycollection\b|^geomcollection\b/i,
  // PostGIS types may be schema-qualified: format_type adds the schema when it is not on the search path, which
  // is the usual case (PostGIS in public or its own schema, browsing another).
  // The whole name has to be the type (optionally with a typmod and array brackets), so a readable type that only
  // starts with one of these words, or sits in a schema named after one, is still searched.
  postgres: /^bytea(?:\[\])*$|(?:^|\.)"?(?:geometry|geography|raster)"?(?:\(.*\))?(?:\[\])*$/i,
}

/** Whether the database-wide search looks at a column of this type (see UNSEARCHABLE_TYPE). */
export function isSearchableType(dialect: Dialect, dataType: string): boolean {
  return !UNSEARCHABLE_TYPE[dialect].test(dataType)
}

/**
 * Escapes LIKE metacharacters so a user string matches literally. `!` is the escape character (declared with
 * ESCAPE '!'): unlike a backslash it needs no dialect-specific string escaping of its own.
 */
export function escapeLike(text: string): string {
  return text.replaceAll('!', '!!').replaceAll('%', '!%').replaceAll('_', '!_')
}

export interface TableSearch {
  /** The columns looked in. */
  columns: string[]
  countSql: string
  params: unknown[]
  /** For the SQL tab: the matching rows, and their deletion, with the term written in. */
  sql: string
  deleteSql: string
}

/** The statements that look for `term` in a table; null when no column can be searched. */
export function searchSql(
  d: Dialect,
  ns: Namespace,
  table: string,
  all: readonly ColumnDef[],
  term: string,
  options: SearchOptions
): TableSearch | null {
  const mode = options.mode ?? 'phrase'
  const only = options.column?.trim().toLowerCase()
  // Columns whose values have no readable text form are skipped (see UNSEARCHABLE_TYPE).
  const columns = all
    .filter((c) => isSearchableType(d, c.dataType) && (!only || c.name.toLowerCase().includes(only)))
    .map((c) => c.name)
  if (columns.length === 0) return null
  const tableSql = quoteTable(d, ns, table)
  // Same meaning of "contains" as the browse filter: the term is literal, wildcards added here. Case-insensitive
  // on both servers — MySQL through the connection's collation, PostgreSQL with ILIKE / ~* — as phpMyAdmin
  // searches. A regular expression is the server's own.
  const words = mode === 'any' || mode === 'all' ? term.split(/\s+/).filter((w) => w !== '') : [term]
  const text = (c: string) => (d === 'mysql' ? `CAST(${quoteIdent(d, c)} AS CHAR)` : `${quoteIdent(d, c)}::text`)
  const match = (bind: (v: string) => string) => {
    const one = (c: string, w: string) =>
      mode === 'regexp'
        ? `${text(c)} ${d === 'mysql' ? 'REGEXP' : '~*'} ${bind(w)}`
        : `${text(c)} ${d === 'mysql' ? 'LIKE' : 'ILIKE'} ${bind(`%${escapeLike(w)}%`)} ESCAPE '!'`
    // A word matches the row when any column holds it; "all" needs every word, the others any.
    const perWord = words.map((w) => `(${columns.map((c) => one(c, w)).join(' OR ')})`)
    return perWord.join(mode === 'all' ? ' AND ' : ' OR ')
  }
  const params = new Params(d)
  const where = match((v) => params.add(v))
  // Bounded like the browse count: a term that matches most of a huge table is still one limited scan.
  const countSql = `SELECT COUNT(*) FROM (SELECT 1 FROM ${tableSql} WHERE ${where} LIMIT ${params.add(EXACT_COUNT_MAX_ROWS + 1)}) AS tsmyadmin_search`
  // For the SQL tab, where it is edited and run: the term is written in as a literal there.
  const literalWhere = match((v) => quoteLiteral(d, v))
  const sql = `SELECT * FROM ${tableSql} WHERE ${literalWhere}`
  const deleteSql = `DELETE FROM ${tableSql} WHERE ${literalWhere}`
  return { columns, countSql, params: params.values, sql, deleteSql }
}
