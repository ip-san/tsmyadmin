/** How long after it started a read may still be joined: requests of one screen, sent together, arrive within this. */
const JOIN_MS = 100

/**
 * One read for callers that ask the same thing at the same time. Opening a table asks for its rows and for its structure
 * together, and both need the structure: without this the catalog is read twice, on two connections.
 *
 * Not a cache: a read is joined only while it runs, and only just after it started, since one held up by a lock may have
 * looked at the catalog long ago. `forget` is for a statement that may have changed what is being read: whoever asks
 * after it reads anew. The value is shared, so callers must not change it.
 */
export class SharedReads<T> {
  private readonly running = new Map<string, { startedAt: number; result: Promise<T> }>()

  read(key: string, start: () => Promise<T>): Promise<T> {
    const known = this.running.get(key)
    if (known && performance.now() - known.startedAt < JOIN_MS) return known.result
    const entry = { startedAt: performance.now(), result: start() }
    this.running.set(key, entry)
    const done = () => {
      if (this.running.get(key) === entry) this.running.delete(key)
    }
    entry.result.then(done, done)
    return entry.result
  }

  forget(): void {
    this.running.clear()
  }
}
