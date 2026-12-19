import { DatabaseSync } from 'node:sqlite'
import { database, tx, first, check, required, rows } from '../src/db.ts'
import { unpack, searchable, content, read } from '../src/paper.ts'
import { interest } from '../src/karma.ts'
import { activity } from '../src/board.ts'

// One-time operator import. The source must be a trusted prototype SQLite database.
// Explicitly select public profile fields, never account secrets or sign-in state.
const source = new DatabaseSync(process.argv[2], { readOnly: true })
const pool = database()
try {
  source.exec('BEGIN')
  const totals = await tx(pool, async (db) => {
    await db.query("SET LOCAL TIME ZONE 'UTC'")
    await db.query('LOCK TABLE members, editions IN EXCLUSIVE MODE')
    check(
      !(await first(
        db,
        'SELECT 1 FROM members UNION ALL SELECT 1 FROM editions UNION ALL SELECT 1 FROM "user" LIMIT 1',
      )),
      'Expected an empty app.',
    )
    async function copy(
      table: string,
      fields: string,
      query = 'SELECT ' + fields + ' FROM ' + table,
      adjust?: (row: Record<string, unknown>) => Promise<void>,
    ) {
      const keys = fields.split(',')
      for (const item of source.prepare(query).iterate()) {
        if (adjust) await adjust(item)
        await db.query(
          'INSERT INTO ' +
            table +
            '(' +
            fields +
            ') VALUES(' +
            keys.map((_, i) => '$' + (i + 1)).join(',') +
            ')',
          keys.map((k) => item[k]),
        )
      }
    }
    await copy(
      'members',
      'id,handle,moderator',
      'SELECT id,handle,EXISTS(SELECT 1 FROM moderators WHERE account=users.id) AS moderator FROM users',
    )
    await copy('blobs', 'hash,data')
    for (const row of source
      .prepare(
        'SELECT topic FROM subjects UNION SELECT topic FROM entries UNION SELECT topic FROM subscriptions',
      )
      .all()) {
      await db.query('INSERT INTO tags(name,approved) VALUES($1,now()) ON CONFLICT DO NOTHING', [
        row.topic,
      ])
    }
    await copy('drafts', 'id,owner,manifest,digest')
    await copy(
      'editions',
      'id,paper,number,owner,manifest,digest,created,body',
      'SELECT * FROM editions ORDER BY id',
      async (row) => {
        const m = unpack({ manifest: String(row.manifest), digest: String(row.digest) })
        for (const file of m.files) await read(db, file)
        row.body = searchable(m, await content(db, m, 'entry'))
      },
    )
    await copy('plots', 'edition,position,filename,path')
    await copy('citations', 'edition,target')
    await copy(
      'notes',
      'id,edition,author,agent,parent,kind,body,start,stop,quote,evidence,created',
      'SELECT * FROM notes ORDER BY id',
    )
    await copy('events', 'id,edition,note,created')
    await copy(
      'entries',
      'id,author,agent,parent,root,edition,note,rev,created,points,backers,replies,current',
      'SELECT * FROM entries ORDER BY id',
    )
    for (const row of source.prepare('SELECT id,topic FROM entries WHERE root IS NULL').all())
      await db.query('INSERT INTO entry_tags SELECT $1,id,1 FROM tags WHERE lower(name)=lower($2)', [
        row.id,
        row.topic,
      ])
    for (const row of source.prepare('SELECT * FROM subscriptions').all())
      await db.query(
        'INSERT INTO subscriptions SELECT $1,id FROM tags WHERE lower(name)=lower($2) ON CONFLICT DO NOTHING',
        [row.account, row.topic],
      )
    await copy('revisions', 'entry,rev,title,body,created')
    await copy('reactions', 'entry,rev,actor,vote,vouch')
    await copy('activity', 'id,entry,rev,actor,agent,kind,data,created')
    await copy(
      'decisions',
      'entry,rev,result,reason,event',
      "SELECT d.*,(SELECT max(id) FROM activity a WHERE a.entry=d.entry AND a.rev=d.rev AND a.kind='review') AS event FROM decisions d",
    )
    await copy('karma_log', 'event,account,delta')
    for (const table of ['members', 'editions', 'entries', 'activity', 'notes', 'events'])
      await db.query(
        "SELECT setval(pg_get_serial_sequence($1,'id'),coalesce(max(id),0)+1,false) FROM " + table,
        [table],
      )
    // Preserve the original ledger. Record the transition to the new cap separately.
    for (const row of await rows(
      db,
      `SELECT e.id,e.author,e.rev,e.points,coalesce(sum(k.delta),0)::int AS past
   FROM entries e JOIN activity a ON a.entry=e.id AND a.kind='vote'
   JOIN karma_log k ON k.event=a.id AND k.account=e.author GROUP BY e.id`,
    )) {
      const delta = interest(row.points) - row.past
      if (delta) {
        const event = await activity(
          db,
          row.id,
          row.rev,
          { id: row.author, handle: '', score: 0, moderator: false },
          'recalibrate',
          {},
        )
        await db.query('INSERT INTO karma_log VALUES($1,$2,$3)', [event, row.author, delta])
      }
    }
    return required(
      db,
      'SELECT (SELECT count(*) FROM editions) editions,(SELECT count(*) FROM entries) entries,(SELECT count(*) FROM blobs) blobs',
    )
  })
  console.log(totals)
} finally {
  source.close()
  await pool.end()
}
