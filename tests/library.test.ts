import { after, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { nonce, required, rows, tx } from '../src/db.ts'
import { comments, inbox, paperEntry, vouch } from '../src/entries.ts'
import { readNote, readOpenAI } from '../src/labs.ts'
import { at, called, meant, origin as from } from '../src/names.ts'
import { erase, remove } from '../src/moderation.ts'
import { forget, heard, keep, recorded, taken, type Found } from '../src/records.ts'
import { harvest, people, readArxiv, readBiorxiv, readDoi, untexed } from '../src/sources.ts'
import { prose } from '../src/tex.ts'
import {
  app,
  connect,
  dir,
  form,
  jar,
  json,
  listed,
  origin,
  page,
  paper,
  person,
  pool,
  prefix,
  reputation,
  req,
  signup,
  type Http,
} from './help.ts'

after(() => pool.end())
const digits = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join('')
const word = () => 'w' + nonce(6)
const account = (name: string) => required(pool, 'SELECT * FROM members WHERE handle=$1', prefix + name)
// A paper as a source describes it, that no other test has.
async function outside(found: Partial<Found> = {}) {
  const made: Found = {
    paper: '2601.' + digits(5),
    doi: null,
    title: 'Chords of ' + word(),
    authors: ['Marie Curie', 'Pierre Curie'],
    abstract: 'We count chords.',
    created: '2026-01-15T10:00:00Z',
    venue: null,
    license: null,
    boards: ['Geometry'],
    ...found,
  }
  await keep(pool, [made])
  return made
}
// What other sites answer, in place of asking them.
function answers(t: TestContext, reply: (url: URL) => Response) {
  const asked: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    asked.push(url)
    return reply(new URL(url))
  })
  return asked
}

// The three files OpenAI describes its manuscripts in, and one of Anthropic's notes.
const contents = (...list: [title: string, folder: string, abstract: string][]) =>
  list
    .map(
      ([title, folder, abstract]) =>
        `<tbody><tr>\n<td>\n\n&emsp;[${title}](preprints/${folder}/main.pdf)\n\n${abstract}\n\n</td>\n</tr></tbody>`,
    )
    .join('\n')
const overview = `\\cataloguesection{Convex and metric geometry}{1}
\\resultentry{001}{Chords}{Counts chords.}{https://github.com/openai/math/tree/main/preprints/Counting-chords-October-7-2026/main.pdf}`
const lean = `  - title: "Counting chords"\n    id: ../preprints/Counting-chords-October-7-2026/main.pdf\n`

test('a paper has one name, however someone writes it', () => {
  const names: [string, string | null][] = [
    ['2412.01234', '2412.01234'],
    ['2412.01234v3', '2412.01234'],
    ['arXiv:2412.01234', '2412.01234'],
    ['https://arxiv.org/pdf/2412.01234v2.pdf', '2412.01234'],
    ['arxiv.org/abs/math.GT/0309136', 'math/0309136'],
    ['10.48550/arXiv.2412.01234', '2412.01234'],
    ['https://doi.org/10.1038/NATURE14539', '10.1038/nature14539'],
    ['https://www.nature.com/articles/nature14539', '10.1038/nature14539'],
    [
      'https://www.biorxiv.org/content/10.1101/2024.01.02.573943v2.full.pdf',
      '10.1101/2024.01.02.573943',
    ],
    ['https://doi.org/10.1002/(SICI)1097-0258(19980815)17:15<1661::AID-SIM968>3.0.CO;2-2', null],
    ['10.1000/a b', null],
    ['10.1000/a\0', null],
    ['10.1000/a\u202e', null],
    ['https://example.com/2412.01234', null],
    ['chords', null],
    ['0123456789abcdef', null],
    ['openai/counting-chords', 'openai/counting-chords'],
    [
      'https://github.com/openai/math/blob/main/preprints/Counting-chords-October-7-2026/main.pdf',
      'openai/counting-chords',
    ],
    ['https://github.com/anthropics/crypto-notes/tree/main/notes/000042-chords', 'anthropic/000042'],
    ['anthropic/42', null],
    ['https://github.com/openai/math', null],
  ]
  // The brackets in this one are part of it.
  names[9][1] = '10.1002/(sici)1097-0258(19980815)17:15<1661::aid-sim968>3.0.co;2-2'
  for (const [text, name] of names) assert.equal(meant(text), name, text)
  assert.equal(called('2412.01234v3'), '2412.01234')
  assert.equal(at('10.1000/a?b#c'), '/papers/10.1000/a%3Fb%23c')
})
test('what a source says about a paper is read into plain text', () => {
  const [one] =
    readArxiv(`<record><metadata><arXivRaw xmlns="x"><id>2601.00001</id><submitter>X</submitter>
 <version version="v1"><date>Mon, 12 Jan 2026 17:57:34 GMT</date></version>
 <version version="v2"><date>Tue, 3 Mar 2026 10:00:00 GMT</date></version>
 <title>Chords \\&amp; the $\\alpha &lt; 1$
  case</title><authors>J\\"org Weber (1), C. D. Smith, Jr. and Ana B\\'ela ((1) Somewhere, (2) Else)</authors>
 <categories>math.MG cs.CG</categories><doi>10.1000/ABC</doi><journal-ref>J. Chords 1 (2026)</journal-ref>
 <license>http://creativecommons.org/licenses/by/4.0/</license><abstract>  First line
 goes on.

  Second.</abstract></arXivRaw></metadata></record>`)
  assert.deepEqual(one, {
    paper: '2601.00001',
    doi: '10.1000/abc',
    title: 'Chords & the $\\alpha < 1$ case',
    authors: ['Jörg Weber', 'C. D. Smith, Jr.', 'Ana Béla'],
    abstract: 'First line goes on.\n\nSecond.',
    created: '2026-01-12T17:57:34.000Z',
    venue: 'J. Chords 1 (2026)',
    license: 'CC BY 4.0',
    boards: ['Geometry', 'Algorithms'],
  })
  assert.deepEqual(people('ATLAS Collaboration: G. Aad, B. Abbott & D. Abbott'), [
    'ATLAS Collaboration',
    'G. Aad',
    'B. Abbott',
    'D. Abbott',
  ])
  assert.equal(untexed("Erd\\H{o}s--R\\'enyi {\\em graphs} of $K_{n}$"), 'Erdős–Rényi graphs of $K_{n}$')
  const equation = '\\begin{align*}a &= \\frac{x}{y}\\end{align*}'
  assert.equal(untexed('\\emph{Ratio}: ' + equation), 'Ratio: ' + equation)
  assert.match(prose(untexed(equation)), /<math display="block"/)
  const [two] = readBiorxiv('biorxiv', [
    {
      doi: '10.64898/2026.01.02.123456',
      title: 'Cells',
      authors: 'Curie, M.; Curie, P.',
      abstract: 'Text.',
      date: '2026-05-01',
      version: '2',
      license: 'cc_by_nc',
      category: 'cell biology',
      published: 'NA',
    },
  ])
  assert.deepEqual(
    [two.authors, two.created.slice(0, 10), two.venue, two.license, two.doi],
    [['M. Curie', 'P. Curie'], '2026-01-02', 'bioRxiv', 'CC BY-NC 4.0', null],
  )
})
test('what an AI lab keeps on GitHub is read into papers', () => {
  const [one, two, three] = readOpenAI(
    contents(
      [
        'Counting *chords* in $`\\mathbb R^2`$',
        'Counting-chords-October-7-2026',
        'We count <i>n</i> chords in ℝ<sup>2</sup>, &amp; prove $`a<b`$.\n\nSecond.',
      ],
      ['Counting chords, again', 'Counting-chords-2026-10-09', 'A *product*: $$a*b*c$$ or \\(a*b*c\\).'],
      ['Another', 'No-date-here', 'Left out.'],
    ),
    overview,
    lean,
  )
  assert.deepEqual(one, {
    paper: 'openai/counting-chords',
    doi: null,
    title: 'Counting chords in $\\mathbb R^2$',
    authors: ['OpenAI'],
    abstract: 'We count n chords in ℝ$^{2}$, & prove $a<b$.\n\nSecond.',
    created: '2026-10-07T00:00:00.000Z',
    venue: null,
    license: 'Apache 2.0',
    boards: ['Geometry'],
    link: 'https://github.com/openai/math/tree/main/preprints/Counting-chords-October-7-2026',
    pdf: 'https://raw.githubusercontent.com/openai/math/main/preprints/Counting-chords-October-7-2026/main.pdf',
    proof: 'https://github.com/openai/math/tree/main/lean',
  })
  // The second of a name keeps its day, and one with no field is mathematics.
  assert.equal(two.abstract, 'A product: $$a*b*c$$ or \\(a*b*c\\).')
  assert.deepEqual(
    [two.paper, two.boards, two.proof, three],
    ['openai/counting-chords-2026-10-09', ['Mathematics'], null, undefined],
  )
  const note = readNote(
    '000042-chords',
    '# 000042: Chords as keys\n\nBy Claude.\n\nA **new** use for chords:\n\n- one\n\nIt is [fast](x.md).\n\n## Setup\n\nMore.',
    '2026-12-22T10:00:00Z',
    null,
  )!
  assert.deepEqual(
    [note.paper, note.title, note.authors, note.abstract, note.license, note.boards],
    ['anthropic/000042', 'Chords as keys', ['Claude'], 'It is fast.', 'CC0 1.0', ['Cryptography']],
  )
  assert.equal(readNote('000042-chords', 'Nothing here', '2026-12-22T10:00:00Z', null), null)
  assert.deepEqual(
    [one, note, { paper: '2601.00001' }].map((p) => from({ authors: ['A'], ...p })),
    ['OpenAI', 'Anthropic', 'arXiv'],
  )
})
test('nothing a source says can stop the others or hold up the server', async (t) => {
  const left = t.mock.method(console, 'error', () => {})
  const raw = (id: string, title: string, date = 'Mon, 12 Jan 2026 17:57:34 GMT') =>
    `<arXivRaw x><id>${id}</id><date>${date}</date><title>${title}</title><authors>A B</authors>
<categories>math.MG</categories><abstract>A</abstract></arXivRaw>`
  const read = readArxiv(raw('2601.00002', 'Odd &#0; &#x110000; one') + raw('2601.00003', 'Two', 'soon'))
  assert.deepEqual(
    read.map((p) => p.paper),
    ['2601.00002'],
  )
  const [odd, fine] = ['2601.' + digits(5), '2601.' + digits(5)]
  await keep(pool, [
    { ...read[0], paper: odd, created: 'never' },
    { ...read[0], paper: fine, title: 'Half \ud83c of a pair\0' },
  ])
  assert.equal(await recorded(pool, odd), undefined)
  assert.equal((await recorded(pool, fine))!.title, 'Half  of a pair')
  assert.equal(left.mock.callCount(), 2)

  const before = process.cpuUsage()
  for (const part of ['&lt;', '<title>', '<a', '\n', '\\begin{align}']) {
    const found = readDoi('10.1000/x', {
      title: part.repeat(1e5) + 'T',
      abstract: part.repeat(1e5) + 'A',
      issued: { 'date-parts': [[2026]] },
    })
    if (found) prose(found.title + found.abstract)
  }
  assert(process.cpuUsage(before).user < 2e6)
  const { abstract } = readDoi('10.1000/x', {
    title: 'T',
    abstract:
      '<jats:p>If <jats:italic>p</jats:italic> &lt; 0.05 and n &gt; 3, &lt;b&gt;stop&lt;/b&gt;.</jats:p>',
    issued: { 'date-parts': [[2026]] },
  })!
  assert.equal(abstract, 'If p < 0.05 and n > 3, stop.')
})
test('each result of a search is on one page of it', async () => {
  const rare = word(),
    one = await outside({ title: 'On ' + rare })
  await keep(
    pool,
    Array.from({ length: 600 }, (_, i) => ({ ...one, paper: `10.1000/${rare}.${i}` })),
  )
  for (const sort of ['', 'new', 'top']) {
    const seen: string[] = []
    for (let before: string | null = ''; before !== null;) {
      const { items, next } = await listed({ q: rare, sort, before }, 0, 100)
      seen.push(...items.map((p) => p.paper!))
      before = next
    }
    assert.deepEqual([seen.length, new Set(seen).size], [500, 500], sort)
  }
})
test('papers from elsewhere are listed and found with those published here', async () => {
  const rare = word(),
    author = await person('own')
  const own = await paper(author, { source: `# ${rare} on a plane\n\nText.`, boards: 'Law' })
  const old = await outside({ title: `On ${rare}`, boards: ['Law'], created: '2025-03-01T00:00:00Z' }),
    fresh = await outside({ title: 'Other', abstract: `Uses ${rare}.`, boards: ['Law', 'Geometry'] })
  const mine = new Map([
    [own.pid, 'own'],
    [old.paper, 'old'],
    [fresh.paper, 'fresh'],
  ])
  const order = async (query: Parameters<typeof listed>[0]) =>
    (await listed(query, 0, 50)).items.map((p) => mine.get(p.paper!)).filter(Boolean)
  assert.deepEqual(await order({ board: 'law', sort: 'new' }), ['own', 'fresh', 'old'])
  assert.deepEqual(await order({ q: rare }), ['old', 'own', 'fresh'])
  assert.deepEqual(await order({ q: rare, sort: 'new' }), ['own', 'fresh', 'old'])
  assert.deepEqual(await order({ q: rare, board: 'geometry' }), ['fresh'])
  assert.deepEqual(await order({ q: 'curie ' + rare }), ['fresh', 'old'])
  // A thread on another site brings the old one up, and counts toward the top.
  await heard(pool, [
    {
      site: 'Hacker News',
      id: digits(9),
      paper: old.paper,
      points: 300,
      comments: 120,
      created: new Date().toISOString(),
    },
  ])
  assert.equal((await order({ board: 'law', sort: 'hot' }))[0], 'old')
  assert.equal((await order({ board: 'law', sort: 'top' }))[0], 'old')
  const shown = await page(req('/boards/law'))
  assert(shown.includes(`href="/papers/${old.paper}"`) && shown.includes('120 on Hacker News'))
  // Each says where it came out.
  const journal = await outside({ paper: '10.5555/' + word(), venue: 'Nature', boards: ['Law'] })
  const articles = (shown + (await page(req('/boards/law?sort=new')))).split('<article')
  for (const [name, from] of [
    [own.pid, 'Moot'],
    [old.paper, 'arXiv'],
    [journal.paper, 'Nature'],
  ])
    assert.match(
      articles.find((r) => r.includes(`<h2><a href="/papers/${name}`)) ?? '',
      new RegExp(`class="origin[^>]*>(<svg.*?</svg>)?${from}<`),
    )
  // The list is as full or as compact as this reader left it.
  assert.doesNotMatch(shown, /class="feed compact"/)
  const kept = await page(req('/boards/law', undefined, { cookie: 'view=compact' }))
  assert.match(kept, /class="feed compact"/)
  const { papers } = await json(req('/api/papers?q=' + rare))
  assert.deepEqual(
    papers.map((p: { paper: string; version: number | null }) => [mine.get(p.paper), p.version]),
    [
      ['old', null],
      ['own', 1],
      ['fresh', null],
    ],
  )
  // A paper's own name goes straight to it.
  for (const q of [old.paper, 'https://arxiv.org/abs/' + old.paper + 'v2'])
    assert.equal(
      (await req('/papers?q=' + encodeURIComponent(q))).headers.get('location'),
      '/papers/' + old.paper,
    )
  assert.equal(
    (await json(req('/api/papers?q=' + old.paper))).papers[0].source,
    'https://arxiv.org/abs/' + old.paper,
  )
  await assert.rejects(listed({ sort: 'latest' }), /hot, new, or top/)
})
test('a paper from elsewhere has a page at every address that names it', async () => {
  const doi = '10.1000/' + word(),
    { paper: name, title } = await outside({ doi })
  const there = '/papers/' + name
  for (const path of [
    '/abs/' + name,
    '/pdf/' + name + 'v3',
    '/papers/' + name + 'v1',
    '/' + doi.toUpperCase(),
    '/papers/' + doi,
    '/papers/10.48550/arXiv.' + name,
  ]) {
    const res = await req(path)
    assert.equal(res.status, 301, path)
    const to = res.headers.get('location')!
    assert(to === there || (await req(to)).headers.get('location') === there, path + ' went to ' + to)
  }
  const shown = await page(req(there))
  assert(shown.includes(title) && shown.includes(`https://arxiv.org/abs/${name}`))
  assert.match(shown, /noindex/)
  assert.doesNotMatch(shown, /class="pdf"/)
  assert.match(
    await page(req(there + '?read=1')),
    new RegExp(`data-src="https://arxiv.org/pdf/${name}"`),
  )
  const got = await json(req('/api' + there))
  assert.deepEqual([got.version, got.doi, got.text], [null, doi, 'We count chords.'])
  assert.equal((await req('/abs/nonsense')).status, 404)
})
test('a paper nobody has opened before is looked up where it came out', async (t) => {
  const doi = '10.1000/' + word()
  const registry = 'https://api.crossref.org/v1/works/'
  let status = 503,
    to = 'https://10.0.0.1/'
  const asked = answers(t, ({ host }) =>
    host === 'doi.org'
      ? new Response('', { status: 302, headers: { location: to } })
      : status === 200
        ? Response.json({
            title: 'Radium',
            author: [{ given: 'Marie', family: 'Curie' }, { literal: 'The Institute' }],
            issued: { 'date-parts': [[1911, 2]] },
            'container-title': 'Journal of Rays',
            abstract: '<jats:p>It glows.</jats:p>',
          })
        : new Response('', { status }),
  )
  t.mock.method(console, 'error', () => {})
  // Whoever has a DOI can send it anywhere, and only a registry is asked.
  assert.equal((await req('/papers/' + doi)).status, 404)
  assert.deepEqual(asked, ['https://doi.org/' + encodeURIComponent(doi)])
  to = registry + doi
  assert.equal((await req('/papers/' + doi)).status, 503)
  status = 404
  assert.equal((await req('/papers/' + doi)).status, 404)
  status = 200
  const shown = await page(req('/papers/' + doi))
  for (const said of [
    'Radium',
    'Marie Curie, The Institute',
    '1911-02-01',
    'Journal of Rays',
    'It glows.',
  ])
    assert(shown.includes(said), said)
  const before = asked.length
  await req('/papers/' + doi)
  assert.equal(asked.length, before)
  // Opening one does not put it in front of everybody. A date to come is no way up either.
  assert(!(await listed({ q: 'Radium' })).items.some((p) => p.paper === doi))
  await outside({ paper: '10.1000/' + word(), created: '2099-01-01T00:00:00Z' })
  assert.equal((await rows(pool, 'SELECT FROM records WHERE created>now()')).length, 0)
  // Someone who knows its field puts it on a board. It had none.
  const http = await signup(prefix + 'sorter')
  assert.match(await page(http('/papers/' + doi)), /Put it on a board/)
  assert.equal(
    dir(await http(`/papers/${doi}/boards`, form({ boards: ['Physics', 'Law'] }))),
    '/papers/' + doi,
  )
  assert.deepEqual((await json(req('/api/papers/' + doi))).boards, ['Physics', 'Law'])
  assert.equal((await http(`/papers/${doi}/boards`, form({ boards: 'Geometry' }))).status, 409)
  assert((await listed({ q: 'Radium' })).items.some((p) => p.paper === doi))
})
test('people discuss and vote on a paper that came out elsewhere', async () => {
  const { paper: name, abstract } = await outside(),
    there = '/papers/' + name
  const [http, other] = [await signup(prefix + 'reader'), await signup(prefix + 'second')]
  assert.equal((await req(there + '/comments', form({ body: 'x' }))).status, 303)
  await pool.query('UPDATE members SET reputation=10 WHERE handle=$1', [prefix + 'reader'])
  // Two at once make one entry between them.
  const [first] = await Promise.all([
    http(there + '/comments', form({ nonce: nonce(8), body: 'On chords', exact: 'We count' })),
    other(there + '/vote', form({ value: '1' })),
  ])
  const comment = dir(first).split('/').at(-1)!
  const entry = await paperEntry(pool, name)
  assert.deepEqual([entry.author, entry.points, entry.replies, entry.body], [null, 1, 1, abstract])
  assert.equal(dir(await http('/comments/' + comment)).replace(/^.*#/, ''), 'c' + comment)
  const shown = await page(req(there))
  assert(shown.includes('On chords') && shown.includes(`${there}?read=1#quote-${comment}`))
  assert.doesNotMatch(shown, /noindex/)
  assert((await page(req('/sitemap.xml'))).includes(origin + there))
  assert((await page(req('/people/' + prefix + 'reader'))).includes(`/comments/${comment}`))
  // An agent does the same, and what it retries is there once.
  const lab = await connect(other, 'comment', 'vote')
  const say = () => lab(`/api${there}/comments`, { body: 'Agreed', parent: Number(comment) }, 'k' + name)
  const [{ id }] = [await json(say()), await json(say())]
  const { comments: said } = await json(req(`/api${there}/comments`))
  assert.deepEqual(
    said.map((c: { id: number; version: null; passage: unknown }) => [c.id, c.version, c.passage]),
    [
      [Number(comment), null, { exact: 'We count', checked: false }],
      [id, null, null],
    ],
  )
  assert.equal((await inbox(pool, (await account('reader')).id)).items[0].paper, name)
  const { events } = await json(req('/api/events?board=geometry&after=' + (await latest())))
  assert.deepEqual([events.at(-1).paper, events.at(-1).version], [name, null])
  // It comes up the list for being talked about. Nobody earns anything by it, and nobody can stake anything on it.
  assert.equal((await listed({ board: 'geometry' })).items.find((p) => p.paper === name)?.replies, 2)
  assert.equal((await listed({ board: 'geometry' })).items[0].paper, name)
  assert.equal(await reputation((await account('second')).id), 0)
  await assert.rejects(vouch(pool, await person('stake'), entry.id!, 1, 1), /published here/)
  // Its source goes on describing it. What was said stays.
  await outside({ paper: name, title: 'A better title' })
  assert.match(await page(req(there)), /A better title[^]*On chords/)
})
const latest = async () =>
  (await required(pool, 'SELECT greatest(0,max(id)-8) AS id FROM activity')).id as number
test('a moderator takes down a paper from elsewhere, and it is in no list', async () => {
  const { paper: name, title } = await outside(),
    there = '/papers/' + name
  const http = await signup(prefix + 'mod')
  assert.equal((await http(there + '/remove', form({ reason: 'illegal' }))).status, 404)
  await pool.query('UPDATE members SET moderator=true WHERE handle=$1', [prefix + 'mod'])
  assert.match(await page(http(there)), /action="\/papers\/[\d.]+\/remove"/)
  assert.equal(
    (await http(there + '/remove', form({ reason: 'illegal', strike: 'strike' }))).status,
    400,
  )
  assert.equal((await http(there + '/remove', form({ reason: 'illegal' }))).status, 303)
  assert.equal((await req(there)).status, 410)
  for (const query of [{ q: title }, { board: 'geometry', sort: 'new' }])
    assert(!(await listed(query)).items.some((p) => p.paper === name))
  // Asking for it by name says no more, and nobody can add to it.
  assert.deepEqual((await json(req('/api/papers?q=' + name))).papers, [])
  assert.equal((await http(there + '/comments', form({ nonce: nonce(8), body: 'x' }))).status, 410)
  // Once it is erased, its source cannot bring it back.
  await tx(pool, async (db) =>
    erase(db, (await required(db, 'SELECT id FROM entries WHERE paper=$1', name)).id),
  )
  await outside({ paper: name })
  assert.equal(await recorded(pool, name), undefined)
  assert.equal((await req(there)).status, 410)
})
test('two names that turn out to be one paper keep one discussion', async () => {
  const doi = '10.1000/' + word(),
    http = await signup(prefix + 'early')
  const { title } = await outside({ paper: doi, boards: [] })
  const said = dir(await http(`/papers/${doi}/comments`, form({ nonce: nonce(8), body: 'Early' })))
  // Saying it is the same paper is not enough to get what people said about it.
  await outside({ doi })
  await outside({ doi, title, authors: ['Lise Meitner'] })
  assert.match(await page(req('/papers/' + doi)), /Early/)
  const { paper: name } = await outside({ doi, title: title.toUpperCase() + '.' })
  assert.match(await page(req('/papers/' + name)), /Geometry[^]*Early/)
  const kept = await required(pool, 'SELECT here FROM records WHERE paper=$1', name)
  assert.equal(kept.here, 5)
  assert.equal(dir(await http(said)).split('#')[0], '/papers/' + name)
})
test('someone claims the papers that publishers and arXiv say they wrote', async (t) => {
  const http = await signup(prefix + 'curie'),
    doi = '10.1000/' + word()
  const [mine, later, other, gone] = [
    await outside({ doi }),
    await outside(),
    await outside(),
    await outside(),
  ]
  // The last two are what they added themselves, and what a tool added for them.
  const publisher = { 'source-client-id': {} }
  const works: [string, object][] = [
    [doi, publisher],
    [other.paper, { 'source-orcid': {} }],
    [other.paper, { ...publisher, 'assertion-origin-orcid': {} }],
    ['nonsense', publisher],
  ]
  const own = [gone.paper]
  const names = ['ORCID_CLIENT_ID', 'ORCID_CLIENT_SECRET']
  names.forEach((name) => (process.env[name] = 'x'))
  t.after(() => names.forEach((name) => delete process.env[name]))
  // arXiv is asked once every three seconds.
  const { setTimeout: wait } = globalThis
  t.mock.method(globalThis, 'setTimeout', (f: () => void, ms: number) =>
    wait(f, ms > 2000 && ms <= 3000 ? 0 : ms),
  )
  answers(t, ({ host, pathname }) =>
    host === 'arxiv.org'
      ? Response.json({ entries: own.map((id) => ({ id: `http://arxiv.org/abs/${id}v1` })) })
      : pathname.endsWith('/works')
        ? Response.json({
            group: works.map(([id, source]) => ({
              'work-summary': [
                { source, 'external-ids': { 'external-id': [{ 'external-id-value': id }] } },
              ],
            })),
          })
        : Response.json({ orcid: '0000-0002-' + digits(4) + '-' + digits(4), name: 'Marie Curie' }),
  )
  await http(`/papers/${mine.paper}/vote`, form({ value: '1' }))
  assert.match(await page(http('/papers/' + mine.paper)), /Connect your ORCID iD/)
  const ask = (p: Found, body = {}) => http(`/papers/${p.paper}/claim`, form(body))
  assert.equal((await ask(mine)).status, 403)
  // A paper that was taken down is no part of it.
  const taker = await person('taker')
  await remove(pool, { ...taker, moderator: true }, await tx(pool, (db) => taken(db, gone.paper)), {
    reason: 'other',
  })
  // Connecting the ORCID iD claims what it lists, and takes back their vote for it.
  const connecting = async () => {
    const out = await http('/orcid'),
      state = new URL(out.headers.get('location')!).searchParams.get('state')
    const cookie = http.cookie + '; ' + jar(out)
    dir(await req('/orcid/return?code=a&state=' + state, undefined, { cookie }))
  }
  await connecting()
  const handle = prefix + 'curie',
    here = `Here as <a href="/people/${handle}">@${handle}</a>`
  const profile = await page(req('/people/' + handle))
  assert(profile.includes(mine.title) && !profile.includes(other.title))
  const shown = await page(http('/papers/' + mine.paper))
  assert(shown.includes(here))
  assert.doesNotMatch(shown, /Claim it/)
  assert.equal((await paperEntry(pool, mine.paper)).points, 0)
  assert.equal((await http(`/papers/${mine.paper}/vote`, form({ value: '1' }))).status, 403)
  // The rest they claim from its page, once arXiv lists it.
  assert.equal((await ask(later)).status, 400)
  own.push(later.paper)
  assert.equal(dir(await ask(later)), '/papers/' + later.paper)
  assert.equal((await ask(other)).status, 400)
  // They take themselves off one that is not theirs, and stay off it until they ask again.
  const stranger = await signup(prefix + 'stranger')
  assert.equal((await stranger(`/papers/${mine.paper}/claim`, form({ remove: handle }))).status, 403)
  await ask(mine, { remove: handle })
  await connecting()
  assert(!(await page(req('/papers/' + mine.paper))).includes(here))
  await ask(mine)
  assert((await page(req('/papers/' + mine.paper))).includes(here))
})
test('each source is read from where it was left, and a lost paper is found again', async (t) => {
  const today = new Date(),
    from = new Date(today.getTime() - 20 * 86400000).toISOString().slice(0, 10)
  const name = '2602.' + digits(5),
    lost = '10.1000/' + word()
  await outside({ paper: lost })
  await pool.query('DELETE FROM harvests')
  await taken(pool, lost)
  await pool.query('DELETE FROM records WHERE paper=$1', [lost])
  let fails = true
  const note = '0' + digits(5),
    manuscript = word()
      .toLowerCase()
      .replace(/[^a-z0-9]/g, 'x')
  let quiet = false
  const github = (path: string) =>
    path.endsWith('.atom')
      ? new Response(
          `<feed><updated>${quiet ? '2020-01-01T00:00:00Z' : today.toISOString()}</updated></feed>`,
        )
      : path.endsWith('/notes')
        ? new Response(`<a href="/anthropics/crypto-notes/tree/main/notes/${note}-chords">Chords</a>`)
        : path.endsWith('README.md')
          ? new Response(`# ${note}: Chords\n\nBy Claude.\n\nA use for chords.`)
          : new Response(
              path.endsWith('CONTENTS.md')
                ? contents(['Manuscript', manuscript + '-October-7-2026', 'It counts.'])
                : path.endsWith('overview.tex')
                  ? overview
                  : lean,
            )
  const asked = answers(t, ({ host, pathname, searchParams }) => {
    if (!fails && host.includes('github')) return github(pathname)
    if (host === 'oaipmh.arxiv.org')
      return new Response(
        searchParams.get('until') === searchParams.get('from') || searchParams.get('from') !== from
          ? '<error code="noRecordsMatch">'
          : `<arXivRaw x><id>${name}</id><date>${today.toUTCString()}</date><title>T</title><authors>A B</authors>
 <categories>math.MG</categories><abstract>A</abstract></arXivRaw>`,
      )
    if (host === 'doi.org')
      return new Response('', { status: 302, headers: { location: 'https://data.medra.org/x' } })
    if (host === 'data.medra.org')
      return Response.json({ title: 'Lost', issued: { 'date-parts': [[2020]] } })
    if (host === 'hn.algolia.com') return Response.json({ hits: [] })
    return fails ? new Response('', { status: 400 }) : Response.json({ messages: [], collection: [] })
  })
  t.mock.method(console, 'error', () => {})
  // Nothing is read until someone says from when.
  await harvest(pool)
  assert.equal(asked.filter((url) => !/doi|medra/.test(url)).length, 0)
  assert.equal((await recorded(pool, lost))?.title, 'Lost')
  await harvest(pool, from)
  const through = async () =>
    Object.fromEntries(
      (await rows(pool, "SELECT source,to_char(through,'YYYY-MM-DD') AS day FROM harvests")).map((r) => [
        r.source,
        r.day,
      ]),
    )
  const day = today.toISOString().slice(0, 10)
  const stopped = { bioRxiv: from, medRxiv: from, OpenAI: from, Anthropic: from }
  assert.deepEqual(await through(), { arXiv: day, 'Hacker News': day, ...stopped })
  assert.equal((await recorded(pool, name))?.title, 'T')
  fails = false
  await harvest(pool, from)
  assert.deepEqual(new Set(Object.values(await through())), new Set([day]))
  const { records } = await required(pool, "SELECT records FROM boards WHERE name='Geometry'")
  assert(records > 0)
  // A lab's papers have a list of their own, a page, and nobody to claim them. They stay, however old they are.
  const mine = 'openai/' + manuscript
  const has = async (query: Parameters<typeof listed>[0]) =>
    (await listed(query, 0, 100)).items.some((p) => p.paper === mine)
  assert.deepEqual(
    [
      await has({ from: 'openai' }),
      await has({ from: 'openai', q: 'manuscript' }),
      await has({ from: 'anthropic' }),
      await has({ from: 'arxiv', q: 'manuscript' }),
    ],
    [true, true, false, false],
  )
  assert.equal((await req('/papers?from=nowhere')).status, 400)
  const theirs = await page(req('/papers?from=openai'))
  assert.match(theirs, /<h1>OpenAI<\/h1>[^]*openai\/math on GitHub/)
  // Its name is on the tag above the title, so it is not given again as the author.
  assert.doesNotMatch(/<article[^]*?<\/article>/.exec(theirs)![0], /class="person"/)
  const shown = await page(req('/papers/' + mine))
  assert.match(shown, /Written by an OpenAI model/)
  assert.doesNotMatch(shown, /Is this your paper/)
  const said = await json(req('/api/papers/anthropic/' + note))
  assert.deepEqual([said.title, said.authors, said.doi], ['Chords', 'Claude', null])
  assert.match(said.pdf, /^https:\/\/raw\.githubusercontent\.com\/anthropics\//)
  assert.equal((await req('/papers/openai/no-such-paper')).status, 404)
  await pool.query("UPDATE records SET created='2020-01-01',opened=NULL WHERE paper=$1", [mine])
  await forget(pool, 90)
  assert(await recorded(pool, mine))
  // When nothing in the repository has changed, nothing in it is read again.
  const before = asked.length
  await pool.query("DELETE FROM harvests WHERE source NOT IN ('OpenAI','Anthropic')")
  await pool.query('UPDATE harvests SET through=through-1')
  quiet = true
  await harvest(pool)
  assert.equal(asked.slice(before).filter((url) => url.includes('raw.githubusercontent')).length, 0)
})
test('a search goes on to everything arXiv and Crossref have', async (t) => {
  const topic = word(),
    [id, both] = ['2603.' + digits(5), '2604.' + digits(5)],
    [journal, copy] = ['10.1000/' + word(), '10.1000/' + word()]
  await outside({ paper: both, doi: copy, title: 'Kept ' + topic, license: 'CC BY 4.0' })
  const entry = (paper: string, title: string, more = '') =>
    `<entry><id>http://arxiv.org/abs/${paper}v2</id><title>${title}</title><summary>A &lt; B</summary>${more}
 <published>2017-06-12T17:57:34Z</published><category term="cs.LG" scheme="x"/><category term="math.MG" scheme="x"/>
 <arxiv:primary_category xmlns:arxiv="x" term="math.MG"/><author><name>Marie Curie</name></author></entry>`
  let down = false
  const asked = answers(t, ({ host }) =>
    down
      ? new Response('', { status: 503 })
      : host === 'export.arxiv.org'
        ? new Response(entry(both, 'Other words') + entry(id, 'On chords'))
        : Response.json({
            message: {
              items: [
                { DOI: copy, title: ['Kept ' + topic], issued: { 'date-parts': [[2020]] } },
                {
                  DOI: '10.1000/copy',
                  title: ['On Chords.'],
                  author: [{ family: 'Curie' }],
                  issued: { 'date-parts': [[2022]] },
                },
                { DOI: journal, title: [`Of ${topic} and chords`], issued: { 'date-parts': [[2021]] } },
              ],
            },
          }),
  )
  t.mock.method(console, 'error', () => {})
  const { setTimeout: wait } = globalThis
  t.mock.method(globalThis, 'setTimeout', (f: () => void, ms: number) =>
    wait(f, ms > 900 && ms <= 3000 ? 0 : ms),
  )
  const here = await page(req('/papers?q=' + topic))
  assert(here.includes('Kept ' + topic) && here.includes(`/papers?q=${topic}&amp;everywhere=1`))
  assert.equal(asked.length, 0)
  const { papers } = await json(req(`/api/papers?everywhere=1&q=${topic} "(chords`))
  // The whole search is in no title, so they come in the order the two gave them, and a journal's copy is the paper itself.
  assert.deepEqual(
    papers.map((p: { paper: string }) => p.paper),
    [both, id, journal],
  )
  assert.match(
    new URL(asked[0]).searchParams.get('search_query')!,
    /^ti:"w\S+ chords" OR \(all:w\S+ AND all:chords\)$/,
  )
  const found = await recorded(pool, id)
  assert.deepEqual(
    [found?.abstract, found?.authors, found?.boards.length],
    ['A < B', ['Marie Curie'], 2],
  )
  assert.equal((await recorded(pool, both))?.license, 'CC BY 4.0')
  assert(!(await listed({ q: 'chords ' + topic })).items.some((p) => p.paper === journal))
  const wide = await page(req('/papers?everywhere=1&q=' + topic))
  assert(wide.indexOf('Kept ' + topic) < wide.indexOf('On chords') && !wide.includes('everywhere=1'))
  down = true
  assert.equal((await req('/papers?everywhere=1&q=' + topic)).status, 503)
})
test('an old paper that nobody came back to is let go until someone opens it', async () => {
  const old = { created: '2001-02-03T00:00:00Z' }
  const [plain, talked, voted, opened, recent] = [
    await outside(old),
    await outside(old),
    await outside(old),
    await outside(old),
    await outside({ created: new Date().toISOString() }),
  ]
  await heard(pool, [
    {
      site: 'Hacker News',
      id: digits(9),
      paper: talked.paper,
      points: 3,
      comments: 1,
      created: old.created,
    },
  ])
  await tx(pool, (db) => taken(db, voted.paper))
  await pool.query('UPDATE records SET opened=now() WHERE paper=$1', [opened.paper])
  await forget(pool, 9000)
  const left = await rows(pool, 'SELECT paper FROM records WHERE paper=ANY($1)', [
    ...[plain, talked, voted, opened, recent].map((p) => p.paper),
  ])
  assert.deepEqual(
    left.map((r) => r.paper).sort(),
    [talked, voted, opened, recent].map((p) => p.paper).sort(),
  )
})
