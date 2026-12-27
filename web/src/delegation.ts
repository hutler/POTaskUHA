interface Assignment {
  id: string
  goal: string
  owner_id?: string
  created_by: string
  creator: string
  agent_id?: string
  agent_name?: string
  deadline: string
  lease_until?: string
  result?: string
  reason?: string
  status: 'queued' | 'running' | 'submitted' | 'cancelled' | 'expired'
}
interface Proposal {
  id: string
  assignment_id: string
  agent_name: string
  expected_revision: number
  status: 'pending' | 'accepted' | 'rejected' | 'stale'
  hypothesis: string
  missing: string[]
  reason?: string
  action: { kind: string; text: string }
  facts: {
    id: string
    kind: string
    text: string
    excerpt: boolean
    source?: BuildSnapshot | SourceChange | Incident | CIReport
  }[]
  evidence_ids: string[]
}
interface Delegate {
  id: string
  name: string
  scopes: string[]
}
interface AgentWork {
  suggestions: ExtensionSuggestion[]
  jobs: Assignment[]
  proposals: Proposal[]
}
let agentWork: AgentWork
async function getDelegation(t: Task): Promise<AgentWork> {
  if (t.archived) return { jobs: [], proposals: [], suggestions: [] }
  const p = projectBase(),
    query = '?task_id=' + enc(t.id)
  const [jobs, proposals, suggestions] = await Promise.all([
    items<Assignment>(p + '/assignments' + query),
    items<Proposal>(p + '/proposals' + query),
    items<ExtensionSuggestion>(taskPath(t.id) + '/suggestions'),
  ])
  return { jobs, proposals, suggestions }
}
const assignmentStates = {
  queued: 'В очереди',
  running: 'Выполняется',
  submitted: 'Сдано',
  cancelled: 'Отменено',
  expired: 'Истёк срок',
}
const proposalStates = {
  pending: 'На рассмотрении',
  accepted: 'Принято',
  rejected: 'Отклонено',
  stale: 'Устарело',
}
function proposalFact(f: Proposal['facts'][number]) {
  const source = f.source
  const kind = x(factLabel(f.kind))
  if (source && 'ci_run' in source)
    return `<div class="agent-fact"><strong>${kind}</strong> · SHA-256 ${x(source.sha256)}${reportRow(source)}</div>`
  if (source && 'package' in source)
    return `<div class="agent-fact"><strong>${kind}</strong> · ${x(buildLabel(source))}${buildDetails(source)}</div>`
  if (source && 'source' in source) return changeRow(source, false)
  if (source && 'issue_id' in source)
    return `<div class="agent-fact"><strong>${kind}</strong> · ${x(source.title)}${incidentMeta(source)}</div>`
  return `<p class="prose">${kind} · ${x(displayField(f.kind, f.text))}${f.excerpt ? '…' : ''}</p>`
}
function proposalCard(p: Proposal, edit: boolean) {
  const active = p.status === 'pending' && p.expected_revision === detail?.revision
  const decision = active && edit && p.action.kind === 'comment.add'
  return `<article class="proposal">
  <div class="row wrap"><b class="grow">Предложение · ${x(p.agent_name)}</b><span class="pill ${active ? 'in_review' : p.status === 'accepted' ? 'done' : ''}">${x(proposalStates[p.status])}</span></div>
  ${p.hypothesis ? `<h4>Гипотеза</h4><p class="prose">${x(p.hypothesis)}</p>` : ''}
  <h4>Основания · версия ${p.expected_revision}</h4>
  ${p.facts.length ? p.facts.map(proposalFact).join('') : '<small>Материалы недоступны</small>'}
  ${p.missing.length ? `<p>Не хватает · ${p.missing.map((k) => x(factLabel(k))).join(', ')}</p>` : ''}
  <h4>Комментарий к задаче</h4>
  <div class="diff prose">${x(p.agent_name)} · ИИ\n${x(p.action.text)}</div>
  ${p.reason ? `<p>Причина · ${x(p.reason)}</p>` : ''}
  ${
    decision
      ? `<small>После принятия комментарий появится в обсуждении задачи.</small>
    <div class="row wrap right"><button data-action="reject" data-id="${x(p.id)}">Отклонить комментарий</button>
    <button class="primary" data-action="accept" data-id="${x(p.id)}">${icon('qa')}Принять комментарий</button></div>`
      : ''
  }
 </article>`
}
function agentPane(t: Task) {
  const edit = writable() && !t.archived
  const offers = extensionSuggestions(t, agentWork.suggestions)
  if (!edit && !agentWork.jobs.length) return offers
  return (
    offers +
    `<section class="agents">
  <div class="row">${icon('ai')}<b class="grow">ИИ-агенты</b>
  <button class="plain" data-action="reloadAgents" aria-label="Обновить поручения">${icon('refresh')}</button>
  ${edit ? '<button data-action="delegate">Поручить</button>' : ''}</div>
  ${agentWork.jobs
    .map(
      (job) => `<article class="assignment">
   <div class="row wrap"><b class="grow">${x(job.agent_name || 'Свободная очередь')}</b><span class="pill">${x(assignmentStates[job.status])}</span></div>
   <p class="prose">${x(job.goal)}</p>
   ${job.owner_id ? `<small>Владелец агента · ${x(memberMap()[job.owner_id] || 'Вне команды')}</small>` : ''}
   <small>Поручил · ${x(job.creator)} · до ${date(job.deadline)}</small>
   ${job.lease_until && job.status === 'running' ? `<small>Аренда до ${date(job.lease_until)}</small>` : ''}
   ${job.result ? `<p class="prose">Результат · ${x(job.result)}</p>` : ''}
   ${job.reason ? `<p>Причина · ${x(job.reason)}</p>` : ''}
   ${edit && ['queued', 'running'].includes(job.status) && (job.created_by === me!.user_id || canPlan()) ? `<button data-action="cancelJob" data-id="${x(job.id)}">Отменить поручение</button>` : ''}
   ${agentWork.proposals
     .filter((p) => p.assignment_id === job.id)
     .map((p) => proposalCard(p, edit))
     .join('')}
  </article>`,
    )
    .join('')}
 </section>`
  )
}
async function delegateDialog(goal = '') {
  const agents = await items<Delegate>(projectBase() + '/agents')
  const active = agents.filter(
    (a) => a.scopes.includes('assignment.claim') && a.scopes.includes('assignment.submit'),
  )
  modal(
    'Поручить агенту',
    `<form data-form="delegate">
   <label>Цель<textarea name="goal" autofocus required placeholder="Что проверить и какой результат вернуть?">${x(goal)}</textarea></label>
   <label>Исполнитель<select name="agent_id">${opts(Object.fromEntries(active.map((a) => [a.id, a.name])), '', 'Свободная очередь')}</select></label>
   ${active.length ? '' : '<small>Пока нет подключённых агентов. Поручение останется в очереди до подключения исполнителя.</small>'}
   <label>Срок по местному времени<input type="datetime-local" name="deadline"></label>
   <small>По умолчанию срок — сутки. Ответственный за задачу не изменится.</small>
   ${saveButtons('Поручить')}
 </form>`,
  )
}
function denialDialog(action: string, id: string) {
  const cancel = action === 'cancelJob'
  modal(
    cancel ? 'Отменить поручение' : 'Отклонить комментарий',
    `<form data-form="${action}" data-id="${x(id)}">
  <label>Причина<textarea name="reason" autofocus required></textarea></label>${saveButtons('Подтвердить')}</form>`,
  )
}
