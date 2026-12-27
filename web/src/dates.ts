function dateDialog(t: Task, draft: Interval = t, conflict = false) {
  if (!writable() || t.archived) return
  const field = (key: keyof Interval, label: string) =>
    `<label>${label}<input type="date" min="0001-01-01" max="9999-12-31" name="${key}" value="${x(draft[key])}" ${key === 'start_date' ? 'autofocus' : ''}></label>`
  modal(
    'Сроки · ' + x(t.key),
    `<p>${x(t.title)}</p>
  ${conflict ? `<p class="warning">Задача изменилась. Сейчас на сервере · ${x(t.start_date || '—')} → ${x(t.due_date || '—')}. Ниже сохранены ваши даты.</p>` : ''}
  <form data-form="dates" data-id="${x(t.id)}" data-rev="${t.revision}">
   <div class="pair">${field('start_date', 'Начало')}${field('due_date', 'Срок')}</div>
   <div class="row wrap"><button type="button" data-action="earlier">−1 день</button>
    <button type="button" data-action="later">+1 день</button>
    <button type="button" class="plain" data-action="undate">Без дат</button></div>
   <p id="spanInfo" aria-live="polite"></p><div id="spanRisk" aria-live="polite"></div>
   ${saveButtons(conflict ? 'Сохранить мои даты' : 'Сохранить')}
  </form>`,
  )
  showSpan()
}
function dateValues(form: HTMLFormElement) {
  return { start_date: val(form, 'start_date') || null, due_date: val(form, 'due_date') || null }
}
function showSpan() {
  const form = one<HTMLFormElement>('[data-form=dates]')
  if (!form) return
  const d = dateValues(form)
  const days = d.start_date && d.due_date ? dayOf(d.due_date) - dayOf(d.start_date) + 1 : null
  const error = days != null && days < 1
  const task = ganttTask(form.dataset.id!)
  const overlap = planning.board.items.filter(
    (q) =>
      (task?.blocked_by_ids?.includes(q.id) && q.due_date && d.start_date && q.due_date >= d.start_date) ||
      (q.blocked_by_ids?.includes(form.dataset.id!) &&
        q.start_date &&
        d.due_date &&
        q.start_date <= d.due_date),
  )
  const warning = one('#spanRisk')
  warning.className = overlap.length ? 'warning' : ''
  warning.textContent = overlap.length
    ? 'Пересечение сроков · ' + overlap.map((q) => q.key).join(', ') + '. Соседние даты не изменятся.'
    : ''
  const dates = [d.start_date, d.due_date]
  one('[data-action=earlier]', form).toggleAttribute(
    'disabled',
    !dates.some(Boolean) || dates.includes('0001-01-01'),
  )
  one('[data-action=later]', form).toggleAttribute(
    'disabled',
    !dates.some(Boolean) || dates.includes('9999-12-31'),
  )
  one('button.primary', form).toggleAttribute('disabled', error)
  one('#spanInfo').textContent = error
    ? 'Срок раньше начала. Измените одну из дат.'
    : days == null
      ? 'Можно указать только начало или срок.'
      : 'Длительность в днях · ' + days
}
function adjustDates(action: string) {
  const inputs = panel.querySelectorAll<HTMLInputElement>('[data-form=dates] input')
  for (const field of inputs) {
    if (action === 'undate') field.value = ''
    else if (field.value) field.value = dayISO(clampDay(dayOf(field.value) + (action === 'later' ? 1 : -1)))
  }
  showSpan()
}
function saveDates(form: HTMLFormElement) {
  return updateDates(form.dataset.id!, Number(form.dataset.rev), dateValues(form))
}
async function updateDates(id: string, revision: number, data: Interval) {
  const base = taskPath(id)
  try {
    await patch(base, data, revision)
  } catch (error) {
    if (error instanceof RequestError && error.status === 412) {
      const latest = await request<Task>(base)
      await refreshBoard()
      dateDialog(latest, data, true)
      throw error
    }
    await refreshBoard()
    throw error
  }
  const form = one<HTMLFormElement>('[data-form=dates]', panel)
  if (form)
    return afterTaskSave(form, async () => {
      await refreshBoard()
      if (form.isConnected) exitPanel()
    })
  await refreshBoard()
  const button = Array.from(app.querySelectorAll<HTMLElement>('.gantt-dates')).find(
    (el) => el.dataset.id === id,
  )
  button?.focus({ preventScroll: true })
}
document.addEventListener('input', (e) => {
  if ((e.target as Element).closest('[data-form=dates]')) showSpan()
})
document.addEventListener('pointerdown', (e) => {
  const hit = e.target as Element
  const bar = hit.closest<HTMLButtonElement>('button.gantt-bar')
  if (!bar || !e.isPrimary || e.button !== 0 || busy) return
  const t = ganttTask(bar.dataset.id!)
  if (!t?.start_date || !t.due_date) return
  const from = dayOf(t.start_date),
    to = dayOf(t.due_date)
  const left = hit.matches('.gantt-start'),
    right = hit.matches('.gantt-end')
  const px = ganttPixels(),
    anchor = ganttAnchor!
  let a = from,
    b = to
  const originalStyle = bar.style.cssText
  bar.setPointerCapture(e.pointerId)
  dragging = t.id
  const move = (event: PointerEvent) => {
    const delta = Math.round((event.clientX - e.clientX) / px)
    if (left) a = clampDay(Math.min(to, from + delta))
    else if (right) b = clampDay(Math.max(from, to + delta))
    else {
      a = Math.max(dayMin, Math.min(dayMax - (to - from), from + delta))
      b = a + (to - from)
    }
    bar.classList.add('shifting')
    bar.style.left = (a - anchor) * px + 'px'
    bar.style.width = (b - a + 1) * px + 'px'
    bar.dataset.preview = intervalLabel({ start_date: dayISO(a), due_date: dayISO(b) })
  }
  const finish = (event: PointerEvent) => {
    bar.removeEventListener('pointermove', move)
    bar.removeEventListener('pointerup', finish)
    bar.removeEventListener('pointercancel', finish)
    bar.removeEventListener('lostpointercapture', finish)
    dragging = ''
    bar.classList.remove('shifting')
    if (event.type !== 'pointerup') {
      renderApp()
      return
    }
    if (a === from && b === to) {
      bar.style.cssText = originalStyle
      return
    }
    run(() => updateDates(t.id, t.revision, { start_date: dayISO(a), due_date: dayISO(b) }))
  }
  bar.addEventListener('pointermove', move)
  bar.addEventListener('pointerup', finish)
  bar.addEventListener('pointercancel', finish)
  bar.addEventListener('lostpointercapture', finish)
})
