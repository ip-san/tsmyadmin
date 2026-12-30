import { isIP } from 'node:net'
import tls from 'node:tls'
import { AdapterError, type ConnectionConfig } from './types.ts'

/**
 * How the drivers connect when the config asks for TLS: the certificate must chain to a trusted CA **and** name the
 * host connected to. There is no "encrypt but do not check" mode: it would look safe and still let anyone on the
 * network path answer in the server's place. A server that offers no TLS is refused by both drivers, not retried
 * in the clear.
 */
export function mysqlTransport(config: ConnectionConfig) {
  if (config.tls) {
    // mysql2 gives the runtime no name to check for an IP address, and takes no check of ours. Node 22 and 24 then
    // compare the certificate with "localhost" and would send the password to whoever holds one for that name.
    if (isIP(config.host) !== 0) {
      throw new AdapterError(
        'DB_TLS_FAILED',
        'No trusted TLS connection to the database server could be made',
        'A MySQL server must be reached by host name, not IP address, for its certificate to be checked'
      )
    }
    const { ca } = config.tls
    return { ssl: { rejectUnauthorized: true, verifyIdentity: true, ...(ca ? { ca } : {}) } }
  }
  // Without TLS, `caching_sha2_password` (the MySQL 8 default) encrypts the password with a public key it asks the
  // server for, and someone on the network path could answer with their own.
  return { allowPublicKeyRetrieval: config.allowPublicKeyRetrieval === true }
}

export function pgTransport(config: ConnectionConfig) {
  if (!config.tls) return {}
  const { ca } = config.tls
  return {
    ssl: {
      rejectUnauthorized: true,
      ...(ca ? { ca } : {}),
      // pg names the server to Node only when the host is not an IP address; without a name the check would run
      // against "localhost".
      checkServerIdentity: (_name: string, cert: tls.PeerCertificate) => tls.checkServerIdentity(config.host, cert),
    },
  }
}

const TLS_CODES =
  /^(HANDSHAKE_SSL_ERROR|HANDSHAKE_NO_SSL_SUPPORT|ERR_TLS_.*|ERR_SSL_.*|CERT_.*|.*_CERT|.*_CERT_IN_CHAIN)$/
const TLS_VERIFY_CODES = new Set(['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'])
/** What `pg` says, without a code, when the server answers that it has no TLS. */
const PG_NO_TLS = 'The server does not support SSL connections'

/** A driver error that is about TLS, as an AdapterError; null for any other. */
export function tlsError(err: unknown): AdapterError | null {
  // A rejection may carry nothing at all (`throw null`): read as an error with no fields.
  const e = (err ?? {}) as { code?: unknown; message?: unknown }
  const code = typeof e.code === 'string' ? e.code : ''
  const message = typeof e.message === 'string' ? e.message : String(err)
  if (code === 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED') {
    return new AdapterError(
      'DB_TLS_REQUIRED',
      'This account signs in with a password that must not travel without TLS',
      'See TSMYADMIN_DB_TLS_HOSTS and TSMYADMIN_MYSQL_KEY_RETRIEVAL in docs/deployment.md',
      { nativeCode: code }
    )
  }
  if (TLS_CODES.test(code) || TLS_VERIFY_CODES.has(code) || message === PG_NO_TLS) {
    return new AdapterError(
      'DB_TLS_FAILED',
      'No trusted TLS connection to the database server could be made',
      message,
      code === '' ? {} : { nativeCode: code }
    )
  }
  return null
}
