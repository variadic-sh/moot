import { createHmac, timingSafeEqual } from 'node:crypto'
import type { Hono } from 'hono'
import type { Pool } from 'pg'
import { member } from './accounts.ts'
import { check, first, rows, type DB } from './db.ts'
import { did, doer, inbox } from './entries.ts'
import { button, mailing, post, sheet } from './mail.ts'
import { escape } from './tex.ts'
import { address, url, view, type Env } from './views.ts'

type Notice = Awaited<ReturnType<typeof inbox>>['items'][number]
const words = (n: Notice) =>
  n.kind === 'comment' ? n.body : n.kind === 'review' ? (n.data as { reason: string }).reason : null

const site = () => new URL(process.env.BETTER_AUTH_URL!).origin
// The link in an email that stops them works without signing in, so it carries proof that it came from here.
const proof = (id: number) =>
  createHmac('sha256', process.env.BETTER_AUTH_SECRET!)
    .update('unsubscribe ' + id)
    .digest('hex')
export const unsubscribe = (id: number) => `/unsubscribe/${id}-${proof(id)}`
const cut = (text: string, most: number) =>
  text.length > most ? text.slice(0, text.lastIndexOf(' ', most) + 1 || most).trim() + '…' : text

// Where the button of an email about one thing goes.
const opens = (n: Notice) =>
  n.kind === 'invitation' ? 'See the invitation' : n.root ? 'Open the comment' : 'Open the paper'
const why = 'We email you when someone replies to you, reviews your work, or invites you to a paper.'

// One email about everything in a list, with the oldest first.
export function letter(person: { id: number; email: string }, notices: Notice[], over = false) {
  const alone = notices.length === 1,
    shown = notices.slice(0, 10),
    [start] = notices
  const title = (n: Notice) => n.title!.replace(/\s+/g, ' '),
    short = (n: Notice) => cut(title(n), 100),
    count = (n: number) => n + (over ? '+' : '')
  const talk = notices.every((n) => n.kind === 'comment' && n.paper === start.paper)
  let subject = `${doer(start)} ${did(start)} ${short(start)}`
  if (!alone)
    subject = talk
      ? `${count(notices.length)} new comments on ${short(start)}`
      : `${subject}, and ${count(notices.length - 1)} more`
  // Opening one of these tells the site that they read the email.
  const parts = shown.map((n) => ({
    n,
    link: site() + url('/inbox', { next: address({ id: n.entry!, root: n.root, paper: n.paper! }) }),
    said: cut((words(n) ?? '').trim(), alone ? 1200 : 300),
  }))
  const left = notices.length - shown.length,
    more = left ? `And ${count(left)} more in your inbox.` : '',
    stop = site() + unsubscribe(person.id),
    all = site() + '/inbox'
  const text = [
    ...parts.map(({ n, link, said }) =>
      [`${doer(n)} ${did(n)} ${title(n)}`, said.replace(/^(?=[^])/gm, '> '), link]
        .filter(Boolean)
        .join('\n\n'),
    ),
    more,
    alone ? '' : `Open your inbox: ${all}`,
    `${why} To stop these emails: ${stop}\n`,
  ]
    .filter(Boolean)
    .join('\n\n\n')
  // An inbox shows this beside the subject, which already says who did what.
  const glimpse = cut(parts.flatMap((p) => p.said || []).join(' '), 140)
  const item = ({ n, link, said }: (typeof parts)[number], i: number) =>
    `<p style="margin:${i ? 28 : 0}px 0 0"><b>${escape(doer(n))}</b> ${escape(did(n))} ` +
    `<a href="${escape(link)}" style="color:#111;font-weight:600">${escape(title(n))}</a></p>` +
    (said &&
      '<p style="margin:10px 0 0;padding-left:14px;border-left:3px solid #ff4326;color:#333">' +
        escape(said).replace(/\n/g, '<br>') +
        '</p>')
  const html =
    (glimpse && `<div style="display:none">${escape(glimpse)}</div>`) +
    sheet(
      parts.map(item).join('') +
        (more && `<p style="margin:28px 0 0">${more}</p>`) +
        (alone ? button(opens(start), parts[0].link) : button('Open your inbox', all)) +
        `<p style="margin:32px 0 0;color:#666;font-size:14px">${why} ` +
        `<a href="${escape(stop)}" style="color:#666">Stop these emails</a></p>`,
    )
  return {
    from: 'notifications' as const,
    to: person.email,
    subject,
    text,
    html,
    headers: { 'List-Unsubscribe': `<${stop}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
  }
}

// Something waits a quarter of an hour, so that a busy thread comes as one email and someone who is here reads it here. The
// next email waits an hour, or a day if they have not looked at what the last one was about.
const quiet = 15 * 60,
  recent = 3 * 86400
const waiting = `WITH new AS (SELECT DISTINCT e.id,e.root,e.parent FROM activity a JOIN entries e ON e.id=a.entry
  WHERE a.created>now()-make_interval(secs=>$1) AND a.created<now()-make_interval(secs=>$2) AND a.kind NOT IN ('vote','edit')),
 who AS (SELECT author AS id FROM entries WHERE id IN (SELECT unnest(ARRAY[id,root,parent]) FROM new)
  UNION SELECT member FROM coauthors WHERE declined IS NULL AND entry IN (SELECT unnest(ARRAY[id,root]) FROM new))
SELECT m.id,m.mailed,greatest(m.seen,m.mailed) AS seen,u.email
FROM who JOIN members m USING(id) JOIN "user" u ON u.id=m.auth_id
WHERE m.emails AND u."emailVerified" AND (m.mailed_at IS NULL
 OR m.mailed_at<now()-CASE WHEN m.seen>=m.mailed THEN interval '1 hour' ELSE interval '1 day' END)`
type Person = { id: number; mailed: number; seen: number; email: string }
export async function notify(pool: Pool) {
  if (!mailing()) return
  for (const person of await rows<Person>(pool, waiting, recent, quiet))
    await tell(pool, person).catch((e) => console.error('Mail', e.message))
}
async function tell(pool: Pool, person: Person) {
  const { items, next } = await inbox(pool, person.id, person.seen)
  const age = (n: Notice) => (Date.now() - new Date(n.created!).getTime()) / 1000
  const fresh = items.filter(
    // A removal sent an email of its own.
    (n) =>
      n.unread && age(n) < recent && !(n.kind === 'removal' && (n.data as { reason?: string }).reason),
  )
  if (!fresh.some((n) => age(n) > quiet)) return
  const message = letter(person, fresh.reverse(), next !== null && items.every((n) => n.unread))
  // Two servers can both be here while one takes over from the other.
  const last = items[0].id,
    claim = 'UPDATE members SET mailed=$2,mailed_at=now() WHERE id=$1 AND mailed=$3 AND emails'
  if (!(await pool.query(claim, [person.id, last, person.mailed])).rowCount) return
  try {
    await post(message)
  } catch (e) {
    // The next email has all of this again.
    const undo = 'UPDATE members SET mailed=$2 WHERE id=$1 AND mailed=$3'
    await pool.query(undo, [person.id, person.mailed, last])
    throw e
  }
}
const choose = (db: DB, id: number, wanted: boolean) =>
  db.query('UPDATE members SET emails=$2 WHERE id=$1', [id, wanted])

export function notices(app: Hono<Env>, pool: Pool) {
  app.post('/settings/emails', async (c) => {
    await choose(pool, member(c).id, (await c.req.formData()).get('emails') === '1')
    return c.redirect('/settings#emails', 303)
  })
  // A mail app's own unsubscribe button sends the POST. The link in the email only shows the page, because some mail
  // servers open every link to check it.
  app.on(['GET', 'POST'], '/unsubscribe/:key{[0-9]+-[a-f0-9]{64}}', async (c) => {
    const [id, given] = c.req.param('key').split('-')
    check(
      timingSafeEqual(Buffer.from(given), Buffer.from(proof(Number(id)))),
      'Nothing is at this address.',
      404,
    )
    const person = await first(
      pool,
      'SELECT handle,emails FROM members WHERE id=$1 AND auth_id IS NOT NULL',
      id,
    )
    check(person, 'This account is closed. It gets no emails.', 410)
    const sent = c.req.method === 'POST',
      again = sent && (await c.req.parseBody()).emails === '1'
    if (sent) await choose(pool, Number(id), again)
    return view(c, 'unsubscribe', {
      handle: person.handle,
      stopped: sent ? !again : !person.emails,
      again,
    })
  })
}
