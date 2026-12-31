import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { unzipSync } from 'fflate'
import { nonce, required } from '../src/db.ts'
import { content, curve, draft, locate, unpack } from '../src/paper.ts'
import { dir, form, page as read, paper, person, pool, prefix, req, signup } from './help.ts'

after(() => pool.end())

test('TeX is saved exactly as written and money is not mistaken for it', async () => {
  const author = await person('tex')
  const save = async (source: string) => {
    const data = form({ source, title: 'TeX', byline: 'A. Example', license: 'CC0' })
    const id = await draft(pool, author, data)
    const m = unpack(await required(pool, 'SELECT manifest,digest FROM drafts WHERE id=$1', id))
    return { entry: await content(pool, m, 'entry'), html: await content(pool, m, 'reader') }
  }
  for (const tex of [
    '$a*b*c$',
    '$f_*(x) = g_*(y)$',
    '\\(z_1 * z_2 * \\{x\\}\\)',
    '$$\\sum_{i<n} a_i*b_i*c_i$$',
    '$$\na*b*c\n- d\n= e\n$$',
    '\\[\nx_*y_*\n\n+ z\n\\]',
  ]) {
    const { entry, html } = await save(
      'Before ' + (tex.includes('\n') ? '\n\n' : '') + tex + '\n\nAfter *it*.',
    )
    assert(entry.includes(tex), JSON.stringify([tex, entry]))
    assert.doesNotMatch(html, /<(ul|h[12])>/)
    assert.match(html, /<em>/)
  }
  const { html } = await save('It costs $5 or *about* $10, or $2*3* in all. Then \\*stars\\*.')
  assert.match(html, /<em>.*about.*<\/em>/)
  assert.match(html, /<em>.*3.*<\/em>/)
  assert.match(html, /[^\\]\*stars\*/)
  // Its own time, which a busy computer does not add to.
  const before = process.cpuUsage()
  await save('$a \\( $$ x '.repeat(30000))
  assert(process.cpuUsage(before).user < 5e6)
})

test('formulas and figures are drawn, and each is cited as the source it came from', async () => {
  const author = await signup(prefix + 'figures')
  const png = Buffer.alloc(33)
  png.write('\x89PNG\r\n\x1a\n\0\0\0\rIHDR', 'latin1')
  png.writeUInt32BE(640, 16)
  png.writeUInt32BE(400, 20)
  const source = `# Heat $\\kappa$

\\newcommand is only text here, but $\\newcommand{\\E}[1]{\\mathbb{E}[#1]}\\E{x^2}$ is not. See \\eqref{main}.

\\begin{equation}
\\E{y} = \\int_0^1 y\\,dy \\label{main}
\\end{equation}

$\\unknowncommand{x}$ stays as written, 😀 and $a<b$ too.

![A plot of $x$ & "y"](plots/heat%20map.png)

Inline ![dot](dot.svg) and [![remote](https://example.com/a.png)](https://example.com).

The [counts](data/counts.csv), [proof](proof.pdf), [others](https://example.com/counts.csv), and [lost](lost.csv).`
  const send = (text: string) => {
    const data = form({ source: text, title: 'Heat $\\kappa$', byline: 'A. Example', license: 'CC0' })
    data.append('folder', new File(['x'], 'readme.md'))
    data.append('folder', new File([png], 'heat map.png'))
    data.append('folder', new File(['<svg xmlns="http://www.w3.org/2000/svg"/>'], 'dot.svg'))
    data.append('folder', new File(['a,b\n1,2'], 'counts.csv'))
    data.append('folder', new File(['%PDF-'], 'proof.pdf'))
    for (const path of ['readme.md', 'plots/heat map.png', 'dot.svg', 'data/counts.csv', 'proof.pdf'])
      data.append('folder-path', path)
    return author('/new', data)
  }
  const page = dir(await send(source))
  const html = await (await author(page)).text()
  const row = await required(pool, 'SELECT * FROM drafts WHERE id=$1', page.split('/').at(-1))
  const m = unpack(row),
    entry = [...(await content(pool, m, 'entry'))]
  const plain = (text: string) =>
    text
      .replace(/<[^>]*>/g, '')
      .replace(/&(amp|lt|gt|quot);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"' })[e as 'lt'])
  const prose = html.split('id="paper-text">')[1].split('id="files"')[0]
  const atoms = [...prose.matchAll(/data-at="(\d+)" data-text="([^"]*)"/g)]
  const words = [...prose.matchAll(/data-at="(\d+)">([^<]*)</g)]
  assert.equal(atoms.length, 7)
  for (const [, at, text] of [...atoms, ...words]) {
    const wanted = [...plain(text)]
    assert.equal(entry.slice(+at, +at + wanted.length).join(''), wanted.join(''))
  }
  assert.match(html, /<h1>Heat <span class="tex"[^>]*><math>/)
  assert.match(prose, /<a href="#eq-main">\(1\)<\/a>/)
  assert.match(prose, /<mtr id="eq-main"/)
  assert.match(prose, />\$\\unknowncommand\{x\}\$ stays/)
  assert.match(
    prose,
    /<figure [^>]*data-text="!\[A plot[^>]*\(files\/plots\/heat map.png\)"><img src="([^"]*)"[^>]* width="640" height="400"><figcaption>A plot of <math><mi>x<\/mi><\/math> &amp; &quot;y&quot;<\/figcaption>/,
  )
  assert.match(
    prose,
    /<a href="https:\/\/example.com" rel="noopener noreferrer"><span[^>]*>remote<\/span><\/a>/,
  )
  // A link to one of its files opens that file, and one to a file it doesn't have is only words.
  const [counts, proof, others] = [
    ...prose.matchAll(/<a href="([^"]*)"[^>]*><span[^>]*>(?:counts|proof|others)</g),
  ]
  assert.equal(await (await author(counts[1])).text(), 'a,b\n1,2')
  assert.match(proof[1], /\/files\/\d+\/read$/)
  assert.equal(others[1], 'https://example.com/counts.csv')
  assert.doesNotMatch(prose, /<a [^>]*><span[^>]*>lost/)
  assert.match(await content(pool, m, 'reader'), /<a href="files\/data\/counts\.csv"/)
  const shown = [...prose.matchAll(/<img src="([^"]*)"/g)].map(([, src]) => src)
  const [plot, dot] = await Promise.all(shown.map((src) => author(src)))
  assert.equal(plot.headers.get('Content-Type'), 'image/png')
  assert.equal(dot.headers.get('Content-Type'), 'image/svg+xml')
  assert.match(dot.headers.get('Content-Security-Policy')!, /default-src 'none'.*sandbox/)
  assert.equal((await req(shown[0])).status, 303)
  assert.equal((await author(page + '/files/3/image')).status, 404)
  const missing = await send('# Heat\n\n![Gone](gone.png)')
  assert.equal(missing.status, 400)
  assert.match(await missing.text(), /Add the image gone.png to the files/)

  await author('/settings', form({ name: 'A. Example' }))
  const small = dir(
    await author('/new', form({ source: 'On $\\pi$', byline: 'A. Example', boards: 'Physics' })),
  )
  const { digest } = await required(
    pool,
    'SELECT digest FROM drafts WHERE id=$1',
    small.split('/').at(-1),
  )
  const paper = dir(await author(small + '/publish', form({ digest, approve: 'yes' })))
  const said = dir(
    await author(paper + '/comments', form({ body: 'Is <b>$\\pi^2$</b> $5 or $6?', nonce: nonce(8) })),
  )
  const thread = await read(req(dir(await req(said))))
  assert.match(
    thread,
    /&lt;b&gt;<span class="tex" data-text="\$\\pi\^2\$"><math>.*?<\/math><\/span>&lt;\/b&gt; \$5 or \$6\?/,
  )
})

test('the page and the downloaded paper draw the same formulas without changing the source', async () => {
  const title = 'Area of $x$$y$',
    summary = 'For \\(x < y\\) & $y > 0$,',
    source = 'See \\eqref{area}.\n\n\\begin{equation}A=xy\\label{area}\\end{equation}'
  const { url } = await paper(await person('area'), {
    title,
    summary,
    source,
    refs: 'A bound on $x^2$\nhttps://example.com/area On $y$',
  })
  const html = await read(req(url))
  const zip = unzipSync(new Uint8Array(await (await req(url + '/archive.zip')).arrayBuffer()))
  const offline = Buffer.from(zip['reader.html']).toString()
  assert.equal(Buffer.from(zip['source.md']).toString(), source)
  for (const copy of [html, offline]) {
    assert.match(copy, /<h1>Area of <span [^>]+><math>.*?<\/math><\/span><span [^>]+><math>.*?<\/h1>/)
    assert.match(copy, /For <span [^>]+><math>.*?<\/span> &amp; <span [^>]+><math>/)
    assert.match(copy, /<a href="#eq-area">\(1\)<\/a>/)
  }
  assert(html.includes('name="citation_title" content="' + title + '"'))
  assert.match(html, /class="cite">.*?Area of <span [^>]+><math>/)
  assert.match(html, /<li>A bound on <span [^>]+><math>/)
  assert.match(html, /<li><a href="https:\/\/example.com\/area">On <span [^>]+><math>/)
})

test('a passage is found where a reader would see it, and a plot needs numbers', () => {
  assert.equal(locate('🌙 e\u0301', 'e').matches.length, 0)
  assert.equal(curve(Buffer.from('x,y\n0,NaN\n')), undefined)
})
test('a heading that is the title is shown once, and a list shows how the text begins', async () => {
  const author = await person('opening')
  const m = async (source: string, title = '') => {
    const id = await draft(pool, author, form({ source, title }))
    return unpack(await required(pool, 'SELECT manifest,digest FROM drafts WHERE id=$1', id))
  }
  const same = await m('# On $x$\n\nText.')
  assert.equal(same.title, 'On $x$')
  assert.match(await content(pool, same, 'reader'), /<h1 hidden/)
  assert.doesNotMatch(await content(pool, await m('# One\n\nText.', 'Another'), 'reader'), /<h1 hidden/)
})
