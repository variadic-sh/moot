import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Pool } from 'pg'
import { bucketEnabled, getFile, putFile } from './blobs.ts'
import { first } from './db.ts'

const run = promisify(execFile)
// Where a database is, for PostgreSQL's own programs. In the environment, the password is in no list of processes.
function at(address: string) {
  // An address that names a socket has no host, which URL does not allow.
  const url = new URL(address.replace('@/', '@localhost/')),
    { searchParams: more } = url
  return {
    ...process.env,
    PGHOST: more.get('host') ?? url.hostname,
    PGPORT: more.get('port') ?? (url.port || '5432'),
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
    PGSSLMODE: more.get('sslmode') ?? 'prefer',
  }
}
const named = (day: string) => `dumps/openken-${day}.dump`
async function inFolder<T>(work: (path: string) => Promise<T>) {
  const folder = await mkdtemp(join(tmpdir(), 'openken-'))
  try {
    return await work(join(folder, 'dump'))
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}
// Copies the database to wherever files are kept, once a day. The files themselves are already in two places.
export async function backup(pool: Pool, url = process.env.DATABASE_URL!) {
  if (!bucketEnabled()) return null
  const db = await pool.connect()
  try {
    const { rows } = await db.query("SELECT pg_try_advisory_lock(hashtext('openken backup')) AS mine")
    if (!rows[0].mine) return null
    const name = named(new Date().toISOString().slice(0, 10))
    if (await first(db, "SELECT FROM backups WHERE name=$1 OR created>now()-interval '20 hours'", name))
      return null
    return await inFolder(async (path) => {
      // What came from other sites can be read from them again.
      const again = ['records', 'mentions', 'connections'].map((name) => '--exclude-table-data=' + name)
      await run(
        'pg_dump',
        ['--format=custom', '--no-owner', '--no-privileges', ...again, '--file=' + path],
        { env: at(url) },
      )
      const data = await readFile(path)
      await putFile(name, data)
      await db.query('INSERT INTO backups(name,bytes) VALUES($1,$2)', [name, data.length])
      return name
    })
  } finally {
    await db.query("SELECT pg_advisory_unlock(hashtext('openken backup'))").catch(() => {})
    db.release()
  }
}
// Fills an empty database from one day's copy.
export async function restore(pool: Pool, day: string, url = process.env.DATABASE_URL!) {
  const found = await first(pool, "SELECT to_regclass('public.members') AS members")
  if (found?.members) throw Error('This database is not empty. Restore into a new one.')
  const data = await getFile(named(day))
  if (!data) throw Error('There is no backup from ' + day + '.')
  await inFolder(async (path) => {
    await writeFile(path, data)
    await run(
      'pg_restore',
      ['--exit-on-error', '--no-owner', '--no-privileges', '--dbname=' + at(url).PGDATABASE, path],
      { env: at(url) },
    )
  })
  // One from before there were any has no such table until it is migrated.
  if ((await first(pool, "SELECT to_regclass('public.harvests') AS made"))?.made)
    await pool.query('UPDATE harvests SET through=since')
}
