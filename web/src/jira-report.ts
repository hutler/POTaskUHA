const rowStates = {
  created: 'Новые',
  updated: 'Обновления',
  unchanged: 'Без изменений',
  conflict: 'Конфликты',
  rejected: 'Отклонены',
}
const rowLabels = {
  created: 'Новая',
  updated: 'Обновление',
  unchanged: 'Без изменений',
  conflict: 'Конфликт',
  rejected: 'Отклонена',
}
const reportSize = 40
function importRows(plan: JiraReport) {
  const filtered = jira.tab === 'all' ? plan.rows : plan.rows.filter((row) => row.status === jira.tab)
  const page = filtered.slice(jira.offset, jira.offset + reportSize)
  const pager =
    filtered.length > reportSize
      ? `<div class="row right admin-pager">
   <small>${jira.offset + 1}–${jira.offset + page.length} из ${filtered.length}</small>
   <button data-action="jiraPrev" aria-label="Назад" ${jira.offset ? '' : 'disabled'}>←</button>
   <button data-action="jiraNext" aria-label="Далее" ${jira.offset + page.length < filtered.length ? '' : 'disabled'}>→</button></div>`
      : ''
  const entries = page
    .map(
      (row) => `<div class="import-row">
  <small>${row.line}</small>
  <div><b>${x(row.old_key || '—')}</b>
   ${row.task_key ? `<a href="${taskUrl(row.task_key)}" data-action="open" data-id="${x(row.task_key)}">${x(row.task_key)} →</a>` : ''}</div>
  <div class="import-title">${x(row.title || 'Без названия')}${row.reason ? `<small>${x(row.reason)}</small>` : ''}</div>
  <span class="proof ${row.status}">${row.processed ? '✓ ' : ''}${x(rowLabels[row.status])}</span>
 </div>`,
    )
    .join('')
  return `<div class="row wrap"><h2 class="grow">Строки CSV</h2>
  <select id="jiraFilter" aria-label="Результат по строке">${opts({ all: 'Все строки', ...rowStates }, jira.tab)}</select></div>
  <div class="import-row import-thead"><span>Строка</span><span>Ключ</span><span>Задача</span><span>Результат</span></div>
  ${entries || '<p class="placeholder">Нет таких строк</p>'}${pager}`
}
function jiraReportView(plan: JiraReport) {
  const n = plan.counts,
    report = plan.report
  const heading = plan.done ? 'Перенос завершён' : n.processed ? 'Перенос начат' : 'Предварительный отчёт'
  const stats = Object.entries(rowStates)
    .map(
      ([id, label]) =>
        `<button class="${id}" data-action="jiraTab" data-id="${id}" aria-pressed="${jira.tab === id}"><b>${n[id]}</b>${label}</button>`,
    )
    .join('')
  const info = plan.done
    ? 'Все строки обработаны.'
    : n.processed
      ? 'Уже обработанные строки сохранятся.'
      : 'В проекте ещё ничего не изменилось.'
  return `<section class="admin-card import-summary">
  <div class="row wrap">
   <div class="grow"><h2>${heading}</h2><small>${x(plan.source)} · ${n.total} строк${jira.name ? ' · ' + x(jira.name) : ''}</small></div>
   <button data-action="jiraDownload">${icon('import')}Отчёт JSON</button>
   ${plan.done ? '<button data-action="jiraReset" class="primary">Другой файл</button>' : `<button data-action="jiraConfirm" class="accent">${n.processed ? 'Продолжить' : 'Перенести задачи'} →</button>`}
  </div>
  <div class="import-stats">${stats}</div>
  <div class="row wrap">
    <div class="grow"><b>Обработано ${n.processed} из ${n.total}</b>
      <progress aria-label="Обработано строк" max="${n.total || 1}" value="${n.processed}"></progress></div>
    ${!n.processed && jira.csv && !plan.done ? '<button data-action="jiraEdit" class="plain">Исправить сопоставление</button>' : ''}
    ${plan.done ? '' : '<button data-action="jiraReset" class="plain">Новый импорт</button>'}
  </div>
 </section>
 <div class="admin-layout">
   <div class="admin-card jira-table">${importRows(plan)}</div>
   <div>
   <section class="admin-card import-links">
    <h2>Связи</h2>
    <div class="row"><span class="grow">Родительские</span><b>${n.parents}</b></div>
    <div class="row"><span class="grow">Блокировки</span><b>${n.links}</b></div>
    <div class="row"><span class="grow">Пропущено</span><b>${n.skipped_links}</b></div>
    ${
      report.link_issues.length
        ? `<details><summary>Ошибки связей · ${report.link_issues.length}</summary>
       ${report.link_issues.map((i) => `<p>Строка ${i.line} → ${x(i.target)}<small>${x(i.reason)}</small></p>`).join('')}</details>`
        : ''
    }
   </section>
   <section class="admin-card">
    <h2>Границы переноса</h2>
    ${report.boundaries.map((b) => `<p>${x(b)}</p>`).join('')}
    ${report.ignored_columns.length ? `<p>Пропущенные колонки · ${report.ignored_columns.map(x).join(', ')}</p>` : ''}
   </section>
   <section class="admin-card">
    <h2>Журнал</h2><p>${info}</p>
    <small>ID плана</small><samp id="jiraPlanId">${x(plan.plan_id)}</samp>
    <details><summary>Сверить отпечатки</summary>
     <p>CSV <samp>${x(report.file_hash)}</samp></p>
     <p>Сопоставление <samp>${x(report.mapping_hash)}</samp></p>
     <p>Конвертер · ${x(report.converter)}</p>
    </details>
    ${plan.done ? '' : '<p>Сохраните отчёт. Для продолжения понадобятся ID плана и исходный CSV.</p>'}
   </section>
   </div>
 </div>`
}
function confirmJira(plan: JiraReport) {
  const n = plan.counts
  modal(
    'Подтвердите перенос',
    `<p>Проект · <strong>${x(project!.name)}</strong></p>
  <p>Источник · ${x(plan.source)}. Обработано ${n.processed} из ${n.total}.</p>
  <p>По всему плану · ${n.created} новых задач, ${n.updated} обновлений. Конфликты и отклонённые строки не перезаписывают задачи.</p>
  <form data-form="jiraApply">
   ${jira.csv ? '' : `<label>Исходный CSV<input type="file" name="file" required accept=".csv,text/csv"></label>`}
   ${n.total - n.processed > 40 ? `<label>Объём<select name="batch"><option value="">До конца</option><option value="40">Следующие 40 строк и пауза</option></select></label>` : ''}
   <label class="row"><input type="checkbox" required name="confirmed">Проверены проект, поля и отчёт</label>
   ${saveButtons('Применить')}
  </form>`,
  )
}
function downloadReport(plan: JiraReport) {
  const { plan_id, source, mapping, rows, report, counts, done } = plan
  const blob = new Blob([JSON.stringify({ plan_id, source, mapping, rows, report, counts, done }, null, 2)], {
    type: 'application/json',
  })
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = 'import-' + plan_id + '.json'
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}
function jiraAction(action: string, id: string) {
  ownerWrite()
  const plan = jira.report
  switch (action) {
    case 'jiraMapPrev':
    case 'jiraMapNext': {
      const group = jira.choices.find((g) => g.group === id)!
      group.offset += action === 'jiraMapNext' ? mapPageSize : -mapPageSize
      showChoices(id)
      return
    }
    case 'jiraReset':
      jira = emptyJira()
      break
    case 'jiraEdit':
      jira.report = null
      break
    case 'jiraDownload':
      if (plan) downloadReport(plan)
      return
    case 'jiraConfirm':
      if (plan) confirmJira(plan)
      return
    case 'jiraPrev':
    case 'jiraNext':
      jira.offset += action === 'jiraNext' ? reportSize : -reportSize
      one('.jira-table').innerHTML = importRows(plan!)
      one('.jira-table').scrollIntoView()
      return
    case 'jiraTab':
      jira.tab = jira.tab === id ? 'all' : id
      jira.offset = 0
      break
  }
  adminRefresh()
}
async function jiraSubmit(form: HTMLFormElement) {
  ownerWrite()
  const base = projectBase() + '/imports/'
  const state = jira
  const file = () => new FormData(form).get('file') as File
  switch (form.dataset.form) {
    case 'jiraSource': {
      const input = file(),
        csv = await utfFile(input, importLimit)
      if (state !== jira) return
      const mapped = mapFile(csv, val(form, 'delimiter'))
      const parsed = { ...emptyJira(), ...mapped, csv, source: val(form, 'source').trim(), name: input.name }
      readChoices(parsed)
      jira = parsed
      break
    }
    case 'jiraResume': {
      const report = await request<JiraReport>(base + enc(val(form, 'plan_id').trim()))
      if (state !== jira) return
      jira = { ...emptyJira(), source: report.source, mapping: report.mapping, report }
      break
    }
    case 'jiraMapping': {
      if (missingPerson()) return
      const mapping = structuredClone(state.mapping)
      const report = await send<JiraReport>(base + 'plan', { source: state.source, csv: state.csv, mapping })
      if (state !== jira) return
      jira = { ...state, report, offset: 0, tab: 'all' }
      break
    }
    case 'jiraApply': {
      const plan = state.report!
      if (!plan || plan.done || !val(form, 'confirmed')) return
      const csv = state.csv || (await utfFile(file(), importLimit))
      if (state !== jira) return
      const limit = Number(val(form, 'batch')) || undefined
      const submit = one<HTMLButtonElement>('button.primary', form)
      submit.disabled = true
      submit.textContent = 'Переносим…'
      try {
        const data = {
          source: plan.source,
          mapping: plan.mapping,
          csv,
          confirmation: plan.confirmation,
          limit,
        }
        const report = await send<JiraReport>(base + enc(plan.plan_id) + '/apply', data)
        if (state !== jira) return
        jira = { ...state, report, csv: report.done ? '' : csv }
        exitPanel()
      } finally {
        submit.disabled = false
        submit.textContent = 'Применить'
      }
      break
    }
  }
  adminRefresh()
}
