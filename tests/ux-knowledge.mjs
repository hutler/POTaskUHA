// Offline Tide against the M14–M16 HTTP contract. Joint acceptance still requires a real SHARillA.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'

const { chromium } = createRequire(new URL('../web/package.json', import.meta.url))('playwright-core')
const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome' })
const site = 'https://tracker.test'
const knowledge = { origin: 'https://knowledge.test', peer_id: 'studio_a', space_id: 'qa' }
const privateTitle = randomUUID(), pairingCode = randomUUID(), privateError = randomUUID()
const privateFields = [privateTitle, pairingCode, privateError]
const exposed = value => privateFields.some(field => value.includes(field))
const first = privateTitle + ' <img src=x> ' + 'ДлинноеНазвание'.repeat(12)
const links = [
  { link_id: 'l1', link_revision: 3, title: first, mode: 'pinned', revision: 7 },
  { link_id: 'l2', link_revision: 4, title: 'Дизайн', mode: 'live', revision: 8 },
]
const task = {
  id: 't1', key: 'TIDE-1', title: 'Проверить сохранение', status: 'todo', priority: 'medium',
  type: 'task', revision: 17, attachments: [], links: [], children: [], comments: [],
}
const project = { id: 'p', key: 'TIDE', name: 'Tide', role: 'member', revision: 1, knowledge }
const other = { ...project, id: 'other', key: 'OTHER', knowledge: undefined }
const review = { assignment_id: 'job_93', base_revision: 8, status: 'review' }
const job = {
  id: review.assignment_id, creator: 'Alice', agent_name: 'QA', goal: 'Проверить сценарий',
  deadline: '2030-01-15T12:00:00Z', status: 'submitted', result: 'Проверка завершена.',
}
const compare = 'Сравнить в SHARillA'

async function check(width) {
  const ctx = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
  ctx.setDefaultTimeout(4500)
  const errors = [], reads = [], writes = [], visits = [], decisions = []
  let draft, compareStatus = 200
  const page = await ctx.newPage()
  await page.clock.install()
  // Routing disables Chromium's network cache. Check the request policy separately
  // from the browser's durable stores and the real tracker's HTTP response headers.
  await page.addInitScript(() => {
    const original = window.fetch
    window.knowledgeReads = []
    window.fetch = function (url, options) {
      if (String(url).includes('/knowledge')) window.knowledgeReads.push(options?.cache)
      return original.call(window, url, options)
    }
  })
  page.on('pageerror', (err) => errors.push(err.message))
  page.on('console', msg => {
    if (exposed(msg.text())) errors.push('Private value in console')
  })
  let user = { user_id: 'u1', username: 'Alice' }, state = 'unpaired'
  let fail = false, foreign = false, waiting, waitingOpen, originalSession = true
  await ctx.route('**/*', async (route) => {
    const req = route.request()
    if (exposed(JSON.stringify([req.url(), req.headers(), req.postData()]))) errors.push('Sensitive outbound request')
    const { origin, pathname, searchParams } = new URL(req.url())
    if (origin === knowledge.origin) {
      visits.push({ pathname, referrer: req.headers().referer })
      return route.fulfill({ contentType: 'text/html', body: 'SHARillA' })
    }
    if (origin !== site) {
      errors.push('Unexpected request outside the configured origins')
      return route.abort()
    }
    if (['/', '/style.css', '/app.js'].includes(pathname)) {
      const file = pathname === '/' ? '/index.html' : pathname
      return route.fulfill({
        body: readFileSync(new URL('../web/dist' + file, import.meta.url)),
        contentType: file === '/index.html' ? 'text/html' : file.endsWith('.js') ? 'text/javascript' : 'text/css',
      })
    }
    const ok = data => route.fulfill({ json: { schema_version: 1, request_id: 'test', data } })
    const deny = (status, code) => route.fulfill({ status, json: { error: { code, message: privateError } } })
    if (pathname === '/api/v1/whoami') return ok(user)
    if (pathname === '/api/v1/projects') return ok({ items: [project, other] })
    const path = pathname.replace(/^\/api\/v1\/projects\/(p|other)/, '')
    if (path === '/events') return route.fulfill({ contentType: 'text/event-stream', body: 'retry: 60000\n\n' })
    if (path === '/board') return ok({
      items: [task], revision: 1, counts: { todo: 1, in_progress: 0, in_review: 0, done: 0 },
      work_total: 1, work_done: 0, total: 1, done: 0,
    })
    if (path === '/notifications') return ok({ items: [], unread: 0 })
    if (path === '/tasks/TIDE-1' || path === '/tasks/t1') return ok(task)
    if (path === '/tasks/OTHER-1') return ok({ ...task, key: 'OTHER-1', id: 't2' })
    if (path === '/assignments' && searchParams.get('task_id') === 't1') return ok({ items: [job] })
    if (path === '/proposals' && searchParams.get('task_id') === 't1') return ok({ items: [{
      id: 'comment', agent_name: job.agent_name, assignment_id: job.id, expected_revision: task.revision,
      status: decisions.length ? 'accepted' : 'pending', missing: [], facts: [],
      action: { kind: 'comment.add', text: 'Повторите проверку.' },
    }] })
    if (path === '/proposals/comment/decision') {
      decisions.push(req.postDataJSON())
      return ok({})
    }
    if (req.method() !== 'GET' && !path.includes('/knowledge')) errors.push('Unexpected write ' + path)
    if (/\/(qa|evidence)$/.test(path)) return ok(null)
    if (!path.includes('/knowledge')) return ok({ items: [] })
    if (req.method() === 'GET') reads.push(path)
    else writes.push({ path, data: req.postDataJSON(), headers: req.headers() })
    if (!project.knowledge) return deny(404, 'not_found')
    if (path.startsWith('/knowledge/pairing')) {
      if (path.endsWith('/start')) state = 'pending'
      if (path.endsWith('/confirm')) state = 'active'
      if (path.endsWith('/revoke')) state = 'unpaired'
      return ok({
        state, username: user.username, peer_id: knowledge.peer_id, space_id: knowledge.space_id,
        generation: 4, remote_name: 'Alice QA', expires_at: Math.floor(Date.now() / 1000) + 300,
        pairing_code: state === 'pending' && originalSession ? pairingCode : undefined,
      })
    }
    if (path === '/tasks/t1/knowledge') {
      const visible = [user.user_id === 'u1' ? links[0] : { ...links[0], title: 'Общая инструкция' }, { ...links[1], draft }]
      if (waiting) {
        const released = waiting.promise
        waiting = undefined
        await released
      }
      if (fail) return deny(503, 'source_unavailable')
      const next = searchParams.get('cursor') === 'c+1'
      return ok({ items: next ? [] : visible, next_cursor: next ? null : 'c+1', can_manage: true })
    }
    if (path === '/tasks/t1/knowledge/l1') {
      if (waitingOpen) await waitingOpen.promise
      if (searchParams.has('assignment_id')) errors.push('Unexpected draft on first link')
      if (state !== 'active') return deny(404, 'not_found')
      if (searchParams.get('link_revision') !== '3' || searchParams.get('revision') !== '7') return deny(409, 'changed')
      return ok({ url: foreign ? 'https://untrusted.test/' : knowledge.origin + '/pages/pinned' })
    }
    if (path === '/tasks/t1/knowledge/l2') {
      if (req.method() !== 'GET' || searchParams.get('link_revision') !== '4' ||
          searchParams.get('revision') !== '8' || searchParams.get('assignment_id') !== review.assignment_id)
        errors.push('Incorrect comparison target')
      if (compareStatus !== 200) return deny(compareStatus, 'changed')
      return ok({ url: foreign ? 'https://untrusted.test/' : knowledge.origin + '/drafts/compare' })
    }
    if (path === '/tasks/t1/knowledge/handoffs') return ok({ url: knowledge.origin + '/confirm' })
    errors.push('Unknown route ' + path)
    return deny(404, 'not_found')
  })
  const box = page.locator('task-knowledge')
  const button = name => box.getByRole('button', { name, exact: true })
  const summary = box.locator('summary')
  const ready = () => box.getByText('Закреплена · r7').waitFor()
  async function isolated() {
    const snapshot = await page.evaluate(async () => ({
      html: document.documentElement.outerHTML, local: { ...localStorage }, session: { ...sessionStorage },
      url: location.href, history: history.state, resourceURLs: performance.getEntriesByType('resource').map(r => r.name),
      caches: await caches.keys(), dbs: await indexedDB.databases(), reads: window.knowledgeReads,
    }))
    assert(!exposed(JSON.stringify([snapshot, await ctx.cookies()])), 'Private data survived in Tide')
    assert.equal(snapshot.caches.length, 0)
    assert.equal(snapshot.dbs.length, 0)
    assert(snapshot.reads.length && snapshot.reads.every(value => value === 'no-store'))
  }
  async function fit() {
    assert(await page.evaluate(() => [document.documentElement, document.querySelector('#panel'),
      document.querySelector('task-knowledge section')].every(node => node.scrollWidth <= node.clientWidth)))
  }
  async function visit(name) {
    const opened = ctx.waitForEvent('page')
    await button(name).first().click()
    const tab = await opened
    await tab.waitForLoadState()
    assert.equal(await tab.evaluate(() => window.opener), null)
    assert.equal(visits.at(-1).referrer, undefined)
    await tab.close()
    await page.bringToFront()
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await ready()
  }

  await page.goto(site)
  await page.waitForSelector('#app:not([aria-busy])')
  await page.locator('[data-action=open]').first().click()
  await summary.waitFor()
  assert.equal(reads.length, 0)
  await page.getByRole('button', { name: 'Отклонить комментарий' }).waitFor()
  assert(!(await page.locator('#panel').textContent()).includes('Правка документа'))
  await summary.focus()
  await page.keyboard.press('Enter')
  await button('Подключить').click()
  await box.getByText(pairingCode).waitFor()
  await fit()
  state = 'review'
  await button('Обновить').click()
  await button('Подтвердить аккаунт').click()
  await ready()
  assert.deepEqual(writes.map(item => item.data), [{}, { generation: 4 }])
  await box.getByText('Текущая · r8').waitFor()
  assert((await box.textContent()).includes(first))
  assert.equal(await box.locator('img').count(), 0)
  await fit()
  // Only the second document has a visible review. A comment is an independent tracker action.
  assert.equal(await button(compare).count(), 0)
  draft = review
  await button('Обновить').click()
  await box.getByText('Правка документа').waitFor()
  assert.equal(await button(compare).count(), 1)
  assert.equal(await page.locator('#delegation').getByText('Правка документа').count(), 0)
  await fit()
  await visit(compare)
  assert.equal(visits.at(-1).pathname, '/drafts/compare')
  assert(await button(compare).evaluate(button => document.activeElement === button))
  assert.equal(decisions.length, 0)
  const beforeComment = { reads: reads.length, writes: writes.length, visits: visits.length }
  await page.getByRole('button', { name: 'Принять комментарий' }).click()
  await page.locator('.proposal').getByText('Принято').waitFor()
  assert.deepEqual(decisions, [{ decision: 'accept' }])
  assert.deepEqual({ reads: reads.length, writes: writes.length, visits: visits.length }, beforeComment)
  await summary.click()
  await button(compare).waitFor()
  const visitsBeforeDeny = visits.length
  foreign = true
  await button(compare).click()
  await box.getByText('База знаний недоступна').waitFor()
  assert.equal(await button(compare).count(), 0)
  foreign = false
  await button('Обновить').click()
  compareStatus = 409
  await button(compare).click()
  await box.getByText('Версия изменилась.').waitFor()
  assert(!(await box.textContent()).includes(first))
  for (const invalid of [{ base_revision: 7 }, { status: 'stale' }, { assignment_id: '' }]) {
    draft = { ...review, ...invalid }
    await button('Обновить').click()
    await ready()
    assert.equal(await button(compare).count(), 0)
  }
  draft = review
  await button('Обновить').click()
  await button(compare).waitFor()
  compareStatus = 404
  draft = undefined
  await button(compare).click()
  await box.getByText('Объект недоступен.').waitFor()
  assert.equal(visits.length, visitsBeforeDeny)
  assert(!(await box.textContent()).includes('Правка документа'))
  await isolated()
  compareStatus = 200
  await button('Обновить').click()
  await ready()
  assert.equal(await button(compare).count(), 0)
  await button('Далее').click()
  await box.getByText('Нет доступных документов').waitFor()
  await button('В начало').click()
  await ready()
  await page.clock.fastForward(30_001)
  await box.getByText('Для проверки доступа обновите список.').waitFor()
  assert(!(await box.textContent()).includes(first))
  await isolated()
  await button('Обновить').click()
  await ready()
  await visit('Открыть')
  assert.equal(visits.at(-1).pathname, '/pages/pinned')
  assert(await button('Открыть').first().evaluate(button => document.activeElement === button))
  await button('Связать документ').click()
  await button('Отмена').click()
  assert(await button('Связать документ').evaluate(button => document.activeElement === button))
  await button('Связать документ').click()
  await visit('Подтвердить')
  await button('Снять связь').first().click()
  await fit()
  await visit('Подтвердить')
  assert.deepEqual(writes.slice(-2).map(item => item.data), [
    { intent: 'link' }, { intent: 'unlink', link_id: 'l1', link_revision: 3 },
  ])
  for (const { path, headers } of writes) {
    assert.equal(headers['x-potask'], '1')
    assert.match(headers['idempotency-key'], /^[0-9a-f-]{36}$/)
    if (path.endsWith('/handoffs')) assert.equal(headers['if-match'], '"17"')
  }
  foreign = true
  await button('Открыть').first().click()
  await box.getByText('База знаний недоступна').waitFor()
  assert(!(await box.textContent()).includes(first))
  foreign = false
  await button('Обновить').click()
  await ready()
  fail = true
  await button('Обновить').click()
  await box.getByText('База знаний недоступна').waitFor()
  assert(!(await box.textContent()).includes(first))
  await isolated()
  fail = false
  await button('Обновить').click()
  await button('Отключить').click()
  await button('Подтвердить').click()
  await button('Подключить').waitFor()
  await isolated()
  assert.equal(writes.at(-1).path, '/knowledge/pairing/revoke')
  assert.deepEqual(writes.at(-1).data, { generation: 4 })
  state = 'active'
  await summary.click()
  await summary.click()
  await ready()
  state = 'unpaired'
  await button('Открыть').first().click()
  await button('Подключить').waitFor()
  assert(!(await box.textContent()).includes(first))
  state = 'active'
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await ready()
  // Delay the navigation result until the configured installation has disappeared.
  // Even a successful but late reply must not open a tab or survive re-enabling.
  const openedBeforeDisable = visits.length
  waitingOpen = Promise.withResolvers()
  const pendingNavigation = page.waitForRequest(req => new URL(req.url()).pathname.endsWith('/knowledge/l1'))
  await button('Открыть').first().click()
  await pendingNavigation
  project.knowledge = undefined
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await box.waitFor({ state: 'detached' })
  waitingOpen.resolve()
  await page.locator('#panel[open] h1').waitFor()
  await isolated()
  const callsWhenOff = reads.length + writes.length
  const projectCheck = page.waitForResponse(site + '/api/v1/projects')
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await projectCheck
  assert.equal(reads.length + writes.length, callsWhenOff)
  project.knowledge = knowledge
  state = 'unpaired'
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await summary.click()
  await button('Подключить').waitFor()
  assert.equal(visits.length, openedBeforeDisable)
  await isolated()
  state = 'active'
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await ready()
  const release = Promise.withResolvers()
  draft = review
  waiting = release
  const held = page.waitForRequest('**/tasks/t1/knowledge')
  await button('Обновить').click()
  await held
  draft = undefined
  user = { user_id: 'u2', username: 'Bob' }
  project.role = 'viewer'
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.locator('#app').getByText('Bob').first().waitFor({ state: 'attached' })
  release.resolve()
  await page.locator('task-knowledge details:not([open])').waitFor()
  assert(!(await box.textContent()).includes(first))
  await summary.click()
  await ready()
  assert(!(await page.locator('#panel').textContent()).includes('Правка документа'))
  await isolated()
  assert.equal(await button(compare).count(), 0)
  assert.equal(await button('Связать документ').count(), 0)
  assert.equal(await button('Снять связь').count(), 0)
  await page.goto(site + '/#/OTHER/OTHER-1')
  await page.locator('#app').getByText('OTHER', { exact: false }).first().waitFor({ state: 'attached' })
  await page.waitForFunction(() => !document.querySelector('task-knowledge'))
  await page.locator('#panel').getByText('OTHER-1', { exact: true }).waitFor()
  assert(!(await page.locator('#panel').textContent()).includes(first))
  await page.keyboard.press('Escape')
  if (width === 390) await page.locator('#menu').click()
  const before = reads.length
  await page.getByRole('button', { name: 'Подключения SHARillA' }).click()
  await summary.click()
  await button('Отключить').click()
  await button('Подтвердить').click()
  await button('Подключить').waitFor()
  originalSession = false
  state = 'pending'
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await box.getByText('Завершите подключение в исходном сеансе.').waitFor()
  assert.equal(await box.locator('code').count(), 0)
  assert.equal(await button('Подтвердить аккаунт').count(), 0)
  await button('Отмена').click()
  await button('Подключить').waitFor()
  assert(reads.slice(before).every(path => path === '/knowledge/pairing'))
  assert.deepEqual(errors, [])
  project.role = 'member'
  await ctx.close()
  console.log('Tide · Documents', width, 'OK')
}

try {
  for (const width of [390, 1440]) await check(width)
} finally {
  await browser.close()
}
