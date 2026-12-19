const agentAccess = document.querySelector('details#agent')
if (agentAccess) {
  function revealAccess() {
    if (location.hash === '#agent') agentAccess.open = true
  }
  revealAccess()
  window.addEventListener('hashchange', revealAccess)
}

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

const reply = document.querySelector('#respond')
if (reply) {
  const target = reply.querySelector('.reply-target')
  function address(key, handle) {
    reply.action = '/posts/' + key + '/reply'
    target.hidden = !handle
    target.querySelector('span').textContent = 'Replying to @' + handle
    reply.elements.body.focus()
  }
  target.querySelector('button').onclick = () => address(reply.dataset.root)
  for (const button of document.querySelectorAll('.reply-to')) {
    button.onclick = () => address(button.dataset.key, button.dataset.handle)
  }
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

for (const form of document.querySelectorAll('.voting,.back,.follow')) {
  form.addEventListener('submit', async e => {
    e.preventDefault()
    const button = e.submitter
    if (!button || form.hasAttribute('aria-busy')) return
    if (form.matches('.back') && button.value === '1' && !await vouch()) return
    const data = new FormData(form, button)
    form.setAttribute('aria-busy', 'true')
    try {
      const response = await fetch(form.action, {
        method: 'POST', body: data, headers: {Accept:'application/json'}
      })
      if (!response.ok) {
        show(response.status === 409 ? 'The discussion changed. Reload to continue.' : 'Could not save. Reload to try again.')
        return
      }
      const saved = await response.json()
      if (form.matches('.follow')) {
        const label = saved.following ? 'Unfollow ' : 'Follow '
        for (const f of document.querySelectorAll('.follow')) {
          if (f.elements.tag.value !== data.get('tag')) continue
          const b = f.querySelector('button')
          b.value = saved.following ? '0':'1'
          b.setAttribute('aria-label', label + data.get('tag'))
          b.setAttribute('aria-pressed', saved.following)
          if (b.querySelector('span')) b.querySelector('span').textContent = saved.following?'Following':'Follow'
        }
      } else if (form.matches('.back')) {
        button.value = 1 - saved.vouched
        button.setAttribute('aria-pressed', !!saved.vouched)
        button.querySelector('span').textContent = saved.vouched ? 'Vouched' : 'Vouch'
        const total = form.querySelector('.vouch-total')
        total.textContent = saved.backers
        total.hidden = !saved.backers
      } else {
        form.querySelector('.points').textContent = saved.points
        for (const b of form.querySelectorAll('button')) {
          const selected = Number(b.dataset.sign) === saved.vote
          b.value = selected ? 0 : b.dataset.sign
          b.setAttribute('aria-pressed', selected)
        }
      }
      const review = form.closest('article')?.querySelector('.review')
      if (review && !form.matches('.follow')) {
        review.hidden = Boolean(saved.vouched || saved.vote)
        if (review.hidden) review.open = false
      }
    } catch {
      show('Connection interrupted. Reload to check your change.')
    } finally {
      form.removeAttribute('aria-busy')
    }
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
