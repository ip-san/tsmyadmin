import { expect, it } from 'vitest'
import { createAdapter } from './index.ts'

/** A screen asks for a table's rows and its structure together: the catalog is read once for both. */
it.each(['mysql', 'postgres'] as const)('reads a structure asked for twice at once only once (%s)', async (dialect) => {
  const adapter = createAdapter({ dialect, host: 'h', port: 1, user: 'u', password: 'p' })
  const ends: ((value: unknown) => void)[] = []
  Object.assign(adapter, { withConn: () => new Promise((end) => ends.push(end)) })
  const ns = { database: 'shop' }
  const both = Promise.all([adapter.describeTable(ns, 't'), adapter.describeTable(ns, 't')])
  void adapter.describeTable(ns, 'other')
  void adapter.describeTable({ database: 'archive' }, 't')
  expect(ends).toHaveLength(3)
  ends[0]?.('structure')
  expect(await both).toEqual(['structure', 'structure'])
  await adapter.close()
})
