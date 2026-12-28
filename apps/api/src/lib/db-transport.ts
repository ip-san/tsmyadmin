import type { ConnectionConfig } from '@tsmyadmin/adapter'
import { isHostAllowed } from './allowlist.ts'

/** How connections to database servers are protected; decided by the operator, never by the login form. */
export interface DbTransport {
  /** Servers reached only over verified TLS (TSMYADMIN_DB_TLS_HOSTS), in the allowlist's syntax. */
  tlsHosts: string[]
  /** PEM of the CAs those servers' certificates may come from; undefined: the runtime's own list. */
  tlsCa: string | undefined
  /** MySQL without TLS: may the server's public key be asked for over the open connection? */
  keyRetrieval: 'always' | 'loopback' | 'never'
}

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|::1)$/

/**
 * The connection config with the operator's policy applied. It runs each time an adapter is made, so a stored session
 * follows the policy of the running process, not the one it was created under.
 */
export function withTransport(config: ConnectionConfig, transport: DbTransport): ConnectionConfig {
  const { tls: _tls, allowPublicKeyRetrieval: _retrieval, ...rest } = config
  if (isHostAllowed(config.host, config.port, transport.tlsHosts)) {
    return { ...rest, tls: transport.tlsCa === undefined ? {} : { ca: transport.tlsCa } }
  }
  const allowed =
    transport.keyRetrieval === 'always' || (transport.keyRetrieval === 'loopback' && LOOPBACK.test(config.host))
  return { ...rest, allowPublicKeyRetrieval: allowed }
}
