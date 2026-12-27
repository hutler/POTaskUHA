import { binary, fixture } from './psina-fixture.mjs'
// Real isolated issuer, temporary databases, actual tracker UI. Start with cwd = PSina.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

const { chromium } = createRequire(new URL('../web/package.json', import.meta.url))('playwright-core')
const from = name => import(pathToFileURL(resolve(name)).href)
process.env.PSINA_MAINTENANCE = '1'
const { withProduct } = await from('scripts/product-lab.mjs')
const { exchange } = await from('scripts/account-lab.mjs')
const digest = data => createHash('sha256').update(data).digest('hex')
const steps = []
let stage = 'lab'
const check = name => { steps.push(stage = name); console.log('Testing', stage) }

async function run({ lab, db, artists, connect }) {
  const {api,user,admin,base,team_id,other,owner,origin,server,site,team,spki} =
    await fixture({lab,db,connect,host:'127.0.0.2',peerName:'a',check})
  let browser
  try {
    browser=await chromium.launch({channel:'chrome',args:['--ignore-certificate-errors-spki-list='+spki,'--no-proxy-server']})
    let leak=false
    async function profile(artist) {
      const context=await browser.newContext({serviceWorkers:'block'})
      await context.route('**/*',async route=>{
        const req=route.request(),url=new URL(req.url())
        if(![origin,lab.base].includes(url.origin))return route.abort()
        const h=await req.allHeaders()
        if((url.origin===origin && h.cookie?.includes('__Host-psina=')) ||
            (url.origin===lab.base && h.cookie?.includes('__Host-potask')) ||
            h.authorization || h.referer?.includes('/callback?')) leak=true
        await route.continue()
      })
      const cookie=artist.client.cookie.split('=')
      await context.addCookies([{url:lab.base+'/',name:cookie[0],value:cookie[1],secure:true,httpOnly:true,sameSite:'Lax'}])
      const p=await context.newPage()
      p.setDefaultTimeout(15000)
      return p
    }
    const signIn=async (p,allow=true)=>{
      await p.goto(origin)
      await p.getByRole('button',{name:'Войти через PSina'}).click()
      if(!allow) return p.getByText('Доступ через PSina не подтверждён.',{exact:false}).waitFor()
      const expected=p.locator('#psinaList').getByText('Освещение маяка')
      await expected.or(p.getByText('Доступ через PSina не подтверждён.',{exact:false})).waitFor()
      assert(await expected.isVisible())
      assert.equal(await p.locator('#psinaList li').count(),1)
      assert(!(await p.locator('body').innerText()).includes('Чужая задача'))
      const cookies=(await p.context().cookies(origin)).filter(c=>c.name==='__Host-potask-managed')
      assert(cookies.length===1 && cookies[0].httpOnly && cookies[0].secure)
      return cookies[0].value
    }
    const read=async(id,status=401,path='/psina/tasks')=>{
      const r=await exchange(origin+path,lab.ca,'GET',{'X-Potask':'1',Cookie:'__Host-potask-managed='+id})
      assert.equal(r.status,status)
      assert.equal(r.headers['cache-control'],'no-store')
      assert(!r.raw.includes('Чужая задача'))
      if(status!==200)assert(!r.raw.includes('Освещение маяка'))
    }
    check('missing assignment')
    const p=await profile(artists.a)
    await p.context().addCookies([{url:origin+'/',name:'__Host-potask',value:'expired',secure:true,httpOnly:true,sameSite:'Strict'}])
    await signIn(p,false)
    assert(!(await p.context().cookies(origin)).some(c=>c.name==='__Host-potask'))
    await site.grant(team)
    check('local ACL despite issuer grant')
    const coordinator=await api('/auth/login',null,admin)
    const move=to=>api(base+'/members',coordinator.token,{username:user.username,role:'owner',team_id:to})
    await move(other)
    await signIn(p,false)
    await move(team_id)
    await site.setMode('managed')
    await api('/whoami',coordinator.token,null,true)
    check('unlinked principal')
    await signIn(await profile(artists.b),false)
    check('team scope')
    const active=await signIn(p)
    await read(active,200)
    await read(active,403,'/api/v1/whoami')
    const wrong=await exchange(origin+'/psina/logout',lab.ca,'POST',{
      'X-Potask':'1',Origin:lab.base,Cookie:'__Host-potask-managed='+active})
    assert.equal(wrong.status,401)
    await read(active,200)
    const spare=await profile(artists.a)
    const idle=await signIn(spare)
    await spare.close()
    check('revoke without sync')
    await site.revoke(team,{offline:true})
    await read(active)
    await site.sync()
    await site.grant(team)
    check('regrant rejects both old sessions')
    await read(active)
    await read(idle)
    await p.getByRole('button',{name:'Войти через PSina'}).waitFor()
    check('new login and local logout')
    const fresh=await signIn(p)
    await p.getByRole('button',{name:'Выйти'}).click()
    await p.getByRole('button',{name:'Войти через PSina'}).waitFor()
    await read(fresh)
    check('issuer unreachable')
    const before=await signIn(p)
    await lab.shutdown()
    await read(before)
    await lab.restart()
    await read(before)
    await p.getByRole('button',{name:'Войти через PSina'}).waitFor()
    check('global logout')
    const current=await signIn(p)
    const global=await artists.a.client.post('logout-all')
    assert.equal(global.status,200)
    for(let i=0;i<80;i++){
      const state=lab.command('oidc-status').clients.find(c=>c.client_id===site.clientId)
      if(state.pending===0 && state.max_delivery_ms!=null) break
      await sleep(200)
    }
    const delivery=lab.command('oidc-status').clients.find(c=>c.client_id===site.clientId)
    assert(delivery.backchannel && delivery.pending===0 && delivery.max_delivery_ms!=null)
    await read(current)
    await p.getByRole('button',{name:'Войти через PSina'}).waitFor()
    assert(!leak)
    check('standalone recovery')
    await site.setMode('standalone')
    const recovered=await api('/auth/login',null,user)
    assert((await api('/whoami',recovered.token)).user_id===owner)
  } finally {
    try { await browser?.close() } finally { await server.close() }
  }
}

try {
  await withProduct(run)
  console.log(JSON.stringify({os:process.platform,steps,binary:digest(readFileSync(binary)),passed:true}))
} catch(e) {
  const trace=String(e.stack).match(/[\w-]+\.mjs:\d+:\d+/g)
  console.error('PSina test failed',stage,e.name,trace?.slice(0,6),/^tracker HTTP \d+ \w+$/.test(e.message)?e.message:'')
  process.exitCode=1
}
