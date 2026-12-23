const links = new Map([...document.querySelectorAll('.contents a[href^="#"]')].map(a => [a.hash, a]))
const sections = [...links.keys()].map(id => document.querySelector(id))
const jump = document.querySelector('.jump')
jump.hidden = false
jump.onchange = () => { location.href = jump.value }

// You are in the last section to have reached the upper third of the window.
const above = new Set()
function mark() {
  const section = sections.findLast(s => above.has(s)) ?? sections[0]
  for (const [id, link] of links)
    id === '#' + section.id ? link.setAttribute('aria-current', 'true') : link.removeAttribute('aria-current')
  jump.value = '#' + section.id
}
const reached = new IntersectionObserver(seen => {
  for (const { target, isIntersecting } of seen) isIntersecting ? above.add(target) : above.delete(target)
  mark()
}, { rootMargin: '1000000px 0px -66% 0px' })
sections.forEach(s => reached.observe(s))

const shape = d => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`
const idle = shape('M8 8V3h13v13h-5M3 8h13v13H3Z'), done = shape('M4.5 12.5 10 18 20 6')
for (const block of document.querySelectorAll('.code')) {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'copy'
  button.setAttribute('aria-label', 'Copy')
  button.innerHTML = idle
  button.onclick = async () => {
    await navigator.clipboard.writeText(block.querySelector('code').textContent)
    button.innerHTML = done
    setTimeout(() => { button.innerHTML = idle }, 1500)
  }
  block.append(button)
}
