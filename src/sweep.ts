import type { Pool } from 'pg'
import { backup } from './backup.ts'
import { deleteFiles } from './blobs.ts'
import { rows, tx } from './db.ts'
import { mail } from './mail.ts'
import { erase } from './moderation.ts'
import { site } from './oauth.ts'
import { dropDraft, nameCitations } from './paper.ts'
import { forget } from './records.ts'
import { day, harvest, later } from './sources.ts'
import { change, legal, today } from './views.ts'

// Erases what has been removed long enough, and clears out what nobody came back for.
export async function sweep(pool: Pool) {
  for (const { entry } of await rows(
    pool,
    'SELECT entry FROM removals WHERE erased IS NULL AND due<now() ORDER BY due LIMIT 100',
  ))
    await tx(pool, async (db) => {
      const { rowCount } = await db.query(
        `SELECT FROM removals WHERE entry=$1 AND erased IS NULL AND NOT EXISTS(SELECT FROM strikes s
 WHERE s.entry=$1 AND appeal IS NOT NULL AND answer IS NULL AND lifted IS NULL) FOR UPDATE SKIP LOCKED`,
        [entry],
      )
      if (rowCount) await erase(db, entry)
    })
  for (const { id, owner } of await rows(
    pool,
    "SELECT id,owner FROM drafts WHERE updated<now()-interval '90 days' LIMIT 100",
  ))
    await dropDraft(pool, owner, id)
  await pool.query('DELETE FROM logins WHERE expires<now()')
  for (const table of ['session', 'verification'])
    await pool.query(`DELETE FROM "${table}" WHERE "expiresAt"<now()`)
  // Someone who signed up a month ago and never chose a handle.
  await tx(pool, async (db) => {
    const never = await rows(
      db,
      `SELECT id FROM "user" u WHERE "createdAt"<now()-interval '30 days' AND NOT EXISTS(SELECT FROM members WHERE auth_id=u.id)`,
    )
    const ids = never.map((u) => u.id)
    for (const table of ['session', 'account'])
      await db.query(`DELETE FROM "${table}" WHERE "userId"=ANY($1)`, [ids])
    await db.query('DELETE FROM "user" WHERE id=ANY($1)', [ids])
  })
  await pool.query('DELETE FROM rates WHERE until<now()')
  await pool.query('DELETE FROM rested WHERE until<now()')
  await growth(pool).catch((e) => console.error('Mail', e.message))
  await announce(pool)
  // A paper's citations are asked for again after a month, when anyone opens it.
  await pool.query("DELETE FROM connections WHERE asked<now()-interval '60 days'")
  await nameCitations(pool)
  // What is erased here is gone from the backups 35 days later.
  const old = await rows(pool, "SELECT name FROM backups WHERE created<now()-interval '35 days'")
  await deleteFiles(old.map((b) => b.name))
  await pool.query('DELETE FROM backups WHERE name=ANY($1)', [old.map((b) => b.name)])
  await backup(pool)
  // How many days of new papers the lists have. Without it, the sources go on from where they were.
  const days = Number(process.env.HARVEST_DAYS)
  if (days) await forget(pool, days)
  await harvest(pool, days ? later(day(new Date()), -days) : undefined)
}
const most = 5 * 2 ** 30
// Tells whoever runs the site when storage grows a lot in a day, and who sent the most. It says so once a day.
async function growth(pool: Pool) {
  await pool.query("DELETE FROM uploads WHERE at<now()-interval '1 day'")
  const to = process.env.CONTACT,
    sent = await rows<{ handle: string; bytes: number }>(
      pool,
      'SELECT handle,sum(bytes)::float8 AS bytes FROM uploads JOIN members ON id=account GROUP BY id ORDER BY 2 DESC',
    ),
    all = sent.reduce((a, s) => a + s.bytes, 0),
    size = (n: number) => (n / 2 ** 30).toFixed(1) + ' GB'
  if (!to || all <= most) return
  await tx(pool, async (db) => {
    const { rowCount } = await db.query(
      `INSERT INTO rates VALUES('growth',1,now()+interval '1 day') ON CONFLICT(key) DO UPDATE SET until=excluded.until
 WHERE rates.until<now()`,
    )
    if (!rowCount) return
    const top = sent.slice(0, 5).map((s) => `${s.handle} (${size(s.bytes)})`)
    await mail({
      to,
      subject: `Moot’s storage grew by ${size(all)} in a day`,
      about: `People uploaded ${size(all)} of files to Moot in the last day. The most came from ${top.join(', ')}.`,
      label: 'See who sent the most',
      link: site() + '/people/' + sent[0].handle,
      ignore: '',
    })
  })
}
// Emails everyone whose account is older than the last change to the terms, once each.
async function announce(pool: Pool) {
  if (!legal() || today() < change.told || today() >= change.from) return
  const people = await rows<{ email: string; key: string }>(
    pool,
    `SELECT email,'terms '||id AS key FROM "user" WHERE "createdAt"<$1::date+1 AND NOT EXISTS(SELECT FROM rates WHERE key='terms '||id)
 ORDER BY "createdAt" LIMIT 200`,
    change.told,
  )
  let told = 0
  for (const { email, key } of people)
    await tx(pool, async (db) => {
      const { rowCount } = await db.query('INSERT INTO rates VALUES($1,1,$2) ON CONFLICT DO NOTHING', [
        key,
        change.from,
      ])
      if (!rowCount) return
      await mail({
        to: email,
        subject: 'A change to Moot’s terms',
        about: change.about,
        label: 'Read the new terms',
        link: site() + '/terms',
        ignore: '',
      })
      told++
    }).catch((e) => console.error('Mail', e.message))
  if (people.length) console.log(`Told ${told} of ${people.length} people about the new terms`)
}
