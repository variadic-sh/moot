import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { database, nonce, required, hash } from '../src/db.ts'
import { migrate } from '../scripts/migrate.ts'
import { createApp } from '../src/app.ts'
import { unzipSync } from 'fflate'
import { interest, judgement } from '../src/karma.ts'
import { curve, locate } from '../src/paper.ts'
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
async function signup(name: string) {
  const r = await req(
    '/account',
    form({ action: 'register', handle: name, email: name + '@example.com', password: nonce() }),
  )
  assert.equal(r.status, 303)
  const cookie = r.headers
    .getSetCookie()
    .map((x) => x.split(';')[0])
    .join('; ')
  assert.ok(cookie)
  const http = (path: string, body?: FormData) => req(path, body, { cookie })
  assert.equal((await http('/workspace')).status, 200)
  return http
}
test('server-rendered landing page uses a working relative query in any environment', async () => {
  const page = await req('/')
  assert.equal(page.headers.get('referrer-policy'), 'same-origin')
  assert.equal((await req('/account', form({}), { origin: 'null' })).status, 403)
  const html = await page.text()
  assert.doesNotMatch(html, /localhost|127\.0\.0\.1|curl /i)
  assert.match(html, /id="execute"/)
  const example = html.match(/href="(\/api\/papers[^"]*)" id="execute"/)![1]
  assert.equal((await req(example)).status, 200)
  for (const path of [
    '/board',
    '/archive',
    '/tags',
    '/about',
    '/account',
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
})
