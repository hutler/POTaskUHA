interface BoardData {
  items: Task[]
  revision: number
  counts: Record<Status, number>
  work_total: number
  work_done: number
  total: number
  done: number
  next_cursor?: string
}
interface Sprint {
  id: string
  team_id: string
  name: string
  goal?: string
  start_date?: string
  end_date?: string
  status: 'active' | 'planned' | 'closed'
  total: number
  done: number
  revision: number
}
interface SavedFilter {
  id: string
  name: string
  query: Record<string, string>
  shared: boolean
  owner_id: string
  revision: number
}
interface PlanData {
  board: BoardData
  sprints: Sprint[]
  versions: string[]
  saved: SavedFilter[]
  releases: ReleaseOverview | null
}
let planning: PlanData
let filters: Record<string, string> = {}
let boardMode = 'columns'
let selectedFilter = ''
let showPages = 1
const canPlan = () => writable() && ['owner', 'planner'].includes(project!.role)
const workplace = () => ['tasks', 'review', 'assigned', 'blocked', 'archive'].includes(currentPage)
const workItem = (t: Task) => t.type !== 'epic' && t.type !== 'subtask'
function resetView(keepMode = false) {
  filters = {}
  selectedFilter = ''
  if (!keepMode) {
    boardMode = 'columns'
    ganttAnchor = null
    ganttScale = 'day'
  }
  showPages = 1
  teamId = ''
}
function boardQuery() {
  const q = { ...filters }
  if (teamId) q.team = teamId
  if (currentPage === 'assigned') q.assignee = 'me'
  if (currentPage === 'blocked') q.blocked = 'true'
  if (currentPage === 'review') q.status = 'in_review'
  if (currentPage === 'archive') q.archived = 'true'
  return q
}
async function readBoard(base: string) {
  const search = new URLSearchParams({ ...boardQuery(), limit: '100' })
  const result = await request<BoardData>(base + '/board?' + search)
  for (let i = 1; i < showPages && result.next_cursor; i++) {
    search.set('cursor', result.next_cursor)
    const page = await request<BoardData>(base + '/board?' + search)
    result.items.push(...page.items)
    result.next_cursor = page.next_cursor
  }
  return result
}
async function getPlanning(base: string): Promise<PlanData> {
  const [board, sprints, versions, saved, releases] = await Promise.all([
    readBoard(base),
    items<Sprint>(base + '/sprints'),
    items<{ name: string }>(base + '/versions'),
    items<SavedFilter>(base + '/filters'),
    currentPage === 'versions' ? optionalRead(request<ReleaseOverview>(base + '/releases')) : null,
  ])
  return { board, sprints, versions: versions.map((v) => v.name), saved, releases }
}
async function refreshBoard(focus?: string) {
  await loadProject()
  if (focus) document.getElementById(focus)?.focus()
}
async function setFilter(key: string, value: string, focus?: string) {
  if (value) filters[key] = value
  else delete filters[key]
  selectedFilter = ''
  showPages = 1
  await refreshBoard(focus)
}
function projectView(name: string) {
  const state = project!.archived ? ' · Только чтение' : ''
  if (workplace()) return boardView(name + state)
  const heading = `<div class="heading row"><h1 class="grow">${name + state}</h1>
   ${currentPage === 'backlog' ? teamSelector() : ''}</div>`
  if (currentPage === 'backlog') return heading + backlogView()
  if (currentPage === 'versions') return heading + versionsView()
  if (currentPage === 'inbox') return heading + inboxView()
  if (currentPage === 'incidents') return heading + incidentsView()
  if (project?.role === 'owner' && adminPage())
    return heading + (currentPage === 'imports' ? jiraView() : extensionView())
  return heading + renderPeople()
}
function teamSelector() {
  return `<select id="team" aria-label="Команда">${opts({ ...teamMap(), ...(filters.team === 'none' ? { none: 'Без команды' } : {}) }, teamId || filters.team, filters.team?.includes(',') ? 'Несколько команд' : 'Все команды')}</select>`
}
const named = (values: string[]) => Object.fromEntries(values.filter(Boolean).map((v) => [v, v]))
function sprintMap() {
  return Object.fromEntries(planning.sprints.filter((s) => s.status !== 'closed').map((s) => [s.id, s.name]))
}
function boardTools() {
  const disciplines = named(tasks.map((t) => t.discipline || ''))
  const buttons = members
    .slice(0, 7)
    .map(
      (m) =>
        `<button class="person" data-action="assignee" data-id="${x(m.user_id)}" title="${x(m.username)}" aria-label="${x(m.username)}" aria-pressed="${filters.assignee === m.user_id}">${initials(m.username)}</button>`,
    )
    .join('')
  const saved = Object.fromEntries(planning.saved.map((s) => [s.id, s.name + (s.shared ? ' · проект' : '')]))
  const pill = (id: string, label: string, svg: keyof typeof paths, pressed = false) =>
    `<button class="chip" data-action="${id}" aria-pressed="${pressed}" title="${label}">${icon(svg)}${label}</button>`
  const filterActive = Object.keys(filters).length || teamId
  return `<div class="controls row wrap">
    ${currentPage === 'assigned' ? '' : `<div class="members">${buttons}</div>`}
    ${teamSelector()}
    <select aria-label="Дисциплина" id="discipline" data-filter="discipline">${opts(disciplines, filters.discipline, 'Все дисциплины')}</select>
    ${pill('bugs', 'Баги', 'bug', filters.type === 'bug')}
    ${pill('filters', 'Фильтры', 'filters', !!filterActive)}
    ${planning.saved.length ? `<select aria-label="Сохранённые фильтры" id="saved">${opts(saved, selectedFilter, 'Сохранённые')}</select>` : ''}
    ${filterActive || teamId ? `<button data-action="clear" class="plain" aria-label="Сбросить фильтры" title="Сбросить фильтры">${icon('close')}</button>` : ''}
    <div class="segment">${pill('columns', 'Доска', 'board', boardMode === 'columns')}${pill('rows', 'Список', 'list', boardMode === 'rows')}${pill('gantt', 'Гант', 'gantt', boardMode === 'gantt')}</div>
  </div>`
}
function boardView(name: string) {
  const b = planning.board,
    sprint = planning.sprints.find((s) => s.id === filters.sprint)
  const total = b.work_total ?? b.total,
    done = b.work_done ?? b.done
  const sub = [
    sprint?.goal,
    sprint?.start_date && sprint.end_date ? sprint.start_date + ' — ' + sprint.end_date : '',
    'Найдено задач · ' + b.total,
  ]
    .filter(Boolean)
    .join('  ·  ')
  const heading = `<div class="heading row">
    <div class="grow">
      ${
        currentPage === 'tasks' && planning.sprints.some((s) => s.status !== 'closed')
          ? `<h1><select id="sprint" data-filter="sprint" aria-label="Выбор спринта">${opts({ active: 'Активные спринты', ...sprintMap(), backlog: 'Бэклог' }, filters.sprint, project!.archived ? 'Архив проекта' : 'Все задачи')}</select></h1>`
          : `<h1>${currentPage === 'tasks' && !project!.archived ? 'Все задачи' : name}</h1>`
      }
      <small>${x(sub)}</small>
    </div>
    <div class="progress"><small>Готово ${done} из ${total}${total !== b.total ? ' рабочих задач' : ''}</small><progress max="${Math.max(1, total)}" value="${done}" aria-label="Прогресс рабочих задач"></progress></div>
  </div>`
  const columns = (Object.keys(statuses) as Status[])
    .map((status) => {
      const col = b.items.filter((t) => t.status === status)
      return `<section class="column" data-status="${status}">
      <h3 class="row"><i class="dot ${status}"></i><span id="column-${status}">${statuses[status]}</span><span class="counter">${b.counts?.[status] ?? col.length}</span></h3>
      ${col.map(taskCard).join('')}
      ${!col.length ? '<div class="placeholder">Нет задач</div>' : ''}
    </section>`
    })
    .join('')
  return (
    heading +
    boardTools() +
    (boardMode === 'gantt' && b.total
      ? ganttView(b.items)
      : boardMode === 'rows' || !b.total
        ? taskList(b.items)
        : `<div class="kanban">${columns}</div>`) +
    (b.next_cursor
      ? `<button class="load-more" data-action="more">Показать ещё · ${b.items.length} из ${b.total}</button>`
      : '')
  )
}
const prioritySymbols = { low: '⌄', medium: '=', high: '↑' }
function taskCard(t: Task) {
  const name = members.find((m) => m.user_id === t.assignee_id)?.username
  const move = writable() && !t.archived
  const d = t.discipline || types[t.type]
  const tag = ['Геймплей', 'Арт', 'Звук', 'Интерфейс', 'Движок', 'Дизайн'].indexOf(d)
  return `<article class="ticket" data-task="${x(t.id)}" draggable="${move}">
    <a class="task-row" data-action="open" data-id="${x(t.key)}" href="${taskUrl(t.key)}" draggable="false" aria-describedby="column-${t.status}">
      <span class="row">${taskBadge(t)}
      <span class="priority ${t.priority}" aria-label="Приоритет · ${x(priorities[t.priority])}" title="${x(priorities[t.priority])}">${prioritySymbols[t.priority]}</span></span>
      ${t.preview_id ? `<img loading="lazy" src="${apiRoot + taskPath(t.id) + '/attachments/' + enc(t.preview_id)}?preview=true" alt="">` : ''}
      <strong>${x(t.title)}</strong>
      ${t.build_label ? `<span class="build-label">${icon('package')} ${x(t.build_label)}</span>` : ''}
      ${t.blocked ? `<span class="block">${icon('stop')}${x(t.block_reason || 'Есть зависимости')}</span>` : ''}
      <span class="row"><span class="tag tag${tag}">${x(d)}</span>
      ${t.estimate != null ? `<small>${t.estimate} б.</small>` : ''}
      ${name ? `<span class="person" title="${x(name)}" aria-label="${x(name)}">${initials(name)}</span>` : ''}</span>
    </a>
    ${move ? moveButton(t) : ''}
  </article>`
}
function moveButton(t: Task) {
  return `<button type="button" class="plain move" data-action="move" data-id="${x(t.id)}" aria-label="Переместить ${x(t.key)}" title="Переместить">${icon('move')}</button>`
}
function filterDialog() {
  const f = boardQuery()
  const editing = planning.saved.find((s) => s.id === selectedFilter && s.owner_id === me!.user_id)
  const checks = (field: string, label: string, choices: Record<string, string>) => {
    const selected = String(f[field] || '').split(',')
    return `<fieldset class="check-group"><legend>${label}</legend>${Object.entries(choices)
      .map(
        ([k, v]) =>
          `<label class="row"><input type="checkbox" name="${field}" value="${x(k)}" ${selected.includes(k) ? 'checked' : ''}>${x(v)}</label>`,
      )
      .join('')}</fieldset>`
  }
  const versions = named([...planning.versions, ...tasks.map((t) => t.version || '')])
  modal(
    'Фильтры задач',
    `<form data-form="filters" data-id="${x(editing?.id)}">
    <label>Текст или ключ<input name="q" value="${x(f.q)}"></label>
    <div class="pair">
     ${checks('status', 'Статус', statuses)}${checks('type', 'Тип', types)}
     ${checks('team', 'Команда', { none: 'Без команды', ...teamMap() })}${checks('assignee', 'Исполнитель', { me: 'Мои', none: 'Без исполнителя', ...memberMap() })}
     ${checks('sprint', 'Спринт', { backlog: 'Бэклог', active: 'Активные', ...sprintMap() })}
     ${checks('discipline', 'Дисциплина', named(tasks.map((t) => t.discipline || '')))}
     ${checks('version', 'Версия', versions)}
    </div>
    <div class="pair"><label>Блокировка<select name="blocked">${opts({ true: 'Заблокированы', false: 'Свободны' }, String(f.blocked ?? ''), 'Любая')}</select></label>
    <label>Порядок<select name="sort">${opts({ rank: 'Вручную', priority: 'По приоритету', title: 'По названию', newest: 'Сначала новые', oldest: 'Сначала старые' }, f.sort)}</select></label></div>
    <label>${editing ? 'Обновить фильтр' : 'Сохранить как'}<input name="filterName" value="${x(editing?.name)}" placeholder="Необязательно"></label>
    ${canPlan() ? `<label class="row"><input type="checkbox" name="shared" ${editing?.shared ? 'checked' : ''}>Для всей команды</label>` : ''}
    ${editing ? `<button type="button" class="danger" data-action="deleteFilter" data-id="${x(editing.id)}">Удалить фильтр</button>` : ''}
    ${saveButtons('Применить')}</form>`,
    true,
  )
}
async function applyFilters(form: HTMLFormElement) {
  const fields = new FormData(form)
  const query: Record<string, string | boolean> = {}
  for (const field of [
    'q',
    'status',
    'type',
    'team',
    'assignee',
    'sprint',
    'discipline',
    'version',
    'blocked',
    'sort',
  ]) {
    const value = fields.getAll(field).join(',').trim()
    if (value && value !== 'rank') query[field] = field === 'blocked' ? value === 'true' : value
  }
  const name = val(form, 'filterName').trim()
  const editing = planning.saved.find((s) => s.id === form.dataset.id)
  let selected = ''
  if (name) {
    const data = { name, shared: fields.has('shared'), query }
    const path = projectBase() + '/filters'
    const result = editing
      ? await patch<SavedFilter>(path + '/' + enc(editing.id), data, editing.revision)
      : await send<SavedFilter>(path, data)
    selected = result.id
  }
  resetView(true)
  selectedFilter = selected
  exitPanel()
  currentPage = 'tasks'
  filters = Object.fromEntries(Object.entries(query).map(([k, v]) => [k, String(v)]))
  await refreshBoard()
  one('[data-action=filters]')?.focus()
}
