// Disposable shared lab only. The caller owns the issuer, browser and database root.
import assert from 'node:assert/strict'
import { fixture, exchange } from './psina-fixture.mjs'

export async function start({lab,db,artists,connect,tls,ctx}) {
  assert(artists.a.id && ctx)
  const {origin,site,team,server} = await fixture({lab,db,connect,tls,host:'127.0.0.5',peerName:'e'})
  let page
  async function close() {
    try { await page?.close() } finally { await server.close() }
  }
  try {
    await site.setMode('managed')
    await site.grant(team)
    page = await ctx.newPage()
    page.setDefaultTimeout(18000)
    const button = page.getByRole('button',{name:'Войти через PSina'})
    const read = async () => page.evaluate(async () => {
      const r = await fetch('/psina/tasks',{headers:{'X-Potask':'1'},cache:'no-store'})
      const body = await r.json()
      return { status:r.status, visible:body.items?.length===1 && body.items[0].title==='Освещение маяка' }
    })
    async function check() {
      const r = await read()
      assert(r.status===200 && r.visible)
      await page.locator('#psinaList').getByText('Освещение маяка').waitFor()
    }
    async function login() {
      await button.click()
      await page.locator('#psinaList').getByText('Освещение маяка').waitFor()
      await check()
    }
    async function denied() {
      const r = await read()
      assert(r.status===401 && !r.visible)
    }
    async function revoke() {
      const previous = (await ctx.cookies(origin)).find(c=>c.name==='__Host-potask-managed')
      assert(previous?.httpOnly && previous.secure)
      await site.revoke(team)
      await denied()
      await site.grant(team)
      const replay = await exchange(origin+'/psina/tasks',lab.ca,'GET',{
        'X-Potask':'1',Cookie:previous.name+'='+previous.value,
      })
      assert.equal(replay.status,401)
      await button.waitFor()
      await login()
    }
    await page.goto(origin)
    await login()
    return {origin,clientId:site.clientId,check,revoke,outage:denied,close}
  } catch (error) {
    await close()
    throw error
  }
}
