let detail: TaskView | null = null
const drafts = new Map<string, string>()
const taskTag = (task: Summary) =>
  `<a href="${taskUrl(task.key)}" data-action="open" data-id="${x(task.key)}">${x(task.key)} · ${x(task.title)}</a>`
const taskBadge = (t: Task) =>
  `<span class="task-key ${x(t.type)}" title="${x(types[t.type])}">${icon(t.type)}${x(t.key)}</span>`
const statusBadge = (t: Task) => `<span class="pill ${x(t.status)}">${x(statuses[t.status])}</span>`
const handle = (name: string | undefined) =>
  name ? `<span class="handle">${initials(name)}${x(name)}</span>` : 'Без исполнителя'
function taskList(shown: Task[]) {
  if (!shown.length && Object.keys(boardQuery()).some((key) => key !== 'archived'))
    return `<div class="empty">${icon('search')}<h2>Нет совпадений</h2>
      <button data-action="resetSearch" class="primary">Сбросить фильтры</button></div>`
  const names = memberMap()
  return shown.length
    ? `<div class="list">${shown
        .map(
          (t) => `<a href="${taskUrl(t.key)}" class="item task-row" data-action="open" data-id="${x(t.key)}">
    ${taskBadge(t)}
    <div><b>${x(t.title)}</b>
    ${t.blocked ? `<small class="danger">${icon('stop')}${x(t.block_reason || 'Есть зависимости')}</small>` : t.discipline ? `<small>${x(t.discipline)}</small>` : ''}</div>
    ${statusBadge(t)}<span class="assignee">${handle(names[t.assignee_id ?? ''])}</span>
    </a>`,
        )
        .join('')}</div>`
    : `<div class="empty">${icon('list')}<h2>${currentPage === 'archive' ? 'Архив пуст' : 'Здесь пока нет задач'}</h2>
      ${writable() && currentPage !== 'archive' ? `<button data-action="create" class="primary">${icon('add')}Создать задачу</button>` : ''}</div>`
}

function toDetailURL(key: string, qa = false) {
  const url = taskUrl(key) + (qa ? '/qa' : '')
  if (location.hash !== url) history.replaceState(null, '', url)
}
async function openTask(key: string, qa = false) {
  const stamp = sessionEpoch
  const path = taskPath(key)
  const [t, events] = await Promise.all([request<TaskView>(path), items<Activity>(path + '/history')])
  if (stamp !== sessionEpoch) return
  // A report may outlive the board snapshot. Refresh relation choices before opening a newly imported task.
  const [work, review, snapshot] = await Promise.all([
    getDelegation(t),
    inspectTask(t),
    adminPage() && !detail ? readProject(projectBase(), true) : null,
  ])
  if (stamp !== sessionEpoch) return
  if (snapshot) tasks = snapshot.rows
  if (!panel.open) one('.error', app)?.replaceChildren()
  agentWork = work
  inspection = review
  detail = t
  toDetailURL(t.key, qa)
  renderDetail(t, events)
  if (qa) {
    const section = one('#inspection .quality')
    if (section) {
      section.tabIndex = -1
      section.focus({ preventScroll: true })
      section.scrollIntoView({ block: 'start' })
    } else notice('Раздел QA недоступен для этой задачи.')
  }
}
async function refreshTask(id = detail!.id) {
  await loadProject()
  await openTask(id)
}
// The write was acknowledged. A failed refresh must never repeat it.
async function afterTaskSave(form: HTMLFormElement, read: () => Promise<void>) {
  try {
    await read()
  } catch (error) {
    if (!(error instanceof TypeError) || !form.isConnected) throw error
    for (const control of form.querySelectorAll('input, textarea, select, button:not([data-action=close])'))
      control.setAttribute('disabled', '')
    report('Изменения сохранены. Нет связи с сервером, данные не обновились.')
    const retry = document.createElement('button')
    retry.type = 'button'
    retry.textContent = 'Повторить чтение'
    retry.addEventListener('click', () => run(() => afterTaskSave(form, read)))
    one('.error', panel).append(' ', retry)
    retry.focus()
  }
}
const allowedTransitions: Record<Status, Status[]> = {
  todo: ['in_progress', 'in_review', 'done'],
  in_progress: ['todo', 'in_review', 'done'],
  in_review: ['in_progress', 'done'],
  done: ['in_progress'],
}
function transitions(t: Task) {
  return `<form data-form="transition" class="row wrap" data-status="${t.status}" data-rev="${t.revision}">
    <select name="status" aria-label="Статус">${opts(Object.fromEntries([t.status, ...allowedTransitions[t.status]].map((v) => [v, statuses[v]])), t.status)}</select>
    ${t.status === 'done' ? '<input name="reason" placeholder="Причина повторного открытия" aria-label="Причина повторного открытия" required>' : ''}
    <button class="primary" disabled>Перевести</button>
    <button type="button" class="plain" data-action="edit">${icon('edit')}Изменить</button>
  </form>`
}
function confirmStatusChange(form: HTMLFormElement, latest: Task, sprint = '') {
  const moving = form.dataset.form === 'move'
  const selected = val(form, 'status') as Status
  const current = latest.status
  const allowed = allowedTransitions[current]
  form.dataset.status = current
  const reason = one<HTMLInputElement>('[name=reason]', form)
  if (!reason && current === 'done')
    one('[name=status]', form).insertAdjacentHTML(
      'afterend',
      '<input name="reason" placeholder="Причина повторного открытия" aria-label="Причина повторного открытия">',
    )
  else if (reason) reason.disabled = current !== 'done'
  if (!moving) {
    const choices = [current, ...allowed]
    if (!choices.includes(selected)) choices.push(selected)
    const select = one<HTMLSelectElement>('[name=status]', form)
    select.innerHTML = opts(Object.fromEntries(choices.map((v) => [v, statuses[v]])), selected)
    one<HTMLInputElement>('[name=reason]', form)?.toggleAttribute('required', current === 'done')
  }
  const submit = one<HTMLButtonElement>('button.primary', form)
  submit.disabled = latest.archived || (!moving && !allowed.includes(selected))
  submit.textContent = moving ? 'Подтвердить перемещение' : 'Подтвердить перевод'
  if (latest.archived) one<HTMLSelectElement>('[name=status]', form).disabled = true
  const warning = one('.warning', form) || document.createElement('p')
  form.prepend(warning)
  warning.className = 'warning'
  warning.tabIndex = -1
  warning.textContent = `На сервере · ${latest.key} · ${latest.title} · ${statuses[current]}${sprint}. ` +
    (latest.archived ? 'Задача в архиве.' : submit.disabled
      ? 'Выбранный переход больше недоступен. Выберите другой статус.'
      : 'Ваш выбор сохранён. Проверьте и подтвердите изменение.')
  warning.focus()
}
const fieldTitles: Record<string, string> = {
  title: 'Название',
  description: 'Описание',
  assignee_id: 'Исполнитель',
  team_id: 'Команда',
  priority: 'Приоритет',
  discipline: 'Дисциплина',
  labels: 'Метки',
  start_date: 'Начало',
  due_date: 'Срок',
  estimate: 'Оценка',
  version: 'Версия',
  parent_id: 'Родитель',
  block_reason: 'Блокировка',
  platform: 'Платформа',
  steps: 'Шаги',
  expected: 'Ожидалось',
  actual: 'Получилось',
  qa_required: 'Требуется QA',
  qa_profile: 'Профиль QA',
}
function displayField(field: string, value: unknown) {
  if (value === undefined || value === null || value === '') return '—'
  if (field === 'status') return statuses[value as Status] || String(value)
  if (field === 'qa_profile') return profileNames[value as QAProfile] || String(value)
  if (field === 'assignee_id') return memberMap()[String(value)] || 'Бывший участник'
  if (field === 'team_id') return teamMap()[String(value)] || 'Без команды'
  if (field === 'parent_id') return tasks.find((t) => t.id === value)?.key || 'Родитель'
  if (field === 'priority') return priorities[value as Priority] || String(value)
  if (Array.isArray(value)) return value.join(', ')
  if (typeof value === 'boolean') return value ? 'Да' : 'Нет'
  return String(value)
}
function attachmentView(t: TaskView) {
  const upload = t.attachments
    .map((a) => {
      const url = apiRoot + taskPath(t.id) + '/attachments/' + enc(a.id)
      return `<a class="file" href="${url}" download="${x(a.name)}">${a.preview ? `<img loading="lazy" src="${url}?preview=true" alt="">` : ''}
      ${x(a.name)} <small>${Math.ceil(a.size / 1024)} КиБ</small></a>`
    })
    .join('')
  return `<div class="files">${upload}</div>`
}
function remarkView(c: Remark, edit: boolean) {
  return `<article class="remark">
    <div class="row wrap"><b>${x(c.username)}</b><small>${date(c.created_at)}${c.revision > 1 ? ' · изменено' : ''}</small>
    ${edit && c.username === me?.username ? `<button class="plain" data-action="editComment" data-id="${x(c.id)}" aria-label="Изменить комментарий">${icon('edit')}</button>` : ''}</div>
    <p class="prose">${x(c.body)}</p></article>`
}
function historyView(events: Activity[]) {
  const actions: Record<string, string> = {
    'task.create': 'Создание задачи',
    'task.transition': 'Смена статуса',
    'task.update': 'Изменение задачи',
    'link.add': 'Добавление связи',
    'link.remove': 'Удаление связи',
    'attachment.add': 'Добавление файла',
    'comment.add': 'Новый комментарий',
    'comment.update': 'Изменение комментария',
    'task.move': 'Перемещение',
    'assignment.create': 'Создание поручения',
    'assignment.cancel': 'Отмена поручения',
    'assignment.claim': 'Взятие поручения',
    'assignment.submit': 'Сдача результата',
    'assignment.renew': 'Продление аренды',
    'proposal.create': 'Предложение агента',
    'proposal.decide': 'Решение по предложению',
    'import.apply': 'Перенос из Jira',
    'suggestion.decide': 'Решение по предложению расширения',
    'qa.select': 'Выбор пакета QA',
    'qa.verdict': 'Вердикт QA',
    'qa.import_report': 'Импорт отчёта CI',
    'incident.resolve': 'Связь с группой Shnir',
    'task.evidence': 'Сверка изменений',
    'evidence.link': 'Связь с изменением',
  }
  const fields: Record<string, string> = { ...fieldTitles, archived: 'В архиве', status: 'Статус' }
  return `<details><summary>История · ${events.length}</summary>${events
    .slice()
    .reverse()
    .map((e) => {
      const d = e.details as {
        changes?: Record<string, { before: unknown; after: unknown }>
        reason?: string
        result?: string
        scenario?: string
        comment?: string
        decision?: string
        goal?: string
        before?: Partial<Remark>
        after?: Partial<Task & Remark>
        name?: string
        kind?: keyof typeof linkNames
        target_key?: string
      }
      const lines = Object.entries(d.changes ?? {}).map(
        ([field, change]) =>
          (fields[field] || 'Поле') +
          ' · ' +
          displayField(field, change.before) +
          ' → ' +
          displayField(field, change.after),
      )
      if (d.decision) lines.push(d.decision === 'accept' ? 'Предложение принято' : 'Предложение отклонено')
      if (e.action === 'qa.verdict' && d.result)
        lines.push(joined([d.result === 'passed' ? 'Пройдено' : 'Не пройдено', d.scenario, d.comment]))
      if (d.goal) lines.push(d.goal)
      if (d.reason) lines.push('Причина · ' + d.reason)
      if (d.kind && d.target_key) lines.push(linkNames[d.kind] + ' · ' + d.target_key)
      if (d.name) lines.push(d.name)
      if (d.after?.title) lines.push(d.after.title)
      if (d.after?.body) lines.push((d.before?.body ? d.before.body + ' → ' : '') + d.after.body)
      return `<div class="line"><strong>${x(e.username)}</strong> · ${x(actions[e.action] || 'Изменение')}<small>${date(e.created_at)}</small>
      ${lines.map((text) => `<div class="prose">${x(text)}</div>`).join('')}</div>`
    })
    .join('')}</details>`
}
function renderDetail(t: TaskView, events: Activity[]) {
  const edit = writable() && !t.archived
  const fields = [
    'assignee_id',
    'priority',
    'team_id',
    'discipline',
    'version',
    'start_date',
    'due_date',
    'estimate',
    'labels',
    'platform',
  ]
  const values = fields.map((k) => {
    const val = t[k as keyof Task]
    if ((val == null || val === '' || (Array.isArray(val) && !val.length)) && k !== 'assignee_id') return ''
    return `<div><dt>${fieldTitles[k]}</dt><dd>${x(displayField(k, val))}</dd></div>`
  })
  const note = (heading: string, v?: string) => (v ? `<h3>${heading}</h3><p class="prose">${x(v)}</p>` : '')
  const parentTask = tasks.find((p) => p.id === t.parent_id)
  if (workItem(t)) {
    const placement = tasks.find((row) => row.id === t.id)
    const sprint = planning.sprints.find((s) => s.id === placement?.sprint_id)
    values.push(`<div><dt>Спринт</dt><dd>${x(sprint?.name || 'Бэклог')}</dd></div>`)
  }
  const choices = tasks.filter((q) => q.id !== t.id)
  const linkOpts = Object.fromEntries(choices.map((q) => [q.id, q.key + ' · ' + q.title]))
  modal(
    `${taskBadge(t)} <span class="subtle">${x(types[t.type])} · v${t.revision}</span>`,
    `
    ${demoTaskNotice(t)}
    <h1>${x(t.title)}</h1>
    ${t.old_keys?.length ? `<p class="old-keys">Ключи Jira · ${t.old_keys.map(x).join(', ')}</p>` : ''}
    ${edit ? transitions(t) : statusBadge(t)}
    ${t.blocked ? `<p class="warning">${icon('stop')} ${x(t.block_reason || 'Есть незавершённые зависимости')}</p>` : ''}
    <div id="updateNotice" hidden><button data-action="reloadAgents">Данные изменились · Обновить карточку</button></div>
    <dl>${values.join('')}</dl>
    <div id="inspection">${qualityPane(t)}</div>
    <div id="delegation">${agentPane(t)}</div>
    ${note('Описание', t.description)}${note('Шаги воспроизведения', t.steps)}${note('Ожидалось', t.expected)}${note('Получилось', t.actual)}
    ${project?.knowledge && !project.archived && !t.archived ? '<task-knowledge></task-knowledge>' : ''}
    ${t.parent_id ? `<p>${parentTask?.type === 'epic' ? 'Эпик' : 'Родитель'} · ${taskTag(parentTask || { id: t.parent_id, key: t.parent_id, title: 'Открыть', status: t.status })}</p>` : ''}
    ${t.children.length ? `<h3>Дочерние задачи</h3>${t.children.map((c) => `<p>${taskTag(c)}</p>`).join('')}` : ''}
    ${t.attachments.length || edit ? `<h3>Вложения</h3>${attachmentView(t)}${edit ? '<label class="file-picker">Добавить файл · до 25 МиБ<input type="file" id="attachment"></label>' : ''}` : ''}
    ${t.links.length || (edit && choices.length) ? '<h3>Зависимости</h3>' : ''}
    ${t.links
      .map(
        (l) => `<div class="row line"><span>${x(linkNames[l.kind])}</span>
      <a class="grow" href="${taskUrl(l.target_key)}" data-action="open" data-id="${x(l.target_key)}">${x(l.target_key)}</a>
      ${edit ? `<button class="plain" data-action="unlink" data-id="${x(l.id)}" aria-label="Удалить связь">${icon('close')}</button>` : ''}</div>`,
      )
      .join('')}
    ${
      edit && choices.length
        ? `<form class="links" data-form="link"><select name="kind" aria-label="Тип связи">${opts({ related: 'Связано', blocks: 'Блокирует', duplicate: 'Дубликат' })}</select>
      <select aria-label="Целевая задача" name="target_id" required>${opts(linkOpts, '', 'Выберите задачу')}</select>
      <button title="Добавить связь" aria-label="Добавить связь">${icon('add')}</button></form>`
        : ''
    }
    <h3>Обсуждение</h3>
    ${t.comments.map((c) => remarkView(c, edit)).join('')}
    ${
      edit
        ? `<form data-form="comment">
      <textarea name="body" aria-label="Комментарий" placeholder="Написать комментарий…" required>${x(drafts.get(t.id))}</textarea>
      <div class="row right"><select aria-label="Упомянуть участника" id="mention">${opts(memberMap(), '', '@ Упомянуть')}</select><button class="primary">Отправить</button></div></form>`
        : ''
    }
    ${historyView(events)}
    ${writable() ? `<button class="plain" data-action="archiveTask">${icon('archive')}${t.archived ? 'Восстановить задачу' : 'Перенести в архив'}</button>` : ''}
  `,
    true,
  )
}
function showTaskEditor(t?: TaskView) {
  const kind = t?.type ?? 'task'
  const parentOptions = Object.fromEntries(
    tasks.filter((q) => q.id !== t?.id && q.type !== 'subtask').map((q) => [q.id, q.key + ' · ' + q.title]),
  )
  const text = (k: keyof Task, type = 'text') =>
    `<label>${fieldTitles[k]}<input name="${k}" type="${type}" value="${x(t?.[k])}" ${type === 'number' ? 'min="0"' : ''}></label>`
  const area = (k: keyof Task) =>
    `<label>${fieldTitles[k]}<textarea name="${k}">${x(t?.[k])}</textarea></label>`
  modal(
    t ? `Изменить ${x(t.key)}` : 'Новая задача',
    `<form data-form="task" data-rev="${t?.revision ?? 0}">
    <label>Название<input name="title" value="${x(t?.title)}" maxlength="240" required autofocus></label>
    <div class="pair">
      ${t ? '' : `<label>Тип<select name="type">${opts(types, kind)}</select></label>`}
      <label>Приоритет<select name="priority">${opts(priorities, t?.priority ?? 'medium')}</select></label>
      <label>Исполнитель<select name="assignee_id">${opts(memberMap(), t?.assignee_id ?? (currentPage === 'assigned' ? me!.user_id : ''), 'Без исполнителя')}</select></label>
      <label>Команда<select name="team_id">${opts(teamMap(), t ? t.team_id : teamId, 'Без команды')}</select></label>
    </div>
    ${area('description')}
    <fieldset id="bug" ${kind === 'bug' ? '' : 'hidden disabled'}>
      ${text('platform')}${area('steps')}${area('expected')}${area('actual')}
    </fieldset>
    <div id="qaOptions">
      <label class="row"><input type="checkbox" name="qa_required" ${t && (t.status === 'done' || (t.qa_required && (project!.role !== 'owner' || !inspection.qa?.manual_allowed))) ? 'disabled' : ''} ${t?.qa_required ? 'checked' : ''}>Требуется QA</label>
      <label id="qaProfile" ${t?.qa_required ? '' : 'hidden'}>Профиль QA
        <select name="qa_profile" ${t && (t.status === 'done' || !['owner','planner','qa'].includes(project!.role)) ? 'disabled' : ''}>${opts(profileNames, t?.qa_profile || 'standard')}</select>
        ${t && t.status !== 'done' && inspection.qa?.candidate_id ? '<small>После смены профиля выберите пакет заново. Предыдущие проверки не засчитываются.</small>' : ''}
      </label>
    </div>
    <label id="parent" ${kind === 'epic' ? 'hidden' : ''}>Родитель<select name="parent_id">${opts(parentOptions, t?.parent_id, 'Без родителя')}</select></label>
    <details><summary>Дополнительные поля</summary>
      <div class="pair">${text('discipline')}<label>Версия<input list="versions" name="version" value="${x(t?.version)}"><datalist id="versions">${opts(named(planning.versions))}</datalist></label>${text('start_date', 'date')}${text('due_date', 'date')}${text('estimate', 'number')}</div>
      <label>Метки через запятую<input name="labels" value="${x(t?.labels?.join(', '))}"></label>
      ${text('block_reason')}
    </details>
    <div id="comparison"></div>
    ${saveButtons(t ? 'Сохранить' : 'Создать')}
  </form>`,
    true,
  )
  configureType(kind)
}
function configureType(kind: string) {
  const bug = one<HTMLFieldSetElement>('#bug')
  bug.hidden = bug.disabled = kind !== 'bug'
  one('#qaOptions').hidden = kind !== 'bug' && !detail?.qa_required
  const parentField = one<HTMLSelectElement>('[name=parent_id]')
  one('#parent').hidden = parentField.disabled = kind === 'epic'
  parentField.required = kind === 'subtask'
  for (const opt of parentField.options) {
    const type = tasks.find((t) => t.id === opt.value)?.type
    opt.disabled = !!type && (kind === 'subtask' ? type === 'epic' : type !== 'epic')
  }
  if (parentField.selectedOptions[0]?.disabled) parentField.value = ''
}
