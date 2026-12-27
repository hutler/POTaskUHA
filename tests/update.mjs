import assert from 'node:assert/strict'
import { once } from 'node:events'
import { join, resolve, dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, copyFileSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { withProject, post, get, stopChild, children, root, temp, startServer, address } from './e2e.mjs'
import { configure, seedSources } from './sources.mjs'

const win=process.platform==='win32'
const name=win?'potask.exe':'potask'
const hash=f=>createHash('sha256').update(readFileSync(f)).digest('hex')
const yes=q=>({plan:q.plan,approval:q.sha256})
// Only the freshly created, stopped test installation is ever modified.
function legacySchema(data,version){
  const db=new DatabaseSync(data)
  try{
    // Remove the v7 views and triggers before restoring the v6 users layout.
    for (const kind of ['trigger','view','table']) {
      const entries=db.prepare("SELECT name FROM sqlite_schema WHERE type=? AND name GLOB 'psina_*' ORDER BY rowid DESC").all(kind)
      for (const {name} of entries) {
        assert.match(name,/^psina_[a-z0-9_]+$/)
        db.exec('DROP '+kind+' '+name)
      }
    }
    db.exec('ALTER TABLE users DROP COLUMN active')
    db.exec('ALTER TABLE connections DROP COLUMN permalink')
    const scripts=['reports','release']
    if(version===3)scripts.push('checks','extensions','imports')
    for(const sql of scripts){
      const source=readFileSync('crates/potask-store/src/'+sql+'.sql','utf8')
      for(const [,table] of [...source.matchAll(/^CREATE TABLE (\w+) /gm)].reverse()) db.exec('DROP TABLE '+table)
    }
    db.exec('PRAGMA user_version='+version)
  }finally{db.close()}
}

function updater(installed){
  const candidate=process.argv[2]?resolve(process.argv[2]):join(temp,name)
  const manifest=join(dirname(candidate),'manifest.json')
  if(!process.argv[2]){
    copyFileSync(resolve('target/debug',name),candidate)
    const version=execFileSync(candidate,['--version'],{encoding:'utf8'}).trim().split(' ')[1]
    writeFileSync(manifest,JSON.stringify({version,format:1,arch:'x86_64',os:win?'windows':'linux',schema:7,min_schema:1,
      binary:{name,sha256:hash(candidate)},files:{[name]:hash(candidate)}}))
  }
  const command=(action,body,fail)=>{
    const child=spawnSync(candidate,['--json','--listen',address,'--data-dir',root,'--input','-','update',action],
     {input:JSON.stringify(body),encoding:'utf8',timeout:30000,windowsHide:true})
    if(child.error)throw child.error
    const reply=JSON.parse(child.stdout)
    if(fail){assert.equal(reply.error?.code,fail);assert.notEqual(child.status,0);return}
    assert.equal(child.status,0,reply.error?.code)
    return reply.data
  }
  const input={installed,manifest_sha256:hash(manifest)}
  return {candidate,command,input}
}

function schema(){
  const db=new DatabaseSync(join(root,'potask.db'),{readOnly:true})
  try{
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
    return db.prepare('PRAGMA user_version').get().user_version
  }finally{db.close()}
}

const current=resolve(process.argv[2] || join('target/debug',name))
const previous=process.argv[3] && resolve(process.argv[3])

await withProject(async ({base,owner},installed)=>{
  const task=await post(base+'/tasks',owner,{title:'Tide upgrade'})
  await stopChild([...children][0])
  const data=join(root,'potask.db')
  legacySchema(data,3)
  const check=()=>{
    const db=new DatabaseSync(data,{readOnly:true})
    try{
      assert.equal(db.prepare('SELECT key FROM tasks WHERE id=?').get(task.id).key,task.key)
    }finally{db.close()}
    return schema()
  }
  const {candidate,command,input}=updater(installed)
  appendFileSync(installed,'previous-build-test')
  const prior=hash(installed)
  command('plan',{...input,manifest_sha256:'0'.repeat(64)},'invalid_package')
  assert.equal(check(),3)
  const q=command('plan',input)
  assert.equal(q.plan.details.from_schema,3)
  command('apply',{...yes(q),approval:'bad'},'plan_changed')
  const port=createServer().listen(Number(address.split(':')[1]),'127.0.0.1')
  await once(port,'listening')
  try{command('apply',yes(q),'update_rolled_back')}finally{port.close();await once(port,'close')}
  assert.equal(check(),3)
  assert.equal(hash(installed),prior)
  assert(!existsSync(join(root,'.potask-update.json')))
  // A new plan must not collide with a failed attempt from the same second.
  const next=command('plan',input)
  const updated=command('apply',yes(next))
  assert.equal(updated.status,'updated')
  assert.equal(hash(installed),hash(candidate))
  assert.equal(check(),7)
  assert.equal(hash(join(updated.backup,name)),prior)
  assert.equal(command('apply',yes(next)).status,'unchanged')
  assert.equal(command('plan',input).status,'unchanged')
  command('recover',yes(next),'update_pending')
  // Recreate the durable journal at the point after both replacements, before
  // the service was reopened to writes. Use the actual pair produced above.
  const marker=join(root,'.potask-update.json')
  const before=hash(join(updated.backup,'potask.db'))
  const after=hash(data)
  writeFileSync(marker,JSON.stringify({approval:next.sha256,installed,
    database:{old:before,new:after},binary:{old:prior,new:hash(candidate)}}),{flag:'wx'})
  command('plan',input,'update_pending')
  command('recover',yes(q),'plan_changed')
  assert.equal(hash(data),after)
  assert.equal(hash(installed),hash(candidate))
  assert.equal(command('recover',yes(next)).status,'rolled_back')
  assert(!existsSync(marker))
  assert.equal(hash(data),before)
  assert.equal(hash(installed),prior)
  assert.equal(check(),3)
  const retry=command('plan',input)
  assert.equal(command('apply',yes(retry)).status,'updated')
  assert.equal(check(),7)
  await startServer()
  assert.equal((await get(base+'/tasks/'+task.id,owner)).title,task.title)
  console.log('Update: verified binary, schema 3 to 7, rollback, interrupted switch recovery, retry and retained session OK')
},current)

// A12. Regular CI reconstructs schema 5 in a stopped test database. The
// native candidate job runs a pinned RC2 for all operations up to the update.
await withProject(async ({base,owner,p},installed)=>{
  const {candidate,command,input}=updater(installed)
  const versionOf=()=>execFileSync(installed,['--version'],{encoding:'utf8'}).trim()
  if(previous)assert.equal(versionOf(),'potask 1.0.0-rc.2')
  const invite=await post(base+'/members',owner,{username:'Upgrade QA',role:'qa'})
  const qa=(await post('/auth/activate',null,{username:'Upgrade QA',password:randomUUID(),code:invite.code})).token
  const version='Tide r4'
  const create=title=>post(base+'/tasks',owner,{type:'bug',title,version,qa_required:true,qa_profile:'logic'})
  const accepted=await create('First check')
  const pending=await create('Second check')
  const fixture=await seedSources(root,p.id,accepted.key,4,false)
  const {packages,write,dir,lode}=fixture
  const path=t=>base+'/tasks/'+t.id
  const list=async()=>(await get(base+'/connections',owner)).items
  const reconciled=async (old,expected='online')=>{
    // A previous worker may have held a 60s lease when the server stopped.
    // Wait for this generation of all four sources, not cached status alone.
    const deadline=Date.now()+80_000
    let pending
    do{
      const rows=await list()
      pending=rows.filter(r=>!r.last_sync || r.last_sync===old.find(c=>c.instance===r.instance)?.last_sync
        || r.status!==(r.kind==='smelter'?expected:'online'))
      if(rows.length===4 && !pending.length)return rows
      await sleep(150)
    }while(Date.now()<deadline)
    assert.fail('Tide sync timeout: '+pending.map(r=>r.kind+' '+r.status).join(', '))
  }
  const sync=async expected=>{
    const old=await list()
    await post(base+'/connections/sync',owner,{})
    return reconciled(old,expected)
  }
  const resume=async old=>{
    await startServer()
    await reconciled(old)
  }
  await sync()
  const evidence=await get(path(accepted)+'/evidence',owner)
  const fixes=evidence.changes.filter(c=>c.role==='mentioned' && !c.source.shelf_id)
  assert.equal(fixes.length,2)
  const pkg=evidence.packages.find(b=>b.external_id===packages[1].id)
  assert.equal(pkg.package.sha256,packages[1].package.sha256)
  assert.equal(pkg.sources.find(s=>s.kind==='lode').revision,4)
  const select=async t=>{
    for(const fix of fixes){
      const {revision}=await get(path(t),owner)
      await post(path(t)+'/evidence',owner,{change_id:fix.id,role:'fix'},{revision})
    }
    const {revision}=await get(path(t),owner)
    return post(path(t)+'/qa/select',owner,{candidate_id:pkg.id},{revision})
  }
  const pass=(t,cycle)=>post(path(t)+'/qa/verdict',qa,{
    cycle_id:cycle.cycle_id,candidate_id:pkg.id,check_kind:'automation',scenario:'Synthetic Tide logic',result:'passed'
  },{revision:cycle.revision})
  const verdict=await pass(accepted,await select(accepted))
  const cycle=await select(pending)
  const beforeUpgrade=await list()
  await stopChild([...children][0])
  if(!previous){
    legacySchema(join(root,'potask.db'),5)
    appendFileSync(installed,'schema-5-fixture')
  }
  assert.equal(schema(),5)
  const before=hash(installed)
  const upgrade=command('plan',input)
  assert.equal(upgrade.plan.details.from_schema,5)
  const updated=command('apply',yes(upgrade))
  assert.equal(updated.status,'updated')
  assert.equal(hash(join(updated.backup,name)),before)
  assert.equal(command('apply',yes(upgrade)).status,'unchanged')
  assert.equal(schema(),7)
  assert.equal(hash(installed),hash(candidate))
  if(previous)assert.equal(hash(previous),before)
  assert.equal(versionOf(),execFileSync(candidate,['--version'],{encoding:'utf8'}).trim())
  configure(root,p.id,fixture.dir)
  await resume(beforeUpgrade)
  const verifyR4=async()=>{
    const saved=await get(path(accepted)+'/qa',qa)
    assert.deepEqual(saved.verdicts,verdict.verdicts)
    assert.deepEqual(saved.checks,verdict.checks)
    assert.deepEqual(saved.candidate,verdict.candidate)
    assert.equal((await get(path(accepted),owner)).status,'done')
  }
  await verifyR4()
  const report={candidate_id:pkg.id,cycle_id:cycle.cycle_id,sha256:pkg.package.sha256,
    ci_run:'tide/4',suite:'Smoke',passed:2,failed:0,result:'passed'}
  const submit=()=>post(path(pending)+'/qa/reports',owner,report,{revision:cycle.revision})
  assert.equal((await submit()).duplicate,false)
  assert.equal((await submit()).duplicate,true)
  const state=()=>get(base+'/releases',owner)
  const row=view=>view.platforms.find(r=>r.version===version && r.platform===pkg.platform)
  const blocked=await state()
  assert.deepEqual(row(blocked).blockers.map(t=>t.id),[pending.id])
  const request={candidate_id:pkg.id,platform:pkg.platform,version}
  await post(base+'/releases/approve',owner,request,{revision:blocked.revision,fail:'release_conflict'})
  await pass(pending,cycle)
  const ready=await state()
  assert.equal(row(ready).ready,true)
  assert.equal(row(ready).approval,null)
  await post(base+'/releases/approve',qa,request,{revision:ready.revision,fail:'forbidden'})
  const decision=await post(base+'/releases/approve',owner,request,{revision:ready.revision})
  const beforeRestart=await list()
  await stopChild([...children][0])
  await resume(beforeRestart)
  await verifyR4()
  assert.equal((await get(path(pending)+'/qa/assist',qa)).report_count,1)
  assert.equal(row(await state()).approval.id,decision.id)
  console.log('A12 synthetic Tide:',previous?'RC2 binary':'schema 5 fixture','to schema 7, r4 verdict, open cycle, CI replay and separate approval after restart OK')

  // Deliver a new snapshot while the tracker is stopped. Change ordering
  // on the next delivery to force a new cursor, with the old r4 arriving last.
  const r5=structuredClone(packages[1])
  Object.assign(r5,{id:'tide-r5',run_id:'build-5',attempt_id:'try-1',sequence:3})
  r5.sources.find(s=>s.kind==='lode').revision=5
  const bytes=Buffer.from('Tide A12 synthetic build r5')
  const file='tide-5.bin'
  writeFileSync(join(dir,file),bytes)
  Object.assign(r5.package,{file,size:bytes.length,sha256:hash(join(dir,file))})
  const change={branch:'main',revision:5,message:accepted.key+' follow-up'}

  const verifyDelivery=async()=>{
    await verifyR4()
    const {changes,packages:seen}=await get(path(accepted)+'/evidence',owner)
    assert.equal(changes.filter(c=>c.source.revision===5).length,1)
    const matches=seen.filter(b=>b.external_id===r5.id)
    assert.equal(matches.length,1)
    const [next]=matches
    assert.equal(next.attempt_id,r5.attempt_id)
    assert.equal(next.package.sha256,r5.package.sha256)
    assert.notEqual(next.package.sha256,pkg.package.sha256)
    const current=row(await state())
    assert.equal(current.approval.id,decision.id)
    assert.equal(current.candidate.id,pkg.id)
    assert.notEqual(current.candidate.id,next.id)
    return seen
  }
  const beforeDelivery=await list()
  await stopChild([...children][0])
  write('lode','source','game',[...lode,change])
  write('smelter','ci','tide',[...packages,r5])
  await resume(beforeDelivery)
  const first=await verifyDelivery()
  write('lode','source','game',[change,change,...lode])
  write('smelter','ci','tide',[r5,r5,...packages])
  await sync('online')
  assert.deepEqual(await verifyDelivery(),first)

  // A new attempt has a new external ID. A different attempt under
  // the old ID must go to quarantine without rewriting the original.
  const retry={...r5,id:'tide-r5-retry',attempt_id:'try-2',sequence:4}
  const conflict={...r5,attempt_id:'try-3'}
  write('smelter','ci','tide',[r5,retry,retry,conflict,...packages])
  const rows=await sync('quarantined')
  assert.equal(rows.find(c=>c.kind==='smelter').quarantined,1)
  const final=await verifyDelivery()
  assert.equal(final.length,first.length+1)
  assert.equal(final.filter(b=>b.external_id===retry.id && b.attempt_id===retry.attempt_id).length,1)
  console.log('A12 synthetic Tide: restart, repeated r5, late r4, separate attempt, conflict quarantined, r4 decision intact')
},previous || current)
