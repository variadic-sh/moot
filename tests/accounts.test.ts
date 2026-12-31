import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { Hono } from 'hono'
import type { AddressInfo } from 'node:net'
import { text } from 'node:stream/consumers'
import { createApp } from '../src/app.ts'
import { required } from '../src/db.ts'
import { undelivered } from '../src/mail.ts'
import { sweep } from '../src/sweep.ts'
import { change, today } from '../src/views.ts'
import { dir, enter, form, jar, origin, pool, prefix, req, signup } from './help.ts'

after(() => pool.end())

// Visitors, at addresses no earlier run used.
const net = '10.' + randomBytes(2).join('.') + '.'
// A site that sends email, and what it sent.
async function mailed(
  run: (live: Hono<any>, mail: { to: string; subject: string; text: string }[]) => Promise<void>,
) {
  const mail: { to: string; subject: string; text: string }[] = []
  const post = createServer(async (r, res) => {
    mail.push(JSON.parse(await text(r)))
    res.end('{}')
  })
  await new Promise<void>((done) => post.listen(0, '127.0.0.1', () => done()))
  const mode = process.env.NODE_ENV
  process.env.EDGE_URL = 'http://127.0.0.1:' + (post.address() as AddressInfo).port
  process.env.EDGE_KEY = 'key'
  process.env.NODE_ENV = 'production'
  try {
    const live = createApp(pool)
    process.env.NODE_ENV = mode
    await run(live, mail)
  } finally {
    process.env.NODE_ENV = mode
    delete process.env.EDGE_URL
    delete process.env.EDGE_KEY
    post.close()
  }
}

test('signing in and signing up are separate pages, and each asks for an email and nothing else', async () => {
  for (const path of ['/signin', '/signup']) {
    const html = await (await req(path)).text()
    const [main] = /<main[^]*<\/main>/.exec(html)!
    assert.deepEqual(
      [...main.matchAll(/<input[^>]* name="(\w+)"/g)].map(([, name]) => name),
      ['email'],
    )
  }
  assert.equal((await req('/account?next=/new')).headers.get('location'), '/signin?next=/new')
  for (const path of ['sign-up/email', 'sign-in/email-otp', 'email-otp/send-verification-otp'])
    assert.equal((await req('/api/auth/' + path, { email: 'a@example.com', otp: '1' })).status, 404)
  assert.match(
    await (await req('/signin?error=account_not_linked')).text(),
    /already has an account here/,
  )
})

test('an emailed link or code signs someone in once, and makes an account for someone new', () =>
  mailed(async (live, mail) => {
    const send = (path: string, body?: FormData, cookie = '') =>
      live.request(origin + path, {
        method: body ? 'POST' : 'GET',
        headers: { origin, cookie, 'x-real-ip': net + '1' },
        body,
      })
    const email = prefix + 'mail@example.com',
      next = '?next=' + encodeURIComponent('/papers?q=a%20b')
    const link = () => /^http\S+$/m.exec(mail.at(-1)!.text)![0].slice(origin.length)
    const code = () => /code(?: there)?: (\d{6})$/im.exec(mail.at(-1)!.text)![1]
    const page = async (path: string, body?: FormData) => (await send(path, body)).text()

    const joined = await page('/signup' + next, form({ email: email.toUpperCase() }))
    assert.match(joined, /Check your email/)
    assert(!joined.includes(code()), 'The page gives the code away.')
    assert.match(mail[0].text, /finish signing up/)
    assert.equal(mail[0].subject, 'Sign up for Moot')
    // A mail scanner that opens the link does not use it up.
    for (let n = 0; n < 2; n++) assert.match(await page(link()), new RegExp('signing up as <b>' + email))
    const used = form({ email, code: code().replace(/(...)/, '$1 ') })
    const target = link().replace(/email=[^&]*&code=\d+&new=1&/, '')
    const entered = await send(target, used)
    assert.equal(entered.headers.get('location'), '/papers?q=a%20b')
    const mine = jar(entered)
    assert.equal(dir(await send('/papers', undefined, mine)), '/handle?next=%2Fpapers')
    await send('/handle', form({ handle: prefix + 'mail' }), mine)
    assert.equal(dir(await send(link(), undefined, mine)), '/papers?q=a%20b')
    assert.match(await page('/code', used), /wrong, or it was used already/)
    const { ipAddress } = await required(
      pool,
      'SELECT s."ipAddress" FROM session s JOIN "user" u ON u.id=s."userId" WHERE u.email=$1',
      email,
    )
    assert.equal(ipAddress, net + '1')

    // The pages say the same whether or not there is an account. Only the message differs.
    const strip = (html: string) =>
      /<main[^]*<\/main>/.exec(html)![0].replaceAll(/t\w+(@|%40)example\.com/g, '')
    const known = strip(await page('/signin', form({ email })))
    assert.match(mail.at(-1)!.text, /^Open this link to sign in to Moot/)
    const unknown = strip(await page('/signin', form({ email: prefix + 'new@example.com' })))
    assert.match(mail.at(-1)!.text, /no Moot account yet/)
    assert.equal(known, unknown)
    assert.match(await page('/signin', form({ email: 'nobody' })), /Check the email address/)
    // The browser that asked is signed in by the link alone. A link for someone else still takes a click there.
    const asked = jar(await send('/signin', form({ email })))
    const other = link().replace(encodeURIComponent(email), 'else%40example.com')
    assert.match(await (await send(other, undefined, asked)).text(), /signing in as <b>else@/)
    assert.equal(dir(await send(link(), undefined, asked)), '/papers')
    assert.match(
      await (await send(link(), undefined, asked)).text(),
      /link was used already[^]*Get a new link/,
    )
    assert.deepEqual([...new Set(mail.map((m) => m.to))], [email, prefix + 'new@example.com'])
  }))

test('codes run out, and nobody can guess one or flood an inbox', () =>
  mailed(async (live, mail) => {
    const send = (from: string, path: string, fields: Record<string, string>) =>
      live.request(origin + path, {
        method: 'POST',
        headers: { origin, 'x-real-ip': net + from },
        body: form(fields),
      })
    const email = prefix + 'guess@example.com'
    const code = () => /code(?: there)?: (\d{6})$/im.exec(mail.at(-1)!.text)![1]
    const wrong = () => String((Number(code()) + 1) % 1e6).padStart(6, '0')
    const says = async (res: Response | Promise<Response>) =>
      /role="alert">([^<]*)/.exec(await (await res).text())?.[1]

    await send('2', '/signin', { email })
    for (let n = 0; n < 5; n++)
      assert.match((await says(send('3', '/code', { email, code: wrong() })))!, /wrong/)
    assert.match((await says(send('3', '/code', { email, code: code() })))!, /too many wrong codes/)

    await send('2', '/signin', { email })
    await pool.query(
      `UPDATE verification SET "expiresAt"=now()-interval '1 second' WHERE identifier LIKE $1`,
      ['%' + email],
    )
    assert.match((await says(send('4', '/code', { email, code: code() })))!, /expired/)

    for (let n = 0; n < 3; n++) await send('2', '/signin', { email })
    const sent = mail.length
    const flood = await send('5', '/signup', { email })
    assert.equal(flood.status, 429)
    assert.match((await says(flood))!, /already sent several emails/)
    assert.equal(mail.length, sent)
    // The newest code still works for whoever has the inbox.
    assert.equal((await send('6', '/code', { email, code: code() })).status, 303)

    let last
    for (let n = 0; n < 11; n++) last = await send('7', '/code', { email, code: '000000' })
    assert.equal(last!.status, 429)
  }))

test('someone can move their account to another email, and the old one hears about it', () =>
  mailed(async (live, mail) => {
    const old = prefix + 'old@example.com',
      fresh = prefix + 'fresh@example.com',
      taken = prefix + 'taken@example.com'
    let cookie = ''
    const send = (path: string, fields: Record<string, string>) =>
      live.request(origin + path, {
        method: 'POST',
        headers: { origin, cookie, 'x-real-ip': net + '8' },
        body: form(fields),
      })
    const code = () => /code(?: there)?: (\d{6})$/im.exec(mail.at(-1)!.text)![1]
    for (const email of [taken, old]) {
      cookie = ''
      await send('/signup', { email })
      cookie = jar(await send('/code', { email, code: code() }))
      await send('/handle', { handle: email.split('@')[0] })
    }
    const sent = mail.length
    assert.match(await (await send('/settings/email', { email: taken })).text(), /Check your email/)
    assert.equal(mail.length, sent)

    await send('/settings/email', { email: fresh })
    assert.equal(mail.at(-1)!.to, fresh)
    const right = code(),
      wrong = String((Number(right) + 1) % 1e6).padStart(6, '0')
    const change = (code: string) => send('/settings/email/code', { email: fresh, code })
    assert.match(await (await change(wrong)).text(), /That code is wrong/)
    assert.match(await (await change(right)).text(), new RegExp('You sign in with ' + fresh))
    assert.equal(mail.at(-1)!.to, old)
    assert.match(mail.at(-1)!.text, new RegExp('now signs in with ' + fresh))
    const emails = await pool.query('SELECT email FROM "user" WHERE email=ANY($1)', [
      [old, fresh, taken],
    ])
    assert.deepEqual(emails.rows.map((r) => r.email).sort(), [fresh, taken])
  }))

test('an active session is renewed in the browser, and signing in returns to the page it interrupted', async () => {
  const handle = prefix + 'renew'
  const member = await signup(handle)
  await pool.query(
    `UPDATE session SET "expiresAt"=now()+interval '28 days' WHERE "userId"=(SELECT auth_id FROM members WHERE handle=$1)`,
    [handle],
  )
  assert.match(
    (await member('/papers')).headers.get('set-cookie') ?? '',
    /session_token=.*Max-Age=2592000/i,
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
test('everyone who has an account hears of a change to the terms, once', async (t) => {
  const was = { ...change }
  t.after(() => {
    Object.assign(change, was)
    for (const name of ['OPERATOR', 'CONTACT']) delete process.env[name]
  })
  await signup(prefix + 'agreed')
  await signup(prefix + 'joined')
  const [agreed, joined] = ['agreed', 'joined'].map((name) => prefix + name + '@example.com'),
    code = undelivered(agreed)
  await pool.query(`UPDATE "user" SET "createdAt"=now()+interval '2 days' WHERE email=$1`, [joined])
  Object.assign(change, { told: today(), from: '9999-01-01' })
  await sweep(pool)
  assert.equal(undelivered(agreed), code)
  Object.assign(process.env, { OPERATOR: 'Example, Inc.', CONTACT: 'hello@example.com' })
  await sweep(pool)
  const told = undelivered(agreed)!
  assert.equal(told.subject, 'A change to Moot’s terms')
  assert.equal(told.link, origin + '/terms')
  assert.notEqual(undelivered(joined)?.subject, told.subject)
  await sweep(pool)
  assert.equal(undelivered(agreed), told)
  // Once it applies, there is nobody left to tell.
  change.from = today()
  await pool.query("DELETE FROM rates WHERE key LIKE 'terms %'")
  await sweep(pool)
  assert.equal(undelivered(agreed), told)
})
test('old sign-ins, and people who signed up and never came back, are not kept', async () => {
  const kept = await signup(prefix + 'stays')
  const email = prefix + 'left@example.com'
  await enter(email, '/signup')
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
