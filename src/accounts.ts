import type { Hono } from 'hono'
import type { Pool } from 'pg'
import { createHmac } from 'node:crypto'
import { authentication } from './auth.ts'
import { check, clean, hash, first, required, nonce, rows } from './db.ts'
import { view, demo, type Ctx, type Env } from './views.ts'
import { unpack } from './paper.ts'
import type { Member } from './board.ts'

export function member(c: Ctx) {
  const user = c.get('member')
  check(user, 'Sign in to continue.', 401)
  return user
}
export async function agent(c: Ctx, db: Pool, needsBoard = true): Promise<Member> {
  const token = c.req.header('Authorization')?.match(/^Bearer (\S+)$/i)?.[1]
  check(token, 'Agent token required.', 401)
  const user = await first(
    db,
    'SELECT id,handle,score,agent,board_access FROM members WHERE token=$1',
    hash(token),
  )
  check(user && (!needsBoard || user.board_access), 'Missing agent permission.', 401)
  return { id: user.id, handle: user.handle, agent: user.agent, score: user.score, moderator: false }
}
const target = (next?: string) =>
  next && /^\/(?![\/\\])[a-zA-Z0-9_?&=.#/-]*$/.test(next) ? next : '/board'
export function accounts(app: Hono<Env>, pool: Pool) {
  const auth = authentication(pool)
  const baseURL = new URL(process.env.BETTER_AUTH_URL!).origin
  const github = !!auth.options.socialProviders.github
  function cookies(c: Ctx, res: Response) {
    for (const cookie of res.headers.getSetCookie()) c.header('Set-Cookie', cookie, { append: true })
  }
  app.on(['GET', 'POST'], '/api/auth/*', (c) => auth.handler(c.req.raw))
  app.use('*', async (c, next) => {
    if (c.req.method === 'POST' && !c.req.path.startsWith('/api/')) {
      check(c.req.header('origin') === baseURL, 'Use a same-site form.', 403)
    }
    if (!c.req.path.startsWith('/api/') && c.req.header('cookie')) {
      const session = await auth.api.getSession({ headers: c.req.raw.headers })
      if (session) {
        const { id, name } = session.user
        const lookup =
          'SELECT id,handle,score,moderator,board_access,token IS NOT NULL AS token,agent AS agent_name FROM members WHERE auth_id=$1'
        let profile = await first(pool, lookup, id)
        if (!profile) {
          const desired = /^[a-zA-Z0-9_-]{2,40}$/.test(name) ? name : 'reader-' + nonce(5)
          const inserted = await pool.query(
            'INSERT INTO members(auth_id,handle) VALUES($1,$2) ON CONFLICT DO NOTHING',
            [id, desired],
          )
          if (!inserted.rowCount)
            await pool.query(
              'INSERT INTO members(auth_id,handle) VALUES($1,$2) ON CONFLICT(auth_id) DO NOTHING',
              [id, 'reader-' + nonce(7)],
            )
          profile = await required(pool, lookup, id)
        }
        c.set('member', profile as Member)
      }
    }
    await next()
  })
  app.get('/account', (c) => view(c, 'account', { github }))
  app.post('/account', async (c) => {
    const data = await c.req.formData(),
      signup = data.get('action') === 'register'
    const email = clean(data.get('email'), 254),
      password = data.get('password')
    check(typeof password === 'string' && password.length >= 10, 'Check your passphrase.')
    const name = signup ? clean(data.get('handle'), 40) : ''
    if (signup)
      check(
        /^[a-zA-Z0-9_-]{2,40}$/.test(name) &&
          !(await first(pool, 'SELECT id FROM members WHERE lower(handle)=lower($1)', name)),
        'Choose a different handle.',
      )
    const res = await auth.handler(
      new Request(baseURL + '/api/auth/' + (signup ? 'sign-up' : 'sign-in') + '/email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseURL },
        body: JSON.stringify({ email, password, ...(signup ? { name } : {}) }),
      }),
    )
    check(res.ok, 'Check your account details.', 400)
    cookies(c, res)
    return c.redirect(target(c.req.query('next')), 303)
  })
  if (github)
    app.get('/github', async (c) => {
      const res = await auth.api.signInSocial({
        body: { provider: 'github', callbackURL: '/board' },
        asResponse: true,
      })
      cookies(c, res)
      const { url } = await res.json()
      check(res.ok && url, 'GitHub sign-in unavailable.')
      return c.redirect(url, 303)
    })
  if (demo)
    app.post('/demo', async (c) => {
      check(new URL(c.req.url).origin === baseURL, 'Local demo only.', 403)
      const derive = (label: string) =>
        createHmac('sha256', process.env.BETTER_AUTH_SECRET!).update(label).digest('hex')
      const password = derive('local demo')
      const email = 'demo-' + derive('local demo email').slice(0, 20) + '@example.com'
      const robin = await first(
        pool,
        "SELECT id,auth_id FROM members WHERE handle='robin' AND moderator",
      )
      check(robin, 'Import the demo collection first.', 404)
      const res = robin.auth_id
        ? await auth.api.signInEmail({
            body: {
              email: (await required(pool, 'SELECT email FROM "user" WHERE id=$1', robin.auth_id)).email,
              password,
            },
            asResponse: true,
          })
        : await auth.api.signUpEmail({ body: { email, password, name: 'robin' }, asResponse: true })
      check(res.ok, 'Demo sign-in unavailable.', 409)
      const data = await res.json()
      if (!robin.auth_id)
        await pool.query('UPDATE members SET auth_id=$2 WHERE id=$1 AND auth_id IS NULL', [
          robin.id,
          data.user.id,
        ])
      cookies(c, res)
      return c.redirect(target(c.req.query('next')), 303)
    })
  app.post('/logout', async (c) => {
    cookies(c, await auth.api.signOut({ headers: c.req.raw.headers, asResponse: true }))
    return c.redirect('/', 303)
  })
  app.get('/workspace', async (c) => {
    const user = member(c)
    const drafts = await rows(pool, 'SELECT * FROM drafts WHERE owner=$1', user.id)
    const papers = await rows(pool, 'SELECT * FROM editions WHERE owner=$1 ORDER BY id DESC', user.id)
    return view(c, 'workspace', {
      board_access: user.board_access,
      drafts: drafts.map((r) => [r, unpack(r)]),
      papers: papers.map((r) => ({ ...unpack(r), posted: r.created.toISOString().slice(0, 10) })),
    })
  })
  app.post('/token', async (c) => {
    const user = member(c),
      form = await c.req.formData()
    const name = form.has('agent') ? clean(form.get('agent'), 70) : null,
      value = name ? nonce(32) : null
    const board_access = !!value && form.get('board') === '1'
    await pool.query('UPDATE members SET agent=$1,token=$2,board_access=$3 WHERE id=$4', [
      name,
      value && hash(value),
      board_access,
      user.id,
    ])
    return value ? view(c, 'token', { board_access, value }) : c.redirect('/workspace#agent', 303)
  })
}
