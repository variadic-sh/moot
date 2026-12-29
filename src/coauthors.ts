import type { Hono } from 'hono'
import type { Pool } from 'pg'
import { member } from './accounts.ts'
import { check, clean, first, integer, rows, tx, type DB } from './db.ts'
import { activity, award, paperEntry, settleCitations, vote, vouch, type Member } from './entries.ts'
import { fields } from './forum.ts'
import { often } from './limits.ts'
import type { Env } from './views.ts'

// Everyone a paper's first publisher has invited, whether or not they have answered.
export const coauthors = (db: DB, entry: number) =>
  rows(
    db,
    `SELECT m.id,m.handle,m.name,m.orcid,c.joined,c.declined FROM coauthors c JOIN members m ON m.id=c.member
 WHERE c.entry=$1 ORDER BY c.invited,m.id`,
    entry,
  )

export async function invite(pool: Pool, user: Member, paper: string, handle: string) {
  await often(pool, user, 'invitation')
  await tx(pool, async (db) => {
    const post = await paperEntry(db, paper)
    check(post.author === user.id, 'Only the account that first published this can invite.', 403)
    const them = await first(
      db,
      'SELECT id,handle FROM members WHERE lower(handle)=lower($1) AND auth_id IS NOT NULL',
      handle.replace(/^@/, ''),
    )
    check(them, `Nobody here has the handle ${handle}.`)
    check(them.id !== user.id, 'You are an author of this already.')
    await db.query('SELECT FROM entries WHERE id=$1 FOR NO KEY UPDATE', [post.id])
    const invited = await coauthors(db, post.id)
    const old = invited.find((p) => p.id === them.id)
    check(!old?.declined, `@${them.handle} declined.`, 409)
    check(!old, `You invited @${them.handle} already.`, 409)
    check(invited.length < 100, 'A paper can have 100 co-authors.')
    await db.query('INSERT INTO coauthors(entry,member) VALUES($1,$2)', [post.id, them.id])
    await activity(db, post.id, post.rev, user, 'invitation', { to: them.id })
  })
}
export async function answer(pool: Pool, user: Member, paper: string, yes: boolean, name: unknown) {
  const post = await paperEntry(pool, paper, user.id)
  const pending = 'entry=$1 AND member=$2 AND joined IS NULL AND declined IS NULL'
  check(
    await first(pool, `SELECT FROM coauthors WHERE ${pending}`, post.id, user.id),
    'This invitation is no longer open.',
    409,
  )
  if (yes) {
    if (!user.name)
      await pool.query('UPDATE members SET name=$1 WHERE id=$2', [clean(name, 120), user.id])
    // Nobody votes or vouches for their own work. Once a moderator has decided, it all stays as it was.
    if (!post.result) {
      if (post.vote) await vote(pool, user, post.id, 0)
      if (post.vouched) await vouch(pool, user, post.id, post.rev, 0)
    }
  }
  await tx(pool, async (db) => {
    const { rowCount } = await db.query(
      `UPDATE coauthors SET ${yes ? 'joined' : 'declined'}=now() WHERE ${pending}`,
      [post.id, user.id],
    )
    if (!yes || !rowCount) return
    const event = await activity(db, post.id, post.rev, user, 'joined')
    // Co-authors earn nothing by citing each other in it.
    await award(db, event, await settleCitations(db, post.id))
  })
}
export async function part(pool: Pool, user: Member, paper: string, who: number) {
  const post = await paperEntry(pool, paper)
  check(post.author === user.id || who === user.id, 'Not the author.', 403)
  await pool.query('DELETE FROM coauthors WHERE entry=$1 AND member=$2 AND declined IS NULL', [
    post.id,
    who,
  ])
}

export function authorship(app: Hono<Env>, pool: Pool) {
  const at = '/papers/:pid{[a-f0-9]{16}}/authors'
  app.post(at, async (c) => {
    const user = member(c),
      pid = c.req.param('pid')
    await invite(pool, user, pid, clean((await fields(c)).handle, 41))
    return c.redirect('/papers/' + pid + '#authors', 303)
  })
  app.post(at + '/answer', async (c) => {
    const user = member(c),
      data = await fields(c)
    check(data.answer === 'yes' || data.answer === 'no', 'Accept or decline.')
    await answer(pool, user, c.req.param('pid')!, data.answer === 'yes', data.name)
    return c.redirect(data.answer === 'yes' ? '/papers/' + c.req.param('pid') : '/inbox', 303)
  })
  app.post(at + '/remove', async (c) => {
    await part(pool, member(c), c.req.param('pid')!, integer((await fields(c)).member))
    return c.redirect('/papers/' + c.req.param('pid') + '#authors', 303)
  })
}
