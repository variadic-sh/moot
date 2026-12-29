import type { Pool } from 'pg'
import { check, first, rows } from './db.ts'
import { called, isArxiv, meant } from './names.ts'
import { count, heard, keep, type Found, type Thread } from './records.ts'
import { fromArxiv, fromBiorxiv } from './subjects.ts'

// Asks another site for something. Each says how often it may be asked, and everything that asks it waits its turn here.
const lines = new Map<string, { last: Promise<void>; waiting: number }>()
async function ask(url: string, apart: number, init: RequestInit = {}, patience = 90000) {
  const { host } = new URL(url),
    line = lines.get(host) ?? { last: Promise.resolve(), waiting: 0 },
    before = line.last
  let done!: () => void
  line.last = new Promise((resolve) => (done = resolve))
  line.waiting++
  lines.set(host, line)
  await before
  const start = Date.now()
  try {
    return await fetch(url, {
      ...init,
      headers: { ...init.headers, 'User-Agent': 'research-index/1.0' },
      signal: AbortSignal.timeout(patience),
    })
  } finally {
    setTimeout(
      () => {
        line.waiting--
        done()
      },
      Math.max(0, start + apart - Date.now()),
    )
  }
}
async function answer(url: string, apart: number) {
  for (let tries = 1; ; tries++) {
    const res = await ask(url, apart).catch((e: Error) => e)
    if (res instanceof Response && res.ok) return res.text()
    const why = res instanceof Response ? res.status : String(res.cause ?? res.message)
    // Asking again does not help when the question was wrong.
    const wrong = res instanceof Response && res.status < 500 && ![408, 429].includes(res.status)
    if (tries === 4 || wrong) throw Error(`${new URL(url).host} answered ${why}.`)
    const wait = res instanceof Response ? Number(res.headers.get('retry-after')) : 0
    await new Promise((resolve) => setTimeout(resolve, Math.min(120, wait || 5 * tries ** 2) * 1000))
  }
}

const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
const decoded = (text: string) =>
  text.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (all, hex, code, name) =>
    name ? (named[name] ?? all) : character(hex ? parseInt(hex, 16) : Number(code)),
  )
const character = (code: number) => (code <= 0x10ffff ? String.fromCodePoint(code) : '')
// Reads each paper a source lists, and leaves out one that makes no sense.
const each = <T>(list: Iterable<T>, read: (item: T) => Found | null) =>
  [...list].flatMap((item) => {
    try {
      return read(item) ?? []
    } catch (e) {
      console.error('Left out', (e as Error).message, JSON.stringify(item).slice(0, 200))
      return []
    }
  })
// Paragraphs, each on one line.
const flowed = (text: string) =>
  text
    .trim()
    .split(/\n\s*\n|\n {2,}/)
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n\n')

const accents: Record<string, string> = {
  '"': '\u0308',
  "'": '\u0301',
  '`': '\u0300',
  '^': '\u0302',
  '~': '\u0303',
  '=': '\u0304',
  '.': '\u0307',
  c: '\u0327',
  v: '\u030c',
  u: '\u0306',
  H: '\u030b',
  k: '\u0328',
  r: '\u030a',
}
const letters: Record<string, string> = {
  ss: 'ß',
  o: 'ø',
  O: 'Ø',
  l: 'ł',
  L: 'Ł',
  ae: 'æ',
  AE: 'Æ',
  oe: 'œ',
  OE: 'Œ',
  aa: 'å',
  AA: 'Å',
  i: 'ı',
}
// What LaTeX outside a formula stands for in plain text. Formulas are left as they are, for the page to draw.
export function untexed(text: string) {
  return text
    .split(/(\$\$[^]*?\$\$|\$(?:\\.|[^$\\])*\$|\\\([^]*?\\\)|\\\[[^]*?\\\])/)
    .map((part, i) => {
      if (i % 2) return part
      part = part
        .replace(/\\(["'`^~=.])\s*(?:\{\\?([A-Za-z])\}|\\([ij])\s*|([A-Za-z]))/g, (_, mark, a, b, c) =>
          ((a ?? b ?? c) + accents[mark]).normalize('NFC'),
        )
        .replace(
          /\\([cvuHkr])(?:\{\\?([A-Za-z])\}|\s*\\([ij])(?![A-Za-z])\s*|\s+([A-Za-z]))/g,
          (_, mark, a, b, c) => ((a ?? b ?? c) + accents[mark]).normalize('NFC'),
        )
        .replace(
          /\\(ss|ae|AE|oe|OE|aa|AA|[oOlLi])(?:\{\}|\s+|(?![A-Za-z]))/g,
          (_, name) => letters[name],
        )
        .replace(/\\href\{[^{}]*\}/g, '')
        .replace(/~?\\cite\w*(?:\[[^\]]*\])?\{[^{}]*\}/g, '')
        .replace(/\\(?:it|em|bf|sc|tt|rm|sl)\b\s*/g, '')
      for (let n = 0; n < 3; n++)
        part = part.replace(
          /\\(?:emph|text\w*|url|mbox|underline|rev)\s*\{([^{}]*)\}|(?<!\\)\{([^{}\\]*)\}/g,
          (_, a, b) => a ?? b,
        )
      return (
        part
          .replace(/\\([%&_#${}])/g, '$1')
          .replace(/\{([^{}]*)\}/g, '$1')
          // A command of the paper's own keeps its name.
          .replace(/\\([A-Za-z]+)/g, '$1')
          .replace(/\\[ ,;:]|(?<!\/)~/g, ' ')
          .replace(/``/g, '“')
          .replace(/''/g, '”')
          .replace(/---/g, '—')
          .replace(/--/g, '–')
      )
    })
    .join('')
}
// How a licence that lets people share a paper is written, or nothing when it does not say so.
export function licence(text: string) {
  if (/cc[-_ ]?0|publicdomain\/zero/i.test(text)) return 'CC0 1.0'
  const [, kind, version = '4.0'] =
    /\b(?:cc[-_ ]|licenses\/)(by(?:[-_]\w\w)*)(?:\/(\d\.\d))?/i.exec(text) ?? []
  return kind ? `CC ${kind.toUpperCase().replaceAll('_', '-')} ${version}` : null
}

// The names in a list like "for the ATLAS Collaboration: G. Aad (1), B. Abbott, Jr. and D. C. Abbott (2) ((1) Marseille, (2) Norman)".
export function people(list: string) {
  let plain = list
  // Where they work is in brackets, and can have brackets in it.
  for (let last = ''; plain !== last;) {
    last = plain
    plain = plain.replace(/\s*\([^()]*\)/g, '')
  }
  return untexed(flowed(plain).replaceAll('\n\n', ' '))
    .replace(/\s*[()].*$/, '')
    .split(/\s*[,;:](?!\s*(?:Jr|Sr|II|III|IV)\b)\s*(?:(?:and|&)\s+)?|\s+(?:and|&)\s+/)
    .map((name) => name.trim())
    .filter(Boolean)
}

export const day = (date: Date) => date.toISOString().slice(0, 10)
export const later = (from: string, days: number) => day(new Date(Date.parse(from) + days * 86400000))

// arXiv lists its papers by the day each last changed. It allows one question every three seconds.
const oai = 'https://oaipmh.arxiv.org/oai?'
const field = (text: string, name: string) =>
  decoded(new RegExp(`<${name}(?: [^>]*)?>([^]*?)</${name}>`).exec(text)?.[1] ?? '').trim()
export function readArxiv(xml: string): Found[] {
  return each(xml.match(/<arXivRaw [^]*?<\/arXivRaw>/g) ?? [], (text) => {
    const paper = called(field(text, 'id')),
      doi = called(field(text, 'doi').split(/\s/)[0])
    if (!paper || !isArxiv(paper)) return null
    return {
      paper,
      doi: doi && !isArxiv(doi) ? doi : null,
      title: untexed(flowed(field(text, 'title')).replaceAll('\n\n', ' ')),
      authors: people(field(text, 'authors')),
      abstract: untexed(flowed(field(text, 'abstract'))),
      // The first version comes first.
      created: new Date(field(text, 'date')).toISOString(),
      venue: untexed(flowed(field(text, 'journal-ref'))) || null,
      license: licence(field(text, 'license')),
      boards: fromArxiv(field(text, 'categories').split(/\s+/)),
    }
  })
}
// What its search answers, which does not say how a paper is licensed.
export const readFeed = (xml: string): Found[] =>
  each(xml.match(/<entry>[^]*?<\/entry>/g) ?? [], (text) => {
    const paper = meant(field(text, 'id')),
      doi = called(field(text, 'arxiv:doi').split(/\s/)[0])
    if (!paper) return null
    const subjects = ['arxiv:primary_category', 'category'].flatMap((tag) =>
      [...text.matchAll(new RegExp(`<${tag} [^>]*?term="([^"]+)"`, 'g'))].map((m) => m[1]),
    )
    return {
      paper,
      doi: doi && !isArxiv(doi) ? doi : null,
      title: untexed(flowed(field(text, 'title')).replaceAll('\n\n', ' ')),
      authors: [...text.matchAll(/<name>([^]*?)<\/name>/g)].map((m) => untexed(decoded(m[1]).trim())),
      abstract: untexed(flowed(field(text, 'summary'))),
      created: new Date(field(text, 'published')).toISOString(),
      venue: untexed(flowed(field(text, 'arxiv:journal_ref'))) || null,
      license: null,
      boards: fromArxiv([...new Set(subjects)]),
    }
  })
async function* arxiv(from: string, until: string) {
  let next: string | undefined = `metadataPrefix=arXivRaw&from=${from}&until=${until}`
  while (next) {
    const xml = await answer(oai + 'verb=ListRecords&' + next, 3000)
    const error = /<error code="(\w+)"/.exec(xml)?.[1]
    if (error && error !== 'noRecordsMatch') throw Error('arXiv answered ' + error + '.')
    yield readArxiv(xml)
    const token = /<resumptionToken[^>]*>([^<]+)</.exec(xml)?.[1]
    next = token && 'resumptionToken=' + encodeURIComponent(decodeURIComponent(token))
  }
}

// bioRxiv and medRxiv list each version of a preprint on the day it came out.
type Preprint = Record<
  'doi' | 'title' | 'authors' | 'abstract' | 'date' | 'version' | 'license' | 'category' | 'published',
  string
>
export const readBiorxiv = (server: string, list: Preprint[]): Found[] =>
  each(list, (p) => {
    const paper = called(p.doi)
    if (!paper) return null
    return {
      paper,
      doi: called(p.published),
      title: flowed(p.title),
      // Written "Curie, M.; Curie, P."
      authors: p.authors
        .split(';')
        .map((name) => name.split(',').map((part) => part.trim()))
        .map(([last, ...rest]) => [...rest, last].join(' '))
        .filter(Boolean),
      abstract: flowed(p.abstract),
      // The day of a later version is not the paper's, but a newer DOI has that in it.
      created: new Date(
        (p.version !== '1' && /\/(\d{4}\.\d\d\.\d\d)\./.exec(paper)?.[1].replaceAll('.', '-')) || p.date,
      ).toISOString(),
      venue: server === 'medrxiv' ? 'medRxiv' : 'bioRxiv',
      license: licence(p.license),
      boards: fromBiorxiv(server, p.category),
    }
  })
const preprints = (server: string) =>
  async function* (from: string, until: string) {
    for (let cursor = 0, total = 1; cursor < total;) {
      const text = await answer(
        `https://api.biorxiv.org/details/${server}/${from}/${until}/${cursor}/json`,
        1000,
      )
      const { messages, collection = [] } = JSON.parse(text)
      yield readBiorxiv(server, collection)
      if (!collection.length) return
      total = Number(messages[0].total)
      cursor += collection.length
    }
  }

// Every thread on Hacker News that links to a paper. The newest are asked about again, because their numbers still move.
async function threads(pool: Pool, host: string, from: string, until: string) {
  for (let before = Date.parse(later(until, 1)) / 1000, start = Date.parse(from) / 1000; ;) {
    const query = new URLSearchParams({
      tags: 'story',
      query: host,
      restrictSearchableAttributes: 'url',
      numericFilters: `created_at_i>=${start},created_at_i<${before}`,
      hitsPerPage: '1000',
    })
    const { hits } = JSON.parse(
      await answer('https://hn.algolia.com/api/v1/search_by_date?' + query, 1000),
    ) as {
      hits: {
        objectID: string
        url?: string
        points: number
        num_comments: number
        created_at_i: number
      }[]
    }
    const found = hits.flatMap((h): Thread[] => {
      const paper = h.url && meant(h.url)
      return paper
        ? [
            {
              site: 'Hacker News',
              id: h.objectID,
              paper,
              points: h.points ?? 0,
              comments: h.num_comments ?? 0,
              created: new Date(h.created_at_i * 1000).toISOString(),
            },
          ]
        : []
    })
    await heard(pool, found)
    if (hits.length < 1000) return
    before = hits.at(-1)!.created_at_i
  }
}

const archives = { arXiv: arxiv, bioRxiv: preprints('biorxiv'), medRxiv: preprints('medrxiv') }
// Reads what each source has had since the last time, a month at a time when that was long ago. A load that stops halfway
// starts over from the last month it finished.
export async function harvest(pool: Pool, from?: string, say: (line: string) => void = () => {}) {
  const db = await pool.connect()
  try {
    const lock = await first(db, "SELECT pg_try_advisory_lock(hashtext('openken harvest')) AS mine")
    if (!lock?.mine) return
    // Each source starts on the day given here, and after that goes on from where it was.
    if (from)
      await pool.query(
        `INSERT INTO harvests(source,since,through) SELECT unnest($1::text[]),$2::date,$2::date
 ON CONFLICT(source) DO UPDATE SET since=excluded.since,through=excluded.through WHERE excluded.since<harvests.since`,
        [[...Object.keys(archives), 'Hacker News'], from],
      )
    const today = day(new Date())
    const read = async (source: string, load: (from: string, until: string) => Promise<void>) => {
      for (;;) {
        const row = await first(
          pool,
          "SELECT to_char(through,'YYYY-MM-DD') AS through FROM harvests WHERE source=$1",
          source,
        )
        if (!row) return
        const until = [later(row.through, 30), today].sort()[0]
        await load(row.through, until)
        await pool.query('UPDATE harvests SET through=$2 WHERE source=$1', [source, until])
        if (until === today) return
        // A long load shows how full the boards are as it goes. Only one source does, so that two never count at once.
        if (source === 'arXiv') await count(pool)
      }
    }
    await Promise.all([
      ...Object.entries(archives).map(([source, list]) =>
        read(source, async (from, until) => {
          let total = 0
          for await (const found of list(from, until)) {
            await keep(pool, found)
            total += found.length
            say(`${source} ${from} to ${until}: ${total}`)
          }
        }).catch((e) => console.error('Harvest', source, e.message)),
      ),
      read('Hacker News', async (from, until) => {
        for (const host of ['arxiv.org', 'biorxiv.org', 'medrxiv.org'])
          await threads(pool, host, later(from, -7), until)
        say(`Hacker News ${from} to ${until}`)
      }).catch((e) => console.error('Harvest', 'Hacker News', e.message)),
    ])
    // A backup has the discussion of every paper, but not the papers. And people on other sites talk about older papers too.
    const lost = await rows<{ paper: string }>(
      pool,
      `SELECT p.paper FROM (SELECT paper FROM entries WHERE root IS NULL AND author IS NULL
 UNION SELECT paper FROM mentions WHERE created>now()-interval '30 days') p LEFT JOIN entries e USING(paper)
 WHERE NOT EXISTS(SELECT FROM records WHERE paper=p.paper) AND NOT EXISTS(SELECT FROM records WHERE doi=p.paper)
 AND NOT EXISTS(SELECT FROM removals WHERE entry=e.id AND erased IS NOT NULL) LIMIT 200`,
    )
    for (const { paper } of lost)
      if ((await lookup(pool, paper).catch((e) => console.error('Harvest', paper, e.message))) === false)
        await pool.query('DELETE FROM mentions WHERE paper=$1', [paper])
    await count(pool)
  } finally {
    await db.query("SELECT pg_advisory_unlock(hashtext('openken harvest'))").catch(() => {})
    db.release()
  }
}

type Csl = {
  title?: string | string[]
  author?: { given?: string; family?: string; literal?: string; name?: string }[]
  issued?: { 'date-parts'?: (number | string)[][] }
  abstract?: string
  'container-title'?: string | string[]
  publisher?: string
  copyright?: string
  license?: { URL?: string }[]
}
export function readDoi(paper: string, work: Csl): Found | null {
  const one = (value?: string | string[]) => (Array.isArray(value) ? value[0] : value)?.trim() ?? ''
  // Whoever registered it can have written anything, of any length.
  const bare = (html: string, most: number) =>
    decoded(
      html
        .slice(0, 2 * most)
        .replace(/<(?:jats:)?title>[^<]*<\/(?:jats:)?title>/g, '')
        .replace(/<\/?(?:jats:)?p\b[^<>]*>/g, '\n\n')
        .replace(/<[^<>]+>/g, ''),
    )
      // Some write their markup as text. A "less than" is no part of that.
      .replace(/<\/?(?:p|i|b|em|strong|su[bp]|br|div|span)\b[^<>]*>/gi, '')
      .slice(0, most)
      .trim()
  const title = flowed(bare(one(work.title), 1000)),
    [year, month = 1, date = 1] = work.issued?.['date-parts']?.[0] ?? []
  if (!title || !Number(year)) return null
  return {
    paper,
    doi: null,
    title,
    authors: (work.author ?? [])
      .slice(0, 5000)
      .map((a) => (a.literal ?? a.name ?? [a.given, a.family].filter(Boolean).join(' ')).slice(0, 200))
      .filter(Boolean),
    abstract: flowed(bare(work.abstract ?? '', 10000).replace(/^abstract[\s.:]*/i, '')),
    created: new Date(Date.UTC(Number(year), Number(month) - 1, Number(date))).toISOString(),
    venue: (one(work['container-title']) || work.publisher?.trim())?.slice(0, 300) || null,
    license: licence(work.license?.map((l) => l.URL).join(' ') ?? work.copyright ?? ''),
    boards: [],
  }
}
// The registries that describe what a DOI is for. One from anywhere else leads to an address its owner chose, which could be
// anything, so nobody goes there.
const registries = ['api.crossref.org', 'data.crosscite.org', 'data.medra.org', 'japanlinkcenter.org']
// Someone is waiting for this one, so it is asked for once.
export async function look(url: string, apart: number, init?: RequestInit) {
  const { host } = new URL(url)
  if ((lines.get(host)?.waiting ?? 0) > 5) throw Error('Too many are waiting for ' + host + '.')
  const res = await ask(url, apart, init, 15000)
  if (res.status >= 500 || res.status === 429) throw Error(`${host} answered ${res.status}.`)
  return res
}
// What it says, unless that is far too much.
export async function said(res: Response) {
  const parts: Uint8Array[] = []
  let size = 0
  for await (const part of res.body ?? []) {
    size += part.length
    if (size > 5e6) throw Error('The answer is longer than 5 MB.')
    parts.push(part)
  }
  return Buffer.concat(parts).toString()
}
async function described(name: string) {
  const headers = { Accept: 'application/vnd.citationstyles.csl+json' }
  const sent = await look('https://doi.org/' + encodeURIComponent(name), 200, {
    headers,
    redirect: 'manual',
  })
  const to = URL.parse(sent.headers.get('location') ?? '')
  if (to?.protocol !== 'https:' || !registries.includes(to.host)) return null
  const res = await look(to.href, 200, { headers, redirect: 'error' })
  return res.ok ? readDoi(name, JSON.parse(await said(res)) as Csl) : null
}
// Asks for one paper by its name.
export async function lookup(pool: Pool, name: string) {
  const id = `verb=GetRecord&metadataPrefix=arXivRaw&identifier=oai:arXiv.org:${name}`
  const found = isArxiv(name)
    ? readArxiv(await said(await look(oai + id, 3000)))
    : [await described(name)].filter((f) => f !== null)
  await keep(pool, found, true)
  return found.length > 0
}
// Asks arXiv and Crossref, which knows nearly every journal, for the papers that match a search. What they find is here from
// then on, like a paper someone opened. Gives their names, best first.
export async function discover(pool: Pool, q: string) {
  const words = (q.match(/[\p{L}\p{N}](?:[\p{L}\p{N}\p{M}.'’-]*[\p{L}\p{N}\p{M}])?/gu) ?? []).slice(
    0,
    16,
  )
  if (!words.length) return []
  const every = words.map((word) => 'all:' + word).join(' AND ')
  const asked = await Promise.allSettled([
    look(
      'https://export.arxiv.org/api/query?' +
        new URLSearchParams({
          search_query: `ti:"${words.join(' ')}" OR (${every})`,
          sortBy: 'relevance',
          max_results: '15',
        }),
      3000,
    ).then(async (res) => readFeed(await said(res))),
    look(
      'https://api.crossref.org/works?' +
        new URLSearchParams({
          'query.bibliographic': words.join(' '),
          filter: 'type:journal-article,type:proceedings-article,type:posted-content',
          select: 'DOI,title,author,issued,abstract,container-title,publisher,license',
          rows: '10',
        }),
      1000,
    ).then(async (res) => {
      const { message } = JSON.parse(await said(res)) as {
        message: { items: (Csl & { DOI: string })[] }
      }
      return each(message.items, (work) => {
        const paper = called(work.DOI)
        return paper ? readDoi(paper, work) : null
      })
    }),
  ])
  for (const one of asked) if (one.status === 'rejected') console.error('Discover', one.reason.message)
  check(
    asked.some((one) => one.status === 'fulfilled'),
    'arXiv and Crossref did not answer. Try again in a minute.',
    503,
  )
  const [preprints, published] = asked.map((one) => (one.status === 'fulfilled' ? one.value : []))
  // Journals and copyists register papers that are on arXiv again.
  const same = (f: Found) =>
    f.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '') +
    f.authors[0]?.split(' ').at(-1)?.toLowerCase()
  const there = new Set(preprints.map(same))
  const others = published.filter((f) => !there.has(same(f)) && there.add(same(f)))
  // One from each in turn.
  const all = Array.from({ length: Math.max(preprints.length, others.length) }, (_, i) => [
    preprints[i],
    others[i],
  ])
    .flat()
    .filter(Boolean)
  const had = await rows(
    pool,
    'SELECT unnest(ARRAY[paper,doi]) AS name FROM records WHERE paper=ANY($1) OR doi=ANY($1)',
    all.map((f) => f.paper),
  )
  const known = new Set(had.map((r) => r.name))
  await keep(
    pool,
    all.filter((f) => !known.has(f.paper)),
    true,
  )
  // The journal's edition of a paper on arXiv is that paper. One with the whole search as its title, or in it, comes first.
  const named = await rows<{ paper: string }>(
    pool,
    `SELECT r.paper FROM unnest($1::text[]) WITH ORDINALITY AS n(paper,at) JOIN records r ON r.paper=n.paper OR r.doi=n.paper
 WHERE NOT EXISTS(SELECT FROM entries e JOIN removals x ON x.entry=e.id WHERE e.paper=r.paper)
 GROUP BY r.paper,r.title ORDER BY alike(r.title)<>alike($2),position(alike($2) IN alike(r.title))=0,min(at)`,
    all.map((f) => f.paper),
    words.join(' '),
  )
  return named.map((r) => r.paper)
}
