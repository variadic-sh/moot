import { getMigrations } from 'better-auth/db/migration'
import { readFile } from 'node:fs/promises'
import { database, first } from '../src/db.ts'
import { options } from '../src/auth.ts'
import { pathToFileURL } from 'node:url'
import type { Pool } from 'pg'

export async function migrate(pool: Pool) {
  const { runMigrations } = await getMigrations(options(pool))
  await runMigrations()
  if (!(await first(pool, "SELECT to_regclass('public.members') AS installed")).installed)
    await pool.query(await readFile(new URL('../schema.sql', import.meta.url), 'utf8'))
  else
    await pool.query(
      'ALTER TABLE members ADD COLUMN IF NOT EXISTS draft_access boolean NOT NULL DEFAULT false',
    )
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const pool = database()
  try {
    await migrate(pool)
  } finally {
    await pool.end()
  }
}
