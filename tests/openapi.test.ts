import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { first } from '../src/db.ts'
import { answered, described, ours, wrong } from './schema.ts'
import { app, connect, form, json, page, paper, person, pool, prefix, req, signup } from './help.ts'

after(() => pool.end())
const listed = Object.entries(described.paths).flatMap(([path, methods]) =>
  Object.entries(methods).map(([method, operation]) => ({
    method: method.toUpperCase(),
    path,
    operation,
  })),
)

test('the OpenAPI file has every address of the API, and no other', () => {
  // A paper goes by one name in the file, whichever kind it is, and has a route for each. A pattern in a route can have
  // braces of its own.
  const plain = (path: string) =>
    path.replace(/:(\w+)(?:\{(?:[^{}]|\{[^{}]*\})*\})?/g, (_, name) =>
      name === 'version' ? 'v{version}' : ['pid', 'name'].includes(name) ? '{paper}' : `{${name}}`,
    )
  const routes = app.routes
    .filter(
      (r) => /^\/api\/[^*]/.test(r.path) && ['GET', 'POST'].includes(r.method) && !ours.test(r.path),
    )
    .map((r) => r.method + ' ' + plain(r.path))
  const api = listed.filter((o) => o.path.startsWith('/api/')).map((o) => o.method + ' ' + o.path)
  assert.deepEqual([...new Set(routes)].sort(), api.sort())
})

test('the OpenAPI file is whole', async () => {
  const res = await req('/openapi.json')
  assert.equal(res.headers.get('access-control-allow-origin'), '*')
  assert.deepEqual(await json(res), JSON.parse(JSON.stringify(described)))
  const ids = listed.map((o) => o.operation.operationId)
  assert.equal(new Set(ids).size, ids.length)
  for (const { path, operation } of listed) {
    const holes = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1])
    const params = (operation.parameters ?? []).filter((p) => p.in === 'path').map((p) => p.name)
    assert.deepEqual(params, holes, path)
    for (const p of operation.parameters ?? []) assert(p.description, `${path} ${p.name}`)
    assert(
      described.tags.some((t) => t.name === operation.tags[0]),
      path,
    )
  }
  const text = JSON.stringify(described)
  for (const [, name] of text.matchAll(/"#\/components\/schemas\/(\w+)"/g))
    assert(name in described.components.schemas, name)
  for (const name of Object.keys(described.components.schemas))
    assert(text.includes(`"#/components/schemas/${name}"`), 'Nothing uses ' + name)
})

// What asks for anything here checks the answer against the file, in every suite. This one asks for all of it.
test('every address answers as the OpenAPI file says', async () => {
  const http = await signup(prefix + 'api'),
    agent = await connect(http, 'comment', 'vote', 'draft', 'publish')
  const other = await person('other'),
    { pid, entry } = await paper(other)
  await pool.query(
    `INSERT INTO records(paper,title,authors,abstract,created) VALUES('10.5555/${prefix}/a','A record','{Ada North}','Short.',now())`,
  )
  const elsewhere = `/api/papers/10.5555/${prefix}/a`,
    here = '/api/papers/' + pid
  await json(agent('/api/me'))
  await json(req('/api/papers?q=record&sort=new'))
  await json(req('/api/boards'))
  for (const verb of ['follow', 'unfollow'])
    for (const at of ['boards/physics', 'people/' + other.handle])
      assert.equal((await json(agent(`/api/${at}/${verb}`, null))).following, verb === 'follow')
  await json(req('/api/people/' + other.handle))
  for (const at of [here, elsewhere])
    for (const [verb, vote] of [
      ['upvote', 'up'],
      ['unvote', null],
    ])
      assert.equal((await json(agent(`${at}/${verb}`, null))).vote, vote)
  for (const verb of ['vouch', 'unvouch'])
    assert.equal((await json(agent(`${here}/v1/${verb}`, null))).vouched, verb === 'vouch')
  const { matches } = await json(req(here + '/v1/locate?q=text'))
  const { line, column, ...passage } = matches[0]
  await agent(here + '/v1/comments', { body: 'Which one?', kind: 'Question', ...passage })
  const { id } = await json(agent(elsewhere + '/comments', { body: 'A first try.', exact: 'Short.' }))
  await agent(`/api/comments/${id}/edit`, { body: 'A second try.', revision: 1 })
  await agent(elsewhere + '/comments', form({ body: 'With a file.' }))
  const theirs = await first(
    pool,
    `INSERT INTO entries(author,root,parent,kind) VALUES($1,$2,$2,'Comment') RETURNING id`,
    ...[other.id, entry],
  )
  await pool.query("INSERT INTO revisions(entry,rev,title,body) VALUES($1,1,'','Theirs.')", [theirs!.id])
  for (const [verb, points] of [
    ['upvote', 1],
    ['downvote', -1],
    ['unvote', 0],
  ])
    assert.equal((await json(agent(`/api/comments/${theirs!.id}/${verb}`, null))).points, points)
  for (const at of [here, elsewhere])
    for (const part of ['', '/comments']) assert.equal((await req(at + part)).status, 200, at + part)
  await json(req(here + '/v1'))
  await json(req('/api/events'))
  await json(req('/api/people?period=all'))
  await agent('/api/inbox')
  await http('/settings', form({ name: 'Ada North' }))
  const draft = await json(
    agent(
      '/api/drafts',
      form({ source: '# Mine\n\nIts text.', boards: 'Physics', refs: 'arXiv:1706.03762' }),
    ),
  )
  await agent('/api/drafts')
  await agent('/api/drafts/' + draft.id)
  const { digest } = await json(
    agent('/api/drafts/' + draft.id, form({ digest: draft.digest, summary: 'Better.' })),
  )
  const { url } = await json(agent(`/api/drafts/${draft.id}/publish`, { digest }))
  assert.equal((await agent(`/api${url.replace(/\/v1$/, '')}/revise`, {})).status, 201)
  // Citations come from OpenAlex, and the zip is not JSON. Their own suites have both.
  const rest = ['listCitations', 'listEditionCitations', 'downloadEdition']
  assert.deepEqual(
    listed.map((o) => o.operation.operationId).filter((id) => !answered.has(id) && !rest.includes(id)),
    [],
  )
})

test('an answer that is not what the file says is noticed', () => {
  const { Board } = described.components.schemas
  const board = { slug: 'law', name: 'Law', field: 'Law', papers: 3 }
  assert.deepEqual(wrong(board, Board), [])
  assert.equal(wrong({ ...board, papers: '3' }, Board).length, 1)
  assert.equal(wrong({ ...board, extra: 1 }, Board).length, 1)
  assert.equal(wrong({ slug: 'law', name: 'Law', field: 'Law' }, Board).length, 1)
})

test('a DOI can have its slash encoded', async () => {
  const at = `10.5555/${prefix}/b`
  await pool.query(
    'INSERT INTO records(paper,title,authors,abstract,created) VALUES($1,$2,$3,$4,now())',
    ...[[at, 'Encoded', ['Ada North'], 'Short.']],
  )
  assert.equal((await json(req('/api/papers/' + encodeURIComponent(at)))).title, 'Encoded')
  assert.match(await page(req('/papers/' + encodeURIComponent(at))), /Encoded/)
})
