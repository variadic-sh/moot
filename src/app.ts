import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { bodyLimit } from 'hono/body-limit'
import { compress } from 'hono/compress'
import { cors } from 'hono/cors'
import { getPath } from 'hono/utils/url'
import { readFile } from 'node:fs/promises'
import { accounts, resume } from './accounts.ts'
import { archive } from './archive.ts'
import { authorship } from './coauthors.ts'
import { address } from './auth.ts'
import { answered, forum } from './forum.ts'
import { claim, library } from './library.ts'
import { limit } from './limits.ts'
import { hosted } from './mcp.ts'
import { moderation } from './moderation.ts'
import { notices } from './notices.ts'
import { oauth } from './oauth.ts'
import { verification } from './orcid.ts'
import { pdfjs } from './paper.ts'
import { discovery } from './page.ts'
import { base, kept, view, type Env } from './views.ts'
import { database, check, required } from './db.ts'

// The address of a shared draft is a secret, and so is the one that stops someone's emails.
export const masked = (path: string) => path.replace(/^(\/(?:preview|unsubscribe)\/)[\w-]+/, '$1…')

export function createApp(pool = database()) {
  // A DOI has a slash in it, which many programs encode.
  const app = new Hono<Env>({ getPath: (request) => getPath(request).replace(/%2f/gi, '/') })
  const near = process.env.EDGE_URL ? ' ' + new URL(process.env.EDGE_URL).origin : ''
  app.use('*', async (c, next) => {
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Referrer-Policy', 'same-origin')
    c.header('Cache-Control', 'private, no-store')
    // Browsers then never try this site without encryption.
    if (process.env.BETTER_AUTH_URL?.startsWith('https:'))
      c.header('Strict-Transport-Security', 'max-age=31536000')
    c.header(
      'Content-Security-Policy',
      `default-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self' data:${near}; connect-src 'self' https://arxiv.org https://raw.githubusercontent.com${near}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
    )
    await next()
    // Cloudflare then sends a page as it is, and adds no script of its own. This comes last, because compress heeds it too.
    if (c.res.headers.get('content-type')?.startsWith('text/html'))
      c.header('Cache-Control', c.res.headers.get('cache-control') + ', no-transform')
  })
  // The site's first address. Every page moved here, and what a program sends is still answered there: a redirect would
  // lose its token, or a mail app's word that someone wants no more email.
  app.use('*', async (c, next) => {
    const { hostname, pathname, search } = new URL(c.req.url)
    if (
      hostname !== 'openken.org' ||
      !/^(?:GET|HEAD)$/.test(c.req.method) ||
      /^\/(?:api|mcp|healthz)\b/.test(pathname)
    )
      return next()
    return c.redirect(new URL(process.env.BETTER_AUTH_URL!).origin + pathname + search, 301)
  })
  // Any page anywhere may read the API. It takes a token and never a cookie, so there is nothing to borrow.
  app.use('/api/*', cors({ origin: '*', exposeHeaders: ['Retry-After', 'X-Request-Id'], maxAge: 86400 }))
  // A page's script sends a form and asks where to go next, so that a refusal can leave the form as it was.
  app.use('*', async (c, next) => {
    await next()
    const url = c.res.headers.get('location')
    if (c.res.status !== 303 || !url || !answered(c)) return
    c.res.headers.delete('location')
    c.res = Response.json({ url }, { headers: c.res.headers })
  })
  // Only a draft and a comment carry files.
  const files = /^(\/api)?\/(new$|drafts$|drafts\/\w+$|drafts\/\w+\/edit$|papers\/.+\/comments$)/
  const [large, small] = [52, 1].map((n) =>
    bodyLimit({
      maxSize: n * 1024 * 1024,
      onError: () => {
        throw new HTTPException(413, { message: `Send at most ${n} MB at a time.` })
      },
    }),
  )
  app.use('*', (c, next) => (files.test(c.req.path) ? large : small)(c, next))
  app.get('/healthz', async (c) => {
    try {
      // How old the newest backup is, for whoever watches this address.
      const { hours } = await required(
        pool,
        'SELECT round(extract(epoch FROM now()-max(created))/3600)::int AS hours FROM backups',
      )
      return c.json({ ok: true, backup: hours })
    } catch {
      return c.json({ ok: false }, 503)
    }
  })
  app.use('*', compress())
  for (const [name, file] of Object.entries({
    'archivo.woff2': '@fontsource-variable/archivo/files/archivo-latin-wdth-normal.woff2',
    'newsreader-normal.woff2':
      '@fontsource-variable/newsreader/files/newsreader-latin-standard-normal.woff2',
    'newsreader-italic.woff2':
      '@fontsource-variable/newsreader/files/newsreader-latin-standard-italic.woff2',
    'geist-mono.woff2': '@fontsource-variable/geist-mono/files/geist-mono-latin-wght-normal.woff2',
    'STIXTwoMath.woff2': '@fontsource/stix-two-math/files/stix-two-math-latin-400-normal.woff2',
    'Temml.woff2': 'temml/dist/Temml.woff2',
    'temml.css': 'temml/dist/Temml-STIX2.css',
  })) {
    const font = import.meta.resolve(file)
    app.get('/static/' + name, async (c) => {
      c.header('Content-Type', name.endsWith('.css') ? 'text/css' : 'font/woff2')
      c.header('Cache-Control', 'public, max-age=86400')
      return c.body(new Uint8Array(await readFile(new URL(font))))
    })
  }
  app.get('/static/pdfjs/:version/:dir{build|cmaps|standard_fonts|wasm|iccs}/:file', async (c) => {
    const { dir, file } = c.req.param()
    check(/^\w[\w.-]*$/.test(file), 'Not found.', 404)
    const path = (dir === 'build' ? 'legacy/build/' : dir + '/') + file
    const data = await readFile(new URL(path, pdfjs)).catch(() => null)
    check(data, 'Not found.', 404)
    c.header(
      'Content-Type',
      /\.m?js$/.test(file)
        ? 'text/javascript'
        : file.endsWith('.wasm')
          ? 'application/wasm'
          : 'application/octet-stream',
    )
    c.header('Cache-Control', 'public, max-age=31536000, immutable')
    // A worker runs under its own policy. This one decodes images with WebAssembly.
    if (file === 'pdf.worker.min.mjs')
      c.header('Content-Security-Policy', "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'")
    return c.body(new Uint8Array(data))
  })
  app.get('/favicon.ico', (c) => c.redirect('/static/icon.svg', 301))
  app.get('/static/:name', async (c) => {
    const name = c.req.param('name')
    const type = /^[a-z-]+\.(css|js|svg|png)$/.exec(name)?.[1]
    check(type, 'Not found.', 404)
    const data = await readFile(new URL('static/' + name, base)).catch(() => null)
    check(data, 'Not found.', 404)
    c.header(
      'Content-Type',
      { css: 'text/css', js: 'text/javascript', svg: 'image/svg+xml', png: 'image/png' }[type],
    )
    c.header(
      'Cache-Control',
      kept(name, c.req.query('v')) ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
    )
    return c.body(new Uint8Array(data))
  })
  // What `curl … | sh` and `irm … | iex` read to install the command.
  app.get('/:script{install\\.(?:sh|ps1)}', async (c) =>
    c.text(await readFile(new URL('static/' + c.req.param('script'), base), 'utf8')),
  )
  // The two things a page can ask for that take real work.
  app.use('*', async (c, next) => {
    const zip = c.req.path.endsWith('/archive.zip')
    if (c.req.method === 'GET' && (zip || c.req.query('q')))
      await limit(pool, (zip ? 'zip ' : 'search ') + address(c), zip ? 200 : 1200, 3600)
    await next()
  })
  app.onError((e, c) => {
    const conflict = 'code' in e && e.code === '23505'
    const status = e instanceof HTTPException ? e.status : conflict ? 409 : 500
    const { id } = (c.env ?? {}) as { id?: string }
    if (status === 500)
      console.error(
        JSON.stringify({
          at: new Date().toISOString(),
          id,
          path: masked(c.req.path),
          error: e.name + ': ' + e.message,
          code: 'code' in e ? e.code : undefined,
          stack: e.stack
            ?.split('\n')
            .filter((line) => line.startsWith('    at'))
            .slice(0, 6)
            .map((line) => line.trim()),
        }),
      )
    const { wait } = (e.cause ?? {}) as { wait?: number }
    if (wait) c.header('Retry-After', String(wait))
    const description =
      e instanceof HTTPException
        ? e.message
        : conflict
          ? 'This record already exists.'
          : 'Could not complete the request.'
    if (answered(c)) return c.json({ error: description }, status)
    if (status === 401) return c.redirect('/signin?next=' + encodeURIComponent(resume(c)), 303)
    c.status(status)
    return view(c, 'error', {
      error: {
        name:
          {
            403: 'Not allowed',
            404: 'Not found',
            410: 'Removed',
            413: 'Too large',
            429: 'Slow down',
            500: 'Something broke',
          }[status as number] ?? 'That did not work',
        description,
        reference: status === 500 && id,
      },
    })
  })
  app.notFound(() => {
    throw new HTTPException(404, { message: 'Nothing is at this address.' })
  })
  const admit = accounts(app, pool)
  discovery(app, pool)
  forum(app, pool)
  archive(app, pool)
  library(app, pool)
  authorship(app, pool)
  moderation(app, pool)
  notices(app, pool)
  verification(app, pool, claim, admit)
  oauth(app, pool)
  hosted(app, pool)
  return app
}
