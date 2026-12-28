import { existsSync } from 'node:fs'
import path from 'node:path'
import { getConnInfo, serveStatic } from '@hono/bun'
import { createAdapter } from '@tsmyadmin/adapter'
import { compress } from 'hono/compress'
import { createApp } from './app.ts'
import { ConfigError, loadConfig } from './config.ts'
import { entriesWithoutPort } from './lib/allowlist.ts'
import { auditedAdapterFactory } from './lib/audit.ts'
import { withTransport } from './lib/db-transport.ts'
import { createDockerDiscovery, dockerSocketGet } from './lib/docker-discovery.ts'
import { createLogger } from './lib/logging.ts'
import { refuseNullPath } from './lib/null-path.ts'
import { RedisSessionStore } from './session/redis-store.ts'
import { SqliteSessionStore } from './session/sqlite-store.ts'
import { MemorySessionStore, type SessionStore } from './session/store.ts'

export type { AppType } from './app.ts'

let config: ReturnType<typeof loadConfig>
try {
  config = loadConfig(process.env)
} catch (err) {
  console.error(err instanceof ConfigError ? err.message : err)
  process.exit(1)
}
const logger = createLogger(config.logFormat)
// A rejection nobody handles ends a Bun process. One stray background failure must not take every user's session
// (and the imports running for them) down with it, so it is logged as an error. An uncaught exception is left to
// end the process, as before.
process.on('unhandledRejection', (reason) => {
  logger.log('error', 'process.unhandled_rejection', {
    error: reason instanceof Error ? (reason.stack ?? reason.message) : String(reason),
  })
})
if (!process.env.SESSION_SECRET)
  logger.log('warn', 'config.dev_secret', { hint: 'SESSION_SECRET not set; using a development secret' })
if (config.isProd && !config.cookieSecure)
  logger.log('warn', 'config.cookie_insecure', {
    hint: 'COOKIE_SECURE=0: the session cookie travels over plain HTTP; only for networks that never see TLS',
  })
if (config.isProd && config.dbTransport.keyRetrieval === 'always')
  logger.log('warn', 'config.mysql_key_retrieval', {
    hint: 'TSMYADMIN_MYSQL_KEY_RETRIEVAL=1: MySQL passwords can be read by anyone able to alter traffic to the server; prefer TSMYADMIN_DB_TLS_HOSTS',
  })
const anyPort = entriesWithoutPort(config.allowedHosts)
if (config.isProd && anyPort.length > 0)
  logger.log('warn', 'config.allowlist_without_port', {
    entries: anyPort,
    hint: 'TSMYADMIN_ALLOWED_HOSTS entries without :port allow every port on that host (see docs/security.md)',
  })

// Every adapter a session ever sees goes through this factory, so auditing cannot be bypassed.
const adapterFactory = auditedAdapterFactory(
  (c) => createAdapter({ ...withTransport(c, config.dbTransport), maxInUse: config.dbMaxActive }),
  logger
)
function openSqliteStore(): SqliteSessionStore {
  try {
    const sqlite = new SqliteSessionStore({
      path: config.sessionDbPath,
      secret: config.sessionSecret,
      ttlMs: config.sessionTtlMs,
      maxPerIdentity: config.sessionMaxPerIdentity,
      adapterFactory,
    })
    if (sqlite.secretRotated) logger.log('warn', 'session_store.reset', { reason: 'secret_changed' })
    return sqlite
  } catch (err) {
    // An unwritable SESSION_DB_PATH is the most common first-run failure in containers (bind mount owned by
    // root): report it as a structured log line instead of a raw stack trace and exit like a config error.
    logger.log('error', 'session_store.open_failed', {
      path: config.sessionDbPath,
      error: err instanceof Error ? err.message : String(err),
      hint: 'SESSION_DB_PATH must be writable by the process user (uid 1000 in the container image)',
    })
    process.exit(1)
  }
}

/**
 * Redis connection errors, at most one line a minute. ioredis retries about twice a second while Redis is down,
 * and one structured line per retry would bury everything else; without any listener at all it would be a raw
 * stack trace per retry instead.
 */
let lastRedisErrorAt = 0
function reportRedisError(error: Error): void {
  const now = Date.now()
  if (now - lastRedisErrorAt < 60_000) return
  lastRedisErrorAt = now
  logger.log('error', 'session_store.unreachable', {
    error: error.message,
    hint: 'REDIS_URL must point at a reachable Redis; /readyz stays down until it is',
  })
}

function openRedisStore(url: string): RedisSessionStore {
  const redis = new RedisSessionStore({
    url,
    secret: config.sessionSecret,
    ttlMs: config.sessionTtlMs,
    maxPerIdentity: config.sessionMaxPerIdentity,
    adapterFactory,
    onError: (error) => reportRedisError(error),
  })
  // The client reconnects on its own, so a Redis that is down at boot is not fatal: /readyz reports it until
  // it comes back. Logged once so the cause is visible rather than showing up only as failed logins.
  void redis.ping().catch((err: unknown) => {
    logger.log('error', 'session_store.unreachable', {
      error: err instanceof Error ? err.message : String(err),
      hint: 'REDIS_URL must point at a reachable Redis; /readyz stays down until it is',
    })
  })
  return redis
}

const store: SessionStore =
  config.sessionStore === 'sqlite'
    ? openSqliteStore()
    : config.sessionStore === 'redis'
      ? openRedisStore(config.redisUrl ?? '')
      : new MemorySessionStore({
          ttlMs: config.sessionTtlMs,
          maxPerIdentity: config.sessionMaxPerIdentity,
          adapterFactory,
        })

// Development only (refused in production by loadConfig): the database containers of the local Docker daemon.
const discovery = config.dockerDiscovery
  ? createDockerDiscovery({
      get: dockerSocketGet(config.dockerDiscovery.socketPath),
      // From inside a container, the host's published ports are reached through the host gateway.
      connectHost:
        config.dockerDiscovery.connectHost ?? (existsSync('/.dockerenv') ? 'host.docker.internal' : '127.0.0.1'),
      withLogin: config.dockerDiscovery.login,
      logger,
    })
  : null

const app = createApp(config, {
  store,
  logger,
  ...(discovery ? { discover: discovery.list, diagnose: discovery.diagnosis } : {}),
  ...(discovery && config.dockerDiscovery?.login ? { dockerLogin: discovery.login } : {}),
  remoteAddress: (c) => {
    try {
      return getConnInfo(c).remote.address
    } catch {
      return undefined
    }
  },
})

// @hono/bun serveStatic resolves paths relative to the process cwd (it prefixes "./"), so keep this relative.
const webDist = config.webDist ?? path.relative(process.cwd(), path.resolve(import.meta.dir, '../../web/dist'))
if (existsSync(webDist)) {
  // gzip for the SPA (the brotli budget in CI never reached a browser); API responses stay uncompressed so the
  // NDJSON statement stream is delivered per statement, not per compression window.
  const gzip = compress({ encoding: 'gzip' })
  app.use('*', (c, next) => (c.req.path.startsWith('/api/') ? next() : gzip(c, next)))
  // Hashed assets never change: a year of caching; everything else the SPA serves (index.html, theme-init.js) is
  // revalidated on every load so a deploy is picked up.
  app.use('*', async (c, next) => {
    await next()
    if (!c.res.ok || c.req.path.startsWith('/api/')) return
    c.header('Cache-Control', c.req.path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache')
  })
  app.use('*', refuseNullPath)
  app.use('*', serveStatic({ root: webDist }))
  // A missing asset is an error (a stale index.html after a deploy), not a page to fall back to.
  app.get('/assets/*', (c) => c.text('Not found', 404))
  app.get('*', serveStatic({ path: path.join(webDist, 'index.html') }))
} else {
  logger.log('warn', 'web.dist_missing', { webDist })
}

// Bun closes a request idle for 10 s by default (no bytes either way): a slow GET or a stream waiting on a long
// statement would die before the app's own timeouts. 255 s is Bun's maximum; the NDJSON streams also send a
// heartbeat while a statement runs, so a statement may take longer than that.
const server = Bun.serve({ port: config.port, fetch: app.fetch, idleTimeout: 255 })

/**
 * Graceful shutdown: stop accepting connections, let in-flight requests (long SQL, exports, imports) finish
 * within SHUTDOWN_TIMEOUT_SECONDS, then close every session's database pools. A second signal or the deadline
 * forces exit. `/readyz` keeps answering 200 until the listener closes, so drain the load balancer first.
 */
let stopping = false
let stoppedAt = 0
const shutdown = async (signal: string) => {
  if (stopping) {
    // Supervisors that signal the whole process group deliver the same signal twice within milliseconds; only a
    // deliberate second signal (a second Ctrl+C) forces the exit.
    if (Date.now() - stoppedAt < 1000) return
    logger.log('warn', 'shutdown.forced', { signal })
    process.exit(1)
  }
  stopping = true
  stoppedAt = Date.now()
  logger.log('info', 'shutdown.begin', { signal, timeoutMs: config.shutdownTimeoutMs })
  const deadline = setTimeout(() => {
    logger.log('warn', 'shutdown.timeout', { pendingRequests: server.pendingRequests })
    process.exit(1)
  }, config.shutdownTimeoutMs)
  await server.stop() // resolves once active requests have completed
  await store.closeAll()
  clearTimeout(deadline)
  logger.log('info', 'shutdown.done', {})
  process.exit(0)
}
process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))

logger.log('info', 'startup', {
  port: config.port,
  dockerDiscovery: config.dockerDiscovery !== null,
  env: config.isProd ? 'production' : 'development',
  allowedHosts: config.allowedHosts,
  sessionStore: config.sessionStore,
  sessionTtlMinutes: config.sessionTtlMs / 60_000,
})
