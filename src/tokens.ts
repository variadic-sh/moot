import { randomInt } from 'node:crypto'
import { crc32 } from 'node:zlib'
import type { Pool } from 'pg'
import type { Member } from './entries.ts'
import type { Ctx } from './views.ts'
import { welcome } from './limits.ts'
import { check, clean, first, hash, rows, type DB } from './db.ts'

// What each permission lets an agent do for the account that made the token.
export const permissions = {
  comment: 'Comment on papers, and edit those comments',
  vote: 'Vote, vouch for papers, and follow boards and people',
  draft: 'Read your drafts, and upload new ones for you to check',
  publish: 'Publish papers under your name',
}
export type Permission = keyof typeof permissions
// What an app gets when it does not say what it wants.
export const usual: Permission[] = ['comment', 'vote']
// A token keeps the names it was made with. To rename or split a permission, raise the version and say here what the
// names of the one before become, so that a token never gains or loses anything by itself.
const version = 1
const became: Record<number, (names: string[]) => string[]> = {}
function current(names: string[], made: number) {
  for (let v = made; v < version; v++) names = became[v](names)
  return names as Permission[]
}

const letters = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
const check6 = (body: string) => {
  let n = crc32(body),
    out = ''
  for (let i = 0; i < 6; i++, n = Math.floor(n / 62)) out = letters[n % 62] + out
  return out
}
// The prefix and checksum let a scanner tell a leaked token from any other string.
const written = /^(?:moot|openken)_([0-9A-Za-z]{36})([0-9A-Za-z]{6})$/
type Choice = { name: unknown; permissions: unknown[]; days: unknown }
export function chosen(input: Choice) {
  const permitted = Object.keys(permissions).filter((p) => input.permissions.includes(p))
  check(
    permitted.length && permitted.length === new Set(input.permissions).size,
    'Choose what the token can do.',
  )
  const days = String(input.days)
  check(['0', '30', '90', '365'].includes(days), 'Choose when the token expires.')
  return { name: clean(input.name, 70), permissions: permitted, days }
}
// Whether an account may have one more.
export async function spare(db: DB, account: number) {
  const held = await rows(db, 'SELECT FROM tokens WHERE account=$1 AND revoked IS NULL', account)
  check(held.length < 50, 'Revoke a token you no longer use first.')
}
export async function issue(db: DB, account: number, input: Choice) {
  const { name, permissions: wanted, days } = chosen(input)
  await spare(db, account)
  const body = Array.from({ length: 36 }, () => letters[randomInt(62)]).join('')
  const token = 'moot_' + body + check6(body)
  await db.query(
    `INSERT INTO tokens(account,name,hash,tail,version,permissions,expires)
 VALUES($1,$2,$3,$4,$5,$6,CASE WHEN $7>0 THEN now()+make_interval(days=>$7) END)`,
    [account, name, hash(token), token.slice(-4), version, wanted, Number(days)],
  )
  return token
}
export async function revoke(db: DB, account: number, id: number) {
  await db.query('UPDATE tokens SET revoked=now() WHERE id=$1 AND account=$2 AND revoked IS NULL', [
    id,
    account,
  ])
}
export async function held(db: DB, account: number) {
  const list = await rows(
    db,
    `SELECT id,name,tail,version,permissions,created,expires,used,coalesce(expires<now(),false) AS expired
 FROM tokens WHERE account=$1 AND revoked IS NULL ORDER BY id DESC`,
    account,
  )
  return list.map((t) => ({ ...t, permissions: current(t.permissions, t.version) }))
}
const page = () => new URL('/settings#tokens', process.env.BETTER_AUTH_URL).href
// The account behind a request's token, when the token allows what is asked.
export async function agent(c: Ctx, db: Pool, needs?: Permission) {
  const token = c.req.header('Authorization')?.match(/^Bearer (\S+)$/i)?.[1]
  check(token, 'Send a token. Make one at ' + page() + '.', 401)
  const [, body, sum] = written.exec(token) ?? []
  const row =
    body && check6(body) === sum
      ? await first(
          db,
          `SELECT t.id AS token,t.name AS agent,t.version,t.permissions,t.expires,t.used,m.id,m.handle,m.name,m.reputation,m.orcid,barred(m.id) AS until
 FROM tokens t JOIN members m ON m.id=t.account
 WHERE t.hash=$1 AND t.revoked IS NULL AND (t.expires IS NULL OR t.expires>now())`,
          hash(token),
        )
      : undefined
  check(row, 'This token is wrong, expired, or revoked.', 401)
  const allowed = current(row.permissions, row.version)
  check(
    !needs || allowed.includes(needs),
    `This token does not have the "${needs}" permission. Run moot login again, or make a token at ${page()}.`,
    403,
  )
  if (needs) welcome(row.until)
  if (!row.used || Date.now() - row.used.getTime() > 60000)
    await db.query('UPDATE tokens SET used=now() WHERE id=$1', [row.token])
  const user: Member = {
    id: row.id,
    handle: row.handle,
    name: row.name,
    reputation: row.reputation,
    orcid: row.orcid,
    moderator: false,
    agent: row.agent,
  }
  return { ...user, key: row.token as number, permissions: allowed, expires: row.expires as Date | null }
}
