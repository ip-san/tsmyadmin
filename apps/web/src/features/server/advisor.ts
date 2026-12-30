import type { Dialect, KeyValue } from '@tsmyadmin/shared'

const RULE_IDS = [
  'uptimeShort',
  'slowLogOff',
  'slowQueries',
  'threadCache',
  'maxConnections',
  'abortedConnects',
  'bufferPool',
  'tmpDisk',
  'fullJoin',
  'fullScan',
  'tableOpenCache',
  'lockWaits',
  'durability',
  'filePerTable',
  'pgCacheHit',
  'pgDeadlocks',
  'pgTempBytes',
  'pgConnections',
  'pgRollbacks',
  'pgFsyncOff',
  'pgAutovacuumOff',
  'pgSharedBuffers',
] as const
type RuleId = (typeof RULE_IDS)[number]

export interface Finding {
  id: RuleId
  level: 'warn' | 'info'
  /** Figures for the message's `{name}` placeholders. */
  values: Record<string, string>
  /** Status variables the finding is about: the Status tab marks them. */
  flags: string[]
}

export interface AdvisorInput {
  dialect: Dialect
  variables: readonly KeyValue[]
  status: readonly KeyValue[]
  uptimeSec: number | null
}

const asMap = (items: readonly KeyValue[]) => new Map(items.map((i) => [i.name.toLowerCase(), i.value]))

/** A PostgreSQL setting as bytes: `16384 8kB` (pg_settings' setting and unit) or `128MB`. */
export function settingBytes(value: string | undefined): number | null {
  if (value === undefined) return null
  const m = /^\s*(\d+(?:\.\d+)?)\s*(\d*)\s*(B|kB|MB|GB|TB)?\s*$/i.exec(value)
  if (!m?.[1]) return null
  const units: Record<string, number> = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4 }
  const unit = units[(m[3] ?? 'B').toLowerCase()] ?? 1
  // `16384 8kB`: a count of 8 kB blocks.
  const block = m[2] ? Number(m[2]) : 1
  return Number(m[1]) * block * unit
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`

/** What the rules read: the counters and settings by name, and how long the server has been up. */
interface Facts {
  /** A status counter as a number; null when absent or not a number. */
  status: (name: string) => number | null
  /** A setting as a number; null when absent or not a number. */
  setting: (name: string) => number | null
  /** A setting as the server gives it. */
  text: (name: string) => string | undefined
  uptimeSec: number | null
}
/** One piece of advice: what it finds in the facts, or null when it has nothing to say. */
type Rule = (f: Facts) => Finding | null

const finding = (
  id: RuleId,
  level: Finding['level'],
  values: Record<string, string> = {},
  flags: string[] = []
): Finding => ({ id, level, values, flags })
/** `a / b` when both are known and b is at least `min`. */
const ratio = (a: number | null, b: number | null, min = 1): number | null =>
  a !== null && b !== null && b >= min ? a / b : null
const off = (v: string | undefined) => v !== undefined && /^(off|0|false)$/i.test(v.trim())
/** A rule on the share one counter is of another: it speaks from `threshold`, once the other has reached `min`. */
const share =
  (
    id: RuleId,
    level: Finding['level'],
    part: string,
    whole: string,
    min: number,
    threshold: number,
    flags: string[] = [part],
    more: (f: Facts) => Record<string, string> = () => ({})
  ): Rule =>
  (f) => {
    const r = ratio(f.status(part), f.status(whole), min)
    return r !== null && r >= threshold ? finding(id, level, { ratio: pct(r), ...more(f) }, flags) : null
  }

const MYSQL_RULES: Rule[] = [
  (f) =>
    f.uptimeSec !== null && f.uptimeSec < 86_400
      ? finding('uptimeShort', 'info', { hours: (f.uptimeSec / 3600).toFixed(1) })
      : null,
  (f) =>
    off(f.text('slow_query_log')) ? finding('slowLogOff', 'info', { time: f.text('long_query_time') ?? '' }) : null,
  share('slowQueries', 'warn', 'Slow_queries', 'Questions', 1000, 0.05),
  share('threadCache', 'warn', 'Threads_created', 'Connections', 100, 0.1, ['Threads_created'], (f) => ({
    cache: f.text('thread_cache_size') ?? '',
  })),
  (f) => {
    const used = ratio(f.status('Max_used_connections'), f.setting('max_connections'))
    if (used === null || used < 0.8) return null
    const values = { used: String(f.status('Max_used_connections')), max: String(f.setting('max_connections')) }
    return finding('maxConnections', 'warn', values, ['Max_used_connections'])
  },
  share('abortedConnects', 'warn', 'Aborted_connects', 'Connections', 100, 0.05),
  share('bufferPool', 'warn', 'Innodb_buffer_pool_reads', 'Innodb_buffer_pool_read_requests', 10_000, 0.01, [
    'Innodb_buffer_pool_reads',
    'Innodb_buffer_pool_read_requests',
  ]),
  share('tmpDisk', 'warn', 'Created_tmp_disk_tables', 'Created_tmp_tables', 100, 0.25),
  (f) => {
    const joins = f.status('Select_full_join')
    return joins !== null && joins > 0
      ? finding('fullJoin', 'warn', { count: String(joins) }, ['Select_full_join'])
      : null
  },
  share('fullScan', 'info', 'Select_scan', 'Com_select', 1000, 0.25),
  (f) => {
    const opened = f.status('Opened_tables')
    const hours = f.uptimeSec === null ? null : f.uptimeSec / 3600
    // Written as what must hold, not as what must not: an uptime that is not a number then says nothing.
    if (!(opened !== null && hours !== null && hours >= 1 && opened / hours > 12)) return null
    const values = { perHour: (opened / hours).toFixed(0), cache: f.text('table_open_cache') ?? '' }
    return finding('tableOpenCache', 'warn', values, ['Opened_tables'])
  },
  (f) => {
    const waited = f.status('Table_locks_waited')
    const immediate = f.status('Table_locks_immediate')
    const locks = waited !== null && immediate !== null ? ratio(waited, waited + immediate, 100) : null
    return locks !== null && locks >= 0.05
      ? finding('lockWaits', 'warn', { ratio: pct(locks) }, ['Table_locks_waited'])
      : null
  },
  (f) => {
    const flush = f.text('innodb_flush_log_at_trx_commit')
    return flush !== undefined && flush !== '1' ? finding('durability', 'info', { value: flush }) : null
  },
  (f) => (off(f.text('innodb_file_per_table')) ? finding('filePerTable', 'info') : null),
]

const PG_RULES: Rule[] = [
  (f) => {
    const hit = f.status('blks_hit')
    const read = f.status('blks_read')
    if (hit === null || read === null || hit + read < 10_000 || hit / (hit + read) >= 0.99) return null
    return finding('pgCacheHit', 'warn', { ratio: pct(hit / (hit + read)) }, ['blks_read', 'blks_hit'])
  },
  (f) => {
    const dead = f.status('deadlocks')
    return dead !== null && dead > 0 ? finding('pgDeadlocks', 'warn', { count: String(dead) }, ['deadlocks']) : null
  },
  (f) => {
    const temp = f.status('temp_bytes')
    if (temp === null || temp <= 0) return null
    return finding('pgTempBytes', 'info', { bytes: String(temp), workMem: f.text('work_mem') ?? '' }, ['temp_bytes'])
  },
  (f) => {
    const conns = ratio(f.status('total_connections'), f.status('max_connections'))
    if (conns === null || conns < 0.8) return null
    const values = { used: String(f.status('total_connections')), max: String(f.status('max_connections')) }
    return finding('pgConnections', 'warn', values, ['total_connections'])
  },
  (f) => {
    const commit = f.status('xact_commit')
    const rollback = f.status('xact_rollback')
    if (commit === null || rollback === null || commit + rollback < 100) return null
    const share = rollback / (commit + rollback)
    return share >= 0.1 ? finding('pgRollbacks', 'info', { ratio: pct(share) }, ['xact_rollback']) : null
  },
  (f) => (off(f.text('fsync')) ? finding('pgFsyncOff', 'warn') : null),
  (f) => (off(f.text('autovacuum')) ? finding('pgAutovacuumOff', 'warn') : null),
  (f) => {
    const buffers = settingBytes(f.text('shared_buffers'))
    if (buffers === null || buffers >= 128 * 1024 ** 2) return null
    return finding('pgSharedBuffers', 'info', { size: f.text('shared_buffers') ?? '' })
  },
]

/** A named value as a number; null when absent, blank or not a number. */
function numberOf(m: Map<string, string>, name: string): number | null {
  const v = m.get(name.toLowerCase())
  if (v === undefined || v.trim() === '') return null
  const x = Number(v)
  return Number.isFinite(x) ? x : null
}

/**
 * What the server's own counters say about how it is set up, as the same kind of advice phpMyAdmin's Advisor gives.
 * Counters are read as totals since start, so the rules ask for a minimum of activity before they speak: a ratio
 * over a handful of events says nothing. Nothing here changes the server.
 */
export function advise(input: AdvisorInput): Finding[] {
  const status = asMap(input.status)
  const vars = asMap(input.variables)
  const facts: Facts = {
    status: (name) => numberOf(status, name),
    setting: (name) => numberOf(vars, name),
    text: (name) => vars.get(name),
    uptimeSec: input.uptimeSec,
  }
  const rules = input.dialect === 'mysql' ? MYSQL_RULES : PG_RULES
  return rules.flatMap((rule) => rule(facts) ?? [])
}

/** Fills `{name}` placeholders of a message from a finding's values. */
export const fill = (template: string, values: Record<string, string>) =>
  template.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? '')
