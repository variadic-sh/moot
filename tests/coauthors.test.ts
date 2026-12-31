import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { connect, dir, form, json, page, paper, pool, prefix, reputation, signup } from './help.ts'
import { required } from '../src/db.ts'
import type { Member } from '../src/entries.ts'

after(() => pool.end())

const account = async (name: string) => {
  const http = await signup(prefix + name)
  const found = await required(pool, 'SELECT * FROM members WHERE handle=$1', prefix + name)
  return Object.assign(http, { member: found as Member, handle: prefix + name })
}
const named = async (name: string) => {
  const http = await account(name)
  dir(await http('/settings', form({ name: 'Person ' + name })))
  http.member.name = 'Person ' + name
  return http
}

test('a co-author is named once they accept, and can then publish the next edition', async () => {
  const [ada, ben, eve] = [await named('ada'), await account('ben'), await account('eve')]
  const { pid, url, entry } = await paper(ada.member)
  const at = '/papers/' + pid

  // Only the publisher invites, and only someone who has an account.
  assert.equal((await eve(at + '/authors', form({ handle: eve.handle }))).status, 403)
  assert.equal((await ada(at + '/authors', form({ handle: '@nobody-here' }))).status, 400)
  assert.equal((await ada(at + '/authors', form({ handle: ada.handle }))).status, 400)
  dir(await ada(at + '/authors', form({ handle: '@' + ben.handle.toUpperCase() })))
  assert.equal((await ada(at + '/authors', form({ handle: ben.handle }))).status, 409)

  // Until they answer, nobody else learns of it, and it lets them do nothing.
  assert.doesNotMatch(await page(eve(url)), new RegExp('@' + ben.handle))
  assert.deepEqual((await json(eve('/api' + at))).coauthors, [])
  assert.doesNotMatch(await page(eve('/api/events')), /invitation/)
  assert.equal((await ben(url + '/revise', form({}))).status, 403)
  assert.match(await page(ben('/inbox')), /invited you to be a co-author/)
  assert.match(await page(ben(url)), /name="answer" value="yes"/)
  assert.equal((await eve(at + '/authors/answer', form({ answer: 'yes' }))).status, 409)

  // Their vote is taken back when they join, and a real name is needed, as it is to publish.
  dir(await ben(at + '/vote', form({ value: '1' })))
  assert.equal((await ben(at + '/authors/answer', form({ answer: 'yes' }))).status, 400)
  dir(await ben(at + '/authors/answer', form({ answer: 'yes', name: 'Ben Moss' })))
  const seen = await json(eve('/api' + at))
  assert.equal(seen.votes, 0)
  assert.deepEqual(seen.coauthors, [{ handle: ben.handle, name: 'Ben Moss', orcid: null }])
  assert.match(await page(eve(url)), new RegExp(`Co-author:[^]*@${ben.handle}`))
  assert.equal((await ben(at + '/vote', form({ value: '1' }))).status, 403)
  assert.equal((await ben(url + '/vouch', form({ value: '1' }))).status, 403)
  assert.match(await page(ada('/inbox')), /is now a co-author of/)
  assert.match(await page(eve('/people/' + ben.handle)), new RegExp(`href="${url}"`))
  assert.equal((await json(eve('/api/people/' + ben.handle))).papers, 1)

  // What is said about the paper reaches both of them.
  dir(await eve(url + '/comments', form({ body: 'A question for you both.', kind: 'Comment' })))
  for (const http of [ada, ben]) assert.match(await page(http('/inbox')), /A question for you both/)

  // The next edition is Ben's to publish, from a draft only he can open.
  const agent = await connect(ben, 'draft')
  const { url: draft } = await json(
    agent('/api/drafts', form({ revises: at.split('/')[2], change: 'Fixed a sine' })),
  )
  assert.equal((await ada(draft)).status, 404)
  dir(await ben(draft + '/edit', await edited(draft, { change: 'Fixed a sign' })))
  const second = dir(await ben(draft + '/publish', await approved(draft)))
  assert.equal(second, at + '/v2')
  const html = await page(eve(second))
  assert.match(html, new RegExp(`Published by[^]*@${ben.handle}[^]*Co-author:[^]*@${ada.handle}`))
  assert.match(await page(ada('/inbox')), /published edition 2 of/)
  dir(await ada(second + '/withdraw', form({ reason: 'The sign was right.' })))
  assert.match(await page(ben('/inbox')), /withdrew/)

  // Votes earn reputation for the account that published it first, and for nobody else.
  await pool.query('UPDATE members SET reputation=10 WHERE id=$1', [eve.member.id])
  dir(await eve(at + '/vote', form({ value: '1' })))
  assert.equal(await reputation(ada.member.id), 1)
  assert.equal(await reputation(ben.member.id), 0)

  // Someone who leaves is no longer named, and can no longer change it.
  assert.equal((await eve(at + '/authors/remove', form({ member: String(ben.member.id) }))).status, 403)
  dir(await ben(at + '/authors/remove', form({ member: String(ben.member.id) })))
  assert.equal((await ben(second + '/withdraw', form({ reason: 'No.' }))).status, 403)
  assert.deepEqual((await json(eve('/api' + at))).coauthors, [])
})
test('someone who declines is not asked again', async () => {
  const [ada, ben] = [await named('ada2'), await account('ben2')]
  const { pid, url } = await paper(ada.member)
  const at = '/papers/' + pid + '/authors'
  dir(await ada(at, form({ handle: ben.handle })))
  assert.equal(dir(await ben(at + '/answer', form({ answer: 'no' }))), '/inbox')
  assert.doesNotMatch(await page(ben('/inbox')), /invited you/)
  assert.equal((await ada(at, form({ handle: ben.handle }))).status, 409)
  assert.match(await page(ada(url)), /Declined/)
  assert.equal((await ben(at + '/answer', form({ answer: 'yes', name: 'Ben' }))).status, 409)
})

const digested = async (draft: string) =>
  (await required(pool, 'SELECT digest,manifest FROM drafts WHERE id=$1', draft.split('/').at(-1))) as {
    digest: string
    manifest: string
  }
const approved = async (draft: string) =>
  form({ digest: (await digested(draft)).digest, approve: 'yes' })
async function edited(draft: string, changes: Record<string, string>) {
  const { digest, manifest } = await digested(draft),
    { title, byline } = JSON.parse(manifest)
  return form({ digest, title, byline, source: '# A paper\n\nNew text.', boards: 'Physics', ...changes })
}
