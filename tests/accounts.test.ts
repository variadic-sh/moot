import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { text } from 'node:stream/consumers'
import { createApp } from '../src/app.ts'
import { nonce, required } from '../src/db.ts'
import { sweep } from '../src/sweep.ts'
import { app, dir, form, jar, origin, pool, prefix, req, signup } from './help.ts'

after(() => pool.end())

test('sign-in limits one visitor at a time and says what went wrong', async () => {
  const mode = process.env.NODE_ENV
  process.env.NODE_ENV = 'production'
  const live = createApp(pool)
  process.env.NODE_ENV = mode
  const email = prefix + 'limits@example.com',
    password = nonce()
  const send = (from: string, path: string, fields: Record<string, string> = {}) =>
    live.request(origin + path + '?next=' + encodeURIComponent('/papers?q=a%20b'), {
      method: 'POST',
      headers: { origin, 'x-real-ip': from },
      body: form({ email, password, ...fields }),
    })
  const joined = await send('203.0.113.1', '/signup')
  assert.equal(joined.headers.get('location'), '/handle?next=%2Fpapers%3Fq%3Da%2520b')
  const { ipAddress } = await required(
    pool,
    'SELECT s."ipAddress" FROM session s JOIN "user" u ON u.id=s."userId" WHERE u.email=$1',
    email,
  )
  assert.equal(ipAddress, '203.0.113.1')
  assert.match(await (await send('203.0.113.2', '/signup')).text(), /already has an account/)
  let last
  for (let n = 0; n < 4; n++)
    last = await send('203.0.113.3', '/signin', { password: 'wrong ' + password })
  assert.equal(last?.status, 429)
  assert.match(await last!.text(), /Too many attempts/)
  const inside = await send('203.0.113.4', '/signin')
  assert.equal(inside.headers.get('location'), '/papers?q=a%20b')
  assert.equal(
    (await send('203.0.113.5', '/signup', { email: 'w' + email, password: 'x'.repeat(256) })).status,
    303,
  )
  assert.match(
    await (await req('/signin?error=account_not_linked')).text(),
    /already has an account here/,
  )
})

test('signing in and signing up are separate, and neither asks for more than an email and a password', async () => {
  const fields = async (path: string) =>
    [...(await (await req(path)).text()).matchAll(/<input name="(\w+)" type="(?:email|password)"/g)].map(
      ([, name]) => name,
    )
  assert.deepEqual(await fields('/signin'), ['email', 'password'])
  assert.deepEqual(await fields('/signup'), ['email', 'password'])
  assert.equal((await req('/account?next=/new')).headers.get('location'), '/signin?next=/new')
  for (const path of ['sign-up/email', 'sign-in/email', 'request-password-reset'])
    assert.equal(
      (await req('/api/auth/' + path, { email: 'a@example.com', password: nonce() })).status,
      404,
    )
})

test('with mail set up, a new account confirms its email, and a forgotten password is replaced', async () => {
  const mail: { to: string; subject: string; text: string }[] = []
  const post = createServer(async (r, res) => {
    mail.push(JSON.parse(await text(r)))
    res.end('{}')
  })
  await new Promise<void>((done) => post.listen(0, '127.0.0.1', () => done()))
  process.env.EDGE_URL = 'http://127.0.0.1:' + (post.address() as AddressInfo).port
  process.env.EDGE_KEY = 'key'
  try {
    const live = createApp(pool)
    const send = (path: string, body?: FormData, cookie = '') =>
      live.request(origin + path, { method: body ? 'POST' : 'GET', headers: { origin, cookie }, body })
    const email = prefix + 'mail@example.com',
      password = nonce()
    const link = () => /^http\S+$/m.exec(mail.at(-1)!.text)![0].slice(origin.length)
    const joined = await send('/signup', form({ email, password }))
    assert.match(await joined.text(), /Check your email/)
    assert.match(
      await (await send('/signin', form({ email, password }))).text(),
      /Confirm your email first/,
    )
    const confirmed = await send(link())
    assert.equal(confirmed.headers.get('location'), '/papers')
    assert.equal(dir(await send('/papers', undefined, jar(confirmed))), '/handle?next=%2Fpapers')
    assert.match(
      await (await send('/signup', form({ email, password: nonce() }))).text(),
      /Check your email/,
    )
    assert.equal(mail.at(-1)!.subject, 'You already have an OpenKen account')

    await send('/forgot', form({ email }))
    const token = new URL(link(), origin).searchParams.get('token')!
    const chosen = nonce()
    assert.match(
      await (await send('/reset', form({ token, password: chosen }))).text(),
      /password is changed/,
    )
    assert.match(await (await send('/reset', form({ token, password: nonce() }))).text(), /expired/)
    assert.match(
      await (await send('/signin', form({ email, password }))).text(),
      /Wrong email or password/,
    )
    assert.equal((await send('/signin', form({ email, password: chosen }))).status, 303)
    const sent = mail.length
    assert.match(
      await (await send('/forgot', form({ email: 'nobody@example.com' }))).text(),
      /Check your email/,
    )
    assert.equal(mail.length, sent)
    assert(mail.every((m) => m.to === email))
  } finally {
    delete process.env.EDGE_URL
    delete process.env.EDGE_KEY
    post.close()
  }
})

test('an active session is renewed in the browser, and signing in returns to the page it interrupted', async () => {
  const handle = prefix + 'renew'
  const member = await signup(handle)
  await pool.query(
    `UPDATE session SET "expiresAt"=now()+interval '5 days' WHERE "userId"=(SELECT auth_id FROM members WHERE handle=$1)`,
    [handle],
  )
  assert.match(
    (await member('/papers')).headers.get('set-cookie') ?? '',
    /session_token=.*Max-Age=604800/i,
  )
  assert.equal((await member('/papers')).headers.get('set-cookie'), null)
  const next = async (path: string, body?: FormData, referer?: string) =>
    new URL(dir(await req(path, body, referer ? { referer } : {})), origin).searchParams.get('next')
  assert.equal(await next('/new?board=physics'), '/new?board=physics')
  assert.equal(
    await next('/comments/1/edit', form({ body: 'x' }), origin + '/comments?kind=Question'),
    '/comments?kind=Question',
  )
  assert.equal(await next('/comments/1/edit', form({ body: 'x' })), '/papers')
})

test('an address with nothing at it answers in kind', async () => {
  const page = await req('/nope'),
    api = await req('/api/nope')
  assert.deepEqual([page.status, api.status], [404, 404])
  assert.match(await page.text(), /<title>Not found[^]*Nothing is at this address/)
  assert.deepEqual(await api.json(), { error: 'Nothing is at this address.' })
})

test('a real name goes on papers, and everywhere else someone is their handle', async () => {
  const http = await signup(prefix + 'named')
  const made = dir(
    await http('/new', form({ source: 'One line.', boards: 'Physics', byline: 'W. Example' })),
  )
  const { digest } = await required(
    pool,
    'SELECT digest FROM drafts WHERE id=$1',
    made.split('/').at(-1),
  )
  const go = form({ digest, approve: 'yes' })
  assert.equal((await http(made + '/publish', go)).status, 403)
  go.set('name', 'Wren Example')
  const paper = dir(await http(made + '/publish', go))
  assert.match(
    await (await req(paper)).text(),
    new RegExp('Wren Example, <a href="/people/' + prefix + 'named">'),
  )
  assert.equal(dir(await http('/settings', form({ name: 'Wren E. Example' }))), '/settings')
  assert.match(await (await http('/settings')).text(), /value="Wren E\. Example"/)
  // A handle is no name for an author.
  const bare = await signup(prefix + 'bare')
  const other = dir(await bare('/new', form({ source: 'One line.', boards: 'Physics' })))
  const row = await required(pool, 'SELECT digest FROM drafts WHERE id=$1', other.split('/').at(-1))
  assert.match(await (await bare(other)).text(), /Give the authors’ full names/)
  const refused = await bare(
    other + '/publish',
    form({ digest: row.digest, approve: 'yes', name: 'B. Example' }),
  )
  assert.equal(refused.status, 400)
})
test('old sign-ins, and people who signed up and never came back, are not kept', async () => {
  const kept = await signup(prefix + 'stays')
  const email = prefix + 'left@example.com'
  await req('/signup', form({ email, password: nonce() }))
  const count = async (sql: string, ...args: unknown[]) => (await pool.query(sql, args)).rowCount
  const left = 'SELECT FROM "user" WHERE email=$1'
  await sweep(pool)
  assert.equal(await count(left, email), 1)
  await pool.query(`UPDATE "user" SET "createdAt"=now()-interval '31 days' WHERE email = ANY($1)`, [
    [email, prefix + 'stays@example.com'],
  ])
  await sweep(pool)
  assert.equal(await count(left, email), 0)
  assert.equal((await kept('/settings')).status, 200)
  const mine = `FROM session s JOIN members m ON m.auth_id=s."userId" WHERE m.handle='${prefix}stays'`
  await pool.query(
    `UPDATE session SET "expiresAt"=now()-interval '1 minute' WHERE id IN (SELECT s.id ${mine})`,
  )
  await sweep(pool)
  assert.equal(await count('SELECT ' + mine), 0)
})
