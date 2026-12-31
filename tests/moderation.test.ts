import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { text } from 'node:stream/consumers'
import { hash, nonce, required } from '../src/db.ts'
import { comments, entry, vote, type Member } from '../src/entries.ts'
import { allowance, limit } from '../src/limits.ts'
import { undelivered } from '../src/mail.ts'
import { draft, dropDraft, publish, type Manifest } from '../src/paper.ts'
import { sweep } from '../src/sweep.ts'
import {
  connect,
  dir,
  form,
  jar,
  json,
  page,
  paper,
  person,
  pool,
  prefix,
  regular,
  reputation,
  req,
  signup,
  type Http,
} from './help.ts'

after(() => pool.end())

const account = async (name: string) =>
  (await required(pool, 'SELECT * FROM members WHERE handle=$1', prefix + name)) as Member
async function staff(name: string) {
  const http = await signup(prefix + name)
  await pool.query('UPDATE members SET moderator=true WHERE handle=$1', [prefix + name])
  return http
}
async function say(http: Http, url: string, body: string, extra: Record<string, string> = {}) {
  const at = dir(await http(url + '/comments', form({ nonce: nonce(8), body, ...extra })))
  return Number(at.split('/').at(-1))
}
const stored = async (sha256: string) =>
  (await pool.query('SELECT FROM blobs WHERE hash=$1', [sha256])).rowCount

test('a removed paper is gone from every page and the API, and then for good', async () => {
  const mod = await staff('mod'),
    reader = await signup(prefix + 'reads'),
    fan = await regular('fan'),
    author = await person('leaks')
  const secret = 'Address ' + nonce(6),
    source = '# ' + secret + '\n\nMore of ' + secret + '.'
  const { url, pid, entry: id, m } = await paper(author, { source, boards: 'Law' })
  const on = await say(reader, url, 'About ' + pid)
  await vote(pool, fan, id, 1)
  assert.equal(await reputation(author.id), 1)

  const there = '/papers/' + pid
  assert.match(await page(reader(there + '/report')), /someone’s private information/i)
  const sent = dir(await reader(there + '/report', form({ reason: 'private', detail: 'My address' })))
  assert.match(await page(reader(sent)), /Thank you/)
  assert.equal((await reader('/reports')).status, 404)
  assert.equal((await reader(there + '/remove', form({ reason: 'spam' }))).status, 404)
  const queue = await page(mod('/reports'))
  assert(queue.includes(secret) && queue.includes('My address'))
  assert.equal(
    dir(
      await mod(
        there + '/remove',
        form({ reason: 'private', note: 'It names a home', strike: 'strike' }),
      ),
    ),
    '/reports',
  )
  assert(!(await page(mod('/reports'))).includes(secret))
  assert.equal(await reputation(author.id), 0)

  for (const path of [
    url,
    url + '/history',
    url + '/archive.zip',
    url + '/files/0',
    '/comments/' + on,
  ]) {
    const res = await reader(path)
    assert.equal(res.status, 410, path)
    assert.match(await res.text(), /removed this on \d{4}-\d\d-\d\d\./, path)
  }
  assert.match((await json(req('/api' + url))).error, /Reason: someone’s private information/)
  for (const path of [
    '/papers',
    '/boards/law',
    '/papers?q=' + secret.replace(' ', '+'),
    '/people/' + author.handle,
    '/comments',
    '/api/papers?board=law',
    '/api/papers/' + pid + '/comments',
  ])
    assert(!(await page(reader(path))).replace(/value="[^"]*"|“[^”]*”/g, '').includes(secret), path)
  assert.equal((await reader(url + '/comments', form({ body: 'Late' }))).status, 410)
  await assert.rejects(vote(pool, fan, id, 0), /removed/)

  // Thirty days on, nothing of what it said is left. Its address and fingerprint are.
  const [file] = m.files
  assert.equal(await stored(file.sha256), 1)
  await pool.query('UPDATE removals SET due=now() WHERE entry=$1', [id])
  await sweep(pool)
  assert.equal(await stored(file.sha256), 0)
  const kept = await required(
    pool,
    'SELECT to_jsonb(e)::text AS row,digest FROM editions e WHERE paper=$1',
    pid,
  )
  assert(!kept.row.includes(secret) && /^[a-f0-9]{64}$/.test(kept.digest))
  const { left } = await required(
    pool,
    'SELECT count(*)::int AS left FROM revisions WHERE body LIKE $1',
    '%' + secret + '%',
  )
  assert.equal(left, 0)
  assert.equal((await reader(url)).status, 410)
  // Nothing else can be rewritten, now or in the same breath as an erasure.
  await assert.rejects(pool.query("UPDATE revisions SET body='x' WHERE entry=$1", [on]), /immutable/)
})
test('a deleted comment leaves a place for its answers, and nothing when it had none', async () => {
  const http = await signup(prefix + 'deletes'),
    other = await signup(prefix + 'answers')
  const { url, entry: id } = await paper(await person('host'))
  const first = await say(http, url, 'Regretted'),
    second = await say(other, url, 'A good answer', { parent: String(first) }),
    third = await say(http, url, 'Also regretted')
  assert.equal((await other('/comments/' + first + '/delete', form({}))).status, 403)
  for (const n of [first, third])
    assert.equal(
      dir(await http(`/comments/${n}/delete`, form({}))),
      url.replace(/\/v1$/, '') + '#discussion',
    )
  const html = await page(http(url))
  assert(
    html.includes('Deleted by its author') &&
      html.includes('A good answer') &&
      !html.includes('regretted'),
  )
  assert.deepEqual(
    (await comments(pool, id)).comments.map((c) => c.id),
    [first, second],
  )
  assert.equal((await entry(pool, id)).replies, 1)
  const [gone] = (await json(req('/api' + url.replace(/\/v1$/, '') + '/comments'))).comments
  assert.deepEqual([gone.id, gone.handle, gone.body], [first, null, ''])
  assert.equal((await http('/comments/' + first)).status, 410)
  assert.equal(
    (await other(url + '/comments', form({ body: 'To nobody', parent: String(first) }))).status,
    404,
  )
  // With its last answer gone too, the place closes up.
  await other(`/comments/${second}/delete`, form({}))
  assert.deepEqual((await comments(pool, id)).comments, [])
})
test('strikes stop someone posting, by hand and by agent, until they run out or are lifted', async () => {
  const mod = await staff('strict'),
    second = await staff('second'),
    http = await signup(prefix + 'struck')
  const agent = await connect(http, 'comment'),
    { url } = await paper(await person('host2')),
    api = '/api' + url + '/comments'
  const user = await account('struck')
  const strike = async (body: string, kind: string) => {
    const id = await say(http, url, body)
    dir(await mod(`/comments/${id}/remove`, form({ reason: 'spam', strike: kind })))
    return id
  }
  await strike('One', 'strike')
  const two = await strike('Two', 'strike')
  for (const res of [
    await http(url + '/comments', form({ body: 'Three' })),
    await agent(api, { body: 'Three' }),
  ]) {
    assert.equal(res.status, 403)
    assert.match(await res.text(), /cannot post until \d{4}-/)
  }
  assert.equal((await agent('/api/me')).status, 200)
  assert.match(await page(http('/settings')), /removed for spam or advertising/)

  // An appeal goes to another moderator, and brings back what was removed.
  const { id } = await required(pool, 'SELECT id FROM strikes WHERE entry=$1', two)
  assert.equal(
    dir(await http(`/strikes/${id}/appeal`, form({ appeal: 'It was a joke' }))),
    '/settings#strikes',
  )
  assert.equal((await http(`/strikes/${id}/appeal`, form({ appeal: 'Again' }))).status, 409)
  const appeals = await page(second('/reports'))
  assert(appeals.includes('It was a joke') && appeals.includes('Two'))
  const verdict = { answer: 'So it was', decision: 'lift' }
  assert.equal((await mod(`/strikes/${id}/decide`, form(verdict))).status, 403)
  assert.equal(dir(await second(`/strikes/${id}/decide`, form(verdict))), '/reports')
  assert.equal((await http('/comments/' + two)).status, 303)
  await say(http, url, 'Four')

  const { rows } = await pool.query("SELECT now()+interval '1 day' < barred($1) AS shut", [user.id])
  assert.equal(rows[0].shut, null)
  await strike('Five', 'severe')
  const shut = await http(url + '/comments', form({ body: 'Six' }))
  assert.match(await shut.text(), /suspended/)
  assert.equal((await http('/settings', form({ name: 'Still Mine' }))).status, 303)
  // Strikes that have run out no longer count. A suspension does not run out.
  const age = (n: number) =>
    pool.query('UPDATE strikes SET created=now()-make_interval(days=>$2) WHERE account=$1', [user.id, n])
  await age(100)
  assert.match(await page(http(url + '/comments', form({ body: 'Six' }))), /suspended/)
  await pool.query('UPDATE strikes SET severe=false WHERE account=$1', [user.id])
  await say(http, url, 'Seven')
})
test('new accounts can publish and store a fixed amount, which reputation adds to', async () => {
  const author = await person('eager')
  const { papers, bytes } = await allowance(pool, author)
  assert.deepEqual([papers, bytes.used, bytes.most], [{ used: 0, most: 10 }, 0, 500 * 1024 * 1024])
  assert.equal((await allowance(pool, { ...author, reputation: 3 })).papers.most, 13)
  assert.equal((await allowance(pool, { ...author, orcid: 'x' })).papers.most, 50)
  for (let n = 0; n < 10; n++) await paper(author, { source: 'Paper ' + n })
  await assert.rejects(paper(author, { source: 'One more' }), /your limit for now/)

  // The same file counts once, however many papers carry it.
  const hoarder = await person('hoarder'),
    files = new File([Buffer.alloc(200000, 7)], 'data.bin')
  for (let n = 0; n < 2; n++) {
    const data = form({ source: 'Same data', boards: 'Law' })
    data.append('files', files)
    await draft(pool, hoarder, data)
  }
  const { used } = (await allowance(pool, hoarder)).bytes
  assert(used > 200000 && used < 210000)
  // A draft nobody touches goes, with the files only it had.
  const alone = form({ source: 'Only here ' + nonce(8), boards: 'Law' })
  const id = await draft(pool, hoarder, alone)
  const { sha } = await required(
    pool,
    "SELECT manifest::jsonb->'files'->0->>'sha256' AS sha FROM drafts WHERE id=$1",
    id,
  )
  assert.equal(await stored(sha), 1)
  await assert.rejects(dropDraft(pool, author.id, id), /not found/)
  await pool.query("UPDATE drafts SET updated=now()-interval '91 days' WHERE id=$1", [id])
  await sweep(pool)
  assert.equal(await stored(sha), 0)
  assert.equal((await pool.query('SELECT FROM drafts WHERE owner=$1', [hoarder.id])).rowCount, 2)
})
test('a new account keeps less in drafts, and what a draft no longer has is erased', async () => {
  const MB = 2 ** 20,
    author = await person('drafts'),
    write = (source: string, ...files: string[]) => {
      const data = form({ source, boards: 'Law' })
      for (const text of files) data.append('files', new File([text], text.slice(0, 4) + '.txt'))
      return data
    },
    held = (id: string) => required(pool, 'SELECT digest,manifest FROM drafts WHERE id=$1', id),
    hashes = async (id: string) =>
      Object.fromEntries(
        (JSON.parse((await held(id)).manifest) as Manifest).files.map((f) => [f.name, f.sha256]),
      )
  const id = await draft(pool, author, write('First ' + prefix, 'kept' + prefix, 'gone' + prefix)),
    was = await hashes(id),
    change = write('Second ' + prefix)
  change.set('digest', (await held(id)).digest)
  change.set('remove', 'files/gone.txt')
  await draft(pool, author, change, id)
  assert.equal((await hashes(id))['files/kept.txt'], was['files/kept.txt'])
  assert.deepEqual(
    await Promise.all(['source.md', 'files/gone.txt', 'files/kept.txt'].map((f) => stored(was[f]))),
    [0, 0, 1],
  )

  // Two at once don't get past the limit together. What is published no longer counts toward it.
  const { drafts } = await allowance(pool, author)
  assert.equal(drafts.most, 100 * MB)
  const m = JSON.stringify({
    files: [{ sha256: hash(prefix), bytes: drafts.most - drafts.used - 150000 }],
  })
  await pool.query('INSERT INTO drafts(id,owner,manifest,digest) VALUES($1,$2,$3,$4)', [
    prefix + 'full',
    ...[author.id, m, hash(m)],
  ])
  const big = (n: number) => draft(pool, author, write(`Big ${n} ${prefix}`, String(n).repeat(100000)))
  const [one, two] = await Promise.allSettled([big(1), big(2)])
  assert.deepEqual([one.status, two.status].sort(), ['fulfilled', 'rejected'])
  await assert.rejects(big(3), /drafts would come to more than 100 MB/)
  const known = await draft(pool, { ...author, reputation: 10 }, write('Known', '4'.repeat(100000)))
  const before = await allowance(pool, author)
  await publish(pool, author, known, (await held(known)).digest)
  const after = await allowance(pool, author)
  assert.equal(after.bytes.used, before.bytes.used)
  assert(before.drafts.used - after.drafts.used > 100000)

  // Deleting a draft gives back its space, but not what was uploaded that day.
  const churn = await person('churn'),
    { sent } = await allowance(pool, churn)
  await pool.query('INSERT INTO uploads VALUES($1,$2)', [churn.id, sent.most - 150000])
  const again = (n: number) =>
    draft(pool, churn, write(`Again ${n} ${prefix}`, String(n).repeat(100000)))
  await dropDraft(pool, churn.id, await again(5))
  assert.equal((await allowance(pool, churn)).bytes.used, 0)
  await assert.rejects(again(6), /upload more than 500 MB in a day/)
  await pool.query("UPDATE uploads SET at=at-interval '1 day' WHERE account=$1", [churn.id])
  await again(6)
})
test('whoever runs the site hears once when storage grows fast, and who sent the most', async () => {
  const to = 'keeper@example.com',
    [much, more] = [await person('much'), await person('more')]
  const send = (who: Member, gb: number) =>
    pool.query('INSERT INTO uploads VALUES($1,$2)', [who.id, gb * 2 ** 30])
  process.env.CONTACT = to
  try {
    await send(much, 1)
    await send(more, 3)
    await sweep(pool)
    assert.equal(undelivered(to), undefined)
    await send(more, 2)
    await sweep(pool)
    const told = undelivered(to)!
    assert.match(told.subject, /grew by 6.0 GB in a day/)
    assert.match(told.about, new RegExp(`${more.handle} \\(5.0 GB\\), ${much.handle} \\(1.0 GB\\)`))
    assert.match(told.link!, new RegExp('/people/' + more.handle))
    await sweep(pool)
    assert.equal(undelivered(to), told)
    // What was sent more than a day ago is not growth any more.
    await pool.query("UPDATE uploads SET at=now()-interval '25 hours'")
    await pool.query("DELETE FROM rates WHERE key='growth'")
    await sweep(pool)
    assert.equal(undelivered(to), told)
  } finally {
    delete process.env.CONTACT
  }
})
test('doing something too often is refused, with how long to wait', async () => {
  const key = 'test ' + prefix
  for (let n = 0; n < 3; n++) await limit(pool, key, 3, 60)
  await assert.rejects(limit(pool, key, 3, 60), /too often/)
  await pool.query('UPDATE rates SET until=now() WHERE key=$1', [key])
  await limit(pool, key, 3, 60)
  const from = { 'x-real-ip': prefix }
  await pool.query("INSERT INTO rates VALUES($1,1200,now()+interval '1 hour')", ['search ' + prefix])
  const res = await req('/papers?q=x', undefined, from)
  assert.equal(res.status, 429)
  assert(Number(res.headers.get('Retry-After')) > 3500)
  assert.equal((await req('/papers', undefined, from)).status, 200)
  const big = await req('/signin', form({ email: 'x'.repeat(2 ** 21) }))
  assert.equal(big.status, 413)
})
test('an ORCID iD is proved by signing in to ORCID, and belongs to one account', async (t) => {
  let asked = ''
  const orcid = '0000-0002-1825-' + String(Math.floor(Math.random() * 1e4)).padStart(4, '0')
  const server = createServer(async (r, res) => {
    if (r.method === 'POST') asked = await text(r)
    res.end(JSON.stringify({ orcid, name: 'Josiah Carberry' }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  // arXiv has nothing under this iD.
  const ask = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (at: string, init?: RequestInit) =>
    at.startsWith('https://arxiv.org/a/') ? new Response('', { status: 404 }) : ask(at, init),
  )
  const [http, other] = await Promise.all(['orcid', 'orcid2'].map((n) => signup(prefix + n)))
  assert.equal((await http('/orcid')).status, 404)
  const names = ['ORCID_CLIENT_ID', 'ORCID_CLIENT_SECRET', 'ORCID_URL']
  const values = ['APP-X', 'secret', 'http://127.0.0.1:' + (server.address() as { port: number }).port]
  names.forEach((name, i) => (process.env[name] = values[i]))
  t.after(() => {
    names.forEach((name) => delete process.env[name])
    server.close()
  })
  async function connected(who: Http) {
    const out = await who('/orcid'),
      to = new URL(out.headers.get('location')!)
    assert.deepEqual([to.pathname, to.searchParams.get('scope')], ['/oauth/authorize', '/authenticate'])
    const state = to.searchParams.get('state'),
      cookie = who.cookie + '; ' + jar(out)
    assert.equal((await who('/orcid/return?code=abc&state=' + state)).status, 400)
    return req('/orcid/return?code=abc&state=' + state, undefined, { cookie })
  }
  assert.equal(dir(await connected(http)), '/settings#orcid')
  assert.equal(new URLSearchParams(asked).get('code'), 'abc')
  const mine = await account('orcid')
  assert.deepEqual([mine.orcid, mine.name], [orcid, 'Josiah Carberry'])
  assert((await page(req('/people/' + mine.handle))).includes('https://orcid.org/' + orcid))
  assert.equal((await connected(other)).status, 409)
  // Taken off an account, it can go back on that one at once, and on another a month later.
  await http('/settings/orcid', form({}))
  assert.match(await page(connected(other)), /You can connect it after/)
  assert.equal(dir(await connected(http)), '/settings#orcid')
  await http('/settings/orcid', form({}))
  await pool.query("UPDATE rested SET until=now()-interval '1 day'")
  assert.equal(dir(await connected(other)), '/settings#orcid')
  // The iD signs them in from then on.
  const visit = async (next: string) => {
    const out = await req('/orcid?next=' + next)
    const state = new URL(out.headers.get('location')!).searchParams.get('state')
    const back = await req('/orcid/return?code=abc&state=' + state, undefined, { cookie: jar(out) })
    return { to: dir(back), cookie: jar(back) }
  }
  const again = await visit('/boards')
  assert.equal(again.to, '/boards')
  assert.match(await page(req('/settings', undefined, again)), new RegExp('@' + prefix + 'orcid2'))
  // Someone new gives an email and picks a handle first, and then has the iD.
  await other('/settings/orcid', form({}))
  await pool.query("UPDATE rested SET until=now()-interval '1 day'")
  const fresh = await visit('/boards')
  assert.equal(fresh.to, '/signup?next=%2Fboards')
  assert.match(await page(req(fresh.to, undefined, fresh)), /Josiah Carberry/)
  const code = async (res: Promise<Response>) => /code <code>(\d{6})</.exec(await page(await res))![1]
  const email = prefix + 'orcid3@example.com'
  const sent = await req(fresh.to, form({ email, orcid }), fresh)
  const finish = async (email: string, code: string) => {
    const entered = await req('/code?next=/boards', form({ email, code }), { cookie: jar(sent) })
    return { to: dir(entered), cookie: jar(entered) + '; ' + jar(sent) }
  }
  // A code for another email does not take the iD along.
  const stray = prefix + 'orcid4@example.com'
  assert.equal((await finish(stray, await code(req('/signin', form({ email: stray }))))).to, '/boards')
  const joined = await finish(email, await code(Promise.resolve(sent.clone())))
  assert.equal(joined.to, '/orcid/done?next=%2Fboards')
  const named = await req('/handle?next=/orcid/done', form({ handle: prefix + 'orcid3' }), joined)
  assert.equal(dir(named), '/orcid/done')
  assert.equal(dir(await req('/orcid/done?next=/boards', undefined, joined)), '/boards')
  assert.equal((await account('orcid3')).orcid, orcid)
})
