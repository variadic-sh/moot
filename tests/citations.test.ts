import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { drawn } from '../src/citations.ts'
import { keep } from '../src/records.ts'
import { json, page, paper, pool, regular, req } from './help.ts'

after(() => pool.end())
const digits = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join('')
const work = (
  id: string,
  doi: string | null,
  title: string,
  date: string,
  count: number,
  arxiv = '',
) => ({
  id: 'https://openalex.org/' + id,
  doi: doi && 'https://doi.org/' + doi,
  title,
  publication_date: date,
  cited_by_count: count,
  referenced_works: ['W2', 'W3'],
  authorships: [{ author: { display_name: 'Marie Curie' } }],
  locations: arxiv ? [{ landing_page_url: 'http://arxiv.org/abs/' + arxiv }] : [],
})

test('a paper from elsewhere shows what it cites and what cites it, asked for once', async (t) => {
  const name = '2601.' + digits(5),
    known = '1501.' + digits(5)
  const made = {
    doi: null,
    authors: ['A. Author'],
    abstract: '',
    venue: null,
    license: null,
    boards: ['Geometry'],
  }
  await keep(pool, [
    { ...made, paper: name, title: 'The middle', created: '2026-01-10T00:00:00Z' },
    { ...made, paper: known, title: 'Known here', created: '2015-01-10T00:00:00Z' },
  ])
  const asked: string[] = []
  t.mock.method(globalThis, 'fetch', async (at: string) => {
    const url = new URL(at),
      filter = url.searchParams.get('filter') ?? ''
    asked.push(filter || decodeURIComponent(url.pathname))
    if (!filter) return Response.json(work('W1', null, '', '2026-02-01', 1200))
    return Response.json({
      results: filter.startsWith('cited_by:')
        ? [
            work('W2', '10.1000/journal', '<i>Known</i> elsewhere as', '2016-05-01', 90, known),
            work('W3', '10.1000/Old', 'An older $x$', '1990-01-01', 5),
          ]
        : [work('W4', null, 'With no name of its own', '2026-06-01', 1)],
    })
  })
  // Whoever cites it here comes first.
  const { pid, m } = await paper(await regular('citer'), { refs: 'arXiv:' + name })
  const there = `/papers/${name}/citations`,
    found = await json(req('/api' + there))
  assert.deepEqual(asked, ['/works/doi:10.48550/arXiv.' + name, 'cited_by:W1', 'cites:W1'])
  assert.equal(found.cites.count, 2)
  assert.deepEqual(
    found.cites.papers.map((p: { paper: string; title: string; published: string }) => [
      p.paper,
      p.title,
      p.published.slice(0, 7),
    ]),
    [
      [known, 'Known here', '2015-01'],
      ['10.1000/old', 'An older $x$', '1990-01'],
    ],
  )
  assert.equal(found.cited_by.count, 1201)
  assert.deepEqual(
    found.cited_by.papers.map((p: { paper: string | null }) => p.paper),
    [pid, null],
  )
  // The page's own part, and the whole page, ask nobody again.
  const brief = await page(req(there + '?brief=1')),
    whole = await req(there)
  assert.equal(asked.length, 3)
  assert.match(brief, /^\s*<h2>Citations<\/h2>/)
  assert.match(brief, /<figcaption><b>An older <span class="tex"[^>]*><math>/)
  assert.match(brief, new RegExp(`href="/papers/${known}"[^]*1,201`))
  assert.equal(whole.headers.get('x-robots-tag'), 'noindex')
  assert.match(await page(whole), /OpenAlex/)
  // The one that cites it lists its references as its author wrote them.
  t.mock.method(globalThis, 'fetch', async () => {
    throw Error('Nobody is there.')
  })
  const own = await json(req(`/api/papers/${pid}/citations`))
  assert.deepEqual([own.cites.count, own.cites.papers[0].title], [1, 'The middle'])
  assert.equal(m.references.length, 1)
})
test('a new paper that nobody knows yet says so', async (t) => {
  const name = '2601.' + digits(5)
  await keep(pool, [
    {
      ...{ paper: name, doi: null, title: 'New', authors: ['A. Author'], abstract: '', venue: null },
      ...{ license: null, boards: ['Geometry'], created: '2026-01-10T00:00:00Z' },
    },
  ])
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 404 }))
  assert.match(await page(req(`/papers/${name}/citations`)), /No citations yet/)
  assert.doesNotMatch(await page(req(`/papers/${name}/citations?brief=1`)), /Citations/)
})
test('the drawing keeps every paper inside it, and the most cited highest', () => {
  const link = (date: string, count: number) => ({ paper: '1', title: 'T', by: '', date, count })
  const map = drawn(
    { key: 'k', paper: 'k', created: new Date('2020-01-01') },
    {
      cites: [link('1905-01-01', 100000), link('2019-12-01', 0)],
      cited: [link('2020-02-01', 3)],
      total: { cites: 2, cited: 1 },
      credited: true,
      unknown: false,
    },
  )!
  for (const { x, y } of [map.here, ...map.dots]) assert(x >= 0 && x <= 100 && y >= 0 && y <= 100)
  assert.equal(Math.min(...map.dots.map((d) => d.y)), map.dots[0].y)
  assert(map.years.length > 2 && map.years.length < 9)
  assert.equal(
    drawn(
      { key: 'k', paper: 'k', created: new Date() },
      { cites: [], cited: [], total: { cites: 0, cited: 0 }, credited: false, unknown: false },
    ),
    null,
  )
})
