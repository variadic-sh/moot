import { database } from '../src/db.ts'
import { harvest } from '../src/sources.ts'

// npm run harvest -- 2026-12-01   reads every source from that day. With no day, it goes on from where it was.
const [from] = process.argv.slice(2)
if (from && !/^\d{4}-\d\d-\d\d$/.test(from)) throw Error('Usage: npm run harvest -- YYYY-MM-DD')
const pool = database()
await harvest(pool, from, console.log)
await pool.end()
