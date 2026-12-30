import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { hash, required } from '../src/db.ts'
import {
  app,
  connect,
  dir,
  form,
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

test('a token does what it was made for and nothing else', async () => {
  const http = await signup(prefix + 'owner'),
    { url, pid } = await paper(await person('author'))
  const talker = await connect(http, 'comment'),
    voter = await connect(http, 'vote'),
    writer = await connect(http, 'draft')
  assert.equal((await req('/api/me')).status, 401)
  const me = await json(talker('/api/me'))
  assert.deepEqual([me.handle, me.token, me.permissions], [prefix + 'owner', 'Lab', ['comment']])

  const body = { body: 'From an agent' }
  assert.equal((await voter('/api' + url + '/comments', body)).status, 403)
  const said = await talker('/api' + url + '/comments', body, 'once')
  assert.equal(said.status, 201)
  const { id } = await said.json()
  assert.equal((await json(talker('/api' + url + '/comments', body, 'once'))).id, id)
  assert.equal((await talker('/api' + url + '/comments', { body: 'Other' }, 'once')).status, 409)
  assert.match(await page(req(url)), new RegExp('Lab <span>for</span></span>@' + prefix + 'owner'))

  assert.equal((await talker('/api/papers/' + pid + '/upvote', null)).status, 403)
  assert.equal((await json(voter('/api/papers/' + pid + '/upvote', null))).points, 1)
  assert.equal((await json(voter('/api' + url + '/vouch', null))).backers, 1)
  assert.equal((await json(voter('/api/boards/physics/follow', null))).following, true)
  assert.equal((await voter('/api/comments/' + id + '/upvote', null)).status, 403)
  // A browser's form cannot be sent from somewhere else.
  assert.equal(
    (await req('/papers/' + pid + '/vote', form({ value: '1' }), { origin: 'null' })).status,
    403,
  )

  const draft = await json(
    writer('/api/drafts', form({ source: '# Tides\n\nText.', boards: 'Physics' })),
  )
  assert.equal(
    (await writer('/api/drafts/' + draft.id + '/publish', { digest: draft.digest })).status,
    403,
  )
})
test('an agent publishes only with leave to, under a real name', async () => {
  const http = await signup(prefix + 'publisher'),
    agent = await connect(http, 'draft', 'publish')
  const send = () =>
    json(agent('/api/drafts', form({ source: '# Tides\n\nText.', boards: ['Physics', 'Oceanography'] })))
  const early = await send()
  assert.match(
    (await json(agent('/api/drafts/' + early.id + '/publish', { digest: early.digest }))).error,
    /real name/,
  )
  await http('/settings', form({ name: 'Wren Example' }))
  const { id, digest } = await send()
  assert.equal((await agent('/api/drafts/' + id + '/publish', { digest: early.digest })).status, 409)
  const { url } = await json(agent('/api/drafts/' + id + '/publish', { digest }))
  const read = await json(req('/api' + url))
  assert.deepEqual([read.authors, read.agent, read.digest], ['Wren Example', 'Lab', digest])
  assert.match(await page(req(url)), /with Lab/)
  const someone = await connect(await signup(prefix + 'thief'), 'publish')
  assert.equal(
    (await someone('/api/drafts/' + early.id + '/publish', { digest: early.digest })).status,
    404,
  )
})
test('a token stops when it is revoked or expires, and a mistyped one is caught', async () => {
  const http = await signup(prefix + 'keys'),
    [one, two] = [await connect(http, 'comment'), await connect(http, 'comment')]
  const settings = await page(http('/settings'))
  assert(settings.includes(one.token.slice(-4)) && !settings.includes(one.token))
  const kept = await required(
    pool,
    'SELECT id FROM tokens WHERE tail=$1 ORDER BY id DESC LIMIT 1',
    one.token.slice(-4),
  )
  assert.equal(dir(await http('/tokens/' + kept.id + '/revoke', form({}))), '/settings#tokens')
  assert.equal((await one('/api/me')).status, 401)
  assert.equal((await two('/api/me')).status, 200)
  const last = two.token.at(-1) === 'a' ? 'b' : 'a'
  assert.equal(
    (await req('/api/me', undefined, { authorization: 'Bearer ' + two.token.slice(0, -1) + last }))
      .status,
    401,
  )
  await pool.query("UPDATE tokens SET expires=now()-interval '1 second' WHERE tail=$1", [
    two.token.slice(-4),
  ])
  assert.equal((await two('/api/me')).status, 401)
  assert.equal(
    (await http('/tokens', form({ name: 'Lab', permissions: ['everything'], days: '30' }))).status,
    400,
  )
  assert.equal(
    (await http('/tokens', form({ name: 'Lab', permissions: ['comment'], days: '31' }))).status,
    400,
  )
})
test('a copy of the command from before the site was renamed keeps working', async () => {
  const made = await connect(await signup(prefix + 'early'), 'comment')
  const old = async (token: string) => {
    await pool.query('UPDATE tokens SET hash=$1 WHERE hash=$2', [hash(token), hash(made.token)])
    return req('/api/me', undefined, { authorization: 'Bearer ' + token })
  }
  assert.equal((await old(made.token.replace('moot_', 'openken_'))).status, 200)
  assert.equal((await made('/api/me')).status, 401)

  const { pid } = await paper(await person('older'))
  // Pages moved. The API and the tools did not, because a redirect loses the token.
  const there = (path: string, init?: RequestInit) => app.request('https://openken.org' + path, init)
  const moved = await there('/papers/' + pid + '?sort=new')
  assert.deepEqual(
    [moved.status, moved.headers.get('location')],
    [301, origin + '/papers/' + pid + '?sort=new'],
  )
  assert.equal((await there('/install.sh')).status, 301)
  assert.equal((await there('/about', { method: 'HEAD' })).status, 301)
  assert.equal((await there('/api/papers/' + pid)).status, 200)
  assert.equal((await there('/healthz')).status, 200)
  const asked = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }
  for (const path of ['/mcp', '/api/logins', '/unsubscribe/none'])
    assert.notEqual((await there(path, asked)).status, 301, path)
  const from = async (name: string) =>
    (await json(req('/api/papers?sort=new&from=' + name))).papers.map((p: { paper: string }) => p.paper)
  assert((await from('openken')).includes(pid))
  assert.deepEqual(await from('openken'), await from('moot'))
})
test('a copy of the command from before each vote had a verb keeps working', async () => {
  const http = await signup(prefix + 'number'),
    { token } = await connect(http, 'vote'),
    { url, pid } = await paper(await person('voted'))
  // Its requests are not in the API's description, so these go around what checks them against it.
  const old = async (path: string, body: object) => {
    const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' }
    return json(
      app.request(origin + '/api' + path, { method: 'POST', headers, body: JSON.stringify(body) }),
    )
  }
  const voted = async (value: number) => (await old(`/papers/${pid}/vote`, { value })).vote
  assert.deepEqual([await voted(1), await voted(0)], [1, 0])
  assert.match((await old(`/papers/${pid}/vote`, { value: -1 })).error, /only be voted up/)
  assert.match((await old(`/papers/${pid}/vote`, {})).error, /Invalid vote/)
  const backers = async (value: number) => (await old(url + '/vouch', { value })).backers
  assert.deepEqual([await backers(1), await backers(0)], [1, 0])
  for (const following of [true, false])
    for (const at of ['/boards/physics', '/people/' + prefix + 'voted'])
      assert.equal((await old(at + '/follow', { following })).following, following)
})
