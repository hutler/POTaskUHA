// Isolated T036 workstation. Only a human observer can record a completed route.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { release } from 'node:os'
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline/promises'
import { address, get, post, send, withProject } from './e2e.mjs'

const { chromium } = createRequire(new URL('../web/package.json', import.meta.url))('playwright-core')
const binary = resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) ??
  ('target/debug/potask' + (process.platform === 'win32' ? '.exe' : '')))
const quarry = process.argv.includes('--quarry')
const scenes = quarry
  ? ['Пыль над карьером', 'Гул дизеля', 'Анимация ворот шахты', 'Освещение тоннеля',
     'Текстуры вагонетки', 'Вывеска у въезда', 'Камера в кабине', 'Шаги на щебне']
  : ['Отражение неона в воде', 'Гул буксира', 'Анимация подъёмного моста', 'Дым из трубы',
     'Лодка на дальней пристани', 'Граница тумана', 'Поворот камеры', 'Музыка в порту']
const reason = quarry ? 'Не утверждена ширина проезда' : 'Не утверждена высота пролёта'
const requestTitle = quarry ? 'Починить управление подъёмником' : 'Починить управление краном'
const scenarios = {
  design: `Узнайте, что мешает закончить задачу «${scenes[2]}».`,
  dev: `Заведите задачу «${requestTitle}» и покажите, что уже работаете над ней.`,
  qa: 'Покажите только те карточки, которые ждут проверки.',
}
const smoke = process.env.CI === 'true' || !process.stdin.isTTY || process.argv.includes('--smoke')
const terminal = smoke ? null : createInterface({ input: process.stdin, output: process.stdout })

async function answer(prompt, valid) {
  while (true) {
    const value = (await terminal.question(prompt)).trim().toLowerCase()
    if (valid(value)) return value
    console.log('Выберите один из предложенных вариантов.')
  }
}

async function checkOther(browser, { owner, base, noAccess }) {
  const username = 'other-reader'
  const { code } = await post(noAccess + '/members', owner, { username, role: 'viewer' })
  const { token } = await post('/auth/activate', null, { username, code, password: randomUUID() })
  await get(base + '/tasks', token, { fail: 'not_found' })
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true })
  try {
    const url = 'https://' + address + '/'
    await ctx.addCookies([{ name: '__Host-potask', value: token, url, secure: true, httpOnly: true, sameSite: 'Strict' }])
    const page = await ctx.newPage()
    await page.goto(url + '#/OTHER')
    await page.waitForSelector('#app:not([aria-busy]) #projects')
    assert.deepEqual(await page.locator('#projects option').evaluateAll(options => options.map(o => o.value)), ['OTHER'])
    assert.equal(await page.locator('.ticket').count(), 0)
  } finally { await ctx.close() }
}

async function run(browser, fixture, role, build) {
  const { base, owner, noAccess, p } = fixture
  const name = 'role-' + role
  const { code } = await post(base + '/members', owner, { username: name, role: role === 'qa' ? 'qa' : 'member' })
  const { token } = await post('/auth/activate', null, { username: name, code, password: randomUUID() })
  assert.deepEqual((await get('/projects', token)).items.map(item => item.id), [p.id])
  await get(noAccess + '/tasks', token, { fail: 'not_found' })
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 940 } })
  try {
    const url = 'https://' + address + '/'
    await ctx.addCookies([{ name: '__Host-potask', value: token, url, secure: true, httpOnly: true, sameSite: 'Strict' }])
    const page = await ctx.newPage()
    if (terminal) {
      console.log(scenarios[role])
      await terminal.question('Нажмите Enter, чтобы открыть проект и начать наблюдение. ')
    }
    await page.goto(url + '#/TIDE')
    await page.waitForSelector('#app:not([aria-busy]) .ticket')
    const board_ready_at = new Date().toISOString()
    const start = performance.now()
    assert.equal(await page.locator('.ticket').count(), 8)
    if (!terminal) {
      assert.equal(await page.locator('.ticket').filter({ hasText: reason }).count(), 1)
      const state = (await get(base + '/board', token)).counts
      assert.deepEqual(state, { todo: 2, in_progress: 2, in_review: 2, done: 2 })
      await page.setViewportSize({ width: 390, height: 844 })
      await page.waitForSelector('.ticket')
      return
    }
    await terminal.question('Enter после ответа участника или остановки испытания. ')
    const seconds = Math.ceil(performance.now() - start) / 1000
    const stopped_at = new Date().toISOString()
    const completed = await answer('Правильный результат показан? [да/нет] ', s => ['да', 'нет'].includes(s)) === 'да'
    const count = s => /^\d{1,3}$/.test(s)
    const hints = Number(await answer('Сколько было подсказок? [0–999] ', count))
    const errors = Number(await answer('Сколько было ошибочных действий? [0–999] ', count))
    const actions = ['доска', 'поиск', 'фильтр', 'карточка', 'создание', 'статус', 'перенос', 'возврат', 'остановка']
    const route = await answer('Фактические действия по порядку, цифры через пробел\n' +
      actions.map((name, i) => (i + 1) + ' ' + name).join(' · ') + '\n', s => /^[1-9]( +[1-9])*$/.test(s))
    const difficulty = await answer('Главное затруднение [нет/поиск/фильтр/статус/название/навигация/другое] ',
      s => ['нет', 'поиск', 'фильтр', 'статус', 'название', 'навигация', 'другое'].includes(s))
    const success = completed && hints === 0
    const report = { kind: 'human_observation', role, variant: quarry ? 'quarry' : 'port', ...build,
      board_ready_at, stopped_at, seconds, completed, hints, errors, difficulty, viewport: page.viewportSize(),
      actions: route.split(/ +/).map(n => actions[Number(n) - 1]),
      success, within_target: success && seconds <= 120 }
    mkdirSync('target/observations', { recursive: true })
    const path = 'target/observations/' + role + '-' + randomUUID() + '.json'
    writeFileSync(path, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    console.log(path, seconds, 'с')
  } finally {
    await ctx.close()
  }
}

try {
  const role = terminal && (await terminal.question('Роль — design, dev или qa? ')).trim()
  if (terminal && !Object.hasOwn(scenarios, role)) throw new Error('Неизвестная роль')
  await withProject(async (fixture, copy) => {
    const { owner, base } = fixture
    const teams = (await get(base + '/teams', owner)).items
    assert.equal(teams.length, 2)
    for (const [i, title] of scenes.entries()) {
      const t = await post(base + '/tasks', owner, {
        title, team_id: teams[i % 2].id,
        ...(i === 2 ? { block_reason: reason } : {}),
      })
      const status = ['todo', 'in_review', 'in_progress', 'done'][i % 4]
      if (status !== 'todo') await post(base + '/tasks/' + t.id + '/transitions', owner, { status }, { revision: t.revision })
    }
    const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome', headless: smoke })
    try {
      const build = { version: JSON.parse((await send('/health')).bytes).version,
        sha256: createHash('sha256').update(readFileSync(copy)).digest('hex'),
        os: process.platform, arch: process.arch, release: release(), browser: browser.version() }
      if (smoke) await checkOther(browser, fixture)
      for (const id of smoke ? Object.keys(scenarios) : [role]) await run(browser, fixture, id, build)
      if (smoke) console.log(JSON.stringify({ kind: 'smoke', roles: Object.keys(scenarios),
        variant: quarry ? 'quarry' : 'port', observations: 0, ...build }))
    } finally {
      await browser.close()
    }
  }, binary)
} finally {
  terminal?.close()
}
