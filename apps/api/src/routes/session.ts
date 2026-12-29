/**
 * Login and logout (`POST` / `DELETE /session`), the state of the current session, and the per-account saved queries
 * and export templates.
 */
import { createHash } from 'node:crypto'
import { AdapterError } from '@tsmyadmin/adapter'
import type { ExportTemplate, SavedQuery, ServerPreset } from '@tsmyadmin/shared'
import {
  ExportTemplateBodySchema,
  exportTemplateKey,
  LoginRequestSchema,
  SavedQueryIdSchema,
  SaveExportTemplateRequestSchema,
  SaveQueryRequestSchema,
} from '@tsmyadmin/shared'
import { type Context, Hono } from 'hono'
import { deleteCookie, getSignedCookie, setSignedCookie } from 'hono/cookie'
import { z } from 'zod'
import { isHostAllowed, normaliseHost, presetEntry } from '../lib/allowlist.ts'
import type { DockerLogin } from '../lib/docker-discovery.ts'
import { apiError, errorResponse } from '../lib/errors.ts'
import type { Logger } from '../lib/logging.ts'
import { loginHint } from '../lib/login-hints.ts'
import type { RateLimiter } from '../lib/rate-limit.ts'
import { safeJson } from '../lib/saved-items.ts'
import { isStoreUnavailable } from '../lib/store-errors.ts'
import { validate } from '../lib/validate.ts'
import {
  type AppEnv,
  requireSession,
  SESSION_COOKIE,
  type SessionConfig,
  sessionCookieOptions,
} from '../session/middleware.ts'
import type { SavedItem } from '../session/store.ts'
import { type Session, sessionInfo } from '../session/store.ts'
import {
  checkLoginFactor,
  loginChallenge,
  requireEnrollable,
  type SecondFactorDeps,
  secondFactorState,
} from './second-factor.ts'

export interface SessionRouteDeps {
  allowedHosts: readonly string[]
  /**
   * Say why a login failed (development only): the server's wording names the address this process connects from,
   * which production keeps to itself. See lib/login-hints.ts.
   */
  loginHints?: boolean
  /** Containers found running (development); allowed on exactly their published host:port, looked up only when the list above says no. */
  discovered?: () => Promise<readonly { host: string; port: number }[]>
  /**
   * The login a discovered container was started with, for a sign-in that names it (TSMYADMIN_DOCKER_LOGIN); null
   * when there is none. Returns the preset too: the address and account come from here, never from the request.
   */
  dockerLogin?: (name: string) => Promise<{ preset: ServerPreset; login: DockerLogin } | null>
  /** Per ip|user window (reset on success). */
  loginLimiter: RateLimiter
  /** Coarser per-IP window of *failed* attempts so rotating the user name cannot bypass the limit. */
  ipLimiter: RateLimiter
  /** Client IP resolver shared with the access log. */
  ip: (c: Context) => string
  /**
   * Whether the request reached us over TLS (directly, or via a proxy's X-Forwarded-Proto when trusted), or from
   * loopback. A `Secure` cookie issued over plain HTTP is dropped by the browser: the login is refused instead.
   */
  secureTransport: (c: Context) => boolean
  /** Clock, so a test can place a one-time code in a known 30-second step. */
  now: () => number
  logger: Logger
  secondFactor: SecondFactorDeps
}

/** Log-safe session reference: a truncated hash, so logs plus the signing secret cannot forge a cookie. */
function sessionTag(id: string): string {
  return createHash('sha256').update(id).digest('hex').slice(0, 16)
}

/** Session response: identity plus the namespace usable for server-level SQL/DDL (SessionState). */
async function sessionState(cfg: SessionConfig, session: Session, savedQueries: 'server' | 'browser') {
  return {
    ...sessionInfo(session),
    serverDatabase: session.adapter.serverNamespace.database,
    savedQueries,
    secondFactor: await secondFactorState(cfg, session),
    ttlSeconds: Math.floor(cfg.ttlMs / 1000),
    imageHosts: cfg.imageHosts ?? [],
  }
}

const HOST_ACL_CODES = new Set(['ER_HOST_NOT_PRIVILEGED', 'ER_HOST_IS_BLOCKED'])

type LoginRequest = z.infer<typeof LoginRequestSchema>
type LoginTarget = Omit<LoginRequest, 'code' | 'passkey' | 'dockerPreset'>

/** Where to log in and as whom: as requested, or a named container's own login; null when none is held for it. */
async function loginTarget(
  requested: LoginTarget,
  dockerPreset: string | undefined,
  deps: Pick<SessionRouteDeps, 'dockerLogin'>
): Promise<LoginTarget | null> {
  if (dockerPreset === undefined) return requested
  // The container's own login, for the container's own address: nothing of the request's host, port, user
  // or password is used, so this cannot be pointed at another server.
  const found = await deps.dockerLogin?.(dockerPreset)
  if (!found) return null
  const { preset, login } = found
  return {
    ...requested,
    dialect: preset.dialect,
    host: preset.host,
    port: preset.port,
    user: login.user,
    password: login.password,
    ...(requested.database || !preset.database ? {} : { database: preset.database }),
  }
}

/** Logs why the server could not be logged in to, and answers with no more than a caller who is not signed in may know. */
function loginFailure(
  c: Context,
  err: unknown,
  config: LoginTarget,
  audit: Record<string, unknown>,
  deps: Pick<SessionRouteDeps, 'logger' | 'loginHints'>
) {
  const tlsFailure =
    err instanceof AdapterError && (err.code === 'DB_TLS_FAILED' || err.code === 'DB_TLS_REQUIRED') ? err : null
  deps.logger.log('warn', 'login.failed', {
    ...audit,
    ...(tlsFailure ? { code: tlsFailure.code, reason: tlsFailure.detail } : {}),
  })
  // What the certificate says is for the operator's log, not for a caller who has not signed in.
  if (tlsFailure) return c.json(apiError(tlsFailure.code, tlsFailure.message), 502)
  // The server's own wording ("Access denied for user 'u'@'<api host address>'") would hand an
  // unauthenticated caller the API's egress address; the code says everything the user needs.
  // A development deployment says what went wrong and how to fix it (the address is the developer's own).
  const hint = deps.loginHints && err instanceof AdapterError ? loginHint(err, config) : null
  if (err instanceof AdapterError && err.code === 'AUTH_FAILED') {
    return c.json({ ...apiError('AUTH_FAILED', 'Authentication failed'), ...hint }, 401)
  }
  // MySQL host ACL errors ("Host '<api address>' is not allowed / blocked") name the API's own address.
  if (err instanceof AdapterError && HOST_ACL_CODES.has(err.nativeCode ?? '')) {
    return c.json({ ...apiError('CONNECTION_FAILED', 'The server refused connections from this host'), ...hint }, 502)
  }
  if (hint && err instanceof AdapterError && err.code === 'CONNECTION_FAILED') {
    return c.json({ ...apiError('CONNECTION_FAILED', 'Cannot connect to the database server'), ...hint }, 502)
  }
  return errorResponse(c, err, deps.logger)
}

/** Whether the address may be logged in to: on the list, or a container found running. */
async function hostAllowed(
  { host, port }: Pick<LoginTarget, 'host' | 'port'>,
  deps: Pick<SessionRouteDeps, 'allowedHosts' | 'discovered'>
): Promise<boolean> {
  if (isHostAllowed(host, port, deps.allowedHosts)) return true
  return deps.discovered !== undefined && isHostAllowed(host, port, (await deps.discovered()).map(presetEntry))
}

function tooManyAttempts(c: Context, retryAfterSec: number, message = 'Too many login attempts; try again later') {
  c.header('Retry-After', String(retryAfterSec))
  return c.json(apiError('RATE_LIMITED', message), 429)
}

/** Why the account's second factor does not let the login through, with the factor; null when it does (or has none). */
async function unprovenFactor(
  cfg: SessionConfig,
  deps: SecondFactorDeps,
  config: Session['config'],
  proof: Pick<LoginRequest, 'code' | 'passkey'>
) {
  const factor = await cfg.store.secondFactor?.get(config)
  if (!factor) return null
  const checked = await checkLoginFactor(cfg, deps, config, factor, proof)
  return checked === 'ok' ? null : { factor, checked }
}

/** Logs and answers a login whose password was right and whose second factor was not. */
async function secondFactorRefusal(
  c: Context,
  deps: Pick<SessionRouteDeps, 'logger' | 'secondFactor'>,
  config: Session['config'],
  { factor, checked }: NonNullable<Awaited<ReturnType<typeof unprovenFactor>>>,
  audit: Record<string, unknown>
) {
  if (typeof checked === 'object') {
    // The account's wrong guesses, from every address together, reached the limit: not looked at.
    deps.logger.log('warn', 'login.second_factor.locked', audit)
    return tooManyAttempts(c, checked.locked, 'Too many code attempts; try again later')
  }
  if (checked !== 'missing') {
    deps.logger.log('warn', 'login.second_factor.failed', audit)
    return c.json(apiError('SECOND_FACTOR_INVALID', 'That code is not valid'), 401)
  }
  deps.logger.log('warn', 'login.second_factor.missing', audit)
  // The password was right: the answer may now carry a passkey challenge for the next attempt.
  const challenge = await loginChallenge(deps.secondFactor, config, factor)
  return c.json(
    {
      ...apiError('SECOND_FACTOR_REQUIRED', 'This account needs a one-time code or a passkey'),
      ...(challenge ? { passkey: challenge } : {}),
    },
    401
  )
}

export function sessionRoutes(cfg: SessionConfig, deps: SessionRouteDeps) {
  // Constant for the life of the process: it depends on which store was configured, not on the session.
  const savedQueriesMode = cfg.store.savedQueries ? 'server' : 'browser'
  return (
    new Hono<AppEnv>()
      .post('/session', validate('json', LoginRequestSchema), async (c) => {
        const { code, passkey, dockerPreset, ...requested } = c.req.valid('json')
        const body = await loginTarget(requested, dockerPreset, deps)
        if (!body) return c.json(apiError('VALIDATION', 'No login is held for that Docker container'), 400)
        const ip = deps.ip(c)
        const rateKey = `${ip}|${body.user}`
        const audit = {
          requestId: c.get('requestId'),
          ip,
          dialect: body.dialect,
          host: body.host,
          port: body.port,
          user: body.user,
        }

        // The IP limiter counts failures only (a shared office NAT must not be locked out by successful logins).
        // It is checked first so a blocked client cannot grow the ip|user map with fresh user names.
        // A deployment refusing plain HTTP must not also lock its users out: checked before any attempt is counted.
        if (cfg.secure && !deps.secureTransport(c)) {
          deps.logger.log('warn', 'login.insecure_transport', audit)
          return c.json(
            apiError('INSECURE_TRANSPORT', 'The session cookie is Secure: log in over HTTPS (or set COOKIE_SECURE=0)'),
            400
          )
        }
        // Counted now, before any await. A check that only sees failures recorded after each connection attempt has
        // finished lets a burst of parallel attempts (each with another user name) all through, however low the
        // limit. Only a failed attempt keeps its slot; every other way out gives it back (the `finally` below), so
        // successful logins from a shared address never use up the budget, and neither does a refusal that is
        // not the client's doing.
        const slot = deps.ipLimiter.hit(ip)
        if (!slot.allowed) {
          deps.ipLimiter.refund(ip, slot.windowEnd)
          deps.logger.log('warn', 'login.rate_limited', audit)
          return tooManyAttempts(c, slot.retryAfterSec)
        }
        let failed = false
        try {
          // Before the per-user counter, so a mistyped host does not spend the budget for the user's real logins;
          // counted on the IP instead, because probing the allowlist is exactly the kind of sweep that limiter is
          // for (the 403-vs-401 difference tells a caller which hosts exist).
          if (!(await hostAllowed(body, deps))) {
            failed = true
            deps.logger.log('warn', 'login.host_not_allowed', audit)
            return c.json(
              apiError(
                'HOST_NOT_ALLOWED',
                `Connections to "${body.host}:${body.port}" are not allowed (TSMYADMIN_ALLOWED_HOSTS)`
              ),
              403
            )
          }
          const limit = deps.loginLimiter.hit(rateKey)
          if (!limit.allowed) {
            deps.logger.log('warn', 'login.rate_limited', audit)
            return tooManyAttempts(c, limit.retryAfterSec)
          }

          const config = { ...body, host: normaliseHost(body.host) }
          // Read before connecting, so a login that is about to be refused for a missing or wrong code does not
          // close the sessions this account is already using (the per-account limit is applied after the code).
          const enrolled = (await cfg.store.secondFactor?.get(config)) !== null && cfg.store.secondFactor !== undefined
          let session: Awaited<ReturnType<typeof cfg.store.create>>
          try {
            // The store builds the (audited) adapter, pings it and persists the session in one step.
            session = await cfg.store.create(config, { keepOthers: enrolled })
          } catch (err) {
            // A store that is down is not a wrong guess: the slot goes back with the 503 it will answer with.
            failed = !isStoreUnavailable(err)
            return loginFailure(c, err, config, audit, deps)
          }
          // The password is right; now the second factor, if this account has one. A refusal leaves nothing
          // behind — the session and its connection go — so there is no half-authenticated state to expire.
          const unproven = enrolled
            ? await unprovenFactor(cfg, deps.secondFactor, session.config, { code, passkey })
            : null
          if (unproven) {
            await cfg.store.delete(session.id)
            failed = true
            return await secondFactorRefusal(c, deps, session.config, unproven, audit)
          }
          if (enrolled) await cfg.store.enforceLimit(session.config, session.id)
          deps.loginLimiter.reset(rateKey)
          // A browser that logs in again without logging out must not keep its previous session (and pools) alive —
          // dropped only now, so a failed re-login leaves the existing session untouched.
          const previous = await getSignedCookie(c, cfg.secret, SESSION_COOKIE)
          if (previous && previous !== session.id) await cfg.store.delete(previous)
          deps.logger.log('info', 'login.ok', { ...audit, sessionId: sessionTag(session.id) })
          await setSignedCookie(c, SESSION_COOKIE, session.id, cfg.secret, sessionCookieOptions(cfg))
          return c.json(await sessionState(cfg, session, savedQueriesMode), 201)
        } finally {
          if (!failed) deps.ipLimiter.refund(ip, slot.windowEnd)
        }
      })
      .get('/session', requireEnrollable(cfg), async (c) =>
        c.json(await sessionState(cfg, c.get('session'), savedQueriesMode))
      )
      // Bookmarks and export templates live with the session store, so they exist only where it is persistent.
      .get('/saved-queries', requireSession(cfg), async (c) =>
        c.json(toSavedQueries((await cfg.store.savedQueries?.list(c.get('session').config, 'sql')) ?? []))
      )
      .post('/saved-queries', requireSession(cfg), validate('json', SaveQueryRequestSchema), async (c) => {
        const store = cfg.store.savedQueries
        if (!store) return c.json(apiError('UNSUPPORTED', 'Saved queries need a persistent session store'), 400)
        const { name, sql } = c.req.valid('json')
        return c.json(toSavedQueries(await store.save(c.get('session').config, 'sql', name, sql)))
      })
      .delete('/saved-queries/:id', requireSession(cfg), validate('param', SavedQueryIdSchema), async (c) => {
        const store = cfg.store.savedQueries
        if (!store) return c.json(apiError('UNSUPPORTED', 'Saved queries need a persistent session store'), 400)
        return c.json(toSavedQueries(await store.remove(c.get('session').config, 'sql', c.req.valid('param').id)))
      })
      .get('/export-templates', requireSession(cfg), async (c) =>
        c.json(toTemplates((await cfg.store.savedQueries?.list(c.get('session').config, 'export')) ?? []))
      )
      .post('/export-templates', requireSession(cfg), validate('json', SaveExportTemplateRequestSchema), async (c) => {
        const store = cfg.store.savedQueries
        if (!store) return c.json(apiError('UNSUPPORTED', 'Export templates need a persistent session store'), 400)
        const template = c.req.valid('json')
        // Keyed by namespace and name: the store replaces by name, and two databases may use the same one.
        const key = exportTemplateKey(template)
        const config = c.get('session').config
        // A row written before templates were keyed by namespace + name sits under the bare name: saving that
        // name again would otherwise leave the two side by side, indistinguishable on screen.
        const listed = await store.list(config, 'export')
        const legacy = listed.find((item) => item.name === template.name && sameTemplate(item, template))
        // Replaced in the same write as the new row: neither briefly over the cap nor, if the write fails, gone.
        const saved = await store.save(config, 'export', key, JSON.stringify(template), legacy?.id)
        return c.json(toTemplates(saved))
      })
      .delete('/export-templates/:id', requireSession(cfg), validate('param', SavedQueryIdSchema), async (c) => {
        const store = cfg.store.savedQueries
        if (!store) return c.json(apiError('UNSUPPORTED', 'Export templates need a persistent session store'), 400)
        const left = await store.remove(c.get('session').config, 'export', c.req.valid('param').id)
        return c.json(toTemplates(left))
      })
      .delete('/session', async (c) => {
        const id = await getSignedCookie(c, cfg.secret, SESSION_COOKIE)
        if (id) {
          await cfg.store.delete(id)
          deps.logger.log('info', 'logout', { requestId: c.get('requestId'), sessionId: sessionTag(id) })
        }
        deleteCookie(c, SESSION_COOKIE, { path: '/' })
        return c.json({ ok: true })
      })
  )
}

const toSavedQueries = (items: SavedItem[]): SavedQuery[] =>
  items.map((i) => ({ id: i.id, name: i.name, sql: i.body, at: i.at }))

/**
 * Stored export templates as the client sees them.
 *
 * The name is in the payload, because the row is keyed by namespace + name and that is not what to show; a row
 * written before it was kept there (its body carries no name) falls back to the key. A body that does not parse
 * at all is left out and left alone: it may have been written by a newer version, and deleting what this one
 * cannot read would turn a downgrade — or a shape this version has not learned yet — into data loss.
 */
function toTemplates(items: SavedItem[]): ExportTemplate[] {
  const out: ExportTemplate[] = []
  for (const item of items) {
    const body = safeJson(item.body)
    const parsed = ExportTemplateBodySchema.safeParse(body)
    if (!parsed.success) continue
    const named = z
      .string()
      .min(1)
      .safeParse((body as { name?: unknown }).name)
    out.push({ ...parsed.data, id: item.id, name: named.success ? named.data : item.name, at: item.at })
  }
  return out
}

/** Whether a stored row is a template of the same database (and schema) as this one. */
function sameTemplate(item: SavedItem, template: { database: string; schema?: string | undefined }): boolean {
  const body = ExportTemplateBodySchema.safeParse(safeJson(item.body))
  return (
    body.success && body.data.database === template.database && (body.data.schema ?? '') === (template.schema ?? '')
  )
}
