const profileNames = {
  standard: 'Обычный баг · ручная проверка',
  logic: 'Логика · автотест',
  animation: 'Анимация · автотест и GPU',
  camera: 'Камера · ручная проверка и GPU',
  graphics: 'Графика · GPU',
  regression: 'Регрессия · повтор исходного сценария',
}
type QAProfile = keyof typeof profileNames
const checkNames = {
  manual: 'Ручная проверка',
  automation: 'Автотест',
  gpu: 'Визуальная проверка на GPU',
  regression: 'Повтор исходного сценария',
}
type CheckKind = keyof typeof checkNames
interface QACheck {
  kind: CheckKind
  profile: QAProfile
  scenario: string
  result: 'passed' | 'failed'
  reviewer: string
  created_at: string
  device?: string
  graphics_api?: string
  expected?: string
  actual?: string
  comment?: string
}
interface Verdict {
  checks: QACheck[]
  id: string
  candidate: BuildSnapshot
  cycle_id: string | number
  candidate_id: string
  scenario: string
  result: 'passed' | 'failed'
  comment?: string
  reviewer: string
  created_at: string
}
interface Quality {
  links?: QALink[]
  profile: QAProfile
  required_checks: CheckKind[]
  checks: QACheck[]
  task_id: string
  revision: number
  required: boolean
  integrated: boolean
  manual_allowed: boolean
  cycle_id?: string | number
  candidate_id?: string
  candidate?: BuildSnapshot
  incidents: Incident[]
  verdicts: Verdict[]
}
interface Inspection {
  qa: Quality | null
  evidence: Evidence | null
  assist?: QAAssistance | null
}
let inspection: Inspection = { qa: null, evidence: null }
async function inspectTask(t: Task): Promise<Inspection> {
  if (t.archived) return { qa: null, evidence: null }
  const path = taskPath(t.id)
  const [qa, evidence, assist] = await Promise.all([
    optionalRead(request<Quality>(path + '/qa')),
    optionalRead(request<Evidence>(path + '/evidence')),
    t.qa_required ? optionalRead(request<QAAssistance>(path + '/qa/assist')) : null,
  ])
  return { qa, evidence, assist }
}
interface QALink {
  kind: 'lode' | 'smelter' | 'shnir'
  label: string
  url: string
  candidate_id?: string
  incident_id?: string
}
function qaLinks(key: 'incident_id' | 'candidate_id', id: string) {
  const links = (inspection.qa?.links || []).filter((link) => {
    if (link[key] !== id || !/^https:\/\//i.test(link.url) || !URL.canParse(link.url)) return false
    const url = new URL(link.url)
    return !url.username && !url.password
  })
  if (!links.length) return ''
  return `<div class="qa-links row wrap">${links
    .map(
      (link) =>
        `<a href="${x(link.url)}" data-source="${x(link.kind)}" target="_blank" rel="noopener noreferrer">${x(link.label)} ↗</a>`,
    )
    .join('')}</div>`
}
function factLabel(code: string) {
  const labels: Record<string, string> = {
    source_unavailable: 'связь с источником',
    status: 'Статус',
    comment: 'Комментарий',
    link: 'Связь',
    build_evidence: 'подтверждение сборки',
    git: 'Git',
    lode: 'Lode',
    smelter: 'Smelter',
    shnir: 'Shnir',
    package: 'Пакет',
    change: 'Изменение',
    verify_in: 'Проверять в',
    observed_in: 'Наблюдалось в',
    duplicate_candidate: 'Возможный дубликат',
    candidate: 'Кандидат',
    incident: 'Падение',
    verdict: 'Вердикт QA',
    ci_report: 'Отчёт CI',
    fix: 'Исправление',
    sources: 'Исходники',
    attempt_id: 'попытка',
    source: 'источник',
    git_oid: 'коммит Git',
    platform: 'платформа',
  }
  return fieldTitles[code] || labels[code] || code
}
function canChoose(b: BuildSnapshot) {
  return b.quality === 'confirmed' || (b.quality === 'manual' && inspection.qa?.manual_allowed === true)
}
function observedRow(i: Incident) {
  return `<article class="qa-origin">
  <div class="row wrap">
   <strong class="grow">Shnir · ${x(i.issue_id)} · ${x(observed(i))}</strong>
   <span class="event-count">Событий <b>${i.count}</b></span>
  </div>
  ${regression(i)}
  ${qaLinks('incident_id', i.id)}
  <div class="row wrap">${incidentMeta(i)}${i.observed ? buildDetails(i.observed) : ''}</div>
 </article>`
}
function proofLine(b: BuildSnapshot) {
  const revisions = b.sources.filter((s) => s.kind === 'lode').map((s) => 'Lode ' + sourceLabel(s))
  const run =
    b.origin === 'smelter' ? 'Smelter ' + b.run_id + ' · попытка ' + (b.attempt_id || '—') : 'Ручной пакет'
  return `<div class="qa-proof">${x(joined([...revisions, run, b.platform]))}
    <div>${x(b.package.name)} · <code title="${x(b.package.sha256)}">${x(b.package.sha256.slice(0, 12))}</code></div></div>`
}
function newerRevision(b: BuildSnapshot) {
  for (const src of b.sources) {
    if (src.kind !== 'lode' || src.revision == null || isShelf(src)) continue
    let latest = src.revision
    for (const { source: other } of inspection.evidence?.changes ?? []) {
      if (
        other.kind === 'lode' &&
        !isShelf(other) &&
        other.instance === src.instance &&
        other.depot === src.depot &&
        other.branch === src.branch &&
        other.revision != null
      )
        latest = Math.max(latest, other.revision)
    }
    if (latest > src.revision)
      return `<p class="warning qa-newer">С задачей связана r${x(latest)}. Результат QA относится к r${x(src.revision)}.</p>`
  }
  return ''
}
function checkRow(kind: CheckKind, c?: QACheck) {
  const state = !c ? 'Ожидается' : c.result === 'passed' ? 'Пройдено' : 'Отказ'
  return `<div class="qa-check">
    <div class="row wrap"><b class="grow">${x(checkNames[kind])}</b>
    <span class="proof ${!c ? 'missing' : c.result === 'passed' ? 'confirmed' : 'mismatch'}">${state}</span></div>
    ${
      c
        ? `<small>${x(joined([c.reviewer, date(c.created_at), c.device, c.graphics_api]))}</small>
    <p class="prose">${x(c.scenario)}</p>
    ${c.expected ? `<p>Ожидалось · ${x(c.expected)}</p><p>Получилось · ${x(c.actual)}</p>` : ''}
    ${c.comment ? `<p>${c.result === 'failed' ? 'Причина' : 'Комментарий'} · ${x(c.comment)}</p>` : ''}`
        : ''
    }
  </div>`
}
function checkSummary(t: Task, qa: Quality) {
  const last = qa.verdicts[0]
  if (t.status === 'done' && !qa.checks.length)
    return last ? `<p>Тип проверки не указан · ${x(last.reviewer)}</p><p>${x(last.scenario)}</p>` : ''
  const rejected = !qa.candidate_id && last?.result === 'failed'
  return `<div class="qa-list">
    ${rejected ? `<b>Последний отказ</b>${verdictRow(last)}` : ''}
    <small>Профиль · ${x(profileNames[qa.profile])}</small>
    ${qa.required_checks
      .map((k) =>
        checkRow(
          k,
          qa.checks.find((c) => c.kind === k),
        ),
      )
      .join('')}
    <small>Проверка задачи не даёт разрешения на выпуск.</small>
  </div>`
}
function verdictRow(v: Verdict) {
  const passed = v.result === 'passed'
  return `<article class="verdict">
   <div class="row wrap"><span class="proof ${passed ? 'confirmed' : 'mismatch'}">${passed ? 'Пройдено' : 'Не пройдено'}</span>
    <strong>${x(v.reviewer)}</strong><small>${date(v.created_at)}</small></div>
   ${
     v.checks?.length
       ? v.checks.map((c) => checkRow(c.kind, c)).join('')
       : `<small>Тип проверки не указан</small><p>${x(v.scenario)}</p>${v.comment ? `<p>${x(v.comment)}</p>` : ''}`
   }
   ${v.candidate ? proofLine(v.candidate) + buildDetails(v.candidate) : '<small>Пакет недоступен</small>'}
   ${v.candidate ? qaLinks('candidate_id', v.candidate_id) : ''}
 </article>`
}
function qualityPane(t: Task) {
  if (t.archived) return ''
  const { qa, evidence } = inspection
  const sources = evidenceButton(evidence)
  if (!qa) return sources + '<p class="warning">Данные проверки недоступны. Обновите карточку.</p>'
  if (!qa.required && !qa.verdicts.length && !qa.incidents.length) return sources
  const b = qa.candidate
  const active = writable() && qa.required && t.status !== 'done' && qa.revision === t.revision
  const ready = !!b && t.status === 'in_review' && qa.cycle_id != null
  const approve = active && ready && project!.role === 'qa'
  return `<section class="quality">
  <div class="row wrap"><b class="grow">${icon('qa')} Проверка QA</b>
  <span class="pill ${x(t.status)}">${x(statuses[t.status])}</span></div>
  ${qa.incidents.length ? `<div class="qa-observed"><small>Наблюдалось в</small>${qa.incidents.map(observedRow).join('')}</div>` : ''}
  <div class="qa-target">
   ${qa.revision !== t.revision ? '<button data-action="back">Данные изменились · Обновить карточку</button>' : ''}
   <small>${t.status === 'done' ? 'Проверено в' : 'Проверять в'}</small>
   ${
     b
       ? `${proofLine(b)}${qaLinks('candidate_id', b.id)}${qualityBadge(b)}${buildDetails(b)}`
       : `<p>${qa.candidate_id ? 'Пакет недоступен' : 'Пакет не выбран'}</p>`
   }
   ${b && t.status === 'done' ? newerRevision(b) : ''}
   ${checkSummary(t, qa)}
   ${active && !qa.manual_allowed && !b ? '<small>Для проверки нужен пакет с подтверждённым составом.</small>' : ''}
   ${active && ready && !approve ? '<small>Вердикт оставляет участник с ролью QA.</small>' : ''}
   ${
     active
       ? `<div class="row wrap">
     <button data-action="pickBuild" class="${ready ? '' : 'primary'}">${ready ? 'Сменить пакет' : 'Выбрать пакет'}</button>
     ${approve ? '<button data-action="verdict" class="primary">Вердикт QA</button>' : ''}
     ${ready ? `<button data-action="steps">${icon('ai')}Шаги с ИИ</button>` : ''}
   </div>`
       : ''
   }
  </div>
  ${qa.required && b ? assistPane(qa, active && ready) : ''}
  ${qa.verdicts.length ? `<details class="verdicts"><summary>История проверок · ${qa.verdicts.length}</summary>${qa.verdicts.map(verdictRow).join('')}</details>` : ''}
 </section>${sources}`
}
function chooseDialog() {
  const { qa, evidence } = inspection
  if (!qa || !evidence) throw new Error('Снимки пакетов недоступны. Обновите карточку.')
  modal(
    'Пакет для QA',
    `${backToTask()}
  <p>${!qa.manual_allowed ? 'Подходит только пакет с подтверждённым составом.' : 'Выберите подтверждённый или ручной пакет.'} После выбора задача перейдёт на проверку.</p>
  ${packageList(evidence.packages, true)}
  <div class="row wrap">
    <button data-action="evidence">Сверить изменения</button>
    ${!qa.manual_allowed ? '' : '<button data-action="manualBuild">Ручной пакет</button>'}
  </div>`,
    true,
  )
}
function manualDialog() {
  modal(
    'Ручной пакет',
    `<form data-form="manualBuild">
   <label>Имя или идентификатор пакета<input name="name" required autofocus></label>
   <label>Платформа<input name="platform" required placeholder="Win64"></label>
   <label>SHA-256<input required name="sha256" minlength="64" maxlength="64" pattern="[0-9a-f]{64}" autocomplete="off"></label>
   <small>64 строчных шестнадцатеричных знака</small>
   <label>Размер в байтах<input name="size" type="number" step="1" min="1"></label>
   <p>Пакет получит отметку «Вручную». После регистрации подтвердите выбор для QA.</p>
   ${saveButtons('Зарегистрировать')}
 </form>`,
  )
}
async function manualBuild(data: Record<string, string>) {
  const pkg = await send<BuildSnapshot>(projectBase() + '/packages', {
    ...data,
    size: data.size ? Number(data.size) : undefined,
  })
  if (!detail) return
  modal('Пакет зарегистрирован', `${backToTask()}${buildTile(pkg, true)}`)
}
function verdictDialog() {
  const qa = inspection.qa!
  const pending = qa.required_checks.filter((k) => !qa.checks.some((c) => c.kind === k))
  const choices = Object.fromEntries(pending.map((k) => [k, checkNames[k]]))
  modal(
    'Вердикт QA',
    `${backToTask()}
  ${buildTile(qa.candidate!)}
  <form data-form="verdict" data-rev="${detail!.revision}">
   <label>Этап проверки<select name="check_kind" required>${opts(choices, pending[0])}</select></label>
   <fieldset id="gpuFields" hidden disabled>
    <legend>Визуальная приёмка</legend>
    <small>Запустите выбранный пакет на GPU. NullRHI не выводит изображение.</small>
    <label>Устройство<input name="device" required placeholder="Например, GeForce RTX 4070"></label>
    <label>Графический API<select name="graphics_api" required>
      <option value="">Выберите API</option>${['D3D11', 'D3D12', 'Vulkan', 'Metal', 'OpenGL', 'OpenGL ES', 'WebGPU'].map((a) => `<option>${a}</option>`).join('')}
    </select></label>
   </fieldset>
   <label>Сценарий и шаги воспроизведения<textarea name="scenario" required autofocus>${x(detail?.steps)}</textarea></label>
   <label>Результат<select id="qaResult" name="result" required>
    <option value="">Выберите результат</option>
    <option value="passed">${pending.length > 1 ? 'Пройдено · продолжить проверку' : 'Пройдено · завершить задачу'}</option>
    <option value="failed">Не пройдено · вернуть в работу</option>
   </select></label>
   <fieldset id="failureFields" hidden disabled>
     <legend>Для разработчика</legend>
     <label>Ожидалось<textarea name="expected" required>${x(detail?.expected)}</textarea></label>
     <label>Получилось<textarea name="actual" required></textarea></label>
   </fieldset>
   <label><span id="commentLabel">Комментарий</span><textarea name="comment"></textarea></label>
   ${saveButtons('Сохранить вердикт')}
  </form>`,
    true,
  )
  configureCheck()
}
function configureCheck() {
  const form = one<HTMLFormElement>('[data-form=verdict]')
  const failed = one<HTMLSelectElement>('#qaResult', form).value === 'failed'
  const kind = one<HTMLSelectElement>('[name=check_kind]', form).value as CheckKind
  const gpu = one<HTMLFieldSetElement>('#gpuFields', form)
  gpu.disabled = gpu.hidden = kind !== 'gpu'
  const failure = one<HTMLFieldSetElement>('#failureFields', form)
  failure.disabled = failure.hidden = !failed
  one<HTMLTextAreaElement>('[name=comment]', form).required = failed
  one('#commentLabel').textContent = failed ? 'Причина отказа' : 'Комментарий'
  one<HTMLTextAreaElement>('[name=scenario]', form).placeholder = {
    automation: 'Название автотеста, режим запуска и результат',
    gpu:
      inspection.qa?.profile === 'camera'
        ? 'Поворот, смена плана и переходы камеры'
        : 'Сцена, движение, переходы и видимые артефакты',
    regression: 'Как повторили исходный сбой и что изменилось',
    manual: 'Опишите действия в порядке выполнения',
  }[kind]
}
async function postQA(action: 'select' | 'verdict', data: Record<string, unknown>, rev: number) {
  const t = detail!
  try {
    await send(taskPath(t.id) + '/qa/' + action, data, rev)
  } catch (error) {
    if (error instanceof RequestError && [409, 412].includes(error.status)) {
      for (const button of panel.querySelectorAll<HTMLButtonElement>('[data-action=choose],button.primary'))
        button.disabled = true
      throw new Error(error.message + ' Вернитесь в карточку и проверьте актуальную версию пакета.')
    }
    throw error
  }
  return refreshTask()
}
function submitVerdict(data: Record<string, string>, form: HTMLFormElement) {
  const qa = inspection.qa!
  return postQA(
    'verdict',
    { ...data, candidate_id: qa.candidate_id, cycle_id: qa.cycle_id },
    Number(form.dataset.rev),
  )
}
