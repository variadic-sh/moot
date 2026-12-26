const byId = id => document.getElementById(id)
if (byId('boards')) byId('boards').onchange = e => { location.href = e.target.value }
async function copyLink(button, hash) {
  const link = location.origin + location.pathname + hash
  try {
    await navigator.clipboard.writeText(link)
    const old = button.textContent
    button.textContent = 'Copied'
    setTimeout(() => { button.textContent = old }, 1400)
  } catch {
    window.prompt('Passage URL', link)
  }
}
for (const btn of document.querySelectorAll('.copy')) {
  btn.addEventListener('click', () => copyLink(btn, btn.dataset.link))
}
const viewer = document.querySelector('.viewer[data-view]')
const pdf = viewer?.querySelector('.pdf')
function turnTo(view) {
  viewer.dataset.view = view
  for (const tab of viewer.querySelectorAll('[data-show]'))
    tab.setAttribute('aria-pressed', tab.dataset.show === view)
}
if (viewer) {
  for (const tab of viewer.querySelectorAll('[data-show]')) tab.onclick = () => turnTo(tab.dataset.show)
  pdf.addEventListener('failed', () => turnTo('text'))
}
if (byId('picker') && byId('paper-text')) {
  // The paper as pieces of text, in order. A formula or a figure is one piece, standing for its
  // source, and can only be picked whole.
  const pieces = [], text = []
  function collect(node) {
    const atom = node.dataset?.text
    if (atom === undefined && node.nodeType !== Node.TEXT_NODE) return node.childNodes.forEach(collect)
    const chars = [...(atom ?? node.data)]
    pieces.push({node, atom: atom !== undefined, at: text.length, end: text.length + chars.length})
    for (const char of chars) text.push(char)
  }
  collect(byId('paper-text'))
  const form = byId('compose')
  const box = byId('location').closest('.pick') // hidden with its buttons, unless there is something to say
  let target
  function offset(node, index, end) {
    const atom = (node.closest ? node : node.parentElement).closest('[data-text]')
    const own = pieces.find(piece => piece.node === (atom ?? node))
    if (atom) return end ? own.end : own.at
    if (own) return own.at + [...node.data.slice(0,index)].length
    const place = new Range()
    place.setStart(node, index)
    return pieces.find(piece => place.comparePoint(piece.node, 0) >= 0)?.at ?? text.length
  }
  function mark(a, b) {
    const first = pieces.find(piece => piece.at <= a && a < piece.end)
    const last = pieces.find(piece => piece.at < b && b <= piece.end)
    if (!first || !last) return null
    const range = new Range(), within = (piece, i) => text.slice(piece.at, i).join('').length
    if (first.atom) range.setStartBefore(first.node)
    else range.setStart(first.node, within(first, a))
    if (last.atom) range.setEndAfter(last.node)
    else range.setEnd(last.node, within(last, b))
    for (const {node, atom, at, end} of pieces) if (atom) node.classList.toggle('picked', at < b && a < end)
    return {range, el: first.atom ? first.node : first.node.parentElement}
  }
  // Spaces and line breaks fall differently in the PDF, so its text is matched without them.
  const squeeze = text => text.replace(/[\s\u00ad]+/g, '')
  let solid
  function match(excerpt, near) {
    if (!solid) {
      solid = {text:'', at:[]}
      text.forEach((char, i) => {
        const kept = squeeze(char)
        solid.text += kept
        for (let k = 0; k < kept.length; k++) solid.at.push(i)
      })
    }
    const wanted = squeeze(excerpt), middle = near * solid.text.length
    let best = -1
    for (let i = solid.text.indexOf(wanted); wanted && i >= 0; i = solid.text.indexOf(wanted, i + 1))
      if (best < 0 || Math.abs(i - middle) < Math.abs(best - middle)) best = i
    return best < 0 ? null : [solid.at[best], solid.at[best + wanted.length - 1] + 1]
  }
  function select(a,b,focus) {
    if (a<0 || a>=b || b>text.length || b-a>4000) return
    const found = mark(a,b)
    if (!found) return
    const {range, el} = found
    target = {start:a,end:b,exact:text.slice(a,b).join('')}
    if (window.Highlight) CSS.highlights.set('passage', new Highlight(range))
    byId('picker').hidden = false
    box.classList.remove('told')
    byId('location').textContent = (b-a) + (b-a === 1 ? ' character' : ' characters')
    if (viewer?.dataset.view === 'pdf') {
      pdf.passage = {exact:target.exact, at:a/text.length, focus, el}
      pdf.dispatchEvent(new Event('passage'))
    } else if (focus) el.scrollIntoView({block:'center'})
  }
  pdf?.addEventListener('missing', () => {
    if (!pdf.passage.focus) return
    turnTo('text')
    pdf.passage.el.scrollIntoView({block:'center'})
  })
  function selectFromPdf(range) {
    const part = range.cloneContents(), count = pdf.querySelectorAll('.leaf').length
    const page = (range.startContainer.parentElement ?? range.startContainer).closest('.leaf')
    for (const el of part.querySelectorAll('.folio')) el.remove()
    const number = Number(page?.id.slice(5) ?? 1), found = match(part.textContent, (number - .5) / count)
    if (found && found[1] - found[0] <= 4000) {
      const [a, b] = found
      target = {start:a, end:b, exact:text.slice(a,b).join('')}
      byId('picker').hidden = false
      byId('location').textContent = 'Page ' + number + ', ' + (b-a) + (b-a === 1 ? ' character' : ' characters')
    } else {
      byId('picker').hidden = true
      byId('location').textContent = found
        ? 'Select at most 4,000 characters.'
        : 'This selection isn’t in the text copy, so it can’t be cited. Try a shorter one.'
    }
    box.classList.toggle('told', byId('picker').hidden)
  }
  function showHash() {
    const match = location.hash.match(/^#range-(\d+)-(\d+)$/)
    if (match) select(Number(match[1]),Number(match[2]),true)
    if (/^#c\d+$/.test(location.hash)) {
      const ref=byId(location.hash.slice(1))?.querySelector('a[href^="#range-"]')
      const coords=ref?.hash.split('-')
      if (coords) select(Number(coords[1]),Number(coords[2]),false)
    }
  }
  showHash()
  window.addEventListener('hashchange',showHash)
  function readSelection() {
    const selected = getSelection()
    if (!selected.rangeCount || selected.isCollapsed) return
    const r=selected.getRangeAt(0)
    if (pdf?.contains(r.commonAncestorContainer)) return selectFromPdf(r)
    if (!byId('paper-text').contains(r.commonAncestorContainer)) return
    let a = offset(r.startContainer,r.startOffset,false), b = offset(r.endContainer,r.endOffset,true)
    while (a<b && /\s/.test(text[a])) a++
    while (a<b && /\s/.test(text[b-1])) b--
    if (b-a>4000) {
      byId('picker').hidden=true
      byId('location').textContent='Select at most 4,000 characters.'
      box.classList.add('told')
      return
    }
    select(a,b,false)
  }
  document.addEventListener('selectionchange',readSelection)
  // A copied formula is its source, which can be pasted anywhere.
  byId('paper-text').addEventListener('copy', e => {
    const r = getSelection().getRangeAt(0)
    if (!r.cloneContents().querySelector('[data-text]')) return
    e.clipboardData.setData('text/plain', text.slice(offset(r.startContainer,r.startOffset,false),offset(r.endContainer,r.endOffset,true)).join(''))
    e.preventDefault()
  })
  byId('cite').onclick = e=> copyLink(e.currentTarget,'#range-'+target.start+'-'+target.end)
  byId('dismiss').onclick = () => {
    byId('picker').hidden=true
    byId('location').textContent='Select text in the paper.'
    getSelection().removeAllRanges()
    for (const el of byId('paper-text').querySelectorAll('.picked')) el.classList.remove('picked')
    if (window.Highlight) for (const key of ['passage','pdf-passage']) CSS.highlights.delete(key)
  }
  if (form) {
    byId('annotate').onclick = () => {
      for (const k of ['start','end','exact']) form.elements[k].value=target[k]
      byId('selection').hidden=false
      byId('selection').querySelector('blockquote').textContent=target.exact
      byId('picker').hidden=true
      form.elements.body.focus()
    }
    byId('clear').onclick = () => {
      byId('selection').hidden=true
      for (const k of ['start','end','exact']) form.elements[k].value=''
    }
  }
}
// A paper that came out somewhere else is only its PDF here, so a passage from it is just its words.
if (byId('picker') && !byId('paper-text')) {
  const form = byId('compose'), box = byId('picker').closest('.pick')
  let exact = ''
  function seek() {
    const quote = location.hash.match(/^#quote-(\d+)$/)
    const ref = quote && byId('c' + quote[1])?.querySelector('[data-exact]')
    if (!ref) return
    pdf.passage = {exact:ref.dataset.exact, at:0, focus:true}
    pdf.dispatchEvent(new Event('passage'))
  }
  seek()
  window.addEventListener('hashchange', seek)
  function tell(text, picked) {
    byId('location').textContent = text
    byId('picker').hidden = !picked
    box.classList.toggle('told', !picked && !!text)
  }
  pdf.addEventListener('missing', () => tell('That passage is not in the newest version of this PDF.'))
  document.addEventListener('selectionchange', () => {
    const selected = getSelection()
    if (!selected.rangeCount || selected.isCollapsed) return
    const {commonAncestorContainer, startContainer} = selected.getRangeAt(0)
    if (!pdf.contains(commonAncestorContainer)) return
    const page = (startContainer.parentElement ?? startContainer).closest('.leaf')?.id.slice(5) ?? 1
    exact = selected.toString().replace(/\s+/g, ' ').trim()
    const count = [...exact].length
    if (count > 4000) tell('Select at most 4,000 characters.')
    else if (count) tell('Page ' + page + ', ' + count + (count === 1 ? ' character' : ' characters'), true)
  })
  byId('dismiss').onclick = () => {
    tell('')
    getSelection().removeAllRanges()
    if (window.Highlight) CSS.highlights.delete('pdf-passage')
  }
  if (form) {
    byId('annotate').onclick = () => {
      form.elements.exact.value = exact
      byId('selection').hidden = false
      byId('selection').querySelector('blockquote').textContent = exact
      tell('')
      form.elements.body.focus()
    }
    byId('clear').onclick = () => {
      byId('selection').hidden = true
      form.elements.exact.value = ''
    }
  }
}
const folder = document.querySelector('input[name="folder"]')
if (folder) {
  folder.form.addEventListener('formdata', ({formData}) => {
    // Multipart parsers can discard directory prefixes. Keep the browser's
    // relative names alongside the files for server-side validation.
    const files = [...folder.files]
    if (!files.length || !files.every(file => file.webkitRelativePath)) return
    formData.delete('folder')
    for (const file of files) {
      formData.append('folder', file, file.name)
      formData.append('folder-path', file.webkitRelativePath.split('/').slice(1).join('/'))
    }
  })
}
