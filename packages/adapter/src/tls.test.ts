import type { PeerCertificate } from 'node:tls'
import { describe, expect, it } from 'vitest'
import { MysqlAdapter } from './mysql/adapter.ts'
import { PostgresAdapter } from './postgres/adapter.ts'
import { mysqlTransport, pgTransport, tlsError } from './tls.ts'

const base = { host: 'db.example', port: 1, user: 'u', password: 'p' }
const my = { ...base, dialect: 'mysql' as const }
const pg = { ...base, dialect: 'postgres' as const }

describe('mysqlTransport', () => {
  it('checks the chain and the host name, against the CA given or the default ones', () => {
    expect(mysqlTransport({ ...my, tls: {} })).toEqual({ ssl: { rejectUnauthorized: true, verifyIdentity: true } })
    expect(mysqlTransport({ ...my, tls: { ca: 'PEM' } })).toEqual({
      ssl: { rejectUnauthorized: true, verifyIdentity: true, ca: 'PEM' },
    })
  })

  it.each(['10.0.0.5', '::1'])('refuses %s before connecting: the driver cannot check a certificate for it', (host) => {
    expect(() => mysqlTransport({ ...my, host, tls: {} })).toThrow(expect.objectContaining({ code: 'DB_TLS_FAILED' }))
    expect(mysqlTransport({ ...my, host })).not.toHaveProperty('ssl')
  })

  it('asks for the public key without TLS only when told to, and never with it', () => {
    expect(mysqlTransport(my)).toEqual({ allowPublicKeyRetrieval: false })
    expect(mysqlTransport({ ...my, allowPublicKeyRetrieval: true })).toEqual({ allowPublicKeyRetrieval: true })
    expect(mysqlTransport({ ...my, tls: {}, allowPublicKeyRetrieval: true })).not.toHaveProperty(
      'allowPublicKeyRetrieval'
    )
  })
})

describe('pgTransport', () => {
  it('leaves the connection as it was without tls', () => {
    expect(pgTransport(pg)).toEqual({})
  })

  it('checks the chain, and the certificate against the host connected to', () => {
    expect(pgTransport({ ...pg, tls: { ca: 'PEM' } }).ssl).toMatchObject({ rejectUnauthorized: true, ca: 'PEM' })
    const ssl = pgTransport({ ...pg, host: '10.0.0.5', tls: {} }).ssl
    expect(ssl).not.toHaveProperty('ca')
    const cert = (subjectaltname: string) => ({ subject: { CN: 'x' }, subjectaltname }) as unknown as PeerCertificate
    // What Node passes as the name when the host is an IP address is not the host: it must not be believed.
    expect(ssl?.checkServerIdentity('localhost', cert('DNS:localhost'))).toBeInstanceOf(Error)
    expect(ssl?.checkServerIdentity('localhost', cert('IP Address:10.0.0.5'))).toBeUndefined()
  })
})

describe('tlsError', () => {
  it.each([
    'HANDSHAKE_SSL_ERROR',
    'HANDSHAKE_NO_SSL_SUPPORT',
    'ERR_TLS_CERT_ALTNAME_INVALID',
    'ERR_SSL_WRONG_VERSION_NUMBER',
    'CERT_HAS_EXPIRED',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'SELF_SIGNED_CERT_IN_CHAIN',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  ])('%s is DB_TLS_FAILED in both dialects, with the reason kept as the detail', (code) => {
    const err = Object.assign(new Error('why'), { code, fatal: true })
    const expected = { code: 'DB_TLS_FAILED', detail: 'why', nativeCode: code }
    expect(new MysqlAdapter(my).toAdapterError(err)).toMatchObject(expected)
    expect(new PostgresAdapter(pg).toAdapterError(err)).toMatchObject(expected)
  })

  it('knows a PostgreSQL server without TLS, which pg reports without a code', () => {
    const e = tlsError(new Error('The server does not support SSL connections'))
    expect(e).toMatchObject({ code: 'DB_TLS_FAILED', nativeCode: undefined })
  })

  it('says TLS is needed when the driver refuses to fetch the public key, without naming driver options', () => {
    const err = Object.assign(new Error('set `allowPublicKeyRetrieval`'), { code: 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED' })
    const e = new MysqlAdapter(my).toAdapterError(err)
    expect(e).toMatchObject({ code: 'DB_TLS_REQUIRED', nativeCode: 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED' })
    expect(`${e.message} ${e.detail}`).not.toContain('allowPublicKeyRetrieval')
    // The operator is told which settings decide it.
    expect(e.detail).toMatch(/TSMYADMIN_DB_TLS_HOSTS.*TSMYADMIN_MYSQL_KEY_RETRIEVAL/)
  })

  it('leaves every other error to the dialect', () => {
    for (const code of ['ECONNREFUSED', 'ER_ACCESS_DENIED_ERROR', '28P01', undefined])
      expect(tlsError(Object.assign(new Error('x'), { code }))).toBeNull()
    expect(tlsError('a string')).toBeNull()
  })
})
