import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import worker from '../edge/worker.ts'
import { required } from '../src/db.ts'
import type { Member } from '../src/entries.ts'
import { notify } from '../src/notices.ts'
import { app, connect, dir, form, json, origin, page, paper, pool, prefix, req, signup } from './help.ts'

after(() => pool.end())

const account = async (name: string) => {
  const http = await signup(prefix + name)
  dir(await http('/settings', form({ name: 'Person ' + name })))
  const member = await required(pool, 'SELECT * FROM members WHERE handle=$1', prefix + name)
  return Object.assign(http, { member: member as Member, handle: prefix + name })
}
type Http = Awaited<ReturnType<typeof account>>
const say = async (http: Http, url: string, body: string, parent = '') =>
  dir(await http(url + '/comments', form({ body, parent })))

type Mail = Record<'to' | 'subject' | 'text' | 'html', string> & {
  from: { email: string }
  headers: Record<string, string>
}
// What the site sends while the clock goes on by some minutes, through the Worker that sends its mail.
async function later(minutes: number, works = true) {
  await pool.query(`BEGIN; SET LOCAL openken.erasing='on';
    UPDATE activity SET created=created-interval '${minutes} min';
    UPDATE coauthors SET invited=invited-interval '${minutes} min';
    UPDATE members SET mailed_at=mailed_at-interval '${minutes} min'; COMMIT`)
  const sent: Mail[] = [],
    ask = globalThis.fetch
  const send = async (m: Record<string, unknown>) => {
    if (!works) throw Error('No mail today')
    return { messageId: String(sent.push(m as Mail)) }
  }
  const env = { KEY: 'shared', SITE: 'https://openken.org', MAIL: { send }, FILES: {} as never }
  Object.assign(process.env, { EDGE_URL: 'https://files.example.com', EDGE_KEY: env.KEY })
  globalThis.fetch = (input, init) =>
    worker.fetch(new Request(input, init), env).catch(() => new Response(null, { status: 500 }))
  try {
    await notify(pool)
  } finally {
    globalThis.fetch = ask
    delete process.env.EDGE_URL
    delete process.env.EDGE_KEY
  }
  return sent.filter((m) => m.to.startsWith(prefix))
}
const link = (mail: Mail, label: string) =>
  new RegExp(`href="${origin}([^"]*)"[^>]*>${label}<`).exec(mail.html)![1].replaceAll('&amp;', '&')

test('an email says what happened, once, and opening it marks it read', async () => {
  const [ada, ben] = [await account('ada'), await account('ben')]
  const { url, pid } = await paper(ada.member, { title: 'Sorting <fast>' })
  const agent = await connect(ben, 'comment')
  await agent('/api' + url + '/comments', { body: 'Why is $n < 2$?\n\nIt is not said.' })
  assert.deepEqual(await later(10), [])
  const [mail, ...rest] = await later(10)
  assert.deepEqual(rest, [])
  assert.equal(mail.to, ada.handle + '@example.com')
  assert.equal(mail.from.email, 'notifications@openken.org')
  assert.match(mail.subject, new RegExp(`for @${ben.handle} commented on Sorting <fast>$`))
  assert.match(mail.html, /Sorting &lt;fast&gt;[^]*Why is \$n &lt; 2\$\?<br><br>It is not said\./)
  assert.match(mail.text, /^> Why is \$n < 2\$\?\n> \n> It is not said\.$/m)
  assert.deepEqual(await later(60 * 24), [])

  // The link goes to the comment, for anyone. For the reader it was sent to, the inbox has nothing new after it.
  const open = link(mail, 'Open the comment')
  const { comments } = await json(req(`/api/papers/${pid}/comments`))
  assert.equal(dir(await req(open)), '/comments/' + comments[0].id)
  assert.match(await page(ada('/inbox?next=//example.com')), /^$/)
  const { member } = ada
  const seen = async () =>
    (await required(pool, 'SELECT seen=mailed AS read FROM members WHERE id=$1', member.id)).read
  assert.equal(await seen(), true)
})

test('a busy paper sends one email an hour, or one a day to someone who is not reading them', async () => {
  const [ada, ben] = [await account('busyada'), await account('busyben')]
  const { url } = await paper(ada.member, { title: 'Tides' })
  const other = await paper(ada.member, { title: 'Waves' })
  for (const n of [1, 2, 3]) await say(ben, url, 'Point ' + n)
  const [first, ...rest] = await later(20)
  assert.deepEqual(rest, [])
  assert.equal(first.subject, '3 new comments on Tides')
  assert.match(first.html, /Point 1[^]*Point 2[^]*Point 3/)

  // They have not looked, so the next one waits a day.
  await say(ben, url, 'Point 4')
  assert.deepEqual(await later(90), [])
  dir(await ben(other.url + '/vouch', form({ value: '1' })))
  const [second] = await later(60 * 23)
  assert.equal(second.subject, `@${ben.handle} commented on Tides, and 1 more`)
  assert.doesNotMatch(second.html, /Point 3/)

  // They look, so the next one waits an hour. What they have seen here is not in it.
  dir(await ada(link(second, 'Tides')))
  await say(ben, url, 'Point 5')
  assert.match(await page(ada('/inbox')), /Point 5/)
  const mine = await say(ada, url, 'Point 6')
  await say(ben, url, 'Point 7', mine.split('/').at(-1))
  assert.deepEqual(await later(30), [])
  const [third] = await later(30)
  assert.equal(third.subject, `@${ben.handle} answered you on Tides`)
  assert.match(third.html, /Point 7/)

  // A long list stops at ten.
  await ada('/inbox')
  for (let n = 10; n < 22; n++) await say(ben, url, 'Point ' + n)
  const [long] = await later(60)
  assert.equal(long.subject, '12 new comments on Tides')
  assert.match(long.html, /Point 19[^]*And 2 more in your inbox/)
  assert.doesNotMatch(long.html, /Point 20/)
})

test('an email that could not be sent goes out with the next one', async () => {
  const [ada, ben] = [await account('failada'), await account('failben')]
  const { url } = await paper(ada.member, { title: 'Dunes' })
  await say(ben, url, 'Lost once')
  assert.deepEqual(await later(20, false), [])
  assert.deepEqual(await later(5), [])
  assert.match((await later(60))[0].html, /Lost once/)
})

test('co-authors get one too, and nobody hears of what was removed', async () => {
  const [ada, ben, eve] = [await account('coada'), await account('coben'), await account('coeve')]
  const { url, pid } = await paper(ada.member, { title: 'Reefs' })
  dir(await ada(`/papers/${pid}/authors`, form({ handle: ben.handle })))
  const [invited] = await later(20)
  assert.equal(invited.to, ben.handle + '@example.com')
  assert.equal(invited.subject, `@${ada.handle} invited you to be a co-author of Reefs`)
  dir(await ben(`/papers/${pid}/authors/answer`, form({ answer: 'yes', name: 'Ben Moss' })))
  for (const http of [ada, ben]) await http('/inbox')
  const gone = await say(eve, url, 'Buy my reef')
  await say(eve, url, 'Is it alive?')
  dir(await eve(gone + '/delete', form({})))
  const both = await later(60 * 24)
  assert.deepEqual(both.map((m) => m.to.split('@')[0]).sort(), [ada.handle, ben.handle].sort())
  for (const mail of both) assert.match(mail.subject, /commented on Reefs$/)
})

test('the emails stop from a mail app, from their own page, and in Settings', async () => {
  const [ada, ben] = [await account('stopada'), await account('stopben')]
  const { url } = await paper(ada.member, { title: 'Glaciers' })
  await say(ben, url, 'First')
  const [mail] = await later(20)
  const at = link(mail, 'Stop these emails')
  assert.equal(mail.headers['List-Unsubscribe'], `<${origin}${at}>`)
  assert.equal(mail.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click')
  const wanted = async () =>
    (await required(pool, 'SELECT emails FROM members WHERE id=$1', ada.member.id)).emails

  // Opening the page changes nothing. The mail app's button does, with no cookie and from no page of ours.
  assert.match(await page(req(at)), /Stop these emails\?/)
  assert.equal(await wanted(), true)
  const body = new URLSearchParams({ 'List-Unsubscribe': 'One-Click' })
  assert.equal((await app.request(origin + at, { method: 'POST', body })).status, 200)
  assert.equal(await wanted(), false)
  await say(ben, url, 'Second')
  assert.deepEqual(await later(60 * 24), [])
  assert.match(await page(req(at)), /Emails stopped/)
  assert.match(await page(req(at, form({ emails: '1' }))), /Emails are back on/)
  assert.equal(await wanted(), true)
  const forged = at.replace(/\d+/, String(ben.member.id))
  assert.equal((await req(forged, form({}))).status, 404)

  dir(await ada('/settings/emails', form({ emails: '' })))
  assert.equal(await wanted(), false)
  assert.equal((await json(ada('/settings/export'))).account.emails, false)
  assert.match(dir(await req('/settings/emails', form({ emails: '1' }))), /^\/signin/)
})
