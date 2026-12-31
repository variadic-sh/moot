import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'

// Tokens from `moot login`, one for each site, in a file only this user can read.
export function folder(env = process.env, platform = process.platform) {
  if (env.MOOT_CONFIG_DIR) return env.MOOT_CONFIG_DIR
  if (platform === 'win32') return join(env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'moot')
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'moot')
}
const file = (env) => join(folder(env), 'credentials.json')
function all(env) {
  try {
    return JSON.parse(readFileSync(file(env), 'utf8'))
  } catch (e) {
    if (e.code === 'ENOENT') return {}
    throw Error('Cannot read ' + file(env) + '. Fix or delete it, then run moot login.')
  }
}
export const saved = (origin, env = process.env) => all(env)[origin]
export function keep(origin, account, env = process.env) {
  const next = { ...all(env), [origin]: account },
    path = file(env)
  if (!account) delete next[origin]
  if (!Object.keys(next).length) return rmSync(path, { force: true })
  mkdirSync(folder(env), { recursive: true, mode: 0o700 })
  // Written beside the old one first, so that nothing ever reads half a file.
  const draft = path + '.' + process.pid
  writeFileSync(draft, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
  chmodSync(draft, 0o600)
  renameSync(draft, path)
}

function browse(url) {
  const [command, ...args] = { darwin: ['open'], win32: ['explorer'] }[process.platform] ?? ['xdg-open']
  spawn(command, [...args, url], { stdio: 'ignore', detached: true })
    .on('error', () => {})
    .unref()
}
export async function login(
  client,
  { say = console.error, open = process.stderr.isTTY && !process.env.SSH_CONNECTION } = {},
) {
  const { device, code, url, expires, interval } = await client.request('/api/login', {
    open: true,
    body: { name: 'moot on ' + hostname().split('.')[0] },
  })
  if (!url.startsWith(client.origin + '/login?') || !/^[A-Z]{4}-[A-Z]{4}$/.test(code))
    throw Error('Unexpected answer from ' + client.origin + '.')
  say('Your code is ' + code + '\n\nTo sign in, open this page and allow it:\n' + url)
  if (open) browse(url)
  for (const end = Date.now() + expires * 1000; Date.now() < end;) {
    await new Promise((done) => setTimeout(done, interval * 1000))
    const made = await client.request('/api/login/token', { open: true, body: { device } })
    if (made.pending) continue
    const before = saved(client.origin)
    keep(client.origin, made)
    // The one it replaces is no use to anyone now.
    if (before) await client.request('/api/logout', { token: before.token, body: {} }).catch(() => {})
    return { handle: made.handle, permissions: made.permissions }
  }
  throw Error('Nobody allowed it in time. Run moot login again.')
}
export async function logout(client) {
  const account = saved(client.origin)
  if (!account) return { handle: null }
  keep(client.origin, undefined)
  // Without an answer the token may still work, for whoever else has it.
  const revoked = await client.request('/api/logout', { token: account.token, body: {} }).then(
    () => true,
    (e) => e.status === 401,
  )
  return { handle: account.handle, revoked }
}
