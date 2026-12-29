import { check, integer, required, rows, type DB } from './db.ts'
import ranked from './queries/people.sql'

// The people whose papers and comments did best, over the last 30 days or since the start, on one board or on all of them.
const periods = { month: 30, all: 0 }
export async function ranking(
  db: DB,
  {
    period = 'month',
    board = 0,
    before = 0,
    uid = 0,
  }: { period?: string; board?: number; before?: unknown; uid?: number },
  size = 50,
) {
  check(Object.hasOwn(periods, period), 'Choose month or all.')
  const skip = integer(before || 0),
    found = await ranked.run(db, {
      days: periods[period as keyof typeof periods],
      board,
      uid,
      skip,
      size: size + 1,
    })
  return {
    people: found.slice(0, size).map((p, i) => ({ ...p, place: skip + i + 1 })),
    next: found.length > size ? skip + size : null,
  }
}
export type Ranked = Awaited<ReturnType<typeof ranking>>['people'][number]
// Someone's page: what they have done here, and who follows them.
export type Profile = {
  id: number
  handle: string
  name: string | null
  orcid: string | null
  moderator: boolean
  reputation: number
  papers: number
  comments: number
  followers: number
  following: boolean
}
export const profile = async (db: DB, handle: string, uid = 0) =>
  (await required(
    db,
    `SELECT id,handle,name,orcid,moderator,reputation,
 (SELECT count(*)::int FROM entries e WHERE e.id IN (SELECT works(m.id)) AND root IS NULL
  AND NOT EXISTS(SELECT FROM removals WHERE entry=e.id)) AS papers,
 (SELECT count(*)::int FROM entries e WHERE e.author=m.id AND root IS NOT NULL
  AND NOT EXISTS(SELECT FROM removals WHERE entry IN (e.id,e.root))) AS comments,
 (SELECT count(*)::int FROM follows WHERE followed=m.id) AS followers,
 EXISTS(SELECT FROM follows WHERE followed=m.id AND follower=$2) AS following
 FROM members m WHERE lower(handle)=lower($1)`,
    handle.replace(/^@/, ''),
    uid,
  )) as Profile
export async function followPerson(db: DB, uid: number, handle: string, state: unknown) {
  check(typeof state === 'boolean', 'Expected a boolean.')
  const person = await required(
    db,
    'SELECT id FROM members WHERE lower(handle)=lower($1)',
    handle.replace(/^@/, ''),
  )
  check(person.id !== uid, 'You cannot follow yourself.')
  await db.query(
    state
      ? 'INSERT INTO follows(follower,followed) VALUES($1,$2) ON CONFLICT DO NOTHING'
      : 'DELETE FROM follows WHERE follower=$1 AND followed=$2',
    [uid, person.id],
  )
  const { followers } = await required(
    db,
    'SELECT count(*)::int AS followers FROM follows WHERE followed=$1',
    person.id,
  )
  return { following: state, followers: followers as number }
}
export const followed = (db: DB, uid: number) =>
  rows<{ handle: string; name: string | null; reputation: number }>(
    db,
    `SELECT m.handle,m.name,m.reputation FROM follows f JOIN members m ON m.id=f.followed WHERE f.follower=$1
 ORDER BY m.reputation DESC,lower(m.handle)`,
    uid,
  )
