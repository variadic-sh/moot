import type { Pool } from 'pg'
import { rows, tx } from './db.ts'
import { erase } from './moderation.ts'
import { dropDraft } from './paper.ts'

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
  await pool.query('DELETE FROM rates WHERE until<now()')
}
