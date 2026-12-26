import { Pool, type PoolClient, type QueryResultRow } from 'pg'
import { createHash, randomBytes } from 'node:crypto'
import { HTTPException } from 'hono/http-exception'

export type DB = Pool | PoolClient
export function database(url = process.env.DATABASE_URL) {
  if (!url) throw new Error('Set DATABASE_URL')
  return new Pool({
    connectionString: url,
    max: Number(process.env.PG_POOL_MAX || 10),
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 6000,
    // No page is worth holding up the others for.
    statement_timeout: 15000,
    allowExitOnIdle: true,
  })
}
export function check(
  condition: unknown,
  message: string,
  status: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 429 | 503 = 400,
): asserts condition {
  if (!condition) throw new HTTPException(status, { message })
}
export function clean(value: unknown, length: number, optional = false) {
  check(typeof value === 'string' && !value.includes('\0'), 'Expected text.')
  const text = value.replace(/\r\n?/g, '\n').trim()
  check((text || optional) && text.length <= length, 'Check the required fields and lengths.')
  return text
}
export function integer(value: unknown) {
  check(typeof value === 'string' || typeof value === 'number', 'Expected an integer.')
  check(/^\d+$/.test(String(value)) && Number(value) <= 2147483647, 'Invalid number.')
  return Number(value)
}
export function hash(data: string | Uint8Array) {
  return createHash('sha256').update(data).digest('hex')
}
export function nonce(size = 24) {
  return randomBytes(size).toString('hex')
}
export async function rows<T extends QueryResultRow = QueryResultRow>(
  db: DB,
  sql: string,
  ...params: unknown[]
) {
  return (await db.query<T>(sql, params)).rows
}
export async function first(db: DB, sql: string, ...params: unknown[]) {
  return (await rows(db, sql, ...params))[0]
}
export async function required(db: DB, sql: string, ...params: unknown[]) {
  const row = await first(db, sql, ...params)
  check(row, 'Not found.', 404)
  return row
}
export async function tx<T>(pool: Pool, fn: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect()
  try {
    await db.query('BEGIN')
    const result = await fn(db)
    await db.query('COMMIT')
    return result
  } catch (error) {
    await db.query('ROLLBACK')
    throw error
  } finally {
    db.release()
  }
}
