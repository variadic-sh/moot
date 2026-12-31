import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { nonce, required } from '../src/db.ts'
import { inbox, review, vouch } from '../src/entries.ts'
import { change, today } from '../src/views.ts'
import {
  listed,
  connect,
  dir,
  enter,
  form,
  jar,
  json,
  origin,
  page,
  paper,
  person,
  pool,
  prefix,
  req,
  signup,
} from './help.ts'

after(() => pool.end())

const word = (n: number) => 'q' + nonce(n).replace(/\d/g, (d) => 'ghijklmnop'[+d])
test('a copy of the site has terms and a privacy policy once it says who runs it', async (t) => {
  assert.equal((await req('/terms')).status, 404)
  assert.doesNotMatch(await page(req('/signup')), /you agree/)
  Object.assign(process.env, { OPERATOR: 'Example, Inc.', CONTACT: 'hello@example.com' })
  t.after(() => ['OPERATOR', 'CONTACT'].forEach((name) => delete process.env[name]))
  for (const path of ['/terms', '/privacy'])
    assert.match(await page(req(path)), /Example, Inc\. runs Moot[^]*mailto:hello@example\.com/)
  assert.match(await page(req('/signup')), /you agree to the <a href="\/terms">/)
  // What is new in the terms is marked until it applies.
  const { from } = change
  t.after(() => (change.from = from))
  change.from = '9999-01-01'
  assert.equal((await page(req('/terms'))).split('This part applies from 9999-01-01.').length, 3)
  change.from = today()
  const now = await page(req('/terms'))
  assert.match(now, /Make one account for yourself/)
  assert.doesNotMatch(now, /part applies|are new/)
  assert.match(await page(req('/terms')), /breaks your copyright, email/)
  Object.assign(process.env, {
    COPYRIGHT_ADDRESS: '1 Main Street, Springfield',
    COPYRIGHT_PHONE: '(555) 555-0100',
  })
  t.after(() => ['COPYRIGHT_ADDRESS', 'COPYRIGHT_PHONE'].forEach((name) => delete process.env[name]))
  assert.match(
    await page(req('/terms')),
    /Copyright Agent, Example, Inc\.<br>1 Main Street, Springfield<br>\(555\) 555-0100/,
  )
})
test('every link in the footer opens a page, at the part it names', async (t) => {
  Object.assign(process.env, { OPERATOR: 'Example, Inc.', CONTACT: 'hello@example.com' })
  t.after(() => ['OPERATOR', 'CONTACT'].forEach((name) => delete process.env[name]))
  const footer = (await page(req('/about'))).split('<footer')[1]
  const links = [...footer.matchAll(/href="(\/[^"#]*)#?([^"]*)"/g)]
  assert(links.length > 9)
  for (const [link, path, id] of links) {
    const res = await req(path)
    assert.equal(res.status, 200, link)
    if (id) assert((await page(res)).includes(`id="${id}"`), link)
  }
})
test('a search finds words in any order, without their accents, with the best match first', async () => {
  const author = await person('scholar'),
    rare = word(5)
  const passing = await paper(author, {
    source: `# Something else\n\n${'Filler words. '.repeat(40)}It mentions ${rare} chords once.`,
    boards: 'Law',
  })
  const best = await paper(author, { source: `# Chords of ${rare}\n\nOn étale ${rare} chords.` })
  const talked = await paper(author, { source: '# Unrelated ' + rare.slice(0, 3) })
  const http = await signup(prefix + 'talker')
  await http(talked.url + '/comments', form({ nonce: nonce(8), body: 'Compare with ' + rare }))
  const found = async (q: string, params = {}) => (await listed({ q, ...params })).items.map((i) => i.id)
  assert.deepEqual(await found(`chord ${rare}`), [best.entry, passing.entry])
  assert.deepEqual(await found(rare), [best.entry, passing.entry, talked.entry])
  assert.deepEqual(await found(rare, { sort: 'new' }), [talked.entry, best.entry, passing.entry])
  assert.deepEqual(await found(`etale ${rare}`), [best.entry])
  assert.deepEqual(await found(`"${rare} chords"`), [best.entry, passing.entry])
  assert.deepEqual(await found(`${rare} -etale`), [passing.entry, talked.entry])
  assert.deepEqual(await found(rare, { board: 'law' }), [passing.entry])
  // Nothing a person types is an error.
  for (const q of ['"', '((', '&', ':*', "o'neil", '\\', '-', '%'.repeat(200)]) await found(q)
  const first = await listed({ q: rare }, 0, 2)
  assert.equal(first.next, '2')
  const { items, next } = await listed({ q: rare, before: first.next! }, 0, 2)
  assert.deepEqual([items.map((i) => i.id), next], [[talked.entry], null])
  assert.match(await page(req('/papers?q=' + rare)), /aria-current="page">Best match/)
  assert.equal((await json(req('/api/papers?q=' + rare))).papers.length, 3)
})
test('an inbox has what others did about someone’s work, and counts what is new', async () => {
  const http = await signup(prefix + 'writer'),
    other = await signup(prefix + 'critic')
  const me = await required(pool, 'SELECT * FROM members WHERE handle=$1', prefix + 'writer')
  await pool.query("UPDATE members SET name='Wren Example' WHERE id=$1", [me.id])
  const { url, entry } = await paper({ ...me, name: 'Wren Example' } as never)
  const say = async (who: typeof http, body: string, parent = '') =>
    dir(await who(url + '/comments', form({ nonce: nonce(8), body, parent })))
      .split('/')
      .at(-1)!
  const theirs = await say(other, 'On your paper')
  await say(http, 'My own words', theirs)
  await vouch(pool, await person('voucher'), entry, 1, 1)
  await review(pool, await person('judge', true), entry, 1, { result: 'supported', reason: 'It holds' })
  const kinds = async (uid: number) => (await inbox(pool, uid)).items.map((i) => i.kind)
  assert.deepEqual(await kinds(me.id), ['review', 'vouch', 'comment'])

  const look = (path: string) => page(req(path, undefined, { cookie: http.cookie, accept: 'text/html' }))
  assert.match(await look('/papers'), /monogram news[^]*Inbox<b>3<\/b>/)
  const html = await look('/inbox')
  assert.match(html, /commented on[^]*A paper[^]*On your paper/)
  assert(!html.includes('My own words'))
  assert.doesNotMatch(await look('/papers'), /monogram news/)
  // An answer is told apart from a comment on one's own paper, and an agent reads the same.
  const agent = await connect(other, 'comment')
  const [answer] = (await json(agent('/api/inbox'))).inbox
  assert.deepEqual([answer.kind, answer.body, answer.handle], ['answer', 'My own words', me.handle])
  assert.equal((await req('/api/inbox')).status, 401)
})
test('someone can sign out everywhere else, and close their account without taking their papers', async () => {
  const name = prefix + 'leaver',
    email = name + '@example.com',
    http = await signup(name)
  const me = await required(pool, 'SELECT * FROM members WHERE handle=$1', name)
  assert.match(await page(http('/settings')), new RegExp(email))
  const cookie = jar(await enter(email))
  const again = (path: string, body?: FormData) => req(path, body, { cookie })
  assert.match(await page(again('/settings/sessions', form({}))), /signed out everywhere else/)
  assert.equal((await http('/settings')).status, 303)
  assert.equal((await again('/settings')).status, 200)

  const { url } = await paper({ ...me, name: 'Lee Example' } as never)
  const agent = await connect(Object.assign(again, { cookie }), 'comment')
  await again('/new', form({ source: 'A draft', boards: 'Physics' }))
  assert.match(await page(again('/settings/close', form({ handle: 'someone' }))), /Type your handle/)
  assert.match(await page(again('/settings/close', form({ handle: '@' + name }))), /is closed/)
  assert.equal((await again('/settings')).status, 303)
  assert.equal((await agent('/api/me')).status, 401)
  assert.equal((await req('/people/' + name)).status, 404)
  assert.match(await page(req(url)), new RegExp('/people/closed-' + me.id))
  const { left } = await required(
    pool,
    `SELECT (SELECT count(*) FROM "user" WHERE email=$1)+(SELECT count(*) FROM drafts WHERE owner=$2) AS left`,
    ...[email, me.id],
  )
  assert.equal(Number(left), 0)
  const back = jar(await enter(email, '/signup'))
  assert.equal(dir(await req('/papers', undefined, { cookie: back })), '/handle?next=%2Fpapers')
})
test('search engines, feed readers, and reference managers find what they look for', async () => {
  const author = await person('cited'),
    title = 'Waves & <tides> ' + nonce(4)
  const { url, pid } = await paper(author, {
    source: '# ' + title + '\n\nThe text.',
    byline: 'Ada Example, Bo Example and Cy de Example',
    boards: 'Oceanography',
  })
  const html = await page(req(url))
  assert.equal(html.match(/name="citation_author"/g)?.length, 3)
  assert(html.includes(`<link rel="canonical" href="${origin}${url}">`))
  const bib = await req(url + '.bib')
  assert.match(bib.headers.get('Content-Type')!, /x-bibtex/)
  const text = await bib.text()
  assert.match(text, /^@misc\{example\d{4}\w{4},/)
  assert(text.includes('author       = {Ada Example and Bo Example and Cy de Example}'))
  assert(text.includes('Waves \\&') && text.includes('url          = {' + origin + url))
  for (const path of ['/papers.atom', '/boards/oceanography.atom']) {
    const res = await req(path)
    assert.match(res.headers.get('Content-Type')!, /atom/)
    assert((await res.text()).includes('Waves &amp; &lt;tides&gt;'), path)
  }
  assert.equal((await req('/boards/nothing.atom')).status, 404)
  assert((await page(req('/sitemap.xml'))).includes(`<loc>${origin}/papers/${pid}/v1</loc>`))
  assert.match(await page(req('/robots.txt')), /Disallow: \/drafts\/[^]*Sitemap: http/)
  assert.match(await page(req('/llms.txt')), /HTTP API/)
  // Files named with their mark are kept for good, and any other name for a while.
  const [, css] = /href="(\/static\/site\.css\?v=\w+)"/.exec(html)!
  assert.match((await req(css)).headers.get('Cache-Control')!, /immutable/)
  assert.doesNotMatch((await req('/static/site.css?v=old')).headers.get('Cache-Control')!, /immutable/)
  assert.match(
    (await req(url, undefined, { 'accept-encoding': 'gzip' })).headers.get('content-encoding')!,
    /gzip/,
  )
  // Nothing on the way to a reader may add to a page, and it still comes compressed.
  const sent = await req('/about', undefined, { 'accept-encoding': 'gzip' })
  assert.match(sent.headers.get('cache-control')!, /no-transform/)
  assert.equal(sent.headers.get('content-encoding'), 'gzip')
})
