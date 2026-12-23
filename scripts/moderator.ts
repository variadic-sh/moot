import { database } from '../src/db.ts'

// npm run moderator -- HANDLE       makes someone a moderator
// npm run moderator -- HANDLE off   takes it back
const [handle, off] = process.argv.slice(2)
if (!handle || (off && off !== 'off')) throw Error('Usage: npm run moderator -- HANDLE [off]')
const pool = database()
const { rowCount } = await pool.query('UPDATE members SET moderator=$2 WHERE lower(handle)=lower($1)', [
  handle,
  !off,
])
await pool.end()
if (!rowCount) throw Error('There is no @' + handle + '.')
console.log('@' + handle + (off ? ' is no longer a moderator.' : ' is a moderator.'))
