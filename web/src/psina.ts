const psinaMode = document.querySelector<HTMLMetaElement>('meta[name=psina]')?.content
let psinaTimer = 0

async function psinaRequest(path: string) {
  const result = await fetch('/psina/' + path, {
    method: path === 'tasks' ? 'GET' : 'POST',
    headers: { 'X-Potask': '1' },
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(12000),
  })
  if (!result.ok) throw Error('Доступ через PSina не подтверждён')
  return result.json()
}

async function psinaStart() {
  const { url } = await psinaRequest('start')
  if (new URL(url).protocol !== 'https:') throw Error('Некорректный адрес входа')
  location.assign(url)
}

async function psinaEnd(expired = false) {
  ++sessionEpoch
  clearTimeout(psinaTimer)
  clearProject()
  try {
    await psinaRequest('logout')
    sessionChannel.postMessage('changed')
    history.replaceState(null, '', expired ? '/#/denied' : '/')
    location.reload()
  } catch {
    app.innerHTML = '<section class="empty"><h2>Нет связи с трекером</h2><button data-action="psinaEnd">Повторить выход</button></section>'
  }
}

async function psinaTasks() {
  clearTimeout(psinaTimer)
  const epoch = ++sessionEpoch
  try {
    const { items }: { items: Summary[] } = await psinaRequest('tasks')
    if (epoch !== sessionEpoch) return
    if (!one('#psinaList')) {
      clearProject()
      app.innerHTML = `<section class="managed-view">
        <header>${logo}<button data-action="psinaEnd">Выйти</button></header>
        <h1>Задачи команды</h1><p>PSina · Только просмотр</p>
        <ul id="psinaList"></ul></section>`
    }
    one('#psinaList').innerHTML = items.map(t =>
      `<li><strong>${x(t.key)}</strong><span>${x(t.title)}</span><small>${x(statuses[t.status])}</small></li>`
    ).join('') || '<li>В команде пока нет задач.</li>'
    psinaTimer = window.setTimeout(psinaTasks, 5000)
  } catch {
    if (epoch === sessionEpoch) await psinaEnd(true)
  }
}
