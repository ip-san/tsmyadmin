/**
 * Long work on this process's one thread, done in slices: between two of them the other requests get their turn. What
 * is sliced is written as a generator (`null` where it has nothing to hand over yet, so that a stretch without a
 * result can be cut as well) and knows nothing of time.
 */

/** How long a slice may hold the process before the others are let in. */
const SLICE_MS = 20

function pacer(): () => Promise<void> | null {
  let since = performance.now()
  return () => {
    if (performance.now() - since < SLICE_MS) return null
    return new Promise((resolve) => {
      setImmediate(() => {
        since = performance.now()
        resolve()
      })
    })
  }
}

/** The items of `steps`, with a pause whenever a slice is over. */
export async function* paced<T>(steps: Iterable<T | null>): AsyncGenerator<T> {
  const pause = pacer()
  for (const step of steps) {
    const wait = pause()
    if (wait) await wait
    if (step !== null) yield step
  }
}

/** Runs `steps` to its end, with a pause whenever a slice is over: what it returns. */
export async function pacedResult<R>(steps: Generator<null, R>): Promise<R> {
  const pause = pacer()
  let step = steps.next()
  while (!step.done) {
    const wait = pause()
    if (wait) await wait
    step = steps.next()
  }
  return step.value
}
