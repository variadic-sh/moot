import type { Hono } from 'hono'
import type { Pool } from 'pg'
import { address, authentication } from './auth.ts'
import { local, mailing } from './mail.ts'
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
const handled = /^[a-zA-Z0-9_-]{2,40}$/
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
  // Forms go through the pages below, where the bot check is. Only GitHub's answer comes straight here.
  app.get('/api/auth/callback/github', (c) => auth.handler(c.req.raw))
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
        if (!profile && handled.test(name)) {
          await pool.query('INSERT INTO members(auth_id,handle) VALUES($1,$2) ON CONFLICT DO NOTHING', [
            id,
            name,
          ])
          profile = await first(pool, lookup, id)
        }
        // A new account picks its handle before anything else.
        if (!profile && !['/handle', '/logout'].includes(c.req.path))
          return c.redirect('/handle?next=' + encodeURIComponent(resume(c)), 303)
        c.set('newcomer', profile ? undefined : id)
        c.set('member', profile as Member | undefined)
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
  const failed: Record<string, string> = {
    account_not_linked: 'That GitHub email already has an account here. Sign in with your password.',
    github: 'GitHub sign-in did not finish. Try again.',
    robot: 'The bot check did not pass. Try again.',
    INVALID_EMAIL_OR_PASSWORD: 'Wrong email or password.',
    USER_ALREADY_EXISTS: 'That email already has an account.',
    USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: 'That email already has an account.',
    EMAIL_NOT_VERIFIED: 'Confirm your email first. We just sent you a new link.',
    INVALID_EMAIL: 'Check the email address.',
    PASSWORD_TOO_SHORT: 'Use at least 10 characters.',
    INVALID_TOKEN: 'That link has expired. Ask for a new one.',
    TOKEN_EXPIRED: 'That link has expired. Ask for a new one.',
    429: 'Too many attempts. Wait a minute and try again.',
  }
  const sitekey = process.env.TURNSTILE_SITE_KEY
  function form(c: Ctx, name: string, fields: Record<string, unknown> = {}) {
    // Cloudflare's bot check runs from its own address.
    if (sitekey && ['signup', 'forgot'].includes(name)) {
      const from = 'https://challenges.cloudflare.com'
      c.header(
        'Content-Security-Policy',
        `default-src 'self'; script-src 'self' ${from}; frame-src ${from}; style-src-attr 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
      )
    }
    const next = c.req.query('next')
    return view(c, name, { github, sitekey, forgettable: mailing() || local(), next, ...fields })
  }
  async function human(c: Ctx, data: FormData) {
    if (!process.env.TURNSTILE_SECRET_KEY) return true
    const body = new URLSearchParams({
      secret: process.env.TURNSTILE_SECRET_KEY,
      response: String(data.get('cf-turnstile-response') ?? ''),
      remoteip: address(c),
    })
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body,
      signal: AbortSignal.timeout(10000),
    }).catch(() => null)
    return !!res?.ok && (await res.json()).success === true
  }
  // Asks the sign-in library, as the visitor it is for, and says what went wrong in our words.
  async function ask(c: Ctx, path: string, body?: Record<string, unknown>) {
    const headers = new Headers({ Origin: baseURL, 'x-real-ip': address(c) })
    if (body) headers.set('Content-Type', 'application/json')
    const agent = c.req.header('user-agent')
    if (agent) headers.set('user-agent', agent)
    const res = await auth.handler(
      new Request(baseURL + '/api/auth' + path, {
        method: body ? 'POST' : 'GET',
        headers,
        body: body && JSON.stringify(body),
      }),
    )
    if (res.ok) return { res, problem: undefined }
    const { code } = await res.json().catch(() => ({ code: '' }))
    c.status(res.status === 429 ? 429 : 400)
    return { res, problem: failed[code] ?? failed[res.status] ?? 'Check your details and try again.' }
  }
  const credentials = (data: FormData) => {
    const password = data.get('password')
    check(typeof password === 'string', 'Enter a password.')
    return { email: clean(data.get('email'), 254), password }
  }
  const onward = (c: Ctx) => target(c.req.query('next'))
  app.get('/account', (c) =>
    c.redirect(c.req.url.replace('/account', '/signin').replace(baseURL, ''), 301),
  )
  app.get('/signin', (c) => {
    const error = c.req.query('error')
    const problem = error && (failed[error === 'account_not_linked' ? error : 'github'] as string)
    return form(c, 'signin', { problem })
  })
  app.post('/signin', async (c) => {
    const { email, password } = credentials(await c.req.formData())
    const { res, problem } = await ask(c, '/sign-in/email', { email, password })
    if (problem) return form(c, 'signin', { problem, email })
    cookies(c, res.headers)
    return c.redirect(onward(c), 303)
  })
  app.get('/signup', (c) => form(c, 'signup'))
  app.post('/signup', async (c) => {
    const data = await c.req.formData(),
      { email, password } = credentials(data)
    if (!(await human(c, data))) return form(c, 'signup', { problem: failed.robot, email })
    const { res, problem } = await ask(c, '/sign-up/email', { email, password, name: '' })
    if (problem) return form(c, 'signup', { problem, email })
    cookies(c, res.headers)
    if (!res.headers.getSetCookie().length)
      return form(c, 'sent', { email, purpose: 'Open the link in it to finish signing up.' })
    return c.redirect('/handle?next=' + encodeURIComponent(onward(c)), 303)
  })
  app.get('/confirm', async (c) => {
    const token = encodeURIComponent(c.req.query('token') ?? '')
    const { res, problem } = await ask(c, '/verify-email?token=' + token)
    if (problem) return form(c, 'signin', { problem: problem + ' Signing in sends one.' })
    cookies(c, res.headers)
    return c.redirect('/board', 303)
  })
  app.get('/handle', (c) => (c.get('newcomer') ? form(c, 'handle') : c.redirect(onward(c), 303)))
  app.post('/handle', async (c) => {
    const id = c.get('newcomer')
    if (!id) return c.redirect(onward(c), 303)
    const handle = clean((await c.req.formData()).get('handle'), 40)
    const made =
      handled.test(handle) &&
      (await pool.query(
        'INSERT INTO members(auth_id,handle) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING id',
        [id, handle],
      ))
    if (made && (made.rowCount || (await first(pool, 'SELECT id FROM members WHERE auth_id=$1', id))))
      return c.redirect(onward(c), 303)
    c.status(400)
    return form(c, 'handle', {
      handle,
      problem: made
        ? 'Someone already has that handle.'
        : 'Use 2 to 40 letters, numbers, hyphens, or underscores.',
    })
  })
  app.get('/forgot', (c) => form(c, 'forgot'))
  app.post('/forgot', async (c) => {
    const data = await c.req.formData(),
      email = clean(data.get('email'), 254)
    if (!(await human(c, data))) return form(c, 'forgot', { problem: failed.robot, email })
    const { problem } = await ask(c, '/request-password-reset', { email })
    if (problem) return form(c, 'forgot', { problem, email })
    return form(c, 'sent', {
      email,
      purpose: 'If that email has an account, the link in it sets a new password.',
    })
  })
  app.get('/reset', (c) => form(c, 'reset', { token: c.req.query('token') }))
  app.post('/reset', async (c) => {
    const data = await c.req.formData(),
      token = clean(data.get('token'), 200)
    const { problem } = await ask(c, '/reset-password', { newPassword: data.get('password'), token })
    if (problem) return form(c, 'reset', { problem, token })
    return form(c, 'signin', { notice: 'Your password is changed. Sign in with the new one.' })
  })
  if (github)
    app.get('/github', async (c) => {
      const res = await auth.api.signInSocial({
        body: {
          provider: 'github',
          callbackURL: target(c.req.query('next')),
          errorCallbackURL: '/signin',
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
