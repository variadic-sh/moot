import type { Pool, PoolClient } from 'pg'
import { first, required, rows, check, integer, clean, tx, hash, type DB } from './db.ts'
import { interest, judgement } from './karma.ts'
import proposal from './queries/proposal.sql'
import approve from './queries/approve.sql'
import listTags from './queries/tags.sql'
import feedQuery from './queries/feed.sql'
import getEntry from './queries/entry.sql'

export type Member = {
  id: number
  handle: string
  score: number
  moderator: boolean
  agent?: string | null
  token?: boolean
  board_access?: boolean
  draft_access?: boolean
}
export type Fields = Record<string, unknown>
export const tags = (db: DB, uid = 0) => listTags.run(db, { uid })
export async function entry(db: DB, id: number, uid = 0) {
  const post = await getEntry.run(db, { id, uid })
  check(post, 'No such entry.', 404)
  return post
}
export async function feed(
  db: DB,
  params: Record<string, string | undefined>,
  uid = 0,
  papers = false,
  author = 0,
) {
  const top = params.sort === 'top',
    cursorId = integer(params.before || 0)
  const cursorScore = top && cursorId ? Number(params.score) : 0
  check(Number.isInteger(cursorScore) && Math.abs(cursorScore) <= 2147483647, 'Invalid score cursor.')
  const items = await feedQuery.run(db, {
    uid,
    papers,
    author,
    tag: params.tag || params.topic || '',
    top,
    cursorId,
    cursorScore,
    following: params.following === '1',
    q: clean(params.q || '', 200, true),
  })
  const last = items[24]
  return {
    items: items.slice(0, 25),
    next: items.length > 25 ? { before: last.id, ...(top ? { score: last.points } : {}) } : null,
  }
}
export async function comments(db: DB, root: number, after = 0, viewer = 0) {
  const page = await rows(
    db,
    `SELECT b.*,coalesce(a.vote,0) vote,coalesce(a.vouch,0) vouched
 FROM board b LEFT JOIN reactions a ON a.entry=b.id AND a.rev=b.rev AND a.actor=$3
 WHERE b.root=$1 AND b.id>$2 ORDER BY b.id LIMIT 51`,
    root,
    after,
    viewer,
  )
  return { comments: page.slice(0, 50), next: page.length > 50 ? page[49].id : null }
}
function normalize(value: unknown) {
  const name = clean(value, 70).normalize('NFKC').replace(/\s+/gu, ' ').trim()
  check(/^[\p{L}\p{N}][\p{L}\p{M}\p{N} .+#&()'/-]{0,69}$/u.test(name), 'Invalid tag.')
  return name
}
export async function approved(db: DB, values: unknown) {
  check(Array.isArray(values) && values.length <= 5, 'Choose up to five tags.')
  const names = values.map(normalize)
  const result = await rows<{ name: string }>(
    db,
    `SELECT t.name FROM unnest($1::text[]) WITH ORDINALITY AS x(name,ord)
 JOIN tags t ON lower(t.name)=lower(x.name) WHERE t.approved IS NOT NULL ORDER BY x.ord`,
    names,
  )
  check(result.length === names.length, 'Choose an approved tag or nominate it first.')
  return [...new Set(result.map((t) => t.name))]
}
export async function nominate(db: DB, uid: number, body: Fields) {
  const tag = await first(
    db,
    `INSERT INTO tags(name,reason,proposer) VALUES($1,$2,$3)
 ON CONFLICT DO NOTHING RETURNING id`,
    normalize(body.name),
    clean(body.reason, 400),
    uid,
  )
  check(tag, 'Tag already nominated or approved.', 409)
  return tag.id as number
}
export async function ballot(pool: Pool, id: number, uid: number, value: number) {
  check([-1, 0, 1].includes(value), 'Invalid ballot.')
  return tx(pool, async (db) => {
    const tag = await proposal.run(db, { id })
    check(tag, 'Unknown nomination.', 404)
    check(!tag.approved, 'Voting has closed.', 409)
    check(tag.proposer !== uid, 'The proposer cannot vote.', 403)
    if (value === 0) await db.query('DELETE FROM ballots WHERE tag=$1 AND account=$2', [id, uid])
    else {
      check(
        (await required(db, 'SELECT score FROM members WHERE id=$1', uid)).score > 0,
        'Positive karma required.',
        403,
      )
      await db.query(
        `INSERT INTO ballots VALUES($1,$2,$3) ON CONFLICT(tag,account)
      DO UPDATE SET value=excluded.value`,
        [id, uid, value],
      )
    }
    return { approved: !!(await approve.run(db, { id })) }
  })
}
export async function follow(db: DB, uid: number, name: unknown, state: unknown) {
  check(typeof state === 'boolean', 'Expected a boolean.')
  const tag = await required(
    db,
    'SELECT id FROM tags WHERE lower(name)=lower($1) AND approved IS NOT NULL',
    normalize(name),
  )
  await db.query(
    state
      ? 'INSERT INTO subscriptions VALUES($1,$2) ON CONFLICT DO NOTHING'
      : 'DELETE FROM subscriptions WHERE account=$1 AND tag=$2',
    [uid, tag.id],
  )
  return { following: state }
}

// Allocate cursor IDs at the transaction tail in commit order. A plain sequence
// could make a late commit invisible to a client that already advanced past it.
export async function activity(
  db: PoolClient,
  id: number,
  rev: number,
  user: Member,
  kind: string,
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
export async function insertEntry(
  db: PoolClient,
  user: Member,
  content: {
    title: string
    body: string
    tags?: string[]
    edition?: number
    note?: number
    parent?: number
  },
) {
  const { parent, title, body, edition, note, tags = [] } = content
  const root = parent
    ? (await required(db, 'SELECT coalesce(root,id) AS thread FROM entries WHERE id=$1', parent)).thread
    : null
  const { id } = await required(
    db,
    `INSERT INTO entries(author,agent,parent,root,edition,note)
 VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,
    user.id,
    user.agent,
    parent,
    root,
    edition,
    note,
  )
  if (root) await db.query('UPDATE entries SET replies=replies+1 WHERE id=$1', [root])
  else
    await db.query(
      `INSERT INTO entry_tags SELECT $1,t.id,x.ord FROM unnest($2::text[]) WITH ORDINALITY AS x(name,ord)
 JOIN tags t USING(name) WHERE t.approved IS NOT NULL`,
      [id, tags],
    )
  await db.query('INSERT INTO revisions(entry,rev,title,body) VALUES($1,1,$2,$3)', [id, title, body])
  await activity(db, id, 1, user, edition ? 'paper' : parent ? 'comment' : 'post')
  return id as number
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
  await db.query('INSERT INTO receipts VALUES($1,$2,$3,$4)', [user.id, nonce, payload, id])
  return id
}
export async function message(pool: Pool, user: Member, fields: Fields, parent?: number, key?: unknown) {
  const title = parent ? '' : clean(fields.title, 180),
    body = clean(fields.body, 10000)
  return tx(pool, async (db) => {
    const tags = parent ? [] : await approved(db, fields.tags ?? (fields.topic ? [fields.topic] : []))
    const request = { title, body, parent, tags }
    return once(db, user, key, request, () => insertEntry(db, user, request))
  })
}
async function locked(db: PoolClient, id: number, rev: unknown) {
  const post = await required(db, 'SELECT * FROM entries WHERE id=$1 FOR UPDATE', id)
  check(post.rev === integer(rev), 'Stale revision.', 409)
  check(
    !(await first(db, 'SELECT 1 FROM decisions WHERE entry=$1 AND rev=$2 AND result<>0', id, post.rev)),
    'Review already decided.',
    409,
  )
  return post
}
export async function edit(pool: Pool, user: Member, id: number, fields: Fields) {
  await tx(pool, async (db) => {
    const post = await locked(db, id, fields.rev)
    check(post.author === user.id && !post.edition && !post.note, 'Not editable.', 403)
    await db.query('UPDATE entries SET rev=rev+1,points=0,backers=0,agent=NULL WHERE id=$1', [id])
    await db.query('INSERT INTO revisions(entry,rev,title,body) VALUES($1,$2,$3,$4)', [
      id,
      post.rev + 1,
      post.parent ? '' : clean(fields.title, 180),
      clean(fields.body, 10000),
    ])
    const event = await activity(db, id, post.rev + 1, user, 'edit')
    if (post.points)
      await db.query('INSERT INTO karma_log VALUES($1,$2,$3)', [event, user.id, -interest(post.points)])
  })
}
export async function react(pool: Pool, user: Member, id: number, fields: Fields) {
  return tx(pool, async (db) => {
    const post = await locked(db, id, fields.rev)
    check(user.id !== post.author, 'Self-votes are not counted.', 403)
    const { kind, value } = fields
    check(
      (kind === 'vote' || kind === 'vouch') &&
        typeof value === 'number' &&
        (kind === 'vote' ? [-1, 0, 1] : [0, 1]).includes(value),
      'Invalid reaction.',
    )
    const old = await first(
      db,
      'SELECT * FROM reactions WHERE entry=$1 AND rev=$2 AND actor=$3',
      id,
      post.rev,
      user.id,
    )
    const delta = value - (old?.[kind] ?? 0)
    if (delta) {
      await db.query(
        `INSERT INTO reactions(entry,rev,actor,${kind}) VALUES($1,$2,$3,$4)
     ON CONFLICT(entry,rev,actor) DO UPDATE SET ${kind}=excluded.${kind}`,
        [id, post.rev, user.id, value],
      )
      const field = kind === 'vote' ? 'points' : 'backers'
      await db.query(`UPDATE entries SET ${field}=${field}+$1 WHERE id=$2`, [delta, id])
      const event = await activity(db, id, post.rev, user, kind, { value })
      const credit = kind === 'vote' ? interest(post.points + delta) - interest(post.points) : 0
      if (credit) await db.query('INSERT INTO karma_log VALUES($1,$2,$3)', [event, post.author, credit])
    }
    const { rev, points, vote, backers, vouched } = await entry(db, id, user.id)
    return { id, rev, points, vote, backers, vouched }
  })
}
export async function review(pool: Pool, user: Member, id: number, fields: Fields, prior?: number) {
  check(user.moderator && !user.agent, 'Moderator required.', 403)
  const rev = integer(fields.rev),
    reason = clean(fields.reason, 1200)
  const result =
    fields.result === 'supported'
      ? 1
      : fields.result === 'overturned'
        ? -1
        : fields.result === 'open'
          ? 0
          : null
  check(result !== null, 'Invalid decision.')
  await tx(pool, async (db) => {
    const post = await required(db, 'SELECT * FROM entries WHERE id=$1 FOR UPDATE', id)
    check(prior ? prior === rev && rev < post.rev : rev === post.rev, 'Wrong revision.', 409)
    check(
      post.author !== user.id &&
        !(await first(
          db,
          `SELECT 1 FROM reactions WHERE entry=$1 AND rev=$2 AND actor=$3
    AND (vote<>0 OR vouch<>0)`,
          id,
          rev,
          user.id,
        )),
      'Review requires a nonparticipant.',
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
    if (!result) {
      await db.query('INSERT INTO karma_log SELECT $1,account,-delta FROM karma_log WHERE event=$2', [
        event,
        previous.event,
      ])
      return
    }
    const score = judgement(!!post.edition, result, post.rev === rev ? post.points : 0)
    await db.query('INSERT INTO karma_log VALUES($1,$2,$3)', [event, post.author, score.author])
    await db.query(
      'INSERT INTO karma_log SELECT $1,actor,$2 FROM reactions WHERE entry=$3 AND rev=$4 AND vouch=1',
      [event, score.backer, id, rev],
    )
  })
}
