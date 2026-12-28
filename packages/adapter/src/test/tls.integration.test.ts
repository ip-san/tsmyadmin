import { describe, expect, it } from 'vitest'
import { createAdapter } from '../index.ts'
import type { ConnectionConfig } from '../types.ts'

/**
 * With `tls`, a server that cannot prove who it is must be refused by the real drivers, never reached in the clear.
 * The test servers cannot: MySQL makes itself a certificate nobody signed, and PostgreSQL (and MariaDB 10.11) has no
 * TLS at all.
 */
const targets = [
  {
    dialect: 'mysql' as const,
    env: process.env.TEST_MYSQL_URL,
    fallback: 'mysql://tsmyadmin:tsmyadmin@127.0.0.1:13306',
  },
  {
    dialect: 'postgres' as const,
    env: process.env.TEST_PG_URL,
    fallback: 'postgres://tsmyadmin:tsmyadmin@127.0.0.1:15433',
  },
].filter((t) => !process.env.TEST_DIALECTS || process.env.TEST_DIALECTS.split(',').includes(t.dialect))

describe.each(targets)('TLS to a server that cannot prove who it is ($dialect)', ({ dialect, env, fallback }) => {
  it('is refused', async () => {
    const url = new URL(env ?? fallback)
    const config: ConnectionConfig = {
      dialect,
      // By name: a MySQL server given by address is refused before its certificate is seen.
      host: url.hostname === '127.0.0.1' ? 'localhost' : url.hostname,
      port: Number(url.port),
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
      database: 'tsmyadmin_test',
      tls: {},
    }
    const adapter = createAdapter(config)
    try {
      await expect(adapter.ping()).rejects.toMatchObject({
        code: 'DB_TLS_FAILED',
        detail: expect.not.stringContaining('IP address'),
      })
    } finally {
      await adapter.close()
    }
  })
})
