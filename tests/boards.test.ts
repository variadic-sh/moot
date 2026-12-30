import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { ballot, boards, decline, follow, opened, suggest } from '../src/boards.ts'
import { vote } from '../src/entries.ts'
import {
  listed,
  type Asked,
  dir,
  form,
  json,
  origin,
  page,
  paper,
  person,
  pool,
  prefix,
  regular,
  reputation,
  req,
  signup,
} from './help.ts'

after(() => pool.end())

test('guests see the tagline on the front page, and every page answers', async () => {
  const front = await req('/')
  assert.equal(front.headers.get('referrer-policy'), 'same-origin')
  assert.equal((await req('/signin', form({}), { origin: 'null' })).status, 403)
  const html = await front.text(),
    { tagline } = JSON.parse(await readFile(new URL('../copy.json', import.meta.url), 'utf8'))
  const heading = (html.match(/<h1[^>]*>(.*?)<\/h1>/s)?.[1] ?? '').replace(/<[^>]+>/g, '').trim()
  assert.equal(heading, tagline)
  assert(html.includes('<title>OpenKen / ' + tagline))
  // The drawing belongs to the site, so an empty archive has it too.
  assert.equal((await req('/static/chords.svg')).headers.get('Content-Type'), 'image/svg+xml')
  assert.doesNotMatch(html.split('<body>')[1], /localhost|127\.0\.0\.1|\bdemo\b/i)
  for (const path of ['/?q=chord', '/papers', '/boards/physics'])
    assert.doesNotMatch(await page(req(path)), /class="tagline"/, path)
  const member = await signup(prefix + 'home')
  assert.doesNotMatch(await page(member('/')), /class="tagline"/)
  const setup = await page(req('/cli'))
  for (const script of ['install.sh', 'install.ps1']) {
    assert(setup.includes('https://openken.org/' + script), script)
    const served = await req('/' + script)
    assert.equal(served.headers.get('Content-Type'), 'text/plain; charset=UTF-8')
    assert.match(await served.text(), /^#[^]*variadic-sh\/openken\/releases/)
  }
  assert.equal((await req('/install.txt')).status, 404)
  assert(setup.includes('OPENKEN_URL=' + new URL(origin).origin))
  for (const font of ['archivo', 'geist-mono', 'newsreader-normal', 'newsreader-italic'])
    assert.equal((await req('/static/' + font + '.woff2')).headers.get('Content-Type'), 'font/woff2')
  for (const path of [
    '/papers',
    '/boards',
    '/comments',
    '/about',
    '/cli',
    '/api/papers',
    '/api/boards',
    '/api/events',
  ])
    assert.equal((await req(path)).status, 200, path)
  for (const path of ['/board', '/archive'])
    assert.equal((await req(path + '?q=x')).headers.get('location'), '/papers?q=x')
  for (const path of ['/new', '/settings', '/workspace', '/papers?following=1'])
    assert.equal((await req(path)).status, 303, path)
})
test('a paper is on every board it was posted to, and once in what someone follows', async () => {
  const author = await person('poster'),
    reader = await person('follower')
  const { entry, pid } = await paper(author, { source: '# Tides', boards: ['Oceanography', 'Physics'] })
  const times = async (query: Asked, uid = 0) =>
    (await listed({ sort: 'new', ...query }, uid)).items.filter((i) => i.id === entry).length
  assert.deepEqual(
    [
      await times({ board: 'oceanography' }),
      await times({ board: 'physics' }),
      await times({ board: 'law' }),
    ],
    [1, 1, 0],
  )
  assert.equal(await times({ following: '1' }, reader.id), 0)
  for (const slug of ['physics', 'oceanography']) await follow(pool, reader.id, slug, true)
  assert.equal(await times({ following: '1' }, reader.id), 1)
  assert.match(await page(req('/boards/oceanography')), /Tides/)
  assert.equal((await req('/boards/phrenology')).status, 404)
  const found = (await json(req('/api/boards'))).boards.find(
    (b: { slug: string }) => b.slug === 'oceanography',
  )
  assert.deepEqual(
    [found.name, found.field, found.papers > 0],
    ['Oceanography', 'Space and Earth', true],
  )
  const { events } = await json(req('/api/events?board=oceanography'))
  assert(events.some((e: { paper: string; kind: string }) => e.paper === pid && e.kind === 'paper'))
})
test('a page of papers continues where the last one stopped, by date, by votes, and by both', async () => {
  const author = await person('many'),
    [a, b] = [await person('fan'), await person('other')]
  const made: number[] = []
  for (const n of [1, 2, 3, 4, 5])
    made.push((await paper(author, { source: 'Paper ' + n, boards: 'Law' })).entry)
  for (const id of [made[1], made[3]]) await vote(pool, a, id, 1)
  await vote(pool, b, made[3], 1)
  const walk = async (sort: string) => {
    const seen: number[] = []
    let before: string | undefined | null
    do {
      const page: Awaited<ReturnType<typeof listed>> = await listed(
        { board: 'law', sort, before: before ?? undefined },
        0,
        2,
      )
      seen.push(...page.items.map((i) => i.id!))
      before = page.next
    } while (before)
    return seen.map((id) => made.indexOf(id) + 1).filter(Boolean)
  }
  assert.deepEqual(await walk('new'), [5, 4, 3, 2, 1])
  const top = await walk('top')
  assert.deepEqual(
    [top.slice(0, 2), top.slice(2).sort()],
    [
      [4, 2],
      [1, 3, 5],
    ],
  )
  assert.deepEqual(await walk('hot'), [4, 2, 5, 3, 1])
  await assert.rejects(listed({ before: 'x' }), /Unknown page/)
})
test('a board opens on three more for than against, once, or on a moderator’s word alone', async () => {
  const proposer = await person('proposer'),
    name = 'Weather ' + prefix,
    slug = name.toLowerCase().replace(' ', '-')
  const ask = { name, field: 'Physics', reason: 'Test coverage' }
  const id = await suggest(pool, proposer.id, ask)
  await assert.rejects(suggest(pool, proposer.id, { ...ask, name: name + '!' }), /plain words/)
  await assert.rejects(
    suggest(pool, proposer.id, { ...ask, name: name.replace(' ', '-') }),
    /exists or has been suggested/,
  )
  await assert.rejects(
    suggest(pool, proposer.id, { ...ask, name: 'Other ' + prefix, field: 'Astrology' }),
    /discipline/,
  )
  await assert.rejects(ballot(pool, id, proposer, 1), /Someone else/)
  const fan = await regular('fan2'),
    [a, b, c, d] = await Promise.all(['a', 'b', 'c', 'd'].map((n) => person(n)))
  await assert.rejects(ballot(pool, id, a, 1), /reputation/)
  await assert.rejects(opened(pool, [name]), /no board called/)
  for (const p of [a, b, c, d]) await vote(pool, fan, (await paper(p)).entry, 1)
  await ballot(pool, id, a, -1)
  await ballot(pool, id, b, 1)
  await ballot(pool, id, b, 1)
  await ballot(pool, id, c, 1)
  await ballot(pool, id, d, 1)
  await assert.rejects(opened(pool, [name]))
  const results = await Promise.allSettled([ballot(pool, id, a, 0), ballot(pool, id, a, 1)])
  assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1)
  assert.deepEqual(await opened(pool, [name, slug]), [name])
  await assert.rejects(ballot(pool, id, b, 0), /open/)
  assert.equal(await reputation(b.id), 1)

  const quick = await suggest(pool, proposer.id, { ...ask, name: 'Clouds ' + prefix })
  assert.equal((await ballot(pool, quick, await person('mod', true), 1)).opened, true)
  assert((await boards(pool)).some((x) => x.name === 'Clouds ' + prefix && x.opened))
  const poor = await suggest(pool, proposer.id, { ...ask, name: 'Fog ' + prefix })
  await assert.rejects(decline(pool, a, poor), /Moderator/)
  await decline(pool, proposer, poor)
  await assert.rejects(decline(pool, await person('mod2', true), quick), /Unknown/)
  await suggest(pool, a.id, { ...ask, name: 'Fog ' + prefix })
})
test('someone can suggest a board from the page', async () => {
  const http = await signup(prefix + 'suggests')
  const path = dir(
    await http('/boards', form({ name: 'Knots ' + prefix, field: 'Mathematics', reason: 'Why not' })),
  )
  assert.match(path, /^\/boards#suggested-\d+$/)
  assert.match(await page(http('/boards')), new RegExp('Knots ' + prefix))
})
