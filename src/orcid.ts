import type { Hono } from 'hono'
import { deleteCookie, getCookie, getSignedCookie, setCookie, setSignedCookie } from 'hono/cookie'
import type { Pool } from 'pg'
import { member, target } from './accounts.ts'
import { check, clean, first, hash, nonce, required, type DB } from './db.ts'
import type { Member } from './entries.ts'
import { url, type Ctx, type Env } from './views.ts'

// Takes someone's iD off their account. For 30 days nobody else's account can have it.
export const disconnect = (db: DB, id: number) =>
  db.query(
    `WITH had AS (SELECT id,orcid FROM members WHERE id=$1 AND orcid IS NOT NULL FOR UPDATE),
 kept AS (INSERT INTO rested SELECT encode(sha256(orcid::bytea),'hex'),id,now()+interval '30 days' FROM had
  ON CONFLICT(orcid) DO UPDATE SET account=excluded.account,until=excluded.until)
 UPDATE members m SET orcid=NULL FROM had WHERE m.id=had.id`,
    [id],
  )
export const orcid = () => !!(process.env.ORCID_CLIENT_ID && process.env.ORCID_CLIENT_SECRET)
// Someone ORCID named who has no account here yet. Their browser carries that while they confirm an email, for as long as the
// message to it works. Once they have given an email, only an account with that one gets the iD.
type Proven = { orcid: string; name: string | null; until: number; email?: string }
const lasting = 1800
export const prove = (c: Ctx, found: Omit<Proven, 'until'>) =>
  setSignedCookie(
    c,
    'proven',
    JSON.stringify({ ...found, until: Date.now() + lasting * 1000 }),
    process.env.BETTER_AUTH_SECRET!,
    { ...hidden(), maxAge: lasting },
  )
export async function proven(c: Ctx) {
  const said = orcid() && (await getSignedCookie(c, process.env.BETTER_AUTH_SECRET!, 'proven'))
  const found = said ? (JSON.parse(said) as Proven) : null
  return found && found.until > Date.now() ? found : null
}
export const hidden = () => ({
  path: '/',
  httpOnly: true,
  sameSite: 'Lax' as const,
  secure: process.env.BETTER_AUTH_URL!.startsWith('https'),
})

// Someone proves an ORCID iD is theirs by signing in to ORCID, which then tells us the iD. Nothing else is asked for. It signs
// them in when it is on an account, and goes on theirs when they are signed in already.
export function verification(
  app: Hono<Env>,
  pool: Pool,
  connected: (pool: Pool, user: Member) => Promise<unknown>,
  admit: (c: Ctx, account: string) => Promise<void>,
) {
  const at = (path: string) => (process.env.ORCID_URL ?? 'https://orcid.org') + path,
    back = new URL('/orcid/return', process.env.BETTER_AUTH_URL).href
  async function connect(user: Member, found: Pick<Proven, 'orcid' | 'name'>) {
    const rested = await first(
      pool,
      'SELECT until FROM rested WHERE orcid=$1 AND account<>$2 AND until>now()',
      ...[hash(found.orcid), user.id],
    )
    check(
      !rested,
      `That ORCID iD was on another account until recently. You can connect it after ${rested?.until.toISOString().slice(0, 10)}.`,
      409,
    )
    const saved = await pool.query(
      `UPDATE members SET orcid=$2,name=coalesce(name,$3) WHERE id=$1
 AND NOT EXISTS(SELECT FROM members WHERE orcid=$2 AND id<>$1)`,
      [user.id, found.orcid, found.name],
    )
    check(saved.rowCount, 'That ORCID iD is on another account.', 409)
    await connected(pool, user).catch((e: Error) => console.error('Claim', e.message))
  }
  app.get('/orcid', (c) => {
    check(orcid(), 'Nothing is at this address.', 404)
    const state = nonce()
    setCookie(c, 'orcid', state + ' ' + target(c.req.query('next')), { ...hidden(), maxAge: 900 })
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
    const user = c.get('member'),
      { code, state } = c.req.query(),
      [, asked, next] = /^(\S+) (.*)$/.exec(getCookie(c, 'orcid') ?? '') ?? []
    check(state && state === asked, 'That sign-in has expired. Start again.')
    deleteCookie(c, 'orcid', { path: '/' })
    // They changed their mind.
    if (!code) return c.redirect(user ? '/settings#orcid' : url('/signin', { next }), 303)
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
    const said = res instanceof Response && res.ok ? await res.json().catch(() => null) : null
    if (!said?.orcid)
      console.error('ORCID', res instanceof Response ? res.status : (res.cause ?? res.message))
    check(/^(\d{4}-){3}\d{3}[\dX]$/.test(said?.orcid), 'ORCID did not answer. Try again.')
    const found = {
      orcid: said.orcid as string,
      name:
        typeof said.name === 'string' && said.name.trim() ? clean(said.name.slice(0, 120), 120) : null,
    }
    if (user) {
      await connect(user, found)
      return c.redirect('/settings#orcid', 303)
    }
    const known = await first(pool, 'SELECT auth_id FROM members WHERE orcid=$1', found.orcid)
    if (known) {
      await admit(c, known.auth_id)
      return c.redirect(next, 303)
    }
    await prove(c, found)
    return c.redirect(url('/signup', { next }), 303)
  })
  // Where someone who came from ORCID goes on to once they have confirmed their email and have an account.
  app.get('/orcid/done', async (c) => {
    const user = member(c),
      found = await proven(c),
      next = target(c.req.query('next'))
    if (!found?.email) return c.redirect(next, 303)
    const { email } = await required(
      pool,
      'SELECT u.email FROM "user" u JOIN members m ON m.auth_id=u.id WHERE m.id=$1',
      user.id,
    )
    deleteCookie(c, 'proven', { path: '/' })
    if (email === found.email) await connect(user, found)
    return c.redirect(next, 303)
  })
  app.post('/settings/orcid', async (c) => {
    await disconnect(pool, member(c).id)
    return c.redirect('/settings#orcid', 303)
  })
}
