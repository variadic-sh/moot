import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { text } from 'node:stream/consumers'
import { database, nonce, required, hash } from '../src/db.ts'
import { migrate } from '../scripts/migrate.ts'
import { createApp } from '../src/app.ts'
import { readFile } from 'node:fs/promises'
import { unzipSync } from 'fflate'
import { interest, judgement } from '../src/karma.ts'
import { content, curve, draft, locate, unpack } from '../src/paper.ts'
import {
  entry,
  message,
  react,
  review,
  edit,
  feed,
  ballot,
  nominate,
  approved,
  follow,
  type Member,
} from '../src/board.ts'

const connection = process.env.TEST_DATABASE_URL
assert(connection && connection !== process.env.DATABASE_URL, 'Use a separate test database.')
const pool = database(connection),
  app = createApp(pool)
const origin = process.env.BETTER_AUTH_URL!
const prefix = nonce(4),
  people: Member[] = []
const score = async (id: number) =>
  (await required(pool, 'SELECT score FROM members WHERE id=$1', id)).score
before(async () => {
  await migrate(pool)
  for (let n = 0; n < 9; n++) {
    const handle = prefix + n,
      moderator = n === 8
    const { id } = await required(
      pool,
      'INSERT INTO members(handle,moderator) VALUES($1,$2) RETURNING id',
      handle,
      moderator,
    )
    people.push({ id, handle, score: 0, moderator })
  }
})
after(async () => {
  await pool.end()
})
function req(
  path: string,
  body?: FormData | Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  return app.request(origin + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      origin,
      ...(body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
  })
}
const form = (obj: Record<string, string>) => {
  const data = new FormData()
  for (const [key, value] of Object.entries(obj)) data.set(key, value)
  return data
}
const dir = (res: Response) => {
  assert.equal(res.status, 303)
  return res.headers.get('location')!
}
const jar = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((x) => x.split(';')[0])
    .join('; ')
async function signup(name: string) {
  const joined = await req('/signup', form({ email: name + '@example.com', password: nonce() }))
  assert.equal(dir(joined), '/handle?next=%2Fboard')
  const cookie = jar(joined)
  assert.ok(cookie)
  const http = (path: string, body?: FormData) => req(path, body, { cookie })
  assert.equal(dir(await http('/workspace')), '/handle?next=%2Fworkspace')
  assert.equal(dir(await http('/handle?next=/workspace', form({ handle: name }))), '/workspace')
  assert.equal((await http('/workspace')).status, 200)
  return http
}
test('the front page is the live board, opened for guests by the tagline', async () => {
  const page = await req('/')
  assert.equal(page.headers.get('referrer-policy'), 'same-origin')
  assert.equal((await req('/signin', form({}), { origin: 'null' })).status, 403)
  const html = await page.text(),
    { tagline } = JSON.parse(await readFile(new URL('../copy.json', import.meta.url), 'utf8'))
  const heading = (html.match(/<h1[^>]*>(.*?)<\/h1>/s)?.[1] ?? '').replace(/<[^>]+>/g, '').trim()
  assert.equal(heading, tagline)
  assert(html.includes('<title>OpenKen / ' + tagline))
  assert.match(html, /<h2>Research board<\/h2>/)
  // The drawing belongs to the site, so an empty archive has it too.
  assert.equal((await req('/static/chords.svg')).headers.get('Content-Type'), 'image/svg+xml')
  assert.doesNotMatch(html, /localhost|127\.0\.0\.1|\bdemo\b|\/figure\.svg" alt=""/i)
  for (const path of ['/?q=chord', '/?tag=Physics', '/board'])
    assert.doesNotMatch(await (await req(path)).text(), /class="tagline"/, path)
  const member = await signup(prefix + 'home')
  assert.doesNotMatch(await (await member('/')).text(), /class="tagline"/)
  const old = await req('/welcome')
  assert.equal(old.headers.get('location'), '/')
  assert.match(html, /href="\/tools"/)
  const setup = await (await req('/tools')).text()
  for (const script of ['install.sh', 'install.ps1']) {
    assert(setup.includes('https://openken.org/' + script), script)
    const served = await req('/' + script)
    assert.equal(served.headers.get('Content-Type'), 'text/plain; charset=UTF-8')
    assert.match(await served.text(), /^#[^]*variadic-sh\/homebrew-tap/)
  }
  assert.equal((await req('/install.txt')).status, 404)
  assert(setup.includes('OPENKEN_URL=' + new URL(origin).origin))
  assert.equal((await req('/api/agent')).status, 401)
  for (const font of ['archivo', 'newsreader-normal', 'newsreader-italic'])
    assert.equal((await req('/static/' + font + '.woff2')).headers.get('Content-Type'), 'font/woff2')
  for (const path of [
    '/board',
    '/archive',
    '/tags',
    '/about',
    '/notes',
    '/api/board',
    '/api/board/events',
    '/api/events',
    '/api/tags',
  ])
    assert.equal((await req(path)).status, 200, path)
})
test('normal accounts, private drafts, exact releases, notes, archive, revisions and access boundaries', async () => {
  const http = await signup(prefix + 'author')
  const data = form({
    source: '# Café 🌊\n\nA **test** of e\u0301.',
    byline: 'Example author',
    license: 'Example terms',
    tags: 'Ecology',
  })
  data.append('tags', 'Physics')
  data.set('files', new File(['x,y\n0,1\n2,1\n3,2'], 'series.csv'))
  const path = dir(await http('/new', data))
  assert.match(path, /^\/drafts\//)
  assert.equal((await req(path)).status, 303)
  const other = await signup(prefix + 'reader')
  assert.equal((await other(path)).status, 404)
  const html = await (await http(path)).text()
  const digest = html.match(/class="digest">([a-f0-9]+)/)![1]
  assert.equal((await http(path + '/publish', form({ digest }))).status, 400)
  assert.equal((await http(path + '/publish', form({ digest: nonce(), approve: 'yes' }))).status, 409)
  await http(path + '/share', form({ digest }))
  const preview = (await (await http(path)).text()).match(/\/preview\/[a-f0-9]+/)![0]
  assert.equal((await req(preview)).status, 200)
  const publicPath = dir(await http(path + '/publish', form({ digest, approve: 'yes' })))
  assert.equal((await req(preview)).status, 404)
  assert.equal((await http(publicPath)).status, 200)
  const api = '/api' + publicPath
  const edition = await (await req(api)).json()
  assert.equal(edition.digest, digest)
  assert.deepEqual(edition.manifest.tags, ['Ecology', 'Physics'])
  const zip = unzipSync(new Uint8Array(await (await req(publicPath + '/archive.zip')).arrayBuffer()))
  assert.equal(hash(zip['manifest.json']), digest)
  for (const item of edition.manifest.files) assert.equal(hash(zip[item.name]), item.sha256)
  assert.equal((await (await req(publicPath + '/samples')).json()).points.length, 3)
  const selection = (await (await req(api + '/locate?q=test')).json()).matches[0]
  assert.equal([...edition.entry].slice(selection.start, selection.end).join(''), 'test')
  assert.equal(
    (await (await req(api + '/locate?q=' + encodeURIComponent('\u0301'))).json()).matches.length,
    0,
  )
  const creds = await other('/token', form({ agent: 'Test' }))
  const token = (await creds.text()).match(/readonly value="([a-f0-9]+)"/)![1]
  const headers = { authorization: 'Bearer ' + token }
  assert.equal((await req('/api/board', { body: 'Message', title: 'Example' }, headers)).status, 401)
  const note = { body: 'An observation', digest, ...selection }
  assert.equal((await req(api + '/notes', { ...note, exact: 'wrong' }, headers)).status, 400)
  assert.equal((await req(api + '/notes', note, headers)).status, 201)
  const result = await (await req(api)).json()
  assert.equal(result.notes[0].agent, 'Test')
  assert.equal(result.notes[0].quote, 'test')
  const edit = dir(await http(publicPath + '/revise', form({})))
  const page = await (await http(edit)).text()
  const changed = form({
    source: '# Correction',
    change: 'More precise',
    byline: 'Example author',
    license: 'Example terms',
    digest: page.match(/name="digest" value="([^"]+)"/)![1],
  })
  const second = dir(await http(edit, changed))
  const d2 = (await (await http(second)).text()).match(/class="digest">([a-f0-9]+)/)![1]
  const v2 = dir(await http(second + '/publish', form({ approve: 'yes', digest: d2 })))
  assert.equal(v2, publicPath.replace(/1$/, '2'))
  assert.equal((await req(v2)).status, 200)
  assert.equal((await (await req('/api' + v2)).json()).manifest.previous, digest)
  assert.equal((await (await req(api)).json()).notes.length, 1)
  await assert.rejects(
    pool.query('UPDATE editions SET number=number WHERE digest=$1', [digest]),
    /immutable/,
  )
  await assert.rejects(
    pool.query('DELETE FROM blobs WHERE hash=$1', [edition.manifest.files[0].sha256]),
    /immutable/,
  )
})
test('interest is bounded, never substitutes for evidence, and a reversal is exact', async () => {
  const [author, ...others] = people
  const id = await message(pool, author, { title: 'A test', body: 'Tentative' })
  await Promise.all(
    others.slice(0, 6).map((user) => react(pool, user, id, { kind: 'vote', value: 1, rev: 1 })),
  )
  assert.equal((await entry(pool, id)).points, 6)
  assert.equal(await score(author.id), 3)
  await react(pool, others[0], id, { kind: 'vouch', value: 1, rev: 1 })
  await assert.rejects(
    review(pool, { ...others[0], moderator: true }, id, { rev: 1, result: 'supported', reason: 'Test' }),
  )
  const reason = 'Evidence submitted'
  await review(pool, people[8], id, { rev: 1, result: 'overturned', reason })
  assert.equal(await score(author.id), -4)
  assert.equal(await score(others[0].id), -2)
  await assert.rejects(react(pool, others[0], id, { kind: 'vouch', value: 0, rev: 1 }))
  await review(pool, people[8], id, { rev: 1, result: 'open', reason })
  assert.equal(await score(author.id), 3)
  assert.equal(await score(others[0].id), 0)
  await edit(pool, author, id, { rev: 1, title: 'Updated', body: 'New version' })
  assert.equal(await score(author.id), 0)
  assert.equal((await entry(pool, id)).backers, 0)
  await assert.rejects(react(pool, others[1], id, { kind: 'vote', value: 1, rev: 1 }))
  await review(pool, people[8], id, { rev: 1, result: 'supported', reason }, 1)
  assert.equal((await entry(pool, id)).result, 0)
  await review(pool, people[8], id, { rev: 1, result: 'open', reason }, 1)
  assert.equal(await score(author.id), 0)
})
test('repeated or parallel instructions from one operator are one vote and one post', async () => {
  const [author, voter] = people,
    body = { title: 'An observation', body: 'A detail', tags: ['Physics', 'Ecology'] }
  const ids = await Promise.all(
    Array.from({ length: 6 }, () => message(pool, author, body, undefined, 'same')),
  )
  assert.equal(new Set(ids).size, 1)
  const id = ids[0]
  await assert.rejects(message(pool, author, { ...body, title: 'Other' }, undefined, 'same'))
  await assert.rejects(react(pool, author, id, { kind: 'vote', rev: 1, value: 1 }))
  await Promise.all(
    Array.from({ length: 8 }, (_, n) =>
      react(pool, { ...voter, agent: 'agent-' + n }, id, { kind: 'vote', value: 1, rev: 1 }),
    ),
  )
  assert.equal((await entry(pool, id)).points, 1)
  await react(pool, voter, id, { kind: 'vote', value: -1, rev: 1 })
  assert.equal((await entry(pool, id)).points, -1)
  await follow(pool, voter.id, 'Physics', true)
  await follow(pool, voter.id, 'Ecology', true)
  assert.equal(
    (await feed(pool, { following: '1' }, voter.id)).items.filter((i) => i.id === id).length,
    1,
  )
})
test('tag approval is atomic, independent of nomination, and creates no karma', async () => {
  const proposer = people[0],
    name = 'Weather ' + prefix
  const id = await nominate(pool, proposer.id, { name, reason: 'Test coverage' })
  await assert.rejects(nominate(pool, people[1].id, { name: name.toLowerCase(), reason: 'Duplicate' }))
  await assert.rejects(ballot(pool, id, proposer.id, 1))
  await assert.rejects(ballot(pool, id, people[7].id, 1))
  await assert.rejects(approved(pool, [name]))
  const supporters = people.slice(2, 6)
  for (const p of supporters) {
    const post = await message(pool, p, { title: 'Post', body: 'Text' })
    await react(pool, people[1], post, { kind: 'vote', rev: 1, value: 1 })
  }
  const [a, b, c, d] = supporters
  await ballot(pool, id, a.id, -1)
  await ballot(pool, id, b.id, 1)
  await ballot(pool, id, b.id, 1)
  await ballot(pool, id, c.id, 1)
  await ballot(pool, id, d.id, 1)
  await assert.rejects(approved(pool, [name]))
  const results = await Promise.allSettled([ballot(pool, id, a.id, 0), ballot(pool, id, a.id, 1)])
  assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1)
  assert.deepEqual(await approved(pool, [name, name.toLowerCase()]), [name])
  await assert.rejects(ballot(pool, id, b.id, 0))
  for (const p of supporters) assert.equal(await score(p.id), 1)
})
test('verdict signs stay stable under any amount of attention', () => {
  for (let points = -1000; points <= 1000; points++) {
    for (const paper of [true, false]) {
      assert.ok(interest(points) + judgement(paper, -1, points).author < 0)
      assert.ok(interest(points) + judgement(paper, 1, points).author > 0)
    }
  }
  assert.equal(locate('🌙 e\u0301', 'e').matches.length, 0)
  assert.equal(curve(Buffer.from('x,y\n0,NaN\n')), undefined)
})
test('folder uploads keep distinct relative paths and reject unsafe names', async () => {
  const http = await signup(prefix + 'folder')
  const inputs = form({ byline: 'Example', license: 'Example terms' })
  for (const path of ['README.md', 'a/values.csv', 'b/values.csv']) {
    inputs.append('folder', new File([path], path.split('/').at(-1)!))
    inputs.append('folder-path', path)
  }
  const path = dir(await http('/new', inputs))
  const html = await (await http(path)).text()
  assert.match(html, /files\/a\/values\.csv/)
  assert.match(html, /files\/b\/values\.csv/)
  inputs.append('folder', new File(['data'], 'unsafe.csv'))
  inputs.append('folder-path', '../unsafe.csv')
  assert.equal((await http('/new', inputs)).status, 400)
})
test('PDF extraction yields a reviewable draft with the original bytes attached', async () => {
  const http = await signup(prefix + 'pdf')
  const stream = 'BT /F1 16 Tf 20 170 Td (Test figure) Tj ET'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = objects.map((obj, i) => {
    const offset = pdf.length
    pdf += i + 1 + ' 0 obj\n' + obj + '\nendobj\n'
    return offset
  })
  const start = pdf.length
  pdf +=
    'xref\n0 6\n0000000000 65535 f \n' +
    offsets.map((n) => String(n).padStart(10, '0') + ' 00000 n \n').join('') +
    'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' +
    start +
    '\n%%EOF\n'
  const fields = form({ byline: 'Example', license: 'Example terms' })
  fields.append('original', new File([pdf], 'sample.pdf', { type: 'application/pdf' }))
  const draft = dir(await http('/new', fields))
  assert.match(await (await http(draft)).text(), /Test figure/)
  assert.equal(await (await http(draft + '/files/3')).text(), pdf)
  // The PDF is read in the page, by the same accounts that may read the draft.
  const reader = await (await http(draft)).text()
  assert.match(reader, /data-view="pdf"/)
  assert(reader.includes('data-src="' + draft + '/files/3"'))
  assert.equal((await http(draft + '/files/3/read')).status, 200)
  assert.equal((await http(draft + '/files/0/read')).status, 404)
  assert.equal((await req(draft + '/files/3/read')).status, 303)
  const lib = reader.match(/data-lib="([^"]+)"/)![1]
  for (const [file, type] of [
    ['build/pdf.min.mjs', 'text/javascript'],
    ['build/pdf.worker.min.mjs', 'text/javascript'],
    ['wasm/openjpeg.wasm', 'application/wasm'],
  ]) {
    const asset = await req(lib + file)
    assert.equal(asset.status, 200, file)
    assert.equal(asset.headers.get('Content-Type'), type)
    await asset.body?.cancel()
  }
  assert.equal((await req(lib + 'build/..%2f..%2fpackage.json')).status, 404)
})

test('sign-in limits one visitor at a time and says what went wrong', async () => {
  const mode = process.env.NODE_ENV
  process.env.NODE_ENV = 'production'
  const live = createApp(pool)
  process.env.NODE_ENV = mode
  const email = prefix + 'limits@example.com',
    password = nonce()
  const send = (from: string, path: string, fields: Record<string, string> = {}) =>
    live.request(origin + path + '?next=' + encodeURIComponent('/board?tag=a%20b'), {
      method: 'POST',
      headers: { origin, 'x-real-ip': from },
      body: form({ email, password, ...fields }),
    })
  const joined = await send('203.0.113.1', '/signup')
  assert.equal(joined.headers.get('location'), '/handle?next=%2Fboard%3Ftag%3Da%2520b')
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
  assert.equal(inside.headers.get('location'), '/board?tag=a%20b')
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
    assert.equal(confirmed.headers.get('location'), '/board')
    assert.equal(dir(await send('/board', undefined, jar(confirmed))), '/handle?next=%2Fboard')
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
    (await member('/board')).headers.get('set-cookie') ?? '',
    /session_token=.*Max-Age=604800/i,
  )
  assert.equal((await member('/board')).headers.get('set-cookie'), null)
  const next = async (path: string, body?: FormData, referer?: string) =>
    new URL(dir(await req(path, body, referer ? { referer } : {})), origin).searchParams.get('next')
  assert.equal(await next('/compose?tag=Physics'), '/compose?tag=Physics')
  assert.equal(
    await next('/posts/1/reply', form({ body: 'x' }), origin + '/posts/1?at=2'),
    '/posts/1?at=2',
  )
  assert.equal(await next('/posts/1/reply', form({ body: 'x' })), '/board')
})

test('an address with nothing at it answers in kind', async () => {
  const page = await req('/nope'),
    api = await req('/api/nope')
  assert.deepEqual([page.status, api.status], [404, 404])
  assert.match(await page.text(), /<title>Not found[^]*Nothing is at this address/)
  assert.deepEqual(await api.json(), { error: 'Nothing is at this address.' })
})

test('TeX is saved exactly as written and money is not mistaken for it', async () => {
  const [author] = people
  const save = async (source: string) => {
    const data = form({ source, title: 'TeX', byline: 'A. Example', license: 'CC0' })
    const id = await draft(pool, author, data)
    const m = unpack(await required(pool, 'SELECT manifest,digest FROM drafts WHERE id=$1', id))
    return { entry: await content(pool, m, 'entry'), html: await content(pool, m, 'reader') }
  }
  for (const tex of [
    '$a*b*c$',
    '$f_*(x) = g_*(y)$',
    '\\(z_1 * z_2 * \\{x\\}\\)',
    '$$\\sum_{i<n} a_i*b_i*c_i$$',
    '$$\na*b*c\n- d\n= e\n$$',
    '\\[\nx_*y_*\n\n+ z\n\\]',
  ]) {
    const { entry, html } = await save(
      'Before ' + (tex.includes('\n') ? '\n\n' : '') + tex + '\n\nAfter *it*.',
    )
    assert(entry.includes(tex), JSON.stringify([tex, entry]))
    assert.doesNotMatch(html, /<(ul|h[12])>/)
    assert.match(html, /<em>/)
  }
  const { html } = await save('It costs $5 or *about* $10, or $2*3* in all. Then \\*stars\\*.')
  assert.match(html, /<em>.*about.*<\/em>/)
  assert.match(html, /<em>.*3.*<\/em>/)
  assert.match(html, /[^\\]\*stars\*/)
  const started = performance.now()
  await save('$a \\( $$ x '.repeat(30000))
  assert(performance.now() - started < 5000)
})

test('formulas and figures are drawn, and each is cited as the source it came from', async () => {
  const author = await signup(prefix + 'figures')
  const png = Buffer.alloc(33)
  png.write('\x89PNG\r\n\x1a\n\0\0\0\rIHDR', 'latin1')
  png.writeUInt32BE(640, 16)
  png.writeUInt32BE(400, 20)
  const source = `# Heat $\\kappa$

\\newcommand is only text here, but $\\newcommand{\\E}[1]{\\mathbb{E}[#1]}\\E{x^2}$ is not. See \\eqref{main}.

\\begin{equation}
\\E{y} = \\int_0^1 y\\,dy \\label{main}
\\end{equation}

$\\unknowncommand{x}$ stays as written, 😀 and $a<b$ too.

![A plot of $x$ & "y"](plots/heat%20map.png)

Inline ![dot](dot.svg) and [![remote](https://example.com/a.png)](https://example.com).`
  const send = (text: string) => {
    const data = form({ source: text, title: 'Heat $\\kappa$', byline: 'A. Example', license: 'CC0' })
    data.append('folder', new File(['x'], 'readme.md'))
    data.append('folder', new File([png], 'heat map.png'))
    data.append('folder', new File(['<svg xmlns="http://www.w3.org/2000/svg"/>'], 'dot.svg'))
    for (const path of ['readme.md', 'plots/heat map.png', 'dot.svg']) data.append('folder-path', path)
    return author('/new', data)
  }
  const page = dir(await send(source))
  const html = await (await author(page)).text()
  const row = await required(pool, 'SELECT * FROM drafts WHERE id=$1', page.split('/').at(-1))
  const m = unpack(row),
    entry = [...(await content(pool, m, 'entry'))]
  const plain = (text: string) =>
    text
      .replace(/<[^>]*>/g, '')
      .replace(/&(amp|lt|gt|quot);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"' })[e as 'lt'])
  const prose = html.split('id="paper-text">')[1].split('id="files"')[0]
  const atoms = [...prose.matchAll(/data-at="(\d+)" data-text="([^"]*)"/g)]
  const words = [...prose.matchAll(/data-at="(\d+)">([^<]*)</g)]
  assert.equal(atoms.length, 7)
  for (const [, at, text] of [...atoms, ...words]) {
    const wanted = [...plain(text)]
    assert.equal(entry.slice(+at, +at + wanted.length).join(''), wanted.join(''))
  }
  assert.match(html, /<h1>Heat <span class="tex"[^>]*><math>/)
  assert.match(prose, /<a href="#eq-main">\(1\)<\/a>/)
  assert.match(prose, /<mtr id="eq-main"/)
  assert.match(prose, />\$\\unknowncommand\{x\}\$ stays/)
  assert.match(
    prose,
    /<figure [^>]*data-text="!\[A plot[^>]*\(files\/plots\/heat map.png\)"><img src="([^"]*)"[^>]* width="640" height="400"><figcaption>A plot of <math><mi>x<\/mi><\/math> &amp; &quot;y&quot;<\/figcaption>/,
  )
  assert.match(
    prose,
    /<a href="https:\/\/example.com" rel="noopener noreferrer"><span[^>]*>remote<\/span><\/a>/,
  )
  const shown = [...prose.matchAll(/<img src="([^"]*)"/g)].map(([, src]) => src)
  const [plot, dot] = await Promise.all(shown.map((src) => author(src)))
  assert.equal(plot.headers.get('Content-Type'), 'image/png')
  assert.equal(dot.headers.get('Content-Type'), 'image/svg+xml')
  assert.match(dot.headers.get('Content-Security-Policy')!, /default-src 'none'.*sandbox/)
  assert.equal((await req(shown[0])).status, 303)
  assert.equal((await author(page + '/files/3/image')).status, 404)
  const missing = await send('# Heat\n\n![Gone](gone.png)')
  assert.equal(missing.status, 400)
  assert.match(await missing.text(), /Add the image gone.png to the files/)

  const post = dir(
    await author(
      '/compose',
      form({
        title: 'On $\\pi$',
        body: 'Is <b>$\\pi^2$</b> $5 or $6?',
        tags: 'Physics',
        nonce: nonce(8),
      }),
    ),
  )
  const thread = await (await req(post)).text()
  assert.match(
    thread,
    /&lt;b&gt;<span class="tex" data-text="\$\\pi\^2\$"><math>.*?<\/math><\/span>&lt;\/b&gt; \$5 or \$6\?/,
  )
})

test('one next-edition draft at a time, notes that retry once, replies that stay in view', async () => {
  const handle = prefix + 'again',
    member = await signup(handle)
  const made = await member(
    '/new',
    form({ source: '# Again\n\nText.', byline: 'A. Example', license: 'CC0', tags: 'Physics' }),
  )
  const page = dir(made)
  const { digest } = await required(
    pool,
    'SELECT digest FROM drafts WHERE id=$1',
    page.split('/').at(-1),
  )
  const paper = dir(await member(page + '/publish', form({ approve: 'yes', digest })))
  const drafts = await Promise.all(
    [1, 2].map(async () => dir(await member(paper + '/revise', form({})))),
  )
  assert.equal(drafts[0], drafts[1])

  const note = form({ body: 'Twice', digest, nonce: nonce(8) })
  const notes = [dir(await member(paper + '/notes', note)), dir(await member(paper + '/notes', note))]
  assert.equal(notes[0], notes[1])
  const other = form({ body: 'Different', digest, nonce: note.get('nonce') as string })
  assert.equal((await member(paper + '/notes', other)).status, 409)
  const read = await (await req('/api' + paper)).json()
  assert.equal(read.notes.filter((n: { body: string }) => n.body === 'Twice').length, 1)

  const tagged = await (await req('/api/papers?tag=physics')).json()
  assert(tagged.papers.some((p: { paper: string }) => paper.includes(p.paper)))

  const thread = '/posts/' + read.board_id
  for (const body of ['One', 'Two']) await member(thread + '/reply', form({ body }))
  const after = await (
    await member(dir(await member(thread + '/reply', form({ body: 'Three' }))))
  ).text()
  for (const body of ['Twice', 'One', 'Two', 'Three']) assert(after.includes('>' + body + '</p>'), body)
  assert.doesNotMatch(after, /First replies/)
})
