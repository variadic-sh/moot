import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { dir, form, json, page, pool, prefix, req, signup } from './help.ts'

after(() => pool.end())

// Every run is a visitor of its own, so that none is refused for what an earlier one did.
const start = () => json(req('/api/login', { name: 'openken on a laptop' }, { 'x-real-ip': prefix }))
const poll = (device: string) => req('/api/login/token', { device })

test('the command gets a token once someone signed in allows its code, and only once', async () => {
  const http = await signup(prefix + 'login')
  const { device, code, url } = await start()
  assert.match(code, /^[B-Z]{4}-[B-Z]{4}$/)
  assert.equal((await poll(device)).status, 202)
  assert.equal(dir(await req(url)), '/signin?next=' + encodeURIComponent(url))
  const asked = await page(http(url))
  assert(asked.includes('>' + code + '<') && asked.includes('value="openken on a laptop"'))
  const answer = { code, name: 'Laptop', permissions: ['comment', 'draft'], days: '90', answer: 'allow' }
  assert.equal((await http('/login', form({ ...answer, permissions: [] }))).status, 400)
  assert.match(await page(http('/login', form(answer))), /You’re signed in/)
  assert.equal((await http('/login', form(answer))).status, 404)
  const made = await json(poll(device))
  assert.deepEqual([made.handle, made.permissions], [prefix + 'login', ['comment', 'draft']])
  assert.equal((await poll(device)).status, 404)

  const headers = { authorization: 'Bearer ' + made.token }
  assert.equal((await json(req('/api/me', undefined, headers))).token, 'Laptop')
  assert.equal((await req('/api/logout', {}, headers)).status, 200)
  assert.equal((await req('/api/me', undefined, headers)).status, 401)
})
test('a code that is refused, wrong, or old gives nothing', async () => {
  const http = await signup(prefix + 'refuses')
  const no = await start()
  assert.match(await page(http('/login', form({ code: no.code, answer: 'deny' }))), /got no access/)
  assert.equal((await poll(no.device)).status, 403)
  assert.equal((await poll(no.device)).status, 404)

  const old = await start()
  await pool.query("UPDATE logins SET expires=now()-interval '1 second'")
  assert.match(await page(http(old.url)), /wrong or has expired/)
  assert.equal((await poll(old.device)).status, 404)
  // The long code is worth a token, so the database holds only its hash.
  const { device } = await start()
  const { rows } = await pool.query('SELECT device FROM logins WHERE device=$1', [device])
  assert.equal(rows.length, 0)
})
test('codes cannot be guessed or asked for without end', async () => {
  const http = await signup(prefix + 'guesses')
  const tries = []
  for (let n = 0; n < 31; n++) tries.push((await http('/login?code=BBBB-BBBB')).status)
  assert.deepEqual([tries[0], tries[29], tries[30]], [200, 200, 429])
  const from = { 'x-real-ip': prefix + '-2' }
  const asks = []
  for (let n = 0; n < 21; n++) asks.push((await req('/api/login', { name: 'x' }, from)).status)
  assert.deepEqual([asks[0], asks[19], asks[20]], [201, 201, 429])
})
