const sessionChannel = new BroadcastChannel('potask-session')
let me: User | null = null,
  projects: Project[] = [],
  project: Project | null = null
let teams: Team[] = [],
  members: Member[] = [],
  tasks: Task[] = []
let teamId = '',
  currentPage = 'tasks',
  busy = false,
  sessionEpoch = 0
let returnFocus: HTMLElement | null = null
const projectBase = () => '/projects/' + enc(project!.id)
const taskPath = (id: string) => projectBase() + '/tasks/' + enc(id)
const writable = () => !!project && !project.archived && project.role !== 'viewer'
const taskUrl = (key?: string) => (project ? '#/' + enc(project.key) + (key ? '/' + enc(key) : '') : '#/')
function getRoute() {
  return location.hash.slice(2).split('/').map(decodeURIComponent)
}
function clearPanel() {
  panel.close()
  panel.replaceChildren()
  detail = null
  restorePanelOrigin()
}
function exitPanel() {
  if (detail) history.replaceState(null, '', taskUrl())
  clearPanel()
}
function clearProject() {
  stopLive()
  resetView()
  clearPanel()
  drafts.clear()
  clearAdmin()
  triage = null
  inspection = { qa: null, evidence: null }
  triageFilter = 'all'
  projects = []
  project = null
  teamId = ''
  teams = []
  members = []
  tasks = []
  currentPage = 'tasks'
  app.replaceChildren()
  toast.textContent = ''
}
function showAuth(activate = false, msg = '') {
  ++sessionEpoch
  clearProject()
  me = null
  app.innerHTML = `<section class="signin">
    <article>
      <div class="hero"><canvas width="432" height="155" id="coast" aria-hidden="true"></canvas>${logo}</div>
      <form data-form="auth" id="auth" method="post">
        <h1>${activate ? 'Активация доступа' : 'Вход в команду'}</h1>
        ${errBox}
        ${activate ? '<label>Код активации<input name="code" type="password" autocomplete="one-time-code" required aria-describedby="code-source"></label><small id="code-source">При первом запуске откройте activation.txt в каталоге данных сервера. Для входа по приглашению используйте код и имя от владельца. Код действует один раз в течение 24 часов.</small>' : ''}
        <label>Имя пользователя<input name="username" autocomplete="username" required minlength="2" maxlength="64"></label>
        <label>Пароль<input name="password" type="password" required autocomplete="${activate ? 'new' : 'current'}-password" ${activate ? 'minlength="12" maxlength="128" placeholder="Не менее 12 символов"' : ''}></label>
        <button class="accent">${activate ? 'Активировать' : 'Войти'}</button>
        ${activate ? '' : '<small class="setup-intro">Впервые здесь? Активируйте доступ владельца или примите приглашение в проект.</small>'}
        ${!activate && psinaMode === 'on' ? '<button type="button" data-action="psinaStart">Войти через PSina</button>' : ''}
        <button type="button" class="plain" data-action="${activate ? 'signin' : 'activate'}">${activate ? 'Вернуться ко входу' : 'У меня есть код активации'}</button>
      </form>
    </article>
  </section>`
  drawCoast(one('#coast'))
  one('.error').textContent = msg
  one('input').focus()
}
async function auth(form: HTMLFormElement) {
  const activation = form.querySelector<HTMLInputElement>('[name=code]')
  const code = activation?.value.trim()
  const password = one<HTMLInputElement>('[name=password]', form)
  const username = val(form, 'username').trim()
  try {
    if (activation && !code) return report('Введите одноразовый код активации.')
    await send('/auth/' + (activation ? 'activate' : 'login'), {
      username,
      password: password.value,
      ...(activation ? { code } : {}),
    })
  } catch (e) {
    if (e instanceof RequestError && e.status < 500) {
      if (!activation || e.status !== 401) throw e
      return report('Проверьте код и имя. Уже активировали доступ? Вернитесь ко входу. Если код истёк, попросите новый у владельца или обратитесь к администратору сервера.')
    }
    // The activation may have succeeded. Never submit the code again automatically.
    const user = await request<User>('/whoami').catch(() => null)
    if (!user || user.username.toLowerCase() !== username.toLowerCase())
      return showAuth(false, 'Ответ сервера потерян. Проверьте соединение и попробуйте войти по имени и паролю.')
  } finally {
    if (activation) activation.value = ''
    password.value = ''
  }
  if (!form.isConnected) return
  sessionChannel.postMessage('changed')
  await reload()
}
async function logout() {
  await send('/auth/logout', {})
  sessionChannel.postMessage('changed')
  history.replaceState(null, '', location.pathname)
  showAuth()
}
sessionChannel.onmessage = () => {
  showAuth()
  location.reload()
}
window.addEventListener('pageshow', (event) => {
  if (event.persisted) {
    showAuth()
    location.reload()
  }
})
async function reload() {
  if (psinaMode === 'managed') return psinaTasks()
  if (psinaMode === 'on' && location.hash === '#/denied') {
    history.replaceState(null, '', '/')
    return showAuth(false, 'Доступ через PSina не подтверждён. Проверьте привязку и права команды.')
  }
  const stamp = sessionEpoch
  const user = await request<User>('/whoami')
  const visible = await items<Project>('/projects')
  if (stamp !== sessionEpoch) return
  const [projectKey, key, section] = getRoute()
  const selected = visible.find((p) => p.key === projectKey) || (projectKey || location.hash === '#/' ? null : visible[0])
  if (
    !project ||
    project.id !== selected?.id ||
    project.role !== selected.role ||
    project.archived !== selected.archived ||
    me?.user_id !== user.user_id
  )
    clearProject()
  me = user
  projects = visible
  project = selected ?? null
  if (project) {
    await loadProject()
    if (stamp !== sessionEpoch) return
    if (!projectKey) history.replaceState(null, '', taskUrl())
    if (key) await openTask(key, section === 'qa')
    else clearPanel()
  } else {
    renderApp()
    if (projectKey) one('.error').textContent = 'Проект не найден или недоступен.'
  }
}
async function readProject(base: string, allTasks = !adminPage() || !!detail) {
  try {
    return await readProjectPages(base, allTasks)
  } catch (error) {
    // A concurrent edit can invalidate any cursor. Discard all partial pages before retrying once.
    if (!(
      error instanceof RequestError &&
      error.code === 'cursor_expired' &&
      project &&
      projectBase() === base
    ))
      throw error
    return readProjectPages(base, allTasks)
  }
}
async function readProjectPages(base: string, allTasks: boolean) {
  // Unfiltered pages feed the backlog, relation picker and sprint placement. Reuse an unfiltered board.
  const query = boardQuery()
  const filtered = Object.keys(query).length > 0
  const [groups, people, plan, inbox, full, incidents] = await Promise.all([
    items<Team>(base + '/teams'),
    items<Member>(base + '/members'),
    getPlanning(base),
    request<Notifications>(base + '/notifications'),
    filtered
      ? request<BoardData>(base + '/board?limit=100' + (currentPage === 'archive' ? '&archived=true' : ''))
      : undefined,
    optionalRead(readIncidents(base)),
  ])
  const first = full || plan.board
  const rows = [...first.items]
  let cursor = first.next_cursor
  while (cursor && allTasks) {
    const page = await request<BoardData>(
      base +
        '/board?limit=100' +
        (currentPage === 'archive' ? '&archived=true' : '') +
        '&cursor=' +
        enc(cursor),
    )
    rows.push(...page.items)
    cursor = page.next_cursor
  }
  return { groups, people, plan, inbox, rows, incidents }
}
async function loadProject() {
  const stamp = sessionEpoch,
    base = projectBase()
  const [data, installed] = await Promise.all([
    readProject(base),
    currentPage === 'extensions' && project?.role === 'owner'
      ? items<InstalledExtension>(base + '/extensions')
      : null,
  ])
  if (stamp !== sessionEpoch || !project || base !== projectBase()) return
  ;({
    groups: teams,
    people: members,
    plan: planning,
    inbox: notifications,
    rows: tasks,
    incidents: triage,
  } = data)
  if (installed) installedExtensions = installed
  if (!teams.some((t) => t.id === teamId)) teamId = ''
  renderApp()
  startLive()
}
async function checkAccess() {
  if (!me) return
  const who = await request<User>('/whoami')
  if (who.user_id !== me?.user_id) {
    showAuth()
    await reload()
    return
  }
  const visible = await items<Project>('/projects')
  const p = visible.find((p) => p.id === project?.id)
  if (project && (!p || p.role !== project.role || p.archived !== project.archived
    || p.knowledge?.origin !== project.knowledge?.origin || p.knowledge?.peer_id !== project.knowledge?.peer_id
    || p.knowledge?.space_id !== project.knowledge?.space_id)) {
    clearProject()
    await reload()
  }
}
function goToProject(key: string) {
  history.pushState(null, '', '#/' + enc(key))
  clearProject()
  return reload()
}
async function navigate(page: string) {
  resetView()
  currentPage = page
  exitPanel()
  await loadProject()
}
function renderApp() {
  const oldGantt = one('.gantt-scroll')
  let previousPosition = oldGantt ? [oldGantt.scrollLeft, oldGantt.scrollTop] : null
  if (boardMode === 'gantt') {
    const query = JSON.stringify([project?.id, boardQuery()])
    if (ganttQuery !== query) {
      ganttQuery = query
      ganttAnchor = null
      previousPosition = null
    }
  }
  const pages = [
    ['tasks', 'Доска', 'board'],
    ['backlog', 'Бэклог', 'list'],
    ['versions', 'Версии', 'flag'],
    ['inbox', 'Входящие', 'inbox'],
    ['incidents', 'Сбои Shnir', 'pulse'],
    ['assigned', 'Мои задачи', 'user'],
    ['blocked', 'Блокировки', 'stop'],
    ['review', 'Проверка QA', 'qa'],
    ['archive', 'Архив', 'archive'],
    ['people', 'Команда', 'team'],
    ['imports', 'Импорт Jira', 'import'],
    ['extensions', 'Расширения', 'plugins'],
  ] as const
  const name = pages.find(([k]) => k === currentPage)![1]
  const available = Object.fromEntries(projects.map((p) => [p.key, projectLabel(p)]))
  const menu = project
    ? pages
        .filter(([id]) => !adminPage(id) || project?.role === 'owner')
        .map(
          ([key, label, svg]) =>
            `${key === 'assigned' ? '<small>Быстрые фильтры</small>' : key === 'archive' ? '<hr>' : ''}<button data-action="navigate" data-id="${key}" ${key === currentPage ? 'aria-current="page"' : ''}>${icon(svg)}${label}${key === 'inbox' && notifications.unread ? `<span class="counter">${notifications.unread}</span>` : ''}</button>`,
        )
        .join('')
    : ''
  app.innerHTML = `<button data-action="menu" class="shade" aria-label="Закрыть меню"></button>
    <aside id="rail">
      ${logo}
      <div class="cover"><canvas id="coast" width="216" height="116" aria-hidden="true"></canvas>
      ${projects.length ? `<div class="select-project">${icon('more')}<select id="projects" aria-label="Проект">${opts(available, project?.key, project ? undefined : 'Выбрать проект')}</select></div>` : ''}</div>
      <nav aria-label="Проект">${menu}
      ${me!.admin ? `<button data-action="project">${icon('add')}Новый проект</button>` : ''}</nav>
      <div class="profile row">${initials(me!.username)}<div class="grow">${x(me!.username)}<small>${project ? x(roles[project.role]) : 'Нет проекта'}</small></div>
        ${projects.some(p => p.knowledge && !p.archived) ? `<button data-action="knowledgeProfile" title="Подключения SHARillA" aria-label="Подключения SHARillA">${icon('link')}</button>` : ''}
        <button data-action="logout" title="Выйти" aria-label="Выйти">${icon('logout')}</button>
      </div>
    </aside>
    <div class="workspace">
      <header class="row"><button id="menu" class="plain" data-action="menu" aria-label="Меню">${icon('menu')}</button>
        <div class="crumb grow">${project ? x(project.key) + ' <i>/</i> ' + name : 'Проекты'}</div>
        ${project ? `<form data-form="search" class="search">${icon('search')}<input id="query" name="q" type="search" placeholder="Поиск задач" aria-label="Поиск по проекту" value="${x(filters.q)}"><kbd>/</kbd></form>` : ''}
        <button class="plain" data-action="refresh" title="Обновить" aria-label="Обновить">${icon('refresh')}</button>
        ${writable() && !adminPage() && currentPage !== 'people' ? `<button data-action="create" class="accent">${icon('add')}Создать</button>` : ''}
      </header>
      <section id="content">${errBox}<div id="offline" role="status">${offline ? offlineText : ''}</div>
        ${project?.demo ? demoBanner() : ''}
        ${
          project
            ? projectView(name)
            : projectChoices()
        }
      </section>
    </div>`
  renderOnboarding()
  drawCoast(one('#coast'))
  const chart = one('.gantt-scroll')
  if (chart && previousPosition) chart.scrollTo(previousPosition[0], previousPosition[1])
}
function teamMap() {
  return Object.fromEntries(teams.map((t) => [t.id, t.name]))
}
function memberMap() {
  return Object.fromEntries(members.map((m) => [m.user_id, m.username]))
}
function renderPeople() {
  const owner = project!.role === 'owner',
    edit = owner && writable()
  return `<div class="row wrap">
    ${(edit || project!.role === 'planner') && writable() ? '<button data-action="team">Создать команду</button>' : ''}
    ${edit ? '<button data-action="member" class="primary">Добавить участника</button>' : ''}
  </div>
  ${teams.length ? `<p class="chips">${teams.map((t) => `<span class="pill">${x(t.name)}</span>`).join('')}</p>` : ''}
  <section class="list">${members
    .map(
      (m) => `<div class="item row">
    ${initials(m.username)}<div class="grow"><b>${x(m.username)}</b><small>${x(roles[m.role])} · ${x(teamMap()[m.team_id ?? ''] ?? 'Без команды')}</small></div>
    ${edit ? `<button data-action="member" data-id="${x(m.user_id)}">Изменить</button>` : ''}</div>`,
    )
    .join('')}</section>
  ${owner ? `<button class="plain" data-action="archiveProject">${project!.archived ? 'Восстановить проект' : 'Архивировать проект'}</button>` : ''}`
}
function memberDialog(userId?: string) {
  const m = members.find((u) => u.user_id === userId)
  modal(
    m ? 'Доступ участника' : 'Добавить участника',
    `<form data-form="member">
    <label>Имя пользователя<input name="username" required minlength="2" maxlength="64" value="${x(m?.username)}" ${m ? 'readonly' : 'autofocus'}></label>
    <label>Роль<select name="role">${opts(roles, m?.role)}</select></label>
    <label>Команда<select name="team_id">${opts(teamMap(), m?.team_id, 'Без команды')}</select></label>
    ${m ? `<button class="danger" data-action="revoke" data-id="${x(m.user_id)}" type="button">Отозвать доступ</button>` : ''}
    ${saveButtons()}
  </form>`,
  )
}
function projectDialog(team = false) {
  modal(
    team ? 'Новая команда' : 'Новый проект',
    `<form data-form="${team ? 'team' : 'project'}">
    <label>Название<input name="name" autofocus required></label>
    ${team ? '' : '<label>Ключ проекта<input name="key" required placeholder="TIDE" pattern="[a-zA-Z][a-zA-Z0-9]{1,9}"></label><small>2–10 латинских букв и цифр. Первый символ — буква.</small>'}
    ${saveButtons('Создать')}
  </form>`,
  )
}
async function handleAdmin(form: HTMLFormElement) {
  const data = Object.fromEntries(new FormData(form))
  const base = project ? projectBase() : ''
  switch (form.dataset.form) {
    case 'project': {
      const p = await send<Project>('/projects', { ...data, key: val(form, 'key').trim().toUpperCase() })
      return goToProject(p.key)
    }
    case 'team':
      await send(base + '/teams', data)
      break
    case 'member': {
      const m = await send<{ code?: string }>(base + '/members', { ...data, team_id: data.team_id || null })
      if (m.code) {
        await loadProject()
        modal(
          'Код активации',
          `<p>Передайте код участнику лично. После закрытия окна код больше не показывается.</p><code>${x(m.code)}</code>`,
        )
        return
      }
      break
    }
    case 'revoke':
      await removeItem(base + '/members/' + enc(form.dataset.id!))
      break
    case 'archiveProject':
      await patch(base, { archived: !project!.archived }, project!.revision)
      break
  }
  clearPanel()
  await reload()
}
