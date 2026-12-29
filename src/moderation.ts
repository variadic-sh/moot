import type { Hono } from 'hono'
import type { Pool, PoolClient } from 'pg'
import { member } from './accounts.ts'
import { check, clean, first, integer, required, rows, tx, type DB } from './db.ts'
import {
  activity,
  award,
  entry,
  reasons,
  settle,
  settleCitations,
  type Fields,
  type Member,
} from './entries.ts'
import { fields } from './forum.ts'
import { often } from './limits.ts'
import { mail, mailing } from './mail.ts'
import { at, called, outside } from './names.ts'
import { forget, type Manifest } from './paper.ts'
import { recorded, taken } from './records.ts'
import { view, type Ctx, type Env } from './views.ts'

type Reason = keyof typeof reasons
const reasoned = (value: unknown) => {
  check(typeof value === 'string' && Object.hasOwn(reasons, value), 'Choose a reason.')
  return value as Reason
}
const site = () => new URL(process.env.BETTER_AUTH_URL!).origin

// What something earned goes when it does, along with what citing it or being cited by it did, and comes back with it.
const earnings = async (db: PoolClient, id: number) => [
  ...(await settle(db, id)),
  ...(await settleCitations(db, id)),
]

// Takes something out of every page at once. What it said is erased later, or now when it must not be kept.
export async function remove(
  pool: Pool,
  by: Member,
  id: number,
  input: {
    reason: Reason | 'author'
    note?: string
    strike?: 'none' | 'strike' | 'severe'
    now?: boolean
  },
) {
  const { reason, note = '', strike = 'none', now = false } = input
  const post = await tx(pool, async (db) => {
    const post = await required(db, 'SELECT * FROM entries WHERE id=$1 FOR NO KEY UPDATE', id)
    check(
      reason === 'author' ? post.author === by.id && post.root : by.moderator && !by.agent,
      reason === 'author' ? 'You can delete your own comments.' : 'Moderator required.',
      403,
    )
    const made = await db.query(
      `INSERT INTO removals(entry,moderator,reason,note,due) VALUES($1,$2,$3,$4,now()+make_interval(days=>$5))
 ON CONFLICT DO NOTHING`,
      [id, reason === 'author' ? null : by.id, reason, note, now ? 0 : 30],
    )
    check(made.rowCount, 'This is removed already.', 409)
    if (post.root)
      await db.query('UPDATE entries SET replies=replies-1,talk=talk-$2 WHERE id=$1', [
        post.root,
        post.talk,
      ])
    const event = await activity(db, id, post.rev, by, 'removal', { reason })
    await award(db, event, await earnings(db, id))
    check(strike === 'none' || post.author, 'Nobody here published this paper.')
    await db.query('UPDATE reports SET closed=now() WHERE entry=$1 AND closed IS NULL', [id])
    if (strike !== 'none')
      await db.query(
        'INSERT INTO strikes(account,entry,moderator,reason,note,severe) VALUES($1,$2,$3,$4,$5,$6)',
        [post.author, id, by.id, reason, note, strike === 'severe'],
      )
    if (now) await erase(db, id)
    return post
  })
  if (reason !== 'author' && mailing()) {
    const to = await first(
      pool,
      'SELECT u.email FROM "user" u JOIN members m ON m.auth_id=u.id WHERE m.id=$1',
      post.author,
    )
    const what = post.root ? 'comment' : 'paper'
    if (to)
      await mail({
        to: to.email,
        subject: `A moderator removed your ${what}`,
        about:
          `A moderator removed a ${what} of yours from OpenKen. Reason: ${reasons[reason].toLowerCase()}.${note && ' ' + note}` +
          (strike === 'none' ? '' : ' You can appeal within 30 days.'),
        label: 'See the details',
        link: site() + '/settings#strikes',
        ignore: '',
      }).catch((e) => console.error('Mail', e.message))
  }
}
// Erases what an entry said, in every revision of it, and the files nothing else uses.
export async function erase(db: PoolClient, id: number) {
  await db.query("SELECT set_config('openken.erasing','on',true)")
  const post = await required(db, 'SELECT root,paper,evidence FROM entries WHERE id=$1', id)
  const editions = post.paper
    ? await rows<{ id: number; manifest: string; digest: string }>(
        db,
        'SELECT id,manifest,digest FROM editions WHERE paper=$1',
        post.paper,
      )
    : []
  const ids = editions.map((e) => e.id)
  const files = editions.flatMap((e) =>
    ((JSON.parse(e.manifest) as Partial<Manifest>).files ?? []).map((f) => f.sha256),
  )
  if (post.evidence) files.push(post.evidence.sha256)
  await db.query("UPDATE revisions SET title='',body='' WHERE entry=$1", [id])
  await db.query('UPDATE entries SET quote=NULL,start=NULL,stop=NULL,evidence=NULL WHERE id=$1', [id])
  await db.query("UPDATE editions SET manifest='{}',body='' WHERE id=ANY($1)", [ids])
  await db.query('DELETE FROM withdrawals WHERE entry=$1', [id])
  for (const table of ['plots', 'citations'])
    await db.query(`DELETE FROM ${table} WHERE edition=ANY($1)`, [ids])
  // A comment under an erased paper may quote it.
  if (post.paper)
    await db.query(
      'UPDATE entries SET quote=NULL,start=NULL,stop=NULL WHERE root=$1 AND quote IS NOT NULL',
      [id],
    )
  await db.query('UPDATE removals SET erased=now() WHERE entry=$1', [id])
  // One from elsewhere is not read again after this.
  if (post.paper) await db.query('DELETE FROM records WHERE paper=$1', [post.paper])
  await forget(
    db,
    files,
    editions.map((e) => e.digest),
  )
  await db.query("SELECT set_config('openken.erasing','off',true)")
}
// Puts back what was removed by mistake, while there is still something to put back.
async function restore(db: PoolClient, by: Member, id: number) {
  const post = await required(db, 'SELECT rev,root,talk FROM entries WHERE id=$1 FOR NO KEY UPDATE', id)
  const { rowCount } = await db.query('DELETE FROM removals WHERE entry=$1 AND erased IS NULL', [id])
  if (!rowCount) return false
  if (post.root)
    await db.query('UPDATE entries SET replies=replies+1,talk=talk+$2 WHERE id=$1', [
      post.root,
      post.talk,
    ])
  const event = await activity(db, id, post.rev, by, 'removal', { reason: null })
  await award(db, event, await earnings(db, id))
  return true
}
export async function report(db: DB, user: Member, id: number, input: Fields) {
  const post = await entry(db, id, user.id)
  check(!post.mine, 'This is yours. You can edit or delete it instead.')
  await db.query(
    `INSERT INTO reports(entry,reporter,reason,detail) VALUES($1,$2,$3,$4)
 ON CONFLICT(entry,reporter) WHERE closed IS NULL DO UPDATE SET reason=excluded.reason,detail=excluded.detail`,
    [id, user.id, reasoned(input.reason), clean(input.detail || '', 1000, true)],
  )
}
export async function decide(pool: Pool, user: Member, id: number, input: Fields) {
  check(user.moderator && !user.agent, 'Moderator required.', 403)
  const lift = input.decision === 'lift',
    answer = clean(input.answer, 1000)
  return tx(pool, async (db) => {
    const strike = await required(db, 'SELECT * FROM strikes WHERE id=$1 FOR UPDATE', id)
    check(!strike.lifted && !strike.answer, 'This has been decided.', 409)
    // Someone else decides an appeal, when there is someone else.
    check(
      strike.moderator !== user.id ||
        !(await first(
          db,
          'SELECT FROM members WHERE moderator AND id<>$1 AND id<>$2',
          user.id,
          strike.account,
        )),
      'Another moderator has to decide this one.',
      403,
    )
    await db.query('UPDATE strikes SET answer=$2,lifted=CASE WHEN $3 THEN now() END WHERE id=$1', [
      id,
      answer,
      lift,
    ])
    return lift && restore(db, user, strike.entry)
  })
}
// The strikes that count against someone, newest first, and until when they may not post.
export async function standing(db: DB, id: number) {
  const strikes = await rows(
    db,
    `SELECT s.*,e.root,e.paper,s.created+interval '90 days' AS ends,x.erased FROM strikes s
 JOIN entries e ON e.id=s.entry LEFT JOIN removals x ON x.entry=e.id
 WHERE s.account=$1 AND (severe AND lifted IS NULL OR s.created>now()-interval '90 days') ORDER BY s.id DESC`,
    id,
  )
  return strikes.map((s) => ({ ...s, why: reasons[s.reason as Reason].toLowerCase() }))
}

export function moderation(app: Hono<Env>, pool: Pool) {
  const paper = '/papers/:pid{[a-f0-9]{16}}',
    elsewhere = `/papers/:name{${outside}}`,
    comment = '/comments/:id{[0-9]+}'
  // The paper or comment an address names.
  const named = async (c: Ctx) =>
    c.req.param('name')
      ? tx(pool, async (db) => {
          const record = await recorded(db, called(c.req.param('name')!) ?? '')
          check(record, 'Nothing is at this address.', 404)
          return taken(db, record.paper)
        })
      : c.req.param('pid')
        ? ((await required(pool, 'SELECT id FROM entries WHERE paper=$1', c.req.param('pid')))
            .id as number)
        : integer(c.req.param('id'))
  const moderator = (c: Ctx) => {
    const user = member(c)
    check(user.moderator, 'Nothing is at this address.', 404)
    return user
  }
  app.on('GET', [paper + '/report', comment + '/report'], async (c) => {
    member(c)
    return view(
      c,
      'report',
      c.req.query('sent') ? { done: true } : { post: await entry(pool, await named(c)) },
    )
  })
  app.on('POST', [paper + '/report', comment + '/report'], async (c) => {
    const user = member(c)
    await often(pool, user, 'report')
    await report(pool, user, await named(c), await fields(c))
    return c.redirect(c.req.path + '?sent=1', 303)
  })
  app.on('POST', [paper + '/remove', elsewhere + '/remove', comment + '/remove'], async (c) => {
    const data = await fields(c),
      strike = data.strike ?? 'none'
    check(
      strike === 'none' || strike === 'strike' || strike === 'severe',
      'Choose whether it is a strike.',
    )
    await remove(pool, moderator(c), await named(c), {
      reason: reasoned(data.reason),
      note: clean(data.note || '', 1000, true),
      strike,
      now: data.now === '1',
    })
    return c.redirect('/reports', 303)
  })
  app.post(comment + '/delete', async (c) => {
    const id = await named(c),
      post = await entry(pool, id)
    await remove(pool, member(c), id, { reason: 'author' })
    return c.redirect(at(post.paper!) + '#discussion', 303)
  })
  app.get('/reports', async (c) => {
    moderator(c)
    const reported = await rows(
      pool,
      `SELECT f.*,r.reports FROM (SELECT entry,jsonb_agg(jsonb_build_object('reason',r.reason,'detail',r.detail,
  'handle',m.handle,'created',r.created) ORDER BY r.id) AS reports,min(r.id) AS first
  FROM reports r JOIN members m ON m.id=r.reporter WHERE closed IS NULL GROUP BY entry) r
 JOIN feed f ON f.id=r.entry WHERE f.hidden IS NULL ORDER BY r.first LIMIT 100`,
    )
    // An appeal is about something no other page shows any more.
    const appeals = await rows(
      pool,
      `SELECT s.*,m.handle,o.handle AS by,e.root,e.paper,v.title,v.body,x.erased FROM strikes s
 JOIN members m ON m.id=s.account JOIN members o ON o.id=s.moderator JOIN entries e ON e.id=s.entry
 JOIN revisions v ON v.entry=e.id AND v.rev=e.rev LEFT JOIN removals x ON x.entry=e.id
 WHERE appeal IS NOT NULL AND answer IS NULL AND lifted IS NULL ORDER BY s.id LIMIT 100`,
    )
    return view(c, 'reports', { reported, appeals })
  })
  app.on('POST', [paper + '/dismiss', comment + '/dismiss'], async (c) => {
    moderator(c)
    await pool.query('UPDATE reports SET closed=now() WHERE entry=$1 AND closed IS NULL', [
      await named(c),
    ])
    return c.redirect('/reports', 303)
  })
  app.post('/strikes/:id{[0-9]+}/appeal', async (c) => {
    const { rowCount } = await pool.query(
      `UPDATE strikes SET appeal=$3 WHERE id=$1 AND account=$2 AND appeal IS NULL AND lifted IS NULL
 AND created>now()-interval '30 days'`,
      [integer(c.req.param('id')), member(c).id, clean((await fields(c)).appeal, 2000)],
    )
    check(rowCount, 'This cannot be appealed any more.', 409)
    return c.redirect('/settings#strikes', 303)
  })
  app.post('/strikes/:id{[0-9]+}/decide', async (c) => {
    await decide(pool, moderator(c), integer(c.req.param('id')), await fields(c))
    return c.redirect('/reports', 303)
  })
}
