import type {
  InputCell,
  Namespace,
  QueryBuilderCondition,
  QueryBuilderResult,
  QueryBuilderSpec,
  TableSchema,
} from '@tsmyadmin/shared'
import { quoteLiteral } from '@tsmyadmin/shared'
import { AdapterError } from '../types.ts'
import { bitLiteral, type ConditionHooks, conditionSql, TEXT_OPS } from './conditions.ts'
import { joinSql, joinSteps } from './join-plan.ts'
import { quoteIdent, quoteTable } from './quote.ts'

/** The SELECT of the query builder, for the SQL tab: the values are written in. `schemas` holds every table of `spec`. */
export function querySql(
  hooks: ConditionHooks,
  ns: Namespace,
  spec: QueryBuilderSpec,
  schemas: ReadonlyMap<string, TableSchema>
): QueryBuilderResult {
  const d = hooks.dialect
  const typeOf = (ref: { table: string; column: string }): string => {
    const column = schemas.get(ref.table)?.columns.find((c) => c.name === ref.column)
    if (!column) throw new AdapterError('NOT_FOUND', `Unknown column: ${ref.table}.${ref.column}`)
    return column.dataType
  }
  // Columns are qualified by the bare table name, which FROM leaves in scope in both dialects.
  const ref = (r: { table: string; column: string }) => `${quoteIdent(d, r.table)}.${quoteIdent(d, r.column)}`
  const literal = (v: InputCell) => quoteLiteral(d, String(v))

  const select = spec.columns
    .filter((c) => c.show)
    .map((c) => {
      typeOf(c)
      return c.alias === '' ? ref(c) : `${ref(c)} AS ${quoteIdent(d, c.alias)}`
    })
  const condition = (c: QueryBuilderCondition) => {
    const type = typeOf(c)
    // MySQL compares BIT through the bytes bound for it (see keyParam): a quoted '170' would be read as the
    // bytes of the text "170". The number is written as those bytes instead.
    const bitCompare = d === 'mysql' && /^bit\b/i.test(type) && !TEXT_OPS.has(c.op)
    return conditionSql(hooks, ref(c), c, type, bitCompare ? bitLiteral : literal)
  }
  const groups = spec.where.map((g) => g.map(condition).join(' AND '))
  const order = spec.columns
    .filter((c) => c.sort !== null)
    .map((c) => {
      typeOf(c)
      return `${ref(c)} ${c.sort === 'desc' ? 'DESC' : 'ASC'}`
    })

  const joins = joinSteps(d, ns, spec.tables, schemas, spec.joins)
  const lines = [
    `SELECT ${spec.distinct ? 'DISTINCT ' : ''}${select.length === 0 ? '*' : select.join(', ')}`,
    `FROM ${quoteTable(d, ns, spec.tables[0] ?? '')}`,
    ...joinSql(d, ns, joins),
  ]
  const typed = (spec.whereSql ?? '').trim()
  const built = groups.length === 1 ? groups[0] : groups.length > 1 ? groups.map((g) => `(${g})`).join(' OR ') : ''
  // Typed SQL goes in its own parentheses, so an OR in it cannot escape the AND with the built conditions.
  const where = [built && typed && groups.length > 1 ? `(${built})` : built, typed && `(${typed})`].filter(Boolean)
  if (where.length > 0) lines.push(`WHERE ${where.join(' AND ')}`)
  if (order.length > 0) lines.push(`ORDER BY ${order.join(', ')}`)
  if (spec.limit != null) lines.push(`LIMIT ${spec.limit}`)
  return { sql: lines.join('\n'), joins }
}
