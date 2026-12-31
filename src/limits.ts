import { HTTPException } from 'hono/http-exception'
import { check, required, type DB } from './db.ts'
import { established, type Account } from './reputation.ts'

// Counts one more of something against a key, and refuses past the limit until the time is up.
export async function limit(
  db: DB,
  key: string,
  most: number,
  seconds: number,
  message = 'You are doing that too often. Wait a while and try again.',
) {
  const { used, wait } = await required(
    db,
    `INSERT INTO rates VALUES($1,1,now()+make_interval(secs=>$2)) ON CONFLICT(key) DO UPDATE SET
 used=CASE WHEN rates.until<now() THEN 1 ELSE rates.used+1 END,
 until=CASE WHEN rates.until<now() THEN excluded.until ELSE rates.until END
 RETURNING used,ceil(extract(epoch FROM until-now()))::int AS wait`,
    key,
    seconds,
  )
  if (used > most) throw new HTTPException(429, { message, cause: { wait } })
}

// How often one account may do something in an hour. A new one gets a third of it.
const hourly = {
  comment: 60,
  vote: 600,
  draft: 60,
  report: 15,
  suggestion: 6,
  token: 30,
  export: 15,
  invitation: 60,
}
export const often = (db: DB, user: Account, what: keyof typeof hourly) =>
  limit(db, what + ' ' + user.id, established(user) ? hourly[what] : hourly[what] / 3, 3600)

const MB = 1024 * 1024
// What an account may publish in 30 days and keep in files. Reputation adds to both. A paper that people voted up no longer
// counts, and one that a review overturned counts twice. Less of a new account's files may be in drafts, which hardly anyone
// else sees. In a day it may send as much as it may keep, because a file someone deletes is still kept for a while.
export async function allowance(db: DB, user: Account) {
  const [papers, bytes] = user.orcid || user.moderator ? [50, 5120 * MB] : [10, 500 * MB],
    earned = Math.max(0, user.reputation)
  const used = await required(
    db,
    `WITH open AS (
  SELECT f->>'sha256' AS sha,(f->>'bytes')::bigint AS size FROM editions,jsonb_array_elements(manifest::jsonb->'files') f WHERE owner=$1
  UNION SELECT evidence->>'sha256',(evidence->>'bytes')::bigint FROM entries WHERE author=$1 AND evidence IS NOT NULL
 ),held AS (
  SELECT f->>'sha256' AS sha,(f->>'bytes')::bigint AS size FROM drafts,jsonb_array_elements(manifest::jsonb->'files') f WHERE owner=$1
  EXCEPT SELECT * FROM open
 ) SELECT (SELECT coalesce(sum(CASE WHEN d.result<0 THEN 2 WHEN e.credit>0 THEN 0 ELSE 1 END),0)::int FROM editions v
 JOIN entries e USING(paper)
 LEFT JOIN decisions d ON d.entry=e.id AND d.rev=e.rev
 WHERE v.owner=$1 AND v.number=1 AND v.created>now()-interval '30 days') AS papers,
 (SELECT coalesce(sum(size),0)::float8 FROM open) AS open,
 (SELECT coalesce(sum(size),0)::float8 FROM held) AS held,
 (SELECT coalesce(sum(bytes),0)::float8 FROM uploads WHERE account=$1 AND at>now()-interval '1 day') AS sent`,
    user.id,
  )
  const all = bytes + earned * 50 * MB
  return {
    papers: { used: used.papers as number, most: papers + earned },
    bytes: { used: (used.open + used.held) as number, most: all },
    drafts: { used: used.held as number, most: established(user) ? all : 100 * MB },
    sent: { used: used.sent as number, most: all },
  }
}
// Whether an account has room for what it just saved. It is asked before the files themselves are kept.
export async function room(db: DB, user: Account) {
  const { bytes, drafts, sent } = await allowance(db, user)
  check(
    bytes.used <= bytes.most,
    `Your files would come to more than ${Math.round(bytes.most / MB)} MB. Delete a draft you no longer need, or read about limits at /about#limits.`,
    413,
  )
  check(
    drafts.used <= drafts.most,
    `Your drafts would come to more than ${Math.round(drafts.most / MB)} MB. Publish or delete one first, or read about limits at /about#limits.`,
    413,
  )
  check(
    sent.used <= sent.most,
    `You would upload more than ${Math.round(sent.most / MB)} MB in a day, which is your limit for now. See /about#limits.`,
    429,
  )
}

// Refuses to publish anything for someone who may not post now.
export function welcome(until: Date | number | null) {
  check(
    !until,
    until === Infinity
      ? 'This account is suspended. See /settings#strikes.'
      : `You cannot post until ${until && new Date(until).toISOString().slice(0, 10)}. See /settings#strikes.`,
    403,
  )
}
