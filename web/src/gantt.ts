// UTC day numbers avoid daylight-saving shifts. Only Today follows the local calendar.
const dayMs = 86400000
const dayOf = (iso: string) => Date.parse(iso + 'T00:00:00Z') / dayMs
const dayISO = (n: number) => new Date(n * dayMs).toISOString().slice(0, 10)
const dayMin = dayOf('0001-01-01'),
  dayMax = dayOf('9999-12-31')
const clampDay = (n: number) => Math.min(dayMax, Math.max(dayMin, n))
const dayText = (n: number) =>
  new Date(n * dayMs).toLocaleDateString('ru-RU', { timeZone: 'UTC', day: 'numeric', month: 'short' })
const weekDay = (n: number) => ((n + 3) % 7 < 0 ? ((n + 3) % 7) + 7 : (n + 3) % 7)
function todayNumber() {
  const now = new Date()
  return Math.floor((now.getTime() - now.getTimezoneOffset() * 60000) / dayMs)
}
let ganttQuery = ''
let ganttScale = 'day'
let ganttAnchor: number | null = null
const ganttTask = (id: string) => planning.board.items.find((t) => t.id === id)!
const ganttPixels = () => (ganttScale === 'day' ? 36 : 12)
const ganttLength = () => (ganttScale === 'day' ? 42 : 126)
type Interval = Pick<Task, 'start_date' | 'due_date'>
function intervalLabel(t: Interval) {
  if (t.start_date && t.due_date) {
    if (t.start_date === t.due_date) return dayText(dayOf(t.start_date))
    return dayText(dayOf(t.start_date)) + ' — ' + dayText(dayOf(t.due_date))
  }
  if (t.due_date) return 'До ' + dayText(dayOf(t.due_date))
  return t.start_date ? 'С ' + dayText(dayOf(t.start_date)) : 'Без дат'
}
function ganttGroups(rows: Task[], visible: Map<string, Task>) {
  const groups = new Map<string, Task[]>(),
    undated: Task[] = []
  for (const t of rows) {
    if (!t.start_date && !t.due_date) {
      undated.push(t)
      continue
    }
    const parent = visible.get(t.parent_id || '')
    const root =
      t.type === 'epic' ? t : parent?.type === 'epic' ? parent : visible.get(parent?.parent_id || '')
    const name = root?.type === 'epic' ? root.key + ' · ' + root.title : 'Без эпика'
    if (!groups.has(name)) groups.set(name, [])
    const group = groups.get(name)!
    if (t.type === 'epic') group.unshift(t)
    else group.push(t)
  }
  if (undated.length) groups.set('Без дат', undated)
  return groups
}
function moveTimeline(action: string, id: string) {
  const old = one('.gantt-scroll')
  const focusDay = ganttAnchor! + Math.floor(old.scrollLeft / ganttPixels())
  if (action === 'day' || action === 'week') {
    ganttScale = action
    ganttAnchor = focusDay
  } else if (action === 'today') ganttAnchor = todayNumber() - 2
  else if (action === 'jump') {
    const t = ganttTask(id)
    ganttAnchor = dayOf(t.start_date || t.due_date!) - 1
  } else ganttAnchor = focusDay + (action === 'next' ? 1 : -1) * (ganttScale === 'day' ? 7 : 28)
  renderApp()
  one('.gantt-scroll').scrollLeft = 0
  if (action !== 'jump') one('[data-action=' + action + ']')?.focus({ preventScroll: true })
}
function ganttHeader(anchor: number, days: number, pixels: number) {
  const today = todayNumber(),
    step = ganttScale === 'day' ? 1 : 7
  const labels = ['пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс']
  let cells = ''
  for (let i = 0; i < days; i += step) {
    const n = anchor + i,
      week = weekDay(n),
      d = new Date(n * dayMs)
    const label =
      step === 1
        ? `<span>${labels[week]}</span><b>${d.getUTCDate()}</b>`
        : `<span>с ${dayText(n)}</span><b>${dayText(n + 6)}</b>`
    cells += `<div title="${dayISO(n)}" class="gantt-day ${week >= 5 && step === 1 ? 'weekend' : ''} ${today >= n && today < n + step ? 'gantt-today' : ''}" data-date="${dayISO(n)}" style="width:${step * pixels}px">${label}</div>`
  }
  return `<div class="gantt-head">
  <div class="gantt-left row"><b class="grow">Задача</b><span>Сроки</span></div>
  <div class="gantt-calendar">${cells}</div></div>`
}
interface BarPosition {
  x: number
  right: number
  y: number
  task: Task
}
function ganttView(rows: Task[]) {
  const visible = new Map(rows.map((t) => [t.id, t]))
  const dates = rows.flatMap((t) => [t.start_date, t.due_date].filter(Boolean).map((d) => dayOf(d!)))
  const days = ganttLength(),
    px = ganttPixels(),
    today = todayNumber()
  const first = ganttAnchor ?? (dates.length ? dates.reduce((a, b) => Math.min(a, b)) : today) - 2
  const anchor = (ganttAnchor = Math.max(
    dayMin,
    Math.min(first - (ganttScale === 'week' ? weekDay(first) : 0), dayMax - days + 1),
  ))
  const last = anchor + days - 1
  const groups = ganttGroups(rows, visible)
  const month = (n: number) =>
    new Date(n * dayMs).toLocaleDateString('ru-RU', { month: 'short', year: 'numeric', timeZone: 'UTC' })
  const title = month(anchor) + (month(anchor) === month(last) ? '' : ' — ' + month(last))
  let content = '',
    y = 0
  const positions = new Map<string, BarPosition>()
  const names = memberMap()
  for (const [name, group] of groups) {
    content += `<div class="gantt-group"><div class="gantt-left"><b>${x(name)}</b> <span class="counter">${group.length}</span></div></div>`
    y += 37
    for (const t of group) {
      const from = t.start_date || t.due_date,
        to = t.due_date || t.start_date
      const edit = writable() && !t.archived
      const assignee = names[t.assignee_id || ''] || 'Без исполнителя'
      const blockers = (t.blocked_by_ids || []).map((id) => visible.get(id)).filter((q): q is Task => !!q)
      const conflicts = blockers.filter((q) => q.due_date && t.start_date && t.start_date <= q.due_date)
      const warning = conflicts.length ? 'Пересечение сроков · ' + conflicts.map((q) => q.key).join(', ') : ''
      const dependencies = blockers.length ? 'Зависит от ' + blockers.map((q) => q.key).join(', ') : ''
      const action = `data-action="dates" data-id="${x(t.id)}"`
      const interval = x(intervalLabel(t))
      let bar = ''
      if (from && to) {
        const start = dayOf(from),
          end = dayOf(to)
        if (start > last || end < anchor) {
          bar = `<button class="gantt-jump" title="Перейти к ${x(from)}" data-action="jump" data-id="${x(t.id)}">${end < anchor ? '← ' : ''}${interval} ${x(from.slice(0, 4))}${start > last ? ' →' : ''}</button>`
        } else {
          const left = Math.max(0, start - anchor) * px,
            right = (Math.min(last, end) - anchor + 1) * px
          positions.set(t.id, { x: left, right, y: y + 39, task: t })
          const full = !!t.start_date && !!t.due_date
          const title = x(t.key + ' · ' + intervalLabel(t) + ' · ' + statuses[t.status])
          const style = `left:${left}px;width:${right - left}px`
          const label = right - left >= 70 ? x(t.key) : ''
          const element = edit ? 'button' : 'span'
          bar = `<${element} ${edit ? action : ''} style="${style}" title="${title}" aria-label="${title}" class="${full ? 'gantt-bar' : 'gantt-marker'} ${t.status} ${conflicts.length ? 'risk' : ''}">
         ${full ? `${edit && start >= anchor ? '<i class="gantt-start"></i>' : ''}${label}${edit && end <= last ? '<i class="gantt-end"></i>' : ''}` : `<i></i><span>${interval}</span>`}
       </${element}>`
        }
      } else bar = `<span class="gantt-undated">Без дат</span>`
      const dateControl = edit
        ? `<button class="gantt-dates" ${action} aria-label="Сроки ${x(t.key)} · ${interval}">${icon('calendar')}${interval}</button>`
        : `<small class="gantt-dates">${interval}</small>`
      content += `<div class="gantt-row" data-task="${x(t.id)}">
      <div class="gantt-left">
        <a class="gantt-task" data-action="open" data-id="${x(t.key)}" href="${taskUrl(t.key)}" title="${x(t.title)}">
         <span class="row">${taskBadge(t)}<span class="pill ${t.status}">${statuses[t.status]}</span><span class="gantt-assignee" title="${x(assignee)}">${x(assignee)}</span></span>
         <strong>${x(t.title)}</strong>
        </a>
        <div class="row">${dateControl}
         ${warning || dependencies ? `<span class="${warning ? 'gantt-conflict' : 'gantt-wait'}" title="${x(warning || dependencies)}">${x(warning || dependencies)}</span>` : ''}
        </div>
      </div>
      <div class="gantt-track">${bar}</div></div>`
      y += 78
    }
  }
  const btn = (action: string, label: string, text = label) =>
    `<button data-action="${action}" aria-label="${label}" title="${label}" ${['week', 'day'].includes(action) ? 'aria-pressed="' + (ganttScale === action) + '"' : ''}>${text}</button>`
  const line =
    today >= anchor && today <= last
      ? `<div class="gantt-now" style="left:${(today - anchor + 0.5) * px}px"></div>`
      : ''
  return `<section class="gantt">
 <div class="gantt-tools row wrap">
  ${btn('prev', 'Назад', '‹')}${btn('today', 'Сегодня')}${btn('next', 'Вперёд', '›')}<b class="grow">${x(title)}</b>
  <div class="segment">${btn('day', 'День')}${btn('week', 'Неделя')}</div>
 </div>
 <div class="gantt-scroll" tabindex="0" role="region" aria-label="Диаграмма Ганта" data-scale="${ganttScale}" data-anchor="${dayISO(anchor)}"
 style="--cell:${ganttScale === 'day' ? px : px * 7}px;--track:${px * days}px">
  <div class="gantt-sheet">${ganttHeader(anchor, days, px)}
   <div class="gantt-body">${content}
    <div class="gantt-overlay">${line}${ganttLinks(positions, px * days, y)}</div>
   </div>
  </div>
 </div></section>`
}
function ganttLinks(positions: Map<string, BarPosition>, width: number, height: number) {
  const arrows: string[] = []
  for (const target of positions.values()) {
    for (const id of target.task.blocked_by_ids || []) {
      const source = positions.get(id)
      if (!source) continue
      const risk = !!(
        source.task.due_date &&
        target.task.start_date &&
        target.task.start_date <= source.task.due_date
      )
      const x1 = source.right,
        y1 = source.y,
        x2 = target.x,
        y2 = target.y
      const mid = y1 + (y2 > y1 ? 24 : -24)
      const route = x2 - x1 >= 18 ? `H${x1 + 8}V${y2}` : `H${x1 + 7} V${mid} H${x2 - 10} V${y2}`
      const label = source.task.key + ' блокирует ' + target.task.key
      arrows.push(
        `<path class="gantt-link ${risk ? 'risk' : ''}" d="M${x1} ${y1}${route}H${x2 - 1}m-4 -4l4 4 -4 4"><title>${x(label)}</title></path>`,
      )
    }
  }
  return `<svg width="${width}" height="${height}" aria-hidden="true">${arrows.join('')}</svg>`
}
