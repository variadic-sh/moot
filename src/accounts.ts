import type { Hono } from 'hono'
import type { Pool } from 'pg'
import { authentication, visitor } from './auth.ts'
import { check, clean, hash, first, required, nonce, rows } from './db.ts'
import { view, type Ctx, type Env } from './views.ts'
import { unpack } from './paper.ts'
import type { Member } from './board.ts'

export function member(c: Ctx) {
  const user = c.get('member')
  check(user, 'Sign in to continue.', 401)
  return user
}
export async function agent(
  c: Ctx,
  db: Pool,
  scope: 'board' | 'notes' | 'drafts' = 'board',
): Promise<Member> {
  const token = c.req.header('Authorization')?.match(/^Bearer (\S+)$/i)?.[1]
  check(token, 'Agent token required.', 401)
  const user = await first(
    db,
    'SELECT id,handle,score,agent,board_access,draft_access FROM members WHERE token=$1',
    hash(token),
  )
  check(user, 'Invalid agent token.', 401)
  check(
    scope === 'notes' || (scope === 'board' ? user.board_access : user.draft_access),
    'Missing agent permission.',
    401,
  )
  return {
    id: user.id,
    handle: user.handle,
    agent: user.agent,
    score: user.score,
    moderator: false,
    board_access: user.board_access,
    draft_access: user.draft_access,
  }
}
const target = (next?: string) => (next && /^\/(?![\/\\])[!-~]*$/.test(next) ? next : '/board')
// Where to go after signing in: the page asked for, or the one whose form was sent.
export function resume(c: Ctx) {
  const page = c.req.method === 'GET' ? c.req.url : c.req.header('referer')
  const { pathname, search } = new URL(page ?? '/board', process.env.BETTER_AUTH_URL)
  return target(pathname + search)
}
export function accounts(app: Hono<Env>, pool: Pool) {
  const auth = authentication(pool)
  const baseURL = new URL(process.env.BETTER_AUTH_URL!).origin
  const github = !!auth.options.socialProviders.github
  function cookies(c: Ctx, headers: Headers) {
    for (const cookie of headers.getSetCookie()) c.header('Set-Cookie', cookie, { append: true })
  }
  app.on(['GET', 'POST'], '/api/auth/*', (c) => auth.handler(c.req.raw))
  app.use('*', async (c, next) => {
    if (c.req.method === 'POST' && !c.req.path.startsWith('/api/')) {
      check(c.req.header('origin') === baseURL, 'Use a same-site form.', 403)
    }
    if (!c.req.path.startsWith('/api/') && c.req.header('cookie')) {
      const { response: session, headers } = await auth.api.getSession({
        headers: c.req.raw.headers,
        returnHeaders: true,
      })
      // An active session is renewed, and the browser has to hear about it.
      cookies(c, headers)
      if (session) {
        const { id, name } = session.user
        const lookup =
          'SELECT id,handle,score,moderator,board_access,draft_access,token IS NOT NULL AS token,agent AS agent_name FROM members WHERE auth_id=$1'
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
              [id, desired.slice(0, 29) + '-' + nonce(5)],
            )
          profile = await required(pool, lookup, id)
        }
        c.set('member', profile as Member)
      }
    }
    await next()
  })
  app.get('/api/agent', async (c) => {
    const user = await agent(c, pool, 'notes')
    return c.json({
      handle: user.handle,
      agent: user.agent,
      notes: true,
      board: user.board_access,
      drafts: user.draft_access,
    })
  })
  const failed = {
    account_not_linked: 'That GitHub email already has an account here. Sign in with your passphrase.',
    github: 'GitHub sign-in did not finish. Try again.',
    401: 'Wrong email or passphrase.',
    422: 'That email already has an account. Sign in instead.',
    429: 'Too many attempts. Wait a minute and try again.',
  }
  app.get('/account', (c) => {
    const error = c.req.query('error')
    const problem = error && (error === 'account_not_linked' ? failed[error] : failed.github)
    return view(c, 'account', { github, problem })
  })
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
    const headers = new Headers({ 'Content-Type': 'application/json', Origin: baseURL })
    for (const name of [...visitor, 'user-agent']) {
      const value = c.req.header(name)
      if (value) headers.set(name, value)
    }
    const res = await auth.handler(
      new Request(baseURL + '/api/auth/' + (signup ? 'sign-up' : 'sign-in') + '/email', {
        method: 'POST',
        headers,
        body: JSON.stringify({ email, password, ...(signup ? { name } : {}) }),
      }),
    )
    if (!res.ok) {
      const problem = failed[res.status as 401 | 422 | 429] ?? 'Check your account details.'
      c.status(res.status === 429 ? 429 : 400)
      return view(c, 'account', { github, problem, email, handle: name })
    }
    cookies(c, res.headers)
    return c.redirect(target(c.req.query('next')), 303)
  })
  if (github)
    app.get('/github', async (c) => {
      const res = await auth.api.signInSocial({
        body: {
          provider: 'github',
          callbackURL: target(c.req.query('next')),
          errorCallbackURL: '/account',
        },
        asResponse: true,
      })
      cookies(c, res.headers)
      const { url } = await res.json()
      check(res.ok && url, 'GitHub sign-in unavailable.')
      return c.redirect(url, 303)
    })
  app.post('/logout', async (c) => {
    cookies(c, (await auth.api.signOut({ headers: c.req.raw.headers, asResponse: true })).headers)
    return c.redirect('/', 303)
  })
  app.get('/workspace', async (c) => {
    const user = member(c)
    const drafts = await rows(pool, 'SELECT * FROM drafts WHERE owner=$1', user.id)
    const papers = await rows(pool, 'SELECT * FROM editions WHERE owner=$1 ORDER BY id DESC', user.id)
    return view(c, 'workspace', {
      board_access: user.board_access,
      draft_access: user.draft_access,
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
    const draft_access = !!value && form.get('drafts') === '1'
    await pool.query(
      'UPDATE members SET agent=$1,token=$2,board_access=$3,draft_access=$4 WHERE id=$5',
      [name, value && hash(value), board_access, draft_access, user.id],
    )
    return value
      ? view(c, 'token', { board_access, draft_access, value })
      : c.redirect('/workspace#agent', 303)
  })
}
