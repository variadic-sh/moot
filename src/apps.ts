import { createHmac, timingSafeEqual } from 'node:crypto'
import { lookup } from 'node:dns'
import https from 'node:https'
import { BlockList, isIP, type LookupFunction } from 'node:net'

// An app that wants to act for someone says who it is in one of two ways. It goes by the address of a document about
// itself, or it registers here first, and then goes by what it said, signed. So nothing is kept about any app.
export type App = { name: string; backs: string[] }

const device = ['localhost', '127.0.0.1', '[::1]']
// What a browser opens by itself, or runs, and what opens an address on another machine.
const elsewhere =
  /^(?:about|blob|data|file|filesystem|ftp|https?|javascript|vbscript|view-source|wss?|afp|davs?|facetime|feed|geo|intent|ldaps?|mailto|market|ms-.*|nfs|rdp|search.*|sftp|sms|smb|ssh|tel|telnet|vnc|web\+.*|webcals?):$/
// Who gets the answer at an address: a site, by its name, or an app on the same device, which has none. Some
// addresses may not be used.
export function reaches(back: string) {
  const url = back.length <= 500 && !back.includes('#') && URL.canParse(back) ? new URL(back) : null
  if (!url || url.username || url.password) return
  if (url.protocol === 'https:' && /^[a-z0-9.-]+$/.test(url.hostname)) return { url, site: url.hostname }
  if (
    url.protocol === 'http:'
      ? device.includes(url.hostname)
      : !elsewhere.test(url.protocol) && url.href.startsWith(url.protocol + '/')
  )
    return { url, site: null }
}
// An app on someone's computer takes whichever port is free that day.
export function listed(app: App, back: string) {
  const free = (text: string) => {
    const url = new URL(text)
    if (url.protocol === 'http:') url.port = ''
    return url.href
  }
  return app.backs.some(
    (known) => known === back || (!reaches(back)?.site && free(known) === free(back)),
  )
}
function described(said: unknown): App | undefined {
  const { client_name: name, redirect_uris: backs } = (said ?? {}) as Record<string, unknown>
  if (!Array.isArray(backs) || !backs.length || backs.length > 20) return
  if (!backs.every((back) => typeof back === 'string' && reaches(back))) return
  return { name: typeof name === 'string' ? name.replace(/\s+/g, ' ').trim().slice(0, 70) : '', backs }
}

const proof = (body: string) =>
  createHmac('sha256', process.env.BETTER_AUTH_SECRET!)
    .update('app ' + body)
    .digest('base64url')
export function register(said: unknown) {
  const app = described(said)
  if (!app) return
  const body = Buffer.from(JSON.stringify([app.name, ...app.backs])).toString('base64url')
  // It is part of an address from now on.
  return body.length <= 2000 ? { ...app, id: body + '.' + proof(body) } : undefined
}
function registered(id: string): App | undefined {
  const [body, sent = ''] = id.split('.'),
    [mine, theirs] = [proof(body), sent].map((text) => Buffer.from(text))
  if (mine.length !== theirs.length || !timingSafeEqual(mine, theirs)) return
  const [name, ...backs] = JSON.parse(Buffer.from(body, 'base64url').toString())
  return { name, backs }
}

// The addresses of machines anyone can reach. The rest are this server's own network, or nobody's.
const anyone = new BlockList(),
  inside = new BlockList()
anyone.addSubnet('2000::', 3, 'ipv6')
for (const net of ['2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20'])
  inside.addSubnet(net.split('/')[0], Number(net.split('/')[1]), 'ipv6')
for (const net of [
  ...['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12'],
  ...['192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15'],
  ...['198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3'],
])
  inside.addSubnet(net.split('/')[0], Number(net.split('/')[1]), 'ipv4')
export const outside = (address: string) =>
  isIP(address) === 4
    ? !inside.check(address, 'ipv4')
    : isIP(address) === 6 && anyone.check(address, 'ipv6') && !inside.check(address, 'ipv6')
// Finds a name for a connection, which then goes to one of the addresses this checked and to no other.
export const find: LookupFunction = (host, options, done) =>
  lookup(host, { ...options, all: true }, (error, found = []) => {
    const good = found.filter(({ address }) => outside(address))
    if (!good.length) done(error ?? Error(host + ' is not on the public internet.'), '')
    else if (options.all) done(null, good)
    else done(null, good[0].address, good[0].family)
  })
const get = (url: string) =>
  new Promise<unknown>((resolve, reject) => {
    const signal = AbortSignal.timeout(5000)
    // Node says nothing when a site answers in some other protocol, so the time runs out here too.
    signal.addEventListener('abort', () => reject(Error('It took too long.')))
    https
      .get(
        url,
        {
          lookup: find,
          headers: { Accept: 'application/json', 'User-Agent': 'research-index/1.0' },
          signal,
        },
        async (res) => {
          try {
            // A redirect could lead anywhere, so it is not followed.
            if (res.statusCode !== 200) throw Error('It answered ' + res.statusCode + '.')
            const parts: Buffer[] = []
            let size = 0
            for await (const part of res) {
              size += part.length
              if (size > 65536) throw Error('It is too long.')
              parts.push(part)
            }
            resolve(JSON.parse(Buffer.concat(parts).toString()))
          } catch (error) {
            res.destroy()
            reject(error)
          }
        },
      )
      .on('error', reject)
  })
const kept = new Map<string, { app: App; until: number }>()
async function published(id: string): Promise<App | undefined> {
  const url = new URL(id)
  // Its own name, spelled one way, and nothing that points at a machine or a port.
  if (
    url.href !== id ||
    url.port ||
    url.pathname === '/' ||
    !/^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]/.test(url.hostname)
  )
    return
  if (url.username || url.password || url.hash) return
  const had = kept.get(id)
  if (had && had.until > Date.now()) return had.app
  const said = await get(id).catch((error: Error) =>
    console.error('App', url.hostname, JSON.stringify(error.message)),
  )
  const app =
    (said as { client_id?: unknown } | undefined)?.client_id === id ? described(said) : undefined
  if (!app) return
  if (kept.size >= 500) kept.clear()
  kept.set(id, { app, until: Date.now() + 600000 })
  return app
}
export async function known(id: string) {
  if (id.length > 2100) return
  return /^https:/.test(id) ? (URL.canParse(id) ? published(id) : undefined) : registered(id)
}
