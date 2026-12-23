import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { entry, review, vote, vouch } from '../src/entries.ts'
import { interest, judgement } from '../src/reputation.ts'
import { paper, person, pool, reputation } from './help.ts'

after(() => pool.end())

test('votes earn a bounded amount, never stand in for a review, and a reversal is exact', async () => {
  const author = await person('author'),
    moderator = await person('moderator', true),
    others = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => person('voter' + n)))
  const made = await paper(author),
    { entry: id } = made
  await Promise.all(others.map((user) => vote(pool, user, id, 1)))
  assert.equal((await entry(pool, id)).points, 6)
  assert.equal(await reputation(author.id), 3)
  await vouch(pool, others[0], id, 1, 1)
  await assert.rejects(
    review(pool, { ...others[0], moderator: true }, id, 1, { result: 'supported', reason: 'Test' }),
    /took no part/,
  )
  await assert.rejects(
    review(pool, others[1], id, 1, { result: 'supported', reason: 'Test' }),
    /Moderator/,
  )
  const reason = 'Evidence submitted'
  await review(pool, moderator, id, 1, { result: 'overturned', reason })
  assert.equal(await reputation(author.id), -24)
  assert.equal(await reputation(others[0].id), -2)
  await assert.rejects(vouch(pool, others[0], id, 1, 0), /decided/)
  await review(pool, moderator, id, 1, { result: 'open', reason })
  assert.equal(await reputation(author.id), 3)
  assert.equal(await reputation(others[0].id), 0)
})
test('a new edition keeps its votes and needs new vouches', async () => {
  const author = await person('editor'),
    reader = await person('reader')
  const { entry: id, m, row } = await paper(author)
  await vote(pool, reader, id, 1)
  await vouch(pool, reader, id, 1, 1)
  const { rows } = await pool.query(
    "INSERT INTO drafts(id,owner,manifest,digest) SELECT $1,$2,x,encode(sha256(convert_to(x,'UTF8')),'hex') FROM (SELECT $3::text AS x) t RETURNING id,digest",
    ['n' + id, author.id, JSON.stringify({ ...m, version: 2, previous: row.digest, change: 'More' })],
  )
  await paper(author, { change: 'More', digest: rows[0].digest }, rows[0].id)
  const now = await entry(pool, id, reader.id)
  assert.deepEqual([now.rev, now.points, now.vote, now.backers], [2, 1, 1, 0])
  await assert.rejects(vouch(pool, reader, id, 1, 1), /newer edition/)
  await vote(pool, reader, id, 0)
  assert.equal(await reputation(author.id), 0)
})
test('one person has one vote, whichever of their agents sends it', async () => {
  const author = await person('one'),
    voter = await person('voter')
  const { entry: id } = await paper(author)
  await assert.rejects(vote(pool, author, id, 1), /your own/)
  await assert.rejects(vote(pool, voter, id, 5), /Invalid vote/)
  await Promise.all(
    Array.from({ length: 8 }, (_, n) => vote(pool, { ...voter, agent: 'agent-' + n }, id, 1)),
  )
  assert.equal((await entry(pool, id)).points, 1)
  await vote(pool, voter, id, -1)
  assert.equal((await entry(pool, id)).points, -1)
})
test('a verdict outweighs any amount of attention', () => {
  for (let points = -1000; points <= 1000; points++)
    for (const paper of [true, false]) {
      assert.ok(interest(points) + judgement(paper, -1, points).author < 0)
      assert.ok(interest(points) + judgement(paper, 1, points).author > 0)
    }
})
