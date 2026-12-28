import { createMiddleware } from 'hono/factory'

/**
 * Answers 404 to a path with a NUL in it. No file has such a name, and the static file middleware throws on one: a
 * 500 and an "unhandled" error in the log, for anyone who asks.
 */
export const refuseNullPath = createMiddleware(async (c, next) => {
  if (c.req.path.includes('\0') || /%00/.test(c.req.path)) return c.text('Not found', 404)
  return next()
})
