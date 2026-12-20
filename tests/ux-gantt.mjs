// A11. A fresh TLS authority, two users and two isolated Chrome contexts.
import { createRequire } from 'node:module'
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join, basename } from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'
const { chromium } = createRequire(new URL('../web/package.json', import.meta.url))('playwright-core')
const src = resolve(process.argv[2] || 'target/debug/potask' + (process.platform === 'win32' ? '.exe' : ''))
const tmp = mkdtempSync(join(tmpdir(), 'potask-gantt-'))
const bin = join(tmp, basename(src)),
  root = join(tmp, 'data')
const password = randomUUID()
const errors = []
let browser, server, p
async function click(selector, page = p) {
  await page.waitForSelector('#app:not([aria-busy])', { state: 'attached' })
  await page.locator(selector).first().click()
}
async function overflow() {
  const width = await p.evaluate(() =>
    Math.max(document.documentElement.scrollWidth, document.querySelector('dialog[open]')?.scrollWidth || 0))
  assert(width <= p.viewportSize().width, 'Unexpected horizontal scroll')
}
async function screenshot(name) {
  if (process.env.UX_SCREENSHOTS)
    await p.screenshot({ path: join(process.env.UX_SCREENSHOTS, name + '.png') })
}
try {
  copyFileSync(src, bin)
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const host = '127.0.0.1:' + probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  const url = 'https://' + host
  const args = ['--data-dir', root, '--listen', host]
  execFileSync(bin, [...args, 'init'])
  const code = readFileSync(join(root, 'activation.txt'), 'utf8').trim()
  server = spawn(bin, [...args, 'serve'], { stdio: 'ignore', windowsHide: true })
  browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome' })
  console.log('Chrome', browser.version())
  async function context() {
    const ctx = await browser.newContext({
      ignoreHTTPSErrors: true,
      timezoneId: 'UTC',
      viewport: { width: 1440, height: 940 },
    })
    ctx.setDefaultTimeout(9000)
    ctx.on('page', (page) => page.on('pageerror', (e) => errors.push(e.message)))
    // Freeze only the calendar in Chrome. Timers, TLS and the server use real time.
    await ctx.clock.setFixedTime(new Date('2028-02-26T12:00:00Z'))
    return ctx
  }
  const ctx = await context()
  p = await ctx.newPage()
  for (let n = 0; ; n++) {
    try {
      await p.goto(url)
      break
    } catch (e) {
      if (n === 10 || server.exitCode !== null || !e.message.includes('ERR_CONNECTION_REFUSED')) throw e
      await sleep(125)
    }
  }
  await p.waitForSelector('#auth')
  async function api(path, data, options = {}) {
    const { rev, token, method = data ? 'POST' : 'GET', expected, client = ctx } = options
    const headers = { 'X-Potask': '1', Origin: url, 'Idempotency-Key': randomUUID() }
    if (rev) headers['If-Match'] = '"' + rev + '"'
    if (token) {
      headers.Authorization = 'Bearer ' + token
      headers.Cookie = ''
    }
    const response = await client.request.fetch(url + '/api/v1' + path, { method, headers, data })
    const payload = await response.json()
    if (expected) {
      assert.equal(response.status(), expected)
      return payload.error
    }
    assert(response.ok(), method + ' ' + path + ' ' + response.status() + ' ' + JSON.stringify(payload.error))
    return payload.data
  }
  const owner = await api('/auth/activate', { code, username: 'Марина', password })
  const project = await api('/projects', { key: 'TIDE', name: 'Tide' })
  const base = '/projects/' + project.id
  const path = (task) => base + '/tasks/' + task.id
  const board = (filter, token) => api(base + '/board?filter_id=' + filter.id, undefined, { token })
  const teams = []
  for (const name of ['Острова', 'Геймплей']) teams.push(await api(base + '/teams', { name }))
  const staff = [owner]
  for (const username of ['Кирилл', 'Вера', 'Игорь', 'Саша'])
    staff.push(await api(base + '/members', { username, role: 'member', team_id: teams[staff.length % 2].id }))
  const viewer = await api(base + '/members', { username: 'Роман', role: 'viewer' })
  const worker = await api(base + '/agents', { name: 'Календарь', scopes: ['board.get'] })
  const sprint = await api(base + '/sprints', { name: 'Свет маяка', team_id: teams[0].id })
  const tasks = []
  function iso(delta) {
    return new Date(Date.UTC(2028, 1, 26 + delta)).toISOString().slice(0, 10)
  }
  async function add(title, team, who, start, end, status, parent, type = 'task') {
    let t = await api(base + '/tasks', {
      title, type,
      team_id: teams[team].id,
      ...(parent ? { parent_id: parent.id } : {}),
      assignee_id: staff[who].user_id,
      ...(start === null ? {} : { start_date: iso(start) }),
      ...(end === null ? {} : { due_date: iso(end) }),
      version: '0.8',
    })
    if (status) t = await api(path(t) + '/transitions', { status }, { rev: t.revision })
    tasks.push(t)
    return t
  }
  const light = await add('Маяк на мысе', 0, 0, -6, 8, 'in_progress', null, 'epic')
  const cliffs = await add('Собрать скалы у причала', 0, 2, -6, -4, 'done', light)
  const blocker = await add('Свет в тумане', 0, 2, -3, 1, 'in_progress', light)
  const overlap = await add('Настроить блики на воде', 0, 4, 1, 5, null, light)
  const moving = await add('Шум прибоя', 0, 4, -1, 1, 'in_progress', light)
  const leap = await add('Проверить ночную сцену', 0, 0, 3, 3, null, light)
  const ship = await add('Парусная лодка', 1, 1, -3, 10, 'in_progress', null, 'epic')
  const waves = await add('Физика волн', 1, 3, -3, 0, 'in_review', ship)
  const sail = await add('Качка под парусом', 1, 1, 2, 6, null, ship)
  const due = await add('Забег на время', 1, 3, null, 8, null, ship)
  const begin = await add('Звук ветра', 1, 0, 5, null, null, ship)
  const blank = await add('Окраска корпуса', 1, 1, null, null, null, ship)
  for (const [source, target] of [[cliffs, blocker], [blocker, overlap], [waves, sail]])
    await api(path(source) + '/links', { kind: 'blocks', target_id: target.id })
  for (const t of [blocker, overlap, moving, leap]) {
    const { revision } = await api(base + '/board')
    await api(path(t) + '/move', { sprint_id: sprint.id }, { rev: revision })
  }
  const shared = await api(base + '/filters', { name: 'Демо 0.8', query: { version: '0.8' }, shared: true })
  const personal = await api(base + '/filters', {
    name: 'Задачи Саши',
    query: { assignee: staff[4].user_id, sprint: sprint.id },
  })
  const extra = []
  for (let i = 0; i < 94; i++) {
    extra.push(await api(base + '/tasks', {
      title: 'Проверить проход к бухте · сектор ' + (i + 1),
      team_id: teams[i % 2].id,
      start_date: iso(2), due_date: iso(7),
    }))
  }
  const broader = await api(base + '/board?limit=100')
  assert(broader.next_cursor)
  assert.equal(broader.total, 106)
  const reference = await board(shared)
  const readOnly = await board(shared, worker.token)
  // The agent has no preview permission. Compare only information needed by the chart.
  const schedule = (items) => items.map(({ key, start_date, due_date, blocked_by_ids, parent_id, status }) =>
    ({ key, start_date, due_date, blocked_by_ids, parent_id, status }))
  assert.deepEqual(schedule(readOnly.items), schedule(reference.items))
  assert.deepEqual(reference.items.find((t) => t.id === overlap.id).blocked_by_ids, [blocker.id])
  const action = (name) => '[data-action="' + name + '"]'
  const act = (name, page = p) => click(action(name), page)
  const row = (t) => '.gantt-row[data-task="' + t.id + '"]'
  const bar = (t) => row(t) + ' .gantt-bar'
  const idle = (page = p) => page.waitForSelector('#app:not([aria-busy])', { state: 'attached' })
  const selector = (gantt) => gantt ? '.gantt-row' : '.ticket'
  async function compare(expected, gantt, page = p) {
    await idle(page)
    const container = selector(gantt)
    await page.waitForFunction(([s, count]) => document.querySelectorAll(s).length === count,
      [container, expected.length])
    const keys = await page.locator(container + ' a[data-action=open]').evaluateAll(
      (links) => links.map((a) => a.dataset.id).sort(),
    )
    assert.deepEqual(keys, expected.map((t) => t.key).sort())
  }
  async function choose(filter, page = p) {
    await idle(page)
    await page.selectOption('#saved', filter.id)
    await idle(page)
  }
  await p.reload()
  await compare(broader.items, false)
  await act('gantt')
  await compare(broader.items, true)
  await act('more')
  await compare([...tasks, ...extra], true)
  await act('columns')
  await compare([...tasks, ...extra], false)
  await choose(personal)
  const subset = (await board(personal)).items
  assert.equal(subset.length, 2)
  await compare(subset, false)
  await act('gantt')
  await compare(subset, true)
  assert.equal(await p.inputValue('#sprint'), sprint.id)
  assert.equal(await p.inputValue('#saved'), personal.id)
  assert.equal(await p.locator('.gantt-link').count(), 0)
  assert(!(await p.locator('.gantt-scroll').innerText()).includes(blocker.title))
  await act('columns')
  await choose(shared)
  await compare(reference.items, false)
  await act('gantt')
  await compare(reference.items, true)
  assert.equal(await p.inputValue('#saved'), shared.id)
  console.log('A11: 106 tasks, two pages, owner and agent, personal and project filters OK')
  const track = p.locator('.gantt-scroll')
  const dateLabel = (t, page = p) => page.locator(row(t) + ' .gantt-dates').innerText()
  const dayWidth = async () => (await p.locator('.gantt-day').first().boundingBox()).width
  const days = async (t) => (await p.locator(bar(t)).boundingBox()).width / await dayWidth()
  assert.equal(await days(leap), 1)
  assert.equal(await days(overlap), 5)
  assert.equal(await p.locator(row(due) + ' .gantt-marker').count(), 1)
  assert.equal(await p.locator(row(begin) + ' .gantt-marker').count(), 1)
  assert.match(await dateLabel(due), /^До /)
  assert.match(await dateLabel(begin), /^С /)
  assert.match(await p.locator('.gantt-group').last().innerText(), /Без дат/)
  await p.waitForSelector(row(blank) + ' .gantt-undated')
  assert.equal(await p.locator('.gantt-link').count(), 3)
  assert.equal(await p.locator('.gantt-link.risk').count(), 1)
  assert.match(await p.locator(row(overlap) + ' .gantt-conflict').innerText(), /Пересечение.*TIDE-3/)
  await p.mouse.move(1, 1)
  await screenshot('M11-gantt')

  const viewerCtx = await context()
  await api('/auth/activate', { code: viewer.code, username: 'Роман', password }, { client: viewerCtx })
  const peer = await viewerCtx.newPage()
  await peer.goto(url)
  await choose(shared, peer)
  await act('gantt', peer)
  await compare(reference.items, true, peer)
  assert.equal(await peer.locator('#saved option[value="' + personal.id + '"]').count(), 0)
  assert.equal(await peer.locator(action('dates')).count(), 0)
  assert.equal(await peer.locator('.gantt-start, .gantt-end').count(), 0)
  const privateProject = await api('/projects', { key: 'PRIVATE', name: 'Скрытый проект' })
  await api('/projects/' + privateProject.id + '/board', undefined, { expected: 404, client: viewerCtx })
  await p.bringToFront()

  const current = () => api(path(moving))
  const history = async () =>
    (await api(path(moving) + '/history')).items.filter((h) => h.action === 'task.update')
  const before = (await history()).length
  let changes = 0
  let first = -1, last = 1
  const form = '[data-form=dates]'
  const submit = form + ' .primary'
  const field = (name) => p.locator(form + ' [name=' + name + ']')
  const patched = () => p.waitForResponse((response) =>
    response.request().method() === 'PATCH' && response.url().endsWith(path(moving)))
  async function update(operation, start, end) {
    const prev = await current()
    const changed = patched()
    await operation()
    const response = await changed
    assert(response.ok(), 'Date change rejected with ' + response.status())
    await idle()
    const next = await current()
    assert.equal(next.revision, prev.revision + 1)
    assert.equal(next.start_date, iso(start))
    assert.equal(next.due_date, iso(end))
    assert.equal(next.status, prev.status)
    assert.equal(await days(moving), end - start + 1)
    const expected = await dateLabel(moving)
    await peer.waitForFunction(([selector, label]) => document.querySelector(selector)?.innerText === label,
      [row(moving) + ' .gantt-dates', expected])
    first = start
    last = end
    changes++
  }
  async function drag(selector, delta) {
    const pixels = await dayWidth()
    const handle = p.locator(selector)
    await handle.evaluate((element) => {
      element.scrollIntoView({ block: 'center', inline: 'nearest' })
      const grid = element.closest('.gantt-scroll')
      const track = element.closest('.gantt-track')
      const box = element.getBoundingClientRect()
      const visible = grid.clientWidth - element.closest('.gantt-row').querySelector('.gantt-left').clientWidth
      grid.scrollLeft = box.x - track.getBoundingClientRect().x + box.width / 2 - visible / 2
    })
    const box = await handle.boundingBox()
    const x = box.x + box.width / 2, y = box.y + box.height / 2
    await p.mouse.move(x, y)
    await p.mouse.down()
    await p.mouse.move(x + delta * pixels, y, { steps: 10 })
    await p.mouse.up()
  }
  async function edit() {
    await p.locator(bar(moving)).press('Enter')
    assert.equal(await field('start_date').inputValue(), iso(first))
    assert.equal(await field('due_date').inputValue(), iso(last))
    await overflow()
  }

  for (const [width, height] of [[1440, 940], [390, 844]]) {
    await p.setViewportSize({ width, height })
    const clock = performance.now()
    const pixels = await dayWidth()
    await act('week')
    assert.equal(await track.getAttribute('data-scale'), 'week')
    assert((await dayWidth()) / 7 < pixels)
    await act('next')
    assert.equal(await p.locator('.gantt-today').count(), 0)
    await act('day')
    await act('today')
    await p.waitForSelector('.gantt-today[data-date="2028-02-26"]')
    await overflow()
    const link = p.locator(row(moving) + ' a[data-action=open]')
    await link.evaluate((a) => a.scrollIntoView({ block: 'center' }))
    const position = () => track.evaluate((el) => [el.scrollLeft, el.scrollTop, el.dataset.anchor])
    await track.evaluate((el) => { el.scrollLeft = 47 })
    const retained = await position()
    await link.click()
    await p.waitForSelector('dialog h1:has-text("Шум прибоя")')
    await overflow()
    await p.keyboard.press('Escape')
    await p.waitForSelector('dialog[open]', { state: 'hidden' })
    assert.deepEqual(await position(), retained)
    await act('today')
    await update(() => drag(bar(moving), 1), first + 1, last + 1)
    await edit()
    await p.locator(action('earlier')).press('Enter')
    assert.equal(await field('start_date').inputValue(), iso(first - 1))
    assert.equal(await field('due_date').inputValue(), iso(last - 1))
    await update(() => p.locator(submit).press('Enter'), first - 1, last - 1)
    await edit()
    const end = last + (width === 1440 ? 1 : -1)
    // The native date field may put the month or day first. Use the keyboard
    // and undo any change to the wrong segment before advancing to the next.
    const key = end > last ? 'ArrowUp' : 'ArrowDown'
    await field('due_date').focus()
    for (let i = 0; i < 3; i++) {
      await p.keyboard.press(key)
      if (await field('due_date').inputValue() === iso(end)) break
      await p.keyboard.press(key === 'ArrowUp' ? 'ArrowDown' : 'ArrowUp')
      await p.keyboard.press('ArrowRight')
    }
    assert.equal(await field('due_date').inputValue(), iso(end))
    await update(() => p.locator(submit).press('Enter'), first, end)
    await overflow()
    console.log('A11', width, 'scale, today, viewport, drag, keyboard and live update ms',
      Math.round(performance.now() - clock))
  }
  await p.setViewportSize({ width: 1440, height: 940 })
  await act('today')
  await update(() => drag(bar(moving) + ' .gantt-start', -1), first - 1, last)
  await update(() => drag(bar(moving) + ' .gantt-end', 1), first, last + 1)
  const prior = await current()
  await edit()
  await field('start_date').fill(iso(last + 1))
  assert(await p.locator(submit).isDisabled())
  await field('start_date').fill(iso(first + 1))
  await api(path(moving), { due_date: iso(last + 1) }, { rev: prior.revision, method: 'PATCH' })
  changes++
  const conflict = patched()
  await p.locator(submit).press('Enter')
  const rejected = await conflict
  assert.equal(rejected.status(), 412)
  const stale = (await rejected.json()).error
  assert.equal(stale.code, 'revision_conflict')
  assert.equal(stale.current_revision, prior.revision + 1)
  await p.waitForSelector('dialog .error:focus')
  assert((await p.locator('dialog .warning').innerText()).includes(iso(last + 1)))
  assert.equal(await field('start_date').inputValue(), iso(first + 1))
  assert.equal(await field('due_date').inputValue(), iso(last))
  await p.keyboard.press('Escape')
  const after = await current()
  assert.equal(after.start_date, iso(first))
  assert.equal(after.due_date, iso(last + 1))
  assert.equal((await history()).length - before, changes)
  const unchanged = (items) => items.map((t) => t.id === moving.id ?
    [t.key, t.parent_id, t.sprint_id, t.status, t.assignee_id, t.rank] : t)
  assert.deepEqual(unchanged((await board(shared)).items), unchanged(reference.items))
  assert.deepEqual(errors, [])
  console.log('A11: viewer, both edges, stale revision, history and unchanged neighbours OK')
} catch (err) {
  if (p) {
    console.error(
      'visible alerts',
      await p
        .locator('[role=alert]')
        .allTextContents()
        .catch(() => []),
    )
    console.error('client errors', errors)
  }
  throw err
} finally {
  await browser?.close()
  if (server && server.exitCode === null) {
    const closed = once(server, 'exit')
    server.kill()
    await closed
  }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 4 })
}
