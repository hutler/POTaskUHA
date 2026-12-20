// Real HTTPS server and isolated browser profile. No assigned port or persistent test account.
import { seedSources, configure } from './sources.mjs'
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
const tmp = mkdtempSync(join(tmpdir(), 'potask-ui-'))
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
    Math.max(document.documentElement.scrollWidth, document.querySelector('dialog[open]')?.scrollWidth || 0),
  )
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
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 940 } })
  ctx.setDefaultTimeout(7500)
  ctx.on('page', (page) => page.on('pageerror', (e) => errors.push(e.message)))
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
  async function api(path, data, rev, token, method = data ? 'POST' : 'GET') {
    const headers = { 'X-Potask': '1', Origin: url, 'Idempotency-Key': randomUUID() }
    if (rev) headers['If-Match'] = '"' + rev + '"'
    if (token) {
      headers.Authorization = 'Bearer ' + token
      headers.Cookie = ''
    }
    const response = await ctx.request.fetch(url + '/api/v1' + path, { method, headers, data })
    const payload = await response.json()
    assert(response.ok(), method + ' ' + path + ' ' + response.status() + ' ' + JSON.stringify(payload.error))
    return payload.data
  }
  await api('/auth/activate', { code, username: 'Марина', password })
  const project = await api('/projects', { key: 'TIDE', name: 'Tide' })
  const base = '/projects/' + project.id
  const tester = await api(base + '/members', { username: 'Вера', role: 'qa' })
  const action = (name) => '[data-action="' + name + '"]'
  const act = (name, page = p) => click(action(name), page)
  const card = (key) => action('open') + '[data-id="' + key + '"]'
  const idle = (page = p) => page.waitForSelector('#app:not([aria-busy])', { state: 'attached' })
  const escape = (page = p) => page.keyboard.press('Escape')

  const nav = (page, id) => click('nav [data-id="' + id + '"]', page)

  const submit = (name) => click('[data-form="' + name + '"] button:not([type=button])')
  const narrow = async () => {
    await idle()
    await overflow()
    await p.setViewportSize({ width: 390, height: 844 })
    await overflow()
    await p.setViewportSize({ width: 1440, height: 940 })
  }
  const viewer = await api(base + '/members', { username: 'Юлия', role: 'viewer' })
  const owner = (await api('/whoami')).user_id
  await p.reload()
  await nav(p, 'imports')
  await narrow()
  const fixture = resolve('tests/fixtures/jira-valid.csv')
  const valid = readFileSync(fixture, 'utf8')
  async function preview(file, afterSelection) {
    await p.fill('#jiraSource', 'tide-jira')
    await p.setInputFiles('#jiraFile', file)
    if (afterSelection) await afterSelection()
    await submit('jiraSource')
    await p.waitForSelector('[data-map=people]')
    assert(!(await p.locator('[data-form=jiraMapping]').evaluate((f) => f.checkValidity())))
    await p.selectOption('[data-entry="art.jira"]', owner)
    await p.selectOption('[data-entry="qa.jira"]', tester.user_id)
    await narrow()
    await submit('jiraMapping')
    await p.waitForSelector('#jiraPlanId')
    await narrow()
  }
  const n = async (c) => Number(await p.textContent('.import-stats .' + c + ' b'))
  // A wide list can arise if a column was misidentified as the assignee.
  const many = Array.from(
    { length: 51 },
    (_, i) => i + 1 + ';OLD-' + (i + 1) + ';"Тест; <b>заголовок</b>";"Арт ' + i + '"',
  )
  await p.fill('#jiraSource', 'проверка-выгрузки')
  await p.setInputFiles('#jiraFile', {
    name: 'тест.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('\uFEFFВнешний ID;Ключ Jira;Название;Исполнитель\r\n' + many.join('\r\n')),
  })
  await submit('jiraSource')
  await p.selectOption('[data-entry="Арт 0"]', 'none')
  await act('jiraMapNext')
  await p.waitForSelector('[data-entry="Арт 50"]')
  await act('jiraMapPrev')
  assert.equal(await p.inputValue('[data-entry="Арт 0"]'), 'none')
  await p.selectOption('[data-column=assignee]', '')
  await submit('jiraMapping')
  await p.waitForSelector('#jiraPlanId')
  assert.equal(await n('created'), 51)
  assert.equal(await p.locator('.import-title b').count(), 0)
  assert((await p.locator('.import-title').first().textContent()).includes('<b>заголовок</b>'))
  await act('jiraReset')
  await preview('tests/fixtures/jira-errors.csv')
  assert((await n('rejected')) + (await n('conflict')) >= 5)
  const problem = await api(base + '/imports/' + (await p.textContent('#jiraPlanId')))
  assert(problem.rows.slice(-5).every((row) => row.reason && row.line > 0))
  await act('jiraReset')
  await preview(fixture)
  assert.equal(await n('created'), 120)
  assert.equal((await api(base + '/board')).total, 0)
  const planId = await p.textContent('#jiraPlanId')
  const initial = await api(base + '/imports/' + planId)
  assert.equal(initial.counts.parents, 110)
  assert.equal(initial.counts.links, 15)
  await screenshot('M7-import')
  const download = p.waitForEvent('download')
  await act('jiraDownload')
  const report = JSON.parse(readFileSync(await (await download).path(), 'utf8'))
  assert.equal(report.rows.length, 120)
  assert.equal(report.plan_id, planId)
  assert(!('csv' in report || 'confirmation' in report))
  await act('jiraNext')
  await p.waitForSelector('.import-row b:has-text("OLD-41")')
  await act('jiraPrev')
  await act('jiraConfirm')
  await p.selectOption('dialog [name=batch]', '40')
  await p.check('dialog [name=confirmed]')
  await submit('jiraApply')
  await p.waitForSelector('progress[value="40"]')
  await p.reload()
  await nav(p, 'imports')
  await p.fill('[name=plan_id]', planId)
  await submit('jiraResume')
  await p.waitForSelector('progress[value="40"]')
  await act('jiraConfirm')
  await p.setInputFiles('dialog [name=file]', 'tests/fixtures/jira-errors.csv')
  await p.check('dialog [name=confirmed]')
  await submit('jiraApply')
  await p.waitForSelector('dialog .error:focus')
  await narrow()
  assert.equal((await api(base + '/board')).total, 40)
  await p.setInputFiles('dialog [name=file]', fixture)
  await submit('jiraApply')
  await p.waitForSelector('progress[value="120"]')
  await narrow()
  const imported = await api(base + '/imports/' + planId)
  assert(imported.done)
  assert.equal((await api(base + '/board')).total, 120)
  const epic = imported.rows.find((row) => row.old_key === 'OLD-1')
  await click(card(epic.task_key))
  await p.waitForSelector('dialog .old-keys:has-text("OLD-1")')
  // Hold a live update started in the dialog until a different CSV is selected.
  await idle()
  const lastPage = /\/board\?limit=100&cursor=/
  const paused = Promise.withResolvers()
  await p.route(lastPage, route => paused.resolve(route), { times: 1 })
  const started = p.waitForRequest(lastPage)
  await api(base + '/tasks', { title: 'Параллельная работа' })
  await started
  const delayed = await paused.promise
  await escape()
  await act('jiraReset')
  await preview(fixture, async () => {
    const finished = p.waitForEvent('requestfinished', request => request === delayed.request())
    await delayed.continue()
    await finished
    await p.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await p.locator('#jiraFile').evaluate(input => input.files.length), 1)
  })
  assert.equal(await n('unchanged'), 120)
  const epicPath = base + '/tasks/' + epic.task_id
  await api(epicPath, { title: 'Новая локация' }, (await api(epicPath)).revision, undefined, 'PATCH')
  await act('jiraReset')
  await preview({
    name: 'jira-change.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(valid.replace(',Маяк,', ',Восточный маяк,')),
  })
  assert.equal(await n('conflict'), 1)
  assert.equal(await n('unchanged'), 119)
  await click(action('jiraTab') + '[data-id=conflict]')
  assert.equal(await p.locator('.import-title').count(), 1)
  await p.fill('#query', 'OLD-1')
  await p.press('#query', 'Enter')
  await click(card(epic.task_key))
  await p.waitForSelector('dialog h1:has-text("Новая локация")')
  await escape()
  await p.goto(url + '/#/TIDE/OLD-1')
  await p.waitForSelector('dialog h1:has-text("Новая локация")')
  await escape()
  console.log(
    'A7: Jira preview + errors, 120/110/15, report, pause at 40, changed-file refusal, recovery, old key, repeat and conflict OK',
  )

  const issue = await api(base + '/tasks', {
    title: 'Сохранение на маяке',
    type: 'bug',
    priority: 'high',
    qa_required: true,
  })
  const task = base + '/tasks/' + issue.id
  const { dir } = await seedSources(root, project.id, issue.key)
  configure(root, project.id, dir, ['owner', 'viewer', 'qa', 'member', 'planner'])
  await api(base + '/connections/sync', {})
  let evidence
  for (let i = 0; ; i++) {
    evidence = await api(task + '/evidence')
    if (evidence.packages.length >= 2 && evidence.changes.length >= 2) break
    if (i > 100) throw Error('Missing fixture')
    await sleep(200)
  }
  for (const change of evidence.changes.filter((c) => c.role === 'mentioned' && !c.source.shelf_id)) {
    await api(task + '/evidence', { change_id: change.id, role: 'fix' }, (await api(task)).revision)
  }
  const candidate = (await api(task + '/evidence')).packages.find((c) => c.quality === 'confirmed')
  assert(candidate)
  const select = async () =>
    api(task + '/qa/select', { candidate_id: candidate.id }, (await api(task)).revision)
  await nav(p, 'extensions')
  await p.waitForSelector('[data-form=extPlan]')
  const rule = 'sdk/examples/rule/extension.json'
  async function install(file, shot = false, elevate = false) {
    await p.setInputFiles('[data-form=extPlan] input', file)
    await submit('extPlan')
    await p.waitForSelector('[data-form=extApply]')
    await narrow()
    assert(!(await p.locator('[data-form=extApply]').evaluate((f) => f.checkValidity())))
    await p.check('[name=grants]')
    if (elevate) {
      assert(!(await p.locator('[data-form=extApply]').evaluate((f) => f.checkValidity())))
      await p.check('[name=elevate]')
    }
    if (shot) await screenshot('M8-extensions')
    await submit('extApply')
    await p.waitForSelector('[data-form=extPlan]')
    await narrow()
  }
  const unsupported = JSON.parse(readFileSync(rule, 'utf8'))
  unsupported.manifest.api = 99
  await p.setInputFiles('[data-form=extPlan] input', {
    name: 'bad.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(unsupported)),
  })
  await submit('extPlan')
  await p.waitForSelector('#content .error:focus')
  assert.equal((await api(base + '/extensions')).items.length, 0)
  await install(rule, true)
  const update = JSON.parse(readFileSync(rule, 'utf8'))
  update.manifest.version = '1.1.0'
  update.manifest.requires.push('task.priority')
  update.manifest.when.priority = 'high'
  for (const entry of update.tests) entry.event.priority = 'high'
  const packageFile = (payload) => ({
    name: 'extension.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(payload)),
  })
  await install(packageFile(update), false, true)
  const reduced = JSON.parse(readFileSync(rule, 'utf8'))
  reduced.manifest.version = '1.2.0'
  await install(packageFile(reduced))
  await act('extDisable')
  await submit('extDisable')
  await p.waitForSelector('.extension-card:has-text("Отключено")')
  await act('extRollback')
  assert(!(await p.locator('[data-form=extRollback]').evaluate((f) => f.checkValidity())))
  await p.check('dialog [name=elevate]')
  await submit('extRollback')
  await p.waitForSelector('.extension-card:has-text("Активно")')
  await click('.extension-card summary')
  await p.waitForSelector('.extension-card details p:has-text("Откат")')
  const installed = (await api(base + '/extensions')).items[0]
  assert.equal(installed.manifest.version, '1.1.0')
  assert.equal(installed.history.length, 5)
  await install('sdk/examples/external/extension.json')
  await act('extToken')
  await submit('extToken')
  await p.waitForSelector('#extSecret')
  await idle()
  assert(await p.locator('#extSecret').evaluate((el) => el.readOnly && el.value.length > 12))
  await escape()
  assert.equal(await p.locator('#extSecret').count(), 0)
  await act('extRevoke')
  await submit('extRevoke')
  await p.waitForSelector(action('extRevoke'), { state: 'detached' })
  await select()
  const watch = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 } })
  watch.setDefaultTimeout(7500)
  const auth = await watch.request.post(url + '/api/v1/auth/activate', {
    headers: { 'X-Potask': '1', Origin: url },
    data: { username: 'Юлия', code: viewer.code, password: randomUUID() },
  })
  assert(auth.ok())
  const other = await watch.newPage()
  const goto = url + '/#/TIDE/' + issue.key
  await other.goto(goto)
  await other.waitForSelector('.suggestion')
  assert.equal(
    await other.locator('nav [data-id=extensions], nav [data-id=imports], .suggestion button').count(),
    0,
  )
  await watch.close()
  await p.goto(goto)
  await p.waitForSelector('.suggestion')
  await narrow()
  assert.equal(await p.locator('.suggestion').count(), 1)
  await click('.suggestion summary')
  await p.waitForSelector('.suggestion samp:has-text("' + candidate.package.sha256 + '")')
  await act('extReject')
  await p.waitForSelector('.suggestion:has-text("Отклонено")')
  await select()
  await p.reload()
  await p.waitForSelector(action('extAccept'))
  await act('extAccept')
  await p.waitForSelector('.suggestion:has-text("Принято")')
  const accepted = (await api(task + '/suggestions')).items.find((s) => s.status === 'accepted')
  assert((await api(task)).comments.some((c) => c.body === accepted.text))
  await narrow()
  assert.deepEqual(errors, [])
  console.log(
    'A8: real SDK examples, explicit grants, update, disable, rollback, token issue and revoke, viewer, reject and accept, 390/1440 OK',
  )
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
    if (!(await p.locator('#extSecret').count())) await screenshot('failed').catch(() => {})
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
