const app = document.querySelector<HTMLElement>('#app')!
const panel = document.querySelector<HTMLDialogElement>('#panel')!
const toast = document.querySelector<HTMLElement>('#toast')!
// The board may have been replaced by a save or a project event while the dialog was open.
let panelOrigin: { view: string; top: number; left: number; chartTop: number; chartLeft: number } | null = null
const viewKey = () => JSON.stringify([me?.user_id, project?.id, currentPage, boardMode, boardQuery()])
function rememberPanelOrigin(button: HTMLElement) {
  returnFocus = button
  panelOrigin = null
  if (!['open', 'openQA', 'move', 'dates'].includes(button.dataset.action || '')) return
  const chart = one('.gantt-scroll')
  panelOrigin = {
    view: viewKey(), left: window.scrollX, top: window.scrollY,
    chartTop: chart?.scrollTop ?? 0, chartLeft: chart?.scrollLeft ?? 0,
  }
}
function restorePanelOrigin() {
  const button = returnFocus
  const saved = panelOrigin
  returnFocus = null
  panelOrigin = null
  if (!saved) return button?.focus()
  if (!button || viewKey() !== saved.view) return
  const matches = Array.from(app.querySelectorAll<HTMLElement>('[data-action]')).filter(
    (el) => el.dataset.action === button.dataset.action && el.dataset.id === button.dataset.id,
  )
  const origin = matches.find((el) => el.className === button.className) ?? matches[0]
  one('.gantt-scroll')?.scrollTo(saved.chartLeft, saved.chartTop)
  window.scrollTo(saved.left, saved.top)
  if (origin) origin.focus({ preventScroll: true })
  else one('[data-action=filters]')?.focus()
}
const enc = encodeURIComponent
const escapeHTML = (v: unknown) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  )
const x = escapeHTML
const one = <T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document) =>
  root.querySelector<T>(selector)!
const paths = {
  import: 'M12 3V15M7 10L12 15L17 10M4 13V20H20V13',
  plugins: 'M4 4H10V10H4ZM14 4H20V10H14ZM4 14H10V20H4ZM17 14V20M14 17H20',
  gantt: 'M3 4H12V7H3ZM8 11H17V14H8ZM13 18H21V21H13Z',
  calendar: 'M3 5H21V21H3ZM3 10H21M8 3V7M16 3V7M8 15H11',
  pulse: 'M2 12H7L10 3L14 21L17 12H22',
  branch: 'M6 3V16M6 13Q18 13 18 7M3 19a3 3 0 1 1 6 0a3 3 0 1 1-6 0M15 5a3 3 0 1 1 6 0a3 3 0 1 1-6 0',
  package: 'M3 7L12 2L21 7V17L12 22L3 17ZM3 7L12 12L21 7M12 12V22M7 5L16 10',
  board: 'M3 4H21V20H3ZM9 4V20M15 4V20',
  inbox: 'M3 13L6 4H18L21 13V20H3ZM3 13H8L10 16H14L16 13H21',
  flag: 'M5 21V4Q9 1 13 4T21 4V13Q17 16 13 13T5 13',
  qa: 'M4 13L9 18L20 6',
  search: 'M18 10a8 8 0 11-16 0 8 8 0 0116 0M16 16l6 6',
  filters: 'M3 6H21M6 12H18M9 18H15',
  move: 'M7 3L3 7L7 11M3 7H21M17 13L21 17L17 21M3 17H21',
  ai: 'M10 3Q10 12 19 13Q10 14 10 23Q9 14 1 13Q9 12 10 3ZM19 1V7M16 4H22',
  add: 'M12 5v14M5 12h14',
  close: 'M5 5l14 14M19 5L5 19',
  menu: 'M3 5h18M3 12h18M3 19h18',
  list: 'M8 6h13M8 12h13M8 18h13 M3 6h.5M3 12h.5M3 18h.5',
  team: 'M5 8a3.5 3.5 0 1 0 7 0 3.5 3.5 0 1 0-7 0M2 20v-1a6.5 5 0 0 1 13 0v1M16 5a3 3 0 0 1 0 6M18 14q4 1 4 5v1',
  user: 'M4 21v-2a6 6 0 016-6h4a6 6 0 016 6v2 M16 6a4 4 0 11-8 0 4 4 0 018 0',
  archive: 'M3 4H21V8H3ZM5 8V20H19V8M10 12H14',
  logout: 'M10 4H3V20H10M8 12H21M16 7L21 12L16 17',
  refresh: 'M4 10a8.5 8.5 0 11.6 6 M4 4v6h6',
  stop: 'M21 12a9 9 0 11-18 0 9 9 0 0118 0M6 6l12 12',
  bug: 'M6 11a6 6 0 0112 0v5a6 6 0 01-12 0z M6 13H2m20 0h-4 M3 6l3 3m15-3-3 3M7 3l2 3m8-3-2 3M6 17l-3 3m15-3 3 3M12 14v7M6 10h12',
  task: 'M4 4h16v16H4z M8 12l3 3 5-6',
  story: 'M6 3h12v18l-6-4-6 4z',
  epic: 'M14 2L5 13H11L10 22L19 10H13Z',
  subtask: 'M4 4h6v6H4zM14 14h6v6h-6zM7 10v7h7',
  link: 'M10 13l4-4M7 11l-2 2a4 4 0 0 0 6 6l3-3M17 13l2-2a4 4 0 0 0-6-6l-3 3',
  edit: 'M4 16L16 4L20 8L8 20H4V16ZM14 6L18 10',
  more: 'M7 10L12 15L17 10',
}
function icon(name: keyof typeof paths) {
  return `<svg width="18" height="18" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[name]}"/></svg>`
}
const logo = `<div class="brand"><svg width="30" height="30" viewBox="0 0 30 30" aria-hidden="true"><path fill="#ff8458" d="M1 4h28l-5 8H12l-4 7H1z"/><path fill="#ffbf81" d="M13 15h11l-5 8h-6l-4 6H5z"/></svg>POTaskUHA</div>`
function initials(s: string) {
  const words = s.trim().split(/\s+/)
  const name = words.length > 1 ? words[0][0] + words[1][0] : s.slice(0, 2)
  return `<span class="avatar tone${(s.charCodeAt(0) || 0) % 5}" aria-hidden="true">${x(name.toUpperCase())}</span>`
}
function opts(map: Record<string, string>, value?: string | null, empty?: string) {
  const choices = empty !== undefined ? [['', empty], ...Object.entries(map)] : Object.entries(map)
  return choices
    .map(([id, text]) => `<option value="${x(id)}" ${id === value ? 'selected' : ''}>${x(text)}</option>`)
    .join('')
}
function val(form: HTMLFormElement, name: string) {
  return String(new FormData(form).get(name) ?? '')
}
function date(value: string) {
  return x(new Date(value).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' }))
}
let toastTimer: number
function notice(text: string) {
  toast.textContent = text
  clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => (toast.textContent = ''), 3600)
}
const errBox = '<div class="error" role="alert" tabindex="-1"></div>'
const closeButton = `<button type="button" class="plain" data-action="close" aria-label="Закрыть">${icon('close')}</button>`
function modal(title: string, html: string, drawer = false) {
  panel.className = drawer ? 'drawer' : ''
  panel.innerHTML = `<div class="bar"><h2 id="dialog-title">${title}</h2>${closeButton}</div>${errBox}${html}`
  if (!panel.open) panel.showModal()
  panel.scrollTop = 0
  ;(
    panel.querySelector<HTMLElement>('[autofocus]') || panel.querySelector<HTMLElement>('[data-action=close]')
  )?.focus()
}
const saveButtons = (label = 'Сохранить') =>
  `<div class="row right"><button type="button" data-action="close" class="plain">Отмена</button><button class="primary">${label}</button></div>`
