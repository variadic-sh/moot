import type { Pool, PoolClient } from 'pg'
import { first, required, check, integer, clean, tx, hash, type DB } from './db.ts'
import { established } from './limits.ts'
import { interest, judgement } from './reputation.ts'
import feedQuery from './queries/feed.sql'
import searchQuery from './queries/search.sql'
import inboxQuery from './queries/inbox.sql'
import getEntry from './queries/entry.sql'
import thread from './queries/comments.sql'

// Why something can be reported or removed. The key is what the database keeps.
export const reasons = {
  spam: 'Spam or advertising',
  abuse: 'Harassment or hate',
  private: 'Someone’s private information',
  copyright: 'Copyright',
  illegal: 'Illegal content',
  other: 'Something else',
}
// What a removed thing's address says.
export const gone = (reason: string, when: Date | string) =>
  reason === 'author'
    ? 'Its author deleted this.'
    : `A moderator removed this on ${new Date(when).toISOString().slice(0, 10)}.` +
      (reason === 'other' ? '' : ` Reason: ${reasons[reason as keyof typeof reasons].toLowerCase()}.`)
// Refuses what a removed thing's address is asked for.
export function here(reason: string | null | undefined, when: Date | string | null | undefined) {
  if (when) check(false, gone(reason ?? 'other', when), 410)
}

export type Member = {
  id: number
  handle: string
  name: string | null
  reputation: number
  moderator: boolean
  orcid?: string | null
  agent?: string | null
}
export type Fields = Record<string, unknown>
// An entry is a paper or a comment on one. A paper has no root, and its revisions are its editions.
export async function entry(db: DB, id: number, uid = 0) {
  const post = await getEntry.run(db, { id, uid })
  check(post, 'Nothing is at this address.', 404)
  here(post.removed, post.hidden)
  return post
}
// Whether someone is behind a paper or a comment: its author, or a co-author who joined.
export const wrote = async (db: DB, id: number, person: number) =>
  Boolean((await required(db, 'SELECT wrote($1,$2) AS yes', id, person)).yes)
export async function paperEntry(db: DB, paper: string, uid = 0) {
  return entry(db, (await required(db, 'SELECT id FROM entries WHERE paper=$1', paper)).id, uid)
}
export async function feed(
  db: DB,
  params: { board?: string; q?: string; sort?: string; before?: string; following?: string },
  uid = 0,
  author = 0,
  size = 25,
  papers = false,
) {
  const top = params.sort === 'top',
    q = clean(params.q || '', 200, true)
  // A search is in the order of its best matches, so its next page starts after so many of them.
  if (q && !author) {
    const skip = integer(params.before || 0)
    check(skip <= 1000, 'Narrow the search to see more.')
    const items = await searchQuery.run(db, {
      q,
      uid,
      board: params.board ?? '',
      following: params.following === '1',
      sort: params.sort ?? '',
      skip,
      size: size + 1,
    })
    return { items: items.slice(0, size), next: items.length > size ? String(skip + size) : null }
  }
  // The last entry seen, with its points when they set the order.
  const [, points = '0', last] = /^(?:(-?\d{1,9})\.)?(\d{1,10})$/.exec(params.before || '0') ?? []
  check(last, 'Unknown page.')
  const items = await feedQuery.run(db, {
    uid,
    author,
    board: params.board ?? '',
    top,
    cursorId: integer(last),
    cursorScore: top ? Number(points) : 0,
    following: params.following === '1',
    papers,
    size: size + 1,
  })
  const page = items.slice(0, size),
    end = page.at(-1)!
  return { items: page, next: items.length > size ? (top ? end.points + '.' : '') + end.id : null }
}
// What others did about someone's papers and comments, newest first.
export async function inbox(db: DB, uid: number, seen = 0, before = 0) {
  const list = await inboxQuery.run(db, { uid, seen, before, size: 51 })
  return { items: list.slice(0, 50), next: list.length > 50 ? list[49].id : null }
}
// A page is a hundred comments made on the paper itself, each followed by every answer under it.
export async function comments(db: DB, root: number, after = 0, uid = 0) {
  const list = await thread.run(db, { root, after, uid, size: 101 })
  const tops = [...new Set(list.map((c) => c.top))],
    next = tops.length > 100 ? tops[99] : null
  // A removed comment keeps its place only while something under it is left.
  const kept = new Set<number | null>()
  for (const c of list.toReversed()) if (!c.removed || kept.has(c.id)) kept.add(c.id).add(c.parent)
  return { comments: list.filter((c) => kept.has(c.id) && !(next && c.top! > next)), next }
}
// Where a comment is on its paper's page, on the page of comments that has it.
export async function place(db: DB, id: number) {
  const row = await required(
    db,
    `WITH RECURSIVE up AS (SELECT id,parent,root FROM entries WHERE id=$1
  UNION ALL SELECT e.id,e.parent,e.root FROM entries e JOIN up ON e.id=up.parent)
 SELECT v.paper,v.number,(SELECT count(*)::int FROM entries e WHERE e.parent=t.root AND e.id<t.id) AS before,
  (SELECT e.id FROM entries e WHERE e.parent=t.root AND e.id<t.id ORDER BY id DESC LIMIT 1) AS previous
 FROM up t JOIN entries p ON p.id=t.root JOIN editions v ON v.id=p.edition WHERE t.parent=t.root`,
    id,
  )
  return `/papers/${row.paper}/v${row.number}${row.before >= 100 ? '?after=' + row.previous : ''}#c${id}`
}

// Allocate cursor IDs at the transaction tail in commit order. A plain sequence
// could make a late commit invisible to a client that already advanced past it.
export async function activity(
  db: PoolClient,
  id: number,
  rev: number,
  user: Member,
  kind:
    | 'paper'
    | 'comment'
    | 'edit'
    | 'vote'
    | 'vouch'
    | 'review'
    | 'removal'
    | 'withdrawal'
    | 'invitation'
    | 'joined',
  data: Fields = {},
) {
  await db.query('SELECT pg_advisory_xact_lock(74123)')
  return (
    await required(
      db,
      `INSERT INTO activity(entry,rev,actor,agent,kind,data)
 VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,
      id,
      rev,
      user.id,
      user.agent,
      kind,
      data,
    )
  ).id as number
}
export const award = (db: PoolClient, event: number, account: number, delta: number) =>
  db.query('INSERT INTO reputation_log(event,account,delta) VALUES($1,$2,$3)', [event, account, delta])
export async function insertEntry(
  db: PoolClient,
  user: Member,
  content: {
    edition: number
    title: string
    body: string
    paper?: string
    root?: number
    parent?: number
    kind?: string
    start?: number | null
    stop?: number | null
    quote?: string | null
    evidence?: object | null
  },
) {
  const { edition, title, body, paper, root, parent, kind, start, stop, quote, evidence } = content
  const { id } = await required(
    db,
    `INSERT INTO entries(author,agent,edition,paper,root,parent,kind,start,stop,quote,evidence)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
    ...[user.id, user.agent, edition, paper, root, parent, kind, start, stop, quote, evidence],
  )
  if (root) await db.query('UPDATE entries SET replies=replies+1 WHERE id=$1', [root])
  await db.query('INSERT INTO revisions(entry,rev,title,body) VALUES($1,1,$2,$3)', [id, title, body])
  await activity(db, id, 1, user, paper ? 'paper' : 'comment')
  return id as number
}
// A new revision keeps its votes. A vouch is for the exact words that were checked, so it stays behind.
export async function revise(
  db: PoolClient,
  user: Member,
  post: { id: number; rev: number },
  content: { title: string; body: string; edition?: number },
) {
  const rev = post.rev + 1
  await db.query(
    'UPDATE entries SET rev=$2,backers=0,agent=$3,edition=coalesce($4,edition) WHERE id=$1',
    [post.id, rev, user.agent, content.edition],
  )
  await db.query('INSERT INTO revisions(entry,rev,title,body) VALUES($1,$2,$3,$4)', [
    post.id,
    rev,
    content.title,
    content.body,
  ])
  await db.query(
    'INSERT INTO reactions(entry,rev,actor,vote,counts) SELECT entry,$2,actor,vote,counts FROM reactions WHERE entry=$1 AND rev=$3 AND vote<>0',
    [post.id, rev, post.rev],
  )
  await activity(db, post.id, rev, user, content.edition ? 'paper' : 'edit')
}
export async function list(db: PoolClient, id: number, boards: string[]) {
  await db.query('DELETE FROM listings WHERE entry=$1', [id])
  await db.query(
    `INSERT INTO listings(entry,board,position) SELECT $1,b.id,x.at
 FROM unnest($2::text[]) WITH ORDINALITY AS x(name,at) JOIN boards b USING(name) WHERE b.opened IS NOT NULL`,
    [id, boards],
  )
}
// A request sent again with its key finds the entry the first one made.
export async function once(
  db: PoolClient,
  user: Member,
  key: unknown,
  request: unknown,
  make: () => Promise<number>,
) {
  if (!key) return make()
  const nonce = clean(key, 160),
    payload = hash(JSON.stringify(request))
  await db.query('SELECT pg_advisory_xact_lock($1,hashtext($2))', [user.id, nonce])
  const old = await first(db, 'SELECT * FROM receipts WHERE actor=$1 AND nonce=$2', user.id, nonce)
  if (old) {
    check(old.payload === payload, 'Key already used for a different request.', 409)
    return Number(old.entry)
  }
  const id = await make()
  await db.query('INSERT INTO receipts(actor,nonce,payload,entry) VALUES($1,$2,$3,$4)', [
    user.id,
    nonce,
    payload,
    id,
  ])
  return id
}
async function open(db: PoolClient, id: number) {
  const post = await required(db, 'SELECT * FROM entries WHERE id=$1 FOR UPDATE', id)
  const removed = await first(
    db,
    'SELECT reason,created FROM removals WHERE entry=$1 OR entry=$2 LIMIT 1',
    ...[id, post.root],
  )
  here(removed?.reason, removed?.created)
  check(
    !(await first(db, 'SELECT FROM decisions WHERE entry=$1 AND rev=$2 AND result<>0', id, post.rev)),
    'A moderator has decided on this already.',
    409,
  )
  return post
}
export async function edit(pool: Pool, user: Member, id: number, fields: Fields) {
  await tx(pool, async (db) => {
    const post = await open(db, id)
    check(post.author === user.id && post.root, 'You can edit your own comments.', 403)
    check(post.rev === integer(fields.rev), 'This comment changed. Reload to see it.', 409)
    await revise(db, user, post as { id: number; rev: number }, {
      title: '',
      body: clean(fields.body, 10000),
    })
  })
}
// A vote always moves its paper or comment. It earns the author reputation when the voter has some standing here, and is
// not doing it for the same author over and over.
async function weighs(db: PoolClient, user: Member, post: Fields) {
  const { reputation, orcid, moderator } = await required(
    db,
    'SELECT reputation,orcid,moderator FROM members WHERE id=$1',
    user.id,
  )
  if (!established({ id: user.id, reputation, orcid, moderator })) return false
  const { count } = await required(
    db,
    `SELECT count(DISTINCT e.id)::int FROM reactions r JOIN entries e ON e.id=r.entry AND e.rev=r.rev
 WHERE r.actor=$1 AND e.author=$2 AND r.counts AND r.vote<>0 AND e.id<>$3`,
    ...[user.id, post.author, post.id],
  )
  return count < 5
}
async function react(
  pool: Pool,
  user: Member,
  id: number,
  kind: 'vote' | 'vouch',
  value: unknown,
  rev?: number,
) {
  check(
    typeof value === 'number' && (kind === 'vote' ? [-1, 0, 1] : [0, 1]).includes(value),
    'Invalid vote.',
  )
  return tx(pool, async (db) => {
    const post = await open(db, id)
    check(rev === undefined || rev === post.rev, 'There is a newer edition.', 409)
    check(!(await wrote(db, id, user.id)), 'You cannot vote for your own work.', 403)
    check(kind === 'vote' || post.paper, 'Only a paper can be vouched for.')
    const old = await first(
      db,
      'SELECT * FROM reactions WHERE entry=$1 AND rev=$2 AND actor=$3',
      ...[id, post.rev, user.id],
    )
    const delta = value - (old?.[kind] ?? 0)
    if (delta) {
      const counts = kind === 'vote' && value ? await weighs(db, user, post) : (old?.counts ?? false)
      await db.query(
        `INSERT INTO reactions(entry,rev,actor,${kind},counts) VALUES($1,$2,$3,$4,$5)
     ON CONFLICT(entry,rev,actor) DO UPDATE SET ${kind}=excluded.${kind},counts=excluded.counts`,
        [id, post.rev, user.id, value, counts],
      )
      const field = kind === 'vote' ? 'points' : 'backers'
      const earned = kind === 'vote' ? (counts ? value : 0) - (old?.counts ? old.vote : 0) : 0
      await db.query(`UPDATE entries SET ${field}=${field}+$1,credit=credit+$3 WHERE id=$2`, [
        delta,
        id,
        earned,
      ])
      const event = await activity(db, id, post.rev, user, kind, { value })
      const credit = interest(post.credit + earned) - interest(post.credit)
      if (credit) await award(db, event, post.author, credit)
    }
    const { points, vote, backers, vouched } = await entry(db, id, user.id)
    return { id, points, vote, backers, vouched }
  })
}
export const vote = (pool: Pool, user: Member, id: number, value: unknown) =>
  react(pool, user, id, 'vote', value)
export const vouch = (pool: Pool, user: Member, id: number, edition: number, value: unknown) =>
  react(pool, user, id, 'vouch', value, edition)

export async function review(pool: Pool, user: Member, id: number, rev: number, fields: Fields) {
  check(user.moderator && !user.agent, 'Moderator required.', 403)
  const reason = clean(fields.reason, 1200)
  const result = { supported: 1, overturned: -1, open: 0 }[String(fields.result)] as
    1 | -1 | 0 | undefined
  check(result !== undefined, 'Invalid decision.')
  await tx(pool, async (db) => {
    const post = await required(db, 'SELECT * FROM entries WHERE id=$1 FOR UPDATE', id)
    check(rev > 0 && rev <= post.rev, 'Wrong revision.', 409)
    check(
      !(await wrote(db, id, user.id)) &&
        !(await first(
          db,
          'SELECT FROM reactions WHERE entry=$1 AND rev=$2 AND actor=$3 AND (vote<>0 OR vouch<>0)',
          ...[id, rev, user.id],
        )),
      'A review needs someone who took no part.',
      403,
    )
    const previous = await first(db, 'SELECT * FROM decisions WHERE entry=$1 AND rev=$2', id, rev)
    check(Boolean(previous?.result) === (result === 0), 'Reopen before changing a decision.', 409)
    const event = await activity(db, id, rev, user, 'review', { result: fields.result, reason })
    const overturned = await first(
      db,
      'SELECT FROM decisions WHERE entry=$1 AND rev<>$2 AND result<0',
      ...[id, rev],
    )
    await db.query(
      `INSERT INTO decisions VALUES($1,$2,$3,$4,$5) ON CONFLICT(entry,rev) DO UPDATE
    SET result=excluded.result,reason=excluded.reason,event=excluded.event`,
      [id, rev, result, reason, event],
    )
    if (!result) {
      await db.query(
        'INSERT INTO reputation_log SELECT $1,account,-delta FROM reputation_log WHERE event=$2',
        [event, previous.event],
      )
      return
    }
    // What votes earned is taken back once, with the first edition to be overturned.
    const score = judgement(!!post.paper, result, overturned ? 0 : post.credit)
    await award(db, event, post.author, score.author)
    await db.query(
      'INSERT INTO reputation_log SELECT $1,actor,$2 FROM reactions WHERE entry=$3 AND rev=$4 AND vouch=1',
      [event, score.backer, id, rev],
    )
  })
}
