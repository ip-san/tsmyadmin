import type { ConnectionConfig } from './types.ts'

/** Connections one session's pool may have (one pool per session on MySQL, per session and database on PostgreSQL). */
export const POOL_SIZE = 4
/** Connections in use at once on one server, all sessions of this process together (ConnectionConfig.maxInUse). */
export const DEFAULT_MAX_IN_USE = 40

interface Waiter {
  pool: object
  grant: () => void
}

/**
 * The connections of every session of this process to one database server. Each session has a pool of its own, so
 * without this a hundred people browsing are a few hundred connections: the server's limit (151 on MySQL, 100 on
 * PostgreSQL by default) is reached, half of their requests fail, and so do those of the applications the server is
 * there for. Here the surplus waits its turn, which for a page of rows is a few milliseconds.
 *
 * - A place is taken before the pool is asked. A pool with its POOL_SIZE in use gets no more places, so one session's
 *   long statements never hold a place that somebody else could use.
 * - An idle connection is kept only while the server has no more than `max` open in all (`crowded`), so at most twice
 *   `max` are ever open.
 *
 * The connection that cancels a statement is opened apart from the pools and takes no place.
 */
export class ServerSlots {
  private inUse = 0
  private open = 0
  private readonly byPool = new WeakMap<object, number>()
  private readonly waiting: Waiter[] = []

  constructor(readonly max: number) {}

  /** A place for a connection of `pool`; null when none came free within `ms`. Giving it back twice is harmless. */
  async take(pool: object, ms: number): Promise<(() => void) | null> {
    if (!this.free(pool)) {
      const granted = await new Promise<boolean>((resolve) => {
        const waiter: Waiter = {
          pool,
          grant: () => {
            clearTimeout(timer)
            resolve(true)
          },
        }
        const timer = setTimeout(() => {
          this.waiting.splice(this.waiting.indexOf(waiter), 1)
          resolve(false)
        }, ms)
        this.waiting.push(waiter)
      })
      if (!granted) return null
    } else this.count(pool, 1)
    let held = true
    return () => {
      if (!held) return
      held = false
      this.count(pool, -1)
      this.serve()
    }
  }

  /** A connection was opened; call what it returns when it closes. */
  opened(): () => void {
    this.open++
    let counted = true
    return () => {
      if (counted) this.open--
      counted = false
    }
  }

  /** More are open than may be in use: one that is done is better closed than kept for its session's next request. */
  get crowded(): boolean {
    return this.open > this.max
  }

  private free(pool: object): boolean {
    return this.inUse < this.max && (this.byPool.get(pool) ?? 0) < POOL_SIZE
  }

  private count(pool: object, by: 1 | -1): void {
    this.inUse += by
    this.byPool.set(pool, (this.byPool.get(pool) ?? 0) + by)
  }

  /** The longest waiting first, passing over the pools that already have all they may. */
  private serve(): void {
    const next = this.waiting.findIndex((w) => this.free(w.pool))
    if (next === -1) return
    const [waiter] = this.waiting.splice(next, 1)
    if (!waiter) return
    this.count(waiter.pool, 1)
    waiter.grant()
  }
}

const servers = new Map<string, ServerSlots>()

/** The one `ServerSlots` of the server this config connects to. */
export function slotsFor(config: ConnectionConfig): ServerSlots {
  const max = config.maxInUse ?? DEFAULT_MAX_IN_USE
  const key = `${config.dialect} ${config.host.toLowerCase()}:${config.port} ${max}`
  const known = servers.get(key)
  if (known) return known
  const slots = new ServerSlots(max)
  servers.set(key, slots)
  return slots
}
