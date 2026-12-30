const shape = d => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`
const idle = shape('M8 8V3h13v13h-5M3 8h13v13H3Z'), done = shape('M4.5 12.5 10 18 20 6')
for (const block of document.querySelectorAll('.code:not(.tabs),.choice')) {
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
