import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { bodyLimit } from 'hono/body-limit'
import { readFile } from 'node:fs/promises'
import { accounts } from './accounts.ts'
import { archive } from './archive.ts'
import { forum, isApi } from './forum.ts'
import { base, view, type Env } from './views.ts'
import { database, check } from './db.ts'

export function createApp(pool = database()) {
  const app = new Hono<Env>()
  app.use('*', async (c, next) => {
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Referrer-Policy', 'same-origin')
    c.header('Cache-Control', 'private, no-store')
    c.header(
      'Content-Security-Policy',
      "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    )
    await next()
  })
  app.use('*', bodyLimit({ maxSize: 52 * 1024 * 1024 }))
  app.get('/healthz', async (c) => {
    try {
      await pool.query('SELECT 1')
      return c.json({ ok: true })
    } catch {
      return c.json({ ok: false }, 503)
    }
  })
  app.get('/static/:name', async (c) => {
    const name = c.req.param('name')
    check(/^[a-z-]+\.(css|js)$/.test(name), 'Not found.', 404)
    const data = await readFile(new URL('static/' + name, base)).catch(() => null)
    check(data, 'Not found.', 404)
    c.header('Content-Type', name.endsWith('.js') ? 'text/javascript' : 'text/css')
    return c.body(new Uint8Array(data))
  })
  app.onError((e, c) => {
    const conflict = 'code' in e && e.code === '23505'
    const status = e instanceof HTTPException ? e.status : conflict ? 409 : 500
    if (status === 500)
      console.error(
        e.name,
        e.stack
          ?.split('\n')
          .filter((line) => line.startsWith('    at'))
          .slice(0, 5)
          .join('\n'),
      )
    const description =
      e instanceof HTTPException
        ? e.message
        : conflict
          ? 'This record already exists.'
          : 'Could not complete the request.'
    if (isApi(c)) return c.json({ error: description }, status)
    if (status === 401) return c.redirect('/account?next=' + encodeURIComponent(c.req.path), 303)
    c.status(status)
    return view(c, 'error', { error: { name: 'Request error', description } })
  })
  accounts(app, pool)
  forum(app, pool)
  archive(app, pool)
  return app
}
