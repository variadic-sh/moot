import { getMigrations } from 'better-auth/db/migration'
import { readdir, readFile } from 'node:fs/promises'
import { database, first } from '../src/db.ts'
import { options } from '../src/auth.ts'
import { pathToFileURL } from 'node:url'
import type { Pool } from 'pg'

const folder = new URL('../migrations/', import.meta.url)
// Runs each file in migrations/ once, in order, and one process at a time.
export async function migrate(pool: Pool) {
  const db = await pool.connect()
  try {
    await db.query('SET statement_timeout=0')
    await db.query("SELECT pg_advisory_lock(hashtext('openken migrations'))")
    const { runMigrations } = await getMigrations(options(pool))
    await runMigrations()
    await db.query(
      'CREATE TABLE IF NOT EXISTS migrations(name text PRIMARY KEY, applied timestamptz NOT NULL DEFAULT now())',
    )
    // The first file is older than this list.
    await db.query(
      "INSERT INTO migrations(name) SELECT '0001-first.sql' WHERE to_regclass('public.members') IS NOT NULL ON CONFLICT DO NOTHING",
    )
    for (const name of (await readdir(folder)).filter((f) => f.endsWith('.sql')).sort()) {
      if (await first(db, 'SELECT FROM migrations WHERE name=$1', name)) continue
      await db.query('BEGIN')
      await db.query(await readFile(new URL(name, folder), 'utf8'))
      await db.query('INSERT INTO migrations(name) VALUES($1)', [name])
      await db.query('COMMIT')
    }
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    await db.query('SELECT pg_advisory_unlock_all()').catch(() => {})
    await db.query('RESET statement_timeout').catch(() => {})
    db.release()
  }
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const pool = database()
  try {
    await migrate(pool)
  } finally {
    await pool.end()
  }
}
