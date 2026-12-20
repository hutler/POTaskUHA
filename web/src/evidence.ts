interface ChangeSource {
  kind: 'git' | 'lode'
  instance: string
  repository?: string
  oid?: string
  depot?: string
  branch?: string
  revision?: number
  shelf_id?: string
  version?: number
}
interface SourceChange {
  id: string
  role?: 'mentioned' | 'fix' | 'review'
  source: ChangeSource
}
interface BuildSnapshot {
  id: string
  origin: 'smelter' | 'manual'
  instance: string
  project: string
  run_id: string
  attempt_id?: string
  platform: string
  package: { name: string; size?: number; sha256: string }
  sources: ChangeSource[]
  channel_at_selection?: string
  quality: 'confirmed' | 'missing' | 'mismatch' | 'manual'
}
interface Integration {
  instance: string
  kind: string
  status: 'online' | 'retry' | 'unavailable' | 'quarantined' | 'queued'
  last_sync?: string
  quarantined: number
}
interface Evidence {
  changes: SourceChange[]
  packages: BuildSnapshot[]
  connections: Integration[]
  missing: string[]
}
const qualityText = {
  confirmed: 'Состав подтверждён',
  missing: 'Не хватает данных',
  mismatch: 'Состав не совпадает',
  manual: 'Ручной пакет',
}
const sourceStatus = {
  online: 'На связи',
  retry: 'Повторная сверка',
  unavailable: 'Нет связи',
  quarantined: 'Нужен разбор',
  queued: 'В очереди',
}
const sourceNames: Record<string, string> = { git: 'Git', lode: 'Lode', smelter: 'Smelter', shnir: 'Shnir' }
const changeRoles = { fix: 'Исправление', mentioned: 'Упоминание', review: 'На проверке' }
const joined = (values: unknown[]) =>
  values.filter((v) => v !== undefined && v !== null && v !== '').join(' · ')
const isShelf = (source: ChangeSource) => source.shelf_id != null
function sourceLabel(s: ChangeSource) {
  if (s.kind === 'git') return joined([s.repository, s.oid?.slice(0, 12)])
  const change = isShelf(s) ? `Shelf ${s.shelf_id} · версия ${s.version}` : `r${s.revision}`
  return joined([s.instance, s.depot, s.branch, change])
}
function sourceRow(s: ChangeSource) {
  const summary = `<span class="source-type ${s.kind === 'git' ? 'git' : 'lode'}">${x(sourceNames[s.kind])}</span> ${x(sourceLabel(s))}`
  if (s.kind === 'git')
    return `<details class="oid"><summary>${summary}</summary><small>${x(s.instance)} · Полный OID</small><samp>${x(s.oid)}</samp></details>`
  return `<div class="change-line">${summary}</div>`
}
function changeRow(change: SourceChange, edit: boolean) {
  const linked = change.role
  const role = isShelf(change.source) ? 'review' : linked === 'fix' ? 'mentioned' : 'fix'
  const changeable = edit && (!linked || role !== 'review')
  const control = role === 'review' ? 'Связать shelf' : role === 'fix' ? 'Это исправление' : 'Снять отметку'
  return `<div class="build-change" data-change="${x(change.id)}">
   <div class="grow">${sourceRow(change.source)}${linked ? `<small>${changeRoles[linked]}</small>` : ''}</div>
   ${changeable ? `<button data-action="changeRole" data-id="${x(change.id)}" data-role="${role}">${control}</button>` : ''}
 </div>`
}
function buildLabel(b: BuildSnapshot) {
  return joined([b.origin === 'manual' ? 'Вручную' : b.run_id, b.platform, b.package.name])
}
function buildDetails(b: BuildSnapshot) {
  const p = b.package
  return `<details class="snapshot"><summary>Состав и SHA-256</summary>
   ${
     b.origin === 'smelter'
       ? `<small>Smelter · ${x(joined([b.instance, b.project]))}</small>
   <div>Запуск ${x(b.run_id)} · Попытка ${x(b.attempt_id ?? 'неизвестна')}</div>
   ${b.channel_at_selection ? `<small>Канал при фиксации · ${x(b.channel_at_selection)}</small>` : ''}`
       : '<small>Зарегистрирован вручную. Источники не проверены.</small>'
   }
   ${(b.sources || []).map(sourceRow).join('')}
   <small>${x(joined([p.name, p.size != null ? p.size.toLocaleString('ru-RU') + ' байт' : '', 'SHA-256']))}</small>
   <samp>${x(p.sha256 || 'нет данных')}</samp>
 </details>`
}
function qualityBadge(b: BuildSnapshot) {
  return `<span class="proof ${x(b.quality)}">${x(qualityText[b.quality])}</span>`
}
function buildTile(b: BuildSnapshot, choose = false) {
  const ok = canChoose(b)
  return `<article class="build-tile" data-package="${x(b.id)}">
    <div class="row wrap"><strong class="grow">${x(buildLabel(b))}</strong>${qualityBadge(b)}</div>
    ${buildDetails(b)}
    ${choose ? `<button data-action="choose" aria-label="Выбрать для QA · ${x(buildLabel(b))}" data-id="${x(b.id)}" ${ok ? '' : 'disabled'}>Выбрать для QA</button>` : ''}
 </article>`
}
function integrations(list: Integration[]) {
  return `<div class="sources">
  <div class="row wrap"><b class="grow">Сверка источников</b>
  ${writable() && project?.role === 'owner' ? `<button data-action="syncSources">${icon('refresh')}Сверить</button>` : ''}</div>
  ${
    list.length
      ? list
          .map(
            (
              c,
            ) => `<div class="row wrap"><span class="grow">${x(joined([sourceNames[c.kind] || c.kind, c.instance]))}</span>
  <small>${c.last_sync ? date(c.last_sync) : 'Нет даты сверки'}</small>
  <span class="proof ${c.status === 'online' ? 'confirmed' : 'missing'}">${x(sourceStatus[c.status] || c.status)}${c.quarantined ? ' · ' + c.quarantined : ''}</span></div>`,
          )
          .join('')
      : '<small>Источники пока не подключены</small>'
  }
 </div>`
}
const backToTask = () => `<button class="plain" data-action="back">← ${x(detail!.key)}</button>`
async function showEvidence() {
  const t = detail!
  const edit = writable() && t.status !== 'done' && !t.archived
  const [data, available] = await Promise.all([
    request<Evidence>(taskPath(t.id) + '/evidence'),
    edit ? items<SourceChange>(projectBase() + '/changes?task_id=' + enc(t.id)) : Promise.resolve([]),
  ])
  if (detail !== t) return
  const others = available.filter((c) => !data.changes.some((v) => v.id === c.id))
  modal(
    'Исходники и сборки',
    `${backToTask()}
  <h1>${x(t.title)}</h1>
  <section class="trace">
   <h3>Изменения · ${data.changes.length}</h3>
   ${edit && inspection.qa?.candidate_id ? '<p class="warning">При изменении связей пакет для QA нужно будет выбрать заново.</p>' : ''}
   ${data.changes.map((c) => changeRow(c, edit)).join('') || '<small>К задаче пока нет привязанных изменений.</small>'}
   ${others.length ? `<details class="catalog"><summary>Связать изменение · ${others.length}</summary>${others.map((c) => changeRow(c, true)).join('')}</details>` : ''}
   <h3>Пакеты · ${data.packages.length}</h3>
   <small>Сверяется точный состав отмеченных исправлений.</small>
   ${packageList(data.packages)}
   ${data.missing.length ? `<p class="missing-note">Не хватает данных · ${data.missing.map((f) => x(factLabel(f))).join(', ')}</p>` : ''}
   ${integrations(data.connections)}
  </section>`,
    true,
  )
}
function packageList(packages: BuildSnapshot[], choose = false) {
  const sorted = [...packages].sort((a, b) => Number(canChoose(b)) - Number(canChoose(a)))
  return `${packages.length > 8 ? '<input type="search" id="findBuild" placeholder="Поиск по пакету, запуску или хешу" aria-label="Найти сборку">' : ''}
 ${sorted.map((b) => buildTile(b, choose)).join('') || '<p class="placeholder">Нет доступных пакетов</p>'}`
}
async function changeRole(button: HTMLElement) {
  const t = detail!
  await send(
    taskPath(t.id) + '/evidence',
    { change_id: button.dataset.id, role: button.dataset.role },
    t.revision,
  )
  await refreshTask()
  return showEvidence()
}
async function syncSources() {
  await send(projectBase() + '/connections/sync', {})
  notice('Запрошена сверка источников')
  if (panel.open && detail) await showEvidence()
  else await loadProject()
}
function evidenceButton(data: Evidence | null) {
  const count = data?.changes.length || 0
  if (!data) return '<p class="warning">Источники недоступны. Обновите карточку.</p>'
  if (!data.connections.length && !data.packages.length && !count) return ''
  return `<button class="trace-button" data-action="evidence">${icon('branch')}Исходники и сборки <span class="counter">${count}</span><span class="grow"></span>→</button>`
}
