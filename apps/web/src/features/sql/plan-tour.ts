import type { PlanNode, RelationDef } from '@tsmyadmin/shared'
import { diagramFor, type Tone } from '@/components/schema-diagram/overlay.ts'
import { openChapter, overlay, type TourScene, unique, whole } from '@/components/schema-diagram/tour.ts'
import { locale } from '@/config/locale-screens.ts'
import { type RowEstimates, rowsReading } from '@/lib/row-estimates.ts'
import { heavyShare, MISESTIMATE_RATIO, misestimate, shareOf } from './plan-measure.ts'
import { staleRead } from './plan-stats.ts'
import { type PlanRead, planReads, planSteps } from './plan-steps.ts'
import { type CompareInput, compareCandidates, compareScenes, compareTold } from './plan-tour-compare.ts'
import { type AssumedInput, assumedScenes, type TrialInput, trialScenes } from './plan-tour-trial.ts'

const t = locale.planTour

/** A condition is said up to this long: the server writes them out in full, with every name qualified. */
const CONDITION_CHARS = 120
const cut = (s: string) => (s.length > CONDITION_CHARS ? `${s.slice(0, CONDITION_CHARS - 1)}…` : s)

/**
 * What a step that reads no table does with the rows, by the name of its operation across the servers (anchored:
 * a condition in an operation's name, such as MySQL 9's `Filter: (status = 'temporary')`, is not one), and by the
 * notes the MySQL format puts on a step (`filesort`, `temporary`).
 */
type Finish = keyof typeof t.finishSteps
const FINISH: readonly (readonly [Finish, RegExp, string?])[] = [
  // Not MySQL 9's `Sort row IDs`, which orders the rows to read, not the result.
  ['sort', /^(incremental )?sort\b(?! row ids)/i, 'filesort'],
  ['group', /^(group|aggregate|hashaggregate)\b/i],
  ['distinct', /^(unique|distinct)\b|^remove duplicates|^sort with duplicate removal|with deduplication$/i],
  ['temporary', /^temporary table\b|<temporary>|^aggregate using temporary table\b/i, 'temporary'],
  ['limit', /^limit\b/i],
]

/** The finishing steps of a plan, in the order they first run (children before their parent). */
function finishes(plan: PlanNode): Finish[] {
  const out: Finish[] = []
  const walk = (n: PlanNode) => {
    n.children.forEach(walk)
    if (n.access !== null) return
    const notes = (n.detail ?? '').split(', ')
    for (const [kind, re, note] of FINISH) if (re.test(n.op) || (note && notes.includes(note))) out.push(kind)
  }
  walk(plan)
  return [...new Set(out)]
}

/**
 * Where a full read is the cost: once per row before it, once per buffer, or before a condition is applied (only
 * where the read is not joined by a hash or a merge: there the condition may be the join's own).
 */
function readHint(read: PlanRead): string | null {
  const { node: n, join, repeated } = read
  if (n.access !== 'fullScan') return null
  if (join === 'loopInner') return read.memoized ? t.memoScan(n.table) : t.loopScan(n.table)
  if (repeated) return t.repeatedScan(n.table)
  if (join === 'blockInner') return t.blockScan(n.table)
  return n.detail && (join === null || join === 'loopOuter') ? t.filterScan(n.table) : null
}

/** The words for a full read whose two estimates are far apart (`staleRead`). */
function staleHint(read: PlanRead, rows: RowEstimates | undefined, limited: boolean): string | null {
  const stale = staleRead(read, rows, limited)
  return stale ? t.staleStats(stale.table, stale.plan, stale.list) : null
}

/** The plan stops at a limit: a server may count only the rows it reads before it stops. */
export const isLimited = (plan: PlanNode) => finishes(plan).includes('limit')

export interface PlanTourInput {
  plan: PlanNode
  /** The database's foreign keys: those between the tables read are drawn, and flow as a join goes along them. */
  relations: readonly RelationDef[]
  /** An index's columns where the plan names only the index (PostgreSQL). */
  indexColumns?: (table: string, index: string) => readonly string[]
  /** The tables' estimated rows (`rowEstimates`), where the list of tables could be read. */
  rows?: RowEstimates | undefined
  /** The plan was measured by running it: the time of the run (null where the server does not say). */
  measuredMs?: number | null | undefined
  /** An index tried: the plan is the run after it was made, told beside the run before (with `measuredMs`). */
  trial?: TrialInput | undefined
  /** An index assumed, not built: the plan is the server's estimate with it, told beside the estimate as it is. */
  assumed?: AssumedInput | undefined
  /** The candidates compared without building any: a chapter of their own, before the summary. */
  compare?: CompareInput | undefined
}

/** What a measured read did, beside what was expected of it. */
function measuredNote(node: PlanNode): string | null {
  const a = node.actual
  if (!a) return null
  const time = a.ms === null ? null : locale.plan.duration(a.ms)
  return t.measuredRead(node.estRows, locale.plan.actual(a.rows, a.loops, time))
}

/** Where a measured read was far off its estimate, or took most of the run. */
function measuredHints(node: PlanNode & { table: string }, totalMs: number | null | undefined): string[] {
  const off = misestimate(node)
  const share = heavyShare(node, totalMs)
  return [
    ...(off ? [t.misestimate(node.table, off.expected, off.actual, locale.plan.off(off.factor, off.more))] : []),
    ...(share === null ? [] : [t.heavy(node.table, share)]),
  ]
}

/** An index tried (once measured) or assumed. One or the other, decided once: the diagram, the notes and the chapter all follow it. */
type Told = { kind: 'trial'; input: TrialInput } | { kind: 'assumed'; input: AssumedInput } | null
type Diagram = ReturnType<typeof diagramFor>
type Step = ReturnType<typeof planSteps>[number]
/** Each table as last read (its tone and badge): a later read of the same table is lit as it is read then. */
type Lit = Map<string, readonly [Tone, string]>
const litTables = (lit: Lit) => [...lit].map(([name, [tone, badge]]) => [name, tone, badge] as const)

function toldOf({ trial, assumed, measuredMs }: PlanTourInput): Told {
  if (trial && measuredMs !== undefined) return { kind: 'trial', input: trial }
  return assumed ? { kind: 'assumed', input: assumed } : null
}

/**
 * The diagram of a tour: the tables read (those read before an index tried or assumed too, and every table the
 * candidates' plans read), with the columns the steps use and those of the indexes, used or not.
 */
function tourDiagram(input: PlanTourInput, reads: readonly PlanRead[], steps: readonly Step[], told: Told): Diagram {
  const { compare } = input
  const compared = told?.input
  const candidates = compare ? compareCandidates(compare) : []
  const tables = unique([
    ...[...reads, ...(compared ? planReads(compared.before.plan) : [])].map((r) => r.node.table),
    // The candidates compared, and every table their plans read.
    ...candidates.map((c) => c.table),
    ...(compare?.rows ?? []).flatMap((r) => (r.result ? planReads(r.result.plan).map((x) => x.node.table) : [])),
  ])
  const extra = new Map<string, string[]>()
  const marked = [
    ...steps.flatMap((s) => s.columns ?? []),
    ...(compared ? compared.index.columns.map((column) => ({ table: compared.index.table, column })) : []),
    ...candidates.flatMap((c) => c.columns.map((column) => ({ table: c.table, column }))),
  ]
  for (const c of marked) extra.set(c.table, unique([...(extra.get(c.table) ?? []), c.column]))
  return diagramFor(tables, input.relations, extra)
}

/** What the first scene says beside its text: the index tried or assumed, and the candidates compared. */
function introNotes(told: Told, compare: CompareInput | undefined): { notes?: string[] } {
  if (!told && !compare) return {}
  const said = compare ? compareTold(compare) : null
  return {
    notes: [
      ...(told ? [(told.kind === 'trial' ? t.trialIntro : t.assumedIntro)(told.input.index.name)] : []),
      ...(said ? [t.compareIntro(said.alone, said.together)] : []),
    ],
  }
}

/** The key between a table and the latest one read before it that a key reaches. */
function joinKey(drawn: Diagram['relations'], before: readonly string[], table: string) {
  const between = (other: string) =>
    drawn.filter((r) => (r.table === table && r.refTable === other) || (r.table === other && r.refTable === table))
  return [...before].reverse().flatMap((other) => (other === table ? [] : between(other)))[0]
}

/** How a read is joined to the rows before it. Under Memoize the loop looks up each new value, not each row: said in place of the loop's sentence. */
function joinNote({ node, join, memoized }: PlanRead): string | null {
  if (memoized && join === 'loopInner') return t.memoized(node.table)
  return join ? t.roles[join](node.table) : null
}

/** A read inside a subquery: one that may run again for each row outside it, or one run once before the rest. */
const subqueryNote = (kind: PlanRead['subquery']) =>
  kind === 'perRow' ? t.subquery : kind === 'once' ? t.initPlan : null

/** What is said beside a read. `first`: the table was not read before (its size is said once). */
function readNotes(r: PlanRead, first: boolean, rows: RowEstimates | undefined): string[] {
  const { node, join, subquery, repeated } = r
  const notes = [
    subqueryNote(subquery),
    repeated && join !== 'loopInner' ? t.repeated : null,
    joinNote(r),
    node.detail ? t.condition(cut(node.detail)) : null,
    measuredNote(node),
    ...(first ? rowsReading(rows, node.table) : []),
  ]
  return notes.filter((n): n is string => n !== null)
}

/** The scene of one read: the table lit as it is read, the key it is joined along, its notes and hints. */
function readScene(
  r: PlanRead,
  step: Step | undefined,
  before: readonly string[],
  at: { input: PlanTourInput; drawn: Diagram['relations']; lit: Lit; limited: boolean }
): TourScene & { hints: string[] } {
  const { node } = r
  const { rows, measuredMs } = at.input
  const read = step?.tables?.[0]
  const key = joinKey(at.drawn, before, node.table)
  const hints = [
    ...measuredHints(node, measuredMs),
    ...[readHint(r), staleHint(r, rows, at.limited)].filter((h): h is string => h !== null),
  ]
  if (read) at.lit.set(node.table, [read.tone, read.badge ?? locale.plan.full])
  return {
    title: t.readTitle(node.table),
    text: step?.text ?? '',
    frame: key ? [key.table, key.refTable] : [node.table],
    overlay: overlay({
      tables: litTables(at.lit),
      relations: key ? [[key, 'focus']] : [],
      // Along the key, from the table read before to this one.
      flow: key ? [[key, key.refTable === node.table ? 'forward' : 'back']] : [],
      columns: (step?.columns ?? []).map((c) => [c.table, [c.column]] as const),
    }),
    pulse: [node.table],
    notes: readNotes(r, !before.includes(node.table), rows),
    hints,
  }
}

const finishHint = (f: Finish) => (f === 'sort' ? [t.sortHint] : f === 'temporary' ? [t.temporaryHint] : [])

/** What is done with the rows after the reads. */
function finishScene(finishing: readonly Finish[], lit: Lit): TourScene & { hints: string[] } {
  return {
    title: t.finishTitle,
    text: t.finish(finishing.map((f) => t.finishSteps[f])),
    frame: [],
    overlay: overlay({ tables: litTables(lit) }),
    pulse: [],
    notes: finishing.map((f) => t.finishNotes[f]),
    hints: finishing.flatMap(finishHint),
  }
}

/** Measured: what the run showed against what was expected, with the tables to look at framed. */
function measuredScene(reads: readonly PlanRead[], measuredMs: number | null | undefined, lit: Lit): TourScene {
  const off = reads.filter((r) => misestimate(r.node))
  // The longest of the table reads, named only where the run was long enough for its share to mean anything.
  const timed = reads.filter((r) => shareOf(r.node, measuredMs) !== null)
  const heaviest = timed.reduce<PlanRead | null>(
    (top, r) => ((r.node.actual?.ms ?? 0) > (top?.node.actual?.ms ?? -1) ? r : top),
    null
  )
  const percent = heaviest ? shareOf(heaviest.node, measuredMs) : null
  const looked = unique([...off.map((r) => r.node.table), ...(heaviest ? [heaviest.node.table] : [])])
  return {
    title: t.measuredTitle,
    text: t.measuredSummary(off.length, MISESTIMATE_RATIO, heaviest?.node.table ?? null, percent),
    frame: looked,
    overlay: overlay({ tables: litTables(lit) }),
    pulse: looked,
    notes: reads.flatMap((r) => {
      const note = measuredNote(r.node)
      return note ? [`${r.node.table}: ${note}`] : []
    }),
  }
}

/** What the plan's numbers are: measured, estimated with an index assumed, or estimated. */
function numbersNote(measured: boolean, told: Told): string {
  if (measured) return locale.plan.notesMeasured
  return told?.kind === 'assumed' ? locale.plan.notesAssumed(told.input.index.name) : locale.plan.notes
}

/**
 * A statement's plan told as a presentation, in the order the server runs it: the tables it reads (each lit by how
 * it is read, with the index as its badge), how each is joined to the rows before it, what is done with the rows
 * after, and where a full read is the cost. The counterpart of the query tab's presentation, which tells the logical
 * order; this is the order the server chose. Estimated: the statement is not run. With the tables' estimated rows,
 * each table is said with its size the first time it is read (beside the rows the plan expects from the read: how
 * far it narrows), and a full read whose rows are far from the table's is said as perhaps old statistics.
 */
export function planTour(input: PlanTourInput): { diagram: Diagram; scenes: TourScene[] } {
  const { plan, indexColumns, measuredMs, compare } = input
  const reads = planReads(plan)
  const steps = planSteps(reads, indexColumns)
  const told = toldOf(input)
  const diagram = tourDiagram(input, reads, steps, told)
  const list = reads.map((r) => r.node.table).join(' → ')
  // MySQL 8 does not say which side of its hash join is read first: the order is the plan's, not a claim.
  const order = reads.some((r) => r.join === 'hashBuffer') ? t.orderListed(list) : t.order(list)
  const measured = measuredMs !== undefined
  const runTime = measuredMs == null ? null : locale.plan.duration(measuredMs)

  const scenes: TourScene[] = [
    {
      title: t.introTitle,
      text: measured ? t.introMeasured(reads.length, order, runTime) : t.intro(reads.length, order),
      frame: [],
      ...introNotes(told, compare),
      overlay: whole(true),
      pulse: [],
    },
  ]
  const lit: Lit = new Map()
  const hinted: string[] = []
  const at = { input, drawn: diagram.relations, lit, limited: isLimited(plan) }
  reads.forEach((r, i) => {
    const before = reads.slice(0, i).map((r) => r.node.table)
    const scene = readScene(r, steps[i], before, at)
    hinted.push(...scene.hints)
    scenes.push(scene)
  })

  const finishing = finishes(plan)
  const finishAt = scenes.length
  if (finishing.length > 0) {
    const scene = finishScene(finishing, lit)
    hinted.push(...scene.hints)
    scenes.push(scene)
  }
  const measuredAt = scenes.length
  if (measured) scenes.push(measuredScene(reads, measuredMs, lit))

  // The candidates compared, then the one index tried or assumed (its chapter stays the last, as its intro says).
  const compareAt = scenes.length
  if (compare) scenes.push(...compareScenes(compare, indexColumns))
  // Tried: the run before the index beside this one, after the reads of this one are told.
  const trialAt = scenes.length
  if (told?.kind === 'trial') scenes.push(...trialScenes({ plan, ms: measuredMs ?? null }, told.input, indexColumns))
  if (told?.kind === 'assumed') scenes.push(...assumedScenes(plan, told.input, indexColumns))

  const full = reads.filter((r) => r.node.access === 'fullScan' || r.node.access === 'fullIndexScan').length
  scenes.push({
    title: t.endTitle,
    text: t.end(reads.length, full),
    frame: [],
    overlay: { ...overlay({ tables: litTables(lit) }), fade: false },
    pulse: [],
    notes: [order, numbersNote(measured, told)],
    hints: unique(hinted),
  })
  // Its chapters: the reads, and what is done after them (the summary with it).
  openChapter(scenes, 0, t.chapters.reads)
  if (finishing.length > 0) openChapter(scenes, finishAt, t.chapters.after)
  if (measured) openChapter(scenes, measuredAt, t.chapters.measured)
  if (compare) openChapter(scenes, compareAt, t.chapters.compare)
  if (told) openChapter(scenes, trialAt, told.kind === 'trial' ? t.chapters.trial : t.chapters.assumed)
  return { diagram, scenes }
}
