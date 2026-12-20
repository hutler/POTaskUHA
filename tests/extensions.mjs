import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { withProject, get, post, del, cli, remote, root, temp } from './e2e.mjs'
import { seedSources, configure } from './sources.mjs'
import { testPackage, evaluate, replay } from '../sdk/host.mjs'

const read = f => readFileSync(f, 'utf8')
const rule = read('sdk/examples/rule/extension.json')
const external = 'sdk/examples/external/extension.json'
const changed = fn => {
  const pkg = JSON.parse(rule)
  fn(pkg)
  return JSON.stringify(pkg)
}
async function until(f) {
  for (let i=0; i<150; i++) {
    if (await f()) return
    await sleep(200)
  }
  assert.fail('Timed out waiting for connector refresh')
}

await withProject(async ({ owner, file, editor, p, base }) => {
  const path = base + '/extensions'
  const inbox = base + '/deliveries'
  const list = async () => (await get(path, owner)).items
  const plan = async package_json => {
    const host = testPackage(Buffer.from(package_json))
    const result = await post(path+'/plan', owner, { package_json })
    assert.deepEqual(result.results, host.results)
    assert.equal(result.sha256, host.sha256)
    return result
  }
  const apply = (q, package_json, grants=q.manifest.requires, fail) =>
    post(path+'/'+q.plan_id+'/apply', owner, { package_json, grants, sha256:q.sha256 }, { fail })
  const manage = (x, action, body={}, fail) =>
    post(path+'/'+x.id+'/'+action, owner, body, { revision:x.revision, fail })
  await get(path, editor.token, { fail:'forbidden' })
  await get(inbox, owner, { fail:'forbidden' })
  await post(base+'/agents', owner, {name:'alias',scopes:['delivery.list','delivery.propose']}, {fail:true})
  for (const [fail, edit] of [
    ['incompatible_api', x=>x.manifest.api=2],
    ['invalid_action', x=>x.manifest.propose.kind='task.delete'],
    ['permission_denied', x=>x.manifest.requires.push('task.priority')],
    ['test_failed', x=>x.tests[0].expected='unexpected'],
    ['budget_exceeded', x=>x.tests=Array(33).fill(x.tests[0])],
    ['budget_exceeded', x=>x.template='я'.repeat(8193)],
    ['budget_exceeded', x=>x.template='a'.repeat(65537)],
  ]) {
    const package_json = changed(edit)
    assert.throws(()=>testPackage(Buffer.from(package_json)), {code:fail})
    await post(path+'/plan', owner, {package_json}, {fail})
  }
  const pilot = JSON.parse(read('docs/tide-evidence.json'))
  const b1 = pilot.packages.find(b=>b.run_id===pilot.pilot.b1)
  assert.equal(b1.quality, 'confirmed')
  const sample = changed(pkg=>{
    const e = {...pkg.tests[0].event, platform:b1.platform, provenance:b1.quality,
      sha256:b1.package.sha256, candidate_id:b1.id, attempt_id:b1.attempt_id}
    const expected = evaluate(pkg, e, 'tide')
    assert(expected.includes(e.sha256))
    assert.deepEqual(replay(pkg,[e,e], 'tide'),[expected,null])
    pkg.tests.push({event:e,expected})
  })
  console.log('Tide B1 host and server agree:', (await plan(sample)).results.at(-1))
  const q = await plan(rule)
  await apply(q, rule+' ', undefined, 'extension_changed')
  await apply(q, rule, [], 'permission_denied')
  assert.deepEqual(await list(), [])
  const installed = await apply(q, rule)
  const adapter = await apply(await plan(read(external)), read(external))
  assert.equal((await list()).length, 2)
  const tokenPath = join(temp,'adapter.token')
  const auth = cli([...remote(file),'--project',p.id,'--out',tokenPath,'extension','token'],
    {extension_id:adapter.id,expected_revision:adapter.revision,ttl_seconds:300})
  const token = read(tokenPath).trim()
  assert(token.length>30 && !JSON.stringify(auth).includes(token))
  await get(base+'/board', token, {fail:'forbidden'})
  await get('/projects/'+randomUUID()+'/deliveries', token, {fail:true})
  const page = async () => (await get(inbox+'?since=0',token)).items
  assert.deepEqual(await page(), [])
  const t = await post(base+'/tasks',owner,{type:'bug',title:'Private task title',priority:'high',qa_required:true})
  await get(base+'/tasks/'+t.id,token,{fail:'forbidden'})
  const card = base+'/tasks/'+t.id
  const revision = async () => (await get(card,owner)).revision
  const suggestions = async () => (await get(card+'/suggestions',editor.token)).items
  const evidence = () => get(card+'/evidence',owner)
  const {dir} = await seedSources(root,p.id,t.key)
  await post(base+'/connections/sync',owner,{})
  await until(async()=> {
    const e = await evidence()
    return e.packages.length>=2 && e.changes.length>=2
  })
  for (const c of (await evidence()).changes.filter(c=>c.role==='mentioned' && !c.source.shelf_id)) {
    await post(card+'/evidence',owner,{change_id:c.id,role:'fix'},{revision:await revision()})
  }
  const b = (await evidence()).packages.find(b=>b.quality==='confirmed')
  const select = opts => post(card+'/qa/select',owner,{candidate_id:b.id},opts)
  const once = {key:randomUUID(), revision:await revision()}
  await select(once)
  await select(once)
  const events = await page()
  assert.equal(events.length,1)
  const event = events[0]
  assert.equal(event.sha256,b.package.sha256)
  assert(!('priority' in event) && !JSON.stringify(event).includes(t.title))
  assert.equal((await suggestions()).length,1)
  const run = (status,...args)=>{
    const child = spawnSync(process.execPath,['sdk/external.mjs','--package',external,
      ...remote(tokenPath),'--project',p.id,'--cursor',join(temp,'checkpoint.json'),...args],
      {encoding:'utf8',timeout:20000,windowsHide:true})
    if(child.error) throw child.error
    assert(!(child.stdout+child.stderr).includes(token))
    assert.equal(child.status,status,child.stderr+child.stdout)
    if (!status) return JSON.parse(child.stdout)
  }
  run(75,'--interrupt-after-send')
  const sent = run(0).sent
  assert.deepEqual(run(0).sent,[])
  const items = await suggestions()
  assert.equal(items.length,2)
  const ext = items.find(s=>s.mode==='external')
  const auto = items.find(s=>s.mode==='rule')
  assert.deepEqual(sent,[ext.id])
  assert.equal(ext.text,evaluate(JSON.parse(read(external)),event,p.id))
  assert.equal(auto.text,evaluate(JSON.parse(rule),event,p.id))
  assert(items.every(s=>s.status==='pending' && s.revision===event.revision))
  await post(inbox+'/'+event.event_id+'/proposal',token,{text:'different'},{fail:'proposal_conflict'})
  await del(base+'/agents/'+auth.agent_id,owner)
  run(3)
  await get(inbox,token,{fail:true,status:401})
  const decision = (s,decision,opts) => post(base+'/suggestions/'+s.id+'/decision',owner,{decision},opts)
  await decision(auto,'reject',{revision:await revision()})
  const approve = {revision:await revision(),key:randomUUID()}
  await decision(ext,'accept',approve)
  await decision(ext,'accept',approve)
  assert.deepEqual((await suggestions()).map(s=>s.status).sort(),['accepted','rejected'])
  console.log('Scoped HTTPS adapter: exit 75, one proposal after retry, empty next page, revoked exit 3')

  const upgrade = changed(x=>{
    x.manifest.version='1.1.0'
    x.manifest.requires.push('task.priority')
    x.manifest.when.priority='high'
    for (const test of x.tests) test.event.priority='high'
  })
  const update = await plan(upgrade)
  assert.deepEqual(update.added,['task.priority'])
  await apply(update,upgrade,installed.manifest.requires,'permission_denied')
  const next = await apply(update,upgrade)
  await select({revision:await revision()})
  const pending = (await suggestions()).find(s=>s.status==='pending')
  assert.equal(pending.version,'1.1.0')
  const disabled = await manage(next,'disable')
  await decision(pending,'accept',{revision:await revision(),fail:'extension_changed'})
  const restored = await manage(disabled,'rollback')
  assert.equal(restored.sha256,installed.sha256)
  assert.equal((await suggestions()).find(s=>s.id===pending.id).status,'stale')
  await apply(await plan(upgrade),upgrade)
  const less = await apply(await plan(rule),rule)
  assert.deepEqual(less.previous_requires,update.manifest.requires)
  await manage(less,'rollback',{},'permission_denied')
  const back = await manage(less,'rollback',{grants:less.previous_requires})
  assert.equal(back.sha256,update.sha256)
  assert(back.history.length>=6)
  const fresh = await manage(adapter,'token')
  assert.equal((await get(inbox,fresh.token)).items.length,1)
  configure(root,p.id,dir,['qa'])
  await post(base+'/connections/sync',owner,{})
  await until(async()=>!(await suggestions()).length)
  assert.deepEqual((await get(inbox,fresh.token)).items,[])
  await manage(adapter,'disable')
  await get(inbox,fresh.token,{fail:true,status:401})
  const staged = await apply(await plan(rule),rule)
  const off = await manage(staged,'disable')
  const filled = []
  for (let i=0; i<32; i++) {
    const raw = changed(x=>x.manifest.id='extra.rule-'+i)
    filled.push(await apply(await plan(raw),raw))
  }
  await manage(off,'rollback',{grants:off.previous_requires},'budget_exceeded')
  assert.equal((await list()).filter(x=>x.enabled).length,32)
  await manage(filled[0],'disable')
  assert.equal((await manage(off,'rollback',{grants:off.previous_requires})).sha256,back.sha256)
  console.log('Package hash, budgets, version history, rollback consent, source ACL and deactivation OK')
})
