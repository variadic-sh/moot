import type { Pool } from 'pg'
import { backup } from './backup.ts'
import { deleteFiles } from './blobs.ts'
import { rows, tx } from './db.ts'
import { erase } from './moderation.ts'
import { dropDraft, nameCitations } from './paper.ts'
import { forget } from './records.ts'
import { day, harvest, later } from './sources.ts'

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
