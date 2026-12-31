import { after, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { zipSync } from 'fflate'
import { nonce } from '../src/db.ts'
import { connect, form, json, pool, prefix, req, signup, type Body, type Http } from './help.ts'

after(() => pool.end())

// Each test has an author of its own, because one can only upload so many drafts in an hour.
let http: Http, agent: Awaited<ReturnType<typeof connect>>, handle: string
beforeEach(async () => {
  handle = prefix + 'up' + nonce(3)
  http = await signup(handle)
  await http('/settings', form({ name: 'Ada North' }))
  agent = await connect(http, 'draft', 'publish')
})
type Fields = Record<string, string | string[]>
// A folder as the command sends it: each file, and where it is.
const folder = (files: Record<string, string>, fields: Fields = {}) => {
  const data = form(fields)
  for (const [path, text] of Object.entries(files)) {
    data.append('folder', new File([text], path.split('/').at(-1)!))
    data.append('folder-path', path)
  }
  return data
}
const said = async (body: Body, at = '/api/drafts') => (await json(agent(at, body))).error as string
const save = async (body: Body, at = '/api/drafts') => {
  const { id } = await json(agent(at, body))
  const saved = await json(agent('/api/drafts/' + id))
  const names = (role: string) =>
    saved.files.filter((f: { role: string }) => f.role === role).map((f: { name: string }) => f.name)
  return { ...saved, original: names('original')[0], with: names('attachment') }
}
const publish = async ({ id, digest }: { id: string; digest: string }) =>
  json(agent(`/api/drafts/${id}/publish`, { digest }))

test('the paper in a folder is README.md, or the only file that could be, or the one that is named', async () => {
  const data = { 'data/counts.csv': 'x\n1', 'data/README.md': '# About the data' }
  for (const [files, original, fields] of [
    [{ 'README.md': '# A', 'notes.md': '# B' }, 'README.md', {}],
    [{ 'main.md': '# A', ...data }, 'main.md', {}],
    [{ 'src/main.txt': 'A', 'src/a.csv': 'x\n1' }, 'src/main.txt', {}],
    [{ 'README.md': '# A', 'notes.md': '# B' }, 'notes.md', { paper: './notes.md' }],
  ] as [Record<string, string>, string, Fields][]) {
    const saved = await save(folder(files, fields))
    assert.equal(saved.original, 'original/' + original)
    assert.deepEqual(
      saved.with.sort(),
      Object.keys(files)
        .filter((name) => name !== original)
        .map((name) => 'files/' + name)
        .sort(),
    )
  }
  const two = { 'a.md': '# A', 'b.md': '# B' }
  assert.match(await said(folder(two)), /could be the paper: a\.md, b\.md/)
  assert.match(await said(folder(two, { paper: 'c.md' })), /c\.md is not/)
  assert.match(await said(folder({ 'a.csv': 'x\n1' })), /no PDF, Markdown, or text file/)
  // The page has no way to name one.
  assert.equal((await http('/new', folder(two))).status, 400)
  const zip = form({ paper: 'b.md' })
  const packed = Object.entries(two).map(([name, text]) => [name, new TextEncoder().encode(text)])
  zip.set('original', new File([Buffer.from(zipSync(Object.fromEntries(packed)))], 'two.zip'))
  assert.equal((await save(zip)).title, 'B')
})

test('a change to a draft keeps what it does not name', async () => {
  const first = await save(
    folder({ 'paper.md': '# One\n\nText.', 'a.csv': 'x\n1', 'b.csv': 'x\n2' }, { boards: 'Law' }),
  )
  const at = '/api/drafts/' + first.id
  // A new file takes the place of the one with its name, and needs no paper beside it.
  const second = await save(folder({ 'A.csv': 'x\n3' }, { digest: first.digest }), at)
  assert.deepEqual([second.title, second.boards, second.original], ['One', ['Law'], 'original/paper.md'])
  assert.deepEqual(second.with, ['files/b.csv', 'files/A.csv'])
  const third = await save(
    form({ digest: second.digest, remove: 'files/b.csv', summary: 'Short.', license: 'CC0' }),
    at,
  )
  assert.deepEqual([third.with, third.summary, third.license], [['files/A.csv'], 'Short.', 'CC0'])
  // The first line gave the title, so a new first line gives a new one.
  const fourth = await save(folder({ 'paper.md': '# Two' }, { digest: third.digest, summary: '' }), at)
  assert.deepEqual([fourth.title, fourth.summary, fourth.license], ['Two', '', 'CC0'])
  assert.deepEqual(fourth.with, ['files/A.csv'])
  const named = await save(form({ digest: fourth.digest, title: 'Named' }), at)
  const fifth = await save(
    folder({ 'other.md': '# Three', 'c.csv': 'x\n4' }, { digest: named.digest, whole: '1' }),
    at,
  )
  assert.deepEqual(
    [fifth.title, fifth.original, fifth.with],
    ['Named', 'original/other.md', ['files/c.csv']],
  )
  assert.equal((await agent(at, form({ digest: first.digest, title: 'Late' }))).status, 409)
})

test('an edition starts in one step, once, and only when it can be saved', async () => {
  const draft = await save(folder({ 'paper.md': '# One', 'a.csv': 'x\n1' }, { boards: 'Law' }))
  const { paper, version, digest, url } = await publish(draft)
  assert.deepEqual([version, digest, url], [1, draft.digest, `/papers/${paper}/v1`])
  const count = async () => (await json(agent('/api/drafts'))).drafts.length as number
  const before = await count(),
    revises = paper + '/v1'
  assert.match(await said(form({ revises })), /Say what changed/)
  assert.match(await said(form({ revises, change: 'x', boards: 'Nonsense' })), /no board/)
  assert.match(await said(form({ revises: paper + '/v2', change: 'x' })), /newest edition is 1/)
  assert.equal(await count(), before)

  const started = await Promise.all(
    [1, 2].map((n) => agent('/api/drafts', form({ revises, change: 'Change ' + n }))),
  )
  assert.deepEqual(started.map((r) => r.status).sort(), [201, 409])
  const [one, other] = started[0].status === 201 ? started : started.toReversed()
  const { id } = await json(one)
  assert.match((await json(other)).error, RegExp('already started edition 2, as draft ' + id))
  const saved = await json(agent('/api/drafts/' + id))
  assert.deepEqual([saved.version, saved.title, saved.boards], [2, 'One', ['Law']])
  assert.match(saved.change, /^Change \d$/)
  // Copies of the command from before 0.4 start it at an address of its own, and then write over it.
  assert.equal((await agent(`/api/papers/${paper}/revise`, {})).status, 409)
  assert.equal((await publish(saved)).url, `/papers/${paper}/v2`)
  assert.equal((await agent(`/api/papers/${paper}/revise`, {})).status, 201)
  const stranger = await connect(await signup(prefix + 'copier'), 'draft')
  assert.equal((await stranger('/api/drafts', form({ revises: paper, change: 'x' }))).status, 403)
})

test('a reference can be the name alone, as everywhere else', async () => {
  const refs = [
    '1706.03762v5 Attention',
    '0123456789abcdef/v2',
    'math/0309136',
    'A book of 2001.12345 pages',
    '1. 2001.99999, a preprint',
  ].join('\n')
  const { references } = await save(form({ source: 'Text.', refs }))
  assert.deepEqual(
    references.map((r: { target: string; label: string }) => [r.target, r.label]),
    [
      ['https://arxiv.org/abs/1706.03762v5', 'Attention'],
      ['/papers/0123456789abcdef/v2', '/papers/0123456789abcdef/v2'],
      ['https://arxiv.org/abs/math/0309136', 'arXiv:math/0309136'],
      ['', 'A book of 2001.12345 pages'],
      ['https://arxiv.org/abs/2001.99999', 'a preprint'],
    ],
  )
})

test('a list is as narrow as it was asked to be, or it is refused', async () => {
  const find = async (query: string) => {
    const res = await req('/api/papers?' + query)
    return res.ok
      ? (await json(res)).papers.map((p: { title: string }) => p.title)
      : (await json(res)).error
  }
  const title = 'Narrow ' + prefix,
    mine = 'author=' + handle
  await publish(await save(form({ source: '# ' + title, boards: 'Economics' })))
  assert.deepEqual(await find(mine + '&board=economics'), [title])
  assert.deepEqual(await find(mine + '&board=Economics&from=moot&q=' + prefix), [title])
  assert.deepEqual(await find(mine + '&board=genetics'), [])
  assert.deepEqual(await find(mine + '&from=arxiv'), [])
  assert.match(await find('board=nonsense'), /no board called nonsense/)
  assert.match(await find('q=1706.03762&board=economics&from=moot'), /leave out board and from/)
  assert.match(await find('q=x&everywhere=1&from=moot&sort=new'), /narrowed by from or sort/)
  assert.match(await find('everywhere=1'), /what to search for/)
  // The place a page ended at in one order means nothing in another.
  const at = encodeURIComponent('2026-12-29T10:49:56.954057-08~2601.00024')
  assert.deepEqual(await find('sort=new&' + mine + '&before=' + at), [])
  for (const sort of ['hot', 'top']) assert.match(await find(`sort=${sort}&before=${at}`), /page/)
  assert.equal((await req('/api/events?board=nonsense')).status, 404)
  assert.equal((await json(req('/api/events?board=Economics'))).events.length, 1)
  assert.equal((await req('/api/people?board=Economics')).status, 200)
})
