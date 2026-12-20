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
  await screenshot('signin')
  await click('[data-action=activate]')
  await p.fill('[name=code]', code)
  await p.fill('[name=username]', 'tide-admin')
  await p.fill('[name=password]', password)
  await click('#auth .accent')
  await p.waitForSelector('[data-action=project]')
  await click('[data-action=project]')
  await p.fill('dialog [name=name]', 'Tide')
  await p.fill('dialog [name=key]', 'tide')
  await click('dialog .primary')
  await p.waitForSelector('[data-action=create]')
  await screenshot('workspace')
  await click('[data-id=people]')
  await click('[data-action=team]')
  await p.fill('dialog [name=name]', 'Открытый мир')
  await click('dialog .primary')
  await click('[data-action=member]')
  await p.fill('dialog [name=username]', 'tide-artist')
  await p.selectOption('dialog [name=role]', 'viewer')
  await p.selectOption('dialog [name=team_id]', { label: 'Открытый мир' })
  await click('dialog .primary')
  await p.waitForSelector('dialog code')
  const invite = await p.innerText('dialog code')
  await p.keyboard.press('Escape')
  const reader = await browser.newPage({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 } })
  reader.setDefaultTimeout(7500)
  await reader.goto(url)
  await click('[data-action=activate]', reader)
  await reader.fill('[name=code]', invite)
  await reader.fill('[name=username]', 'tide-artist')
  await reader.fill('[name=password]', randomUUID())
  await click('#auth .accent', reader)
  await reader.waitForSelector('#team')
  assert.equal(await reader.locator('[data-action=create]').count(), 0)
  await click('.item:has-text("tide-artist") button')
  await p.selectOption('dialog [name=role]', 'member')
  await click('dialog .primary')
  await p.waitForSelector('.item:has-text("tide-artist"):has-text("Участник")')
  if (await p.locator('dialog code').isVisible()) await p.keyboard.press('Escape')
  await click('[data-id=tasks]')
  await p.selectOption('#team', { label: 'Открытый мир' })
  console.log('activation, project, team, members, role changes OK')
  await p.keyboard.press('Escape')
  await click('[data-action=create]')
  const title = 'Вылет при загрузке маяка из сохранения'
  await p.fill('[name=title]', title)
  await p.selectOption('[name=type]', 'bug')
  await p.selectOption('[name=assignee_id]', { label: 'tide-artist' })
  await p.fill('[name=steps]', 'Загрузить сохранение')
  await p.fill('[name=description]', '<img src=x onerror=alert(1)>')
  await click('dialog .primary')
  await p.waitForSelector('dialog h1')
  assert.equal(await p.locator('dialog .prose img').count(), 0)
  const keyURL = p.url()
  assert.match(keyURL, /#\/TIDE\/TIDE-1$/)
  await p.selectOption('[name=status]', 'in_progress')
  await click('[data-form=transition] button.primary')
  await p.waitForSelector('dialog .subtle:has-text("v2")')
  await p.fill('textarea[name=body]', 'Смотрю <script>bad()</script>')
  await p.selectOption('#mention', { label: 'tide-artist' })
  assert.match(await p.inputValue('textarea[name=body]'), /@\{tide-artist\}/)
  await click('[data-form=comment] button')
  await click('[data-action=editComment]')
  await p.fill('textarea[name=body]', 'Проверить также на Win64')
  await click('dialog .primary')
  await p.waitForSelector('.remark:has-text("Win64")')
  await click('[data-action=edit]')
  await p.fill(
    '[name=description]',
    'После автосохранения на лестнице игра закрывается при повторной загрузке. Проверить три загрузки подряд.',
  )
  await p.fill(
    '[name=steps]',
    'Войти в маяк, подняться по лестнице и дождаться автосохранения. Загрузить этот слот ещё раз.',
  )
  await p.fill('[name=platform]', 'Win64')
  await p.selectOption('[name=priority]', 'high')
  await click('dialog .primary')
  await p.waitForSelector('dialog h1')
  const png = Buffer.from(
    await p.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 240
      canvas.height = 96
      drawCoast(canvas, false)
      return canvas.toDataURL().split(',')[1]
    }),
    'base64',
  )
  await p.setInputFiles('#attachment', { name: 'lighthouse.png', mimeType: 'image/png', buffer: png })
  await p.waitForSelector('dialog img')
  await p.waitForFunction(() => document.querySelector('dialog img')?.naturalWidth > 0)
  await click('dialog summary')
  assert.match(await p.innerText('dialog details'), /Смена статуса[\s\S]*К работе → В работе/)
  assert.match(await p.innerText('dialog details'), /Добавление файла[\s\S]*lighthouse.png/)
  await click('dialog summary')
  await screenshot('detail')
  await p.keyboard.press('Escape')
  await p.waitForSelector('dialog', { state: 'hidden' })
  await click('.task-row')
  await p.waitForSelector('dialog h1')
  await p.keyboard.press('Escape')
  assert(await p.locator('.task-row').evaluate((el) => el === document.activeElement))
  await p.keyboard.press('c')
  await p.fill('input[name=title]', 'Освещение у маяка')
  await p.keyboard.press('Enter')
  await p.waitForSelector('[data-form=link]')
  await p.selectOption('[name=target_id]', { index: 1 })
  await click('[data-form=link] button')
  await click('[data-action=unlink]')
  await click('dialog button.primary')
  await p.waitForSelector('dialog h1')
  await p.keyboard.press('Escape')
  await p.waitForSelector('.task-row')
  await screenshot('tasks')
  if (process.env.UX_SCREENSHOTS) {
    const project = (await (await ctx.request.get(url + '/api/v1/projects')).json()).data.items[0]
    for (const [type, title, discipline] of [
      ['story', 'Показать запас кислорода под водой', 'Интерфейс'],
      ['task', 'Озвучить запуск генератора', 'Звук'],
      ['task', 'Настроить отдачу сигнального пистолета', 'Геймплей'],
      ['bug', 'Убрать рывок камеры у лодки', 'Геймплей'],
      ['epic', 'Проложить маршрут от бухты к маяку', 'Дизайн'],
      ['task', 'Добавить шум прибоя у скал', 'Звук'],
      ['task', 'Синхронизировать волны в кооперативе', 'Движок'],
    ]) {
      const response = await ctx.request.post(url + '/api/v1/projects/' + project.id + '/tasks', {
        headers: { 'X-Potask': '1', 'Idempotency-Key': randomUUID() },
        data: { type, title, discipline },
      })
      assert(response.ok())
    }
    await p.goto(url)
    await click('[data-id="TIDE-1"]')
    await p.waitForFunction(() => document.querySelector('dialog img')?.naturalWidth > 0)
    await screenshot('M2-card')
  }
  console.log('bug, transition, safe text, comments, attachment, keyboard, links OK')
  await p.goto(keyURL)
  await click('[data-action=edit]')
  await p.fill('input[name=title]', 'Локальный черновик')
  const other = await ctx.newPage()
  await other.goto(keyURL)
  await click('[data-action=edit]', other)
  await other.fill('input[name=title]', 'Новая версия')
  await click('dialog .primary', other)
  await other.waitForSelector('dialog h1:has-text("Новая версия")')
  await click('dialog .primary')
  await p.waitForSelector('#comparison:has-text("Новая версия")')
  assert.equal(await p.inputValue('input[name=title]'), 'Локальный черновик')
  await click('dialog .primary')
  await p.waitForSelector('dialog h1:has-text("Локальный черновик")')
  await p.setViewportSize({ width: 390, height: 844 })
  await overflow()
  await screenshot('mobile')
  await p.keyboard.press('Escape')
  await overflow()
  assert.equal(await p.evaluate(() => localStorage.length), 0)
  await click('#menu')
  await click('[data-action=logout]')
  await p.waitForSelector('#auth')
  await other.waitForSelector('#auth')
  await p.fill('[name=username]', 'tide-admin')
  await p.fill('[name=password]', password)
  await click('#auth .accent')
  await p.waitForSelector('.task-row')
  await reader.reload()
  await reader.waitForSelector('[data-action=create]')
  await click('[data-id="TIDE-1"]', reader)
  await reader.waitForSelector('dialog h1')
  await reader.keyboard.press('Escape')
  assert(await reader.locator('[data-id="TIDE-1"]').evaluate((el) => el === document.activeElement))
  await click('#menu')
  await click('[data-id=people]')
  await click('.item:has-text("tide-artist") button')
  await click('[data-action=revoke]')
  await click('dialog button.primary')
  await p.waitForSelector('.item:has-text("tide-artist")', { state: 'detached' })
  await click('[data-action=refresh]', reader)
  await reader.waitForSelector('.task-row', { state: 'detached' })
  assert(!(await reader.textContent('body')).includes('Локальный черновик'))
  await reader.close()
  assert.deepEqual(errors, [])
  console.log('conflict, 390/1440, shared logout, login, viewer, access revocation OK')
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
