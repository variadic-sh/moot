import type { Pool } from 'pg'
import { check, clean, first, required, rows, tx, type DB } from './db.ts'
import proposal from './queries/proposal.sql'
import approve from './queries/approve.sql'
import listBoards from './queries/boards.sql'

// The order they are listed in. Every board belongs to one.
export const disciplines = [
  'Mathematics',
  'Computer science',
  'Physics',
  'Space and Earth',
  'Chemistry',
  'Biology',
  'Medicine',
  'Engineering',
  'Social science',
  'Humanities',
  'Other',
]
export const boards = (db: DB, uid = 0) => listBoards.run(db, { uid })
export type Board = Awaited<ReturnType<typeof boards>>[number]
export function grouped(all: Board[]) {
  return disciplines
    .map((field) => ({ field, boards: all.filter((b) => b.opened && b.field === field) }))
    .filter((g) => g.boards.length)
}
// What a board is called in an address. People give its name, or this.
export const slug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
// The boards named, by slug or by name, each once and in the order given.
export async function opened(db: DB, values: unknown) {
  check(Array.isArray(values) && values.length <= 5, 'Choose up to five boards.')
  const wanted = [...new Set(values.map((v) => slug(clean(v, 70))))]
  const found = await rows<{ slug: string; name: string }>(
    db,
    'SELECT slug,name FROM boards WHERE slug=ANY($1) AND opened IS NOT NULL ORDER BY array_position($1,slug)',
    wanted,
  )
  const missing = wanted.find((s) => !found.some((b) => b.slug === s))
  check(!missing, 'There is no board called ' + missing + '. See /boards for the list.')
  return found.map((b) => b.name)
}
// What a list is for: one board, or the boards and the people someone follows. Without either it is for everything.
export type Scope = { boards: number[]; papers: string[] } | null
export async function chosen(db: DB, board?: string, follower = 0): Promise<Scope> {
  if (!board && !follower) return null
  const at = slug(board ?? '')
  const found = await rows<{ id: number }>(
    db,
    `SELECT id FROM boards b WHERE opened IS NOT NULL AND ($1='' OR slug=$1)
 AND ($2=0 OR EXISTS(SELECT FROM subscriptions WHERE board=b.id AND account=$2))`,
    at,
    follower,
  )
  check(
    found.length || !board || follower,
    'There is no board called ' + board + '. See /boards for the list.',
    404,
  )
  // Someone who asks for one board that they follow gets that board, and not the people too.
  const papers =
    follower && !board
      ? await rows<{ paper: string }>(
          db,
          `SELECT DISTINCT e.paper FROM follows f CROSS JOIN works(f.followed) AS w(id) JOIN entries e USING(id)
 WHERE f.follower=$1 AND e.root IS NULL`,
          follower,
        )
      : []
  return { boards: found.map((b) => b.id), papers: papers.map((p) => p.paper) }
}
export async function suggest(db: DB, uid: number, body: Record<string, unknown>) {
  const name = clean(body.name, 50).replace(/\s+/g, ' '),
    field = clean(body.field, 40)
  check(
    /^[A-Z][A-Za-z0-9 &'()/-]*$/.test(name),
    'Name a field of research in plain words, starting with a capital.',
  )
  check(disciplines.includes(field), 'Choose a discipline.')
  const board = await first(
    db,
    `INSERT INTO boards(name,slug,field,reason,proposer) VALUES($1,$2,$3,$4,$5)
 ON CONFLICT DO NOTHING RETURNING id`,
    name,
    slug(name),
    field,
    clean(body.reason, 400),
    uid,
  )
  check(board, 'That board exists or has been suggested.', 409)
  return board.id as number
}
// Three more for than against opens a board. A moderator can open one alone.
export async function ballot(
  pool: Pool,
  id: number,
  user: { id: number; moderator: boolean },
  value: number,
) {
  check([-1, 0, 1].includes(value), 'Invalid ballot.')
  return tx(pool, async (db) => {
    const board = await proposal.run(db, { id })
    check(board, 'Unknown suggestion.', 404)
    check(!board.opened, 'This board is open.', 409)
    check(board.proposer !== user.id || user.moderator, 'Someone else has to back your suggestion.', 403)
    if (value === 0) await db.query('DELETE FROM ballots WHERE board=$1 AND account=$2', [id, user.id])
    else {
      const { reputation } = await required(db, 'SELECT reputation FROM members WHERE id=$1', user.id)
      check(reputation > 0 || user.moderator, 'You need some reputation first.', 403)
      await db.query(
        'INSERT INTO ballots(board,account,value) VALUES($1,$2,$3) ON CONFLICT(board,account) DO UPDATE SET value=excluded.value',
        [id, user.id, value],
      )
    }
    return { opened: !!(await approve.run(db, { id, now: user.moderator && value > 0 })) }
  })
}
export async function follow(db: DB, uid: number, slug: unknown, state: unknown) {
  check(typeof state === 'boolean', 'Expected a boolean.')
  const board = await required(
    db,
    'SELECT id FROM boards WHERE slug=$1 AND opened IS NOT NULL',
    clean(slug, 70),
  )
  await db.query(
    state
      ? 'INSERT INTO subscriptions(account,board) VALUES($1,$2) ON CONFLICT DO NOTHING'
      : 'DELETE FROM subscriptions WHERE account=$1 AND board=$2',
    [uid, board.id],
  )
  return { following: state }
}
// Takes a suggestion off the list. Its name can be suggested again.
export async function decline(pool: Pool, user: { id: number; moderator: boolean }, id: number) {
  await tx(pool, async (db) => {
    const board = await proposal.run(db, { id })
    check(board && !board.opened, 'Unknown suggestion.', 404)
    check(user.moderator || board.proposer === user.id, 'Moderator required.', 403)
    await db.query('DELETE FROM ballots WHERE board=$1', [id])
    await db.query('DELETE FROM boards WHERE id=$1', [id])
  })
}
