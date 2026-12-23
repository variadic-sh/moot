import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { getMigrations } from 'better-auth/db/migration'
import { options } from '../src/auth.ts'
import { database, hash, nonce, required, rows } from '../src/db.ts'
import { migrate } from '../scripts/migrate.ts'
import { comments, paperEntry } from '../src/entries.ts'
import { pool } from './help.ts'

after(() => pool.end())

// A database as it was before boards: a paper on a tag, with a margin note, a reply to it, and a vote.
test('an older database keeps its papers, comments, votes, and tags', async () => {
  const name = 'old_' + nonce(6),
    url = new URL(process.env.TEST_DATABASE_URL!.replace('@/', '@localhost/'))
  url.pathname = '/' + name
  await pool.query('CREATE DATABASE ' + name)
  const old = database(url.href.replace('@localhost/', '@/'))
  try {
    await (await getMigrations(options(old))).runMigrations()
    await old.query(await readFile(new URL('../migrations/0001-first.sql', import.meta.url), 'utf8'))
    const manifest = JSON.stringify({
      schema: 2,
      paper: 'a'.repeat(16),
      version: 1,
      title: 'Old',
      byline: 'A. Example',
      tags: ['Tides', 'Physics'],
      files: [],
    })
    await old.query(`INSERT INTO members(id,handle,score) VALUES(1,'ann',0),(2,'bo',0)`)
    await old.query(`INSERT INTO tags(name,approved) VALUES('Tides',now())`)
    await old.query(
      `INSERT INTO editions(id,paper,number,owner,manifest,digest,body) VALUES(1,$1,1,1,$2,$3,'Old')`,
      ['a'.repeat(16), manifest, hash(manifest)],
    )
    await old.query(
      `INSERT INTO notes(id,edition,author,kind,body,start,stop,quote) VALUES(1,1,2,'Question','Why?',0,3,'Old')`,
    )
    await old.query(
      `INSERT INTO entries(id,author,edition,note,parent,root,points,replies) VALUES(10,1,1,NULL,NULL,NULL,1,2),(11,2,NULL,1,10,10,0,0),(12,1,NULL,NULL,11,10,0,0)`,
    )
    await old.query(
      `INSERT INTO revisions(entry,rev,title,body) VALUES(10,1,'Old','Text'),(11,1,'','Why?'),(12,1,'','Because.')`,
    )
    await old.query(`INSERT INTO reactions(entry,rev,actor,vote) VALUES(10,1,2,1)`)
    await old.query(
      `INSERT INTO entry_tags SELECT 10,id,row_number() OVER (ORDER BY name DESC) FROM tags WHERE name IN ('Tides','Physics')`,
    )

    await migrate(old)
    await migrate(old)
    const paper = await paperEntry(old, 'a'.repeat(16), 2)
    assert.deepEqual([paper.id, paper.rev, paper.points, paper.vote, paper.replies], [10, 1, 1, 1, 2])
    assert.deepEqual(
      (paper.boards as { slug: string }[]).map((b) => b.slug),
      ['tides', 'physics'],
    )
    const list = (await comments(old, 10)).comments
    assert.deepEqual(
      list.map((n) => [n.id, n.parent, n.kind, n.quote, n.body]),
      [
        [11, 10, 'Question', 'Old', 'Why?'],
        [12, 11, 'Comment', null, 'Because.'],
      ],
    )
    assert.equal((await required(old, `SELECT field FROM boards WHERE slug='tides'`)).field, 'Other')
    assert.deepEqual(
      (await rows(old, 'SELECT name FROM migrations ORDER BY name')).map((r) => r.name),
      readdirSync(new URL('../migrations/', import.meta.url)).sort(),
    )
  } finally {
    await old.end()
    await pool.query('DROP DATABASE ' + name)
  }
})
