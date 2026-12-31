import type { Pool } from 'pg'
import { address } from './auth.ts'
import type { Scope } from './boards.ts'
import { check, clean, integer, rows, type DB } from './db.ts'
import { limit } from './limits.ts'
import { meant, sources } from './names.ts'
import details from './queries/papers.sql'
import { discover } from './sources.ts'
import type { Ctx } from './views.ts'

// Papers published here and papers that came out elsewhere, in one list. Each sort has a column of the same name in both
// tables, and an index on it.
const sorts = {
  hot: ['hot', 'float8', /^-?\d+(\.\d+)?(e[+-]\d+)?$/],
  new: ['created', 'timestamptz', /^\d{4}-\d\d-\d\dT[\d:.+-]+$/],
  top: ['attention', 'int', /^-?\d+$/],
} as const
export type Sort = keyof typeof sorts
type Query = { q?: string; sort?: string; before?: string; from?: string }
export type Listed = Awaited<ReturnType<typeof details.run>>[number]
const sorted = (sort = '') => {
  check(!sort || Object.hasOwn(sorts, sort), 'Sort by hot, new, or top.')
  return (sort || 'hot') as Sort
}
export const papers = (db: DB, names: string[], uid = 0) => details.run(db, { papers: names, uid })

const here = 'root IS NULL AND author IS NOT NULL'
// A paper that someone only opened stays out of the lists until a member puts it on a board, votes for it, or comments.
const kept = "(r.boards<>'{}' OR r.here<>0)"
// Which papers came out where someone asked for, if they asked.
function came(from = '') {
  check(!from || Object.hasOwn(sources, from), 'List papers from moot, arxiv, openai, or anthropic.')
  // Few papers are from a lab, and those have an index.
  const few = sources[from]?.repository ? ' AND r.link IS NOT NULL' : ''
  return (n: number, table: 'e' | 'r' | 'b') =>
    from ? ` AND ${table}.paper~$${n}${table === 'r' ? few : ''}` : ` AND $${n}::text IS NULL`
}
const standing = (paper: string) =>
  `NOT EXISTS(SELECT FROM entries g JOIN removals x ON x.entry=g.id WHERE g.paper=${paper})`
// One page of every paper, or of those on some boards.
export async function listing(
  db: DB,
  query: Query,
  scope: Scope,
  uid = 0,
  size = 25,
  // Only the papers of whoever has this account.
  author?: number,
) {
  // Copies of the command from before the site was renamed still say this.
  if (query.from === 'openken') query = { ...query, from: 'moot' }
  const q = clean(query.q || '', 200, true)
  const by =
    author === undefined
      ? null
      : (
          await rows<{ paper: string }>(
            db,
            'SELECT e.paper FROM works($1) AS w(id) JOIN entries e USING(id) WHERE e.root IS NULL',
            author,
          )
        ).map((r) => r.paper)
  if (q) return search(db, q, query, scope, uid, size, by)
  const [key, type, like] = sorts[sorted(query.sort)]
  // Where the last page ended: the last paper on it, and what put it there.
  const [, last = null, paper = null] = /^([\dT.:+-]{1,40})~(.{1,300})$/.exec(query.before ?? '') ?? []
  check(
    last ? like.test(last) : !query.before,
    'That is no page of this list. Send the options you sent before.',
  )
  const place = came(query.from),
    pattern = query.from ? sources[query.from].pattern : null
  const from = (table: string, where: string) =>
    `(SELECT paper,${key} FROM ${table} WHERE ${where} AND ($7::text[] IS NULL OR paper=ANY($7)) AND ($1::${type} IS NULL OR (${key},paper)<($1::${type},$2::text))
 ORDER BY ${key} DESC,paper DESC LIMIT $3)`
  const found = await rows<{ paper: string; key: string }>(
    db,
    `SELECT paper,replace(${key}::text,' ','T') AS key FROM (${from(
      'entries e',
      `${here} AND NOT EXISTS(SELECT FROM removals WHERE entry=e.id) AND
 ($4::int[] IS NULL OR EXISTS(SELECT FROM listings WHERE entry=e.id AND board=ANY($4)) OR e.paper=ANY($5))${place(6, 'e')}`,
    )} UNION ALL ${from('records r', `${kept} AND ($4::int[] IS NULL OR r.boards&&$4 OR r.paper=ANY($5))${place(6, 'r')} AND ${standing('r.paper')}`)}) p
 ORDER BY ${key} DESC,paper DESC LIMIT $3`,
    ...[last, paper, size + 1, scope && scope.boards, scope && scope.papers, pattern, by],
  )
  const page = found.slice(0, size),
    end = page.at(-1)
  return {
    items: await papers(
      db,
      page.map((p) => p.paper),
      uid,
    ),
    next: found.length > size ? `${end!.key}~${end!.paper}` : null,
  }
}
// The papers that have every word, those with them in the title first. A search has no last paper to go on from, because a
// better match can turn up in between, so its next page starts after so many.
async function search(
  db: DB,
  q: string,
  query: Query,
  scope: Scope,
  uid: number,
  size: number,
  by: string[] | null,
) {
  const skip = integer(query.before || 0),
    most = 501
  check(skip + size < most, 'Narrow the search to see more.')
  const [key] = sorts[sorted(query.sort)]
  const words = "websearch_to_tsquery('english',fold($1))",
    title = "to_tsvector('english'::regconfig,fold(title))"
  // Every page is cut from the same matches, so that each of them is on one page.
  const place = came(query.from),
    on = `${kept} AND ($4::int[] IS NULL OR r.boards&&$4 OR r.paper=ANY($6))${place(7, 'r')}`
  const found = await rows<{ paper: string }>(
    db,
    `WITH found AS (
 (SELECT paper,2 AS tier FROM records r WHERE ${title}@@${words} AND ${on} ORDER BY ${key} DESC,paper DESC LIMIT $5)
 UNION ALL (SELECT paper,2 FROM records r WHERE ${title}@@phraseto_tsquery('english',fold($1)) AND ${on}
  ORDER BY attention DESC,paper DESC LIMIT $5)
 UNION ALL (SELECT paper,1 FROM records r WHERE search@@${words} AND ${on} ORDER BY ${key} DESC,paper DESC LIMIT $5)
 UNION ALL SELECT e.paper,CASE WHEN to_tsvector('english'::regconfig,fold(t.title))@@${words} THEN 2 ELSE 1 END
  FROM editions v JOIN entries e ON e.edition=v.id AND e.root IS NULL JOIN revisions t ON t.entry=e.id AND t.rev=e.rev
  WHERE v.search@@${words}
 UNION ALL SELECT p.paper,0 FROM revisions t JOIN entries c ON c.id=t.entry AND c.rev=t.rev JOIN entries p ON p.id=c.root
  WHERE t.search@@${words} AND NOT EXISTS(SELECT FROM removals WHERE entry=c.id)
), best AS (SELECT paper,max(tier) AS tier FROM found GROUP BY paper)
SELECT b.paper FROM best b LEFT JOIN records r USING(paper) LEFT JOIN entries e USING(paper)
 LEFT JOIN revisions t ON t.entry=e.id AND t.rev=e.rev
WHERE NOT EXISTS(SELECT FROM removals WHERE entry=e.id) AND ($8::text[] IS NULL OR b.paper=ANY($8))
 AND ($4::int[] IS NULL OR r.boards&&$4 OR b.paper=ANY($6)
 OR EXISTS(SELECT FROM listings WHERE entry=e.id AND board=ANY($4)))${place(7, 'b')}
ORDER BY ${
      query.sort
        ? ''
        : // A title that is little more than what was asked for comes first, and one people talk about before one they don't.
          `b.tier DESC,position(lower($1) IN lower(coalesce(r.title,t.title)))=0,CASE WHEN b.tier=2 THEN least(1,length($1)::float8/greatest(1,length(coalesce(r.title,t.title))))
  +ln(1+greatest(0,coalesce(r.attention,e.attention)))/20 END DESC,`
    }coalesce(r.${key},e.${key}) DESC,b.paper DESC LIMIT $3 OFFSET $2`,
    ...[q, skip, size + 1, scope && scope.boards, most, scope && scope.papers],
    query.from ? sources[query.from].pattern : null,
    by,
  )
  return {
    items: await papers(
      db,
      found.slice(0, size).map((p) => p.paper),
      uid,
    ),
    next: found.length > size && skip + 2 * size < most ? String(skip + size) : null,
  }
}
// A search of everything arXiv and Crossref know, and not only of the papers that are here already.
export async function everywhere(c: Ctx, pool: Pool, q: string, uid = 0) {
  await limit(pool, 'lookup ' + address(c), 60, 3600)
  return {
    items: await papers(pool, await discover(pool, clean(q, 200, true)), uid),
    next: null,
  }
}
// The AI labs whose papers are here, and how many each has.
export const fromLabs = async (db: DB) =>
  (
    await rows<{ key: string; papers: number }>(
      db,
      "SELECT split_part(paper,'/',1) AS key,count(*)::int AS papers FROM records WHERE link IS NOT NULL GROUP BY 1 ORDER BY 2 DESC",
    )
  ).map((l) => ({ ...l, name: sources[l.key].name }))
// The paper a search names outright.
export const asked = (q?: string) => (q ? meant(q) : null)
