import { database, required, check } from '../src/db.ts'
import { draft, limit } from '../src/paper.ts'
const [revision, path, handle, byline, license] = process.argv.slice(2)
check(/^[0-9a-f]{40}$/.test(revision), 'Provide a full commit.')
const root = 'https://raw.githubusercontent.com/openai/math/' + revision + '/'
async function load(path: string) {
  const response = await fetch(root + path, { redirect: 'error', signal: AbortSignal.timeout(30000) })
  check(response.ok && response.body, 'Catalog request failed.')
  const reader = response.body.getReader(),
    chunks = []
  let bytes = 0
  for (;;) {
    const chunk = await reader.read()
    if (chunk.done) break
    bytes += chunk.value.length
    if (bytes > limit) {
      await reader.cancel()
      throw new Error('File too large.')
    }
    chunks.push(chunk.value)
  }
  return Buffer.concat(chunks)
}
const index = new Map<string, string>()
const text = (await load('CONTENTS.md')).toString()
for (const match of text.matchAll(/\[([^\n]+?)\]\((preprints\/.*?\.pdf)\)/g)) {
  const name = decodeURIComponent(match[2])
  check(!name.split('/').includes('..') && !/[\\\0\r\n]/.test(name), 'Invalid path.')
  index.set(name, match[1])
}
if (!path || path === '--search') {
  for (const [name, title] of index)
    if ((name + ' ' + title).toLowerCase().includes(handle?.toLowerCase() ?? ''))
      console.log(name, title)
} else {
  const title = index.get(path)
  check(title && handle && byline && license, 'Choose a catalog item, handle, authors and license.')
  const encoded = path.split('/').map(encodeURIComponent).join('/')
  const pdf = await load(encoded)
  check(pdf.subarray(0, 5).toString() === '%PDF-', 'Invalid PDF.')
  const pool = database()
  try {
    const user = await required(pool, 'SELECT * FROM members WHERE lower(handle)=lower($1)', handle)
    const form = new FormData()
    form.set('title', title)
    form.set('byline', byline)
    form.set('license', license)
    form.set('boards', 'Mathematics')
    form.set('original', new File([Uint8Array.from(pdf)], path.split('/').at(-1)!))
    console.log(
      await draft(
        pool,
        {
          ...user,
          agent: null,
          id: user.id,
          handle,
          reputation: user.reputation,
          name: user.name,
          moderator: false,
        },
        form,
        undefined,
        { origin: 'https://github.com/openai/math/blob/' + revision + '/' + encoded },
      ),
    )
  } finally {
    await pool.end()
  }
}
