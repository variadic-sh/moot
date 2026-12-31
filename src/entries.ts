import type { Pool, PoolClient } from 'pg'
import { first, required, check, integer, clean, rows, tx, hash, type DB } from './db.ts'
import { page } from './names.ts'
import { citation, established, interest, judgement, level, most } from './reputation.ts'
import feedQuery from './queries/feed.sql'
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
// An entry is a paper or a comment on one. A paper has no root, and its revisions are its editions. One that came out
// somewhere else has no author and no edition here.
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
// What someone is behind, newest first.
export async function feed(db: DB, author: number, before = 0, uid = 0, papers = false, size = 25) {
  const items = await feedQuery.run(db, { uid, author, before, papers, size: size + 1 })
  const page = items.slice(0, size)
  return { items: page, next: items.length > size ? String(page.at(-1)!.id) : null }
}
// What others did about someone's papers and comments, newest first.
export async function inbox(db: DB, uid: number, seen = 0, before = 0) {
  const list = await inboxQuery.run(db, { uid, seen, before, size: 51 })
  return { items: list.slice(0, 50), next: list.length > 50 ? list[49].id : null }
}
// What the inbox and an email say about one of these, up to the title of the paper it is about.
type Notice = Awaited<ReturnType<typeof inbox>>['items'][number]
export const doer = (n: Notice) =>
  n.kind === 'removal' ? 'A moderator' : (n.agent ? n.agent + ' for ' : '') + '@' + n.handle
export function did(n: Notice) {
  const { result, reason } = (n.data ?? {}) as { result?: string; reason?: string }
  const said: Record<string, string> = {
    comment: n.answer ? 'answered you on' : 'commented on',
    vouch: 'vouched for',
    paper: `published edition ${n.rev} of`,
    withdrawal: 'withdrew',
    invitation: 'invited you to be a co-author of',
    joined: 'is now a co-author of',
    removal: `${reason ? 'removed' : 'put back'} your ${n.root ? 'comment on' : 'paper'}`,
    review: (result === 'open' ? 'reopened' : result) + (n.root ? ' your comment on' : ''),
  }
  return said[n.kind]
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
// How the API writes one.
export const remarked = (n: Awaited<ReturnType<typeof comments>>['comments'][number]) => ({
  id: n.id,
  parent: n.parent === n.root ? null : n.parent,
  version: n.number,
  revision: n.rev,
  removed: n.removed ? gone(n.removed, n.hidden!) : undefined,
  kind: n.kind,
  body: n.body,
  // Only the words from an edition here were ever looked for in it.
  passage: n.quote && {
    ...(n.number ? { start: n.start, end: n.stop } : {}),
    exact: n.quote,
    checked: !!n.number,
  },
  evidence: (n.evidence as { name: string } | null)?.name.replace('files/', '') ?? null,
  handle: n.removed ? null : n.handle,
  agent: n.removed ? null : n.agent,
  votes: n.points,
  created: n.created,
})
// Where a comment is on its paper's page, on the page of comments that has it.
export async function place(db: DB, id: number) {
  const row = await required(
    db,
    `WITH RECURSIVE up AS (SELECT id,parent,root FROM entries WHERE id=$1
  UNION ALL SELECT e.id,e.parent,e.root FROM entries e JOIN up ON e.id=up.parent)
 SELECT p.paper,v.number,(SELECT count(*)::int FROM entries e WHERE e.parent=t.root AND e.id<t.id) AS before,
  (SELECT e.id FROM entries e WHERE e.parent=t.root AND e.id<t.id ORDER BY id DESC LIMIT 1) AS previous
 FROM up t JOIN entries p ON p.id=t.root LEFT JOIN editions v ON v.id=p.edition WHERE t.parent=t.root`,
    id,
  )
  return `${page(row as { paper: string })}${row.before >= 100 ? '?after=' + row.previous : ''}#c${id}`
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
type Owed = { account: number; delta: number }[]
// Records what an event earned or cost people. An account that is named twice gets the sum.
export const award = (db: PoolClient, event: number, owed: Owed) =>
  db.query(
    `INSERT INTO reputation_log(event,account,delta) SELECT $1,account,sum(delta) FROM unnest($2::int[],$3::int[]) AS o(account,delta)
 GROUP BY account HAVING sum(delta)<>0`,
    [event, owed.map((o) => o.account), owed.map((o) => o.delta)],
  )
// Brings what an entry's votes have earned its author up to what they are worth now. Once it is removed or overturned they earn
// nothing, though they can still cost something. Nobody earns anything for a paper they did not publish here.
export async function settle(db: PoolClient, id: number): Promise<Owed> {
  const post = await required(
    db,
    `SELECT author,credit,paid,EXISTS(SELECT FROM removals WHERE entry=$1)
 OR EXISTS(SELECT FROM decisions WHERE entry=$1 AND result<0) AS gone FROM entries WHERE id=$1 FOR NO KEY UPDATE`,
    id,
  )
  const worth = post.gone ? Math.min(0, interest(post.credit)) : interest(post.credit)
  if (!post.author || worth === post.paid) return []
  await db.query('UPDATE entries SET paid=$2 WHERE id=$1', [id, worth])
  return [{ account: post.author, delta: worth - post.paid }]
}
const standing = async (db: PoolClient, id: number) =>
  (await required(db, 'SELECT reputation,orcid,moderator FROM members WHERE id=$1', id)) as Member
// Brings what citations have earned up to date after something happened to a paper: for those its author cites, and for its
// author from everyone who cites them. Someone new earns nobody anything, but what a citation earned once goes and comes back
// with it, whatever has become of the one who made it.
export async function settleCitations(db: PoolClient, id: number): Promise<Owed> {
  const { author: own } = await required(db, 'SELECT author FROM entries WHERE id=$1', id)
  if (!own) return []
  const cites = (side: 't' | 'e') => `SELECT t.author AS citer,e.author FROM entries t
 JOIN editions v ON v.paper=t.paper JOIN citations c ON c.edition=v.id JOIN entries e ON e.paper=c.paper
 WHERE ${side}.author=$1 AND t.author<>e.author AND NOT wrote(e.id,t.author) AND NOT wrote(t.id,e.author)
 AND NOT EXISTS(SELECT FROM removals WHERE entry IN (t.id,e.id))`
  const now = await rows<Member & { citer: number; author: number }>(
    db,
    `SELECT p.*,m.reputation,m.orcid,m.moderator FROM (${cites('t')} UNION ${cites('e')}) p JOIN members m ON m.id=p.citer`,
    own,
  )
  const good = now.filter(established)
  return rows<Owed[number]>(
    db,
    `WITH now AS (SELECT * FROM unnest($2::int[],$3::int[]) AS n(citer,author)),
 moved AS (UPDATE credits o SET paid=NOT paid WHERE $1 IN (citer,author)
  AND paid<>EXISTS(SELECT FROM now WHERE now.citer=o.citer AND now.author=o.author) RETURNING author,paid),
 made AS (INSERT INTO credits(citer,author) SELECT * FROM unnest($4::int[],$5::int[]) ON CONFLICT DO NOTHING RETURNING author,paid)
 SELECT author AS account,CASE WHEN paid THEN $6::int ELSE -$6::int END AS delta
 FROM (SELECT * FROM moved UNION ALL SELECT * FROM made) c`,
    ...[own, now.map((p) => p.citer), now.map((p) => p.author)],
    ...[good.map((p) => p.citer), good.map((p) => p.author), citation],
  )
}
export async function insertEntry(
  db: PoolClient,
  user: Member,
  content: {
    edition: number | null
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
  const known = established(await standing(db, user.id)),
    talk = root ? (known ? 20 : 5) : 0
  const { id } = await required(
    db,
    `INSERT INTO entries(author,agent,edition,paper,root,parent,kind,start,stop,quote,evidence,talk,vetted)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
    ...[user.id, user.agent, edition, paper, root, parent, kind, start, stop, quote, evidence],
    ...[talk, Boolean(paper && known)],
  )
  // One comment brings an old paper back up the list. A new account's only puts it with today's papers.
  if (root)
    await db.query(
      `UPDATE entries SET replies=replies+1,talk=talk+$2,stir=greatest(stir,heat(now(),$3)) WHERE id=$1`,
      [root, talk, known ? 20 : 0],
    )
  await db.query('INSERT INTO revisions(entry,rev,title,body) VALUES($1,1,$2,$3)', [id, title, body])
  const event = await activity(db, id, 1, user, paper ? 'paper' : 'comment')
  if (paper) await award(db, event, await settleCitations(db, id))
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
    'INSERT INTO reactions(entry,rev,actor,vote,weight) SELECT entry,$2,actor,vote,weight FROM reactions WHERE entry=$1 AND rev=$3 AND vote<>0',
    [post.id, rev, post.rev],
  )
  const event = await activity(db, post.id, rev, user, content.edition ? 'paper' : 'edit')
  if (content.edition) await award(db, event, await settleCitations(db, post.id))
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
  const post = await required(db, 'SELECT * FROM entries WHERE id=$1 FOR NO KEY UPDATE', id)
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
  return tx(pool, async (db) => {
    const post = await open(db, id)
    check(post.author === user.id && post.root, 'You can edit your own comments.', 403)
    // An agent can send the words it means to replace by their number, and then never replaces newer ones.
    check(
      fields.rev === undefined || post.rev === integer(fields.rev),
      'This comment changed. Reload to see it.',
      409,
    )
    await revise(db, user, post as { id: number; rev: number }, {
      title: '',
      body: clean(fields.body, 10000),
    })
    return (post.rev as number) + 1
  })
}
// A vote always moves its paper or comment. What it is worth to the author depends on the voter's level, and it is worth nothing
// from someone who votes for the same author over and over.
async function weigh(db: PoolClient, user: Member, post: Fields) {
  // One vote at a time, so that two at once are both counted.
  await db.query('SELECT pg_advisory_xact_lock(74126,$1)', [user.id])
  const { votes } = level(await standing(db, user.id))
  if (!votes || !post.author) return votes
  const { count } = await required(
    db,
    `SELECT count(DISTINCT e.id)::int FROM reactions r JOIN entries e ON e.id=r.entry AND e.rev=r.rev
 WHERE r.actor=$1 AND e.author=$2 AND r.weight<>0 AND r.vote<>0 AND e.id<>$3`,
    ...[user.id, post.author, post.id],
  )
  return count < most ? votes : 0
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
    check(
      post.root || kind !== 'vote' || value !== -1,
      'A paper can only be voted up. If something in it is wrong, say so in a comment.',
    )
    check(
      kind === 'vote' || (post.paper && post.author),
      'Only a paper published here can be vouched for.',
    )
    const old = await first(
      db,
      'SELECT * FROM reactions WHERE entry=$1 AND rev=$2 AND actor=$3',
      ...[id, post.rev, user.id],
    )
    const delta = value - (old?.[kind] ?? 0)
    if (delta) {
      const was: number = old?.weight ?? 0,
        weight = kind === 'vote' && value ? await weigh(db, user, post) : was
      await db.query(
        `INSERT INTO reactions(entry,rev,actor,${kind},weight) VALUES($1,$2,$3,$4,$5)
     ON CONFLICT(entry,rev,actor) DO UPDATE SET ${kind}=excluded.${kind},weight=excluded.weight`,
        [id, post.rev, user.id, value, weight],
      )
      const field = kind === 'vote' ? 'points' : 'backers'
      const earned = kind === 'vote' ? weight * value - was * (old?.vote ?? 0) : 0
      await db.query(
        `UPDATE entries SET ${field}=${field}+$1,credit=credit+$3,vetted=vetted OR $4 WHERE id=$2`,
        [delta, id, earned, kind === 'vote' && weight * value > 0],
      )
      const event = await activity(db, id, post.rev, user, kind, { value })
      await award(db, event, await settle(db, id))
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
    const post = await required(db, 'SELECT * FROM entries WHERE id=$1 FOR NO KEY UPDATE', id)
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
    await db.query(
      `INSERT INTO decisions VALUES($1,$2,$3,$4,$5) ON CONFLICT(entry,rev) DO UPDATE
    SET result=excluded.result,reason=excluded.reason,event=excluded.event`,
      [id, rev, result, reason, event],
    )
    // Reopening takes back exactly what the decision did.
    const { author, backer } = judgement(!!post.paper, result || previous.result),
      sign = result ? 1 : -1
    const backers = await rows(
      db,
      'SELECT actor FROM reactions WHERE entry=$1 AND rev=$2 AND vouch=1',
      ...[id, rev],
    )
    await award(db, event, [
      { account: post.author, delta: sign * author },
      ...backers.map((b) => ({ account: b.actor, delta: sign * backer })),
      ...(await settle(db, id)),
    ])
  })
}
