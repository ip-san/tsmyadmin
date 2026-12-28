import { describe, expect, it } from 'vitest'
import { withTransport } from './db-transport.ts'

const config = { dialect: 'mysql' as const, host: 'db.internal', port: 3306, user: 'u', password: 'p' }
const none = { tlsHosts: [], tlsCa: undefined, keyRetrieval: 'never' as const }

describe('withTransport', () => {
  it('uses TLS for the servers listed, port included, with the CA when there is one', () => {
    const t = { ...none, tlsHosts: ['db.internal:3306', '*.rds.example'] }
    expect(withTransport(config, t)).toEqual({ ...config, tls: {} })
    expect(withTransport(config, { ...t, tlsCa: 'PEM' })).toEqual({ ...config, tls: { ca: 'PEM' } })
    expect(withTransport({ ...config, host: 'a.rds.example' }, t).tls).toEqual({})
    expect(withTransport({ ...config, port: 3307 }, t).tls).toBeUndefined()
  })

  it.each([
    ['always', 'db.internal', true],
    ['loopback', 'db.internal', false],
    ['loopback', 'localhost', true],
    ['loopback', '127.0.0.1', true],
    ['loopback', '127.8.9.1', true],
    ['loopback', '::1', true],
    ['loopback', '127.0.0.1.example.com', false],
    ['loopback', 'localhost.example.com', false],
    ['never', 'localhost', false],
  ] as const)('key retrieval "%s" to %s: %s', (keyRetrieval, host, allowed) => {
    const out = withTransport({ ...config, host }, { ...none, keyRetrieval })
    expect(out.allowPublicKeyRetrieval).toBe(allowed)
    expect(out.tls).toBeUndefined()
  })

  it('takes nothing about the transport from the config it is given', () => {
    const asked = { ...config, tls: { ca: 'other' }, allowPublicKeyRetrieval: true }
    expect(withTransport(asked, none)).toEqual({ ...config, allowPublicKeyRetrieval: false })
  })
})
