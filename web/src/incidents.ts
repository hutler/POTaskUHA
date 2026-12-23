interface Incident {
  id: string
  revision: number
  instance: string
  issue_id: string
  title: string
  count: number
  first_at: string
  last_at: string
  build_id?: string
  snapshot_id?: string
  task_id?: string
  task_key?: string
  qa_url?: string
  quarantine_count: number
  recommendation?: 'reopen' | 'review'
  late_count: number
  review_count: number
  observed?: BuildSnapshot
  history: { task_id: string; task_key: string; actor: string; reason?: string; created_at: string }[]
}
interface IncidentInbox {
  list: Incident[]
  connections: Integration[]
}
let triage: IncidentInbox | null = null
let triageFilter = 'all'
async function optionalRead<T>(reading: Promise<T>) {
  try {
    return await reading
  } catch (error) {
    if (error instanceof RequestError && error.status === 401) throw error
    return null
  }
}
async function readIncidents(base: string): Promise<IncidentInbox | null> {
  if (currentPage !== 'incidents') return null
  const [list, connections] = await Promise.all([
    items<Incident>(base + '/incidents'),
    items<Integration>(base + '/connections'),
  ])
  return { list, connections }
}
function regression(i: Incident) {
  const status =
    i.recommendation === 'reopen'
      ? 'Возможная регрессия · рекомендуется переоткрыть'
      : i.recommendation === 'review'
        ? 'Требуется ручной разбор · порядок сборок не установлен'
        : ''
  return `${status ? `<div class="regression">${icon('pulse')}${status}</div>` : ''}
 ${i.review_count && i.recommendation === 'reopen' ? `<small>Требуют отдельного разбора · ${i.review_count}</small>` : ''}
 ${i.late_count ? `<small>Поздние события · ${i.late_count}</small>` : ''}
 ${i.quarantine_count ? `<small>Ожидают сверки · ${i.quarantine_count}</small>` : ''}`
}
function incidentMeta(i: Incident) {
  return `<details class="incident-meta"><summary>Сведения Shnir</summary>
   <div>Группа · ${x(joined([i.instance, i.issue_id]))}</div>
   <div>Сборка · ${x(i.build_id || 'неизвестна')}</div>
   ${i.snapshot_id ? `<div>Снимок · ${x(i.snapshot_id)}</div>` : ''}
   <small>Первое событие · ${date(i.first_at)}</small>
   <small>Последнее · ${date(i.last_at)}</small>
   ${(i.history || [])
     .map(
       (h) => `<div class="link-log">${x(h.actor)} → ${x(h.task_key)}
     <small>${date(h.created_at)}${h.reason ? ' · ' + x(h.reason) : ''}</small></div>`,
     )
     .join('')}
 </details>`
}
function observed(i: Incident) {
  return i.observed ? buildLabel(i.observed) : i.build_id || 'Сборка неизвестна'
}
function incidentRow(i: Incident) {
  const task = i.task_key
    ? `<a data-action="open" data-id="${x(i.task_key)}" href="${taskUrl(i.task_key)}">${x(i.task_key)} →</a>`
    : ''
  return `<article class="incident" data-incident="${x(i.id)}">
   <div class="row wrap">
    <div class="grow">
     <small>Shnir · ${x(i.instance)} · ${date(i.last_at)}</small>
     <h2>${x(i.title || 'Падение приложения')}</h2>
    </div>
    <div class="event-count">Событий <b>${i.count}</b></div>
   </div>
   <span class="observed-build">${icon('package')} ${x(observed(i))}</span>
   ${regression(i)}
   <div class="row wrap">
    <div class="grow">${incidentMeta(i)}</div>
    ${i.task_key && i.qa_url === '/' + taskUrl(i.task_key) + '/qa' ? `<a href="${x(i.qa_url)}" class="qa-backlink" data-action="openQA" data-id="${x(i.task_key)}">Проверка QA</a>` : ''}
    ${task}
    ${
      writable()
        ? `<button data-action="linkIncident" data-id="${x(i.id)}">${task ? 'Изменить связь' : 'Связать'}</button>
    ${task ? '' : `<button class="primary" data-action="createIncident" data-id="${x(i.id)}">Создать баг</button>`}`
        : ''
    }
   </div>
 </article>`
}
function incidentsView() {
  if (!triage)
    return '<p class="warning">Не удалось загрузить список групп. Обновите страницу для повторной сверки.</p>'
  const groups = triage.list
  const needs = groups.filter((i) => !i.task_id || i.recommendation || i.quarantine_count)
  const linked = groups.filter((i) => i.task_id)
  const buttons = [
    ['all', 'Все', groups.length],
    ['needs', 'Разобрать', needs.length],
    ['linked', 'Связаны', linked.length],
  ]
  const selected = triageFilter === 'needs' ? needs : triageFilter === 'linked' ? linked : groups
  return `<div class="triage-layout">
  <div>
   <div class="segment row">${buttons.map(([id, text, count]) => `<button data-action="triage" data-id="${id}" aria-pressed="${id === triageFilter}">${text} · ${count}</button>`).join('')}</div>
   ${selected.map(incidentRow).join('') || '<div class="empty">Групп падений нет</div>'}
  </div>
  ${integrations(triage.connections)}
 </div>`
}
function resolveDialog(id: string, create: boolean) {
  const item = triage!.list.find((i) => i.id === id)!
  const targets = tasks.filter((t) => !t.archived && t.status !== 'done' && t.id !== item.task_id)
  const title = create ? 'Создать баг' : item.task_id ? 'Изменить связь' : 'Связать с задачей'
  modal(
    title,
    `<p>${x(item.title)}</p>
  <form data-form="resolve" data-id="${x(item.id)}" data-rev="${item.revision}">
    ${
      create
        ? `<label>Название бага<input name="title" value="Разобрать падение" maxlength="240" required autofocus></label>
    <small>Название видно всем участникам проекта.</small>`
        : `<label>Открытая задача<select required name="task_id" autofocus>${opts(Object.fromEntries(targets.map((t) => [t.id, t.key + ' · ' + t.title])), '', targets.length ? 'Выберите задачу' : 'Нет подходящих задач')}</select></label>`
    }
    ${item.task_id ? `<label>Причина переноса из ${x(item.task_key)}<textarea name="reason" required></textarea></label>` : ''}
    <p>Проверка QA станет обязательной. Для неё потребуется подтверждённый пакет.</p>
    ${saveButtons(title)}
  </form>`,
  )
}
async function resolveIncident(form: HTMLFormElement, data: Record<string, string>) {
  const result = await send<Incident>(
    projectBase() + '/incidents/' + enc(form.dataset.id!) + '/resolve',
    data,
    Number(form.dataset.rev),
  )
  await refreshTask(result.task_id!)
}
