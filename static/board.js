const account = document.querySelector('.account')
document.addEventListener('click', e => {
  if (account && !account.contains(e.target)) account.open = false
})
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    if (account) account.open = false
    if (e.target.matches('.find input')) e.target.blur()
  }
})

// A list of places to go to. Listened for on the document, because sorting a list brings in a new one.
document.addEventListener('change', e => {
  if (e.target.matches('select[data-go]')) location.assign(e.target.value)
})

const compose = document.querySelector('#compose')
if (compose) {
  const target = compose.querySelector('.reply-target')
  function address(key = '', handle = '') {
    compose.elements.parent.value = key
    target.hidden = !key
    target.querySelector('span').textContent = 'Replying to @' + handle
    compose.elements.body.focus()
  }
  target.querySelector('button').onclick = () => address()
  for (const button of document.querySelectorAll('.reply-to'))
    button.onclick = () => address(button.dataset.key, button.dataset.handle)
  const evidence = compose.elements.evidence, label = evidence.previousElementSibling, idle = label.textContent
  evidence.onchange = () => { label.textContent = evidence.files[0]?.name ?? idle }
}

const boards = document.querySelector('.narrow-boards')
if (boards) {
  boards.hidden = false
  const labels = [...document.querySelectorAll('.picker label')], groups = document.querySelectorAll('.fields>div')
  const legend = document.querySelector('.picker legend small'), hint = legend.textContent
  boards.oninput = () => {
    const words = boards.value.trim().toLowerCase()
    for (const label of labels)
      label.hidden = !label.textContent.toLowerCase().includes(words) && !label.firstElementChild.checked
    for (const group of groups) group.hidden = !group.querySelector('label:not([hidden])')
  }
  // Five at most: with five chosen, the rest wait.
  function count() {
    const chosen = labels.filter(label => label.firstElementChild.checked)
    legend.textContent = chosen.length ? chosen.length + ' of 5' : hint
    for (const { firstElementChild: box } of labels) box.disabled = chosen.length >= 5 && !box.checked
  }
  for (const label of labels) label.firstElementChild.onchange = count
  boards.onkeydown = e => { if (e.key === 'Enter') e.preventDefault() }
  count()
}

const notice = document.querySelector('#notice')
let timeout
function show(text) {
  notice.textContent = text
  notice.hidden = false
  clearTimeout(timeout)
  timeout = setTimeout(() => { notice.hidden = true }, 5000)
}

async function vouch() {
  const dialog = document.querySelector('#confirm-vouch')
  dialog.returnValue = ''
  dialog.showModal()
  return new Promise(resolve => dialog.addEventListener('close', () => {
    resolve(dialog.returnValue === 'yes')
  }, {once:true}))
}

// Listened for on the document, because sorting a list brings in new forms.
document.addEventListener('submit', async e => {
  const form = e.target, button = e.submitter
  if (!form.matches('.voting,.back,.follow')) return
  e.preventDefault()
  if (!button || form.hasAttribute('aria-busy')) return
  if (form.matches('.back') && button.value === '1' && !await vouch()) return
  const data = new FormData(form, button)
  form.setAttribute('aria-busy', 'true')
  try {
    const response = await fetch(form.action, {
      method: 'POST', body: data, headers: {Accept:'application/json'}
    })
    if (!response.ok) {
      show(response.status === 409 ? 'This changed since you opened it. Reload to continue.' : 'Could not save. Reload to try again.')
      return
    }
    const saved = await response.json()
    if (form.matches('.follow')) {
      for (const f of document.querySelectorAll('.follow')) {
        if (f.action !== form.action) continue
        const b = f.querySelector('button')
        b.value = saved.following ? '0':'1'
        b.setAttribute('aria-label', (saved.following ? 'Unfollow ' : 'Follow ') + b.dataset.name)
        b.setAttribute('aria-pressed', saved.following)
        if (b.querySelector('span')) b.querySelector('span').textContent = saved.following?'Following':'Follow'
        const total = document.querySelector('.facts .followers')
        if (total && 'followers' in saved) total.textContent = saved.followers.toLocaleString('en')
      }
    } else if (form.matches('.back')) {
      button.value = 1 - saved.vouched
      button.setAttribute('aria-pressed', !!saved.vouched)
      button.querySelector('span').textContent = saved.vouched ? 'Vouched' : 'Vouch'
      const total = document.querySelector('.vouch-total')
      total.textContent = saved.backers + (saved.backers === 1 ? ' vouch' : ' vouches')
      total.hidden = !saved.backers
    } else {
      form.querySelector('.points').textContent = saved.points || ''
      for (const b of form.querySelectorAll('button')) {
        const selected = Number(b.dataset.sign) === saved.vote
        b.value = selected ? 0 : b.dataset.sign
        b.setAttribute('aria-pressed', selected)
      }
    }
  } catch {
    show('Connection interrupted. Reload to check your change.')
  } finally {
    form.removeAttribute('aria-busy')
  }
})

// Hot, New, and Top sort the list where it is, and All and Following choose whose papers are in it. Without this they are
// ordinary links to the same page.
const feed = document.querySelector('.feed')
let sorting, shown = location.pathname + location.search
async function sort(to, tabs) {
  sorting?.abort()
  const { signal } = sorting = new AbortController()
  shown = to
  for (const link of tabs?.children ?? [])
    if (link.pathname + link.search === to) link.setAttribute('aria-current', 'page')
    else link.removeAttribute('aria-current')
  try {
    const response = await fetch(to, {signal})
    if (!response.ok) throw new Error()
    const page = new DOMParser().parseFromString(await response.text(), 'text/html')
    const held = tabs?.contains(document.activeElement) ? [...feed.querySelectorAll('.sort')].indexOf(tabs) : -1
    feed.replaceChildren(...page.querySelector('.feed').childNodes)
    feed.querySelectorAll('.sort')[held]?.querySelector('[aria-current]').focus({preventScroll: true})
  } catch {
    if (!signal.aborted) location.assign(to)
  }
}
if (feed?.querySelector('.sort')) {
  feed.addEventListener('click', e => {
    const link = e.target.closest('.sort a')
    if (!link || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    const to = link.pathname + link.search
    if (to === shown) return
    history.pushState(null, '', to)
    sort(to, link.parentElement)
  })
  addEventListener('popstate', () => {
    const to = location.pathname + location.search
    if (to !== shown) sort(to)
  })
}

// The list as full papers, or compact with one line each. The next page is told by the cookie.
feed?.addEventListener('click', e => {
  const link = e.target.closest('.layouts a')
  if (!link || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
  e.preventDefault()
  document.cookie = `view=${link.dataset.view}; path=/; max-age=31536000; samesite=lax` + (location.protocol === 'https:' ? '; secure' : '')
  feed.classList.toggle('compact', link.dataset.view === 'compact')
  for (const a of link.parentNode.children)
    if (a === link) a.setAttribute('aria-current', 'true')
    else a.removeAttribute('aria-current')
})

// What a paper cites and what cites it. The page asks for that once it is open, because another site has to be asked.
const web = document.querySelector('#citations[data-src]')
if (web) fetch(web.dataset.src).then(async response => {
  const page = new DOMParser().parseFromString(response.ok ? await response.text() : '', 'text/html')
  if (!page.querySelector('.both')) return
  web.replaceChildren(...page.body.childNodes)
  web.hidden = false
  const to = document.querySelector('.paper-head a[href="#citations"]'), [cites, cited] = [...web.querySelectorAll('h3 span')].map(count => count.textContent)
  to.textContent = cited === '0' ? 'Cites ' + cites : 'Cited by ' + cited
  to.hidden = false
  if (location.hash === '#citations') web.scrollIntoView()
}).catch(() => {})
// Pointing at a paper in the drawing names it, and shows the line to it.
let pointed
function point(dot) {
  if (dot === pointed) return
  const drawing = (dot ?? pointed)?.closest('.web')
  for (const lit of drawing?.querySelectorAll('.lit') ?? []) lit.classList.remove('lit')
  drawing?.querySelector('.raised')?.remove()
  pointed = dot
  if (!drawing) return
  drawing.classList.toggle('pointing', !!dot)
  const said = drawing.querySelector('figcaption')
  said.hidden = !dot
  if (!dot) return
  const at = [...drawing.querySelectorAll('.stars a')].indexOf(dot), line = drawing.querySelectorAll('.strands path')[at]
  dot.classList.add('lit')
  line.classList.add('lit')
  // A copy of its line is drawn over the others.
  const raised = line.cloneNode()
  raised.setAttribute('class', 'raised')
  line.parentNode.append(raised)
  const [title, by, count] = said.children
  title.textContent = dot.dataset.title
  by.textContent = dot.dataset.by
  count.textContent = dot.dataset.count
  const frame = drawing.getBoundingClientRect(), mark = dot.lastElementChild.getBoundingClientRect()
  const x = mark.x + mark.width / 2 - frame.x, y = mark.y - frame.y, over = mark.y < drawing.querySelector('.self').getBoundingClientRect().y && y > said.offsetHeight + 14
  said.style.left = Math.max(0, Math.min(frame.width - said.offsetWidth, x - said.offsetWidth / 2)) + 'px'
  said.style.top = (over ? y - said.offsetHeight - 8 : y + mark.height + 8) + 'px'
}
document.addEventListener('pointerover', e => {
  const dot = e.target.closest?.('.web .stars a') ?? null
  if (dot || pointed) point(dot)
})

// A form with writing or files in it is sent from the page, so that a refusal leaves everything where it was.
for (const form of document.querySelectorAll('form[method=post]:has(textarea,[type=file])')) {
  form.addEventListener('submit', async e => {
    e.preventDefault()
    if (form.hasAttribute('aria-busy')) return
    const button = e.submitter, data = new FormData(form, button)
    form.setAttribute('aria-busy', 'true')
    form.querySelector('.refusal')?.remove()
    const wait = setTimeout(() => show('Sending…'), 700)
    let problem = 'That did not reach OpenKen. Check your connection and try again.', away = false
    try {
      const response = await fetch(form.action, {method: 'POST', body: data, headers: {Accept: 'application/json'}})
      const answer = await response.json()
      if (response.ok) {
        const to = new URL(answer.url, location), here = to.pathname + to.search === location.pathname + location.search
        if (!here) return location.assign(to)
        history.replaceState(null, '', to)
        return location.reload()
      }
      problem = answer.error
      away = response.status === 401
    } catch {}
    clearTimeout(wait)
    notice.hidden = true
    form.removeAttribute('aria-busy')
    const said = document.createElement('p')
    said.className = 'problem refusal'
    said.role = 'alert'
    said.textContent = away ? 'You are signed out. ' : problem
    if (away) {
      const link = document.createElement('a')
      Object.assign(link, {href: '/signin', target: '_blank', textContent: 'Sign in'})
      said.append(link, ' in another tab, then send this again.')
    }
    (button.closest('.row') ?? button).before(said)
  })
}

const inspector = document.querySelector('#inspect')
if (inspector) {
  const button = document.querySelector('.inspect')
  const slider = inspector.querySelector('input')
  const dot = inspector.querySelector('circle')
  let samples
  function draw() {
    const [x, y, cx, cy] = samples[slider.valueAsNumber-1]
    dot.setAttribute('cx', cx)
    dot.setAttribute('cy', cy)
    inspector.querySelector('output').textContent = slider.value + ' / ' + samples.length
    inspector.querySelector('#point-x').textContent = 'x = ' + x
    inspector.querySelector('#point-y').textContent = 'y = ' + y
  }
  slider.addEventListener('input', draw)
  button.addEventListener('click', async () => {
    try {
      if (!samples) {
        const response = await fetch(button.dataset.source)
        if (!response.ok) throw new Error()
        samples = (await response.json()).points
        slider.max = samples.length
      }
      draw()
      inspector.showModal()
      slider.focus()
    } catch {
      show('Could not load samples.')
    }
  })
}
