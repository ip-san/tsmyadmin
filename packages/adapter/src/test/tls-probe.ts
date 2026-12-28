import { createAdapter } from '../index.ts'
import type { ConnectionConfig } from '../types.ts'

/** One login attempt: the code it was refused with. Run directly (`bun tls-probe.ts '<config>'`), it prints the code. */
export async function probe(config: ConnectionConfig): Promise<string> {
  const adapter = createAdapter(config)
  try {
    await adapter.ping()
    return 'connected'
  } catch (err) {
    return String((err as { code?: unknown }).code)
  } finally {
    await adapter.close()
  }
}

const asked = process.argv[2]
if (process.argv[1]?.endsWith('tls-probe.ts') && asked) {
  process.stdout.write(await probe(JSON.parse(asked)))
  process.exit(0)
}
