import { createHash } from 'node:crypto'
import type { Hono } from 'hono'
import { cors } from 'hono/cors'
import type { Pool } from 'pg'
import { member } from './accounts.ts'
import { known, listed, reaches, register } from './apps.ts'
import { check, hash, nonce, rows } from './db.ts'
import type { Member } from './entries.ts'
import { limit, often } from './limits.ts'
import { chosen, issue, permissions, spare, usual } from './tokens.ts'
import { view, type Ctx, type Env } from './views.ts'

// How an app such as Claude or ChatGPT gets a token. It sends someone to /connect with what it wants, they say what it may
// do, and it trades the code it gets back for a token like any other, which is in their settings from then on.
const lasts = 300

export const site = () => new URL(process.env.BETTER_AUTH_URL!).origin
// Where an app that was refused learns how to ask.
export const guide = () => site() + '/.well-known/oauth-protected-resource/mcp'

// What an app needed when it was last refused, by whose account it used. Some apps then ask for the same permissions as
// before, and the page could not say which one is new.
const needed = new Map<number, { names: string[]; until: number }>()
export function lacking(account: number, names: string[]) {
  const now = Date.now()
  for (const [id, { until }] of needed) if (until < now) needed.delete(id)
  needed.set(account, { names, until: now + 600000 })
}

export function oauth(app: Hono<Env>, pool: Pool) {
  const origin = site()
  app.use('/.well-known/*', cors({ origin: '*', maxAge: 86400 }))
  app.on(
    'GET',
    ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'],
    (c) =>
      c.json({
        resource: origin + '/mcp',
        resource_name: 'OpenKen',
        resource_documentation: origin + '/cli#agents',
        authorization_servers: [origin],
        bearer_methods_supported: ['header'],
        scopes_supported: usual,
      }),
  )
  app.get('/.well-known/oauth-authorization-server', (c) =>
    c.json({
      issuer: origin,
      authorization_endpoint: origin + '/connect',
      token_endpoint: origin + '/api/oauth/token',
      registration_endpoint: origin + '/api/oauth/register',
      scopes_supported: Object.keys(permissions),
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code'],
      token_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      service_documentation: origin + '/cli#agents',
    }),
  )

  // What an app asks for. A mistake in it is shown here and never sent back, because the app could be anyone, and this site
  // would then pass its visitors on to wherever a link says.
  async function request(c: Ctx, user: Member) {
    const { client_id: id = '', redirect_uri: back = '', ...asked } = c.req.query()
    await limit(pool, 'app ' + user.id, 120, 3600)
    const from = await known(id)
    check(from, 'OpenKen could not check which app sent you here. Go back to it and try again.')
    const to = reaches(back)
    check(to && listed(from, back), 'This app asked to be answered at an address that is not its own.')
    check(
      asked.response_type === 'code' &&
        asked.code_challenge_method === 'S256' &&
        /^[\w-]{43}$/.test(asked.code_challenge ?? ''),
      'This app asked in a way OpenKen does not support. An update may fix it.',
    )
    // A token for this site must not end up at a server that only says it is this one.
    check(
      [origin + '/mcp', origin + '/', origin].includes(asked.resource ?? ''),
      'This app wants to connect to something other than OpenKen.',
    )
    const wanted = (asked.scope ?? '').split(' ').filter((name) => Object.hasOwn(permissions, name)),
      refused = needed.get(user.id)
    return {
      ...{ id, back, to, from, asked },
      wanted: [
        ...(wanted.length ? wanted : usual),
        ...(refused && refused.until > Date.now() ? refused.names : []),
      ],
    }
  }
  app.get('/connect', async (c) => {
    const { from, to, wanted } = await request(c, member(c))
    // The answer goes to the app, which may pass it on to another address. The policy for the other pages stops a form there.
    const policy = c.res.headers.get('content-security-policy')!
    c.header('Content-Security-Policy', policy.replace("; form-action 'self'", ''))
    return view(c, 'connect', { name: from.name, site: to.site, permissions, wanted })
  })
  app.post('/connect', async (c) => {
    const user = member(c),
      { id, back, to, asked } = await request(c, user),
      data = await c.req.formData()
    const answer: Record<string, string> = { error: 'access_denied' }
    if (data.get('answer') === 'allow') {
      const { name, permissions, days } = chosen({
        name: data.get('name'),
        permissions: data.getAll('permissions'),
        days: data.get('days'),
      })
      await often(pool, user, 'token')
      await spare(pool, user.id)
      await pool.query('DELETE FROM grants WHERE expires<now()')
      delete answer.error
      needed.delete(user.id)
      answer.code = nonce(32)
      await pool.query(
        `INSERT INTO grants(code,account,app,back,challenge,name,permissions,days,expires)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,now()+make_interval(secs=>$9))`,
        [hash(answer.code), user.id, id, back, asked.code_challenge, name, permissions, days, lasts],
      )
    }
    for (const [key, value] of Object.entries({ ...answer, state: asked.state, iss: origin }))
      if (value !== undefined) to.url.searchParams.set(key, value)
    return c.redirect(to.url.href, 303)
  })

  const refuse = (c: Ctx, error: string, description: string) =>
    c.json({ error, error_description: description }, 400)
  app.post('/api/oauth/token', async (c) => {
    const sent = (await c.req.parseBody().catch(() => ({}))) as Record<string, string | undefined>
    if (sent.grant_type !== 'authorization_code')
      return refuse(c, 'unsupported_grant_type', 'Send grant_type=authorization_code.')
    const { code, client_id: id, code_verifier: verifier, redirect_uri: back } = sent
    if (![code, id, verifier].every((value) => value && typeof value === 'string'))
      return refuse(c, 'invalid_request', 'Send code, client_id, and code_verifier.')
    // Whoever sends the wrong proof has used the code up.
    const [grant] = await rows(
      pool,
      'DELETE FROM grants WHERE code=$1 RETURNING *,expires<now() AS late',
      hash(code!),
    )
    if (
      !grant ||
      grant.late ||
      grant.app !== id ||
      (back !== undefined && grant.back !== back) ||
      grant.challenge !== createHash('sha256').update(verifier!).digest('base64url')
    )
      return refuse(c, 'invalid_grant', 'This code is wrong, used, or expired. Connect again.')
    return c.json({
      access_token: await issue(pool, grant.account, grant as never),
      token_type: 'Bearer',
      ...(Number(grant.days) && { expires_in: Number(grant.days) * 86400 }),
      scope: grant.permissions.join(' '),
    })
  })
  app.post('/api/oauth/register', async (c) => {
    const made = register(await c.req.json().catch(() => null))
    if (!made)
      return refuse(
        c,
        'invalid_redirect_uri',
        'Send redirect_uris: https, on the same device, or your app’s.',
      )
    return c.json(
      {
        client_id: made.id,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: made.name || undefined,
        redirect_uris: made.backs,
        grant_types: ['authorization_code'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      },
      201,
    )
  })
}
