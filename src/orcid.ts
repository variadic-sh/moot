import type { Hono } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import type { Pool } from 'pg'
import { member } from './accounts.ts'
import { check, clean, nonce } from './db.ts'
import type { Member } from './entries.ts'
import type { Env } from './views.ts'

export const orcid = () => !!(process.env.ORCID_CLIENT_ID && process.env.ORCID_CLIENT_SECRET)
// Someone proves an ORCID iD is theirs by signing in to ORCID, which then tells us the iD. Nothing else is asked for.
export function verification(
  app: Hono<Env>,
  pool: Pool,
  connected: (pool: Pool, user: Member) => Promise<unknown>,
) {
  const at = (path: string) => (process.env.ORCID_URL ?? 'https://orcid.org') + path,
    back = new URL('/orcid/return', process.env.BETTER_AUTH_URL).href
  app.get('/orcid', (c) => {
    member(c)
    check(orcid(), 'Nothing is at this address.', 404)
    const state = nonce()
    setCookie(c, 'orcid', state, {
      path: '/orcid',
      httpOnly: true,
      sameSite: 'Lax',
      secure: back.startsWith('https'),
      maxAge: 900,
    })
    const query = new URLSearchParams({
      client_id: process.env.ORCID_CLIENT_ID!,
      response_type: 'code',
      scope: '/authenticate',
      redirect_uri: back,
      state,
    })
    return c.redirect(at('/oauth/authorize?' + query))
  })
  app.get('/orcid/return', async (c) => {
    const user = member(c),
      { code, state } = c.req.query()
    check(
      state && state === getCookie(c, 'orcid'),
      'That sign-in has expired. Start again from Settings.',
    )
    deleteCookie(c, 'orcid', { path: '/orcid' })
    if (!code) return c.redirect('/settings#orcid', 303)
    const res = await fetch(at('/oauth/token'), {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body: new URLSearchParams({
        client_id: process.env.ORCID_CLIENT_ID!,
        client_secret: process.env.ORCID_CLIENT_SECRET!,
        grant_type: 'authorization_code',
        redirect_uri: back,
        code,
      }),
      signal: AbortSignal.timeout(15000),
    }).catch((e: Error) => e)
    const found = res instanceof Response && res.ok ? await res.json().catch(() => null) : null
    if (!found?.orcid)
      console.error('ORCID', res instanceof Response ? res.status : (res.cause ?? res.message))
    check(/^(\d{4}-){3}\d{3}[\dX]$/.test(found?.orcid), 'ORCID did not answer. Try again.')
    const name =
      typeof found.name === 'string' && found.name.trim() ? clean(found.name.slice(0, 120), 120) : null
    const saved = await pool.query(
      `UPDATE members SET orcid=$2,name=coalesce(name,$3) WHERE id=$1
 AND NOT EXISTS(SELECT FROM members WHERE orcid=$2 AND id<>$1)`,
      [user.id, found.orcid, name],
    )
    check(saved.rowCount, 'That ORCID iD is on another account.', 409)
    await connected(pool, user).catch((e: Error) => console.error('Claim', e.message))
    return c.redirect('/settings#orcid', 303)
  })
  app.post('/settings/orcid', async (c) => {
    await pool.query('UPDATE members SET orcid=NULL WHERE id=$1', [member(c).id])
    return c.redirect('/settings#orcid', 303)
  })
}
