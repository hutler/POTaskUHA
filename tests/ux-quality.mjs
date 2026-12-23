// Real HTTPS server and isolated browser profile. No assigned port or persistent test account.
import { seedSources } from './sources.mjs'
import { createRequire } from 'node:module'
import { copyFileSync, renameSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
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
  const issue = await api(base + '/tasks', {
    title: 'Вылет при загрузке маяка из сохранения',
    type: 'bug',
    priority: 'high',
    discipline: 'Движок',
    version: 'Tide 1.0',
    assignee_id: tester.user_id,
  })
  const task = base + '/tasks/' + issue.id
  const optional = await api(base + '/tasks', {
    title: 'Проверить масштаб карты',
    platform: 'Linux',
    version: 'Tide 1.0',
    assignee_id: tester.user_id,
    type: 'bug',
    qa_required: true,
  })
  const action = (name) => '[data-action="' + name + '"]'
  const act = (name, page = p) => click(action(name), page)
  const card = (key) => action('open') + '[data-id="' + key + '"]'
  const idle = (page = p) => page.waitForSelector('#app:not([aria-busy])', { state: 'attached' })
  const escape = (page = p) => page.keyboard.press('Escape')
  const primary = 'dialog .primary'
  const nav = (page, id) => click('nav [data-id="' + id + '"]', page)
  const incidentPath = base + '/incidents'
  const fixture = await seedSources(root, project.id, issue.key, 4)
  await p.reload()
  await nav(p, 'incidents')
  await act('syncSources')
  for (let n = 0; ; n++) {
    const groups = (await api(incidentPath)).items
    const e = await api(task + '/evidence')
    if (groups.length === 2 && e.packages.length >= 2 && e.changes.length >= 2) break
    if (n >= 100) throw Error('Missing fixture: expected two incident groups, two packages and two changes')
    await sleep(200)
  }
  await act('refresh')
  await p.waitForSelector('.incident')
  const rows = p.locator('.incident')
  assert.equal(await rows.count(), 2)
  const first = rows.filter({ hasText: 'Событий 2' }).first()
  const incident = await first.getAttribute('data-incident')
  await p.setViewportSize({ width: 390, height: 844 })
  await overflow()
  await click('[data-incident="' + incident + '"] ' + action('linkIncident'))
  await p.selectOption('dialog [name=task_id]', issue.id)
  await click(primary)
  await p.waitForSelector('dialog h1:has-text("маяка")')
  await p.waitForSelector('.qa-origin')
  await act('edit')
  await p.selectOption('dialog [name=qa_profile]', 'animation')
  await click(primary)
  await p.waitForSelector('.qa-list:has-text("Анимация")')
  assert.equal((await api(task + '/qa')).profile, 'animation')
  await overflow()
  await escape()
  await act('createIncident')
  await p.fill('dialog [name=title]', 'Проверить загрузку острова')
  await click(primary)
  await p.waitForSelector('dialog h1:has-text("острова")')
  await p.waitForSelector('.qa-origin')
  await escape()
  await p.setViewportSize({ width: 1440, height: 940 })
  await nav(p, 'incidents')
  await idle()
  assert.equal(await rows.count(), 2)
  assert.equal(await p.locator(action('createIncident')).count(), 0)
  const reverse = await p.locator('[data-incident="' + incident + '"] a.qa-backlink').getAttribute('href')
  assert.equal(reverse, '/#/TIDE/' + issue.key + '/qa')
  console.log('Shnir: grouped events, link, create, 390/1440 OK')
  await click(card(issue.key))
  await act('evidence')
  const changes = (await api(task + '/evidence')).changes.filter(
    (c) => c.role === 'mentioned' && !c.source.shelf_id,
  )
  assert(changes.some((c) => c.source.kind === 'git'))
  assert(changes.some((c) => c.source.kind === 'lode'))
  for (const c of changes) {
    const row = '[data-change="' + c.id + '"]'
    await click(row + ' [data-role="fix"]')
    await p.waitForSelector(row + ' [data-role="mentioned"]')
  }
  await p.waitForSelector('.build-tile .proof.confirmed')
  const proof = await api(task + '/evidence')
  const candidate = proof.packages.find((b) => b.quality === 'confirmed')
  assert(candidate)
  const pkgSelector = '[data-package="' + candidate.id + '"]'
  await click(pkgSelector + ' .snapshot summary')
  await p.waitForSelector(pkgSelector + ' samp:has-text("' + candidate.package.sha256 + '")')
  await overflow()
  if (process.env.UX_SCREENSHOTS) await p.waitForSelector('#toast:empty', { state: 'attached' })
  await screenshot('M5-evidence')
  const gitOID = candidate.sources.find((source) => source.kind === 'git').oid
  await click(pkgSelector + ' .snapshot .oid summary')
  await p.waitForSelector(pkgSelector + ' .snapshot .oid samp:has-text("' + gitOID + '")')
  assert(
    await p
      .locator('.trace')
      .getByText(/Shelf lighthouse · версия 1/)
      .count(),
  )
  assert(
    await p
      .locator('.trace')
      .getByText(/Shelf lighthouse · версия 2/)
      .count(),
  )
  await act('back')
  await act('pickBuild')
  await p.waitForSelector(pkgSelector)
  assert.equal(await p.locator(action('manualBuild')).count(), 0)
  assert.equal(await p.locator('.build-tile:has(.mismatch) button:enabled').count(), 0)
  await click(pkgSelector + ' ' + action('choose'))
  await p.waitForSelector('.qa-target .proof.confirmed')
  assert.equal(await p.locator(action('verdict')).count(), 0)
  assert.equal((await api(task + '/qa')).candidate_id, candidate.id)
  for (const [kind, href] of [
    ['smelter', 'https://ci.example.test/tide/build-1/try-1/B1/' + candidate.package.sha256],
    ['lode', 'https://lode.example.test/game/main/4'],
    ['shnir', 'https://shnir.example.test/tide/issues/lighthouse'],
  ]) {
    const link = p.locator('.qa-links [data-source="' + kind + '"]').first()
    assert.equal(await link.getAttribute('href'), href)
    assert((await link.getAttribute('rel')).includes('noreferrer'))
  }
  const worker = await api(base + '/agents', {
    name: 'Scout',
    scopes: [
      'task.get',
      'task.context',
      'task.evidence',
      'qa.get',
      'incident.list',
      'assignment.list',
      'assignment.claim',
      'assignment.submit',
      'proposal.list',
      'proposal.create',
    ],
  })
  await act('steps')
  await p.selectOption('dialog [name=agent_id]', worker.agent_id)
  assert((await p.inputValue('dialog [name=goal]')).includes(issue.key))
  await click(primary)
  await p.waitForSelector('.assignment:has-text("шаги проверки")')
  const assigned = (await api(base + '/assignments?task_id=' + issue.id)).items[0]
  const execute = (path, data, rev) => api(path, data, rev, worker.token)
  const assignment = base + '/assignments/' + assigned.id
  const lease = await execute(assignment + '/claim', {})
  let context = await execute(task + '/context')
  const facts = [...context.facts]
  while (context.next_cursor) {
    context = await execute(task + '/context?cursor=' + encodeURIComponent(context.next_cursor))
    facts.push(...context.facts)
  }
  const verify = facts.find((f) => f.kind === 'verify_in')
  const observed = facts.find((f) => f.kind === 'observed_in')
  assert(verify && observed, 'Agent must distinguish observed and selected builds')
  assert.equal(verify.source.id, candidate.id)
  assert.equal(observed.source.run_id, 'build-0')
  await execute(assignment + '/submit', {
    generation: lease.generation,
    result: 'Подготовлен сценарий для проверки.',
  })
  await execute(
    task + '/proposals',
    {
      assignment_id: assigned.id,
      evidence_ids: [observed.id, verify.id],
      hypothesis: 'Повторная загрузка может воспроизвести сбой.',
      missing: [],
      action: { kind: 'comment.add', text: 'Загрузить сохранение трижды и сравнить журнал.' },
    },
    context.revision,
  )
  await p.waitForSelector('.proposal:has-text("Наблюдалось в")')
  await p.waitForSelector('.proposal:has-text("Проверять в")')
  console.log('Git + Lode, candidate hash, manual exclusion, role restriction, delegation with facts OK')
  const qaCtx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 940 } })
  qaCtx.setDefaultTimeout(7500)
  qaCtx.on('page', (page) => page.on('pageerror', (e) => errors.push(e.message)))
  const qa = await qaCtx.newPage()
  const login = await qaCtx.request.post(url + '/api/v1/auth/activate', {
    headers: { 'X-Potask': '1', Origin: url },
    data: { username: 'Вера', password: randomUUID(), code: tester.code },
  })
  assert(login.ok())
  const owner = p
  await qa.goto(url + reverse)
  p = qa
  await p.waitForSelector(
    card(issue.key) + ' .build-label:has-text("' + candidate.package.sha256.slice(0, 8) + '")',
    { state: 'attached' },
  )
  await p.waitForSelector(action('verdict'))
  const scenario = 'Трижды загрузить сохранение у маяка на Win64.'
  await p.waitForSelector('.qa-proof:has-text("Lode"):has-text("try-1")')
  await act('verdict')
  await p.fill('dialog [name=scenario]', scenario)
  await p.selectOption('#qaResult', 'passed')
  const current = await api(task)
  const earlierCycle = (await api(task + '/qa')).cycle_id
  await api(task + '/qa/select', { candidate_id: candidate.id }, current.revision)
  assert.notEqual((await api(task + '/qa')).cycle_id, earlierCycle)
  await click(primary)
  await p.waitForSelector('dialog .error:focus')
  assert.equal((await api(task + '/qa')).verdicts.length, 0)
  assert.equal(await p.inputValue('dialog [name=scenario]'), scenario)
  await act('back')
  await act('verdict')
  await p.fill('dialog [name=scenario]', scenario)
  await p.selectOption('#qaResult', 'failed')
  assert(await p.locator('dialog [name=comment]').evaluate((el) => el.required))
  await p.fill('dialog [name=expected]', 'Повторно загружается сцена маяка')
  await p.fill('dialog [name=actual]', 'Окно игры закрылось')
  await p.fill('dialog [name=comment]', 'На второй загрузке игра закрылась.')
  await click(primary)
  await p.waitForSelector('.quality .in_progress')
  await p.waitForSelector('.qa-list:has-text("Окно игры закрылось")')
  await p.waitForSelector('.qa-list .qa-proof:has-text("try-1")')
  await act('pickBuild')
  await click(pkgSelector + ' ' + action('choose'))
  await p.waitForSelector(action('verdict'))
  await click('.verdicts summary')
  await p.waitForSelector('.verdict:has-text("На второй загрузке")')
  await p.locator('dialog').evaluate((el) => (el.scrollTop = 0))
  await screenshot('M6-quality')
  await p.setViewportSize({ width: 390, height: 844 })
  await overflow()
  await act('verdict')
  await overflow()
  await p.fill('dialog [name=scenario]', 'Автотест сцены · NullRHI')
  await p.selectOption('#qaResult', 'passed')
  await click(primary)
  await p.waitForSelector('.qa-check:has-text("NullRHI")')
  assert.equal((await api(task)).status, 'in_review')
  assert.equal((await api(task + '/qa')).verdicts.length, 1)
  await click('details.qa-assist summary')
  await p.waitForSelector('.qa-suggestions:has-text("GPU")')
  const report = { ci_run: '42/1', suite: 'Lighthouse', result: 'passed', passed: 3, failed: 0, sha256: candidate.package.sha256 }
  await act('importReport')
  await p.fill('dialog [name=report]', JSON.stringify({ ...report, sha256: '0'.repeat(64) }))
  await click('dialog [data-form=importReport] .primary')
  await p.waitForSelector('dialog .error:focus')
  assert.equal((await api(task + '/qa/assist')).report_count, 0)
  await p.setInputFiles('#reportFile', { name: 'ci.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(report)) })
  await p.waitForFunction(() => document.querySelector('dialog [name=report]')?.value.includes('42/1') && !document.querySelector('dialog [name=report]').value.includes('0'.repeat(64)))
  await click('dialog [data-form=importReport] .primary')
  await p.waitForSelector('.qa-report:has-text("Lighthouse")')
  await overflow()
  assert.equal((await api(task)).status, 'in_review')
  const blocked = (await api(base + '/releases')).platforms.find((row) => row.platform === 'Win64')
  assert(!blocked.ready && !blocked.approval)
  assert.deepEqual(blocked.blockers[0].missing_checks, ['gpu'])
  assert.equal(blocked.blockers[0].assignee, 'Вера')
  await act('verdict')
  assert.equal(await p.inputValue('dialog [name=check_kind]'), 'gpu')
  await p.fill('dialog [name=scenario]', scenario)
  await p.selectOption('#qaResult', 'passed')
  assert.equal(await p.locator('dialog [data-form=verdict]').evaluate((form) => form.checkValidity()), false)
  await p.fill('dialog [name=device]', 'GeForce RTX 4070')
  await p.selectOption('dialog [name=graphics_api]', 'D3D12')
  await overflow()
  await click(primary)
  await p.waitForSelector('.quality .done')
  await p.waitForSelector('.qa-list:has-text("GeForce RTX 4070"):has-text("D3D12")')
  await overflow()
  await click('.verdicts summary')
  assert.equal(await p.locator('.verdict').count(), 2)
  await overflow()
  const final = await api(task + '/qa')
  assert.deepEqual(final.verdicts.map((v) => v.result).sort(), ['failed', 'passed'])
  assert.deepEqual(
    final.checks.map((c) => c.kind),
    ['automation', 'gpu'],
  )
  assert(final.verdicts.every((v) => v.candidate_id === candidate.id))
  console.log(
    'QA: stale form, structured rejection, reselection, NullRHI pending, simulated GPU approval, 390/1440 OK',
  )
  await qaCtx.close()
  p = owner
  await p.bringToFront()
  await escape()
  await nav(p, 'versions')
  const release = '.release-card[data-platform="Win64"][data-version="Tide 1.0"]'
  await p.waitForSelector(release + ' [data-action=approveRelease]')
  assert.equal((await api(base + '/releases')).platforms.find((r) => r.platform === 'Win64').approval, null)
  await p.waitForSelector('.release-card[data-platform="Linux"] .release-blocker:has-text("Вера")')
  await p.setViewportSize({ width: 390, height: 844 })
  await overflow()
  await click(release + ' [data-action=approveRelease]')
  await p.waitForSelector('dialog samp:has-text("' + candidate.package.sha256 + '")')
  await overflow()
  await click('dialog [data-form=approveRelease] .primary')
  await p.waitForSelector(release + ' .release-approved:has-text("Марина")')
  await overflow()
  await p.setViewportSize({ width: 1440, height: 940 })
  await p.waitForSelector('#toast:empty', { state: 'attached' })
  await screenshot('M12-release')
  console.log('Per-package links, CI file import and separate release approval OK')
  const event = fixture.events[0]
  const delayed = { ...event, event_id: 'delayed', occurred_at: '2026-01-02T10:00:06Z' }
  const reopened = {
    ...event,
    event_id: 'reappeared',
    package_id: 'B1',
    package_sha256: candidate.package.sha256,
    occurred_at: new Date(Date.now() + 1000).toISOString(),
  }
  const unknown = {
    ...reopened,
    event_id: 'unknown',
    package_id: undefined,
    package_instance: undefined,
    package_sha256: undefined,
  }
  fixture.write('shnir', 'crash', 'tide', [...fixture.events, delayed, unknown, reopened, reopened])
  fixture.write('lode', 'source', 'game', [
    ...fixture.lode,
    { branch: 'main', revision: 5, message: issue.key + ' follow-up' },
  ])
  await nav(p, 'incidents')
  await act('syncSources')
  for (let n = 0; ; n++) {
    const group = (await api(incidentPath)).items.find((i) => i.id === incident)
    if (group.count === 5) {
      assert.equal(group.recommendation, 'reopen')
      assert.equal(group.late_count, 1)
      assert.equal(group.review_count, 1)
      break
    }
    if (n >= 100) throw Error('New Shnir events were not delivered')
    await sleep(200)
  }
  await act('refresh')
  await p.waitForSelector('.regression:has-text("регрессия")')
  await p.waitForSelector('small:has-text("Поздние события")')
  assert.equal((await api(task)).status, 'done')
  await click(card(issue.key))
  await p.waitForSelector('dialog .regression')
  await p.waitForSelector('.qa-origin:has-text("build-0")')
  await p.waitForSelector('.qa-target:has-text("build-1")')
  await p.waitForSelector('.qa-newer:has-text("r5"):has-text("r4")')
  await overflow()
  if (process.env.UX_SCREENSHOTS)
    await p.locator('.quality').screenshot({ path: join(process.env.UX_SCREENSHOTS, 'M12-checks.png') })
  await escape()
  await nav(p, 'versions')
  await p.waitForSelector(release + ' .release-blocker')
  assert.equal(await p.locator(release + ' .release-approved').count(), 0)
  console.log('Late, unknown, repeated regression and original package preserved, release blocked OK')
  await nav(p, 'tasks')
  await click(card(optional.key))
  await act('pickBuild')
  await act('manualBuild')
  await p.fill('[name=name]', 'Tide-Map')
  await p.fill('[name=platform]', 'Linux')
  await p.fill('[name=sha256]', 'ab'.repeat(32))
  await click(primary)
  await p.waitForSelector('.proof.manual')
  await act('choose')
  await p.waitForSelector('.qa-target .manual')
  assert.equal((await api(base + '/tasks/' + optional.id + '/qa')).candidate.origin, 'manual')
  await escape()
  await nav(p, 'incidents')
  await idle()
  const shnir = join(fixture.dir, 'shnir.json')
  const offline = join(fixture.dir, 'shnir.offline')
  const status = async (expected) => {
    for (let n = 0; ; n++) {
      const connection = (await api(base + '/connections')).items.find((c) => c.kind === 'shnir')
      if (connection && expected.includes(connection.status)) {
        assert(connection.last_sync)
        return
      }
      if (n >= 100) throw Error('Missing source status ' + expected)
      await sleep(200)
    }
  }
  renameSync(shnir, offline)
  try {
    await act('syncSources')
    await status(['retry', 'unavailable'])
    await act('refresh')
    await p.waitForSelector('.sources .proof.missing')
    await nav(p, 'tasks')
    await click(card(optional.key))
    await act('edit')
    await p.fill('dialog [name=description]', 'Проверить при масштабе 75%')
    await click(primary)
    await p.waitForSelector('dialog .prose:has-text("75%")')
    await escape()
  } finally {
    renameSync(offline, shnir)
  }
  await nav(p, 'incidents')
  await act('syncSources')
  await status(['online'])
  await act('refresh')
  await idle()
  assert.equal(await rows.count(), 2)
  assert.equal((await api(task + '/evidence')).changes.length, proof.changes.length + 1)
  console.log('Offline Shnir, edit while disconnected, recovery, no duplicate links OK')
  assert.deepEqual(errors, [])
  console.log('Manual package on a standalone bug OK')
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
    await screenshot('failed').catch(() => {})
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
