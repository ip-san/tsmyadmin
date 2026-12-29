import { describe, expect, it } from 'vitest'
import { paced, pacedResult } from './pace.ts'

/** Work that holds the process for `ms` at each step. */
function* busy(steps: number, ms: number): Generator<null, string> {
  for (let i = 0; i < steps; i++) {
    const until = performance.now() + ms
    while (performance.now() < until);
    yield null
  }
  return 'done'
}

/** How often another task got its turn while `work` ran. */
async function turnsDuring(work: () => Promise<unknown>): Promise<number> {
  let turns = 0
  let running = true
  const other = () => {
    if (!running) return
    turns++
    setImmediate(other)
  }
  setImmediate(other)
  await work()
  running = false
  return turns
}

describe('paced', () => {
  it('hands over the items in order, without the steps that have none', async () => {
    expect(await Array.fromAsync(paced([1, null, 2, null, null, 3]))).toEqual([1, 2, 3])
  })

  it('lets other tasks run between slices, also while there is nothing to hand over', async () => {
    expect(await turnsDuring(() => Array.fromAsync(paced(busy(10, 10))))).toBeGreaterThanOrEqual(3)
  })

  it('does not pause for work that fits a slice', async () => {
    expect(await turnsDuring(() => Array.fromAsync(paced([1, 2, 3])))).toBe(0)
  })

  it('fails as its steps do', async () => {
    const failing = function* () {
      yield 1
      throw new Error('broken')
    }
    await expect(Array.fromAsync(paced(failing()))).rejects.toThrow('broken')
  })
})

describe('pacedResult', () => {
  it('returns what the work returns, and lets other tasks run meanwhile', async () => {
    let result = ''
    const turns = await turnsDuring(async () => {
      result = await pacedResult(busy(10, 10))
    })
    expect(result).toBe('done')
    expect(turns).toBeGreaterThanOrEqual(3)
  })
})
