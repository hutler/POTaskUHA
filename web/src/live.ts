interface Notifications {
  unread: number
  items: {
    id: string
    task_id: string
    key: string
    title: string
    kind: 'assigned' | 'mentioned'
    username: string
    created_at: string
    read: boolean
  }[]
}
let notifications: Notifications
const retryReadButton = '<button data-action="retryRead">Повторить чтение</button>'
const offlineText = 'Нет связи с сервером. Данные могут быть устаревшими. ' + retryReadButton
let feed: EventSource | null = null
let offline = false
let liveTimer = 0
function stopLive() {
  clearTimeout(liveTimer)
  feed?.close()
  feed = null
  offline = false
}
function disconnected(flag: boolean) {
  offline = flag
  const el = one('#offline')
  if (el && flag !== el.hasChildNodes()) el.innerHTML = flag ? offlineText : ''
}
function startLive() {
  if (!project || feed) return
  const source = new EventSource(apiRoot + projectBase() + '/events')
  feed = source
  const schedule = () => {
    if (source !== feed) return
    clearTimeout(liveTimer)
    liveTimer = window.setTimeout(async () => {
      if (source !== feed) return
      if (busy || dragging) {
        schedule()
        return
      }
      const focused = document.activeElement as HTMLElement
      const previous = focused?.id
      const previousAction = focused?.dataset.action,
        previousId = focused?.dataset.id
      const search = one<HTMLInputElement>('#query')
      const pending = search?.value
      const pos = search?.selectionStart
      try {
        await checkAccess()
        if (source !== feed || busy) return
        // Keep local CSV and package selection intact during unrelated project events.
        if (adminPage() && !detail) {
          disconnected(false)
          return
        }
        const base = projectBase(),
          page = currentPage
        const { plan, inbox, rows: all, people, groups, incidents } = await readProject(base)
        if (source !== feed) return
        if (busy || dragging || page !== currentPage) {
          schedule()
          return
        }
        if (panel.open && detail && one('#delegation')) {
          const task = detail
          const [next, check] = await Promise.all([getDelegation(task), inspectTask(task)])
          if (source !== feed || busy || task !== detail) return
          const area = one('#delegation')
          if (area && JSON.stringify(next) !== JSON.stringify(agentWork)) {
            agentWork = next
            area.innerHTML = agentPane(task)
          }
          if (JSON.stringify(check) !== JSON.stringify(inspection)) {
            inspection = check
            const section = one('#inspection')
            if (section) section.innerHTML = qualityPane(task)
          }
          if (all.find((t) => t.id === task.id)?.revision !== task.revision && one('#updateNotice')) {
            one('#updateNotice').hidden = false
          }
        }
        disconnected(false)
        // A task dialog may have closed while its board pages were loading.
        // Replacing the wizard DOM would discard the operator's selected file.
        if (adminPage()) return
        const updated = all
        if (
          JSON.stringify([planning, notifications, tasks, members, teams, triage]) ===
          JSON.stringify([plan, inbox, updated, people, groups, incidents])
        )
          return
        planning = plan
        notifications = inbox
        tasks = updated
        members = people
        teams = groups
        triage = incidents
        renderApp()
        if (search && pending !== undefined) one<HTMLInputElement>('#query').value = pending
        if (panel.open) return
        if (previous) {
          document.getElementById(previous)?.focus({ preventScroll: true })
          if (previous === 'query') one<HTMLInputElement>('#query').setSelectionRange(pos, pos)
        } else if (previousAction)
          Array.from(app.querySelectorAll<HTMLElement>('[data-action]'))
            .find((el) => el.dataset.action === previousAction && el.dataset.id === previousId)
            ?.focus({ preventScroll: true })
      } catch (e) {
        if (source !== feed) return
        if (e instanceof RequestError && [401, 403, 404].includes(e.status)) {
          clearProject()
          run(reload)
        } else {
          disconnected(true)
          schedule()
        }
      }
    }, 220)
  }
  source.onmessage = schedule
  source.onerror = () => {
    if (source !== feed) return
    disconnected(true)
    if (source.readyState === EventSource.CLOSED) {
      run(checkAccess)
      liveTimer = window.setTimeout(() => {
        if (source === feed) {
          feed = null
          startLive()
        }
      }, 3000)
    }
  }
  source.addEventListener('ready', () => {
    if (source === feed) {
      disconnected(false)
      schedule()
    }
  })
  source.addEventListener('resync_required', () => {
    if (source !== feed) return
    source.close()
    feed = null
    startLive()
  })
  source.addEventListener('access_revoked', () => {
    if (source !== feed) return
    clearProject()
    run(reload)
  })
}
function inboxView() {
  return notifications.items.length
    ? `<section class="list">${notifications.items
        .map(
          (n) =>
            `<div class="item row wrap"><div class="grow">
      <small>${n.read ? '' : '● '}${x(n.username)} · ${n.kind === 'assigned' ? 'Назначение' : 'Упоминание'} · ${date(n.created_at)}</small>
      <a data-action="open" href="${taskUrl(n.key)}" data-id="${x(n.key)}">${x(n.key)} · ${x(n.title)}</a></div>
      ${n.read ? '' : `<button data-action="read" data-id="${x(n.id)}">Прочитано</button>`}
    </div>`,
        )
        .join('')}</section>`
    : '<p class="empty">Уведомлений пока нет</p>'
}
