import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { refuseNullPath } from './null-path.ts'

describe('refuseNullPath', () => {
  const app = new Hono().use('*', refuseNullPath).get('*', (c) => c.text('served'))

  it.each(['/healthz%00', '/%00', '/assets/a%00.js'])('answers 404 to %s', async (path) => {
    expect((await app.request(path)).status).toBe(404)
  })

  it.each(['/', '/assets/a.js', '/databases/caf%C3%A9', '/x%2500', '/x?q=%00'])('lets %s through', async (path) => {
    expect(await (await app.request(path)).text()).toBe('served')
  })
})
