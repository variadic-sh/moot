const links = new Map([...document.querySelectorAll('.contents a')].map(a => [a.hash, a]))
const sections = [...links.keys()].map(id => document.querySelector(id))
const jump = document.querySelector('.jump select')
jump.parentElement.hidden = false
jump.onchange = () => { location.href = jump.value }

// You are in the last section to have come near the top of the window. At the end of the page, where the last ones can't
// come that far, you are in the one you asked for, or in the last.
const above = new Set(), foot = document.querySelector('footer')
function mark() {
  const here = Math.max(0, sections.findLastIndex(s => above.has(s))),
    asked = sections.findIndex(s => '#' + s.id === location.hash)
  const section = sections.at(!above.has(foot) ? here : asked >= here ? asked : -1)
  for (const [id, link] of links)
    id === '#' + section.id ? link.setAttribute('aria-current', 'true') : link.removeAttribute('aria-current')
  jump.value = '#' + section.id
}
const note = seen => {
  for (const { target, isIntersecting } of seen) isIntersecting ? above.add(target) : above.delete(target)
  mark()
}
const reached = new IntersectionObserver(note, { rootMargin: '1000000px 0px -86% 0px' })
sections.forEach(s => reached.observe(s))
new IntersectionObserver(note, { threshold: 1 }).observe(foot)
addEventListener('hashchange', mark)

// The page as Markdown, to paste into an agent.
const said = el => {
  if (el.nodeType === 3) return el.data.replace(/\s+/g, ' ')
  const inside = [...el.childNodes].map(said).join('')
  return el.localName === 'code' ? '`' + el.textContent + '`' : el.localName === 'a' ? `[${inside}](${el.href})` : inside
}
const fenced = el => '```\n' + el.textContent.trimEnd() + '\n```'
const row = cells => '| ' + [...cells].map(said).join(' | ') + ' |'
const written = el => {
  if (el.matches('.tabs')) return [...el.querySelectorAll('label')].map(l => l.textContent + ':\n\n' + fenced(l.nextElementSibling.querySelector('code'))).join('\n\n')
  if (el.matches('.code')) return [...el.querySelectorAll('code')].map(fenced).join('\n\n')
  if (el.matches('table')) {
    const [head, ...rows] = el.rows
    return [row(head.cells), row(head.cells).replace(/[^|]+/g, ' --- '), ...rows.map(r => row(r.cells))].join('\n')
  }
  if (el.matches('dl')) return [...el.children].map(d => `- \`${[...d.querySelector('dt').children].map(x => x.textContent).join(' ')}\`: ${said(d.querySelector('dd'))}`).join('\n')
  return el.matches('.usual,.other') && getComputedStyle(el).display === 'none' ? '' : (el.matches('h3') ? '### ' : '') + said(el).trim()
}
const whole = document.querySelector('.whole')
if (whole) {
  const shape = d => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`
  const idle = shape('M8 8V3h13v13h-5M3 8h13v13H3Z') + 'Copy page'
  whole.innerHTML = idle
  whole.hidden = false
  whole.onclick = async () => {
    const page = document.querySelector('.guide')
    const parts = ['# ' + page.querySelector('h1').textContent, page.querySelector('.lead').textContent]
    for (const s of sections) parts.push('## ' + s.querySelector('h2').textContent, ...[...s.children].slice(1).map(written))
    await navigator.clipboard.writeText(parts.filter(Boolean).join('\n\n') + '\n')
    whole.innerHTML = shape('M4.5 12.5 10 18 20 6') + 'Copied'
    setTimeout(() => { whole.innerHTML = idle }, 1500)
  }
}
