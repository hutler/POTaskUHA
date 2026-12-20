// Isolated T036 workstation. Only a human observer can record a completed route.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline/promises'
import { address, get, post, withProject } from './e2e.mjs'

const { chromium } = createRequire(new URL('../web/package.json', import.meta.url))('playwright-core')
const scenarios = {
  design: 'Узнайте, что мешает закончить анимацию подъёмного моста.',
  dev: 'Заведите задачу «Починить управление краном» и покажите, что уже работаете над ней.',
  qa: 'Покажите только те карточки, которые ждут проверки.',
}
const smoke = process.env.CI === 'true' || !process.stdin.isTTY || process.argv.includes('--smoke')
const terminal = smoke ? null : createInterface({ input: process.stdin, output: process.stdout })

async function run(browser, fixture, role) {
  const { base, owner } = fixture
  const name = 'role-' + role
  const { code } = await post(base + '/members', owner, { username: name, role: role === 'qa' ? 'qa' : 'member' })
  const { token } = await post('/auth/activate', null, { username: name, code, password: randomUUID() })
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
    await page.waitForSelector('.ticket')
    assert.equal(await page.locator('.ticket').count(), 8)
    if (!terminal) return
    const start = performance.now()
    await terminal.question('Enter после ответа участника или остановки испытания. ')
    const seconds = Math.round(performance.now() - start) / 1000
    const success = (await terminal.question('Задача выполнена без подсказок? [да/нет] ')).trim().toLowerCase() === 'да'
    const notes = await terminal.question('Опишите действия и затруднения без персональных данных. ')
    const report = { role, seconds, success, within_target: success && seconds <= 120, notes }
    mkdirSync('target/observations', { recursive: true })
    const path = 'target/observations/' + role + '-' + randomUUID() + '.json'
    writeFileSync(path, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
    console.log(path, seconds, 'с')
  } finally {
    await ctx.close()
  }
}

try {
  const role = terminal && (await terminal.question('Роль — design, dev или qa? ')).trim()
  if (terminal && !Object.hasOwn(scenarios, role)) throw new Error('Неизвестная роль')
  await withProject(async fixture => {
    const { owner, base } = fixture
    const teams = (await get(base + '/teams', owner)).items
    const titles = [
      'Отражение неона в воде', 'Гул буксира', 'Анимация подъёмного моста', 'Дым из трубы',
      'Лодка на дальней пристани', 'Граница тумана', 'Поворот камеры', 'Музыка в порту',
    ]
    for (const [i, title] of titles.entries()) {
      const t = await post(base + '/tasks', owner, {
        title, team_id: teams[i % 2].id,
        ...(i === 2 ? { block_reason: 'Не утверждена высота пролёта' } : {}),
      })
      const status = ['todo', 'in_review', 'in_progress', 'done'][i % 4]
      if (status !== 'todo') await post(base + '/tasks/' + t.id + '/transitions', owner, { status }, { revision: t.revision })
    }
    const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome', headless: smoke })
    try {
      for (const id of smoke ? Object.keys(scenarios) : [role]) await run(browser, fixture, id)
      if (smoke) console.log('T036 fixture OK for all three roles. No human observations recorded.')
    } finally {
      await browser.close()
    }
  })
} finally {
  terminal?.close()
}
