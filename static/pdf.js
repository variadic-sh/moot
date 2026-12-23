// Draws a PDF in the page with pdf.js: a canvas for each page, with its text on top to select and
// its links. Pages are drawn as they come near the window and dropped again far from it.
const frame = document.querySelector('.pdf')
const bar = document.querySelector('.viewer-bar')
const note = frame.querySelector('[role=status]')
const { lib, src } = frame.dataset
const levels = [0.75, 1, 1.25, 1.5, 2, 3]
let level = 1

function element(name, className, parent) {
  const el = document.createElement(name)
  el.className = className
  parent?.append(el)
  return el
}
const near = new IntersectionObserver(
  entries => { for (const e of entries) { e.target.leaf.near = e.isIntersecting; draw(e.target.leaf) } },
  {rootMargin: '900px 0px'},
)

async function draw(leaf) {
  const width = leaf.near ? leaf.width : 0
  if (leaf.drawn === width) return
  leaf.drawn = width
  leaf.job?.cancel()
  if (!width) return leaf.sheet.querySelector('canvas')?.remove()
  const base = leaf.page.getViewport({scale: 1})
  const scale = width / base.width
  // Phones refuse a canvas much over 16 million pixels.
  const density = Math.min(devicePixelRatio, Math.sqrt(16e6 / (width * base.height * scale)))
  const viewport = leaf.page.getViewport({scale: scale * density})
  const canvas = element('canvas', '')
  canvas.width = Math.floor(viewport.width)
  canvas.height = Math.floor(viewport.height)
  canvas.setAttribute('aria-hidden', 'true')
  leaf.job = leaf.page.render({canvas, viewport})
  try {
    await leaf.job.promise
  } catch (error) {
    if (error?.name === 'RenderingCancelledException') return
    leaf.drawn = 0
    throw error
  }
  leaf.sheet.querySelector('canvas')?.remove()
  leaf.sheet.prepend(canvas)
  await layers(leaf)
}

// The text and links are positioned relative to the page, so zooming never rebuilds them.
function layers(leaf) {
  return leaf.layers ??= (async () => {
    const viewport = leaf.page.getViewport({scale: 1})
    const text = element('div', 'textLayer', leaf.sheet)
    await new leaf.TextLayer({textContentSource: leaf.page.streamTextContent(), container: text, viewport}).render()
    element('div', 'end', text)
    text.addEventListener('pointerdown', () => text.classList.add('selecting'))
    for (const {subtype, rect, url, dest} of await leaf.page.getAnnotations()) {
      if (subtype !== 'Link') continue
      const href = /^(https?|mailto):/i.test(url ?? '') ? url : dest && await target(dest)
      if (!href) continue
      const [ax, ay] = viewport.convertToViewportPoint(rect[0], rect[1])
      const [bx, by] = viewport.convertToViewportPoint(rect[2], rect[3])
      const link = element('a', 'pdf-link', leaf.sheet)
      link.href = href
      link.setAttribute('aria-label', href.startsWith('#') ? 'Page ' + href.slice(6) : href)
      if (!href.startsWith('#')) { link.target = '_blank'; link.rel = 'noopener noreferrer nofollow' }
      const place = (key, value, of) => link.style.setProperty(key, 100 * value / of + '%')
      place('left', Math.min(ax, bx), viewport.width)
      place('top', Math.min(ay, by), viewport.height)
      place('width', Math.abs(ax - bx), viewport.width)
      place('height', Math.abs(ay - by), viewport.height)
    }
  })()
}
async function target(dest) {
  try {
    const [ref] = typeof dest === 'string' ? await pdf.getDestination(dest) : dest
    return '#page-' + ((typeof ref === 'number' ? ref : await pdf.getPageIndex(ref)) + 1)
  } catch {
    return null
  }
}
document.addEventListener('pointerup', () => {
  for (const el of frame.querySelectorAll('.selecting')) el.classList.remove('selecting')
})

function layout() {
  const fit = Math.min(frame.clientWidth, 1100)
  if (!fit) return
  for (const leaf of leaves) {
    const {width, height} = leaf.page.getViewport({scale: 1})
    leaf.width = Math.round(fit * levels[level])
    leaf.sheet.style.width = leaf.width + 'px'
    leaf.sheet.style.height = Math.round(leaf.width * height / width) + 'px'
    leaf.sheet.style.setProperty('--total-scale-factor', leaf.width / width)
    draw(leaf)
  }
  bar.querySelector('output').textContent = Math.round(levels[level] * 100) + '%'
  for (const button of bar.querySelectorAll('[data-zoom]'))
    button.disabled = !levels[level + Number(button.dataset.zoom)]
}

// A passage is matched without its spaces and line breaks, which the PDF and the text copy place
// differently. Of several matches, the one nearest the same point in the paper wins.
const squeeze = text => text.replace(/[\s\u00ad]+/g, '')
async function passage({exact, at, focus}) {
  const pages = await Promise.all(leaves.map(async leaf => leaf.text ??=
    squeeze((await leaf.page.getTextContent()).items.map(item => item.str ?? '').join(''))))
  const all = pages.join(''), wanted = squeeze(exact)
  let best = -1
  for (let i = all.indexOf(wanted); i >= 0 && wanted; i = all.indexOf(wanted, i + 1))
    if (best < 0 || Math.abs(i - at * all.length) < Math.abs(best - at * all.length)) best = i
  if (best < 0) return false
  const ranges = []
  let from = 0
  for (const [i, text] of pages.entries()) {
    const a = Math.max(best - from, 0), b = Math.min(best + wanted.length - from, text.length)
    from += text.length
    if (a >= b) continue
    await layers(leaves[i])
    const range = new Range(), walker = document.createTreeWalker(leaves[i].sheet.querySelector('.textLayer'), NodeFilter.SHOW_TEXT)
    let seen = 0
    while (seen < b && walker.nextNode()) {
      const {data} = walker.currentNode
      for (let k = 0; k < data.length && seen < b; k++) {
        if (!squeeze(data[k])) continue
        if (seen === a) range.setStart(walker.currentNode, k)
        if (++seen === b) range.setEnd(walker.currentNode, k + 1)
      }
    }
    ranges.push(range)
  }
  if (window.Highlight) CSS.highlights.set('pdf-passage', new Highlight(...ranges))
  if (focus) ranges[0].startContainer.parentElement.scrollIntoView({block: 'center'})
  return true
}

let pdf, leaves = []
try {
  const { getDocument, GlobalWorkerOptions, TextLayer } = await import(lib + 'build/pdf.min.mjs')
  GlobalWorkerOptions.workerSrc = lib + 'build/pdf.worker.min.mjs'
  const task = getDocument({
    url: src, cMapUrl: lib + 'cmaps/', standardFontDataUrl: lib + 'standard_fonts/',
    wasmUrl: lib + 'wasm/', iccUrl: lib + 'iccs/', disableRange: true, enableXfa: false,
  })
  pdf = await task.promise
  const pages = await Promise.all(Array.from({length: pdf.numPages}, (_, i) => pdf.getPage(i + 1)))
  leaves = pages.map((page, i) => {
    const el = element('section', 'leaf')
    el.id = 'page-' + (i + 1)
    el.setAttribute('aria-label', 'Page ' + (i + 1))
    const folio = element('a', 'folio', el)
    folio.href = '#' + el.id
    folio.textContent = 'Page ' + (i + 1) + ' of ' + pages.length
    const sheet = element('div', 'leaf-sheet')
    el.prepend(sheet)
    return el.leaf = {el, sheet, page, TextLayer}
  })
  layout()
  frame.replaceChildren(...leaves.map(leaf => leaf.el))
  layout()
  for (const leaf of leaves) near.observe(leaf.el)
  if (/^#page-\d+$/.test(location.hash)) document.querySelector(location.hash)?.scrollIntoView()
  let width = frame.clientWidth
  new ResizeObserver(() => {
    if (frame.clientWidth === width) return
    width = frame.clientWidth
    layout()
  }).observe(frame)
  for (const button of bar.querySelectorAll('[data-zoom]')) button.onclick = () => {
    level += Number(button.dataset.zoom)
    layout()
  }
  const seek = async () => {
    if (frame.passage && !await passage(frame.passage)) frame.dispatchEvent(new Event('missing'))
  }
  frame.addEventListener('passage', seek)
  await seek()
} catch (error) {
  console.error(error)
  note.textContent = 'This PDF can’t be shown here. Download it to read it.'
  frame.replaceChildren(note)
  frame.dispatchEvent(new Event('failed'))
}
