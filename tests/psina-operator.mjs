// Run from the pinned PSina adapter checkout. No existing product directories.
import assert from 'node:assert/strict'
import { fork, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { binary, exchange, fixture } from './psina-fixture.mjs'

const { chromium } = createRequire(new URL('../web/package.json', import.meta.url))('playwright-core')
const from = name => import(pathToFileURL(resolve(name)).href)
const { withProduct } = await from('scripts/product-lab.mjs')
const { totp } = await from('scripts/account-lab.mjs')
const command = resolve(import.meta.dirname,'../scripts/psina-serve.mjs')
const options = {windowsHide:true,stdio:'pipe',timeout:15000}
let stage = 'missing configuration'
try {
  assert.equal(spawnSync(process.execPath,[command],options).status,1)
  await withProduct(async ({lab,db,artists,connect})=>{
    stage = 'registration'
    const {site,server,team,origin,dataDir,spki} = await fixture({lab,db,connect,host:'127.0.0.2',peerName:'a'})
    const root = db.root
    const saved = (name,data)=>{
      const path=join(root,name)
      writeFileSync(path,data,{flag:'wx',mode:0o600})
      return path
    }
    let operator,browser
    async function stop() {
      if(!operator)return
      const {child,done}=operator
      operator=undefined
      if(child.connected) child.disconnect()
      await Promise.race([done,sleep(5000,undefined,{ref:false}).then(()=>{if(child.exitCode===null)child.kill()})])
      await done
    }
    async function start(config) {
      const child=fork(command,['--config',config],{silent:true,windowsHide:true})
      const done=once(child,'exit')
      operator={child,done}
      child.stderr.resume()
      const ready=await Promise.race([done.then(()=>false),
        once(child.stdout,'data').then(([s])=>s.toString().includes(origin)),
        sleep(18000,false,{ref:false})])
      assert(ready,'operator unavailable')
    }
    try {
      await site.setMode('managed')
      await site.grant(team)
      const {mode,pilot,inventory_id:inventoryId}=site.client.state()
      site.stopAdapter()
      await server.close()
      const config={
        binary,binarySha256:createHash('sha256').update(readFileSync(binary)).digest('hex'),
        dataDir,origin,psinaRoot:process.cwd(),issuer:lab.base,adapterOrigin:lab.adapterBase,
        caFile:'tls/ca.pem',certificateFile:'tls/a-cert.pem',keyFile:'tls/a-key.pem',
        clientId:site.clientId,clientSecretFile:saved('client.secret',site.clientSecret),
        installation:site.installation,project:site.project,localProject:site.local_project,team:team.object_id,
        policyFile:'potaskuha-a.sqlite',mode,pilot,inventoryId,
        links:[...site.links].map(([subject,{local_id,link_id}])=>({subject,local_id,link_id})),
      }
      const path=saved('operator.json',JSON.stringify(config))
      stage='invalid binary'
      const wrong=saved('wrong.json',JSON.stringify({...config,binarySha256:'0'.repeat(64)}))
      assert.equal(spawnSync(process.execPath,[command,'--config',wrong],options).status,1)
      const staleProfile=saved('stale.json',JSON.stringify({...config,inventoryId:'obsolete'}))
      assert.equal(spawnSync(process.execPath,[command,'--config',staleProfile],options).status,1)
      stage='operator launch'
      await start(path)
      console.log('Operator ready')
      browser=await chromium.launch({channel:'chrome',args:['--ignore-certificate-errors-spki-list='+spki,'--no-proxy-server']})
      const ctx=await browser.newContext({serviceWorkers:'block'})
      assert.equal((await ctx.cookies()).length,0)
      let prompts=0
      await ctx.route('**/*',async route=>{
        const url=new URL(route.request().url())
        if(![origin,lab.base].includes(url.origin))return route.abort()
        if(url.origin===lab.base && url.pathname==='/auth/login') prompts++
        await route.continue()
      })
      const page=await ctx.newPage()
      page.setDefaultTimeout(18000)
      const enter=async()=>{
        await page.goto(origin)
        await page.getByRole('button',{name:'Войти через PSina'}).click()
      }
      const list=()=>page.locator('#psinaList').getByText('Освещение маяка').waitFor()
      stage='fresh browser and MFA'
      await enter()
      await page.locator('#guest').waitFor()
      assert.equal(new URL(page.url()).origin,lab.base)
      const who=artists.a
      const fill=(k,v)=>page.locator('#access [name='+k+']').fill(v)
      await fill('login',who.login)
      await fill('password',who.password)
      // Enrollment consumed the previous TOTP window, including the +1 slot.
      await sleep(30500-Date.now()%30000)
      await fill('code',totp(who.seed,1))
      await page.locator('#submit').click()
      await list()
      console.log('Signed in with MFA')
      assert.equal(prompts,1)
      const managed=async()=>(await ctx.cookies(origin)).find(c=>c.name==='__Host-potask-managed')?.value
      const old=await managed()
      assert(old)
      await page.close()
      stage='restart and stale cookie'
      await stop()
      console.log('Stopped')
      await start(path)
      console.log('Started again')
      const stale=await exchange(origin+'/psina/tasks',lab.ca,'GET',{'X-Potask':'1',Cookie:'__Host-potask-managed='+old})
      assert.equal(stale.status,401)
      assert(!stale.raw.includes('Освещение маяка'))
      const next=await ctx.newPage()
      next.setDefaultTimeout(18000)
      await next.goto(origin)
      await next.getByRole('button',{name:'Войти через PSina'}).click()
      await next.locator('#psinaList').getByText('Освещение маяка').waitFor()
      assert(await managed() && (await managed())!==old)
      assert.equal(prompts,1)
    } finally {
      try { await browser?.close() } finally { await stop();await server.close() }
    }
  })
  console.log('PSina operator: missing and incorrect config rejected, clean browser MFA, restart, stale session denied, fresh login OK')
} catch(error) {
  console.error(stage,error.name,String(error.stack).match(/[\w-]+\.mjs:\d+:\d+/g)?.slice(0,5))
  process.exitCode=1
}
