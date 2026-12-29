import type { DatabaseAdapter } from '@tsmyadmin/adapter'

/**
 * A way to stop an import before the adapter knows of its run. The adapter can cancel a run only once its statements
 * are being sent; while the file is still being read (its statements counted), a cancel by id found nothing. The
 * import is `reading` until it hands its statements over, and whoever comes first decides: a stop before the
 * hand-over means nothing runs, a hand-over before the stop leaves the cancel to the adapter.
 */
export class EarlyStop {
  private state: 'reading' | 'stopped' | 'running' = 'reading'

  /** Asks the import not to run. False once its statements are running: the adapter cancels those. */
  stop(): boolean {
    if (this.state === 'running') return false
    this.state = 'stopped'
    return true
  }

  /** Called as the statements go to the adapter. False when the import was stopped: nothing may run. */
  handOver(): boolean {
    if (this.state === 'stopped') return false
    this.state = 'running'
    return true
  }
}

/**
 * The imports being read, by the adapter of their session and their query id. A session has one adapter for as long
 * as it lives, so an id only ever reaches the imports of the session that asks.
 */
const reading = new WeakMap<DatabaseAdapter, Map<string, EarlyStop>>()

/** Makes an import stoppable by its query id until `forget` is called. */
export function trackImport(adapter: DatabaseAdapter, queryId: string): { early: EarlyStop; forget: () => void } {
  const early = new EarlyStop()
  const own = reading.get(adapter) ?? new Map<string, EarlyStop>()
  reading.set(adapter, own)
  own.set(queryId, early)
  return {
    early,
    forget: () => {
      // A later import may have taken the id: only its own entry goes.
      if (own.get(queryId) === early) own.delete(queryId)
    },
  }
}

/** Stops the import with this id if it is still being read. False when there is none, or when it is running. */
export function stopImportEarly(adapter: DatabaseAdapter, queryId: string): boolean {
  return reading.get(adapter)?.get(queryId)?.stop() ?? false
}
