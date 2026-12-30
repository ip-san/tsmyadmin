import type { RelationDef } from '@tsmyadmin/shared'

/** The most steps a focus reaches out: further, on a joined-up schema, it is most of the diagram again. */
export const MAX_HOPS = 3

/**
 * The tables within `hops` keys of `start`, following keys both ways (what it refers to, and what refers to it),
 * `start` included. Only `tables` are reached: a key to a table not drawn leads nowhere. A start not among them
 * gives nothing.
 */
export function neighbourhood(
  tables: readonly string[],
  relations: readonly Pick<RelationDef, 'table' | 'refTable'>[],
  start: string,
  hops: number
): Set<string> {
  const drawn = new Set(tables)
  if (!drawn.has(start)) return new Set()
  const next = links(drawn, relations)
  const reached = new Set([start])
  let ring = [start]
  for (let step = 0; step < hops && ring.length > 0; step++) {
    // The tables one key further out, each once: marked as reached when first met.
    const beyond = ring.flatMap((table) => next.get(table) ?? [])
    ring = beyond.filter((n) => !reached.has(n) && reached.add(n))
  }
  return reached
}

/** The tables a key joins each drawn table to, both ways. */
function links(
  drawn: ReadonlySet<string>,
  relations: readonly Pick<RelationDef, 'table' | 'refTable'>[]
): Map<string, string[]> {
  const next = new Map<string, string[]>()
  const link = (a: string, b: string) => next.set(a, [...(next.get(a) ?? []), b])
  for (const r of relations) {
    if (!drawn.has(r.table) || !drawn.has(r.refTable)) continue
    link(r.table, r.refTable)
    link(r.refTable, r.table)
  }
  return next
}
