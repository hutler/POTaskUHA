// Disposable HTTPS front for the loopback HTTP UI in SHARillA 0.8.
// Use localhost instead of the tracker's 127.0.0.1 so their cookies are isolated.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { request } from 'node:http'
import { createServer } from 'node:https'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { address, cli, local, temp } from './e2e.mjs'

export async function testOrigin() {
  const dir = join(temp, 'web')
  cli([...local(dir), 'init'])
  const tls = { cert: readFileSync(join(dir, 'cert.pem')), key: readFileSync(join(dir, 'key.pem')) }
  let port, host
  const site = createServer(tls, (req, res) => {
    const { method, url, headers } = req
    if (!port || headers.host !== host || headers.cookie || !/^\/(?!\/)/.test(url)
      || !['GET', 'POST'].includes(method)
      || ((method === 'POST' || headers.origin) && headers.origin !== 'https://' + host)) {
      res.writeHead(403).end()
      return
    }
    const upstream = '127.0.0.1:' + port
    const mapped = { host: upstream }
    for (const name of ['authorization', 'content-type', 'content-length', 'accept'])
      if (headers[name]) mapped[name] = headers[name]
    if (headers.origin) mapped.origin = 'http://' + upstream
    const call = request({ host: '127.0.0.1', port, agent: false, method, path: url, headers: mapped }, reply => {
      res.writeHead(reply.statusCode, reply.headers)
      reply.pipe(res)
    })
    call.on('error', () => res.destroy())
    req.pipe(call)
  })
  site.listen(0, '127.0.0.1')
  await once(site, 'listening')
  host = 'localhost:' + site.address().port
  return {
    origin: 'https://' + host,
    async check(servicePort, task, token, password, expected) {
      port = servicePort
      try {
        return await exercise(task, token, password, expected)
      } finally { port = undefined }
    },
    async close() {
      const closed = once(site, 'close')
      site.close()
      site.closeAllConnections()
      await closed
    },
  }
}

async function exercise(task, token, password, expected) {
  const { chromium } = createRequire(new URL('../web/package.json', import.meta.url))('playwright-core')
  const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome' })
  const widths = [390, 1440]
  try {
    for (const width of widths) {
      const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width, height: 900 } })
      ctx.setDefaultTimeout(9000)
      const origin = 'https://' + address
      await ctx.addCookies([{ name: '__Host-potask', value: token, url: origin + '/',
        httpOnly: true, secure: true, sameSite: 'Strict' }])
      const page = await ctx.newPage()
      const requests = []
      page.on('request', req => {
        if (new URL(req.url()).pathname.includes('/knowledge')) requests.push(req)
      })
      await page.goto(origin + '/#/TIDE/' + task.key)
      const box = page.locator('task-knowledge')
      const summary = box.locator('summary')
      await summary.waitFor()
      assert.equal(requests.length, 0)
      await summary.focus()
      await page.keyboard.press('Enter')
      await box.getByText('Закреплена · r1').waitFor()
      assert(await box.evaluate(node => node.scrollWidth <= node.clientWidth))
      const [tab] = await Promise.all([ctx.waitForEvent('page'),
        box.getByRole('button', { name: 'Открыть', exact: true }).press('Enter')])
      await tab.getByRole('button', { name: 'По логину' }).click()
      assert(await tab.evaluate(() => !window.opener && !document.referrer))
      await tab.locator('#login').fill('writer1')
      await tab.locator('#key').fill(password)
      await tab.getByRole('button', { name: 'Войти', exact: true }).click()
      await tab.getByText(expected, { exact: true }).first().waitFor()
      await ctx.close()
    }
    return { chrome: browser.version(), widths, pinned: 1, collapsedRequests: 0 }
  } finally { await browser.close() }
}
