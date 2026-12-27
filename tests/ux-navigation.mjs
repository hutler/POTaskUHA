// F18.3.3. Standalone TLS server, synthetic tasks, real Chrome and independent identities.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { address, get, guardSecret, patch, post, withProject } from './e2e.mjs'

const { chromium } = createRequire(new URL('../web/package.json', import.meta.url))('playwright-core')
const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome' })
const errors = []
async function tab(token, width, path = 'TIDE') {
  const url = 'https://' + address + '/'
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width, height: 820 } })
  ctx.setDefaultTimeout(7500)
  await ctx.addCookies([{ name: '__Host-potask', value: token, url, secure: true, httpOnly: true, sameSite: 'Strict' }])
  const p = await ctx.newPage()
  p.on('pageerror', e => errors.push(e.message))
  await p.goto(url + '#/' + path)
  await idle(p)
  return p
}
const idle = p => p.waitForSelector('#app:not([aria-busy])', { state: 'attached' })
async function press(p, selector) {
  await idle(p)
  await p.locator(selector).press('Enter')
  await idle(p)
}
async function overflow(p) {
  assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
    (!document.querySelector('dialog[open]') ||
      document.querySelector('dialog').scrollWidth <= document.querySelector('dialog').clientWidth)))
}
const scroll = p => p.evaluate(() => {
  const chart = document.querySelector('.gantt-scroll')
  return [window.scrollY, chart?.scrollTop, chart?.scrollLeft]
})
async function run({ owner, base, noAccess, editor }) {
  const empty = await tab(owner, 390)
  await empty.waitForSelector('.empty [data-action=create]')
  await empty.context().close()
  for (const [prefix, title] of [[base, 'Imported public'], [noAccess, 'Restricted marker']]) {
    const preview = { source: 'jira', csv: 'Issue id,Issue key,Summary\n11,OLD-11,' + title, mapping: {} }
    const plan = await post(prefix + '/imports/plan', owner, preview)
    await post(prefix + '/imports/' + plan.plan_id + '/apply', owner, { ...preview, confirmation: plan.confirmation })
  }
  const tasks = []
  for (let i = 0; i < 22; i++)
    tasks.push(await post(base + '/tasks', owner, { title: 'Tidal wave ' + i, version: 'July', discipline: 'Звук' }))
  await post(base + '/tasks', owner, { title: 'Tidal unrelated', discipline: 'Арт' })
  for (const width of [1440, 390]) {
    const p = await tab(owner, width)
    const target = tasks[width === 390 ? 16 : 15]
    const path = base + '/tasks/' + target.id
    const row = '#content [data-action=open][data-id="' + target.key + '"]'
    const sameTask = async () => assert.equal(
      await p.locator(row).evaluate(el => el.closest('[data-task]').dataset.task), target.id)
    if (width === 1440) {
      const tops = await p.locator('.column').evaluateAll(cols => cols.map(col => col.offsetTop))
      assert.equal(tops.length, 4)
      assert.equal(new Set(tops).size, 1)
    }
    await press(p, '[data-action=filters]')
    await p.fill('[data-form=filters] [name=q]', 'unmatched-phrase')
    await press(p, '[data-form=filters] .primary')
    assert.equal(await p.locator('.empty [data-action=create]').count(), 0)
    await press(p, '[data-action=resetSearch]')
    await p.selectOption('#discipline', 'Звук')
    await idle(p)
    await p.fill('#query', 'Tidal')
    await press(p, '#query')
    // Disconnect background refresh to force a deterministic optimistic concurrency collision.
    await p.evaluate(() => stopLive())
    const assertFilter = async () => {
      assert.equal(await p.inputValue('#query'), 'Tidal')
      assert.equal(await p.inputValue('#discipline'), 'Звук')
      assert.equal(await p.locator('#content [data-action=open]').count(), tasks.length)
      await overflow(p)
    }
    await assertFilter()
    await sameTask()
    await p.route('**/tasks/' + target.key, route => route.abort(), { times: 1 })
    await press(p, row)
    await p.waitForSelector('.error:has-text("Нет связи")')
    await press(p, '.error [data-action=retryRead]')
    await p.waitForSelector('dialog[open] h1')
    await p.keyboard.press('Escape')
    await p.waitForSelector(row + ':focus')
    assert(await p.locator(row).evaluate(el => el.matches(':focus-visible') && parseFloat(getComputedStyle(el).outlineWidth) > 0))
    assert.equal(await p.textContent('#content > .error'), '')
    await p.locator(row).evaluate(el => el.scrollIntoView({ block: 'center' }))
    const before = await scroll(p)
    assert(before[0] > 0)
    await press(p, row)
    const transition = '[data-form=transition]'
    await p.selectOption(transition + ' [name=status]', 'in_progress')
    const initial = await get(path, owner)
    await patch(path, editor.token, { title: 'Tidal changed ' + width }, initial.revision)
    await press(p, transition + ' .primary')
    await p.waitForSelector(transition + ' .warning:focus')
    assert.match(await p.textContent(transition + ' .warning'), /Tidal changed/)
    assert.equal(await p.inputValue(transition + ' [name=status]'), 'in_progress')
    assert.equal((await get(path, owner)).status, 'todo')
    await overflow(p)
    // Drop the first read *after* the acknowledged transition. A retry may only read.
    await p.route('**/board?*', route => route.abort(), { times: 1 })
    let writes = 0
    p.on('request', request => {
      if (request.method() === 'POST' && request.url().endsWith('/transitions')) writes++
    })
    await press(p, transition + ' .primary')
    await p.waitForSelector('dialog .error:has-text("Изменения сохранены")')
    assert(await p.isDisabled(transition + ' .primary'))
    await press(p, 'dialog .error button:focus')
    assert.equal(writes, 1)
    assert.equal((await get(path, owner)).status, 'in_progress')
    const events = (await get(path + '/history', owner)).items
    assert.equal(events.filter(e => e.action === 'task.transition').length, 1)
    await p.keyboard.press('Escape')
    await p.waitForSelector(row + ':focus')
    await assertFilter()
    assert.deepEqual(await scroll(p), before)
    await press(p, '[data-action=rows]')
    await assertFilter()
    await press(p, row)
    assert.equal(new URL(p.url()).hash, '#/TIDE/' + target.key)
    await p.keyboard.press('Escape')
    await p.waitForSelector(row + ':focus')
    await press(p, '[data-action=gantt]')
    await assertFilter()
    await sameTask()
    const dates = '.gantt-dates[data-id="' + target.id + '"]'
    await p.locator(dates).focus()
    await p.locator('.gantt-scroll').evaluate(chart => chart.scrollLeft = 340)
    const chart = await scroll(p)
    assert(chart[2] > 0)
    await press(p, dates)
    await p.fill('[data-form=dates] [name=start_date]', '2028-07-14')
    await p.fill('[data-form=dates] [name=due_date]', '2028-07-17')
    await press(p, '[data-form=dates] .primary')
    await p.waitForSelector(dates + ':focus')
    assert.deepEqual(await scroll(p), chart)
    assert.equal((await get(path, owner)).due_date, '2028-07-17')
    await press(p, '[data-action=columns]')
    await assertFilter()
    await sameTask()
    await press(p, '[data-action=move][data-id="' + target.id + '"]')
    await p.selectOption('[data-form=move] [name=status]', 'in_review')
    await patch(path, editor.token, { title: 'Tidal peer ' + width }, (await get(path, owner)).revision)
    await press(p, '[data-form=move] .primary')
    await p.waitForSelector('[data-form=move] .warning:focus')
    assert.equal(await p.inputValue('[data-form=move] [name=status]'), 'in_review')
    assert.equal((await get(path, owner)).status, 'in_progress')
    await press(p, '[data-form=move] .primary')
    await p.waitForSelector('[data-action=move][data-id="' + target.id + '"]:focus')
    assert.equal((await get(path, owner)).status, 'in_review')
    await p.context().close()
    console.log('T182 · ' + width + ' px · board, list, Gantt, filters, focus, retry and conflicts OK')
  }
  const username = 'spectator'
  const { code } = await post(base + '/members', owner, { username, role: 'viewer' })
  const password = randomUUID()
  guardSecret(code)
  guardSecret(password)
  const { token } = await post('/auth/activate', null, { username, password, code })
  guardSecret(token)
  const v = await tab(token, 390, 'TIDE/OLD-11')
  await v.waitForSelector('dialog .old-keys')
  assert.equal(await v.textContent('dialog h1'), 'Imported public')
  assert.equal(await v.locator('dialog form,[data-action=move],[data-action=create]').count(), 0)
  await v.keyboard.press('Escape')
  await press(v, '[data-action=gantt]')
  assert.equal(await v.locator('[data-action=dates],[draggable=true]').count(), 0)
  await patch(base + '/tasks/' + tasks[0].id, token, { title: 'Denied' }, tasks[0].revision, { fail: 'forbidden' })
  await get(noAccess + '/tasks/OLD-11', token, { fail: 'not_found' })
  await v.goto('https://' + address + '/#/OTHER/OLD-11')
  await v.waitForSelector('.error:has-text("недоступен")')
  assert.equal(await v.locator('dialog[open],.gantt-scroll').count(), 0)
  assert(!((await v.textContent('body')).includes('Restricted marker')))
  await v.context().close()
  assert.deepEqual(errors, [])
  console.log('T182 · viewer, scoped Jira alias, denied project and write OK')
}
try {
  await withProject(run, process.argv[2] ? resolve(process.argv[2]) : undefined)
} finally {
  await browser.close()
}
