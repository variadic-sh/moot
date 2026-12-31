import type { Pool } from 'pg'
import { address } from './auth.ts'
import { first, rows, type DB } from './db.ts'
import { limit } from './limits.ts'
import { called, isArxiv, lab, meant } from './names.ts'
import type { Manifest } from './paper.ts'
import { cited as paperOf } from './paper.ts'
import { names, view, type Ctx } from './views.ts'
import { look, said } from './web.ts'

// A paper at the other end of a citation. OpenAlex knows how often the world cites it.
export type Cited = {
  paper: string | null
  title: string
  by: string
  date: string | null
  count: number | null
  // How many comments it has here.
  replies?: number
}
type Links = { cites: Cited[]; cited: Cited[] }
type Connected = { cites: number; cited: number; links: Links }
// The paper in the middle. One published here brings its own references.
export type Subject = {
  key: string
  paper: string
  doi?: string | null
  created: Date
  references?: Manifest['references']
}

type Work = {
  id: string
  doi: string | null
  title: string | null
  publication_date: string | null
  cited_by_count: number
  referenced_works?: string[]
  authorships?: { author: { display_name: string } }[]
  locations?: { landing_page_url: string | null }[]
}
// OpenAlex is an open catalog of nearly every paper and what each one cites. A question about one paper is free there, and a
// list costs a hundredth of a cent, out of a small daily allowance.
async function openalex<T>(path: string, query: Record<string, string>) {
  const key = process.env.OPENALEX_KEY
  const res = await look(
    'https://api.openalex.org/works' +
      path +
      '?' +
      new URLSearchParams({ ...query, ...(key ? { api_key: key } : {}) }),
    100,
  )
  if (res.status === 404) return null
  if (!res.ok) throw Error('OpenAlex answered ' + res.status + '.')
  return JSON.parse(await said(res)) as T
}
const wanted = 'id,doi,title,publication_date,cited_by_count,authorships,locations'
const several = async (filter: string, size = 100) =>
  (
    (await openalex<{ results: Work[] }>('', {
      filter,
      select: wanted,
      sort: 'cited_by_count:desc',
      per_page: String(size),
    })) ?? { results: [] }
  ).results.map(described)
// When an arXiv paper came out is in its ID, to the month and nearly to the day. The date OpenAlex has is often a conference's.
function dated(paper: string | null, date: string | null) {
  const [, year, month, number] = /^(?:[a-z-]+\/)?(\d\d)(\d\d)\.?(\d{3,5})$/.exec(paper ?? '') ?? []
  if (!year || Number(month) < 1 || Number(month) > 12) return date
  const most = number.length === 5 ? 25000 : number.length === 4 ? 10000 : 1000,
    day = 1 + Math.floor(Math.min(0.99, Number(number) / most) * 28)
  return `${Number(year) > 90 ? 19 : 20}${year}-${month}-${String(day).padStart(2, '0')}`
}
// A list of papers names at most 100 authors of each.
const writers = (all: { author: { display_name: string } }[]) =>
  all.length < 100
    ? names(
        all.map((a) => a.author.display_name),
        1,
      )
    : all[0].author.display_name + ' and others'
function described(w: Work): Cited {
  const arxiv = w.locations
    ?.map((l) => l.landing_page_url ?? '')
    .filter((at) => at.includes('arxiv.org/abs/'))
    .map(meant)
    .find((id) => id && isArxiv(id))
  const paper = arxiv ?? (w.doi && called(w.doi.replace('https://doi.org/', ''))) ?? null
  return {
    paper,
    title: (w.title ?? '')
      .replace(/<[^<>]*>/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 300),
    by: writers(w.authorships ?? []),
    date: dated(paper, w.publication_date),
    count: w.cited_by_count,
  }
}
const doi = (paper: string) => (isArxiv(paper) ? '10.48550/arXiv.' + paper : paper)
// What OpenAlex says about a paper that came out elsewhere. It knows most of those by either of their DOIs.
async function connect({ paper, doi: other, references }: Subject): Promise<Connected> {
  if (references) {
    const outside = references
      .map((r) => r.target && paperOf(r.target))
      .filter(
        (name) => name && !/^[a-f0-9]{16}$/.test(name) && !lab(name) && !/[,|]/.test(name),
      ) as string[]
    const cites = outside.length ? await several('doi:' + outside.slice(0, 100).map(doi).join('|')) : []
    return { cites: references.length, cited: 0, links: { cites, cited: [] } }
  }
  const select = 'id,cited_by_count,referenced_works',
    ask = (name: string) =>
      openalex<Work>('/doi:' + encodeURI(name).replace(/[?#]/g, encodeURIComponent), { select })
  // It has no paper without a DOI.
  const work = lab(paper) ? null : ((await ask(doi(paper))) ?? (other ? await ask(other) : null))
  if (!work) return { cites: 0, cited: 0, links: { cites: [], cited: [] } }
  const id = work.id.split('/').at(-1)!,
    total = work.referenced_works?.length ?? 0
  return {
    cites: total,
    cited: work.cited_by_count,
    links: {
      cites: total ? await several('cited_by:' + id) : [],
      cited: work.cited_by_count ? await several('cites:' + id, 50) : [],
    },
  }
}
// The last answer is kept for a month, or for three days when there was nothing to find. Many people opening the same paper at
// once ask one question.
const asking = new Map<string, Promise<Connected>>()
export async function kept(db: DB, key: string) {
  const row = await first(
    db,
    `SELECT cites,cited,links,asked<now()-make_interval(days=>CASE WHEN cites+cited=0 THEN 3 ELSE 30 END) AS old
 FROM connections WHERE paper=$1`,
    key,
  )
  return row as (Connected & { old: boolean }) | undefined
}
async function outside(c: Ctx, pool: Pool, subject: Subject): Promise<Connected | null> {
  const had = await kept(pool, subject.key)
  if (had && !had.old) return had
  try {
    await limit(pool, 'citations ' + address(c), 120, 3600)
    const asked = asking.get(subject.key) ?? connect(subject).finally(() => asking.delete(subject.key))
    asking.set(subject.key, asked)
    const found = await asked
    await pool.query(
      `INSERT INTO connections(paper,cites,cited,links) VALUES($1,$2,$3,$4)
 ON CONFLICT(paper) DO UPDATE SET asked=now(),cites=excluded.cites,cited=excluded.cited,links=excluded.links`,
      [subject.key, found.cites, found.cited, JSON.stringify(found.links).replaceAll('\\u0000', '')],
    )
    return found
  } catch (e) {
    console.error('Citations', subject.paper, (e as Error).message)
    // An answer from last month is better than none.
    return had ?? null
  }
}

// The papers published here that cite one, newest first.
const citing = (db: DB, subject: Subject) =>
  rows<Cited & { replies: number }>(
    db,
    `SELECT t.paper,r.title,e.manifest::jsonb->>'byline' AS by,to_char(t.created,'YYYY-MM-DD') AS date,t.replies,
 (SELECT count(DISTINCT v.paper)::int FROM citations x JOIN editions v ON v.id=x.edition WHERE x.paper=t.paper) AS count
 FROM entries t JOIN editions e ON e.id=t.edition JOIN revisions r ON r.entry=t.id AND r.rev=t.rev
 WHERE t.root IS NULL AND t.paper<>$2 AND NOT EXISTS(SELECT FROM removals WHERE entry=t.id)
 AND t.paper IN (SELECT v.paper FROM citations c JOIN editions v ON v.id=c.edition WHERE c.paper=ANY($1))
 ORDER BY t.id DESC LIMIT 100`,
    [subject.paper, subject.doi].filter(Boolean),
    subject.paper,
  )
// Puts what is known here over what OpenAlex says: a paper's own page, its title, and how many comments it has. Leaves out what a
// moderator removed.
async function met(db: DB, list: Cited[]) {
  const found = await rows<{
    name: string
    paper: string
    title: string | null
    by: string | null
    date: string | null
    replies: number
    gone: boolean
  }>(
    db,
    `SELECT DISTINCT ON (n.name) n.name,coalesce(r.paper,e.paper) AS paper,coalesce(r.title,t.title) AS title,
 v.manifest::jsonb->>'byline' AS by,to_char(coalesce(r.created,e.created),'YYYY-MM-DD') AS date,coalesce(e.replies,0) AS replies,
 EXISTS(SELECT FROM removals WHERE entry=e.id) AS gone
 FROM unnest($1::text[]) AS n(name) LEFT JOIN records r ON r.paper=n.name OR r.doi=n.name
 LEFT JOIN entries e ON e.paper=coalesce(r.paper,n.name) LEFT JOIN revisions t ON t.entry=e.id AND t.rev=e.rev LEFT JOIN editions v ON v.id=e.edition
 WHERE coalesce(r.paper,e.paper) IS NOT NULL ORDER BY n.name,r.paper=n.name DESC`,
    list.map((l) => l.paper).filter(Boolean),
  )
  const here = new Map(found.map((f) => [f.name, f])),
    seen = new Set<string>()
  return list
    .map((l) => {
      const own = l.paper && here.get(l.paper)
      if (!own) return l
      if (own.gone) return null
      const { paper, title, by, date, replies } = own
      return { ...l, paper, title: title || l.title, by: by ?? l.by, date: l.date ?? date, replies }
    })
    .filter((l) => l !== null)
    .filter((l) => l.title && (!l.paper || (!seen.has(l.paper) && seen.add(l.paper))))
}
// Everything a paper cites, and everything that cites it.
export async function connections(c: Ctx, pool: Pool, subject: Subject) {
  const known = await outside(c, pool, subject)
  return joined(pool, subject, known)
}
export async function joined(db: DB, subject: Subject, known: Connected | null) {
  const own = await citing(db, subject),
    links = known?.links ?? { cites: [], cited: [] }
  let cites = links.cites
  // A paper published here lists its references itself, some of them in words alone.
  if (subject.references) {
    const about = new Map(cites.map((l) => [l.paper, l]))
    cites = subject.references.map(({ target, label }) => {
      const paper = target ? paperOf(target) : null
      return (
        (paper && about.get(paper)) || {
          paper,
          title: label,
          by: '',
          date: dated(paper, null),
          count: null,
        }
      )
    })
  }
  const mine = new Set(own.map((l) => l.paper))
  const cited = [
    ...own,
    ...(await met(
      db,
      links.cited.filter((l) => !mine.has(l.paper)),
    )),
  ]
  cites = await met(db, cites)
  return {
    cites,
    cited,
    total: {
      cites: Math.max(known?.cites ?? 0, cites.length),
      cited: (known?.cited ?? 0) + own.length,
    },
    // Whether any of it came from OpenAlex, which the page then names.
    credited: Boolean(links.cites.length || links.cited.length),
    unknown: !known,
  }
}
export type Web = Awaited<ReturnType<typeof joined>>

// Draws a paper among the ones it cites and the ones that cite it. Across is when each came out, with older papers to the left and
// the years closest to this one given the most room. Up is how often it is cited, each step ten times the last. Places are in
// percent of the drawing.
export function drawn(subject: Subject, { cites, cited, total }: Web) {
  const most = 40,
    middle = subject.created.getTime(),
    year = 365.25 * 86400000
  const others = [
    ...cites
      .filter((l) => l.date)
      .slice(0, most)
      .map((l) => ({ ...l, side: 'cites' })),
    ...cited
      .filter((l) => l.date)
      .slice(0, most)
      .map((l) => ({ ...l, side: 'cited' })),
  ]
  if (others.length < 2) return null
  const away = (at: number) => Math.sign(at - middle) * Math.log(1 + Math.abs(at - middle) / year / 0.7),
    aways = others.map((l) => away(Date.parse(l.date!))),
    from = Math.min(-0.6, ...aways),
    to = Math.max(0.6, ...aways)
  const height = (count: number | null) => Math.log10(1 + (count ?? 0)),
    heights = [height(total.cited), ...others.map((l) => height(l.count))],
    top = Math.max(1, ...heights),
    floor = Math.min(top - 1, ...heights)
  const across = (away: number) => 3 + (94 * (away - from)) / (to - from),
    up = (level: number) => 86 - (78 * (level - floor)) / (top - floor),
    exact = (n: number) => +n.toFixed(2)
  const here = { x: exact(across(0)), y: exact(up(height(total.cited))) }
  const dots = apart(
    others.map((l, i) => ({ ...l, x: across(aways[i]), y: up(height(l.count)) })),
    here,
  ).map((dot) => {
    const at = { x: exact(dot.x), y: exact(dot.y) },
      bend = exact((here.x + at.x) * 5)
    return {
      ...dot,
      ...at,
      line: `M${exact(here.x * 10)} ${exact(here.y * 10)}C${bend} ${exact(here.y * 10)} ${bend} ${exact(at.y * 10)} ${exact(at.x * 10)} ${exact(at.y * 10)}`,
    }
  })
  // The years outward from the paper's own, where there is room for one.
  const now = subject.created.getUTCFullYear(),
    years: { name: number; x: number }[] = []
  for (const step of [-1, 1])
    for (let n = step < 0 ? now : now + 1; ; n += step) {
      const at = across(away(Date.UTC(n, 0))),
        far = Math.abs(n - now)
      if (at < 4 || at > 96) break
      if (n % (far > 20 ? 10 : far > 6 ? 5 : 1) === 0 && years.every((y) => Math.abs(y.x - at) > 9))
        years.push({ name: n, x: exact(at) })
    }
  const steps = [1, 2, 3, 4, 5, 6]
    .filter((n) => n >= floor && n <= top)
    .map((n) => ({ name: (10 ** n).toLocaleString('en'), y: exact(up(Math.log10(1 + 10 ** n))) }))
  return { here, dots, years: years.sort((a, b) => a.x - b.x), steps }
}
// Moves papers off each other until every one can be pointed at, as they would be on a drawing 700 wide and 280 high.
function apart<T extends { x: number; y: number }>(dots: T[], here: { x: number; y: number }) {
  const [w, h] = [7, 2.8],
    all = [...dots.map((d, i) => ({ x: d.x * w + (i % 3) * 0.1, y: d.y * h, r: 6 }))],
    still = { x: here.x * w, y: here.y * h, r: 10 }
  for (let round = 0; round < 80; round++)
    for (const [i, a] of all.entries()) {
      for (const b of [still, ...all.slice(i + 1)]) {
        const dx = a.x - b.x || 0.1,
          dy = a.y - b.y,
          far = Math.hypot(dx, dy),
          over = a.r + b.r - far
        if (over <= 0) continue
        const share = b === still ? over : over / 2
        a.x += (dx / far) * share
        a.y += (dy / far) * share
        if (b === still) continue
        b.x -= (dx / far) * share
        b.y -= (dy / far) * share
      }
      a.x = Math.max(8, Math.min(100 * w - 8, a.x))
      a.y = Math.max(8, Math.min(92 * h - 8, a.y))
    }
  return dots.map((d, i) => ({ ...d, x: all[i].x / w, y: all[i].y / h }))
}

// The page of a paper's citations, the part of it that a paper's own page shows, and the same as JSON.
export async function citations(
  c: Ctx,
  pool: Pool,
  subject: Subject,
  about: { title: string; at: string },
  api: boolean,
) {
  const web = await connections(c, pool, subject)
  if (api) {
    const plain = (list: Cited[]) =>
      list.map(({ paper, title, by, date, count, replies = 0 }) => ({
        paper,
        title,
        authors: by,
        published: date,
        citations: count,
        comments: replies,
      }))
    return c.json({
      paper: subject.paper,
      cites: {
        count: web.unknown && !subject.references ? null : web.total.cites,
        papers: plain(web.cites),
      },
      cited_by: { count: web.unknown ? null : web.total.cited, papers: plain(web.cited) },
    })
  }
  c.header('X-Robots-Tag', 'noindex')
  return view(c, c.req.query('brief') ? 'cited' : 'citations', {
    web,
    map: drawn(subject, web),
    about,
    brief: !!c.req.query('brief'),
  })
}
