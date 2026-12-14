// This view has no workbench bridge. It can only answer its own native prompt.
const { ipcRenderer } = require('electron')

ipcRenderer.once('ih:access-context', (_event, { theme, language, labels, folder }) => {
  const get = (id) => document.getElementById(id)
  document.documentElement.dataset.theme = theme
  document.documentElement.lang = language
  for (const element of document.querySelectorAll('[data-label]')) {
    const key = element.textContent.trim()
    element.textContent = labels[key] ?? key
  }
  get('folder').textContent = folder
  const cancel = get('cancel'),
    confirm = get('confirm'),
    learn = get('learn')
  let done = false
  function finish(accepted) {
    if (done) return
    done = true
    cancel.disabled = confirm.disabled = true
    ipcRenderer.send('ih:access-result', accepted)
  }
  confirm.addEventListener('click', (event) => {
    if (event.isTrusted && event.button === 0) finish(true)
  })
  cancel.addEventListener('click', () => finish(false))
  document.addEventListener('click', (event) => {
    if (event.target === document.body) finish(false)
  })
  learn.addEventListener('click', () => {
    const more = get('more')
    more.hidden = !more.hidden
    learn.setAttribute('aria-expanded', String(!more.hidden))
    if (!more.hidden) more.scrollIntoView({ block: 'nearest' })
  })
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      finish(false)
    } else if (event.key === 'Tab') {
      const buttons = [learn, cancel, confirm]
      event.preventDefault()
      const index = buttons.indexOf(document.activeElement)
      buttons[(index + (event.shiftKey ? 2 : 1)) % 3].focus()
    }
  })
  cancel.focus({ preventScroll: true })
  ipcRenderer.send('ih:access-ready')
})
