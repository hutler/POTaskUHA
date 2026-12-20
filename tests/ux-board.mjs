// Real HTTPS server and isolated browser profile. No assigned port or persistent test account.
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
const { chromium, request } = createRequire(new URL('../web/package.json', import.meta.url))(
  'playwright-core',
)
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
  const width = await p.evaluate(() => document.documentElement.scrollWidth)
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
  const owner = await api('/auth/activate', { code, username: 'Марина', password })
  const base = '/projects/' + (await api('/projects', { key: 'TIDE', name: 'Tide' })).id
  const team_id = (await api(base + '/teams', { name: 'Открытый мир' })).id
  const artists = [owner]
  for (const username of ['Кирилл', 'Вера', 'Саша', 'Игорь'])
    artists.push(await api(base + '/members', { username, role: 'member', team_id }))
  const worker = await api(base + '/agents', {
    name: 'Scout',
    scopes: [
      'task.context',
      'assignment.list',
      'assignment.claim',
      'assignment.renew',
      'assignment.submit',
      'proposal.create',
      'proposal.list',
      'task.get',
    ],
  })
  const issues = []
  const statuses = ['todo', 'in_progress', 'in_review', 'done']
  const image = await p.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 400
    canvas.height = 155
    drawCoast(canvas, false)
    return canvas.toDataURL().split(',')[1]
  })
  for (const [title, discipline, type] of [
    ['Настроить туман у восточного мыса', 'Арт', 'story'],
    ['Собрать варианты плавания у скал', 'Геймплей', 'task'],
    ['Пропадает отметка причала на карте', 'Интерфейс', 'bug'],
    ['Свет маяка в сумерках', 'Арт', 'story'],
    ['Синхронизировать волны и звук прибоя', 'Звук', 'task'],
    ['Доработать инерцию лодки', 'Геймплей', 'task'],
    ['Вылет при загрузке маяка из сохранения', 'Движок', 'bug'],
    ['Переход от шторма к штилю', 'Геймплей', 'story'],
    ['Баланс громкости в пещере', 'Звук', 'task'],
    ['Новые пиктограммы ресурсов', 'Интерфейс', 'task'],
    ['Снизить расход памяти на побережье', 'Движок', 'task'],
    ['Чайки застывают в воздухе', 'Арт', 'bug'],
  ]) {
    const i = issues.length
    let task = await api(base + '/tasks', {
      title,
      type,
      team_id,
      discipline,
      priority: ['high', 'medium', 'low'][i % 3],
      assignee_id: artists[(i + 2) % artists.length].user_id,
      version: '0.8',
      estimate: [5, 3, 2][i % 3],
      ...(i === 1 ? { block_reason: 'Нужны коллизии скал' } : {}),
    })
    const path = base + '/tasks/' + task.id
    for (const status of statuses.slice(1, 1 + Math.floor(i / 3)))
      task = await api(path + '/transitions', { status }, task.revision)
    if (i === 3) await api(path + '/attachments', { name: 'Маяк.png', content_base64: image })
    issues.push(task)
  }
  const nav = async (id) => {
    if (await p.locator('#menu').isVisible()) await click('#menu')
    await click('[data-id="' + id + '"]')
  }
  const act = (name) => '[data-action="' + name + '"]'
  const card = (i) => '[data-task="' + issues[i - 1].id + '"]'
  const link = (i) => '[data-action=open][data-id="TIDE-' + i + '"]'
  const primary = 'dialog .primary'
  const escape = () => p.keyboard.press('Escape')
  await p.reload()
  await p.waitForSelector('.ticket img')
  await p.waitForFunction(() => document.querySelector('.ticket img').naturalWidth > 0)
  assert.equal(await p.locator('.ticket').count(), 12)
  assert.equal(await p.locator('.column').count(), 4)
  await overflow()
  await screenshot('M3-board')
  console.log('Seed and board OK')
  const issue = issues[6],
    task = base + '/tasks/' + issue.id
  await click(link(7))
  await click(act('delegate'))
  await p.fill('dialog [name=goal]', 'Предложить шаги проверки загрузки сохранения у маяка.')
  await p.selectOption('dialog [name=agent_id]', { label: 'Scout' })
  await click(primary)
  await p.waitForSelector('.assignment:has-text("В очереди")')
  const job = (await api(base + '/assignments?task_id=' + issue.id)).items[0]
  const assignment = base + '/assignments/' + job.id
  const agent = (path, data, rev) => api(path, data, rev, worker.token)
  const lease = await agent(assignment + '/claim', {})
  await p.waitForSelector('.assignment:has-text("Выполняется")')
  await agent(assignment + '/submit', {
    generation: lease.generation,
    result: 'Воспроизведение требует сборку 0.8.',
  })
  const suggest = async () => {
    const snapshot = await agent(task + '/context')
    await agent(
      task + '/proposals',
      {
        assignment_id: job.id,
        evidence_ids: [snapshot.facts.find((f) => f.kind === 'title').id],
        hypothesis: 'Сбой при повторной загрузке одного сохранения.',
        missing: ['build_evidence'],
        action: { kind: 'comment.add', text: 'Загрузить сохранение у маяка дважды. Сравнить логи загрузки.' },
      },
      snapshot.revision,
    )
  }
  await suggest()
  await p.waitForSelector(act('accept'))
  await p.locator('.agents').evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await screenshot('M4-agent')
  await click(act('reject'))
  await p.fill('dialog [name=reason]', 'Сначала приложить логи')
  await click(primary)
  await p.waitForSelector('.proposal:has-text("Отклонено")')
  await suggest()
  await p.waitForSelector(act('accept'))
  await p.fill('textarea[name=body]', 'Сохранить черновик')
  await api(task, { title: issue.title + ' (Windows)' }, (await api(task)).revision, undefined, 'PATCH')
  await p.waitForSelector('.proposal:has-text("Устарело")')
  assert.equal(await p.inputValue('textarea[name=body]'), 'Сохранить черновик')
  assert.equal(await p.locator(act('accept')).count(), 0)
  await escape()
  await click(link(7))
  await suggest()
  await click(act('accept'))
  await p.waitForSelector('.proposal:has-text("Принято")')
  await p.waitForSelector('.remark:has-text("Scout · ИИ")')
  assert.match(await p.textContent('dialog'), /Предложение принято/)
  assert.match(await p.textContent('dialog'), /Предложение отклонено/)
  assert.equal((await api(task)).assignee_id, issue.assignee_id)
  await click(act('delegate'))
  await p.fill('dialog [name=goal]', 'Проверить ещё раз')
  await click(primary)
  await click(act('cancelJob'))
  await p.fill('dialog [name=reason]', 'Уже проверили')
  await click(primary)
  await p.waitForSelector('.assignment:has-text("Отменено")')
  await escape()
  console.log('A4: delegation, live proposal, refusal, stale + draft, acceptance, cancellation OK')
  const idle = () => p.waitForSelector('#app:not([aria-busy])', { state: 'attached' })
  const peer = await ctx.newPage()
  await peer.goto(url)
  await peer.waitForSelector(card(1))
  await p.bringToFront()
  await p.locator(card(1)).dragTo(p.locator(card(4)))
  const target = '[data-status=in_progress] ' + card(1)
  await p.waitForSelector(target)
  await peer.waitForSelector(target)
  assert.equal(
    await peer.locator('[data-status=in_progress] .ticket').first().getAttribute('data-task'),
    issues[0].id,
  )
  await p.locator(card(2)).dragTo(p.locator(card(11)))
  await p.waitForSelector('#content .error:focus')
  assert(await p.locator('[data-status=todo] ' + card(2)).isVisible())
  assert.equal((await api(base + '/tasks/' + issues[1].id)).status, 'todo')
  await peer.close()
  await nav('tasks')
  await idle()
  for (const [query, index] of [
    ['маяка из', 7],
    ['Windows', 7],
    ['tide-12', 12],
  ]) {
    await p.keyboard.press('/')
    await p.waitForSelector('#query:focus')
    await p.keyboard.insertText(query)
    await p.keyboard.press('Enter')
    await idle()
    await p.waitForSelector(link(index))
    assert.equal(await p.locator('.ticket').count(), 1)
    await escape()
    await idle()
  }
  await click(act('filters'))
  for (const selector of ['[name=status][value=in_review]', '[name=type][value=bug]', '[name=shared]'])
    await p.check('dialog ' + selector)
  await p.fill('[name=filterName]', 'Проверить баги')
  await click(primary)
  await p.waitForSelector('#saved')
  assert.equal(await p.locator('.ticket').count(), 1)
  await click(act('clear'))
  await idle()
  await p.selectOption('#saved', { label: 'Проверить баги · проект' })
  await idle()
  assert.equal(await p.locator('.ticket').count(), 1)
  await click(act('rows'))
  await p.waitForSelector('.list ' + link(7))
  await click(act('columns'))
  await p.waitForSelector('.kanban ' + link(7))
  await click(act('clear'))
  console.log('A3: DnD, rank on peer, invalid move rejected, search, shared filter, board/list OK')
  await nav('backlog')
  for (const name of ['Спринт 14', 'Спринт 15']) {
    await click(act('newSprint'))
    await p.fill('dialog [name=name]', name)
    await p.selectOption('dialog [name=team_id]', team_id)
    await click(primary)
    await p.waitForSelector('h2:has-text("' + name + '")')
  }
  const [first, second] = (await api(base + '/sprints')).items.sort((a, b) => a.name.localeCompare(b.name))
  for (const i of [1, 3]) {
    const move = p.locator(card(i) + ' ' + act('move'))
    await move.press('Enter')
    await p.selectOption('#moveSprint', first.id)
    if (i === 3) await p.selectOption('#position', issues[0].id)
    await p.locator(primary).press('Enter')
    await p.waitForSelector('[data-sprint="' + first.id + '"] ' + card(i))
  }
  const onFirst = (name) => act(name) + '[data-id="' + first.id + '"]'
  await click(onFirst('startSprint'))
  await p.waitForSelector(onFirst('finishSprint'))
  await click(onFirst('showSprint'))
  await p.waitForSelector('#sprint')
  assert.equal(await p.locator('.ticket').count(), 2)
  assert.equal(await p.inputValue('#sprint'), first.id)
  await nav('backlog')
  await click(onFirst('finishSprint'))
  await p.waitForSelector('dialog:has-text("Осталось 2")')
  await escape()
  await click(onFirst('finishSprint'))
  await p.selectOption('[name=target_sprint_id]', second.id)
  await click(primary)
  await p.waitForSelector('[data-sprint="' + second.id + '"] ' + card(3))
  await click(onFirst('snapshot'))
  await p.waitForSelector('dialog:has-text("TIDE-1")')
  await escape()
  await nav('versions')
  await p.waitForSelector('.plan-section:has-text("0.8")')
  await click(act('newVersion'))
  await p.fill('dialog [name=name]', '0.9')
  await click(primary)
  await p.waitForSelector('.plan-section:has-text("0.9")')
  console.log('A3: plan, order, start, scoped board, preview, cancel, close, transfer, snapshot, versions OK')
  const press = (key) => p.keyboard.press(key)
  async function tabTo(selector) {
    await idle()
    for (let n = 0; n < 75; n++) {
      if (
        await p.evaluate(
          (selector) => document.hasFocus() && document.activeElement?.matches(selector),
          selector,
        )
      )
        return
      await press('Tab')
    }
    assert.fail('Tab did not reach ' + selector)
  }
  async function keyNav(page) {
    if (await p.locator('#menu').isVisible()) {
      await tabTo('#menu')
      await press('Enter')
    }
    await tabTo('[data-id="' + page + '"]')
    await press('Enter')
    await idle()
    await p.waitForSelector('nav [aria-current][data-id="' + page + '"]', { state: 'attached' })
  }
  for (const [width, height] of [
    [1440, 940],
    [390, 844],
  ]) {
    await p.setViewportSize({ width, height })
    await nav('tasks')
    await idle()
    await overflow()
    if (width === 1440) {
      const tops = await p
        .locator('.column')
        .evaluateAll((cols) => cols.map((c) => c.getBoundingClientRect().top))
      assert.equal(new Set(tops).size, 1)
    }
    let start = performance.now()
    await keyNav('blocked')
    await p.waitForSelector('.block:has-text("Нужны коллизии скал")')
    await tabTo(link(2))
    await press('Enter')
    await p.waitForSelector('dialog:has-text("Нужны коллизии скал")')
    await overflow()
    await escape()
    await p.waitForSelector(link(2) + ':focus')
    const design = performance.now() - start
    await keyNav('tasks')
    start = performance.now()
    await press('c')
    await p.waitForSelector('[name=title]:focus')
    const title = 'Проверить эффекты дождя ' + width
    await p.keyboard.insertText(title)
    await press('Enter')
    await p.waitForSelector('dialog h1:has-text("' + title + '")')
    await tabTo('[data-form=transition] select')
    await press('ArrowDown')
    await tabTo('[data-form=transition] button.primary')
    await press('Enter')
    await idle()
    await escape()
    await p.waitForSelector('[data-status=in_progress] .ticket:has-text("' + title + '")')
    const dev = performance.now() - start
    start = performance.now()
    await keyNav('review')
    await p.waitForSelector('[data-status=in_review] .ticket')
    assert.equal(await p.locator('.ticket').count(), 3)
    await tabTo(link(7))
    await press('Enter')
    await p.waitForSelector('.agents')
    await overflow()
    await escape()
    await p.waitForSelector(link(7) + ':focus')
    const qa = performance.now() - start
    console.log(
      width,
      'automated ms: design',
      Math.round(design),
      'dev',
      Math.round(dev),
      'QA',
      Math.round(qa),
    )
  }
  await p.setViewportSize({ width: 1440, height: 940 })
  await nav('tasks')
  await idle()
  const member = artists[1]
  const actor = await request.newContext({ ignoreHTTPSErrors: true })
  try {
    const activation = await actor.post(url + '/api/v1/auth/activate', {
      headers: { 'X-Potask': '1', Origin: url },
      data: { username: 'Кирилл', code: member.code, password },
    })
    assert.equal(activation.status(), 200)
    const other = async (path, data, rev, method = rev ? 'PATCH' : 'POST') => {
      const result = await actor.fetch(url + '/api/v1' + path, {
        method,
        headers: {
          'X-Potask': '1',
          Origin: url,
          'Idempotency-Key': randomUUID(),
          ...(rev ? { 'If-Match': '"' + rev + '"' } : {}),
        },
        data,
      })
      assert(result.ok(), JSON.stringify((await result.json()).error))
    }
    const remote = base + '/tasks/' + issues[2].id
    const curr = await api(remote)
    await p.evaluate(() => {
      feed.close()
      feed.dispatchEvent(new Event('error'))
    })
    await p.waitForSelector('#offline:has-text("Нет связи")')
    await other(remote, { assignee_id: owner.user_id }, curr.revision)
    await other(remote + '/comments', { body: '@{Марина} Проверь, пожалуйста.' })
    await other(remote + '/transitions', { status: 'in_progress' }, (await api(remote)).revision, 'POST')
    await p.waitForSelector('[data-status=in_progress] ' + card(3))
    await p.waitForSelector('#offline:empty', { state: 'attached' })
    await nav('inbox')
    await idle()
    const notices = p.locator('.item:has-text("TIDE-3")')
    assert.equal(await notices.count(), 2)
    assert.equal(await notices.filter({ hasText: 'Назначение' }).count(), 1)
    assert.equal(await notices.filter({ hasText: 'Упоминание' }).count(), 1)
    await click('.item:has-text("TIDE-3") ' + act('read'))
    await idle()
    assert.equal(await notices.locator(act('read')).count(), 1)
    console.log('SSE disconnect/reconnect, notifications and read state OK')
  } finally {
    await actor.dispose()
  }
  assert.deepEqual(errors, [])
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
