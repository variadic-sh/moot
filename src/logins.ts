import { randomInt } from 'node:crypto'
import type { Pool } from 'pg'
import type { Member } from './entries.ts'
import { check, clean, first, hash, nonce, required, tx, type DB } from './db.ts'
import { chosen, issue } from './tokens.ts'

// How the openken command signs in. It asks for a pair of codes, shows the short one, and waits with the long one while
// someone signed in on the site checks the short one and says what the command may do. The token is made when the command
// collects it, so it is never stored.
const lasts = 600
// No vowels, so a code never spells a word, and nothing that reads as something else.
const letters = 'BCDFGHJKLMNPQRSTVWXZ'
const tidy = (code: unknown) =>
  String(code ?? '')
    .toUpperCase()
    .replace(/[^A-Z]/g, '')
export const spelled = (code: string) => code.slice(0, 4) + '-' + code.slice(4)

export async function start(db: DB, name: unknown) {
  await db.query('DELETE FROM logins WHERE expires<now()')
  const device = nonce(),
    code = Array.from({ length: 8 }, () => letters[randomInt(letters.length)]).join('')
  await db.query(
    'INSERT INTO logins(device,code,name,expires) VALUES($1,$2,$3,now()+make_interval(secs=>$4))',
    [hash(device), code, clean(name || 'openken', 70), lasts],
  )
  return {
    device,
    code: spelled(code),
    url: '/login?code=' + spelled(code),
    expires: lasts,
    interval: 2,
  }
}
export const waiting = (db: DB, code: unknown) =>
  first(
    db,
    'SELECT code,name FROM logins WHERE code=$1 AND account IS NULL AND NOT denied AND expires>now()',
    tidy(code),
  )
export async function answer(
  db: DB,
  user: Member,
  input: { code: unknown; allow: boolean; name: unknown; permissions: unknown[]; days: unknown },
) {
  const { name, permissions, days } = input.allow
    ? chosen(input)
    : { name: 'openken', permissions: null, days: null }
  const { rowCount } = await db.query(
    `UPDATE logins SET account=$2,denied=NOT $3,name=$4,permissions=$5,days=$6
 WHERE code=$1 AND account IS NULL AND NOT denied AND expires>now()`,
    [tidy(input.code), user.id, input.allow, name, permissions, days],
  )
  check(rowCount, 'That code has expired. Run openken login again.', 404)
}
export function collect(pool: Pool, device: unknown) {
  return tx(pool, async (db) => {
    const row = await first(
      db,
      'SELECT * FROM logins WHERE device=$1 AND expires>now() FOR UPDATE',
      hash(clean(device, 100)),
    )
    check(row, 'The code expired before it was approved. Run openken login again.', 404)
    if (!row.account) return null
    await db.query('DELETE FROM logins WHERE device=$1', [row.device])
    if (row.denied) return { denied: true as const }
    const token = await issue(db, row.account, row as never)
    const { handle } = await required(db, 'SELECT handle FROM members WHERE id=$1', row.account)
    return {
      token,
      handle: handle as string,
      name: row.name as string,
      permissions: row.permissions as string[],
    }
  })
}
