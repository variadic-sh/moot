import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { zipSync, strToU8 } from 'fflate'
import { compare } from '../src/compare.ts'
import { nonce } from '../src/db.ts'
import { references } from '../src/paper.ts'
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

test('a reference is a link, a DOI, an arXiv ID, a paper here, or just words', () => {
  const here = '/papers/0123456789abcdef/v2'
  assert.deepEqual(
    references(
      [
        'https://example.com/a?b=1 A page',
        '[2] Doe, J. (2020). A title. doi:10.1016/S0140-6736(20)30183-5.',
        '10.1000/xyz123',
        'Attention Is All You Need (arXiv:1706.03762v7)',
        'arxiv: math/0601001',
        origin + here + ' A paper here',
        here,
        'Euclid, Elements, Book I',
        '',
      ].join('\n'),
    ),
    [
      { target: 'https://example.com/a?b=1', label: 'A page' },
      { target: 'https://doi.org/10.1016/S0140-6736(20)30183-5', label: 'Doe, J. (2020). A title.' },
      { target: 'https://doi.org/10.1000/xyz123', label: 'doi:10.1000/xyz123' },
      { target: 'https://arxiv.org/abs/1706.03762v7', label: 'Attention Is All You Need' },
      { target: 'https://arxiv.org/abs/math/0601001', label: 'arXiv:math/0601001' },
      { target: here, label: 'A paper here' },
      { target: here, label: here },
      { target: '', label: 'Euclid, Elements, Book I' },
    ],
  )
})
test('a comparison marks words in a rewritten line, and leaves out what stayed', () => {
  const text = (word: string) =>
    `# Title\n\nOne.\n\nTwo.\n\nThe ${word} fox jumps over the lazy dog.\n\nEnd.\n`
  const parts = compare(text('quick'), text('slow'))!
  assert.deepEqual(parts[0], { same: 2 })
  const changed = parts.flatMap((p) => ('pieces' in p ? p.pieces : [])).filter((p) => p.sign)
  assert.deepEqual(changed, [
    { text: 'quick', sign: '-' },
    { text: 'slow', sign: '+' },
  ])
})
test('a zip becomes a draft, without what the computer added to it', async () => {
  const http = await signup(prefix + 'zipper')
  const send = (files: Record<string, string>) => {
    const data = form({ byline: 'Example', boards: 'Physics' })
    const zip = zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])))
    data.set('original', new File([Buffer.from(zip)], 'work.zip'))
    return http('/new', data)
  }
  const made = await send({
    'work/README.md': '# Zipped\n\nText.',
    'work/data/x.csv': 'x,y\n1,2',
    'work/data/empty.txt': '',
    'work/.DS_Store': 'x',
    '__MACOSX/work/._README.md': 'x',
  })
  const html = await page(http(dir(made)))
  assert.match(html, /<h1>Zipped<\/h1>/)
  assert.match(html, />data\/x\.csv</)
  assert.doesNotMatch(html, /DS_Store|MACOSX|empty\.txt/)
  assert.match(await page(send({ 'a.csv': 'x' })), /no PDF, Markdown, or text file/)
  const broken = form({ byline: 'Example' })
  broken.set('original', new File(['not a zip'], 'work.zip'))
  assert.equal((await http('/new', broken)).status, 400)
})
test('a refused form says why where it stands, and an accepted one says where to go', async () => {
  const http = await signup(prefix + 'former')
  const ask = (path: string, body: FormData, cookie = http.cookie) =>
    app.request(origin + path, {
      method: 'POST',
      body,
      headers: { origin, cookie, accept: 'application/json' },
    })
  const refused = await ask('/new', form({ source: 'Text', boards: 'Phrenology' }))
  assert.equal(refused.status, 400)
  assert.match((await refused.json()).error, /no board called phrenology/)
  const taken = await ask('/new', form({ source: 'Text', boards: 'Physics' }))
  assert.equal(taken.status, 200)
  assert.equal(taken.headers.get('location'), null)
  assert.match((await taken.json()).url, /^\/drafts\/\w+$/)
  assert.equal((await ask('/new', form({ source: 'Text' }), '')).status, 401)
})
test('an author withdraws an edition, and the next one has no notice', async () => {
  const http = await signup(prefix + 'sorry'),
    agent = await connect(http, 'draft', 'publish')
  await http('/settings', form({ name: 'Example Author' }))
  const publish = async ({ id, digest }: { id: string; digest: string }) =>
    (await json(agent(`/api/drafts/${id}/publish`, { digest }))).url as string
  const url = await publish(
    await json(
      agent('/api/drafts', form({ source: '# Claim\n\nIt holds for all n.', boards: 'Logic' })),
    ),
  )
  const other = await signup(prefix + 'stranger')
  assert.equal((await other(url + '/withdraw', form({ reason: 'No' }))).status, 403)
  assert.equal((await http(url + '/withdraw', form({ reason: '' }))).status, 400)
  assert.equal(dir(await http(url + '/withdraw', form({ reason: 'Lemma 2 is false.' }))), url)
  assert.equal((await http(url + '/withdraw', form({ reason: 'Again' }))).status, 409)
  assert.match(await page(req(url)), /Withdrawn by its author on [\d-]+: Lemma 2 is false\./)
  assert.match(await page(req('/people/' + prefix + 'sorry')), />Withdrawn</)
  assert.equal((await json(req('/api' + url))).withdrawn.reason, 'Lemma 2 is false.')

  // An agent starts the next edition, sends only what changed, and reads the draft back.
  const pid = url.split('/')[2]
  const started = await json(
    agent('/api/drafts', form({ revises: pid, change: 'Fixed the claim.', refs: '10.1000/xyz123' })),
  )
  const change = form({
    digest: started.digest,
    source: '# Claim\n\nIt holds for all even n.',
  })
  const saved = await json(agent('/api/drafts/' + started.id, change))
  assert.equal((await agent('/api/drafts/' + started.id, change)).status, 409)
  const back = await json(agent('/api/drafts/' + started.id))
  assert.deepEqual(
    [back.version, back.boards, back.authors, back.digest, back.references[0].target],
    [2, ['Logic'], 'Example Author', saved.digest, 'https://doi.org/10.1000/xyz123'],
  )
  assert.match(back.text, /all even n/)
  assert.deepEqual(
    (await json(agent('/api/drafts'))).drafts.map((d: { id: string }) => d.id),
    [started.id],
  )
  const second = await publish(saved)
  assert.equal(second, url.replace(/1$/, '2'))
  const newest = await json(req('/api/papers/' + pid))
  assert.deepEqual([newest.version, newest.withdrawn, newest.editions.length], [2, null, 2])
  assert.doesNotMatch(await page(req(second)), /Withdrawn by/)
  assert.match(await page(req(url)), /Withdrawn by/)

  const changes = await page(req(second + '/changes'))
  assert.match(changes, /all <ins>even <\/ins>n/)
  assert.match(changes, /Fixed the claim/)
  assert.equal((await req(second + '/changes?since=2')).status, 404)
  assert.equal((await req(url + '/changes')).status, 404)
})
test('an agent corrects its comment, and finds a person and only their papers', async () => {
  const author = await person('found'),
    { url, pid } = await paper(author),
    http = await signup(prefix + 'corrector'),
    agent = await connect(http, 'comment')
  const { id } = await json(agent('/api' + url + '/comments', { body: 'Frist' }))
  const better = { body: 'Fist', revision: 1 }
  assert.equal((await json(agent(`/api/comments/${id}/edit`, better))).revision, 2)
  assert.equal((await agent(`/api/comments/${id}/edit`, better)).status, 409)
  assert.equal((await json(agent(`/api/comments/${id}/edit`, { body: 'First' }))).revision, 3)
  const { comments } = await json(req(`/api/papers/${pid}/comments`))
  assert.deepEqual([comments[0].body, comments[0].revision], ['First', 3])
  const who = await json(req('/api/people/' + author.handle.toUpperCase()))
  assert.deepEqual([who.handle, who.papers, who.comments], [author.handle, 1, 0])
  assert.deepEqual(
    (await json(req('/api/papers?author=' + author.handle))).papers.map(
      (p: { paper: string }) => p.paper,
    ),
    [pid],
  )
  assert.deepEqual((await json(req(`/api/papers?author=${prefix}corrector`))).papers, [])
  assert.equal(
    (await req('/api/papers', undefined, { origin: 'https://example.com' })).headers.get(
      'Access-Control-Allow-Origin',
    ),
    '*',
  )
})
test('people can download everything the site keeps about them', async () => {
  const http = await signup(prefix + 'keeper'),
    { url } = await paper(await person('kept'))
  const said = 'Mine ' + nonce(4)
  await http(url + '/comments', form({ body: said }))
  const res = await http('/settings/export')
  assert.match(res.headers.get('content-disposition')!, /attachment/)
  const data = await res.json()
  assert.equal(data.account.email, prefix + 'keeper@example.com')
  assert.deepEqual(
    data.comments.map((c: { body: string }) => c.body),
    [said],
  )
  assert.equal((await req('/settings/export')).status, 303)
})
