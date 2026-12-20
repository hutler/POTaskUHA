interface ExtensionManifest {
  id: string
  version: string
  mode: 'rule' | 'external'
  on: string
  requires: string[]
  when: { platform: string; task_type: string; provenance: string; priority?: string }
  propose: { kind: string; template: string }
}
interface ExtensionPlan {
  plan_id: string
  sha256: string
  manifest: ExtensionManifest
  template: string
  results: (string | null)[]
  added: string[]
  removed: string[]
  current_version: string | null
}
interface InstalledExtension {
  id: string
  manifest: ExtensionManifest
  sha256: string
  enabled: boolean
  revision: number
  can_rollback: boolean
  previous_version: string | null
  previous_requires: string[]
  template: string
  history: { action: string; version: string; at: string; actor: string }[]
  agents: { agent_id: string; expires: number }[]
}
interface ExtensionSuggestion {
  id: string
  extension: string
  version: string
  mode: string
  text: string
  status: keyof typeof proposalStates
  event_id: string
  candidate_id: string
  sha256: string
  revision: number
  created_at: string
}
let installedExtensions: InstalledExtension[] = []
let extensionPreview: { raw: string; filename: string; plan: ExtensionPlan } | null = null
const extensionRights: Record<string, string> = {
  'task.read': 'Читать задачу',
  'task.priority': 'Читать приоритет задачи',
  'build.summary': 'Читать данные сборки',
  'proposal.create': 'Предлагать комментарии',
}
const extensionOperations: Record<string, string> = {
  install: 'Установка',
  apply: 'Установка',
  update: 'Обновление',
  disable: 'Отключение',
  rollback: 'Откат',
  token: 'Доступ выдан',
  revoke: 'Доступ отозван',
}
function extensionTitle(m: ExtensionManifest, from?: string | null) {
  return `<div class="row"><i class="extension-icon">${icon(m.mode === 'rule' ? 'plugins' : 'branch')}</i>
 <div class="grow"><h2>${x(m.id)}</h2>
  <small>${m.mode === 'rule' ? 'Правило' : 'Внешний процесс'} · ${from ? x(from) + ' → ' : ''}${x(m.version)}</small></div></div>`
}
function extensionWhen(m: ExtensionManifest) {
  const when = m.when
  const labels: Record<string, string> = {
    confirmed: 'Подтверждённая сборка',
    win64: 'Win64',
    ...types,
    ...priorities,
  }
  return `<div class="chips"><span class="pill">${icon('package')}Выбор сборки</span>
 ${[when.platform, when.task_type, when.provenance, when.priority]
   .filter((v): v is string => !!v)
   .map((v) => `<span class="pill">${x(labels[v] || v)}</span>`)
   .join('')}</div>`
}
function extensionScopes(m: ExtensionManifest, plan?: Pick<ExtensionPlan, 'added' | 'removed'>) {
  return [...m.requires, ...(plan?.removed || [])]
    .map((id) => {
      const add = plan?.added.includes(id),
        remove = plan?.removed.includes(id)
      return `<div class="row scope">
 <div class="grow"><b>${x(extensionRights[id] || 'Доступ')}</b><small>${x(id)}</small></div>
 ${add ? '<span class="proof confirmed">+ Добавить</span>' : remove ? '<span class="proof mismatch">− Убрать</span>' : ''}
 </div>`
    })
    .join('')
}
function extensionCard(ext: InstalledExtension) {
  const m = ext.manifest
  const btn = (action: string, title: string, id = ext.id) =>
    writable() ? `<button data-action="${action}" data-id="${x(id)}">${title}</button>` : ''
  return `<section class="admin-card extension-card">
 <div class="row wrap"><div class="grow">${extensionTitle(m)}</div>
 <span class="proof ${ext.enabled ? 'confirmed' : ''}">${ext.enabled ? 'Активно' : 'Отключено'}</span></div>
 ${extensionWhen(m)}
 <details><summary>Права и история · ${ext.history.length}</summary>
 ${extensionScopes(m)}
 <p class="diff prose">${x(ext.template)}</p><p>SHA-256 <samp>${x(ext.sha256)}</samp></p>
 ${ext.history.map((h) => `<p>${x(extensionOperations[h.action] || h.action)} · ${x(h.version)}<small>${x(h.actor)} · ${date(h.at)}</small></p>`).join('')}
 </details>
 ${ext.agents.map((a) => `<div class="row scope"><div class="grow"><small>Доступ до ${date(new Date(a.expires * 1000).toISOString())}</small><samp>${x(a.agent_id)}</samp></div>${btn('extRevoke', 'Отозвать', a.agent_id)}</div>`).join('')}
 <div class="row wrap right">
 ${ext.enabled && m.mode === 'external' ? btn('extToken', 'Выдать токен') : ''}
 ${ext.can_rollback ? btn('extRollback', 'Вернуть ' + x(ext.previous_version)) : ''}
 ${ext.enabled ? btn('extDisable', 'Отключить') : ''}
 </div></section>`
}
function previewView(preview: NonNullable<typeof extensionPreview>) {
  const { plan, filename } = preview,
    m = plan.manifest
  return `<div class="admin-layout">
 <section class="admin-card extension-card">
 <div class="row wrap"><div class="grow">${extensionTitle(m, plan.current_version)}</div><span class="proof confirmed">${icon('qa')}Проверено</span></div>
 <h3>Когда предложить</h3>${extensionWhen(m)}
 <h3>Шаблон комментария</h3>
 <div class="diff prose">${x(plan.template)}</div>
 <small>Комментарий появится в задаче только после принятия человеком.</small>
 <details><summary>Примеры в пакете · пройдено ${plan.results.length}</summary>
 ${plan.results.map((result, index) => `<p class="prose">${index + 1}. ${x(result ?? 'Нет предложения')}</p>`).join('')}</details>
 <h3>Источник · ${x(filename)}</h3>
 <small>SHA-256 пакета расширения</small><samp>${x(plan.sha256)}</samp>
 </section>
 <div><form data-form="extApply" class="admin-card">
  <h2>Права в проекте</h2>
  <div>${extensionScopes(m, plan)}</div>
  ${m.mode === 'external' ? '<p class="warning">Внешний процесс запускается отдельно и получает токен с ограниченным сроком действия.</p>' : ''}
  ${plan.current_version && plan.added.length ? '<label class="row warning"><input type="checkbox" required name="elevate">Разрешить расширение прав</label>' : ''}
  <label class="row"><input type="checkbox" required name="grants">Подтверждаю права в проекте «${x(project!.name)}»</label>
  <div class="row right wrap"><button type="button" class="plain" data-action="extReset">Отмена</button>
    <button class="accent">${plan.current_version ? 'Обновить' : 'Установить'}</button></div>
 </form></div></div>`
}
function extensionView() {
  if (extensionPreview && writable()) return previewView(extensionPreview)
  return `<div class="admin-layout">
 <div><div class="row admin-subtitle"><h2 class="grow">Установленные · ${installedExtensions.length}</h2>
 <button class="plain" aria-label="Обновить список" data-action="extRefresh">${icon('refresh')}</button></div>
 ${installedExtensions.map(extensionCard).join('') || '<section class="admin-card placeholder">Здесь появятся правила и внешние процессы проекта.</section>'}</div>
 <div>${
   writable()
     ? `<form class="admin-card" data-form="extPlan">
 <h2>Установка и обновление</h2>
 <label>Пакет расширения<input name="file" type="file" required accept=".json,application/json"></label>
 <small>JSON · до 64 КиБ · UTF-8</small>
 <button class="primary">Проверить пакет →</button></form>`
     : ''
 }
 <section class="admin-card"><h2>Как это работает</h2>
 <p>При выборе сборки правило может предложить комментарий в карточке. Решение принимает участник команды.</p>
 <small>Внешний процесс запускается отдельно. Токен выдаётся после установки.</small></section></div></div>`
}
function extensionSuggestions(t: Task, suggestions: ExtensionSuggestion[]) {
  if (!suggestions.length) return ''
  return `<section class="agents"><div class="row">${icon('plugins')}<b>Расширения</b></div>
 ${suggestions
   .map((s) => {
     const status = s.status === 'pending' && s.revision !== t.revision ? 'stale' : s.status
     return `<article class="proposal suggestion">
 <div class="row wrap"><b class="grow">${x(s.extension)} · ${x(s.version)}</b>
 <span class="pill ${status === 'pending' ? 'in_review' : status === 'accepted' ? 'done' : ''}">${x(proposalStates[status])}</span></div>
 <small>${s.mode === 'rule' ? 'Правило' : 'Внешний процесс'} · ${date(s.created_at)} · версия задачи ${s.revision}</small>
 <h4>Комментарий к задаче</h4>
 <div class="diff prose">${x(s.text)}</div>
 <details><summary>Основание</summary><p>Событие · ${x(s.event_id)}</p><p>Пакет · ${x(s.candidate_id)}</p>
 SHA-256 сборки <samp>${x(s.sha256)}</samp></details>
 ${
   writable() && !t.archived && status === 'pending'
     ? `<div class="row right"><button data-action="extReject" data-id="${x(s.id)}">Отклонить</button>
 <button class="primary" data-action="extAccept" data-id="${x(s.id)}">${icon('qa')}Принять</button></div>`
     : ''
 }</article>`
   })
   .join('')}</section>`
}
function extraRights(ext: InstalledExtension) {
  return ext.previous_requires.filter((id) => !ext.manifest.requires.includes(id))
}
function rollbackRights(ext: InstalledExtension) {
  const added = extraRights(ext)
  const removed = ext.manifest.requires.filter((id) => !ext.previous_requires.includes(id))
  return `<div>${extensionScopes({ ...ext.manifest, requires: ext.previous_requires }, { added, removed })}</div>
 ${added.length ? '<label class="row warning"><input type="checkbox" required name="elevate">Разрешить расширение прав при откате</label>' : ''}`
}
async function extensionAction(action: string, id: string) {
  if (action === 'extAccept' || action === 'extReject') {
    const suggestion = agentWork.suggestions.find((s) => s.id === id)
    if (
      !writable() ||
      !detail ||
      detail.archived ||
      !suggestion ||
      suggestion.status !== 'pending' ||
      suggestion.revision !== detail.revision
    )
      return
    await send(
      projectBase() + '/suggestions/' + enc(id) + '/decision',
      { decision: action === 'extAccept' ? 'accept' : 'reject' },
      suggestion.revision,
    )
    return refreshTask()
  }
  if (action === 'extRefresh') return loadProject()
  ownerWrite()
  if (action === 'extReset') {
    extensionPreview = null
    adminRefresh()
    return
  }
  const ext = installedExtensions.find((e) => e.id === id || e.agents.some((a) => a.agent_id === id))
  if (!ext) return
  const token = action === 'extToken'
  const choices: Record<string, [string, string]> = {
    extToken: ['Выдать токен', 'Токен будет показан один раз.'],
    extDisable: ['Отключить', 'Новые предложения больше не будут поступать. История сохранится.'],
    extRollback: ['Вернуть ' + x(ext.previous_version), 'Будет восстановлена предыдущая версия расширения.'],
    extRevoke: ['Отозвать доступ', 'Процесс с этим токеном потеряет доступ к проекту.'],
  }
  const [label, info] = choices[action]
  modal(
    label,
    `<form data-form="${action}" data-id="${x(id)}">${extensionTitle(ext.manifest)}
   <p>${info}</p>
   ${action === 'extRollback' ? rollbackRights(ext) : ''}
   ${token ? '<label>Срок действия<select name="ttl"><option value="3600">1 час</option><option value="900">15 минут</option></select></label>' : ''}
   ${action === 'extRevoke' ? `<samp>${x(id)}</samp>` : ''}${saveButtons(label)}</form>`,
  )
}
async function extensionSubmit(form: HTMLFormElement) {
  ownerWrite()
  const action = form.dataset.form,
    base = projectBase() + '/extensions/',
    stamp = sessionEpoch
  if (action === 'extPlan') {
    const file = new FormData(form).get('file') as File,
      raw = await utfFile(file, 64 * 1024)
    if (stamp !== sessionEpoch) return
    const plan = await send<ExtensionPlan>(base + 'plan', { package_json: raw })
    if (stamp !== sessionEpoch) return
    extensionPreview = { plan, raw, filename: file.name }
    adminRefresh()
    return
  }
  const id = form.dataset.id!
  if (action === 'extApply') {
    if (!extensionPreview || !val(form, 'grants')) return
    const { plan, raw } = extensionPreview
    if (plan.current_version && plan.added.length && !val(form, 'elevate')) return
    await send(base + enc(plan.plan_id) + '/apply', {
      package_json: raw,
      sha256: plan.sha256,
      grants: plan.manifest.requires,
    })
    extensionPreview = null
  } else if (action === 'extRevoke') {
    await removeItem(projectBase() + '/agents/' + enc(id))
  } else {
    const ext = installedExtensions.find((e) => e.id === id)
    if (!ext) return
    if (action === 'extToken') {
      const result = await send<{ agent_id: string; token: string }>(
        base + enc(id) + '/token',
        { ttl_seconds: Number(val(form, 'ttl')) },
        ext.revision,
      )
      if (stamp !== sessionEpoch || !form.isConnected) return
      modal(
        'Токен внешнего процесса',
        `<p>Сохраните токен в отдельный файл с доступом только для владельца. После закрытия окна увидеть его снова нельзя.</p>
     <label>Токен<textarea id="extSecret" readonly autocomplete="off">${x(result.token)}</textarea></label>
     <p>ID агента · ${x(result.agent_id)}</p>
     <button type="button" class="primary" data-action="close">Закрыть</button>`,
      )
      one<HTMLTextAreaElement>('#extSecret').select()
      return loadProject()
    }
    if (action === 'extRollback') {
      if (extraRights(ext).length && !val(form, 'elevate')) return
      await send(base + enc(id) + '/rollback', { grants: ext.previous_requires }, ext.revision)
    } else if (action === 'extDisable') await send(base + enc(id) + '/disable', {}, ext.revision)
  }
  if (stamp !== sessionEpoch) return
  exitPanel()
  await loadProject()
}
