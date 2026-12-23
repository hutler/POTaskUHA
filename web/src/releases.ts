interface ReleaseBlocker extends Summary {
  assignee: string | null
  missing_checks: CheckKind[]
  reason: string
}
interface ReleasePlatform {
  platform: string
  version: string
  candidate: BuildSnapshot | null
  accepted_at: string | null
  ready: boolean
  approval: { id: string; approver: string; created_at: string } | null
  blocker_count: number
  blockers: ReleaseBlocker[]
  total: number
}
interface ReleaseOverview {
  revision: number
  can_approve: boolean
  platforms: ReleasePlatform[]
}
function releaseBlocker(b: ReleaseBlocker) {
  const checks = b.missing_checks.map((k) => checkNames[k]).join(', ')
  return `<div class="release-blocker">
    <div class="row wrap"><b class="grow">${taskTag(b)}</b>${handle(b.assignee || undefined)}</div>
    <small>${x(joined([statuses[b.status], b.reason]))}</small>
    ${checks ? `<small>Осталось проверить · ${x(checks)}</small>` : ''}
  </div>`
}
function releaseCard(p: ReleasePlatform, index: number, canApprove: boolean) {
  const { candidate, approval, blockers } = p
  const badge = approval
    ? '<span class="proof confirmed">Выпуск разрешён</span>'
    : p.ready
      ? '<span class="proof">Ожидает решения</span>'
      : '<span class="proof missing">Выпуск заблокирован</span>'
  return `<article class="release-card" data-platform="${x(p.platform)}" data-version="${x(p.version)}">
    <div class="row wrap">
      <div class="grow"><small>${x(p.version || 'Без версии')} · Задач ${p.total}</small>
        <h3>${x(p.platform || 'Платформа не указана')}</h3></div>${badge}
    </div>
    <div class="release-build">
      ${
        candidate
          ? `<small>Принято QA ${p.accepted_at ? '· ' + date(p.accepted_at) : ''}</small>
            ${proofLine(candidate)}${buildDetails(candidate)}`
          : '<small>Нет принятой сборки</small>'
      }
    </div>
    ${
      approval
        ? `<div class="release-approved">${icon('qa')} Решение · ${x(approval.approver)} · ${date(approval.created_at)}</div>`
        : p.ready && candidate && canApprove
          ? `<button class="primary" data-action="approveRelease" data-id="${index}">Разрешить выпуск</button>`
          : ''
    }
    ${
      blockers.length
        ? `<details class="release-blockers" open>
          <summary>Блокирующие задачи · ${p.blocker_count}</summary>
          ${p.blocker_count > blockers.length ? '<small>Показаны первые 100. Решение учитывает все задачи.</small>' : ''}
          ${blockers.slice(0, 3).map(releaseBlocker).join('')}
          ${blockers.length > 3 ? `<details><summary>Ещё ${blockers.length - 3}</summary>${blockers.slice(3).map(releaseBlocker).join('')}</details>` : ''}
        </details>`
        : ''
    }
  </article>`
}
function releaseOverview(data: ReleaseOverview | null) {
  if (!data) return '<p class="warning">Обзор выпуска недоступен. Обновите страницу для повторной проверки.</p>'
  if (!data.platforms.length) return ''
  return `<section class="release-overview">
    <h2>Готовность к выпуску</h2>
    <small>Последняя принятая сборка для каждой платформы. Разрешение на выпуск фиксируется отдельно.</small>
    <div class="release-grid">${data.platforms.map((p, i) => releaseCard(p, i, data.can_approve && canPlan())).join('')}</div>
  </section>`
}
function releaseDialog(index: string) {
  const data = planning.releases
  const p = data?.platforms[Number(index)]
  if (!data?.can_approve || !p?.ready || !p.candidate || p.approval || !canPlan()) return
  modal(
    'Разрешить выпуск?',
    `<p>${x(p.version || 'Без версии')} · ${x(p.platform)} · Задач ${p.total}</p>
    ${proofLine(p.candidate)}
    <div class="snapshot"><samp>${x(p.candidate.package.sha256)}</samp></div>
    <p>Решение будет записано от вашего имени для этого пакета. Публикация сборки не запускается.</p>
    <form data-form="approveRelease" data-id="${x(index)}" data-rev="${data.revision}"
      data-version="${x(p.version)}" data-platform="${x(p.platform)}" data-candidate="${x(p.candidate.id)}">
      ${saveButtons('Разрешить выпуск')}
    </form>`,
  )
}
async function approveRelease(form: HTMLFormElement) {
  const data = planning.releases
  const p = data?.platforms[Number(form.dataset.id)]
  const rev = Number(form.dataset.rev)
  // Live updates may have replaced the overview while the confirmation was open.
  if (
    !data?.can_approve ||
    data.revision !== rev ||
    !p?.ready ||
    p.approval ||
    p.version !== form.dataset.version ||
    p.platform !== form.dataset.platform ||
    !p.candidate ||
    p.candidate.id !== form.dataset.candidate
  )
    throw new Error('Состав выпуска изменился. Закройте окно и проверьте сводку заново.')
  await send(
    projectBase() + '/releases/approve',
    { version: p.version, platform: p.platform, candidate_id: p.candidate.id },
    rev,
  )
  exitPanel()
  await refreshBoard()
  notice('Разрешение на выпуск сохранено')
}
