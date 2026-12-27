function taskValues(form: HTMLFormElement) {
  const values: Record<string, unknown> = {}
  for (const [field, value] of new FormData(form)) {
    const trimmed = String(value).trim()
    if (field === 'estimate') values[field] = trimmed === '' ? null : Number(trimmed)
    else if (field === 'labels')
      values[field] = trimmed
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    else values[field] = trimmed || null
  }
  if (!one('#qaOptions').hidden) {
    values.qa_required = one<HTMLInputElement>('[name=qa_required]', form).checked
    if (!values.qa_required) {
      if (detail?.qa_profile) values.qa_profile = null
      else delete values.qa_profile
    }
  } else {
    delete values.qa_profile
    delete values.qa_required
  }
  return values
}
function onlyChanged(values: Record<string, unknown>, initial: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(values).filter(
      ([field, value]) => JSON.stringify(initial[field]) !== JSON.stringify(value),
    ),
  )
}
async function saveTask(form: HTMLFormElement) {
  const values = taskValues(form)
  if (!values.title) throw new Error('Введите название задачи.')
  if (!detail) {
    const body = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== null))
    const result = await send<Task>(projectBase() + '/tasks', body)
    if (currentPage === 'archive') currentPage = 'tasks'
    return afterTaskSave(form, () => refreshTask(result.id))
  }
  const path = taskPath(detail.id)
  const changes = onlyChanged(values, JSON.parse(form.dataset.initial!))
  for (const keep of form.querySelectorAll<HTMLElement>('[data-keep]:checked'))
    delete changes[keep.dataset.keep!]
  if (!Object.keys(changes).length) return refreshTask()
  try {
    await patch(path, changes, Number(form.dataset.rev))
  } catch (e) {
    if (!(e instanceof RequestError && e.status === 412)) throw e
    const latest = await request<TaskView>(path)
    if (!form.isConnected) return
    const diff = Object.keys(changes).map((k) => {
      const current = displayField(k, latest[k as keyof Task])
      const mine = displayField(k, changes[k])
      return `<article class="compare"><b>${x(fieldTitles[k])}</b>
        <div class="prose">На сервере · ${x(current)}</div>
        <div class="prose">Ваш текст · ${x(mine)}</div>
        <label class="row"><input type="checkbox" data-keep="${x(k)}">Оставить серверное значение</label></article>`
    })
    one('#comparison').innerHTML =
      `<section class="warning" tabindex="-1"><b>Карточка изменилась · v${latest.revision}</b>
      <p>${x(latest.title)}</p><p>Ваш черновик сохранён в форме. Выберите, что оставить, и подтвердите повторную отправку.</p>${diff.join('')}</section>`
    form.dataset.rev = String(latest.revision)
    one('#comparison section').focus()
    one('#comparison section').scrollIntoView()
    return
  }
  await afterTaskSave(form, () => refreshTask())
}
function editComment(id: string) {
  const c = detail!.comments.find((c) => c.id === id)!
  modal(
    'Изменить комментарий',
    `<form data-form="editComment" data-id="${x(id)}" data-rev="${c.revision}">
    <textarea name="body" aria-label="Комментарий" autofocus required>${x(c.body)}</textarea>
    <div class="row right"><button type="button" class="plain" data-action="back">Назад</button><button class="primary">Сохранить</button></div>
  </form>`,
  )
}
async function upload(file: File) {
  if (file.size > 25 * 1024 * 1024) throw new Error('Выберите файл меньше 25 МиБ.')
  const t = detail!
  const content = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('Файл недоступен.'))
    reader.onload = () => resolve(String(reader.result).split(',')[1])
    reader.readAsDataURL(file)
  })
  if (detail !== t) return
  await send(taskPath(t.id) + '/attachments', { name: file.name, content_base64: content })
  await refreshTask()
}
async function editDetail(form: HTMLFormElement) {
  const t = detail!,
    path = taskPath(t.id)
  switch (form.dataset.form) {
    case 'transition':
      try {
        await send(path + '/transitions', Object.fromEntries(new FormData(form)), Number(form.dataset.rev))
      } catch (e) {
        if (!(e instanceof RequestError && e.status === 412)) throw e
        const latest = await request<Task>(path)
        if (!form.isConnected) return
        form.dataset.rev = String(latest.revision)
        confirmStatusChange(form, latest)
        return
      }
      return afterTaskSave(form, () => refreshTask(t.id))
    case 'archiveTask':
      await patch(path, { archived: !t.archived }, t.revision)
      exitPanel()
      return loadProject()
    case 'comment':
      await send(path + '/comments', { body: val(form, 'body').trim() })
      drafts.delete(t.id)
      break
    case 'editComment':
      await patch(
        path + '/comments/' + enc(form.dataset.id!),
        { body: val(form, 'body').trim() },
        Number(form.dataset.rev),
      )
      break
    case 'link':
      await send(path + '/links', Object.fromEntries(new FormData(form)))
      break
    case 'unlink':
      await removeItem(path + '/links/' + enc(form.dataset.id!))
      break
  }
  return refreshTask()
}
