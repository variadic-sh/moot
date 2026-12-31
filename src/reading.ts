import { posix } from 'node:path'
import MarkdownIt, { type MarkdownItOptions, type Renderer, type Token } from 'markdown-it'
import { check } from './db.ts'
import { displayed, escape, formula, sheet } from './tex.ts'

export type Picture = { type: string; width?: number; height?: number }
type Env = {
  page: ReturnType<typeof sheet>
  // The paper's own file that a path in it means.
  file: (src: string) => string | undefined
  files: Map<string, Picture | undefined>
  // What is quoted as one piece: a formula or a figure, with the text it stands for.
  atoms: { text: string; html: string; kind: string; caption?: string }[]
  linked?: boolean
}
const markdown = new MarkdownIt('commonmark', { html: false }).enable('table')
// TeX is kept as written, so the text that is cited and fingerprinted is the author's own.
markdown.inline.ruler.before('escape', 'tex', (state, silent) => {
  const found = formula(state.src.slice(state.pos, Math.min(state.pos + 8000, state.posMax)))
  if (!found) return false
  if (!silent) state.push('tex', '', 0).content = found
  state.pos += found.length
  return true
})
markdown.block.ruler.before('fence', 'tex', (state, line, last, silent) => {
  const start = state.bMarks[line] + state.tShift[line]
  if (
    state.sCount[line] - state.blkIndent >= 4 ||
    !/^(?:\$\$|\\\[|\\b)/.test(state.src.slice(start, start + 2))
  )
    return false
  const found = formula(state.src.slice(start, start + 8000))
  let next = line
  while (next < last && state.eMarks[next] < start + found.length) next++
  // Something after the formula makes it part of an ordinary paragraph.
  if (!found || next >= last || state.src.slice(start + found.length, state.eMarks[next]).trim())
    return false
  if (silent) return true
  state.line = next + 1
  state.push('paragraph_open', 'p', 1).map = [line, next + 1]
  state.push('tex', '', 0).content = found
  state.push('paragraph_close', 'p', -1)
  return true
})
const address = (name: string) => name.split('/').map(encodeURIComponent).join('/')
const place = (env: Env, atom: Env['atoms'][number]) => `\0${env.atoms.push(atom) - 1}\0`
type Rule = (
  tokens: Token[],
  i: number,
  options: Required<MarkdownItOptions>,
  env: Env,
  self: Renderer,
) => string
const rules: Record<string, Rule> = {
  tex: (tokens, i, _, env: Env) => {
    const text = tokens[i].content,
      html = env.page.draw(text)
    check(env.atoms.length < 5000, 'At most 5,000 formulas and figures.')
    if (html === null) return escape(text)
    return place(env, { text, html, kind: displayed(text) ? 'tex wide' : 'tex' })
  },
  image: (tokens, i, _, env) => {
    const token = tokens[i],
      src = String(token.attrGet('src')),
      parts = (token.children ?? []).map(({ type, content }) => [
        content || (type.endsWith('break') ? ' ' : ''),
        type,
      ]),
      alt = parts.map(([text]) => text).join('')
    if (/^https?:\/\//i.test(src))
      return env.linked
        ? escape(alt || src)
        : `<a href="${escape(src)}" rel="noopener noreferrer">${escape(alt || src)}</a>`
    const name = env.file(src),
      file = env.files.get(name ?? '')
    check(name && file, `Add the image ${src} to the files, or take it out of the text.`)
    const size = file.width && file.height ? ` width="${file.width}" height="${file.height}"` : ''
    const alone = tokens.every((other, at) => at === i || !other.content.trim())
    return place(env, {
      text: `![${alt}](${name})`,
      html: `<img src="${address(name)}" alt="${escape(alt)}"${size}>`,
      kind: alone ? 'figure' : 'image',
      caption: parts
        .map(([text, type]) => (type === 'tex' && env.page.draw(text)) || escape(text))
        .join(''),
    })
  },
  link_open: (tokens, i, options, env: Env, self) => {
    const href = String(tokens[i].attrGet('href')),
      name = /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href) ? undefined : env.file(href)
    if (name) tokens[i].attrSet('href', address(name))
    env.linked = !!name || /^https?:\/\//i.test(href)
    tokens[i].attrSet('rel', 'noopener noreferrer')
    return env.linked ? self.renderToken(tokens, i, options) : ''
  },
  link_close: (_tokens, _i, _options, env: Env) => {
    const open = env.linked
    env.linked = false
    return open ? '</a>' : ''
  },
}
Object.assign(markdown.renderer.rules, rules)

const entities: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"' }
// The page people read, and the same words as plain text. Every piece of the page says where its
// text starts there, and that is how a passage is cited.
export function render(source: string, files = new Map<string, Picture | undefined>(), folder = '') {
  const names = [...files.keys()]
  const env: Env = {
    page: sheet(),
    atoms: [],
    files,
    file(src) {
      let path
      try {
        path = decodeURIComponent(src.split(/[?#]/)[0])
      } catch {
        return
      }
      const near = posix.join('files', folder, path),
        root = posix.join('files', path),
        same = names.filter((name) => posix.basename(name) === posix.basename(path))
      return [near, root, posix.normalize(path), ...(same.length === 1 ? same : [])].find((n) =>
        files.has(n),
      )
    },
  }
  const drawn = markdown
    .render(source, env)
    .replace(/<p>\0(\d+)\0<\/p>/g, (all, i) => (env.atoms[i].kind === 'figure' ? `\0${i}\0` : all))
  let entry = '',
    offset = 0,
    html = ''
  for (const [piece, i] of drawn.matchAll(/<[^>]*>|\0(\d+)\0|[^<\0]+/g)) {
    if (piece[0] === '<') {
      html += piece
      continue
    }
    const atom = i ? env.atoms[+i] : undefined
    const text = atom ? atom.text : piece.replace(/&(?:amp|lt|gt|quot);/g, (e) => entities[e])
    if (atom) {
      const tag = atom.kind === 'figure' ? 'figure' : 'span'
      html +=
        `<${tag} class="${atom.kind}" data-at="${offset}" data-text="${escape(text)}">${atom.html}` +
        (tag === 'figure' && atom.caption ? `<figcaption>${atom.caption}</figcaption>` : '') +
        `</${tag}>`
    } else html += text.trim() ? `<span data-at="${offset}">${piece}</span>` : piece
    entry += text
    offset += [...text].length
  }
  check(entry.trim(), 'Write something, or upload a document.')
  return { entry, html: env.page.finish(html) }
}

// The kind and size of an image, read from its bytes, because its name can say anything.
export function picture(data: Buffer): Picture | undefined {
  const size = (width: number, height: number) => ({ width, height })
  const word = (at: number, end = at + 4) => data.toString('latin1', at, end)
  if (word(0, 8) === '\x89PNG\r\n\x1a\n' && data.length > 24)
    return { type: 'image/png', ...size(data.readUInt32BE(16), data.readUInt32BE(20)) }
  if (/^GIF8[79]a/.test(word(0, 6)) && data.length > 10)
    return { type: 'image/gif', ...size(data.readUInt16LE(6), data.readUInt16LE(8)) }
  if (word(0) === 'RIFF' && word(8) === 'WEBP' && data.length > 30) {
    const type = 'image/webp'
    if (word(12) === 'VP8X')
      return { type, ...size(data.readUIntLE(24, 3) + 1, data.readUIntLE(27, 3) + 1) }
    if (word(12) === 'VP8L') {
      const bits = data.readUInt32LE(21)
      return { type, ...size((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1) }
    }
    return { type, ...size(data.readUInt16LE(26) & 0x3fff, data.readUInt16LE(28) & 0x3fff) }
  }
  if (data[0] === 0xff && data[1] === 0xd8) {
    for (let at = 2; at + 9 < data.length && data[at] === 0xff; at += 2 + data.readUInt16BE(at + 2)) {
      const marker = data[at + 1]
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
        return { type: 'image/jpeg', ...size(data.readUInt16BE(at + 7), data.readUInt16BE(at + 5)) }
    }
    return { type: 'image/jpeg' }
  }
  if (word(4, 12) === 'ftypavif') return { type: 'image/avif' }
  if (
    /^\uFEFF?\s*(?:<\?xml[^>]*>\s*)?(?:<!--[^]*?-->\s*|<!DOCTYPE svg[^>]*>\s*)*<svg[\s>]/.test(
      data.toString('utf8', 0, 4096),
    )
  )
    return { type: 'image/svg+xml' }
}
