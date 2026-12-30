import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout } from 'node:timers/promises'
import { entry, review, vote, vouch } from '../src/entries.ts'
import { answer } from '../src/coauthors.ts'
import { hash, nonce, required } from '../src/db.ts'
import { allowance } from '../src/limits.ts'
import { decide, remove } from '../src/moderation.ts'
import { comment, publish } from '../src/paper.ts'
import { interest, judgement, level, progress } from '../src/reputation.ts'
import { paper, person, pool, regular, reputation } from './help.ts'

after(() => pool.end())

test('votes never stand in for a review, and a reversal is exact', async () => {
  const author = await person('author'),
    moderator = await person('moderator', true),
    others = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => regular('voter' + n)))
  const made = await paper(author),
    { entry: id } = made
  await Promise.all(others.map((user) => vote(pool, user, id, 1)))
  assert.equal((await entry(pool, id)).points, 6)
  assert.equal(await reputation(author.id), 6)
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
  assert.equal(await reputation(others[0].id), 8)
  await assert.rejects(vouch(pool, others[0], id, 1, 0), /decided/)
  await review(pool, moderator, id, 1, { result: 'open', reason })
  assert.equal(await reputation(author.id), 6)
  assert.equal(await reputation(others[0].id), 10)
})
test('a new edition keeps its votes and needs new vouches', async () => {
  const author = await person('editor'),
    reader = await regular('reader')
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
  assert.equal(await reputation(author.id), 1)
  await vote(pool, reader, id, 0)
  assert.equal(await reputation(author.id), 0)
})
test('a vote earns reputation only from someone with standing, and only so often for one author', async () => {
  const author = await person('farmer'),
    spare = await person('spare'),
    friend = await regular('friend')
  const made = []
  for (let n = 0; n < 7; n++) made.push((await paper(author, { source: '# Crop ' + n })).entry)
  for (const id of made) await vote(pool, spare, id, 1)
  assert.equal(await reputation(author.id), 0)
  for (const id of made) await vote(pool, friend, id, 1)
  assert.deepEqual([await reputation(author.id), (await entry(pool, made[6])).points], [4, 2])
  // Taking a vote back takes back what it earned, whatever its voter has become since.
  await pool.query('UPDATE members SET reputation=0 WHERE id=$1', [friend.id])
  for (const id of made) await vote(pool, friend, id, 0)
  assert.equal(await reputation(author.id), 0)
})
test('one person has one vote, whichever of their agents sends it', async () => {
  const author = await person('one'),
    voter = await person('voter')
  const { entry: id, pid } = await paper(author)
  await assert.rejects(vote(pool, author, id, 1), /your own/)
  await assert.rejects(vote(pool, voter, id, 5), /Invalid vote/)
  await Promise.all(
    Array.from({ length: 8 }, (_, n) => vote(pool, { ...voter, agent: 'agent-' + n }, id, 1)),
  )
  assert.equal((await entry(pool, id)).points, 1)
  // A paper only goes up. A comment goes both ways.
  await assert.rejects(vote(pool, voter, id, -1), /only be voted up/)
  assert.equal((await entry(pool, id)).points, 1)
  const said = await comment(pool, author, pid, { body: 'Under it' })
  await vote(pool, voter, said, 1)
  await vote(pool, voter, said, -1)
  assert.equal((await entry(pool, said)).points, -1)
})
test('someone with more reputation has a vote that is worth more, and each vote is worth less than the one before', async () => {
  const author = await person('weighed'),
    { entry: id, pid } = await paper(author)
  await vote(pool, await person('plain'), id, 1)
  assert.equal(await reputation(author.id), 0)
  await vote(pool, await person('senior', false, 100), id, 1)
  assert.equal(await reputation(author.id), 2)
  const fellow = await person('fellow', false, 1000)
  await vote(pool, fellow, id, 1)
  assert.equal(await reputation(author.id), 5)
  // Turning a vote around takes back what it was worth, and then as much again.
  const said = await comment(pool, author, pid, { body: 'Under it' })
  await vote(pool, fellow, said, 1)
  assert.equal(await reputation(author.id), 8)
  await vote(pool, fellow, said, -1)
  assert.deepEqual([(await entry(pool, said)).points, await reputation(author.id)], [-1, 2])
  assert.deepEqual([-50, -2, 0, 10, 20, 40, 1000].map(interest), [-3, -2, 0, 10, 15, 20, 43])
})
test('people reach a level by their reputation, or the second one with an ORCID iD', () => {
  const name = (reputation: number, orcid: string | null = null) => level({ reputation, orcid }).name
  assert.deepEqual(
    [0, 9, 10, 99, 100, 1000].map((n) => name(n)),
    [...['New', 'New', 'Contributor', 'Contributor', 'Senior', 'Fellow']],
  )
  assert.deepEqual([name(0, 'x'), name(100, 'x'), name(-1, 'x')], ['Contributor', 'Senior', 'New'])
  assert.deepEqual(progress({ reputation: 55 }).next, {
    ...{ name: 'Senior', from: 100, votes: 2, left: 45, part: 0.5 },
  })
  assert.equal(progress({ reputation: 1000 }).next, undefined)
})
test('citing someone earns them reputation once for each person who does, while a citation is left', async () => {
  const [cited, citing, moderator, judge] = [
    await person('cited'),
    await regular('citing'),
    await person('remover', true),
    await person('appeals', true),
  ]
  const [one, two] = [await paper(cited), await paper(cited, { source: '# Two' })]
  const refs = (...list: { url: string }[]) => ({ refs: list.map((s) => s.url).join('\n') })
  // Someone new earns nobody anything, and neither does an author who cites their own work.
  await paper(await person('stranger'), refs(one))
  await paper(cited, { source: '# Self', ...refs(one) })
  assert.equal(await reputation(cited.id), 0)
  const first = await paper(citing, refs(one, two)),
    second = await paper(citing, { source: '# Again', ...refs(two) })
  assert.equal(await reputation(cited.id), 5)
  await paper(await regular('other-citer'), refs(one))
  assert.equal(await reputation(cited.id), 10)
  // It lasts until the last paper by that person that cites them is gone, and comes back with one.
  await remove(pool, moderator, first.entry, { reason: 'spam', strike: 'strike' })
  assert.equal(await reputation(cited.id), 10)
  await remove(pool, moderator, second.entry, { reason: 'spam' })
  assert.equal(await reputation(cited.id), 5)
  const { id: strike } = await required(pool, 'SELECT id FROM strikes WHERE entry=$1', first.entry)
  await decide(pool, judge, strike, { decision: 'lift', answer: 'A mistake' })
  assert.equal(await reputation(cited.id), 10)
  // A cited paper that is taken down earns nothing. The first one also had the other citation.
  await remove(pool, moderator, one.entry, { reason: 'copyright' })
  assert.equal(await reputation(cited.id), 5)
})
test('a reference added in a later edition counts, and one between co-authors stops counting', async () => {
  const [cited, citing] = [await person('later'), await regular('editor2')]
  const source = await paper(cited),
    made = await paper(citing, { source: '# Growing' })
  assert.equal(await reputation(cited.id), 0)
  const manifest = JSON.stringify({
    ...{ ...made.m, version: 2, previous: made.row.digest, change: 'A reference' },
    references: [{ target: source.url, label: source.url }],
  })
  await pool.query('INSERT INTO drafts(id,owner,manifest,digest) VALUES($1,$2,$3,$4)', [
    ...['r' + made.entry, citing.id, manifest, hash(manifest)],
  ])
  await publish(pool, citing, 'r' + made.entry, hash(manifest))
  assert.equal(await reputation(cited.id), 5)
  await pool.query('INSERT INTO coauthors(entry,member) VALUES($1,$2)', [made.entry, cited.id])
  await answer(pool, cited, made.pid, true, cited.name)
  assert.equal(await reputation(cited.id), 0)
})
test('what a citation earned comes back with it, whatever has become of the one who made it', async () => {
  const cited = await person('cited3'),
    other = await person('cited4'),
    citing = await person('citer3', false, 8),
    moderator = await person('remover3', true),
    judge = await person('appeals3', true)
  const [one, two] = [await paper(cited), await paper(other)]
  const liked = await paper(citing, { source: '# Liked' })
  for (const n of [1, 2]) await vote(pool, await regular('fan3' + n), liked.entry, 1)
  const made = [
    await paper(citing, { source: '# First', refs: one.url }),
    await paper(citing, { source: '# Second', refs: two.url }),
  ]
  const earned = async () => [await reputation(cited.id), await reputation(other.id)]
  assert.deepEqual(await earned(), [5, 5])
  const reason = { reason: 'spam', strike: 'strike' } as const
  for (const { entry } of [...made, liked]) await remove(pool, moderator, entry, reason)
  assert.deepEqual([await reputation(citing.id), ...(await earned())], [8, 0, 0])
  for (const { entry } of made) {
    const { id } = await required(pool, 'SELECT id FROM strikes WHERE entry=$1', entry)
    await decide(pool, judge, id, { decision: 'lift', answer: 'A mistake' })
  }
  assert.deepEqual(await earned(), [5, 5])
})
test('a vote for a paper never holds up one for a comment under it', async () => {
  const author = await person('busy'),
    first = await regular('busy1'),
    second = await regular('busy2')
  const { entry: id, pid } = await paper(author)
  const said = await comment(pool, author, pid, { body: 'Under it' })
  // The vote for the paper has its row and waits here, as it would for any other vote that is being counted.
  const held = await pool.connect()
  await held.query('SELECT pg_advisory_lock(74126,$1)', [first.id])
  const waiting = vote(pool, first, id, 1)
  try {
    await setTimeout(300)
    const done = await Promise.race([vote(pool, second, said, 1), setTimeout(3000)])
    assert.equal(done?.points, 1)
  } finally {
    await held.query('SELECT pg_advisory_unlock(74126,$1)', [first.id])
    held.release()
  }
  assert.equal((await waiting).points, 1)
})
test('one person cannot give another enough to count', async () => {
  const [fan, friend] = [await regular('fan'), await person('favorite')]
  const made = []
  for (let n = 0; n < 6; n++) made.push(await paper(friend, { source: '# Work ' + n }))
  for (let n = 0; n < 2; n++)
    await paper(fan, { source: '# Praise ' + n, refs: made.map((m) => m.url).join('\n') })
  // At once, each of these would find room if they did not wait for each other.
  await Promise.all(made.map((m) => vote(pool, fan, m.entry, 1)))
  assert.equal(await reputation(friend.id), 9)
  assert.equal(level({ reputation: 9 }).name, 'New')
})
test('taking something down after a review, or a review after votes, never takes the same points twice', async () => {
  const author = await person('twice'),
    moderator = await person('arbiter', true),
    judge = await person('appeals2', true),
    others = await Promise.all([1, 2, 3].map((n) => regular('twice' + n)))
  const { entry: id, pid } = await paper(author)
  for (const user of others) await vote(pool, user, id, 1)
  const reason = 'Test'
  await review(pool, moderator, id, 1, { result: 'overturned', reason })
  assert.equal(await reputation(author.id), -24)
  await remove(pool, moderator, id, { reason: 'other', strike: 'strike' })
  assert.equal(await reputation(author.id), -24)
  const { id: strike } = await required(pool, 'SELECT id FROM strikes WHERE entry=$1', id)
  await decide(pool, judge, strike, { decision: 'lift', answer: 'Back' })
  assert.equal(await reputation(author.id), -24)
  await review(pool, moderator, id, 1, { result: 'open', reason })
  assert.equal(await reputation(author.id), 3)
  for (const user of others) await vote(pool, user, id, 0)
  assert.equal(await reputation(author.id), 0)
  // What votes cost stays when the work goes.
  const said = await comment(pool, author, pid, { body: 'Under it' })
  for (const user of others) await vote(pool, user, said, -1)
  await remove(pool, moderator, said, { reason: 'other' })
  assert.equal(await reputation(author.id), -3)
})
test('what new accounts publish and say starts lower until someone established votes for it', async () => {
  const place = async (id: number) =>
    required(
      pool,
      'SELECT hot::float8,heat(created,0)::float8 AS plain,vetted,talk FROM entries WHERE id=$1',
      id,
    )
  const { entry: fresh, pid } = await paper(await person('fresh')),
    { entry: known } = await paper(await regular('known'))
  const [low, level] = [await place(fresh), await place(known)]
  assert.deepEqual([low.vetted, level.vetted], [false, true])
  assert.equal(Math.round(level.hot - low.hot), 14)
  await comment(
    pool,
    await person('chatty'),
    pid,
    { body: 'Nice', nonce: nonce(8) },
    undefined,
    nonce(8),
  )
  assert.equal((await place(fresh)).talk, 5)
  await vote(pool, await person('nobody'), fresh, 1)
  assert.equal((await place(fresh)).vetted, false)
  await vote(pool, await regular('somebody'), fresh, 1)
  const up = await place(fresh)
  assert.equal(up.vetted, true)
  assert(up.hot > level.hot)
})
test('a paper people liked makes room for another, and one a review overturned takes two', async () => {
  const author = await person('prolific'),
    reader = await regular('judge'),
    moderator = await person('overturner', true)
  const { entry: one } = await paper(author, { source: '# One' })
  await paper(author, { source: '# Two' })
  const used = async () => (await allowance(pool, author)).papers.used
  assert.equal(await used(), 2)
  await vote(pool, reader, one, 1)
  assert.equal(await used(), 1)
  const reason = 'Test'
  await review(pool, moderator, one, 1, { result: 'overturned', reason })
  assert.equal(await used(), 3)
  await review(pool, moderator, one, 1, { result: 'open', reason })
  assert.equal(await used(), 1)
})
test('a verdict outweighs any amount of attention', () => {
  for (let points = -1000; points <= 1000; points++)
    for (const paper of [true, false]) {
      assert.ok(Math.min(0, interest(points)) + judgement(paper, -1).author < 0)
      assert.ok(interest(points) + judgement(paper, 1).author > 0)
    }
})
