import type { FilterOp, QueryBuilderRequestInput, QueryJoinStep, RelationDef, TableSchema } from '@tsmyadmin/shared'
import { diagramFor } from '@/components/schema-diagram/overlay.ts'
import { openChapter, overlay, type TourScene, unique, whole } from '@/components/schema-diagram/tour.ts'
import { locale } from '@/config/locale-screens.ts'
import { keyIntent, keyTuning, named, tableReading } from '@/lib/design-reading.ts'
import { conditionText, valueShape } from '@/lib/filter-values.ts'
import { indexed } from '@/lib/key-index.ts'
import { perRowReading, type RowEstimates, rowsOf, rowsReading } from '@/lib/row-estimates.ts'

const t = locale.queryTour

type Ref = { table: string; column: string }
const dotted = (r: Ref) => `${r.table}.${r.column}`

/** A join spelled out is drawn as a line, but is not a foreign key: its name starts with NUL, which no key's does. */
const SPELLED = '\u0000join:'

/**
 * The line a join step is drawn as: the foreign key it went along, or one made for a join spelled out (from the
 * table joined to the one it is joined to, on the pairs between the two). Undefined for a join on its own columns.
 */
function stepRelation(step: QueryJoinStep, keys: readonly RelationDef[]): RelationDef | undefined {
  if (step.key) {
    const { table, name } = step.key
    return keys.find((r) => r.table === table && r.name === name)
  }
  const pairs = step.on.flatMap((p) => {
    if (p.a.table === p.b.table) return []
    return [p.a.table === step.table ? { mine: p.a, theirs: p.b } : { mine: p.b, theirs: p.a }]
  })
  const other = pairs[0]?.theirs.table
  if (!other) return undefined
  const between = pairs.filter((p) => p.theirs.table === other)
  return {
    name: `${SPELLED}${step.table}`,
    table: step.table,
    columns: between.map((p) => p.mine.column),
    refTable: other,
    refColumns: between.map((p) => p.theirs.column),
    refNamespace: { database: '' },
    onDelete: null,
    onUpdate: null,
  }
}

/**
 * The rows a query gives so far, reckoned from the tables' rows: `atMost` where a join may have dropped some or
 * the reckoning may be over, `counted` where every number it was reckoned from was counted.
 */
type Running = { n: number; atMost: boolean; counted: boolean }

/**
 * The rows after a join along a key, from the rows before it and the two tables' rows (the rows of the table that
 * refers per row of the other, spread evenly). Joining the table that refers multiplies by that average (in a LEFT
 * JOIN, a row with none still gives one; one to one, never more than one); joining the table referred to gives a
 * row at most (an INNER JOIN on a key that may be NULL drops some). A table already joined that an outer join may
 * have left NULL (`nullable`) has rows that meet nothing: an INNER JOIN drops them, and the average is over them.
 * Undefined where it cannot be told: no numbers, a RIGHT JOIN (the rows of the table joined decide), or a join on
 * columns of its own.
 */
function joinedRows(
  before: Running | undefined,
  step: QueryJoinStep,
  relation: RelationDef | undefined,
  intent: { oneToOne: boolean | undefined; required: boolean | undefined } | undefined,
  rows: RowEstimates | undefined,
  nullable: ReadonlySet<string>
): Running | undefined {
  if (!before || !relation || !intent || step.kind === 'right') return undefined
  const child = rowsOf(rows, relation.table)
  const parent = rowsOf(rows, relation.refTable)
  if (!child || !parent || parent.n === 0) return undefined
  const counted = before.counted && child.counted && parent.counted
  if (relation.table === step.table) {
    const per = intent.oneToOne ? Math.min(child.n / parent.n, 1) : child.n / parent.n
    return {
      n: before.n * (step.kind === 'left' ? Math.max(per, 1) : per),
      atMost: before.atMost || nullable.has(relation.refTable),
      counted,
    }
  }
  const drops = step.kind === 'inner' && (intent.required !== true || nullable.has(relation.table))
  return { n: before.n, atMost: before.atMost || drops, counted }
}

/** The rows so far as said: rounded to two significant digits past a hundred, an estimate is not exact. */
function roughly(n: number): number {
  if (n < 100) return Math.round(n)
  const step = 10 ** (Math.floor(Math.log10(n)) - 1)
  return Math.round(n / step) * step
}

const opWords = (op: FilterOp) => locale.search.ops[op]

/** A condition in words: the column, the operator and what was typed (a list in parentheses). */
function conditionWords(c: {
  table: string
  column: string
  op: FilterOp
  value?: string | undefined
  values?: string[] | undefined
}) {
  const shape = valueShape(c.op)
  const text = conditionText(c)
  const value = shape === 'none' ? '' : shape === 'list' ? `(${text})` : `'${text}'`
  return t.condition(dotted(c), opWords(c.op), value)
}

export interface QueryTourInput {
  request: QueryBuilderRequestInput
  /** How the server joins the tables, in order (`buildQuery`'s `joins`). */
  joins: readonly QueryJoinStep[]
  /** The definitions of the tables chosen. */
  schemas: ReadonlyMap<string, TableSchema>
  /** The foreign keys between the tables chosen (`drawnRelations`). */
  keys: readonly RelationDef[]
  /** The tables' estimated rows (`rowEstimates`), where the list of tables could be read. */
  rows?: RowEstimates
}

/** A table as it is said: its name, with its comment where it has one. */
type Comment = (table: string) => string
type Intent = NonNullable<ReturnType<typeof keyIntent>>
type Column = NonNullable<QueryBuilderRequestInput['columns']>[number]
type Where = NonNullable<QueryBuilderRequestInput['where']>
/** What a join says: beside its scene, in the summary, and as hints. */
interface JoinTelling {
  notes: string[]
  said: string[]
  hints: string[]
}
interface JoinContext {
  schemas: ReadonlyMap<string, TableSchema>
  rows: RowEstimates | undefined
  /** The tables an outer join may leave all NULL in a row: the one a LEFT JOIN joins, the ones before a RIGHT JOIN. */
  nullable: ReadonlySet<string>
  comment: Comment
}

/** Whether a join along a key can multiply the rows, or always finds its row. */
function keyJoinNotes(step: QueryJoinStep, relation: RelationDef, intent: Intent, at: JoinContext): string[] {
  const { comment } = at
  const child = relation.table
  const parent = relation.refTable
  // The table joined is the one that refers: a row of the other may meet many of its rows.
  if (child === step.table)
    return [
      intent.oneToOne ? t.oneToOne(comment(parent), comment(child)) : t.multiplies(comment(parent), comment(child)),
    ]
  // A row whose key is NOT NULL always finds its parent, unless the row itself may be NULL by an outer join.
  const found = step.kind === 'left' && intent.required && !at.nullable.has(child)
  return [t.atMostOne(comment(child), comment(parent)), ...(found ? [t.leftAlwaysFound(child, parent)] : [])]
}

/** A join along a foreign key. */
function keyJoinTelling(step: QueryJoinStep, relation: RelationDef, intent: Intent, at: JoinContext): JoinTelling {
  const { schemas, rows, comment } = at
  const child = relation.table
  const parent = relation.refTable
  // An index on the key matters where the rows that refer are looked up: when they are the ones joined.
  // How many rows a missing index reads only where they are looked up (`rows` given then only).
  const looked = child === step.table
  const tuning = keyTuning(relation, child, parent, schemas.get(child), schemas.get(parent), looked ? rows : undefined)
  const unindexed = locale.designReading.unindexed(child, relation.columns.join(', '), parent)
  return {
    // How much, by the estimates: the rows of the table that refers per row of the other.
    notes: [...keyJoinNotes(step, relation, intent, at), ...perRowReading(rows, child, parent, comment)],
    said: looked && intent.oneToOne === false ? [t.multiplies(comment(parent), comment(child))] : [],
    hints: tuning.filter((h) => looked || h !== unindexed),
  }
}

/** The columns by their table, each once, in the order first met. */
function columnsByTable(refs: readonly Ref[]): Map<string, string[]> {
  const used = new Map<string, string[]>()
  for (const r of refs) used.set(r.table, unique([...(used.get(r.table) ?? []), r.column]))
  return used
}

/** What a join says: along a foreign key whose intent is known, or spelled out (only its hints then). */
function joinTelling(
  step: QueryJoinStep,
  relation: RelationDef | undefined,
  intent: Intent | undefined,
  at: JoinContext
): JoinTelling {
  if (relation && step.key && intent) return keyJoinTelling(step, relation, intent, at)
  return { notes: [], said: [], hints: spelledJoinHints(step, at.schemas) }
}

/** A join spelled out: where the columns looked up have no index. */
function spelledJoinHints(step: QueryJoinStep, schemas: ReadonlyMap<string, TableSchema>): string[] {
  // The rows looked up are those of the table joined; in a RIGHT JOIN, those of the tables before it.
  const looked = (r: Ref) => (step.kind === 'right' ? r.table !== step.table : r.table === step.table)
  const sides = step.on.flatMap((p) => [p.a, p.b].filter(looked))
  return unique(sides.map((r) => r.table)).flatMap((table) => {
    const cols = unique(sides.filter((r) => r.table === table).map((r) => r.column))
    const schema = schemas.get(table)
    return schema && !indexed(schema, cols) ? [t.joinUnindexed(table, cols.join(', '))] : []
  })
}

/** The diagram as a join is told: the tables so far and their lines, with this one's in front. */
function joinOverlay(
  step: QueryJoinStep,
  before: readonly string[],
  earlier: readonly (RelationDef | undefined)[],
  relation: RelationDef | undefined
) {
  return overlay({
    tables: [...before.map((x) => [x, 'index'] as const), [step.table, 'focus']],
    relations: [
      ...earlier.flatMap((r) => (r ? [[r, 'index'] as const] : [])),
      ...(relation ? [[relation, 'focus'] as const] : []),
    ],
    flow: relation ? [[relation, 'forward']] : [],
    columns: step.on.flatMap((p) => [
      [p.a.table, [p.a.column]],
      [p.b.table, [p.b.column]],
    ]),
  })
}

/** The conditions that keep rows. */
function whereScene(where: Where, at: JoinContext): TourScene & { hints: string[] } {
  const { schemas, nullable } = at
  const involved = unique(where.flat().map((c) => c.table))
  const text = where.map((g) => g.map(conditionWords).join(t.and)).join(t.or)
  // With one group, every condition must hold: a value asked of a table an outer join may leave NULL drops the
  // rows where it is NULL (every operator but IS NULL is false on NULL).
  const only = where.length === 1 ? (where[0] ?? []) : []
  const undone = unique(only.filter((c) => nullable.has(c.table) && c.op !== 'is_null').map((c) => c.table))
  const hints = unique(
    where.flat().flatMap((c) => {
      const schema = schemas.get(c.table)
      return schema && !indexed(schema, [c.column]) ? [t.whereUnindexed(dotted(c))] : []
    })
  )
  return {
    title: t.whereTitle,
    text: t.where(text),
    frame: involved,
    overlay: overlay({
      tables: involved.map((x) => [x, 'focus'] as const),
      columns: where.flat().map((c) => [c.table, [c.column]] as const),
    }),
    pulse: [],
    notes: undone.map((table) => t.leftToInner(table)),
    hints,
  }
}

/** The columns taken: those shown, or every column of every table. */
function selectScene(shown: readonly Column[], tables: string[]): TourScene {
  if (shown.length === 0)
    return {
      title: t.selectTitle,
      text: t.selectAll,
      frame: tables,
      overlay: overlay({ tables: tables.map((x) => [x, 'focus'] as const) }),
      pulse: [],
    }
  const involved = unique(shown.map((c) => c.table))
  return {
    title: t.selectTitle,
    text: t.select(t.list(shown.map((c) => (c.alias ? t.alias(dotted(c), c.alias) : dotted(c))))),
    frame: involved,
    overlay: overlay({
      tables: involved.map((x) => [x, 'focus'] as const),
      columns: shown.map((c) => [c.table, [c.column]] as const),
    }),
    pulse: [],
  }
}

/** The order. `alone`: the one table of the query, where it is one (with its definition, where known). */
function orderScene(
  sorted: readonly Column[],
  alone: { table: string; schema: TableSchema | undefined } | null
): TourScene & { hints: string[] } {
  const involved = unique(sorted.map((c) => c.table))
  const by = sorted.map((c) => c.column)
  // One table, sorted by its own columns: an index that starts with them gives the rows already in order.
  const unindexed = alone?.schema !== undefined && !indexed(alone.schema, by)
  return {
    title: t.orderTitle,
    text: t.order(t.list(sorted.map((c) => (c.sort === 'desc' ? t.desc(dotted(c)) : t.asc(dotted(c)))))),
    frame: involved,
    overlay: overlay({
      tables: involved.map((x) => [x, 'focus'] as const),
      columns: sorted.map((c) => [c.table, [c.column]] as const),
    }),
    pulse: [],
    hints: alone && unindexed ? [t.orderUnindexed(alone.table, by.join(', '))] : [],
  }
}

/**
 * A query of the query tab told in the logical order SQL works it, not the order it is written: the table it
 * starts from, each table joined (and whether that can multiply the rows, or drop them), the conditions that keep
 * rows (and what they undo of a LEFT JOIN), the order, and the columns taken. Read from the definitions and the
 * plan of joins the server writes; no rows are read.
 */
export function queryTour({ request, joins, schemas, keys, rows }: QueryTourInput): {
  diagram: ReturnType<typeof diagramFor>
  scenes: TourScene[]
} {
  const tables = [...request.tables]
  const first = tables[0] ?? ''
  const columns = request.columns ?? []
  const where = request.where ?? []
  const comment: Comment = (table) => named(table, schemas.get(table)?.comment)
  const relations = joins.map((step) => stepRelation(step, keys))
  const drawn = [...keys, ...relations.filter((r): r is RelationDef => r?.name.startsWith(SPELLED) === true)]
  // The columns a scene marks are listed in their boxes.
  const marked: Ref[] = [...columns, ...where.flat(), ...joins.flatMap((step) => step.on.flatMap((p) => [p.a, p.b]))]
  const diagram = diagramFor(tables, drawn, columnsByTable(marked))

  const scenes: TourScene[] = [
    {
      title: t.introTitle,
      text: t.intro(tables.length, comment(first)),
      frame: [],
      overlay: whole(true),
      pulse: [],
    },
    {
      title: t.fromTitle(first),
      text: t.from(comment(first)),
      frame: [first],
      overlay: overlay({ tables: [[first, 'focus']] }),
      pulse: [first],
      notes: [
        ...rowsReading(rows, first, comment),
        ...(schemas.get(first) ? tableReading(schemas.get(first) as TableSchema) : []),
      ],
    },
  ]

  // What the joins say of the rows, gathered for the summary.
  const said: string[] = []
  const hinted: string[] = []
  const nullable = new Set<string>()
  const at: JoinContext = { schemas, rows, nullable, comment }
  // The rows so far, by the estimates: from the table it starts from, through each join while it can be told.
  const start = rowsOf(rows, first)
  let running: Running | undefined = start ? { n: start.n, atMost: false, counted: start.counted } : undefined
  const runningNote = () => (running ? [t.runningRows(roughly(running.n), running.atMost, running.counted)] : [])
  joins.forEach((step, i) => {
    const before = [first, ...joins.slice(0, i).map((s) => s.table)]
    const relation = relations[i]
    const on = step.on.map((p) => `${dotted(p.a)} = ${dotted(p.b)}`).join(t.and)
    const intent = relation && step.key ? keyIntent(relation, schemas.get(relation.table)) : undefined
    running = joinedRows(running, step, relation, intent, rows, nullable)
    const telling = joinTelling(step, relation, intent, at)
    said.push(...telling.said)
    if (step.kind === 'left') nullable.add(step.table)
    if (step.kind === 'right') for (const x of before) nullable.add(x)
    hinted.push(...telling.hints)
    scenes.push({
      title: t.joinTitle(step.kind, step.table),
      text: t.join[step.kind](comment(step.table), on),
      frame: [...before, step.table],
      overlay: joinOverlay(step, before, relations.slice(0, i), relation),
      pulse: [step.table],
      notes: [step.key ? t.alongKey(step.key.name) : t.spelled, ...telling.notes, ...runningNote()],
      hints: telling.hints,
    })
  })

  const whereAt = scenes.length
  if (where.length > 0) {
    const scene = whereScene(where, at)
    hinted.push(...scene.hints)
    scenes.push(scene)
  }

  const shown = columns.filter((c) => c.show !== false)
  const selectAt = scenes.length
  scenes.push(selectScene(shown, tables))

  const sorted = columns.filter((c) => c.sort !== null && c.sort !== undefined)
  if (sorted.length > 0) {
    const scene = orderScene(sorted, tables.length === 1 ? { table: first, schema: schemas.get(first) } : null)
    hinted.push(...scene.hints)
    scenes.push(scene)
  }

  scenes.push({
    title: t.endTitle,
    text: t.end(first, joins.length, where.length > 0, sorted.length > 0, shown.length),
    frame: [],
    overlay: whole(false),
    pulse: [],
    notes: [...unique(said), ...(joins.length > 0 ? runningNote() : [])],
    hints: unique(hinted),
  })
  // Its chapters: the tables and how they join, the conditions, and what comes out (the summary with it).
  openChapter(scenes, 0, t.chapters.tables)
  if (where.length > 0) openChapter(scenes, whereAt, t.chapters.where)
  openChapter(scenes, selectAt, t.chapters.output)
  return { diagram, scenes }
}
