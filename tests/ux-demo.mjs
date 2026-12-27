// T181 / T186. Keep the existing TIDE and exercise the separate demo across views.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { address, cli, get, patch, post, remote, withProject } from './e2e.mjs'

const { chromium } = createRequire(new URL('../web/package.json', import.meta.url))('playwright-core')
const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome' })

async function exercise({ owner, editor, file, base }) {
  const request = { name: 'Tide', key: 'TIDE2', demo: true }
  await post('/projects', owner, { ...request, demo: 'true' }, { status: 400, fail: true })
  const key = randomUUID()
  const create = () => post('/projects', owner, request, { key })
  const [demo, replay] = await Promise.all([create(), create()])
  assert(demo.demo && demo.id === replay.id)
  const project = '/projects/' + demo.id
  await get(project + '/board', editor.token, { fail: 'not_found' })
  const board = async (q = {}) => get(project + '/board?' + new URLSearchParams(q), owner)
  const initial = await board()
  assert.equal(initial.total, 8)
  const byKey = n => initial.items.find(t => t.key === 'TIDE2-' + n)
  const bug = byKey(5), example = byKey(7)
  const path = project + '/tasks/' + bug.id
  const history = async () => (await get(path + '/history', owner)).items
  assert.equal((await history()).filter(e => e.action === 'qa.select').length, 2)
  const url = 'https://' + address + '/'
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 900 } })
  ctx.setDefaultTimeout(10000)
  await ctx.addCookies([{ name: '__Host-potask', value: owner, url, secure: true, httpOnly: true, sameSite: 'Strict' }])
  const p = await ctx.newPage()
  const errors = []
  p.on('pageerror', e => errors.push(e.name))
  const idle = () => p.waitForSelector('#app:not([aria-busy])', { state: 'attached' })
  const click = async selector => {
    await idle()
    await p.locator(selector).click()
    await idle()
  }
  const action = name => click('[data-action=' + name + ']')
  const ids = result => result.items.map(t => t.id).sort()
  const compare = async (query, selector) => {
    await idle()
    const result = await board(query)
    const cliResult = cli([...remote(file), '--project', demo.id, 'task', 'search'], query)
    assert.deepEqual(ids(cliResult), ids(result))
    const links = p.locator(selector + ' [data-action=open]')
    await links.first().waitFor()
    const keys = await links.evaluateAll(nodes => nodes.map(n => n.dataset.id).sort())
    assert.deepEqual(keys, result.items.map(t => t.key).sort())
    if (selector !== '.list') {
      const shown = await p.locator(selector).evaluateAll(rows => rows.map(r => r.dataset.task).sort())
      assert.deepEqual(shown, ids(result))
    }
  }
  const checkCard = async (card, label) => {
    await click('#content [data-action=open][data-id="' + card.key + '"]')
    await p.waitForSelector('dialog[open] .demo-notice')
    assert.match(await p.innerText('.demo-notice'), label)
    assert.equal(new URL(p.url()).hash, '#/TIDE2/' + card.key)
    assert.equal((await get(project + '/tasks/' + card.key, owner)).id, card.id)
    await p.keyboard.press('Escape')
    await p.waitForSelector('dialog[open]', { state: 'detached' })
  }
  await p.goto(url + '#/TIDE2')
  await p.waitForSelector('.demo-banner')
  await checkCard(example, /без запуска агента/)
  await click('[data-action=navigate][data-id=review]')
  await compare({ status: 'in_review' }, '.ticket')
  await checkCard(bug, /Учебная история QA/)
  await click('[data-action=navigate][data-id=tasks]')
  const query = { team: bug.team_id }
  await p.selectOption('#team', query.team)
  await compare(query, '.ticket')
  await checkCard(bug, /QA/)
  await action('rows')
  await compare(query, '.list')
  await action('gantt')
  await compare(query, '.gantt-row')
  await checkCard(bug, /QA/)

  // Change sprint and dates while this browser is cut off, then reconcile.
  const nextDue = new Date(Date.parse(bug.due_date) + 86400000).toISOString().slice(0, 10)
  await ctx.setOffline(true)
  try {
    const next = await post(project + '/sprints', owner, { name: 'Next', team_id: query.team })
    await post(path + '/move', owner, { sprint_id: next.id }, { revision: (await board()).revision })
    const before = await get(path, owner)
    await patch(path, owner, { due_date: nextDue }, before.revision)
    assert((await history()).some(e => e.action === 'task.move' &&
      e.details.from_sprint_id === bug.sprint_id && e.details.sprint_id === next.id))
    const after = (await board(query)).items.find(t => t.id === bug.id)
    assert.equal(after.sprint_id, next.id)
    assert.equal(after.due_date, nextDue)
    await action('refresh')
    await p.waitForSelector('[data-action=retryRead]')
  } finally {
    await ctx.setOffline(false)
  }
  await click('[data-action=retryRead]:visible >> nth=0')
  await compare(query, '.gantt-row')
  await click('.gantt-dates[data-id="' + bug.id + '"]')
  assert.equal(await p.inputValue('[data-form=dates] [name=due_date]'), nextDue)
  await p.keyboard.press('Escape')
  await action('columns')
  await compare(query, '.ticket')
  await click('.demo-banner a')
  await p.waitForSelector('.project-choices')
  assert.equal(await p.locator('.demo-banner').count(), 0)
  assert.equal(await p.locator('.project-choices a').count(), 3)
  await click('.project-choices a[href="#/TIDE"]')
  await p.waitForSelector('.crumb:has-text("TIDE")')
  assert.equal(await p.locator('.demo-banner').count(), 0)
  assert.equal((await get(base + '/board', owner)).total, 0)
  assert.equal((await board()).total, 8)
  assert.deepEqual(errors, [])
  await ctx.close()
  console.log('T181/T186 demo OK: project isolation, QA, CLI and three views, sprint and dates, reconnect, exit')
}
try {
  await withProject(exercise, process.argv[2] ? resolve(process.argv[2]) : undefined)
} finally {
  await browser.close()
}
