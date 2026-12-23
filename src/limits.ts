import { check, required, type DB } from './db.ts'

// Counts one more of something against a key, and refuses past the limit until the time is up.
export async function limit(db: DB, key: string, most: number, seconds: number, message: string) {
  const { used } = await required(
    db,
    `INSERT INTO rates VALUES($1,1,now()+make_interval(secs=>$2)) ON CONFLICT(key) DO UPDATE SET
 used=CASE WHEN rates.until<now() THEN 1 ELSE rates.used+1 END,
 until=CASE WHEN rates.until<now() THEN excluded.until ELSE rates.until END RETURNING used`,
    key,
    seconds,
  )
  check(used <= most, message, 429)
}
