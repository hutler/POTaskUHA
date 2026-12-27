async function selectSaved(id: string) {
  const filter = planning.saved.find((f) => f.id === id)
  resetView(true)
  selectedFilter = id
  currentPage = 'tasks'
  if (filter) filters = Object.fromEntries(Object.entries(filter.query).map(([k, v]) => [k, String(v)]))
  await refreshBoard('saved')
}
async function workspaceAction(action: string, id: string) {
  const base = projectBase()
  if (action.startsWith('jira')) return jiraAction(action, id)
  if (action.startsWith('ext')) return extensionAction(action, id)
  switch (action) {
    case 'approveRelease':
      return releaseDialog(id)
    case 'importReport':
      return reportDialog()
    case 'triage':
      triageFilter = id
      renderApp()
      one('[data-action=triage][data-id=' + id + ']').focus()
      return
    case 'linkIncident':
    case 'createIncident':
      return resolveDialog(id, action === 'createIncident')
    case 'evidence':
      return showEvidence()
    case 'syncSources':
      return syncSources()
    case 'pickBuild':
      return chooseDialog()
    case 'manualBuild':
      return manualDialog()
    case 'choose':
      return postQA('select', { candidate_id: id }, detail!.revision)
    case 'verdict':
      return verdictDialog()
    case 'steps':
      return delegateDialog(
        `Предложи шаги проверки задачи ${detail!.key}. Сошлись на выбранном пакете и доступных отчётах CI. Отметь, каких проверок и данных не хватает. Оставь вердикт проверяющему QA.`,
      )
    case 'earlier':
    case 'later':
    case 'undate':
      return adjustDates(action)
    case 'dates':
      return dateDialog(ganttTask(id))
    case 'day':
    case 'week':
    case 'today':
    case 'prev':
    case 'next':
    case 'jump':
      return moveTimeline(action, id)
    case 'gantt':
    case 'columns':
    case 'rows':
      boardMode = action
      renderApp()
      one('[data-action=' + action + ']')?.focus()
      return
    case 'bugs':
      return setFilter('type', filters.type === 'bug' ? '' : 'bug')
    case 'filters':
      return filterDialog()
    case 'resetSearch':
      if (currentPage !== 'archive') currentPage = 'tasks'
      resetView(true)
      return refreshBoard('query')
    case 'clear':
      resetView(true)
      return refreshBoard()
    case 'more':
      showPages++
      return refreshBoard()
    case 'assignee':
      return setFilter('assignee', filters.assignee === id ? '' : id)
    case 'newSprint':
      return newSprint()
    case 'newVersion':
      return modal(
        'Новая версия',
        `<form data-form="version"><label>Название версии<input name="name" required autofocus></label>${saveButtons('Создать')}</form>`,
      )
    case 'showSprint':
      resetView(true)
      currentPage = 'tasks'
      return setFilter('sprint', id)
    case 'startSprint': {
      const s = planning.sprints.find((s) => s.id === id)!
      await send(base + '/sprints/' + enc(id) + '/start', {}, s.revision)
      return refreshBoard()
    }
    case 'finishSprint':
    case 'snapshot':
      return previewSprint(id, action === 'snapshot')
    case 'move':
      return moveDialog(id)
    case 'delegate':
      return delegateDialog()
    case 'reloadAgents':
      return refreshTask()
    case 'cancelJob':
    case 'reject':
      return denialDialog(action, id)
    case 'accept':
      await send(base + '/proposals/' + enc(id) + '/decision', { decision: 'accept' })
      return refreshTask()
    case 'read':
      await send(base + '/notifications/' + enc(id) + '/read', {})
      return refreshBoard()
    case 'deleteFilter': {
      const f = planning.saved.find((f) => f.id === id)!
      await request(base + '/filters/' + enc(id), 'DELETE', undefined, f.revision)
      exitPanel()
      resetView(true)
      return refreshBoard()
    }
  }
}
async function workspaceSubmit(form: HTMLFormElement) {
  const base = projectBase(),
    f = form.dataset,
    id = enc(f.id || '')
  const data: Record<string, string> = Object.fromEntries(
    Array.from(new FormData(form))
      .filter(([, v]) => v)
      .map(([k, v]) => [k, String(v)]),
  )
  if (f.form?.startsWith('jira')) return jiraSubmit(form)
  if (f.form?.startsWith('ext')) return extensionSubmit(form)
  switch (f.form) {
    case 'approveRelease':
      return approveRelease(form)
    case 'importReport':
      return importReport(form)
    case 'search':
      if (!workplace()) {
        resetView(true)
        currentPage = 'tasks'
      }
      return setFilter('q', data.q?.trim() || '', 'query')
    case 'filters':
      return applyFilters(form)
    case 'resolve':
      return resolveIncident(form, data)
    case 'manualBuild':
      return manualBuild(data)
    case 'verdict':
      return submitVerdict(data, form)
    case 'dates':
      return saveDates(form)
    case 'sprint':
      await send(base + '/sprints', data)
      break
    case 'version':
      await send(base + '/versions', data)
      break
    case 'finishSprint':
      await send(base + '/sprints/' + id + '/close', data, Number(f.rev))
      break
    case 'move':
      return moveTask(f.id!, { ...data, task_revision: Number(f.taskRev) }, Number(f.rev))
    case 'delegate':
      if (data.deadline) data.deadline = new Date(data.deadline).toISOString()
      await send(taskPath(detail!.id) + '/assignments', data)
      return refreshTask()
    case 'cancelJob':
      await send(base + '/assignments/' + id + '/cancel', data)
      return refreshTask()
    case 'reject':
      await send(base + '/proposals/' + id + '/decision', { decision: 'reject', reason: data.reason })
      return refreshTask()
  }
  exitPanel()
  await refreshBoard()
}
