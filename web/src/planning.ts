function planningTasks(list: Task[]) {
  return (
    list
      .sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0))
      .map(
        (t) => `<div class="plan-row" data-task="${x(t.id)}" draggable="${canPlan() && workItem(t)}">
    <a class="row task-row" href="${taskUrl(t.key)}" data-action="open" data-id="${x(t.key)}" draggable="false">
    ${taskBadge(t)}<b class="grow">${x(t.title)}</b>${t.blocked ? icon('stop') : ''}${statusBadge(t)}</a>
    ${canPlan() && workItem(t) ? moveButton(t) : ''}</div>`,
      )
      .join('') || '<p class="placeholder">Нет задач</p>'
  )
}
function sprintCaption(s: Sprint) {
  return [teamMap()[s.team_id], s.goal, s.start_date, s.end_date].filter(Boolean).map(x).join(' · ')
}
function backlogView() {
  const sprints = planning.sprints.filter((s) => !teamId || s.team_id === teamId)
  const groups = sprints
    .filter((s) => s.status !== 'closed')
    .map((s) => {
      const active = s.status === 'active'
      return `<section class="plan-section" data-sprint="${x(s.id)}">
      <div class="row wrap"><h2 class="grow">${x(s.name)}</h2><span class="pill ${active ? 'in_progress' : ''}">${active ? 'Активный' : 'Запланирован'}</span>
      <button data-action="showSprint" data-id="${x(s.id)}">На доску</button>
      ${canPlan() ? `<button data-action="${active ? 'finishSprint' : 'startSprint'}" class="primary" data-id="${x(s.id)}">${active ? 'Завершить' : 'Начать'}</button>` : ''}</div>
      <small>${sprintCaption(s)} · Готово ${s.done} из ${s.total}</small>
      ${planningTasks(tasks.filter((t) => t.sprint_id === s.id && workItem(t)))}</section>`
    })
    .join('')
  const remaining = tasks.filter(
    (t) => !t.sprint_id && workItem(t) && t.status !== 'done' && (!teamId || t.team_id === teamId),
  )
  return `${
    canPlan()
      ? `<div class="row"><button data-action="${teams.length ? 'newSprint' : 'team'}" class="primary">${icon('add')}${teams.length ? 'Создать спринт' : 'Создать команду'}</button>
   <button data-action="newVersion">Создать версию</button></div>`
      : ''
  }
   ${groups}
   <section class="plan-section" data-sprint="backlog">
    <h2>Бэклог · ${remaining.length}</h2>${planningTasks(remaining)}
   </section>
   ${sprints
     .filter((s) => s.status === 'closed')
     .map(
       (s) =>
         `<div class="row plan-section"><span class="grow">${x(s.name)} · Завершён</span><button data-action="snapshot" data-id="${x(s.id)}">Состав</button></div>`,
     )
     .join('')}`
}
function versionsView() {
  const names = new Set([...planning.versions, ...tasks.map((t) => t.version).filter(Boolean)])
  return (
    releaseOverview(planning.releases) +
    (canPlan() ? '<button class="primary" data-action="newVersion">Создать версию</button>' : '') +
    (Array.from(names)
      .map((name) => {
        const group = tasks.filter((t) => t.version === name && workItem(t))
        const pending = group.filter((t) => t.status !== 'done')
        return `<section class="plan-section">
        <h2>${x(name)}</h2><p>Открыто ${pending.length} из ${group.length} · Блокировок ${pending.filter((t) => t.blocked).length} · На проверке ${pending.filter((t) => t.status === 'in_review').length}</p>
        ${Array.from(new Set(group.map((t) => t.team_id)))
          .map((team) => {
            const subset = group.filter((t) => t.team_id === team)
            return `<details open><summary>${x(teamMap()[team || ''] || 'Без команды')} · ${subset.length}</summary>${planningTasks(subset)}</details>`
          })
          .join('')}
      </section>`
      })
      .join('') || '<p class="empty">Версий пока нет</p>')
  )
}
function newSprint() {
  modal(
    'Новый спринт',
    `<form data-form="sprint"><label>Название<input name="name" required autofocus></label>
    <label>Команда<select name="team_id" required>${opts(teamMap(), teamId)}</select></label>
    <label>Цель<textarea name="goal"></textarea></label>
    <div class="pair"><label>Начало<input type="date" name="start_date"></label>
    <label>Окончание<input type="date" name="end_date"></label></div>${saveButtons('Создать')}</form>`,
  )
}
async function previewSprint(id: string, history = false) {
  const sprint = await request<Sprint & { items: Summary[] }>(
    projectBase() + '/sprints/' + enc(id) + '/preview',
  )
  const targets = planning.sprints.filter(
    (s) => s.id !== id && s.team_id === sprint.team_id && s.status === 'planned',
  )
  const rows = sprint.items.map((t) => `<p>${x(t.key)} · ${x(t.title)} · ${x(statuses[t.status])}</p>`)
  modal(
    history ? 'Состав спринта' : 'Завершить спринт?',
    `<h3>${x(sprint.name)}</h3>
    <p>Готово ${sprint.done} из ${sprint.total} · Осталось ${sprint.total - sprint.done}</p>
    <details open><summary>Задачи</summary>${rows.join('')}</details>
    ${
      history
        ? ''
        : `<form data-form="finishSprint" data-id="${x(id)}" data-rev="${sprint.revision}">
    <label>Перенести незавершённые задачи<select name="target_sprint_id">${opts(Object.fromEntries(targets.map((s) => [s.id, s.name])), '', 'В бэклог')}</select></label>
    ${saveButtons('Завершить')}</form>`
    }`,
    true,
  )
}
const allowedSprints = (t: Task) =>
  planning.sprints.filter((s) => s.status !== 'closed' && (!t.team_id || t.team_id === s.team_id))
function moveDialog(id: string, status?: Status) {
  const t = tasks.find((t) => t.id === id)!
  const sprintOpts = Object.fromEntries(allowedSprints(t).map((s) => [s.id, s.name]))
  modal(
    'Переместить ' + x(t.key),
    `<form data-form="move" data-id="${x(t.id)}" data-rev="${planning.board.revision}" data-task-rev="${t.revision}">
    <p>${x(t.title)}</p>
    <label>Статус<select name="status">${opts(statuses, status || t.status)}</select></label>
    ${t.status === 'done' ? '<label>Причина повторного открытия<input name="reason"></label>' : ''}
    ${
      canPlan() && workItem(t)
        ? `<label>Спринт<select id="moveSprint" name="sprint_id">${opts({ backlog: 'Бэклог', ...sprintOpts }, t.sprint_id || 'backlog')}</select></label>
      <label>Расположение<select name="before_id" id="position"></select></label>`
        : ''
    }
    ${saveButtons('Переместить')}</form>`,
  )
  if (one('#moveSprint')) updatePositions()
}
function updatePositions() {
  const form = one<HTMLFormElement>('[data-form=move]')
  const scope = val(form, 'sprint_id')
  const targets = tasks.filter(
    (t) => t.id !== form.dataset.id && (t.sprint_id || 'backlog') === scope && workItem(t),
  )
  one('#position').innerHTML = opts(
    Object.fromEntries(targets.map((t) => [t.id, 'Перед ' + t.key + ' · ' + t.title])),
    '',
    'В конец',
  )
}
async function moveTask(id: string, data: Record<string, unknown>, revision: number) {
  const form = one<HTMLFormElement>('[data-form=move]', panel)
  try {
    await send(taskPath(id) + '/move', data, revision)
  } catch (e) {
    if (form && !(e instanceof RequestError && e.status === 412)) throw e
    await refreshBoard()
    const latest = tasks.find((row) => row.id === id)
    if (form?.isConnected && latest) {
      form.dataset.rev = String(planning.board.revision)
      form.dataset.taskRev = String(latest.revision)
      const sprint = planning.sprints.find((s) => s.id === latest.sprint_id)
      confirmStatusChange(form, latest, workItem(latest) ? ' · ' + (sprint?.name || 'Бэклог') : '')
      return
    }
    throw e
  }
  if (!form) return refreshBoard()
  await afterTaskSave(form, async () => {
    await refreshBoard()
    if (form.isConnected) exitPanel()
  })
}
let dragging = ''
const markDrop = () =>
  document.querySelectorAll('.over,.before').forEach((el) => el.classList.remove('over', 'before'))
app.addEventListener('dragstart', (e) => {
  const card = (e.target as Element).closest<HTMLElement>('[data-task]')
  if (!card || !card.draggable || !e.dataTransfer) return
  dragging = card.dataset.task!
  e.dataTransfer.setData('text/plain', dragging)
  e.dataTransfer.effectAllowed = 'move'
})
app.addEventListener('dragover', (e) => {
  const col = (e.target as Element).closest('[data-status],[data-sprint]')
  if (!dragging || !col) return
  e.preventDefault()
  markDrop()
  col.classList.add('over')
  if (canPlan()) (e.target as Element).closest('[data-task]')?.classList.add('before')
})
app.addEventListener('dragend', () => {
  markDrop()
  dragging = ''
})
app.addEventListener('drop', (e) => {
  const col = (e.target as Element).closest<HTMLElement>('[data-status],[data-sprint]')
  if (!dragging || !col) return
  e.preventDefault()
  const t = tasks.find((t) => t.id === dragging)
  const before = (e.target as Element).closest<HTMLElement>('[data-task]')?.dataset.task
  dragging = ''
  markDrop()
  if (!t || t.id === before) return
  const { status, sprint } = col.dataset
  if (t.status === 'done' && status && status !== t.status) return moveDialog(t.id, status as Status)
  const data: Record<string, unknown> = { task_revision: t.revision }
  if (status) data.status = status
  if (sprint) data.sprint_id = sprint
  if (
    canPlan() &&
    before &&
    (sprint || (t.sprint_id ?? '') === (tasks.find((q) => q.id === before)?.sprint_id ?? ''))
  )
    data.before_id = before
  run(() => moveTask(t.id, data, planning.board.revision))
})
