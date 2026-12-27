function report(text: string) {
  const root = panel.open ? panel : app
  const box = root.querySelector<HTMLElement>('.error')
  if (box) {
    box.textContent = text
    box.focus()
  } else notice(text)
}
async function run(action: () => unknown) {
  if (busy) return
  busy = true
  const stamp = sessionEpoch
  app.setAttribute('aria-busy', 'true')
  try {
    await action()
  } catch (e) {
    if (stamp !== sessionEpoch) return
    if (e instanceof RequestError) {
      if (e.status === 401 && me) {
        showAuth(false, 'Сеанс завершён. Войдите снова.')
        return
      }
      if (e.status === 401 && !one('#auth')) {
        showAuth()
        return
      }
      if ([403, 404].includes(e.status) && me) {
        try {
          await checkAccess()
        } catch {
          showAuth()
          return
        }
      }
    }
    const msg =
      e instanceof TypeError
        ? 'Нет связи с сервером. Проверьте подключение и повторите.'
        : e instanceof Error
          ? e.message
          : 'Ошибка запроса'
    if (!app.querySelector('.error') && !panel.open)
      app.innerHTML = `<section class="empty">${errBox}<button data-action="refresh">Повторить</button></section>`
    report(msg)
    if (e instanceof TypeError && project && workplace() && !panel.open && !one('#offline button'))
      one('.error', app)?.insertAdjacentHTML('beforeend', ' ' + retryReadButton)
  } finally {
    busy = false
    app.removeAttribute('aria-busy')
  }
}
function confirmAction(action: string, id: string, title: string, text: string) {
  modal(
    x(title),
    `<p>${x(text)}</p><form data-form="${x(action)}" data-id="${x(id)}">${saveButtons('Подтвердить')}</form>`,
  )
}
function editor(t?: TaskView) {
  showTaskEditor(t)
  const form = one<HTMLFormElement>('[data-form=task]')
  form.dataset.initial = JSON.stringify(taskValues(form))
}
function menuToggle() {
  const open = app.classList.toggle('open')
  if (open) one('#projects, #rail button').focus()
  else one('#menu').focus()
}
async function actionFor(button: HTMLElement) {
  const action = button.dataset.action,
    id = button.dataset.id || ''
  if (action !== 'menu') app.classList.remove('open')
  if (!panel.open && action !== 'retryRead') rememberPanelOrigin(button)
  switch (action) {
    case 'psinaStart':
      return psinaStart()
    case 'psinaEnd':
      return psinaEnd()
    case 'signin':
      return showAuth()
    case 'activate':
      return showAuth(true)
    case 'logout':
      return logout()
    case 'knowledgeProfile':
      return knowledgeProfile()
    case 'menu':
      return menuToggle()
    case 'close':
      return exitPanel()
    case 'back':
      return refreshTask()
    case 'navigate':
      return navigate(id)
    case 'retryRead':
      if (returnFocus?.isConnected && ['open', 'openQA'].includes(returnFocus.dataset.action || ''))
        return openTask(returnFocus.dataset.id!, returnFocus.dataset.action === 'openQA')
      return reload()
    case 'refresh':
      return reload()
    case 'project':
      return projectDialog()
    case 'team':
      return projectDialog(true)
    case 'member':
      return memberDialog(id)
    case 'revoke':
      return confirmAction(action, id, 'Отозвать доступ?', memberMap()[id] + ' потеряет доступ к проекту.')
    case 'archiveProject':
      return confirmAction(
        action,
        id,
        project!.archived ? 'Восстановить проект?' : 'Архивировать проект?',
        project!.name,
      )
    case 'create':
      return editor()
    case 'edit':
      return editor(detail!)
    case 'changeRole':
      return changeRole(button)
    case 'open':
      return openTask(id)
    case 'openQA':
      return openTask(id, true)
    case 'editComment':
      return editComment(id)
    case 'archiveTask':
      return confirmAction(
        action,
        id,
        detail!.archived ? 'Восстановить задачу?' : 'Перенести в архив?',
        detail!.title,
      )
    case 'unlink':
      return confirmAction(
        action,
        id,
        'Удалить связь?',
        detail!.key + ' · ' + detail!.links.find((l) => l.id === id)?.target_key,
      )
    default:
      return workspaceAction(action!, id)
  }
}
document.addEventListener('click', (event) => {
  const button = (event.target as Element).closest<HTMLElement>('[data-action]')
  if (!button) return
  if (button instanceof HTMLAnchorElement && (event.ctrlKey || event.metaKey || event.shiftKey)) return
  event.preventDefault()
  run(() => actionFor(button))
})
document.addEventListener('submit', (event) => {
  event.preventDefault()
  const form = event.target as HTMLFormElement
  run(() => {
    switch (form.dataset.form) {
      case 'auth':
        return auth(form)
      case 'task':
        return saveTask(form)
      case 'project':
      case 'team':
      case 'member':
      case 'revoke':
      case 'archiveProject':
        return handleAdmin(form)
      default:
        if (
          ['transition', 'archiveTask', 'comment', 'editComment', 'link', 'unlink'].includes(
            form.dataset.form!,
          )
        )
          return editDetail(form)
        return workspaceSubmit(form)
    }
  })
})
document.addEventListener('change', (event) => {
  const input = event.target as HTMLInputElement
  if (input.closest('.jira-wizard')) return run(() => jiraChange(input))
  if (input.id === 'team') {
    selectedFilter = ''
    showPages = 1
    delete filters.team
    teamId = input.value
    if (teamId === 'none') {
      filters.team = teamId
      teamId = ''
    }
    run(() => refreshBoard('team'))
  }
  if (input.dataset.filter) run(() => setFilter(input.dataset.filter!, input.value, input.id))
  if (input.name === 'qa_required') one('#qaProfile').hidden = !input.checked
  if (input.id === 'qaResult' || input.name === 'check_kind') configureCheck()
  if (input.id === 'saved') run(() => selectSaved(input.value))
  if (input.id === 'moveSprint') updatePositions()
  if (input.id === 'projects') run(() => goToProject(input.value))
  if (input.name === 'type' && input.closest('[data-form=task]')) configureType(input.value)
  if (input.id === 'mention' && input.value) {
    const body = one<HTMLTextAreaElement>('[data-form=comment] textarea')
    const user = memberMap()[input.value]
    body.setRangeText('@{' + user + '} ', body.selectionStart, body.selectionEnd, 'end')
    drafts.set(detail!.id, body.value)
    input.value = ''
    body.focus()
  }
  if (input.name === 'status' && input.closest('[data-form=transition]')) {
    const form = input.form!
    const from = form.dataset.status as Status
    one<HTMLButtonElement>('button.primary', form).disabled = !allowedTransitions[from].includes(input.value as Status)
  }
  const file = input.files?.[0]
  if (input.id === 'reportFile' && file) run(() => loadReportFile(input, file))
  if (input.id === 'attachment' && file) run(() => upload(file))
})
document.addEventListener('input', (event) => {
  const input = event.target as HTMLInputElement
  if (input.id === 'jiraSource') jira.source = input.value
  if (input.id === 'findBuild') {
    const q = input.value.trim().toLocaleLowerCase()
    for (const el of panel.querySelectorAll<HTMLElement>('.build-tile'))
      el.hidden = !(el.textContent || '').toLocaleLowerCase().includes(q)
  }
  if (input.closest('[data-form=comment]') && detail) drafts.set(detail.id, input.value)
})
document.addEventListener('keydown', (event) => {
  if (panel.open || event.ctrlKey || event.metaKey || event.altKey || busy) return
  if (event.key === 'Escape' && app.classList.contains('open')) return menuToggle()
  if (event.key === 'Escape' && event.target === one('#query')) {
    event.preventDefault()
    run(() => setFilter('q', ''))
    return
  }
  if ((event.target as HTMLElement).matches('input,textarea,select')) return
  if (event.key === '/' && project) {
    event.preventDefault()
    one<HTMLInputElement>('#query').select()
  }
  if (event.key === 'Escape' && project && filters.q) run(() => setFilter('q', ''))
  if (event.code === 'KeyC' && writable()) {
    event.preventDefault()
    editor()
  }
})
panel.addEventListener('cancel', (e) => {
  e.preventDefault()
  if (!busy) exitPanel()
})
window.addEventListener('hashchange', () => run(reload))
// Tab can return from the browser toolbar just before Enter. Access checks must not consume this key.
window.addEventListener('focus', () => {
  if (!busy)
    void checkAccess().catch((error) =>
      run(() => {
        throw error
      }),
    )
})
run(reload)
