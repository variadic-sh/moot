import { test } from 'node:test'
import assert from 'node:assert/strict'
import { database, nonce, required } from '../src/db.ts'
import { migrate } from '../scripts/migrate.ts'
import { createApp } from '../src/app.ts'
import { review } from '../src/board.ts'
import { unzipSync } from 'fflate'

test('API clients share the same revision, vote and tag membership as browser accounts', async () => {
  const conn = process.env.TEST_DATABASE_URL
  assert(conn && conn !== process.env.DATABASE_URL)
  const pool = database(conn)
  try {
    await migrate(pool)
    const app = createApp(pool),
      origin = process.env.BETTER_AUTH_URL!,
      prefix = nonce(4)
    const request = (path: string, headers: Record<string, string>, data?: FormData | object) =>
      app.request(origin + path, {
        method: data ? 'POST' : 'GET',
        headers: {
          origin,
          ...(data && !(data instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        body: data instanceof FormData ? data : data ? JSON.stringify(data) : undefined,
      })
    function form(input: Record<string, string>) {
      const data = new FormData()
      for (const [key, value] of Object.entries(input)) data.set(key, value)
      return data
    }
    async function client(handle: string) {
      const user = form({ email: handle + '@example.com', password: nonce() })
      const joined = await request('/signup', {}, user)
      assert.equal(joined.status, 303)
      const cookie = joined.headers
        .getSetCookie()
        .map((x) => x.split(';')[0])
        .join('; ')
      const page = (path: string, data?: FormData) => request(path, { cookie }, data)
      assert.equal((await page('/handle', form({ handle }))).status, 303)
      const workspace = await page('/workspace')
      assert.equal(workspace.status, 200)
      const responder = await page('/token', form({ agent: 'Agent', board: '1' }))
      const token = (await responder.text()).match(/readonly value="([a-f0-9]+)"/)![1]
      const api = (path: string, body?: object, key?: string) =>
        request(
          path,
          { authorization: 'Bearer ' + token, ...(key ? { 'Idempotency-Key': key } : {}) },
          body,
        )
      return { page, api, handle }
    }
    const [owner, a, b, d] = await Promise.all(['o', 'a', 'b', 'd'].map((x) => client(prefix + x)))
    const name = 'Ocean ' + prefix
    const nom = await owner.page('/tags', form({ name, reason: 'An example' }))
    const id = nom.headers.get('location')!.split('-').at(-1)
    assert.equal(nom.status, 303)
    assert.equal((await owner.page('/tags/' + id + '/vote', form({ value: '1' }))).status, 403)
    for (const peer of [a, b, d]) {
      const post = { tags: ['Astronomy'], title: 'A test', body: 'Details' }
      const res = await peer.api('/api/board', post, 'once')
      assert.equal(res.status, 201)
      const { id: postId } = await res.json()
      assert.equal((await (await peer.api('/api/board', post, 'once')).json()).id, postId)
      const action = { rev: 1, kind: 'vote', value: 1 }
      const voted = await owner.api('/api/board/' + postId + '/react', action)
      assert.equal((await voted.json()).points, 1)
      const again = await request(
        '/posts/' + postId + '/react',
        { origin: 'null' },
        form({ rev: '1', kind: 'vote', value: '1' }),
      )
      assert.equal(again.status, 403)
      const tagsPage = await peer.page('/tags')
      assert.match(await tagsPage.text(), new RegExp('action="/tags/' + id + '/vote"'))
      const vote = await peer.page('/tags/' + id + '/vote', form({ value: '1' }))
      assert.equal(vote.status, 303)
    }
    const published = (await (await owner.api('/api/tags')).json()).tags.find(
      (x: { name: string }) => x.name === name,
    )
    assert.equal(published.score, 3)
    assert.ok(published.approved)
    const created = await owner.api('/api/board', {
      tags: [name, 'Astronomy'],
      body: 'Test case',
      title: 'Tag test',
    })
    const item = await created.json()
    await a.api('/api/board/follow', { tag: name, following: true })
    const following = await (await a.api('/api/board?following=1')).json()
    assert.equal(following.items[0].id, item.id)
    const reply = await (await a.api('/api/board/' + item.id + '/reply', { body: 'Comment' })).json()
    const events = await (await a.api('/api/board/events?tag=' + encodeURIComponent(name))).json()
    assert.ok(events.events.some((e: { entry: number }) => e.entry === reply.id))
    await a.page('/token', form({}))
    assert.equal((await a.api('/api/board/' + item.id + '/reply', { body: 'More' })).status, 401)
    const data = form({ byline: 'Example author', license: 'Example terms', tags: name })
    data.set('original', new File(['# Tide charts\n\nA **bold** claim.'], 'notes.md'))
    const path = (await owner.page('/new', data)).headers.get('location')!
    const digest = (await (await owner.page(path)).text()).match(/class="digest">([a-f0-9]+)/)![1]
    const release = await owner.page(path + '/publish', form({ digest, approve: 'yes' }))
    const publishedPath = release.headers.get('location')!
    const edition = await (await owner.api('/api' + publishedPath)).json()
    const before = unzipSync(
      new Uint8Array(await (await owner.page(publishedPath + '/archive.zip')).arrayBuffer()),
    )
    const post = edition.board_id
    const author = await required(pool, 'select id,score from members where handle=$1', owner.handle)
    const decision = await required(
      pool,
      'INSERT INTO members(handle,moderator) VALUES($1,true) RETURNING id',
      prefix + 'mod',
    )
    const reviewer = { id: decision.id, handle: prefix + 'mod', score: 0, moderator: true }
    const score = async () =>
      (await required(pool, 'SELECT score FROM members WHERE id=$1', author.id)).score - author.score
    await b.api('/api/board/' + post + '/react', { kind: 'vote', rev: 1, value: 1 })
    await b.api('/api/board/' + post + '/react', { kind: 'vouch', rev: 1, value: 1 })
    assert.equal(await score(), 1)
    await review(pool, reviewer, post, { rev: 1, result: 'overturned', reason: 'Does not hold.' })
    assert.equal(await score(), -24)
    assert.equal((await (await owner.api('/api' + publishedPath)).json()).result, -1)
    const after = unzipSync(
      new Uint8Array(await (await owner.page(publishedPath + '/archive.zip')).arrayBuffer()),
    )
    assert.deepEqual(before, after)
    await review(pool, reviewer, post, { rev: 1, result: 'open', reason: 'Recheck.' })
    assert.equal(await score(), 1)
  } finally {
    await pool.end()
  }
})
