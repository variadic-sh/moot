import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { unzipSync } from 'fflate'
import { hash, nonce, required } from '../src/db.ts'
import { opening } from '../src/paper.ts'
import { connect, dir, form, json, page, paper, person, pool, prefix, req, signup } from './help.ts'

after(() => pool.end())

const digestOf = async (http: Awaited<ReturnType<typeof signup>>, path: string) =>
  (await required(pool, 'SELECT digest FROM drafts WHERE id=$1', path.split('/').at(-1)))
    .digest as string

test('a draft is private, an edition never changes, and the discussion goes on under the next one', async () => {
  const http = await signup(prefix + 'author')
  await http('/settings', form({ name: 'Example Author' }))
  const data = form({
    source: '# Café 🌊\n\nA **test** of e\u0301.',
    byline: 'Example Author',
    boards: ['Ecology', 'physics'],
  })
  data.set('files', new File(['x,y\n0,1\n2,1\n3,2'], 'series.csv'))
  const path = dir(await http('/new', data))
  assert.match(path, /^\/drafts\//)
  assert.equal((await req(path)).status, 303)
  const other = await signup(prefix + 'reader')
  assert.equal((await other(path)).status, 404)
  const digest = await digestOf(http, path)
  assert.equal((await http(path + '/publish', form({ digest }))).status, 400)
  assert.equal((await http(path + '/publish', form({ digest: nonce(), approve: 'yes' }))).status, 409)
  await http(path + '/share', form({ digest }))
  const preview = /\/preview\/[a-f0-9]+/.exec(await page(http(path)))![0]
  assert.equal((await req(preview)).status, 200)
  const first = dir(await http(path + '/publish', form({ digest, approve: 'yes' })))
  assert.equal((await req(preview)).status, 404)

  const read = await json(req('/api' + first))
  assert.equal(read.digest, digest)
  assert.equal(read.license, 'CC BY 4.0')
  assert.deepEqual(read.boards, ['Ecology', 'Physics'])
  const zip = unzipSync(new Uint8Array(await (await req(first + '/archive.zip')).arrayBuffer()))
  assert.equal(hash(zip['manifest.json']), digest)
  for (const item of read.files) assert.equal(hash(zip[item.name]), item.sha256)
  assert.equal((await json(req(first + '/samples'))).points.length, 3)

  const at = (await json(req('/api' + first + '/locate?q=test'))).matches[0]
  assert.equal([...read.text].slice(at.start, at.end).join(''), 'test')
  assert.equal(
    (await json(req('/api' + first + '/locate?q=' + encodeURIComponent('\u0301')))).matches.length,
    0,
  )
  const said = form({
    body: 'An observation',
    kind: 'Question',
    start: String(at.start),
    end: String(at.end),
    exact: 'test',
  })
  assert.match(dir(await other(first + '/comments', said)), /^\/comments\/\d+$/)
  said.set('exact', 'tent')
  assert.equal((await other(first + '/comments', said)).status, 400)

  // Two tabs that start the next edition at once share one draft.
  const [edit, again] = await Promise.all(
    [1, 2].map(async () => dir(await http(first + '/revise', form({})))),
  )
  assert.equal(edit, again)
  const changed = {
    source: '# Correction',
    change: 'A bound on $x$',
    byline: 'Example Author',
    boards: 'Chemistry',
  }
  const second = dir(
    await http(edit, form({ ...changed, digest: await digestOf(http, edit.replace('/edit', '')) })),
  )
  const latest = dir(
    await http(second + '/publish', form({ approve: 'yes', digest: await digestOf(http, second) })),
  )
  assert.equal(latest, first.replace(/1$/, '2'))
  assert.match(await page(req(first)), /Read the latest, edition 2/)
  const shown = await page(req(latest))
  for (const text of [shown, await page(req(latest + '/changes'))])
    assert.match(text, /A bound on <span class="tex"[^>]*><math>/)
  assert.match(shown, /An observation[^]*on edition 1|on edition 1[^]*An observation/)
  assert.equal((await json(req('/api' + first))).text, read.text)
  const { papers } = await json(req('/api/papers?q=' + encodeURIComponent('Correction')))
  assert.deepEqual(
    papers
      .filter((p: { paper: string }) => p.paper === read.paper)
      .map((p: { version: number }) => p.version),
    [2],
  )
  const on = async (board: string) =>
    (await json(req('/api/papers?board=' + board))).papers.some(
      (p: { paper: string }) => p.paper === read.paper,
    )
  assert.deepEqual([await on('ecology'), await on('chemistry')], [false, true])

  await assert.rejects(
    pool.query('UPDATE editions SET number=number WHERE digest=$1', [digest]),
    /immutable/,
  )
  await assert.rejects(
    pool.query('DELETE FROM blobs WHERE hash=$1', [read.files[0].sha256]),
    /immutable/,
  )
})
test('one paragraph is a paper, and a paper needs a board that exists', async () => {
  const author = await person('short')
  const { m, entry } = await paper(author, {
    source: 'Does every even number split?',
    boards: 'number-theory',
  })
  assert.deepEqual([m.title, m.boards], ['Does every even number split?', ['Number theory']])
  assert.equal((await required(pool, 'SELECT body FROM feed WHERE id=$1', entry)).body, '')
  await assert.rejects(paper(author, { boards: 'Phrenology' }), /no board called phrenology/)
  await assert.rejects(paper(author, { boards: [] }), /at least one board/)
  await assert.rejects(
    paper(author, { boards: ['Physics', 'Optics', 'Biology', 'History', 'Law', 'Logic'] }),
    /up to five/,
  )
})
test('a list shows how a text begins, without its headings, and never cuts a formula in two', () => {
  assert.equal(
    opening('# Title\n\n## Part\n\n![Plot](a.png)\n\nFirst *words*.', 'Title'),
    'First words.',
  )
  for (const formula of [
    '$a + b + c + d$',
    '$$a + b + c + d$$',
    '\\(a + b + c + d\\)',
    '\\[a + b + c + d\\]',
    '\\begin{align}a &= b\\end{align}',
  ]) {
    const cut = opening('Word '.repeat(54) + formula + ' and more words to end it.', '')
    assert(cut.endsWith('Word…'), cut)
  }
})
test('folder uploads keep distinct relative paths and reject unsafe names', async () => {
  const http = await signup(prefix + 'folder')
  const inputs = form({ byline: 'Example' })
  for (const path of ['README.md', 'a/values.csv', 'b/values.csv']) {
    inputs.append('folder', new File([path], path.split('/').at(-1)!))
    inputs.append('folder-path', path)
  }
  const path = dir(await http('/new', inputs))
  const html = await (await http(path)).text()
  assert.match(html, />a\/values\.csv</)
  assert.match(html, />b\/values\.csv</)
  inputs.append('folder', new File(['data'], 'unsafe.csv'))
  inputs.append('folder-path', '../unsafe.csv')
  assert.equal((await http('/new', inputs)).status, 400)
})
test('PDF extraction yields a reviewable draft with the original bytes attached', async () => {
  const http = await signup(prefix + 'pdf')
  const stream = 'BT /F1 16 Tf 20 170 Td (Test figure) Tj ET'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = objects.map((obj, i) => {
    const offset = pdf.length
    pdf += i + 1 + ' 0 obj\n' + obj + '\nendobj\n'
    return offset
  })
  const start = pdf.length
  pdf +=
    'xref\n0 6\n0000000000 65535 f \n' +
    offsets.map((n) => String(n).padStart(10, '0') + ' 00000 n \n').join('') +
    'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' +
    start +
    '\n%%EOF\n'
  const fields = form({ byline: 'Example', title: 'A graph of $x$' })
  fields.append('original', new File([pdf], 'sample.pdf', { type: 'application/pdf' }))
  const draft = dir(await http('/new', fields))
  assert.match(await page(http(draft)), /Test figure/)
  assert.equal(await (await http(draft + '/files/3')).text(), pdf)
  // The PDF is read in the page, by the same accounts that may read the draft.
  const reader = await page(http(draft))
  assert.match(reader, /data-view="pdf"/)
  assert(reader.includes('data-src="' + draft + '/files/3"'))
  const pdfPage = await http(draft + '/files/3/read')
  assert.equal(pdfPage.status, 200)
  assert.match(await page(pdfPage), /<\/svg><span>A graph of <span class="tex" data-text="\$x\$"><math>/)
  assert.equal((await http(draft + '/files/0/read')).status, 404)
  assert.equal((await req(draft + '/files/3/read')).status, 303)
  const lib = reader.match(/data-lib="([^"]+)"/)![1]
  for (const [file, type] of [
    ['build/pdf.min.mjs', 'text/javascript'],
    ['build/pdf.worker.min.mjs', 'text/javascript'],
    ['wasm/openjpeg.wasm', 'application/wasm'],
  ]) {
    const asset = await req(lib + file)
    assert.equal(asset.status, 200, file)
    assert.equal(asset.headers.get('Content-Type'), type)
    await asset.body?.cancel()
  }
  assert.equal((await req(lib + 'build/..%2f..%2fpackage.json')).status, 404)
})

test('a comment sent twice is one comment, an answer stays in view, and an edit keeps the old words', async () => {
  const author = await person('thread'),
    { url, pid } = await paper(author),
    http = await signup(prefix + 'talker')
  const twice = form({ body: 'Twice', nonce: nonce(8) })
  const [one, two] = [
    dir(await http(url + '/comments', twice)),
    dir(await http(url + '/comments', twice)),
  ]
  assert.equal(one, two)
  twice.set('body', 'Different')
  assert.equal((await http(url + '/comments', twice)).status, 409)
  const id = one.split('/').at(-1)!
  const answer = dir(
    await http(url + '/comments', form({ body: 'An answer', parent: id, nonce: nonce(8) })),
  )
  assert.equal(dir(await req(answer)), url + '#c' + answer.split('/').at(-1))
  assert.match(await page(req(url)), /<h2>2 comments<\/h2>[^]*Twice[^]*An answer/)
  const elsewhere = await paper(author)
  assert.equal((await http(elsewhere.url + '/comments', form({ body: 'Lost', parent: id }))).status, 404)

  assert.equal(dir(await http(one + '/edit', form({ rev: '1', body: 'Said better' }))), one)
  assert.equal((await http(one + '/edit', form({ rev: '1', body: 'Too late' }))).status, 409)
  assert.match(await page(req(one + '/history?rev=1')), /Twice/)
  const list = await json(req('/api/papers/' + pid + '/comments'))
  assert.deepEqual(
    list.comments.map((n: { body: string; parent: number | null }) => [n.body, n.parent]),
    [
      ['Said better', null],
      ['An answer', Number(id)],
    ],
  )
  const agent = await connect(http, 'vote')
  assert.equal((await agent('/api' + url + '/comments', { body: 'No' })).status, 403)
})
