interface JiraMapping {
  delimiter?: string
  columns?: Record<string, string | null>
  people?: Record<string, string | null>
  types?: Record<string, string>
  statuses?: Record<string, string>
  priorities?: Record<string, string>
}
interface JiraRow {
  line: number
  external_id: string
  old_key: string
  title: string
  status: 'created' | 'updated' | 'unchanged' | 'conflict' | 'rejected'
  reason?: string
  task_id?: string
  task_key?: string
  processed: boolean
}
interface JiraReport {
  plan_id: string
  confirmation: string
  source: string
  done: boolean
  mapping: JiraMapping
  counts: Record<string, number>
  rows: JiraRow[]
  report: {
    file_hash: string
    mapping_hash: string
    converter: string
    boundaries: string[]
    ignored_columns: string[]
    link_issues: { line: number; target: string; reason: string }[]
  }
}
interface JiraState {
  source: string
  name: string
  csv: string
  headers: string[]
  mapping: JiraMapping
  report: JiraReport | null
  tab: string
  choices: JiraChoices[]
  offset: number
}
function emptyJira(): JiraState {
  return {
    source: '',
    name: '',
    csv: '',
    headers: [],
    mapping: {},
    report: null,
    tab: 'all',
    choices: [],
    offset: 0,
  }
}
let jira = emptyJira()
const importLimit = 50 * 1024 * 1024
const jiraColumns: Record<string, [string, string]> = {
  id: ['Внешний ID', 'Issue id'],
  key: ['Ключ Jira', 'Issue key'],
  title: ['Название', 'Summary'],
  type: ['Тип', 'Issue Type'],
  status: ['Статус', 'Status'],
  description: ['Описание', 'Description'],
  priority: ['Приоритет', 'Priority'],
  parent: ['Родитель', 'Parent id'],
  assignee: ['Исполнитель', 'Assignee'],
  version: ['Версия', 'Fix Version/s'],
  blocks: ['Блокирует', 'Blocks'],
}
const columnRequired = (id: string) => ['id', 'key', 'title'].includes(id)
const jiraValues = { people: 'assignee', types: 'type', statuses: 'status', priorities: 'priority' } as const
const jiraDefaults: Record<string, Record<string, string>> = {
  types: { Epic: 'epic', Task: 'task', Story: 'story', Bug: 'bug', 'Sub-task': 'subtask' },
  statuses: {
    Closed: 'done',
    Resolved: 'done',
    'To Do': 'todo',
    Open: 'todo',
    'In Progress': 'in_progress',
    'In Review': 'in_review',
    Done: 'done',
  },
  priorities: {
    Highest: 'high',
    Normal: 'medium',
    Lowest: 'low',
    High: 'high',
    Medium: 'medium',
    Low: 'low',
  },
}
// Read only headers and distinct choices for the form. Server validation uses the unmodified UTF-8 input.
function* csvRecords(csv: string, delimiter: string) {
  let start = csv.startsWith('\ufeff') ? 1 : 0,
    quoted = false
  let row: string[] = []
  for (let i = start; i <= csv.length; i++) {
    const c = csv[i]
    if (c === '"') {
      if (quoted && csv[i + 1] === '"') {
        i++
        continue
      }
      quoted = !quoted
    }
    if (i < csv.length && (quoted || (c !== delimiter && c !== '\n' && c !== '\r'))) continue
    if (quoted) throw new Error('В CSV осталась незакрытая кавычка.')
    const cell = csv.slice(start, i)
    row.push(
      (cell.startsWith('"') && cell.endsWith('"') ? cell.slice(1, -1).replaceAll('""', '"') : cell).trim(),
    )
    if (row.length > 256) throw new Error('Поддерживается до 256 колонок. Проверьте разделитель.')
    if (c !== delimiter) {
      if (row.length > 1 || row[0]) yield row
      row = []
      if (c === '\r' && csv[i + 1] === '\n') i++
    }
    start = i + 1
  }
}
function mapFile(text: string, sep: string) {
  const header = (delimiter: string) => (csvRecords(text, delimiter).next().value || []) as string[]
  const delimiter = sep || (header(';').length > header(',').length ? ';' : ',')
  const headers = header(delimiter)
  if (
    !headers.length ||
    headers.some((h) => !h) ||
    new Set(headers.map((h) => h.toLowerCase())).size !== headers.length
  )
    throw new Error('Укажите уникальные непустые имена колонок в первой строке CSV.')
  const columns = Object.fromEntries(
    Object.entries(jiraColumns).map(([field, [ru, en]]) => [
      field,
      headers.find((h) => [ru.toLowerCase(), en.toLowerCase()].includes(h.toLowerCase())) || null,
    ]),
  )
  return { headers, mapping: { columns, delimiter } }
}
type JiraGroup = keyof typeof jiraValues
type JiraChoices = { group: JiraGroup; values: string[]; offset: number }
const mapPageSize = 50
function readChoices(state: JiraState) {
  const cols = state.mapping.columns!
  const selected = (Object.keys(jiraValues) as JiraGroup[]).map((group) => ({
    group,
    index: state.headers.indexOf(cols[jiraValues[group]] || ''),
    set: new Set<string>(),
  }))
  let n = 0
  for (const row of csvRecords(state.csv, state.mapping.delimiter!)) {
    if (++n === 1) continue
    if (n > 50001) throw new Error('Поддерживается до 50 000 строк данных.')
    for (const field of selected) if (row[field.index]) field.set.add(row[field.index])
  }
  const labels = { types, statuses, priorities }
  state.choices = selected.map(({ group, set }) => {
    const values = [...set]
    const old = state.mapping[group]
    const assigned = Object.create(null)
    const defaults = new Map<string, string>()
    if (group !== 'people') {
      for (const [name, value] of Object.entries(jiraDefaults[group])) defaults.set(name.toLowerCase(), value)
      for (const [key, name] of Object.entries(labels[group])) {
        defaults.set(name.toLowerCase(), key)
        defaults.set(key, key)
      }
    }
    for (const raw of values) {
      if (old && Object.hasOwn(old, raw)) assigned[raw] = old[raw]
      else if (defaults.has(raw.toLowerCase())) assigned[raw] = defaults.get(raw.toLowerCase())
    }
    state.mapping[group] = assigned
    return { group, values, offset: 0 }
  })
}
function mappingValues() {
  const choices = { people: { none: 'Без исполнителя', ...memberMap() }, types, statuses, priorities }
  return (
    jira.choices
      .map(({ group, values, offset }) => {
        if (!values.length) return ''
        const mapped = jira.mapping[group]!
        const people = group === 'people'
        const page = values.slice(offset, offset + mapPageSize)
        const list = page
          .map((raw) => {
            const assigned = mapped[raw] === null ? 'none' : mapped[raw]
            return `<label class="mapping-choice"><span>${x(raw)}</span>
       <select data-map="${group}" data-entry="${x(raw)}" ${people ? 'required' : ''}>
        ${opts(choices[group], assigned, people ? 'Выберите участника' : 'По умолчанию')}
       </select></label>`
          })
          .join('')
        const pager =
          values.length <= mapPageSize
            ? ''
            : `<div class="row right admin-pager">
     <small>${offset + 1}–${offset + page.length} из ${values.length}</small>
     <button type="button" aria-label="Предыдущие значения" data-action="jiraMapPrev" data-id="${group}" ${offset ? '' : 'disabled'}>←</button>
     <button type="button" aria-label="Следующие значения" data-action="jiraMapNext" data-id="${group}" ${offset + page.length < values.length ? '' : 'disabled'}>→</button>
   </div>`
        return `<fieldset class="mapping-set"><legend>${x(jiraColumns[jiraValues[group]][0])}</legend>${list}${pager}</fieldset>`
      })
      .join('') || '<small>Значений для сопоставления нет.</small>'
  )
}
function showChoices(group: string) {
  one('#jiraValues').innerHTML = mappingValues()
  one('#jiraValues [data-map="' + group + '"]')?.focus()
}
function missingPerson() {
  const people = jira.choices.find((group) => group.group === 'people')!
  const index = people.values.findIndex((raw) => !Object.hasOwn(jira.mapping.people!, raw))
  if (index < 0) return false
  people.offset = Math.floor(index / mapPageSize) * mapPageSize
  showChoices('people')
  one<HTMLSelectElement>('[data-map=people]:invalid').reportValidity()
  return true
}
function jiraFileView() {
  return `<div class="admin-layout">
  <form data-form="jiraSource" class="admin-card">
    <h2>Исходный файл</h2>
    <label>Идентификатор источника<input name="source" id="jiraSource" value="${x(jira.source)}" required placeholder="Например, tide-jira"></label>
    <small>При повторном переносе используйте тот же идентификатор.</small>
    <label>Экспорт Jira в CSV<input id="jiraFile" name="file" type="file" required accept=".csv,text/csv"></label>
    <label>Разделитель<select name="delimiter">${opts({ ',': 'Запятая', ';': 'Точка с запятой' }, '', 'Определить автоматически')}</select></label>
    <div class="row right"><button class="primary">Сопоставить поля →</button></div>
  </form>
  <div>
   <section class="admin-card"><h2>Подготовка</h2>
    <p>Укажите внешний ID, старый ключ и название. Сначала вы увидите отчёт. Запись задач потребует подтверждения.</p>
    <small>UTF-8 · до 50 МиБ · до 50 000 строк</small>
   </section>
   <form data-form="jiraResume" class="admin-card">
     <h2>Продолжить перенос</h2>
     <label>ID плана из отчёта<input name="plan_id" required></label>
     <button>Открыть журнал</button>
   </form>
  </div>
 </div>`
}
function jiraMapView() {
  const fields = Object.entries(jiraColumns)
    .map(([field, [title]]) => {
      const needed = columnRequired(field)
      return `<label class="mapping-choice"><span>${title}${needed ? ' *' : ''}</span>
    <select data-column="${field}" ${needed ? 'required' : ''}>${opts(named(jira.headers), jira.mapping.columns![field], needed ? 'Выберите колонку' : 'Пропустить')}</select>
   </label>`
    })
    .join('')
  return `<form data-form="jiraMapping">
  <div class="admin-layout equal">
   <div class="admin-card"><h2>Колонки</h2><small>${x(jira.name)} · обязательные поля отмечены *</small>${fields}</div>
   <div class="admin-card"><h2>Значения из Jira</h2>
    <small>Пользователи автоматически не создаются. Нераспознанные строки попадут в отчёт.</small>
    <div id="jiraValues">${mappingValues()}</div>
   </div>
  </div>
  <div class="row right wrap admin-actions">
   <button type="button" class="plain" data-action="jiraReset">Изменить файл</button>
   <button class="primary">Предпросмотр →</button>
  </div>
 </form>`
}
function jiraView() {
  if (!writable()) return '<p>Перенос доступен в активном проекте.</p>'
  const step = jira.report ? (jira.report.done ? 4 : 3) : jira.csv ? 2 : 1
  const progress = ['Файл', 'Сопоставление', 'Проверка', 'Результат']
    .map(
      (text, index) =>
        `<li class="${step > index + 1 ? 'complete' : step === index + 1 ? 'selected' : ''}" ${step === index + 1 ? 'aria-current="step"' : ''}><b>${step > index + 1 ? '✓' : index + 1}</b>${text}</li>`,
    )
    .join('')
  return `<section class="jira-wizard"><ol class="admin-steps">${progress}</ol>
    ${jira.report ? jiraReportView(jira.report) : jira.csv ? jiraMapView() : jiraFileView()}
 </section>`
}
function jiraChange(input: HTMLInputElement) {
  if (input.id === 'jiraFilter') {
    jira.tab = input.value
    jira.offset = 0
    renderApp()
    one('#jiraFilter').focus()
    return
  }
  const { column, map, entry } = input.dataset
  if (column) {
    jira.mapping.columns![column] = input.value || null
    if (Object.values<string>(jiraValues).includes(column)) {
      readChoices(jira)
      one('#jiraValues').innerHTML = mappingValues()
    }
  }
  if (map && entry) {
    const key = map as keyof typeof jiraValues
    const target = (jira.mapping[key] ??= Object.create(null))
    if (input.value) target[entry] = input.value === 'none' ? null : input.value
    else delete target[entry]
  }
}
