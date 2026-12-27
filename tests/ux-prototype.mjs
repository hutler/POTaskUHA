import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
const { chromium } = createRequire(new URL('../web/package.json', import.meta.url))('playwright-core')
const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome' })
try {
  console.log('Chrome', browser.version())
  for (const [width, height] of [
    [1440, 940],
    [390, 844],
  ]) {
    const p = await browser.newPage({ viewport: { width, height } })
    // Cold file navigation includes Chrome renderer startup on hosted runners.
    // Keep the tighter limit for all interactions with the loaded board.
    p.setDefaultNavigationTimeout(15000)
    p.setDefaultTimeout(4000)
    const errors = []
    p.on('pageerror', (e) => errors.push(e.message))
    await p.goto(new URL('../prototype/index.html', import.meta.url).href)
    assert.equal(await p.locator('.column').count(), 4)
    assert.equal(await p.locator('.card').count(), 12)
    assert(await p.evaluate(() => document.body.scrollWidth <= innerWidth))
    if (process.argv.includes('--capture'))
      await p.screenshot({
        path: fileURLToPath(new URL('../docs/UX-' + width + '.png', import.meta.url)),
      })
    await p.locator('[data-id="138"]').click()
    assert.match(await p.innerText('dialog'), /shelf 76/)
    await p.keyboard.press('Escape')
    await p.keyboard.press('/')
    await p.keyboard.type('TIDE-145')
    assert.match(await p.innerText('.card'), /Ждём сетевой стенд/)
    await p.keyboard.press('Escape')
    await p.keyboard.press('c')
    await p.fill('#new input', 'Тест ' + width)
    await p.keyboard.press('Enter')
    await p.selectOption('#status', '1')
    await p.keyboard.press('Escape')
    assert.equal(await p.locator('[data-state="1"] .card').count(), 4)
    await p.locator('[data-id="142"]').click()
    assert.match(await p.innerText('dialog'), /#836[\s\S]*#842/)
    await p.click('#failed')
    assert.equal(await p.inputValue('#status'), '1')
    assert.deepEqual(errors, [])
    console.log(width, 'OK')
    await p.close()
  }
} finally {
  await browser.close()
}
