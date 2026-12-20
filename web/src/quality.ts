interface Verdict {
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
}
let inspection: Inspection = { qa: null, evidence: null }
async function inspectTask(t: Task): Promise<Inspection> {
  if (t.archived) return { qa: null, evidence: null }
  const path = taskPath(t.id)
  const [qa, evidence] = await Promise.all([
    optionalRead(request<Quality>(path + '/qa')),
    optionalRead(request<Evidence>(path + '/evidence')),
  ])
  return { qa, evidence }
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
   <strong class="grow">${x(observed(i))}</strong>
   <span class="event-count">Событий <b>${i.count}</b></span>
  </div>
  ${regression(i)}
  <div class="row wrap">${incidentMeta(i)}${i.observed ? buildDetails(i.observed) : ''}</div>
 </article>`
}
function verdictRow(v: Verdict) {
  const passed = v.result === 'passed'
  return `<article class="verdict">
   <div class="row wrap"><span class="proof ${passed ? 'confirmed' : 'mismatch'}">${passed ? 'Пройдено' : 'Не пройдено'}</span>
    <strong>${x(v.reviewer)}</strong><small>${date(v.created_at)}</small></div>
   <p>${x(v.scenario)}</p>
   ${v.comment ? `<p>${passed ? 'Комментарий' : 'Причина'} · ${x(v.comment)}</p>` : ''}
   ${v.candidate ? `<small>${x(buildLabel(v.candidate))}</small>${buildDetails(v.candidate)}` : '<small>Пакет недоступен</small>'}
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
       ? `<div class="row wrap"><strong class="grow">${x(buildLabel(b))}</strong>${qualityBadge(b)}</div>${buildDetails(b)}`
       : `<p>${qa.candidate_id ? 'Пакет недоступен' : 'Пакет не выбран'}</p>`
   }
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
  modal(
    'Вердикт QA',
    `${backToTask()}
  ${buildTile(qa.candidate!)}
  <form data-form="verdict" data-rev="${detail!.revision}">
   <label>Сценарий<textarea name="scenario" required autofocus></textarea></label>
   <label>Результат<select id="qaResult" name="result" required>
    <option value="">Выберите результат</option>
    <option value="passed">Пройдено · завершить задачу</option>
    <option value="failed">Не пройдено · вернуть в работу</option>
   </select></label>
   <label><span id="commentLabel">Комментарий</span><textarea name="comment"></textarea></label>
   ${saveButtons('Сохранить вердикт')}
  </form>`,
    true,
  )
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
