import type { Pool } from 'pg'
import { first, required, rows, tx, type DB } from './db.ts'

// A paper that came out somewhere else, as its source describes it.
export type Found = {
  paper: string
  doi: string | null
  title: string
  authors: string[]
  abstract: string
  created: string
  venue: string | null
  license: string | null
  boards: string[]
  // Where to read one that has no DOI, and where its main result is proved in Lean.
  link?: string | null
  pdf?: string | null
  proof?: string | null
}
export type Kept = Omit<Found, 'boards' | 'created'> & { boards: number[]; created: Date }

// What the threads about a paper on other sites come to.
const threads = (which: string) =>
  `SELECT paper,sum(points+comments)::int AS total,max(heat(created,points+comments)) AS stir FROM mentions
 WHERE ${which} GROUP BY paper`

// Text the database takes. It has no place for a zero character, or for half of a pair.
const sent = (list: object[]) =>
  JSON.stringify(list, (_, value) =>
    typeof value === 'string' ? value.replace(/[\0\p{Cs}]/gu, '') : value,
  )
// Saves a list. When the database cannot take one of them, the others are saved without it, so that nothing a source says
// can keep the rest of it out.
async function piecemeal<T extends { paper: string }>(list: T[], save: (list: T[]) => Promise<unknown>) {
  await save(list).catch(async (e: Error & { code?: string }) => {
    if (!/^(22|23|54)/.test(e.code ?? '')) throw e
    if (list.length === 1) return console.error('Left out', list[0].paper, e.message)
    const half = Math.ceil(list.length / 2)
    await piecemeal(list.slice(0, half), save)
    await piecemeal(list.slice(half), save)
  })
}
// A paper found here under its journal's DOI is the one an archive has when it says so and the two look the same. Whoever put
// it in the archive wrote that DOI there, so what they say is not enough.
async function merge(db: DB, doi: string, paper: string) {
  const { rowCount } = await db.query(
    `SELECT FROM records r JOIN records n ON n.paper=$2 WHERE r.paper=$1 AND alike(r.title)=alike(n.title) AND alike(n.title)<>''
 AND EXISTS(SELECT FROM unnest(r.authors) a JOIN unnest(n.authors) b ON surname(a)=surname(b))`,
    [doi, paper],
  )
  if (!rowCount) return
  await db.query(
    `UPDATE entries SET paper=$2 WHERE paper=$1 AND author IS NULL AND NOT EXISTS(SELECT FROM entries WHERE paper=$2)`,
    [doi, paper],
  )
  await db.query(
    `INSERT INTO listings(entry,board,position) SELECT e.id,n.id,n.at FROM entries e JOIN records r USING(paper),
 unnest(r.boards) WITH ORDINALITY AS n(id,at) WHERE paper=$1 AND NOT EXISTS(SELECT FROM listings WHERE entry=e.id)`,
    [paper],
  )
  await db.query(
    `UPDATE records r SET here=e.attention,stir=greatest(r.stir,e.stir),
 boards=coalesce((SELECT array_agg(board ORDER BY position) FROM listings WHERE entry=e.id),r.boards)
 FROM entries e WHERE e.paper=r.paper AND r.paper=$1`,
    [paper],
  )
  await db.query(
    'DELETE FROM records WHERE paper=$1 AND NOT EXISTS(SELECT FROM entries WHERE paper=$1)',
    [doi],
  )
}
// Saves what a source says now over what it said before.
export async function keep(pool: Pool, found: Found[], opened = false) {
  const papers = [...new Map(found.map((f) => [f.paper, f])).values()]
  if (papers.length) await piecemeal(papers, (papers) => tx(pool, (db) => save(db, papers, opened)))
}
async function save(db: DB, papers: Found[], opened: boolean) {
  await db.query(
    `INSERT INTO records(paper,doi,title,authors,abstract,created,venue,license,boards,here,elsewhere,stir,opened,link,pdf,proof)
 SELECT f.paper,f.doi,f.title,f.authors,f.abstract,least(f.created,now()),f.venue,f.license,coalesce(
  (SELECT array_agg(board ORDER BY position) FROM listings WHERE entry=e.id),
  (SELECT array_agg(b.id ORDER BY n.at) FROM unnest(f.boards) WITH ORDINALITY AS n(name,at)
   JOIN boards b USING(name) WHERE b.opened IS NOT NULL),'{}'),
  coalesce(e.attention,0),coalesce(m.total,0),greatest(m.stir,e.stir),CASE WHEN $2 THEN now() END,f.link,f.pdf,f.proof
 FROM json_to_recordset($1) AS f(paper text,doi text,title text,authors text[],abstract text,created timestamptz,
  venue text,license text,boards text[],link text,pdf text,proof text) LEFT JOIN entries e ON e.paper=f.paper LEFT JOIN LATERAL (${threads('paper=f.paper')}) m ON true
 WHERE NOT EXISTS(SELECT FROM removals WHERE entry=e.id AND erased IS NOT NULL)
 ON CONFLICT(paper) DO UPDATE SET doi=coalesce(excluded.doi,records.doi),title=excluded.title,authors=excluded.authors,
  abstract=excluded.abstract,created=least(records.created,excluded.created),venue=coalesce(excluded.venue,records.venue),
  license=excluded.license,boards=excluded.boards,link=excluded.link,pdf=excluded.pdf,proof=excluded.proof
 WHERE (records.title,records.authors,records.abstract,records.license,records.boards,records.link,records.pdf,records.proof)
  IS DISTINCT FROM (excluded.title,excluded.authors,excluded.abstract,excluded.license,excluded.boards,excluded.link,excluded.pdf,excluded.proof)
  OR coalesce(excluded.doi,records.doi) IS DISTINCT FROM records.doi
  OR coalesce(excluded.venue,records.venue) IS DISTINCT FROM records.venue`,
    [sent(papers), opened],
  )
  for (const { paper, doi } of papers) if (doi) await merge(db, doi, paper)
}
export type Thread = {
  site: string
  id: string
  paper: string
  points: number
  comments: number
  created: string
}
// Saves the threads found on another site, and how much attention that makes for each paper.
export async function heard(pool: Pool, all: Thread[]) {
  if (all.length)
    await piecemeal(all, (found) =>
      tx(pool, async (db) => {
        await db.query(
          `INSERT INTO mentions SELECT * FROM json_populate_recordset(NULL::mentions,$1)
 ON CONFLICT(site,id) DO UPDATE SET points=excluded.points,comments=excluded.comments`,
          [sent(found)],
        )
        await db.query(
          `UPDATE records r SET elsewhere=m.total,stir=greatest(r.stir,m.stir) FROM (${threads('paper=ANY($1)')}) m
 WHERE m.paper=r.paper AND r.elsewhere<>m.total`,
          [found.map((t) => t.paper)],
        )
      }),
    )
}
// Lets go of the papers older than so many days that nobody has voted for, commented on, or opened lately. Anyone who opens
// one gets it back, except for one from a lab, which is kept.
export async function forget(pool: Pool, days: number) {
  for (let size = 5000, gone: number | null = size; gone === size;)
    ({ rowCount: gone } = await pool.query(
      `DELETE FROM records WHERE paper IN (SELECT paper FROM records r WHERE created<now()-make_interval(days=>$1)
 AND elsewhere=0 AND link IS NULL AND coalesce(opened<now()-interval '30 days',true) AND NOT EXISTS(SELECT FROM entries WHERE paper=r.paper) LIMIT $2)`,
      [days, size],
    ))
}
// How many papers from elsewhere each board has. Counting takes a while, so a page reads the last count.
export const count = (db: DB) =>
  db.query(
    `UPDATE boards b SET records=n.total FROM (SELECT b.id,count(l.board) AS total FROM boards b
 LEFT JOIN (SELECT unnest(boards) AS board FROM records) l ON l.board=b.id GROUP BY b.id) n
 WHERE n.id=b.id AND b.records<>n.total`,
  )
// The record of a paper, by either of its names. When two say they are the same journal paper, neither of them is.
export const recorded = async (db: DB, name: string) =>
  (await first(
    db,
    `SELECT * FROM records WHERE paper=$1 OR doi=$1 AND (SELECT count(*) FROM records WHERE doi=$1)=1
 ORDER BY paper=$1 DESC LIMIT 1`,
    name,
  )) as Kept | undefined
export const mentioned = (db: DB, papers: string[]) =>
  rows<Omit<Thread, 'created'> & { created: Date }>(
    db,
    'SELECT * FROM mentions WHERE paper=ANY($1) ORDER BY points+comments DESC,id',
    papers,
  )

// The entry of a paper from elsewhere. The first vote or comment on the paper makes it.
export async function taken(db: DB, paper: string) {
  const { rows: made } = await db.query(
    'INSERT INTO entries(paper) VALUES($1) ON CONFLICT(paper) DO NOTHING RETURNING id',
    [paper],
  )
  if (!made.length)
    return (await required(db, 'SELECT id FROM entries WHERE paper=$1', paper)).id as number
  const [{ id }] = made
  await db.query(
    'INSERT INTO revisions(entry,rev,title,body) SELECT $1,1,title,abstract FROM records WHERE paper=$2',
    [id, paper],
  )
  await db.query(
    `INSERT INTO listings(entry,board,position)
 SELECT $1,n.id,n.at FROM records r,unnest(r.boards) WITH ORDINALITY AS n(id,at) WHERE paper=$2`,
    [id, paper],
  )
  return id as number
}
