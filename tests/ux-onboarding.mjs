// Real HTTPS tracker, ephemeral browser profiles. Never save a trace or screenshot of credentials.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const { chromium } = createRequire(new URL('../web/package.json', import.meta.url))('playwright-core')
const source = resolve(process.argv[2] || (process.platform === 'win32' ? 'target/debug/potask.exe' : 'target/debug/potask'))
const cwd = mkdtempSync(join(tmpdir(), 'potask-first-run-'))
const bin = join(cwd, basename(source))
const password = randomUUID()
const privateValues = [password]
let server, browser, url
let phase = 'server startup'
let clientErrors = 0

async function profile() {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 900 } })
  ctx.setDefaultTimeout(10000)
  ctx.on('page', (page) => page.on('pageerror', () => clientErrors++))
  ctx.on('request', (req) => {
    if (privateValues.some((value) => req.url().includes(value))) clientErrors++
  })
  return ctx.newPage()
}
async function click(page, selector) {
  await page.waitForSelector('#app:not([aria-busy])', { state: 'attached' })
  await page.locator(selector).click()
}
async function auth(page, username, code, secret = password) {
  if (code && !await page.locator('[name=code]').count()) await click(page, '[data-action=activate]')
  if (code) await page.fill('#auth [name=code]', code)
  await page.fill('#auth [name=username]', username)
  await page.fill('#auth [name=password]', secret)
  await click(page, '#auth .accent')
}
async function checkPrivate(page) {
  const data = await page.evaluate(() =>
    JSON.stringify([location.href, { ...localStorage }, { ...sessionStorage }, document.body.outerHTML]))
  assert(!privateValues.some((value) => data.includes(value)))
  for (const cookie of await page.context().cookies(url)) {
    if (cookie.name === '__Host-potask') assert(cookie.httpOnly && cookie.secure && !data.includes(cookie.value))
  }
}
async function api(page, path, data) {
  const response = await page.context().request.fetch(url + '/api/v1' + path, {
    method: data ? 'POST' : 'GET',
    headers: { Origin: url, 'X-Potask': '1', 'Idempotency-Key': randomUUID() }, data,
  })
  if (data) return response.status()
  assert(response.ok())
  return (await response.json()).data
}
async function discardResponse(page, path) {
  let commits = 0
  await page.route(url + '/api/v1' + path, async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    const result = await route.fetch()
    if (result.ok()) commits++
    await route.abort('failed')
  })
  return () => assert.equal(commits, 1)
}
async function compact(page) {
  await page.setViewportSize({ width: 390, height: 844 })
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.setViewportSize({ width: 1440, height: 900 })
}

try {
  copyFileSync(source, bin)
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const host = '127.0.0.1:' + probe.address().port
  await new Promise((resolve) => probe.close(resolve))
  url = 'https://' + host
  const args = ['--listen', host]
  const opts = { cwd, windowsHide: true, stdio: 'ignore' }
  const local = cmd => JSON.parse(execFileSync(bin, [...args, cmd], { cwd, windowsHide: true, encoding: 'utf8' }))
  const first = local('init')
  const pem = readFileSync(join(cwd, '.potask/cert.pem'))
  const fingerprint = new X509Certificate(pem).fingerprint256.replaceAll(':', '').toLowerCase()
  const doctor = local('doctor')
  assert.equal(doctor.listen, host)
  for (const result of [first, local('init'), doctor]) {
    assert.equal(result.cert_der_sha256, fingerprint)
    assert.equal(result.cert_pem_sha256, createHash('sha256').update(pem).digest('hex'))
  }
  const initial = readFileSync(join(cwd, '.potask/activation.txt'), 'utf8').trim()
  execFileSync(bin, [...args, 'activation', 'renew', '--out', 'owner.token'], opts)
  const code = readFileSync(join(cwd, 'owner.token'), 'utf8').trim()
  privateValues.push(initial, code)
  server = spawn(bin, [...args, 'serve'], opts)
  browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome' })
  const owner = await profile()
  for (let i = 0; ; ++i) {
    try {
      await owner.goto(url)
      break
    } catch (error) {
      if (i === 10 || server.exitCode !== null || !error.message.includes('ERR_CONNECTION_REFUSED')) throw error
      await sleep(125)
    }
  }

  phase = 'renewed owner code and one-time activation'
  await auth(owner, 'studio', initial)
  await owner.waitForSelector('#auth .error:not(:empty)')
  assert(!await owner.inputValue('[name=code]') && !await owner.inputValue('[name=password]'))
  await checkPrivate(owner)
  await auth(owner, 'studio', code)
  await owner.waitForSelector('[data-setup=blank]')
  await checkPrivate(owner)
  const guest = await profile()
  await guest.goto(url)
  await auth(guest, 'duplicate', code)
  await guest.waitForSelector('#auth .error:not(:empty)')
  await checkPrivate(guest)
  await guest.context().close()

  phase = 'skip, resume and narrow viewport'
  await compact(owner)
  await click(owner, '[data-setup=skip]')
  await owner.reload()
  await click(owner, '[data-setup=resume]')
  const other = await owner.context().newPage()
  await other.goto(url)
  const keys = []
  for (const page of [owner, other]) {
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url() === url + '/api/v1/projects')
        keys.push(req.headers()['idempotency-key'])
    })
    await click(page, '[data-setup=blank]')
    await page.fill('dialog [name=name]', 'Real project')
    await page.fill('dialog [name=key]', 'tide')
  }
  phase = 'same project in two tabs'
  await Promise.all([owner, other].map((page) => click(page, 'dialog .primary')))
  for (const page of [owner, other]) await page.waitForSelector('[data-setup=task]')
  assert(keys.length === 2 && keys[0] && keys[0] === keys[1])
  const list = (await api(owner, '/projects')).items
  assert(list.length === 1 && list[0].key === 'TIDE' && !list[0].demo)
  const base = '/projects/' + list[0].id
  await other.close()

  phase = 'first task with lost response'
  await owner.reload()
  const taskCommitted = await discardResponse(owner, base + '/tasks')
  await click(owner, '[data-setup=task]')
  await owner.fill('dialog [name=title]', 'Light the pier')
  await click(owner, 'dialog .primary')
  await owner.waitForSelector('[data-id="TIDE-1"]')
  taskCommitted()
  await owner.reload()
  await owner.waitForSelector('[data-id="TIDE-1"]')
  assert.equal(await owner.locator('[data-setup=task]').count(), 0)
  assert.equal((await api(owner, base + '/board')).total, 1)
  await compact(owner)

  phase = 'optional team and interrupted invitation'
  await click(owner, '[data-setup=team]')
  await owner.fill('dialog [name=name]', 'Art')
  await click(owner, 'dialog .primary')
  await click(owner, '[data-setup=invite]')
  await owner.fill('dialog [name=username]', 'observer')
  await owner.reload()
  await click(owner, '[data-action=logout]')
  await auth(owner, 'studio')
  await owner.waitForSelector('[data-id="TIDE-1"]')
  assert.equal((await api(owner, base + '/members')).items.length, 1)
  await click(owner, '[data-setup=invite]')
  await owner.fill('dialog [name=username]', 'observer')
  await owner.selectOption('dialog [name=role]', 'viewer')
  await click(owner, 'dialog .primary')
  const invite = await owner.innerText('.setup-code')
  assert(invite.length > 10)
  privateValues.push(invite)
  await click(owner, 'dialog .primary')
  await owner.reload()
  await owner.waitForSelector('[data-id="TIDE-1"]')
  assert.equal(await owner.locator('[data-setup=invite]').count(), 0)
  await checkPrivate(owner)
  const [team] = (await api(owner, base + '/teams')).items
  const viewer = (await api(owner, base + '/members')).items.find((member) => member.username === 'observer')
  assert(viewer.role === 'viewer' && viewer.team_id === team.id)
  phase = 'board filter across setup toggle'
  await click(owner, '[data-action=bugs]')
  await owner.waitForSelector('[data-action=bugs][aria-pressed=true]')
  await click(owner, '[data-setup=skip]')
  await owner.waitForSelector('[data-action=bugs][aria-pressed=true]')
  await click(owner, '[data-setup=welcome]')
  await click(owner, '[data-setup=resume]')
  await owner.waitForSelector('[data-action=bugs][aria-pressed=true]')
  await click(owner, '[data-action=clear]')
  await click(owner, '[data-setup=skip]')
  await owner.reload()
  await owner.waitForSelector('[data-id="TIDE-1"]')
  assert.equal(await owner.locator('.setup-guide').count(), 0)
  phase = 'restart on a short screen'
  await owner.setViewportSize({ width: 1120, height: 600 })
  assert(await owner.locator('#rail [data-setup=welcome]').evaluate((el) => {
    const rect = el.getBoundingClientRect()
    return rect.top >= 0 && rect.bottom <= innerHeight && rect.height > 0
  }))
  await click(owner, '[data-setup=welcome]')
  await click(owner, '[data-setup=resume]')
  await owner.waitForSelector('.setup-guide')
  await owner.setViewportSize({ width: 1440, height: 900 })

  phase = 'viewer permissions in UI and API'
  const reader = await profile()
  await reader.goto(url)
  const viewerPassword = randomUUID()
  privateValues.push(viewerPassword)
  await auth(reader, 'observer', invite, viewerPassword)
  await reader.waitForSelector('[data-id="TIDE-1"]')
  await checkPrivate(reader)
  assert.equal(await reader.locator('[data-setup], [data-action=project], [data-action=create]').count(), 0)
  const denied = await api(reader, '/projects', { key: 'NOTMINE', name: 'No', demo: true })
  phase += ' (HTTP ' + denied + ')'
  assert.equal(denied, 403)
  assert.equal(await api(reader, base + '/members', { username: 'nope', role: 'owner' }), 403)
  await reader.context().close()

  phase = 'occupied TIDE and lost demo response'
  await click(owner, '[data-setup=welcome]')
  await click(owner, '[data-setup=demo]')
  await click(owner, 'dialog .primary')
  await owner.waitForSelector('dialog .error:not(:empty)')
  assert.equal(await owner.inputValue('dialog [name=key]'), 'TIDE2')
  const demoCommitted = await discardResponse(owner, '/projects')
  await click(owner, 'dialog .primary')
  await owner.waitForSelector('.demo-banner')
  demoCommitted()
  assert(keys.length === 3 && keys[2] !== keys[0])
  const projects = (await api(owner, '/projects')).items
  assert.equal(projects.length, 2)
  assert(projects.some((p) => p.id === list[0].id && p.key === 'TIDE' && !p.demo))
  assert(projects.some((p) => p.key === 'TIDE2' && p.demo))
  assert.equal((await api(owner, base + '/board')).total, 1)
  await checkPrivate(owner)

  phase = 'lost invitation code and optional team'
  await owner.unroute(url + '/api/v1/projects')
  await click(owner, '[data-setup=welcome]')
  await click(owner, '[data-setup=blank]')
  await owner.fill('dialog [name=name]', 'Sandbox')
  await owner.fill('dialog [name=key]', 'LAB')
  await click(owner, 'dialog .primary')
  await owner.waitForSelector('[data-setup=invite]')
  const lab = (await api(owner, '/projects')).items.find((p) => p.key === 'LAB')
  const members = '/projects/' + lab.id + '/members'
  const inviteCommitted = await discardResponse(owner, members)
  await click(owner, '[data-setup=invite]')
  await owner.fill('dialog [name=username]', 'new-artist')
  await click(owner, 'dialog .primary')
  await owner.waitForSelector('dialog p:has-text("выдать новый код")')
  inviteCommitted()
  assert.equal(await owner.locator('dialog code').count(), 0)
  await owner.reload()
  await owner.waitForSelector('[data-setup=task]')
  assert.equal(await owner.locator('[data-setup=invite]').count(), 0)
  assert.equal((await api(owner, members)).items.length, 2)
  await checkPrivate(owner)

  phase = 'reissue through Team after lost invitation'
  await owner.unroute(url + '/api/v1' + members)
  await click(owner, '[data-id=people]')
  await click(owner, '.item:has-text("new-artist") [data-action=member]')
  await click(owner, 'dialog .primary')
  const renewed = await owner.innerText('dialog code')
  assert(renewed.length > 10)
  privateValues.push(renewed)
  await click(owner, 'dialog [data-action=close]')
  await checkPrivate(owner)
  const artist = await profile()
  await artist.goto(url)
  const artistPassword = randomUUID()
  privateValues.push(artistPassword)
  await auth(artist, 'new-artist', renewed, artistPassword)
  await artist.waitForSelector('#projects')
  const access = (await api(artist, '/projects')).items
  assert(access.length === 1 && access[0].id === lab.id && access[0].role === 'viewer')
  assert.equal((await api(owner, members)).items.length, 2)
  await checkPrivate(artist)
  assert.equal(clientErrors, 0)
  console.log('Onboarding OK: activation, two tabs, recovery, filters, task, team, invite reissue, viewer, TIDE conflict')
} catch (error) {
  // Playwright diagnostics can include the value passed to fill().
  const line = error.stack?.match(/ux-onboarding\.mjs:(\d+)/)?.[1]
  throw new Error('Onboarding failed during ' + phase + (line ? ' at line ' + line : ''))
} finally {
  await browser?.close()
  if (server && server.exitCode === null) {
    const closed = once(server, 'exit')
    server.kill()
    await closed
  }
  rmSync(cwd, { recursive: true, force: true, maxRetries: 4 })
}
