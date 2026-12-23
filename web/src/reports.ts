interface CIReport {
  ci_run: string
  suite: string
  result: 'passed' | 'failed'
  passed: number
  failed: number
  skipped: number
  created_at: string
  importer: string
  sha256: string
}
interface QAAssistance {
  task_id: string
  revision: number
  candidate_id?: string
  cycle_id?: string
  sha256?: string
  reports: CIReport[]
  report_count: number
  failed_reports: number
  suggestions: string[]
  duplicate?: boolean
}
function reportRow(report: CIReport) {
  const ok = report.result === 'passed'
  return `<article class="qa-report">
    <div class="row wrap">
      <strong class="grow">${x(report.suite)} · ${x(report.ci_run)}</strong>
      <span class="proof ${ok ? 'confirmed' : 'mismatch'}">${ok ? 'Пройдено' : 'Есть ошибки'}</span>
    </div>
    <div>Успешно ${report.passed} · Ошибок ${report.failed} · Пропущено ${report.skipped}</div>
    <small>Импорт · ${x(report.importer)} · ${date(report.created_at)}</small>
  </article>`
}
function assistPane(qa: Quality, active: boolean) {
  const info = inspection.assist
  if (
    !info ||
    info.revision !== qa.revision ||
    (info.cycle_id ?? null) !== (qa.cycle_id ?? null) ||
    (info.candidate_id ?? null) !== (qa.candidate_id ?? null)
  )
    return '<small class="qa-assist">Отчёты и подсказки недоступны. Обновите карточку.</small>'
  const errors = info.failed_reports
  const canImport = active && ['owner', 'planner', 'qa'].includes(project!.role)
  return `<details class="qa-assist">
    <summary>Подсказки и отчёты CI · ${info.report_count}
      ${errors ? `<span class="proof mismatch">С ошибками · ${errors}</span>` : ''}
    </summary>
    ${info.suggestions.length ? `<ul class="qa-suggestions">${info.suggestions.map((s) => `<li>${x(s)}</li>`).join('')}</ul>` : ''}
    ${info.report_count > info.reports.length ? `<small>Показаны последние ${info.reports.length} отчётов</small>` : ''}
    ${info.reports.map(reportRow).join('')}
    <small>Отчёты относятся к текущей проверке. Вердикт выносит участник QA.</small>
    ${canImport ? `<button data-action="importReport">${icon('import')}Импорт отчёта CI</button>` : ''}
  </details>`
}
function reportDialog() {
  const qa = inspection.qa!
  if (!qa.candidate || !qa.cycle_id) return
  modal(
    'Импорт отчёта CI',
    `${backToTask()}
    ${proofLine(qa.candidate)}
    <div class="snapshot"><samp>${x(qa.candidate.package.sha256)}</samp></div>
    <p>Проверьте, что отчёт содержит SHA-256 выбранного пакета. Импорт сохранит результаты без изменения статуса задачи.</p>
    <form data-form="importReport" data-rev="${qa.revision}">
      <label>Файл отчёта<input id="reportFile" type="file" accept=".json,application/json"></label>
      <label>Содержимое файла или текст JSON<textarea name="report" required rows="8" maxlength="16384" spellcheck="false"
        placeholder='{"sha256":"…","ci_run":"123","suite":"Smoke","result":"passed","passed":2,"failed":0,"skipped":0}'></textarea></label>
      <small>Только сводка прогона без исходных логов и секретов.</small>
      ${saveButtons('Импортировать')}
    </form>`,
    true,
  )
}
async function loadReportFile(input: HTMLInputElement, file: File) {
  const destination = one<HTMLTextAreaElement>('[name=report]', input.form!)
  destination.value = ''
  if (file.size > 16384) {
    input.value = ''
    throw new Error('Сводка CI должна быть в формате JSON размером до 16 КБ.')
  }
  destination.value = await file.text()
}
async function importReport(form: HTMLFormElement) {
  const qa = inspection.qa!
  const candidate = qa.candidate
  if (!candidate || !qa.cycle_id) throw new Error('Вернитесь в карточку и выберите пакет для QA.')
  let parsed: unknown
  try {
    parsed = JSON.parse(val(form, 'report'))
  } catch {
    throw new Error('Не удалось прочитать отчёт. Проверьте формат JSON.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error('Ожидается один отчёт в виде объекта JSON.')
  const record = parsed as Record<string, unknown>
  if (
    typeof record.sha256 !== 'string' ||
    record.sha256.toLowerCase() !== candidate.package.sha256.toLowerCase() ||
    ('candidate_id' in record && record.candidate_id !== candidate.id) ||
    ('cycle_id' in record && record.cycle_id !== qa.cycle_id) ||
    ('task_id' in record && record.task_id !== qa.task_id)
  )
    throw new Error('Отчёт не соответствует выбранной сборке или циклу проверки.')
  const { sha256, ci_run, suite, result, passed, failed, skipped } = record
  const response = await send<QAAssistance>(
    taskPath(qa.task_id) + '/qa/reports',
    { candidate_id: candidate.id, cycle_id: qa.cycle_id, sha256, ci_run, suite, result, passed, failed, skipped },
    Number(form.dataset.rev),
  )
  await refreshTask(qa.task_id)
  const section = one<HTMLDetailsElement>('details.qa-assist', panel)
  if (section) {
    section.open = true
    section.scrollIntoView({ block: 'center' })
  }
  notice(response.duplicate ? 'Этот отчёт уже импортирован' : 'Отчёт CI сохранён')
}
