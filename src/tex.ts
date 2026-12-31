import temml from 'temml'

const environments = 'equation|align|alignat|flalign|gather|multline|eqnarray|CD'
const opening = new RegExp(
  String.raw`^(?:\$\$|\\\(|\\\[|\$(?=[^\s$])|\\begin\{(?:${environments})\*?\}|\\(?:eq)?ref\{[\w:.-]+\})`,
)
// The formula a text starts with, delimiters included, or nothing.
export function formula(text: string) {
  const open = opening.exec(text)?.[0]
  if (!open) return ''
  if (open === '$') return /^\$(?:\\.|[^\\$]){0,2000}?(?<!\s)\$(?!\d)/s.exec(text)?.[0] ?? ''
  if (/ref\{/.test(open)) return open
  const close = open.startsWith('\\b')
    ? open.replace('begin', 'end')
    : open === '$$'
      ? open
      : open === '\\('
        ? '\\)'
        : '\\]'
  const end = text.slice(0, 8000).indexOf(close, open.length)
  return end < 0 ? '' : text.slice(0, end + close.length)
}
export const displayed = (tex: string) => !/^(?:\$(?!\$)|\\\(|\\(?:eq)?ref)/.test(tex)

// In text outside Markdown, the next formula may start at the very next dollar.
function* formulas(text: string, until = text.length) {
  const start = /\\.|\$/g
  for (let match; (match = start.exec(text));) {
    const index = match.index
    if (index >= until) break
    const tex = formula(text.slice(index, index + 8000))
    if (!tex) continue
    start.lastIndex = index + tex.length
    yield { index, tex }
  }
}

// Imported text has markup of its own. Strip it only between formulas.
export function outside(text: string, words: (part: string) => string) {
  let out = '',
    rest = 0
  for (const { index, tex } of formulas(text)) {
    out += words(text.slice(rest, index)) + tex
    rest = index + tex.length
  }
  return out + words(text.slice(rest))
}

// A space inside a formula is not a place to cut a preview.
export function excerpt(text: string, limit: number) {
  if (text.length <= limit) return text
  let end = text.lastIndexOf(' ', limit)
  if (end < 0) end = limit
  for (const { index, tex } of formulas(text, end)) {
    if (index + tex.length > end) {
      end = index
      break
    }
  }
  return text.slice(0, end).trimEnd() + '…'
}

// LaTeX that papers use and Temml spells differently. A definition holds for the whole document.
const source = (tex: string) =>
  tex
    .slice(...(/^\\[a-z]/.test(tex) ? [0] : /^\$(?!\$)/.test(tex) ? [1, -1] : [2, -2]))
    .replace(/\\(begin|end)\{eqnarray(\*?)\}/g, (_, end, star) =>
      end === 'begin' ? `\\begin{alignat${star}}{3}` : `\\end{alignat${star}}`,
    )
    .replace(
      /\\(?:re|provide)?(?:new)?command\*?\s*(?:\{(\\[a-zA-Z]+)\}|(\\[a-zA-Z]+))\s*(?:\[(\d)\])?(?=\s*\{)/g,
      (_, braced, bare, count) =>
        '\\gdef' + (braced ?? bare) + ['#1', '#2', '#3', '#4', '#5'].slice(0, count ?? 0).join(''),
    )
    .replace(/\\def(?=\s*\\)/g, '\\gdef')
    .replace(
      /\\DeclareMathOperator(\*?)\s*\{(\\[a-zA-Z]+)\}\s*\{([^{}]*)\}/g,
      '\\gdef$2{\\operatorname$1{$3}}',
    )
    .replace(/\\require\{\w+\}/g, '')

const plain = (html: string) => html.replace(/<[^>]*>/g, '').trim()
// Draws every formula of one document in order, so that numbers and definitions carry over.
export function sheet(named = true) {
  const macros = {},
    numbers = new Map<string, string>()
  let count = 0
  return {
    draw(tex: string) {
      let html
      try {
        html = temml.renderToString(source(tex), {
          displayMode: displayed(tex),
          throwOnError: true,
          macros,
          maxSize: [40, 40],
        } as object)
      } catch {
        return null
      }
      html = html
        .replace(/ style="(?:true|false|display:block math;)"/g, '')
        .replace(/<span class="tml-eqn"><\/span>/g, () => `<span class="tml-tag">(${++count})</span>`)
      // A label becomes an id on the page, where it must not pass for one of the page's own.
      return html.replace(
        /<(mtr|mtable|math)([^>]*?) id="([^"]*)"([^>]*)>/g,
        (_, name, a, id, b, at) => {
          const tag = /<span class="tml-tag">([^]*?)<\/span>/.exec(html.slice(at))
          if (tag) numbers.set(id, plain(tag[1]).replace(/^\(|\)$/g, ''))
          return `<${name}${a}${named ? ` id="eq-${id}"` : ''}${b}>`
        },
      )
    },
    // References are filled in at the end, because an equation may come after the text that cites it.
    finish: (html: string) =>
      html.replace(/<a href=(['"])#([^'"]*)\1 class="(tml-ref[^"]*)"><\/a>/g, (_, _q, id, kind) => {
        const number = numbers.get(id) ?? '?'
        const label = kind.includes('eqref') ? `(${number})` : number
        return named && numbers.has(id) ? `<a href="#eq-${id}">${label}</a>` : label
      }),
  }
}
export const escape = (text: string) =>
  text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
export const atom = (text: string, html: string, kind: string) =>
  `<span class="${kind}" data-text="${escape(text)}">${html}</span>`
export const drawn = (tex: string, html: string) => atom(tex, html, displayed(tex) ? 'tex wide' : 'tex')

const cache = new Map<string, string>()
// Ordinary text, escaped, with its formulas drawn. Used wherever people write outside a paper.
export function prose(text: string) {
  if (!/[\\$]/.test(text)) return escape(text)
  const known = cache.get(text)
  if (known !== undefined) return known
  const page = sheet(false)
  let html = '',
    rest = 0,
    left = 200
  for (const { index, tex } of formulas(text)) {
    if (left <= 0) break
    const math = page.draw(tex)
    left -= math ? 1 : 10
    if (!math) continue
    html += escape(text.slice(rest, index)) + drawn(tex, math)
    rest = index + tex.length
  }
  html = page.finish(html + escape(text.slice(rest)))
  if (cache.size >= 500) cache.delete(cache.keys().next().value!)
  cache.set(text, html)
  return html
}
