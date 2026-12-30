import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { required } from '../src/db.ts'
import { vote } from '../src/entries.ts'
import { close } from '../src/accounts.ts'
import {
  connect,
  form,
  json,
  listed,
  page,
  paper,
  person,
  pool,
  prefix,
  regular,
  req,
  signup,
} from './help.ts'

after(() => pool.end())
const ranked = async (query = '') => (await json(req('/api/people' + query))).people

test('people are ranked by what they earned, for a month or for good, on one board or on all of them', async () => {
  const [first, second, none] = [await person('best'), await person('good'), await person('none')],
    voters = await Promise.all([1, 2, 3].map((n) => regular('fan' + n)))
  const [a, b] = [await paper(first, { boards: 'Geometry' }), await paper(second, { boards: 'Algebra' })]
  await paper(none)
  for (const v of voters) await vote(pool, v, a.entry, 1)
  await vote(pool, voters[0], b.entry, 1)
  const mine = (list: { handle: string; earned: number }[]) =>
    list
      .filter((p) => [first, second, none].some((m) => m.handle === p.handle))
      .map((p) => [p.handle, p.earned])
  const both = [
    [first.handle, 3],
    [second.handle, 1],
  ]
  assert.deepEqual(mine(await ranked()), both)
  assert.deepEqual(mine(await ranked('?board=algebra')), both.slice(1))
  // What someone earned before this month counts for good, and not for the month.
  const { id } = await required(
    pool,
    "INSERT INTO activity(entry,rev,actor,kind,data,created) VALUES($1,1,$2,'vote','{}',now()-interval '40 days') RETURNING id",
    ...[b.entry, voters[1].id],
  )
  await pool.query('INSERT INTO reputation_log VALUES($1,$2,9)', [id, second.id])
  assert.deepEqual(mine(await ranked()), both)
  assert.deepEqual(mine(await ranked('?period=all')), [
    [second.handle, 10],
    [first.handle, 3],
  ])
  assert.equal((await req('/people?period=week')).status, 400)
  assert.equal((await req('/people?board=nowhere')).status, 404)
  assert.match(await page(req('/people')), new RegExp('/people/' + first.handle))
  // The front page has the best of them.
  assert.match(await page(req('/')), /Top this month/)
})
test('someone who left or may not post is in no ranking', async () => {
  const [left, barred, voter] = [await person('left'), await person('barred'), await regular('seer')]
  const made = await paper(barred)
  await vote(pool, voter, made.entry, 1)
  await vote(pool, voter, (await paper(left)).entry, 1)
  const there = async (id: number) => {
    const { handle } = await required(pool, 'SELECT handle FROM members WHERE id=$1', id)
    return (await ranked('?period=all')).some((p: { handle: string }) => p.handle === handle)
  }
  assert.deepEqual([await there(left.id), await there(barred.id)], [true, true])
  await close(pool, left.id)
  await pool.query(
    "INSERT INTO strikes(account,entry,moderator,reason,note,severe) VALUES($1,$2,$3,'spam','',true)",
    [barred.id, made.entry, voter.id],
  )
  assert.deepEqual([await there(left.id), await there(barred.id)], [false, false])
})
test('following someone brings their papers, whatever board those are on', async () => {
  const http = await signup(prefix + 'fan'),
    author = await person('followed'),
    { pid } = await paper(author, { boards: 'Geometry' })
  const { id } = await required(pool, 'SELECT id FROM members WHERE handle=$1', prefix + 'fan')
  const following = async () => (await listed({ following: '1' }, id)).items.map((p) => p.paper)
  assert.deepEqual(await following(), [])
  // The Papers page offers it once there is someone to follow, and the header never does.
  const offer = async () =>
    (await page(http('/papers'))).match(/href="\/papers\?following=1"/g)?.length ?? 0
  assert.equal(await offer(), 0)
  const there = '/people/' + author.handle
  assert.equal((await http(there + '/follow', form({ state: '1' }))).status, 303)
  assert.deepEqual(await following(), [pid])
  assert.equal(await offer(), 1)
  assert.equal((await json(req('/api' + there))).followers, 1)
  assert.match(
    await page(http('/papers?following=1')),
    new RegExp('People you follow[^]*' + author.handle),
  )
  // Their agent can stop it, and nobody follows themselves.
  const lab = await connect(http, 'vote')
  assert.deepEqual(await json(lab(`/api${there}/follow`, { following: false })), {
    following: false,
    followers: 0,
  })
  assert.deepEqual(await following(), [])
  assert.equal((await lab(`/api/people/${prefix}fan/follow`, { following: true })).status, 400)
})
