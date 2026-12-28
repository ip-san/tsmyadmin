import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SharedReads } from './shared-reads.ts'

/** A read that ends when told to. */
function reads() {
  const started: { end: (value: string) => void; fail: (err: Error) => void }[] = []
  const start = () => new Promise<string>((end, fail) => started.push({ end, fail }))
  return { started, start }
}

describe('SharedReads', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['performance'] }))
  afterEach(() => void vi.useRealTimers())

  it('reads once for callers that ask at the same time', async () => {
    const shared = new SharedReads<string>()
    const { started, start } = reads()
    const both = Promise.all([shared.read('t', start), shared.read('t', start)])
    expect(started).toHaveLength(1)
    started[0]?.end('v')
    expect(await both).toEqual(['v', 'v'])
  })

  it('keeps nothing once the read has ended, well or not', async () => {
    const shared = new SharedReads<string>()
    const { started, start } = reads()
    const first = shared.read('t', start)
    started[0]?.end('old')
    await first
    const second = shared.read('t', start)
    expect(started).toHaveLength(2)
    started[1]?.fail(new Error('gone'))
    await expect(second).rejects.toThrow('gone')
    void shared.read('t', start)
    expect(started).toHaveLength(3)
  })

  it('does not mix different things', () => {
    const shared = new SharedReads<string>()
    const { started, start } = reads()
    void shared.read('a', start)
    void shared.read('b', start)
    expect(started).toHaveLength(2)
  })

  it('does not join a read that has been running for long', () => {
    const shared = new SharedReads<string>()
    const { started, start } = reads()
    void shared.read('t', start)
    vi.advanceTimersByTime(99)
    void shared.read('t', start)
    expect(started).toHaveLength(1)
    vi.advanceTimersByTime(1)
    void shared.read('t', start)
    expect(started).toHaveLength(2)
  })

  it('reads anew after forget, and the read forgotten does not end the sharing of the new one', async () => {
    const shared = new SharedReads<string>()
    const { started, start } = reads()
    const old = shared.read('t', start)
    shared.forget()
    const fresh = shared.read('t', start)
    expect(started).toHaveLength(2)
    started[0]?.end('before')
    expect(await old).toBe('before')
    const joined = shared.read('t', start)
    expect(started).toHaveLength(2)
    started[1]?.end('after')
    expect(await Promise.all([fresh, joined])).toEqual(['after', 'after'])
  })
})
