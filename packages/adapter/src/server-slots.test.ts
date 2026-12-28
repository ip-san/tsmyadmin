import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_MAX_IN_USE, POOL_SIZE, ServerSlots, slotsFor } from './server-slots.ts'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

let people = 0
/** What a request that may have to wait has got so far. */
function ask(slots: ServerSlots, session: object, ms = 1000, account = `account ${++people}`) {
  const asked: { leave?: () => void; refused?: true } = {}
  void slots.take({ session, account }, ms).then((leave) => {
    if (leave) asked.leave = leave
    else asked.refused = true
  })
  return asked
}
const settle = () => vi.advanceTimersByTimeAsync(0)

describe('ServerSlots', () => {
  it('lets no more than `max` in, and then the longest waiting as each leaves', async () => {
    const slots = new ServerSlots(2)
    const asked = Array.from({ length: 4 }, () => ask(slots, {}))
    await settle()
    expect(asked.map((a) => a.leave !== undefined)).toEqual([true, true, false, false])
    asked[1]?.leave?.()
    await settle()
    expect(asked.map((a) => a.leave !== undefined)).toEqual([true, true, true, false])
    asked[0]?.leave?.()
    await settle()
    expect(asked[3]?.leave).toBeDefined()
  })

  it('gives one session its size at most, and passes over it for the others behind', async () => {
    const slots = new ServerSlots(POOL_SIZE + 1)
    const greedy = {}
    const own = Array.from({ length: POOL_SIZE + 1 }, () => ask(slots, greedy))
    const other = ask(slots, {})
    await settle()
    expect(own.map((a) => a.leave !== undefined)).toEqual([true, true, true, true, false])
    expect(other.leave).toBeDefined()
    // A place that comes free elsewhere is of no use to the session that is full.
    other.leave?.()
    await settle()
    expect(own[POOL_SIZE]?.leave).toBeUndefined()
    own[0]?.leave?.()
    await settle()
    expect(own[POOL_SIZE]?.leave).toBeDefined()
  })

  it('never gives every place to one account, however many sessions it has', async () => {
    const slots = new ServerSlots(8)
    const own = Array.from({ length: 8 }, () => ask(slots, {}, 1000, 'root'))
    const other = ask(slots, {}, 1000, 'app')
    await settle()
    expect(own.filter((a) => a.leave)).toHaveLength(6)
    expect(other.leave).toBeDefined()
    own[0]?.leave?.()
    await settle()
    expect(own.filter((a) => a.leave)).toHaveLength(7)
  })

  it('refuses after the time given, and does not hand the place to who has gone', async () => {
    const slots = new ServerSlots(1)
    const first = ask(slots, {})
    const late = ask(slots, {}, 50)
    const patient = ask(slots, {}, 5000)
    await vi.advanceTimersByTimeAsync(50)
    expect(late.refused).toBe(true)
    first.leave?.()
    await settle()
    expect(patient.leave).toBeDefined()
    // Served in time: its own limit no longer counts.
    await vi.advanceTimersByTimeAsync(6000)
    expect(patient.refused).toBeUndefined()
  })

  it('counts a place given back twice once', async () => {
    const slots = new ServerSlots(1)
    const first = ask(slots, {})
    await settle()
    first.leave?.()
    first.leave?.()
    const next = [ask(slots, {}), ask(slots, {})]
    await settle()
    expect(next.map((a) => a.leave !== undefined)).toEqual([true, false])
  })

  it('is crowded while more connections are open than may be in use', () => {
    const slots = new ServerSlots(2)
    const close = [slots.opened(), slots.opened()]
    expect(slots.crowded).toBe(false)
    close.push(slots.opened())
    expect(slots.crowded).toBe(true)
    close[0]?.()
    close[0]?.()
    expect(slots.crowded).toBe(false)
    slots.opened()
    expect(slots.crowded).toBe(true)
  })
})

describe('slotsFor', () => {
  const config = { dialect: 'mysql' as const, host: 'slots.example', port: 3306, user: 'a', password: 'x' }

  it('is one per server, whoever signs in', () => {
    expect(slotsFor({ ...config, host: 'SLOTS.example', user: 'b' })).toBe(slotsFor(config))
    expect(slotsFor({ ...config, port: 3307 })).not.toBe(slotsFor(config))
    expect(slotsFor({ ...config, dialect: 'postgres' })).not.toBe(slotsFor(config))
  })

  it('takes the limit of the config', () => {
    expect(slotsFor(config).max).toBe(DEFAULT_MAX_IN_USE)
    expect(slotsFor({ ...config, maxInUse: 7 }).max).toBe(7)
  })
})
