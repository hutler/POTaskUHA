// Only remember whether the owner wants the guide open. Derive every step from live project data.
const setupPreferences = new Map<string, boolean>()
function setupOpen(key: string, value?: boolean) {
  const name = 'potask.setup.' + me!.user_id + '.' + key
  if (value !== undefined) setupPreferences.set(name, value)
  try {
    if (value !== undefined) sessionStorage.setItem(name, value ? 'on' : 'off')
    const stored = sessionStorage.getItem(name)
    if (stored !== null) return stored === 'on'
  } catch {
    // A profile may disable web storage.
  }
  return setupPreferences.get(name) ?? !key
}
function setupChoices() {
  return `<div class="setup-choices">
    <button data-setup="blank">
      <span class="setup-sketch" aria-hidden="true">${icon('board')}</span>
      <strong>Пустой проект</strong>
      <span>Начните с чистой доски. Добавьте первую задачу и пригласите коллег, когда будете готовы.</span>
      <b>Создать свой проект →</b>
    </button>
    <button data-setup="demo">
      <canvas width="300" height="90" aria-hidden="true"></canvas>
      <strong>Демо Tide</strong>
      <span>Изучите спринты, зависимости и проверку багов на примере игры. Данные вымышлены.</span>
      <b>Попробовать демо →</b>
    </button>
  </div>`
}
function renderOnboarding() {
  if (!me?.admin) return
  const welcome = `<button data-setup="welcome">${icon('flag')}Первые шаги</button>`
  const board = one('#rail nav [data-id="tasks"]')
  if (board) board.insertAdjacentHTML('afterend', welcome)
  else one('#rail nav').insertAdjacentHTML('beforeend', welcome)
  const empty = one('#content .empty')
  if (!projects.length && empty) {
    if (!setupOpen('')) {
      empty.insertAdjacentHTML('beforeend', '<button class="plain" data-setup="resume">Вернуться к настройке</button>')
      return
    }
    empty.outerHTML = `<section class="setup-start">
      <small>Владелец · ${x(me.username)}</small>
      <h1>С чего начнём?</h1>
      ${setupChoices()}
      <button data-setup="skip" class="plain">Пропустить настройку</button>
    </section>`
    drawCoast(one('.setup-choices canvas'), false)
    return
  }
  if (!project || project.role !== 'owner' || !writable() || project.demo || currentPage !== 'tasks'
    || !setupOpen(project.key)) return
  const hasTask = tasks.length > 0
  const hasTeam = teams.length > 0
  const hasMember = members.some((m) => m.user_id !== me!.user_id)
  const step = (id: string, label: string, done: boolean, active: boolean) => done
    ? `<span class="setup-done">${icon('qa')}${label}</span>`
    : `<button class="${active ? 'primary' : ''}" data-setup="${id}">${label}</button>`
  one('#offline').insertAdjacentHTML('afterend',
    `<section class="setup-guide row wrap" aria-label="Первые шаги">
      <div class="grow"><strong>${hasTask ? 'Задача на доске' : 'Проект готов'}</strong>
        <small>${hasTask ? 'Команда и приглашения по желанию' : 'Начните с одной карточки'}</small>
      </div>
      ${step('task', 'Первая задача', hasTask, !hasTask)}
      ${step('team', 'Команда', hasTeam, hasTask && !hasTeam)}
      ${step('invite', 'Приглашение', hasMember, hasTask && hasTeam)}
      <button class="plain" data-setup="skip">${hasTask ? 'Завершить' : 'Пропустить'}</button>
    </section>`)
}
function showSetupChoices() {
  if (!me?.admin) return
  modal('Первые шаги', `${project?.role === 'owner' && writable() && !project.demo
    ? `<button data-setup="resume" class="primary">Продолжить настройку · ${x(project.key)}</button><p>Или создайте другой проект</p>`
    : ''}${setupChoices()}`)
  drawCoast(one('dialog .setup-choices canvas'), false)
}
function setupProjectDialog(demo: boolean) {
  modal(demo ? 'Демо Tide' : 'Пустой проект',
    `<form data-setup-form="project" data-demo="${demo}" autocomplete="off">
      ${demo ? '<small>Будет создан отдельный проект с двумя командами и примерами задач. Приглашения, интеграции и агенты останутся выключены. При выходе демо сохранится.</small>' : ''}
      <label>Название проекта<input autofocus name="name" required maxlength="128" placeholder="Например, Маяк" value="${demo ? 'Tide' : ''}"></label>
      <label>Ключ проекта<input name="key" required pattern="[a-zA-Z][a-zA-Z0-9]{1,9}" maxlength="10" placeholder="BEAM" value="${demo ? 'TIDE' : ''}" aria-describedby="setup-key"></label>
      <small id="setup-key">2–10 латинских букв и цифр, сначала буква. Ключ станет частью номера задачи, например BEAM-1.</small>
      <div class="row right"><button type="button" class="plain" data-setup="welcome">Назад</button>
        <button class="primary">${demo ? 'Создать демо' : 'Создать проект'}</button></div>
    </form>`)
}
function setupStepDialog(step: string) {
  if (!project || !writable() || project.role !== 'owner' || project.demo) return
  const titles: Record<string, string> = { task: 'Первая задача', team: 'Создать команду', invite: 'Пригласить в проект' }
  const fields: Record<string, string> = {
    task: `<label>Название задачи<input name="title" autofocus required maxlength="240" placeholder="Например, настроить свет в гавани"></label>
      <small>Карточка появится в колонке «К работе». Подробности можно добавить на доске.</small>`,
    team: '<label>Название команды<input name="name" autofocus required maxlength="128" placeholder="Например, Окружение"></label>',
    invite: `<label>Имя пользователя<input name="username" autofocus required minlength="2" maxlength="64"></label>
      <label>Роль<select name="role">${opts(roles, 'viewer')}</select></label>
      <label>Команда<select name="team_id">${opts(teamMap(), teams.length === 1 ? teams[0].id : '', 'Без команды')}</select></label>
      <small>Действующий пользователь сразу получит выбранные права. Для нового появится одноразовый код. Передайте его лично.</small>`,
  }
  modal(titles[step], `<form data-setup-form="${step}" autocomplete="off">${fields[step]}${saveButtons(step === 'invite' ? 'Пригласить' : 'Создать')}</form>`)
}
document.addEventListener('click', (event) => {
  const button = (event.target as Element).closest<HTMLElement>('[data-setup]')
  if (!button || !me?.admin) return
  event.preventDefault()
  run(() => {
    app.classList.remove('open')
    if (!panel.open) returnFocus = button
    const action = button.dataset.setup!
    switch (action) {
      case 'welcome': return showSetupChoices()
      case 'blank':
      case 'demo': return setupProjectDialog(action === 'demo')
      case 'resume':
      case 'skip':
        setupOpen(project?.key || '', action === 'resume')
        if (project && currentPage !== 'tasks') return navigate('tasks')
        exitPanel()
        return renderApp()
      case 'task':
      case 'team':
      case 'invite': return setupStepDialog(action)
    }
  })
})

// UUIDv8 from canonical, non-secret form fields. Identical operations in separate tabs share a receipt.
async function setupKey(path: string, body: object) {
  const identity = JSON.stringify(['setup-v1', me!.user_id, path, body])
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity)))
  bytes[6] = 0x80 | (bytes[6] & 15)
  bytes[8] = 0x80 | (bytes[8] & 63)
  const hex = Array.from(bytes.slice(0, 16), (n) => n.toString(16).padStart(2, '0')).join('')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}
function setupConflict(form: HTMLFormElement, key: string, list: Project[]) {
  const input = one<HTMLInputElement>('[name=key]', form)
  let suffix = 2
  do {
    const number = String(suffix++)
    input.value = key.slice(0, 10 - number.length) + number
  } while (input.value === key || list.some((p) => p.key === input.value))
  report(`Ключ ${key} уже занят. Предлагаем ${input.value}. Подтвердите его или укажите свой.`)
  input.select()
}
async function createSetupProject(form: HTMLFormElement) {
  const demo = form.dataset.demo === 'true'
  const name = val(form, 'name').trim()
  const key = val(form, 'key').trim().toUpperCase()
  if (!name) return report('Введите название проекта.')
  const body = { key, name, ...(demo ? { demo } : {}) }
  const receipt = await setupKey('/projects', body)
  const visible = await items<Project>('/projects')
  if (!form.isConnected) return
  const existing = visible.find((p) => p.key === key)
  const matches = (p: Project) => p.key === key && p.name === name && !!p.demo === demo && !p.archived && p.role === 'owner'
  if (existing && !matches(existing)) return setupConflict(form, key, visible)
  // If a second tab sees a matching project, only a replayed receipt proves it was our creation.
  if (!existing && !demo) setupOpen(key, true)
  try {
    await send<Project>('/projects', body, undefined, receipt)
  } catch (e) {
    if (e instanceof RequestError && e.code === 'already_exists')
      return setupConflict(form, key, await items<Project>('/projects'))
    if (e instanceof RequestError && e.status < 500) throw e
    if (existing || !(await items<Project>('/projects')).some(matches))
      return report('Не удалось подтвердить создание проекта. Проверьте соединение и повторите с тем же ключом.')
  }
  if (!form.isConnected) return
  if (!demo) setupOpen(key, true)
  await goToProject(key)
}
async function submitSetupStep(form: HTMLFormElement) {
  if (!me?.admin) return
  const step = form.dataset.setupForm
  if (step === 'project') return createSetupProject(form)
  if (!project || !writable() || project.role !== 'owner' || project.demo) return
  const base = projectBase()
  const name = val(form, 'name').trim()
  const title = val(form, 'title').trim()
  const username = val(form, 'username').trim()
  const invite = step === 'invite'
  if (step === 'task' && !title) return report('Введите название задачи.')
  if (step === 'team' && !name) return report('Введите название команды.')
  if (invite && username.length < 2) return report('Введите имя участника.')
  const path = base + (invite ? '/members' : step === 'team' ? '/teams' : '/tasks')
  const body = invite ? { username, role: val(form, 'role'), team_id: val(form, 'team_id') || null }
    : step === 'team' ? { name } : { type: 'task', title }
  const receipt = await setupKey(path, body)
  const completed = async () => {
    if (invite) return (await items<Member>(path)).some((m) => m.username.toLowerCase() === username.toLowerCase())
    if (step === 'team') return (await items<Team>(path)).some((t) => t.name === name)
    return (await request<BoardData>(base + '/board?limit=1')).total > 0
  }
  let found = await completed()
  let issued: { code?: string } | undefined
  if (!form.isConnected) return
  if (!found) {
    try {
      issued = await send(path, body, undefined, receipt)
    } catch (e) {
      if (e instanceof RequestError && e.status < 500) throw e
      found = await completed()
      if (!found) return report('Ответ не получен. Проверьте подключение и повторите с теми же данными.')
    }
  }
  if (!form.isConnected) return
  if (invite && issued?.code) {
    modal('Код активации',
      `<p>Передайте код лично пользователю <b>${x(username)}</b>. Код действует сутки и виден только сейчас.</p>
       <code class="setup-code">${x(issued.code)}</code><button class="primary" data-action="close">Готово</button>`)
  } else if (invite) {
    modal('Проверьте доступ',
      `<p>Откройте раздел «Команда» и проверьте роль пользователя. Для действующей учётной записи код не нужен. Если приглашение не передано, выберите «Изменить» и сохраните доступ, чтобы выдать новый код.</p>
       <button class="primary" data-action="close">Понятно</button>`)
  } else {
    clearPanel()
    if (found) notice(step === 'task' ? 'На доске уже есть задача.' : 'Команда уже есть в проекте.')
  }
  if (step === 'task') resetView()
  await loadProject()
}
document.addEventListener('submit', (event) => {
  const form = event.target as HTMLFormElement
  if (!form.dataset.setupForm) return
  event.preventDefault()
  event.stopImmediatePropagation()
  run(() => submitSetupStep(form))
}, true)
