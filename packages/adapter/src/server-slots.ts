import type { ConnectionConfig } from './types.ts'

/** Connections one session's pool may have (one pool per session on MySQL, per session and database on PostgreSQL). */
export const POOL_SIZE = 4
/** Connections in use at once on one server, all sessions of this process together (ConnectionConfig.maxInUse). */
export const DEFAULT_MAX_IN_USE = 40

/** Who a place is for. */
export interface SlotOwner {
  /** The session (its adapter): POOL_SIZE places at most, over all the databases it has pools for. */
  session: object
  /** The database account: never every place, however many sessions or databases it has open. */
  account: string
}

interface Waiter {
  owner: SlotOwner
  grant: () => void
}

/**
 * The connections of every session of this process to one database server. Each session has a pool of its own, so
 * without this a hundred people browsing are a few hundred connections: the server's limit (151 on MySQL, 100 on
 * PostgreSQL by default) is reached, half of their requests fail, and so do those of the applications the server is
 * there for. Here the surplus waits its turn, which for a page of rows is a few milliseconds.
 *
 * - A place is taken before the pool is asked. A session with POOL_SIZE in use gets no more, and an account no more
 *   than three quarters of all: long statements of one leave places for the others.
 * - An idle connection is kept only while the server has no more than `max` open in all (`crowded`), so at most twice
 *   `max` are ever open.
 *
 * The connection that cancels a statement is opened apart from the pools and takes no place.
 */
export class ServerSlots {
  private inUse = 0
  private open = 0
  private readonly bySession = new WeakMap<object, number>()
  private readonly byAccount = new Map<string, number>()
  private readonly perAccount: number
  private readonly waiting: Waiter[] = []

  constructor(readonly max: number) {
    this.perAccount = Math.max(1, Math.floor(max * 0.75))
  }

  /** A place for a connection of `owner`; null when none came free within `ms`. Giving it back twice is harmless. */
  async take(owner: SlotOwner, ms: number): Promise<(() => void) | null> {
    if (!this.free(owner)) {
      const granted = await new Promise<boolean>((resolve) => {
        const waiter: Waiter = {
          owner,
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
    } else this.count(owner, 1)
    let held = true
    return () => {
      if (!held) return
      held = false
      this.count(owner, -1)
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

  private free({ session, account }: SlotOwner): boolean {
    return (
      this.inUse < this.max &&
      (this.bySession.get(session) ?? 0) < POOL_SIZE &&
      (this.byAccount.get(account) ?? 0) < this.perAccount
    )
  }

  private count({ session, account }: SlotOwner, by: 1 | -1): void {
    this.inUse += by
    this.bySession.set(session, (this.bySession.get(session) ?? 0) + by)
    const held = (this.byAccount.get(account) ?? 0) + by
    if (held === 0) this.byAccount.delete(account)
    else this.byAccount.set(account, held)
  }

  /** The longest waiting first, passing over those who already have all they may. */
  private serve(): void {
    const next = this.waiting.findIndex((w) => this.free(w.owner))
    if (next === -1) return
    const [waiter] = this.waiting.splice(next, 1)
    if (!waiter) return
    this.count(waiter.owner, 1)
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
