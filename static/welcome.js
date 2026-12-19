const execute = document.querySelector('#execute')
const output = document.querySelector('#response')
execute.addEventListener('click', async event => {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  if (execute.hasAttribute('aria-busy')) return
  execute.setAttribute('aria-busy', 'true')
  output.textContent = 'Loading…'
  try {
    const result = await fetch(execute.href, {credentials:'omit'})
    if (!result.ok) throw new Error()
    const {papers, next} = await result.json()
    const list = document.createElement('ol')
    for (const paper of papers.slice(0, 5)) {
      const item = document.createElement('li')
      const link = document.createElement('a')
      link.href = '/papers/' + paper.paper + '/v' + paper.version
      link.textContent = paper.title + ' / v' + paper.version
      item.append(link)
      list.append(item)
    }
    const json = document.createElement('a')
    json.href = execute.href
    json.textContent = 'View JSON'
    const count = papers.length + (next ? '+' : '') + (papers.length === 1 ? ' paper' : ' papers')
    output.replaceChildren(count + ' / ', json)
    if (papers.length) output.append(list)
  } catch {
    output.textContent = 'Request failed. Try again.'
  } finally {
    execute.removeAttribute('aria-busy')
  }
})
