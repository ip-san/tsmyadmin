import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { rootCertificates } from 'node:tls'
import { afterAll, describe, expect, it } from 'vitest'
import { loadConfig } from './config.ts'

const prod = { NODE_ENV: 'production', SESSION_SECRET: 'x'.repeat(32) }
const hosts = { TSMYADMIN_DB_TLS_HOSTS: 'db.internal:5432' }
const dir = mkdtempSync(path.join(tmpdir(), 'tsmy-ca-'))
afterAll(() => rmSync(dir, { recursive: true }))
const [one = '', two = ''] = rootCertificates
const file = (name: string, text: string) => {
  const p = path.join(dir, name)
  writeFileSync(p, text)
  return p
}

describe('TLS to the database servers', () => {
  it('is off by default; MySQL key retrieval is then open in development and loopback-only in production', () => {
    expect(loadConfig({}).dbTransport).toEqual({ tlsHosts: [], tlsCa: undefined, keyRetrieval: 'always' })
    expect(loadConfig(prod).dbTransport.keyRetrieval).toBe('loopback')
    for (const env of [{}, prod]) {
      expect(loadConfig({ ...env, TSMYADMIN_MYSQL_KEY_RETRIEVAL: '1' }).dbTransport.keyRetrieval).toBe('always')
      expect(loadConfig({ ...env, TSMYADMIN_MYSQL_KEY_RETRIEVAL: '0' }).dbTransport.keyRetrieval).toBe('never')
    }
  })

  it('reads the hosts like the allowlist, and refuses an entry that could never match', () => {
    expect(loadConfig({ TSMYADMIN_DB_TLS_HOSTS: ' a:1 , *.b ' }).dbTransport.tlsHosts).toEqual(['a:1', '*.b'])
    expect(() => loadConfig({ TSMYADMIN_DB_TLS_HOSTS: 'db:abc' })).toThrow(
      /^Invalid environment: TSMYADMIN_DB_TLS_HOSTS: invalid entry db:abc/
    )
  })

  it('takes the CA as a file or as the text itself, every certificate and nothing else', () => {
    const pem = `${one}\n-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n${two}\n`
    const expected = `${one}\n${two}`
    for (const TSMYADMIN_DB_TLS_CA of [pem, file('ca.pem', pem)])
      expect(loadConfig({ ...hosts, TSMYADMIN_DB_TLS_CA }).dbTransport.tlsCa).toBe(expected)
  })

  it('stops the start on a CA that is missing, is not one, or would not be used', () => {
    const load =
      (ca: string, env: object = hosts) =>
      () =>
        loadConfig({ ...env, TSMYADMIN_DB_TLS_CA: ca })
    expect(load(path.join(dir, 'nope.pem'))).toThrow(/TSMYADMIN_DB_TLS_CA: cannot read /)
    const broken = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----'
    for (const bad of [file('empty.pem', ''), file('text.pem', 'hello'), broken])
      expect(load(bad)).toThrow(/TSMYADMIN_DB_TLS_CA: not a PEM file/)
    expect(load(one, {})).toThrow(/TSMYADMIN_DB_TLS_CA needs TSMYADMIN_DB_TLS_HOSTS/)
  })
})
