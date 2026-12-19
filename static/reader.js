const byId = id => document.getElementById(id)
if (byId('tags')) byId('tags').onchange = e => { location.href = e.target.value }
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
if (byId('picker')) {
  const spans = [...byId('paper-text').querySelectorAll('[data-at]')]
  const walker = document.createTreeWalker(byId('paper-text'), NodeFilter.SHOW_TEXT)
  let full = ''
  while (walker.nextNode()) full += walker.currentNode.data
  const text = [...full]
  const form = byId('compose')?.querySelector('form')
  let target
  function offset(node, index) {
    const partial = document.createRange()
    partial.setStart(byId('paper-text'), 0)
    partial.setEnd(node, index)
    return [...partial.toString()].length
  }
  function point(i, end) {
    const s = spans.find(el => {
      const a = Number(el.dataset.at)
      const b = a + [...el.textContent].length
      return end ? a < i && i <= b : a <= i && i < b
    })
    if (!s) return null
    return [s.firstChild, [...s.textContent].slice(0,i-Number(s.dataset.at)).join('').length]
  }
  function select(a,b,focus) {
    if (a<0 || a>=b || b>text.length || b-a>4000) return
    const x = point(a,false), y = point(b,true)
    if (!x || !y) return
    const range = new Range()
    range.setStart(...x)
    range.setEnd(...y)
    target = {start:a,end:b,exact:text.slice(a,b).join('')}
    if (window.Highlight) CSS.highlights.set('passage', new Highlight(range))
    byId('picker').hidden = false
    const before = text.slice(0,a)
    byId('location').textContent = 'Line ' + (before.filter(c=>c==='\n').length+1) +
      ', column ' + (a-before.lastIndexOf('\n')) + ' / ' + (b-a) + ' characters'
    if (focus) x[0].parentElement.scrollIntoView({block:'center'})
  }
  function showHash() {
    const match = location.hash.match(/^#range-(\d+)-(\d+)$/)
    if (match) select(Number(match[1]),Number(match[2]),true)
    if (location.hash.startsWith('#note-')) {
      const note=byId(location.hash.slice(1))
      const ref=note?.closest('aside > .note')?.querySelector('a[href^="#range-"]')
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
    if (!byId('paper-text').contains(r.commonAncestorContainer)) return
    let a = offset(r.startContainer,r.startOffset), b = offset(r.endContainer,r.endOffset)
    while (a<b && /\s/.test(text[a])) a++
    while (a<b && /\s/.test(text[b-1])) b--
    if (b-a>4000) {
      byId('picker').hidden=true
      byId('location').textContent='Select at most 4,000 characters.'
      return
    }
    select(a,b,false)
  }
  document.addEventListener('selectionchange',readSelection)
  byId('cite').onclick = e=> copyLink(e.currentTarget,'#range-'+target.start+'-'+target.end)
  byId('dismiss').onclick = () => {
    byId('picker').hidden=true
    byId('location').textContent='Select text in the paper.'
    getSelection().removeAllRanges()
    if (window.Highlight) CSS.highlights.delete('passage')
  }
  if (form) {
    byId('annotate').onclick = () => {
      byId('compose').open=true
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
