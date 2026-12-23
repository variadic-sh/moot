import { restore } from '../src/backup.ts'
import { database, required } from '../src/db.ts'

// npm run restore -- 2026-12-31   fills the empty database in DATABASE_URL from that day's copy
const [day] = process.argv.slice(2)
if (!/^\d{4}-\d\d-\d\d$/.test(day ?? '')) throw Error('Usage: npm run restore -- YYYY-MM-DD')
const pool = database()
await restore(pool, day)
const { papers, members } = await required(
  pool,
  'SELECT (SELECT count(*) FROM entries WHERE root IS NULL) AS papers,(SELECT count(*) FROM members) AS members',
)
await pool.end()
console.log(`Restored ${papers} papers and ${members} members.`)
