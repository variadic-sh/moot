import type { Found } from './records.ts'

// How this asks other sites for things, and reads the text they send.

// Asks another site for something. Each says how often it may be asked, and everything that asks it waits its turn here.
const lines = new Map<string, { last: Promise<void>; waiting: number }>()
async function ask(url: string, apart: number, init: RequestInit = {}, patience = 90000) {
  const { host } = new URL(url),
    line = lines.get(host) ?? { last: Promise.resolve(), waiting: 0 },
    before = line.last
  let done!: () => void
  line.last = new Promise((resolve) => (done = resolve))
  line.waiting++
  lines.set(host, line)
  await before
  const start = Date.now()
  try {
    return await fetch(url, {
      ...init,
      headers: { ...init.headers, 'User-Agent': 'research-index/1.0' },
      signal: AbortSignal.timeout(patience),
    })
  } finally {
    setTimeout(
      () => {
        line.waiting--
        done()
      },
      Math.max(0, start + apart - Date.now()),
    )
  }
}
export async function answer(url: string, apart: number) {
  for (let tries = 1; ; tries++) {
    const res = await ask(url, apart).catch((e: Error) => e)
    if (res instanceof Response && res.ok) return res.text()
    const why = res instanceof Response ? res.status : String(res.cause ?? res.message)
    // Asking again does not help when the question was wrong.
    const wrong = res instanceof Response && res.status < 500 && ![408, 429].includes(res.status)
    if (tries === 4 || wrong) throw Error(`${new URL(url).host} answered ${why}.`)
    const wait = res instanceof Response ? Number(res.headers.get('retry-after')) : 0
    await new Promise((resolve) => setTimeout(resolve, Math.min(120, wait || 5 * tries ** 2) * 1000))
  }
}

// Someone is waiting for this one, so it is asked for once.
export async function look(url: string, apart: number, init?: RequestInit) {
  const { host } = new URL(url)
  if ((lines.get(host)?.waiting ?? 0) > 5) throw Error('Too many are waiting for ' + host + '.')
  const res = await ask(url, apart, init, 15000)
  if (res.status >= 500 || res.status === 429) throw Error(`${host} answered ${res.status}.`)
  return res
}
// What it says, unless that is far too much.
export async function said(res: Response) {
  const parts: Uint8Array[] = []
  let size = 0
  for await (const part of res.body ?? []) {
    size += part.length
    if (size > 5e6) throw Error('The answer is longer than 5 MB.')
    parts.push(part)
  }
  return Buffer.concat(parts).toString()
}
// Whether a file is where it should be.
export async function there(url: string) {
  const res = await ask(url, 100, { method: 'HEAD' })
  if (res.status !== 404 && !res.ok) throw Error(`${new URL(url).host} answered ${res.status}.`)
  return res.ok
}

const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
export const decoded = (text: string) =>
  text.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (all, hex, code, name) =>
    name ? (named[name] ?? all) : character(hex ? parseInt(hex, 16) : Number(code)),
  )
const character = (code: number) => (code <= 0x10ffff ? String.fromCodePoint(code) : '')
// Reads each paper a source lists, and leaves out one that makes no sense.
export const each = <T>(list: Iterable<T>, read: (item: T) => Found | null) =>
  [...list].flatMap((item) => {
    try {
      return read(item) ?? []
    } catch (e) {
      console.error('Left out', (e as Error).message, JSON.stringify(item).slice(0, 200))
      return []
    }
  })
// Paragraphs, each on one line.
export const flowed = (text: string) =>
  text
    .trim()
    .split(/\n\s*\n|\n {2,}/)
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n\n')
