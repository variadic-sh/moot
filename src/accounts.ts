import type { Hono } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { HTTPException } from 'hono/http-exception'
import type { Pool } from 'pg'
import { address, authentication } from './auth.ts'
import { local, mail, mailing, undelivered } from './mail.ts'
import { check, clean, first, hash, integer, required, rows, tx } from './db.ts'
import { legal, url, view, type Ctx, type Env } from './views.ts'
import { dropDraft, unpack } from './paper.ts'
import { download } from './files.ts'
import { agent, held, issue, permissions, revoke } from './tokens.ts'
import { answer, collect, spelled, start, waiting } from './logins.ts'
import { allowance, limit, often, welcome } from './limits.ts'
import { standing } from './moderation.ts'
import { disconnect, hidden, prove, proven } from './orcid.ts'
import { inbox, type Member } from './entries.ts'

export function member(c: Ctx) {
  const user = c.get('member')
  check(user, 'Sign in to continue.', 401)
  return user
}
// Names that would pass for the site's own are taken.
const handled = /^(?!(?:admin|moderator|openken|support|closed-\d+)$)[a-zA-Z0-9_-]{2,40}$/i
export const target = (next?: string) => (next && /^\/(?![\/\\])[!-~]*$/.test(next) ? next : '/papers')
// Where to go after signing in: the page asked for, or the one whose form was sent.
export function resume(c: Ctx) {
  const page = c.req.method === 'GET' ? c.req.url : c.req.header('referer')
  const { pathname, search } = new URL(page ?? '/papers', process.env.BETTER_AUTH_URL)
  return target(pathname + search)
}
// Everything the site keeps about someone, but for the files, which are at the addresses here.
const exported = `SELECT jsonb_build_object(
 'account',(SELECT jsonb_build_object('handle',m.handle,'name',m.name,'email',u.email,'joined',u."createdAt",'orcid',m.orcid,'emails',m.emails,
  'reputation',m.reputation) FROM members m LEFT JOIN "user" u ON u.id=m.auth_id WHERE m.id=$1),
 'papers',(SELECT coalesce(jsonb_agg(jsonb_build_object('url','/papers/'||paper||'/v'||number,'title',manifest::jsonb->'title',
  'published',created,'digest',digest) ORDER BY id),'[]') FROM editions WHERE owner=$1),
 'coauthored',(SELECT coalesce(jsonb_agg(jsonb_build_object('url','/papers/'||e.paper,'invited',c.invited,'joined',c.joined,
  'declined',c.declined) ORDER BY c.invited),'[]') FROM coauthors c JOIN entries e ON e.id=c.entry WHERE c.member=$1),
 'drafts',(SELECT coalesce(jsonb_agg(jsonb_build_object('url','/drafts/'||id,'title',manifest::jsonb->'title','saved',updated)
  ORDER BY updated),'[]') FROM drafts WHERE owner=$1),
 'comments',(SELECT coalesce(jsonb_agg(jsonb_build_object('url','/comments/'||f.id,'kind',f.kind,'quote',f.quote,'body',f.body,
  'removed',f.removed,'posted',f.created) ORDER BY f.id),'[]') FROM feed f WHERE f.author=$1 AND f.root IS NOT NULL),
 'votes',(SELECT coalesce(jsonb_agg(jsonb_build_object('url',CASE WHEN e.root IS NULL THEN '/papers/'||e.paper ELSE '/comments/'||e.id END,
  'vote',r.vote,'vouch',r.vouch=1) ORDER BY e.id),'[]') FROM reactions r JOIN entries e ON e.id=r.entry AND e.rev=r.rev
  WHERE r.actor=$1 AND (r.vote<>0 OR r.vouch<>0)),
 'reputation',(SELECT coalesce(jsonb_agg(jsonb_build_object('change',k.delta,'when',a.created) ORDER BY k.event),'[]')
  FROM reputation_log k JOIN activity a ON a.id=k.event WHERE k.account=$1),
 'following',(SELECT coalesce(jsonb_agg(b.slug ORDER BY b.slug),'[]') FROM subscriptions s JOIN boards b ON b.id=s.board WHERE s.account=$1),
 'following people',(SELECT coalesce(jsonb_agg(m.handle ORDER BY m.handle),'[]') FROM follows f JOIN members m ON m.id=f.followed WHERE f.follower=$1),
 'tokens',(SELECT coalesce(jsonb_agg(jsonb_build_object('name',name,'permissions',permissions,'created',created,'expires',expires,
  'used',used,'revoked',revoked) ORDER BY id),'[]') FROM tokens WHERE account=$1),
 'reports',(SELECT coalesce(jsonb_agg(jsonb_build_object('reason',reason,'detail',detail,'sent',created) ORDER BY id),'[]')
  FROM reports WHERE reporter=$1),
 'strikes',(SELECT coalesce(jsonb_agg(jsonb_build_object('reason',reason,'note',note,'given',created,'appeal',appeal,'answer',answer,
  'lifted',lifted) ORDER BY id),'[]') FROM strikes WHERE account=$1)
) AS data`
// Ends an account. What it published stays, under a name that says it is closed.
export async function close(pool: Pool, id: number) {
  for (const { id: draft } of await rows(pool, 'SELECT id FROM drafts WHERE owner=$1', id))
    await dropDraft(pool, id, draft)
  await tx(pool, async (db) => {
    const { auth_id } = await required(db, 'SELECT auth_id FROM members WHERE id=$1 FOR UPDATE', id)
    await db.query('UPDATE tokens SET revoked=now() WHERE account=$1 AND revoked IS NULL', [id])
    await db.query('DELETE FROM subscriptions WHERE account=$1', [id])
    await db.query('DELETE FROM follows WHERE follower=$1 OR followed=$1', [id])
    await db.query('DELETE FROM logins WHERE account=$1', [id])
    await db.query('DELETE FROM grants WHERE account=$1', [id])
    await db.query('DELETE FROM coauthors WHERE member=$1 AND joined IS NULL', [id])
    await disconnect(db, id)
    await db.query(
      "UPDATE members SET auth_id=NULL,handle='closed-'||id,name=NULL,moderator=false WHERE id=$1",
      [id],
    )
    await db.query('DELETE FROM verification WHERE identifier LIKE $1 OR value=$2', [
      '%' + auth_id,
      auth_id,
    ])
    for (const table of ['session', 'account'])
      await db.query(`DELETE FROM "${table}" WHERE "userId"=$1`, [auth_id])
    await db.query('DELETE FROM "user" WHERE id=$1', [auth_id])
  })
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
    // A mail app sends an unsubscribe on its own, with proof in the address.
    if (c.req.method === 'POST' && !/^\/(?:(?:api|unsubscribe)\/|mcp$)/.test(c.req.path)) {
      check(c.req.header('origin') === baseURL, 'Use a same-site form.', 403)
    }
    if (!/^\/(?:api\/|mcp$)/.test(c.req.path) && c.req.header('cookie')) {
      const { response: session, headers } = await auth.api.getSession({
        headers: c.req.raw.headers,
        returnHeaders: true,
      })
      // An active session is renewed, and the browser has to hear about it.
      cookies(c, headers)
      if (session) {
        const { id, name } = session.user
        const lookup =
          'SELECT id,handle,name,reputation,moderator,orcid,seen,barred(id) AS until FROM members WHERE auth_id=$1'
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
        // Someone who may not post can still sign out, change settings, appeal, and delete what is theirs.
        if (
          c.req.method === 'POST' &&
          !/^\/(logout|settings|tokens|strikes|unsubscribe)\b|\/delete$/.test(c.req.path)
        )
          welcome(profile?.until ?? null)
        c.set('newcomer', profile ? undefined : id)
        c.set('member', profile as Member | undefined)
        if (profile && c.req.method === 'GET' && c.req.header('accept')?.includes('text/html')) {
          const { items } = await inbox(pool, profile.id, profile.seen)
          c.set('unread', items.filter((item) => item.unread).length)
        }
      }
    }
    await next()
  })
  app.get('/api/me', async (c) => {
    const { handle, name, agent: token, permissions, expires } = await agent(c, pool)
    return c.json({ handle, name, token, permissions, expires })
  })
  const busy = 'Too many attempts. Wait a while and try again.'
  app.post('/api/login', async (c) => {
    await limit(pool, 'login ' + address(c), 20, 3600, busy)
    const { name } = (await c.req.json().catch(() => ({}))) as { name?: unknown }
    return c.json(await start(pool, name), 201)
  })
  app.post('/api/login/token', async (c) => {
    const { device } = (await c.req.json().catch(() => ({}))) as { device?: unknown }
    const made = await collect(pool, device)
    if (!made) return c.json({ pending: true }, 202)
    check(!('denied' in made), 'You did not allow it.', 403)
    return c.json(made)
  })
  app.post('/api/logout', async (c) => {
    const user = await agent(c, pool)
    await revoke(pool, user.id, user.key)
    return c.json({ ok: true })
  })
  app.get('/login', async (c) => {
    const user = member(c),
      asked = c.req.query('code')
    if (asked) await limit(pool, 'code ' + user.id, 30, 3600, busy)
    const login = asked && (await waiting(pool, asked))
    return view(c, 'login', { asked, login, code: login && spelled(login.code), permissions })
  })
  app.post('/login', async (c) => {
    const data = await c.req.formData(),
      allow = data.get('answer') === 'allow'
    await answer(pool, member(c), {
      code: data.get('code'),
      allow,
      name: data.get('name'),
      permissions: data.getAll('permissions'),
      days: data.get('days'),
    })
    return view(c, 'login', { done: allow ? 'allowed' : 'denied' })
  })
  const failed: Record<string, string> = {
    account_not_linked: 'That GitHub email already has an account here. Sign in with the email.',
    github: 'GitHub sign-in did not finish. Try again.',
    robot: 'The bot check did not pass. Try again.',
    INVALID_EMAIL: 'Check the email address.',
    INVALID_OTP: 'That code is wrong, or it was used already.',
    OTP_EXPIRED: 'That code has expired. Send a new one.',
    TOO_MANY_ATTEMPTS: 'That was too many wrong codes. Send a new one.',
    429: 'Too many attempts. Wait a minute and try again.',
  }
  const dead: Record<string, string> = {
    INVALID_OTP: 'That link was used already, or we sent a newer one.',
    OTP_EXPIRED: 'That link has expired.',
  }
  const sitekey = process.env.TURNSTILE_SITE_KEY
  function form(c: Ctx, name: string, fields: Record<string, unknown> = {}) {
    // Cloudflare's bot check runs from its own address.
    if (sitekey && ['signup', 'signin'].includes(name)) {
      const from = 'https://challenges.cloudflare.com'
      c.header(
        'Content-Security-Policy',
        `default-src 'self'; script-src 'self' ${from}; frame-src ${from}; style-src-attr 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
      )
    }
    const next = c.req.query('next')
    return view(c, name, { github, sitekey, next, ...fields })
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
  async function ask(c: Ctx, path: string, body?: Record<string, unknown>, cookie?: string) {
    const headers = new Headers({ Origin: baseURL, 'x-real-ip': address(c) })
    if (body) headers.set('Content-Type', 'application/json')
    const agent = c.req.header('user-agent')
    if (agent) headers.set('user-agent', agent)
    if (cookie) headers.set('cookie', cookie)
    const res = await auth.handler(
      new Request(baseURL + '/api/auth' + path, {
        method: body ? 'POST' : 'GET',
        headers,
        body: body && JSON.stringify(body),
      }),
    )
    if (res.ok) return { res, problem: undefined, code: undefined }
    const { code } = await res.json().catch(() => ({ code: '' }))
    c.status(res.status === 429 ? 429 : 400)
    return {
      res,
      code,
      problem: failed[code] ?? failed[res.status] ?? 'Check your details and try again.',
    }
  }
  // Sends one message with a link and a code, either of which signs its reader in. Someone new gets an account
  // from it, so a page never says whether an email has one.
  async function send(c: Ctx, email: string, joining: boolean) {
    check(
      mailing() || local(),
      'This copy of OpenKen has no email set up yet, so nobody can sign in.',
      503,
    )
    const from = address(c)
    if (from) await limit(pool, 'mail from ' + from, 20, 3600, busy)
    const often = 'We already sent several emails there. Use the newest one, or wait an hour.'
    await limit(pool, 'mail to ' + email, 5, 3600, often)
    const known = await first(pool, 'SELECT FROM "user" WHERE email=$1', email)
    const code = await auth.api.createVerificationOTP({ body: { email, type: 'sign-in' } })
    const link = new URL('/code', baseURL)
    for (const [key, value] of Object.entries({
      email,
      code,
      new: known ? '' : '1',
      next: c.req.query('next'),
    }))
      if (value) link.searchParams.set(key, value)
    await mail({
      to: email,
      subject: known ? 'Sign in to OpenKen' : 'Sign up for OpenKen',
      about:
        (known
          ? 'Open this link to sign in to OpenKen.'
          : joining
            ? 'Open this link to finish signing up for OpenKen.'
            : 'This email has no OpenKen account yet. Open this link to make one.') +
        ' It works once, for 15 minutes.',
      link: link.href,
      label: known ? 'Sign in' : 'Sign up',
      code,
    })
  }
  // A page that sends the message, and then the page to enter its code on.
  function entrance(name: 'signin' | 'signup') {
    app.get('/' + name, async (c) => {
      const error = c.req.query('error')
      const problem = error && failed[error === 'account_not_linked' ? error : 'github']
      const found = name === 'signup' ? await proven(c) : null
      return form(c, name, { problem, email: c.req.query('email'), found })
    })
    app.post('/' + name, async (c) => {
      const data = await c.req.formData(),
        email = clean(data.get('email'), 254).toLowerCase(),
        found = data.has('orcid') ? await proven(c) : null
      const refuse = (problem: string, status: 400 | 429 = 400) => {
        c.status(status)
        return form(c, name, { problem, email, found })
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return refuse(failed.INVALID_EMAIL)
      if (!(await human(c, data))) return refuse(failed.robot)
      try {
        await send(c, email, name === 'signup')
        setCookie(c, 'asked', hash(email), { ...hidden(), maxAge: 900 })
        if (found) await prove(c, { ...found, email })
      } catch (error) {
        if (error instanceof HTTPException && error.status === 429) return refuse(error.message, 429)
        throw error
      }
      return form(c, 'enter', { email, back: name, undelivered: undelivered(email) })
    })
  }
  const onward = (c: Ctx) => target(c.req.query('next'))
  app.get('/account', (c) =>
    c.redirect(c.req.url.replace('/account', '/signin').replace(baseURL, ''), 301),
  )
  entrance('signin')
  entrance('signup')
  // Signs in with the code from a message, which its link holds too, and goes on to the page asked for.
  async function admit(c: Ctx, email: string, otp: string, link: boolean) {
    const { res, problem, code } = await ask(c, '/sign-in/email-otp', { email, otp })
    if (problem)
      return form(c, 'enter', { problem: (link && dead[code]) || problem, spent: link, email })
    cookies(c, res.headers)
    deleteCookie(c, 'asked', { path: '/' })
    const found = await proven(c)
    return c.redirect(found?.email === email ? url('/orcid/done', { next: onward(c) }) : onward(c), 303)
  }
  // The link in the message signs in at once in the browser that asked for it. Anywhere else it takes a click, because
  // mail scanners open links too, and a link from a stranger signs in to the stranger's account.
  app.get('/code', async (c) => {
    if (c.get('member')) return c.redirect(onward(c), 303)
    const email = c.req.query('email'),
      code = c.req.query('code')
    if (!email) return c.redirect('/signin', 303)
    if (code && getCookie(c, 'asked') === hash(email)) return admit(c, email, code, true)
    return form(c, 'enter', { email, code, joining: c.req.query('new') })
  })
  app.post('/code', async (c) => {
    const data = await c.req.formData(),
      email = clean(data.get('email'), 254).toLowerCase(),
      otp = clean(data.get('code'), 40).replace(/\s/g, '')
    return admit(c, email, otp, data.has('link'))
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
    const drafts = await rows(
      pool,
      "SELECT *,updated+interval '90 days' AS until FROM drafts WHERE owner=$1 ORDER BY updated DESC",
      user.id,
    )
    const papers = await rows(
      pool,
      "SELECT * FROM editions WHERE owner=$1 AND manifest<>'{}' ORDER BY id DESC",
      user.id,
    )
    return view(c, 'workspace', {
      drafts: drafts.map((r) => [r, unpack(r)]),
      allowed: await allowance(pool, user),
      papers: papers.map((r) => ({ ...unpack(r), posted: r.created.toISOString().slice(0, 10) })),
    })
  })
  app.post('/drafts/:id/delete', async (c) => {
    await dropDraft(pool, member(c).id, c.req.param('id'))
    return c.redirect('/workspace', 303)
  })
  app.get('/settings', async (c) => {
    return settings(c)
  })
  async function settings(c: Ctx, fields: Record<string, unknown> = {}) {
    const user = member(c)
    const login = await required(
      pool,
      `SELECT u.email,m.emails,EXISTS(SELECT FROM account WHERE "userId"=u.id AND "providerId"='github') AS github
 FROM "user" u JOIN members m ON m.auth_id=u.id WHERE m.id=$1`,
      user.id,
    )
    return view(c, 'settings', {
      permissions,
      login,
      mailing: mailing(),
      tokens: await held(pool, user.id),
      strikes: await standing(pool, user.id),
      ...fields,
    })
  }
  app.post('/settings/email', async (c) => {
    const user = member(c),
      data = await c.req.formData(),
      email = clean(data.get('email'), 254).toLowerCase()
    await limit(pool, 'mail by ' + user.id, 5, 3600, busy)
    const cookie = c.req.header('cookie')
    const { problem } = await ask(c, '/email-otp/request-email-change', { newEmail: email }, cookie)
    if (problem) return settings(c, { problem, wanted: email })
    return view(c, 'enter', { email, changing: true, undelivered: undelivered(email) })
  })
  app.post('/settings/email/code', async (c) => {
    const user = member(c),
      data = await c.req.formData(),
      email = clean(data.get('email'), 254).toLowerCase(),
      otp = clean(data.get('code'), 40).replace(/\s/g, '')
    const before = await required(
      pool,
      'SELECT u.email FROM "user" u JOIN members m ON m.auth_id=u.id WHERE m.id=$1',
      user.id,
    )
    const body = { newEmail: email, otp }
    const { res, problem } = await ask(c, '/email-otp/change-email', body, c.req.header('cookie'))
    if (problem) return view(c, 'enter', { problem, email, changing: true })
    cookies(c, res.headers)
    await mail({
      to: before.email,
      subject: 'Your OpenKen email was changed',
      about: `@${user.handle} on OpenKen now signs in with ${email}, and not with this address.`,
      ignore: legal() ? `If this wasn't you, write to ${legal()!.contact} at once.` : '',
    }).catch((e) => console.error('Mail', e.message))
    return settings(c, { notice: 'You sign in with ' + email + ' now.' })
  })
  app.post('/settings/sessions', async (c) => {
    member(c)
    await auth.api.revokeOtherSessions({ headers: c.req.raw.headers })
    return settings(c, { notice: 'You are signed out everywhere else.' })
  })
  app.post('/settings/close', async (c) => {
    const user = member(c),
      typed = clean((await c.req.formData()).get('handle'), 41, true)
    if (typed.replace(/^@/, '').toLowerCase() !== user.handle.toLowerCase()) {
      c.status(400)
      return settings(c, { closing: 'Type your handle to close your account.' })
    }
    await close(pool, user.id)
    cookies(c, (await auth.api.signOut({ headers: c.req.raw.headers, asResponse: true })).headers)
    return view(c, 'closed', { g: {}, uid: undefined })
  })
  app.get('/inbox', async (c) => {
    // From a link in an email. Whoever opens one has read what the email said.
    if (c.req.query('next')) {
      const reader = c.get('member')
      if (reader)
        await pool.query('UPDATE members SET seen=greatest(seen,mailed) WHERE id=$1', [reader.id])
      return c.redirect(onward(c), 303)
    }
    const user = member(c) as Member & { seen: number }
    const page = await inbox(pool, user.id, user.seen, integer(c.req.query('before') || 0))
    if (page.items.some((item) => item.unread))
      await pool.query('UPDATE members SET seen=greatest(seen,$2) WHERE id=$1', [
        user.id,
        page.items[0].id,
      ])
    return view(c, 'inbox', { ...page, unread: 0 })
  })
  app.get('/api/inbox', async (c) => {
    const user = await agent(c, pool)
    const { items, next } = await inbox(pool, user.id, 0, integer(c.req.query('before') || 0))
    return c.json({
      inbox: items.map((n) => ({
        id: n.id,
        kind: n.kind === 'comment' && n.answer ? 'answer' : n.kind,
        paper: n.paper,
        version: n.kind === 'paper' ? n.rev : n.number,
        title: n.title,
        comment: n.root ? n.entry : null,
        body: n.kind === 'comment' ? n.body : null,
        handle: n.handle,
        agent: n.agent,
        created: n.created,
        ...(n.kind === 'review' ? { result: (n.data as { result: string }).result } : {}),
      })),
      next,
    })
  })
  app.get('/settings/export', async (c) => {
    const user = member(c)
    await often(pool, user, 'export')
    const { data } = await required(pool, exported, user.id)
    return download(
      c,
      `openken-${user.handle}.json`,
      Buffer.from(JSON.stringify(data, null, 2)),
      'application/json',
    )
  })
  app.post('/settings', async (c) => {
    const name = clean((await c.req.formData()).get('name'), 120)
    await pool.query('UPDATE members SET name=$1 WHERE id=$2', [name, member(c).id])
    return c.redirect('/settings', 303)
  })
  app.post('/tokens', async (c) => {
    const user = member(c),
      form = await c.req.formData()
    await often(pool, user, 'token')
    const token = await issue(pool, user.id, {
      name: form.get('name'),
      permissions: form.getAll('permissions'),
      days: form.get('days'),
    })
    return view(c, 'token', { token, name: form.get('name') })
  })
  app.post('/tokens/:id/revoke', async (c) => {
    await revoke(pool, member(c).id, integer(c.req.param('id')))
    return c.redirect('/settings#tokens', 303)
  })
  return async (c: Ctx, account: string) =>
    cookies(c, (await auth.api.admit({ body: { account }, asResponse: true })).headers)
}
