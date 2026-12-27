// Default run uses a temporary Git repository and controlled negative examples.
// POTASK_PILOT_HANDSHAKE=1 connects to the isolated Windows pilot, after "ready".
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { cpSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { withProject, root, get, post, patch, cli, remote, tokenFile, mcp, send } from './e2e.mjs'
import { configure, seedSources } from './sources.mjs'
import { sources } from '../sdk/examples/knowledge-agent/sources.mjs'

const live = process.env.POTASK_PILOT_HANDSHAKE === '1'
const runTag = process.env.POTASK_PILOT_RUN ?? 'next'
assert(/^[a-zA-Z0-9_-]{1,48}$/.test(runTag))
const marker = name => resolve('target/pilot-'+runTag,name)
async function until(check, tries=150) {
  for (let i=0;i<tries;i++) {
    const value=await check()
    if(value) return value
    await sleep(100)
  }
  throw Error('Timed out waiting for '+check)
}

await withProject(async ({owner,editor,p,file,base,noAccess})=>{
  const dir=join(root,'sources')
  const read = name => JSON.parse(readFileSync(join(dir,name+'.json'),'utf8'))
  const write = (name,items) => writeFileSync(join(dir,name+'.json'),JSON.stringify({...read(name),items}))
  const fetchPilot=()=>{
    // Git objects can be read-only on Windows. Retain the old snapshot inside
    // this disposable fixture and copy the new one into a fresh directory.
    if(existsSync(dir))renameSync(dir,dir+'-before')
    cpSync(marker('export'),dir,{recursive:true})
  }
  const list=async name=>(await get(base+'/'+name,owner)).items
  const connections=()=>list('connections')
  const sync=async()=>{
    const old=await connections()
    await post(base+'/connections/sync',owner,{})
    return until(async()=>{
      const rows=await connections()
      if(rows.length===4 && rows.every(c=>c.last_sync && c.status!=='queued' &&
        c.last_sync!==old.find(o=>o.instance===c.instance)?.last_sync))return rows
    })
  }
  const incidents=()=>list('incidents')
  assert.deepEqual(await connections(),[])
  const invite=await post(base+'/members',owner,{username:'QA tester',role:'qa'})
  const qa=(await post('/auth/activate',null,{username:'QA tester',code:invite.code,password:randomUUID()})).token
  let fixture
  if(live){
    assert(existsSync(marker('ready')) && !existsSync(marker('approved')))
    fetchPilot()
    configure(root,p.id,dir)
  }else fixture=await seedSources(root,p.id,'TIDE-1',4)
  const pilot=live?read('pilot'):{b0:'B0',b1:'B1'}
  const events=read('shnir').items
  const raw=read('smelter').items
  const b1=raw.find(b=>b.id===pilot.b1)
  if(!live){
    b1.pipeline_id='win64'
    write('smelter',raw)
  }
  write('shnir',[...events,events[0]])
  await post(base+'/connections/sync',editor.token,{},{fail:'forbidden'})
  const first=await sync()
  assert(first.every(c=>c.status==='online'),JSON.stringify(first))
  const groups=await incidents()
  assert.equal(groups.length,2)
  const group=groups.find(g=>g.count===2)
  assert.equal(group.observed.external_id,pilot.b0)
  assert.deepEqual((await get(noAccess+'/incidents',owner)).items,[])
  const resolveGroup=g=>'/api/v1'+base+'/incidents/'+g.id+'/resolve'
  const race=await Promise.all([owner,editor.token].map(token=>send(resolveGroup(group),{
    method:'POST',token,revision:group.revision,body:{title:'Сбой при загрузке сцены'}})))
  assert.deepEqual(race.map(r=>r.status===200||r.status===201?'ok':r.status).sort(),[412,'ok'])
  const task=JSON.parse(race.find(r=>r.status<300).bytes).data.task_id
  const card=base+'/tasks/'+task
  const state=()=>get(card,owner)
  assert.equal((await state()).key,'TIDE-1')
  const second=groups.find(g=>g.count===1)
  const another=await post(base+'/tasks',owner,{title:'Сбой при загрузке сцены'})
  await post(base+'/incidents/'+second.id+'/resolve',owner,{task_id:another.id},{revision:second.revision})
  assert.equal((await get(base+'/board',owner)).total,2)
  const evidence=()=>get(card+'/evidence',owner)
  const all=await list('changes')
  assert.deepEqual(all.filter(c=>c.source.shelf_id).map(c=>c.source.version).sort(),[1,2])
  const rev=async()=>({revision:(await state()).revision})
  for(const src of b1.sources){
    const c=all.find(c=>c.source.instance===src.instance && (src.oid?c.source.oid===src.oid:c.source.revision===src.revision))
    assert(c)
    await post(card+'/evidence',owner,{change_id:c.id,role:'fix'},await rev())
  }
  const proof=await evidence()
  const b=proof.packages.find(b=>b.external_id===pilot.b1)
  assert.equal(b.quality,'confirmed')
  assert.equal(b.attempt_id,b1.attempt_id)
  assert.equal(b.package.sha256,b1.package.sha256)
  assert(!JSON.stringify(proof).includes(dir))
  const old=proof.packages.find(b=>b.external_id===pilot.b0)
  assert.equal(old.quality,'mismatch')
  await post(card+'/qa/select',owner,{candidate_id:old.id},{...await rev(),fail:'candidate_unverified'})
  const args=[...remote(file),'--project',p.id,'--task','TIDE-1']
  assert.deepEqual(cli([...args,'task','evidence']),proof)
  const select=async()=>post(card+'/qa/select',owner,{candidate_id:b.id},await rev())
  let cycle=await select()
  const board=await get(base+'/board',owner)
  assert(board.items.find(t=>t.id===task).build_label.includes(b.package.sha256.slice(0,8)))
  await post(card+'/move',owner,{status:'done',task_revision:cycle.revision},{revision:board.revision,fail:'qa_required'})
  await post(card+'/transitions',owner,{status:'done'},{...await rev(),fail:'qa_required'})
  cli([...args,'task','transition'],{status:'done',expected_revision:cycle.revision},'qa_required')
  const limited=await post(base+'/agents',owner,{name:'Minimal',scopes:['task.context']})
  const hidden=await get(card+'/context',limited.token)
  assert(hidden.missing.includes('build_evidence') && !JSON.stringify(hidden).includes(b.package.sha256))
  const initialQA=await get(card+'/qa',owner)
  assert.equal(initialQA.incidents[0].qa_url,'/#/TIDE/TIDE-1/qa')
  assert.equal(initialQA.links.length,3)
  if(!live){
    assert.deepEqual(initialQA.links.map(r=>r.url).sort(),[
      'https://ci.example.test/tide/build-1/try-1/B1/'+b.package.sha256,
      'https://lode.example.test/game/main/4',
      'https://shnir.example.test/tide/issues/lighthouse'])
  }
  const report={candidate_id:b.id,cycle_id:cycle.cycle_id,sha256:b.package.sha256,
    ci_run:'build/04/12',suite:'Tide · Smoke',passed:8,failed:0,skipped:1,result:'passed'}
  const importer=await post(base+'/agents',owner,{name:'CI',scopes:['qa.get','task.evidence','qa.import_report']})
  const reports=card+'/qa/reports'
  const receipt=randomUUID()
  const sendReport=()=>post(reports,importer.token,report,{key:receipt,revision:initialQA.revision})
  assert.equal((await sendReport()).duplicate,false)
  assert.equal((await post(reports,owner,report,await rev())).duplicate,true)
  await post(reports,editor.token,report,{...await rev(),fail:'forbidden'})
  assert.deepEqual(await get(card+'/qa',owner),initialQA)
  const scopes=['task.context','task.search','task.evidence','qa.get','qa.assist','incident.list','assignment.list','assignment.claim',
    'assignment.submit','proposal.list','proposal.create']
  const agent=await post(base+'/agents',owner,{name:'QA assistant',scopes})
  const client=await mcp(tokenFile(agent.token),p.id)
  const tools=await client.list()
  for (const op of ['qa_verdict','qa_import_report','release_approve']) assert(!tools.includes(op))
  assert(tools.includes('qa_assist'))
  const advice=await client.call('qa_assist',{task_id:task})
  assert.equal(advice.report_count,1)
  assert.equal(advice.reports[0].ci_run,report.ci_run)
  assert.deepEqual(advice.missing_checks,['manual'])
  assert(advice.suggestions.length>0)
  assert.deepEqual(await client.call('task_evidence',{task_id:task}),proof)
  const job=await post(card+'/assignments',owner,{goal:'Предложить шаги проверки'})
  const path=base+'/assignments/'+job.id
  const lease=await post(path+'/claim',agent.token,{})
  const snapshot=await client.call('task_context',{task_id:task})
  const fact=kind=>snapshot.facts.find(f=>f.kind===kind)
  assert.equal(fact('verify_in').source.id,b.id)
  if(!live){
    const evidence=fact('verify_in')
    const ref={instance_id:'ci',project:'tide',pipeline_id:'win64',run_id:b1.run_id,
      attempt_id:b1.attempt_id,path:'Win64/Tide.exe',sha256:b1.package.sha256}
    const knowledge={smelter:async()=>({...ref,allowed:true})}
    const smelter={...ref,evidence_id:evidence.id}
    assert.deepEqual((await sources({knowledge,smelter},evidence)).smelter,ref)
    await assert.rejects(sources({knowledge,smelter:{...smelter,attempt_id:'try-2'}},evidence),
      {code:'source_mismatch'})
    console.log('M15 SDK: verified Smelter package from task_context OK')
  }
  assert.equal(fact('ci_report').source.sha256,b.package.sha256)
  assert.equal(fact('observed_in').source.id,old.id)
  assert.equal(fact('duplicate_candidate').text,another.key)
  assert(!snapshot.missing.includes('build_evidence'))
  let cursor,seen=0
  do{
    const page=await get(card+'/context?budget=1024'+(cursor?'&cursor='+cursor:''),agent.token)
    assert(Buffer.byteLength(JSON.stringify(page))<=1024 && page.facts.length>0)
    cursor=page.next_cursor
    seen+=page.facts.length
    assert(seen<=snapshot.facts.length)
  }while(cursor)
  assert.equal(seen,snapshot.facts.length)
  const scenario='Загрузить Cove с seed 42 и воспроизвести сценарий crash'
  await post(path+'/submit',agent.token,{generation:lease.generation,result:scenario})
  const proposal=await client.call('proposal_create',{task_id:task,assignment_id:job.id,expected_revision:cycle.revision,
    idempotency_key:randomUUID(),evidence_ids:[fact('verify_in').id,fact('ci_report').id],missing:snapshot.missing,
    hypothesis:'Проверить сборку после исправления',action:{kind:'comment.add',text:scenario}})
  assert(proposal.facts.some(f=>f.source.id===b.id))
  assert(proposal.facts.some(f=>f.source.ci_run===report.ci_run))
  await client.close()
  const form=()=>({cycle_id:cycle.cycle_id,candidate_id:b.id,result:'passed',scenario})
  const verdict=card+'/qa/verdict'
  for(const token of [owner,agent.token]) await post(verdict,token,form(),{...await rev(),fail:'forbidden'})
  await post(verdict,qa,{...form(),candidate_id:old.id},{...await rev(),fail:'qa_conflict'})
  await post(verdict,qa,{...form(),attempt_id:'other'},{...await rev(),fail:true})
  const stale=form()
  const previous=cycle.revision
  cycle=await select()
  assert.equal((await get(card+'/qa/assist',owner)).report_count,0)
  assert.equal((await get(card+'/qa/assist?cycle_id='+report.cycle_id,owner)).report_count,1)
  await post(verdict,qa,stale,{revision:previous,fail:'revision_conflict'})
  await post(verdict,qa,{...form(),result:'failed',comment:'Контрольный отказ на первом прогоне',expected:'Сцена загружается',actual:'Клиент закрылся'},await rev())
  assert.equal((await state()).status,'in_progress')
  cycle=await select()
  const passed=await post(verdict,qa,form(),await rev())
  assert.equal((await state()).status,'done')
  assert.deepEqual(passed.verdicts.map(v=>v.result),['passed','failed'])
  console.log('QA simulation: B0, B1, scoped proposal, board/HTTP/CLI gates, stale cycle, fail, pass OK')
  if(live){
    writeFileSync(marker('approved'),new Date().toISOString(),{flag:'wx'})
    await until(()=>existsSync(marker('finished')),6000)
    fetchPilot()
  }else{
    fixture.git('commit','--allow-empty','-m','TIDE-10 unrelated')
    const stamp=new Date(Date.now()+1).toISOString()
    const regression={...events[0],occurred_at:stamp,package_id:b1.id,package_sha256:b1.package.sha256,event_id:'regression'}
    write('shnir',[...events,{...events[0],event_id:'late'},regression,regression])
  }
  await sync()
  const current=async()=>(await incidents()).find(g=>g.id===group.id)
  const after=await current()
  assert.equal(after.count,4)
  assert.equal(after.late_count,1)
  assert.equal(after.recommendation,'reopen')
  assert.equal(after.events.filter(e=>e.classification==='reopen').length,1)
  assert.deepEqual((await get(card+'/qa',owner)).verdicts,passed.verdicts)
  assert.deepEqual((await evidence()).packages.find(p=>p.id===b.id),b)
  if(live){
    const final=read('pilot')
    assert(after.events.some(e=>e.event_id===final.regression && e.classification==='reopen'))
    assert(after.events.some(e=>e.event_id===final.late && e.classification==='late'))
    assert.notEqual(final.channels[1].run_id,b.run_id)
    writeFileSync(marker('evidence.json'),JSON.stringify({pilot:final,project:p.id,task,group:after,
      second:await currentSecond(),packages:(await evidence()).packages,changes:await list('changes'),
      proposal:proposal.id,fact:fact('verify_in').id,verdicts:passed.verdicts},null,2))
    async function currentSecond(){return (await incidents()).find(g=>g.id===second.id)}
  }
  if (!live) {
    const r5=structuredClone(b1)
    Object.assign(r5,{id:'B2',run_id:'build-2',sequence:3,attempt_id:'try-2'})
    r5.sources.find(s=>s.kind==='lode').revision=5
    const bytes=Buffer.from('next scene, r5')
    Object.assign(r5.package,{file:'scene-2.bin',size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')})
    writeFileSync(join(dir,r5.package.file),bytes)
    write('lode',[...read('lode').items,{branch:'main',revision:5,message:'TIDE-1 next scene'}])
    write('smelter',[...raw,r5])
    for(let i=0;i<2;i++){
      await sync()
      const currentQA=await get(card+'/qa',owner)
      const next=await evidence()
      assert.deepEqual(currentQA.verdicts,passed.verdicts)
      assert.deepEqual(currentQA.links,initialQA.links)
      assert.equal(currentQA.candidate.sources.find(s=>s.kind==='lode').revision,4)
      assert.equal(next.packages.filter(p=>p.external_id==='B2').length,1)
      assert.equal(next.changes.filter(s=>s.source.revision===5).length,1)
      assert.equal((await state()).status,'done')
    }
    console.log('A12 synthetic Tide: r4 verdict preserved through two imports of r5')
  }
  const rows=read('shnir').items
  write('shnir',[...rows,{...rows[0],summary:'conflicting delivery'},{...rows[0],project:'foreign',event_id:'wrong'},
    {issue_id:group.issue_id,event_id:'unknown',occurred_at:new Date().toISOString(),summary:'https://invalid.invalid/untrusted'}])
  const copy=(id,changes)=>({...b1,id,attempt_id:id,...changes})
  const bad=[copy('wrong-project',{project:'other'}),copy('wrong-sha',{package:{...b1.package,sha256:'f'.repeat(64)}}),
    copy('wrong-git',{sources:b1.sources.map(s=>s.oid?{...s,oid:'1'.repeat(40)}:s)}),
    copy('wrong-lode',{sources:b1.sources.map(s=>s.revision?{...s,revision:999999}:s)}),copy('partial',{attempt_id:null}),
    copy('retry',{channel_at_selection:'another'})]
  write('smelter',[...read('smelter').items,...bad])
  const status=await sync()
  assert(status.find(c=>c.kind==='smelter').quarantined>=2)
  const checked=await evidence()
  const byId=id=>checked.packages.find(b=>b.external_id===id)
  assert(!byId('wrong-sha') && !byId('wrong-project'))
  for (const id of ['wrong-git','wrong-lode'])assert.equal(byId(id).quality,'mismatch')
  assert.equal(byId('partial').quality,'missing')
  assert.equal(byId('retry').quality,'confirmed')
  assert.notEqual(byId('retry').id,b.id)
  const reviewed=await current()
  assert.equal(reviewed.count,5)
  assert.equal(reviewed.quarantine_count,1)
  assert.equal(reviewed.review_count,1)
  assert.equal((await state()).status,'done')
  const src=join(dir,'shnir.json')
  renameSync(src,src+'.offline')
  await post(base+'/connections/sync',owner,{})
  const offline=await until(async()=>(await connections()).find(c=>c.kind==='shnir' && c.status==='retry'))
  assert(offline.last_sync)
  await patch(card,owner,{description:'Доступно без Shnir'},(await state()).revision)
  assert.equal((await get(base+'/board',owner)).total,2)
  renameSync(src+'.offline',src)
  await until(async()=>(await connections()).find(c=>c.kind==='shnir' && c.last_sync!==offline.last_sync))
  assert.equal((await current()).count,5)
  assert.equal((await evidence()).changes.filter(c=>c.role==='fix').length,2)
  configure(root,p.id,dir,['qa'])
  await post(base+'/connections/sync',owner,{})
  await until(async()=>(await connections()).length===0)
  assert.deepEqual((await evidence()).packages,[])
  assert.deepEqual(await incidents(),[])
  const restricted=await get(card+'/qa',owner)
  assert(!restricted.candidate && !restricted.links)
  await post(reports,importer.token,report,{key:receipt,revision:initialQA.revision,fail:'not_found'})
  assert(!JSON.stringify(await get(base+'/releases',owner)).includes(b.package.sha256))
  assert.equal((await get(card+'/qa',qa)).links.length,3)
  assert.equal((await get(card+'/qa',qa)).candidate.id,b.id)
  console.log('Git, Lode, Smelter, Shnir: late event, regression, quarantine, offline retry, ACL OK')
  if(!live){
    const visual=await post(base+'/tasks',owner,{type:'bug',title:'Camera shake',qa_required:true,qa_profile:'camera'})
    const manual=await post(base+'/packages',owner,{name:'Camera',platform:'Win64',sha256:'f'.repeat(64),size:42})
    const route=base+'/tasks/'+visual.id
    const selected=await post(route+'/qa/select',owner,{candidate_id:manual.id},{revision:visual.revision})
    const qaCLI=[...remote(tokenFile(qa)),'--project',p.id,'--task',visual.key]
    const check={candidate_id:manual.id,cycle_id:selected.cycle_id,scenario:'Orbit camera',result:'passed'}
    const checkArgs=[...qaCLI,'qa','verdict']
    cli(checkArgs,{...check,expected_revision:selected.revision},'invalid_input')
    const partial=cli(checkArgs,{...check,check_kind:'manual',expected_revision:selected.revision})
    cli([...qaCLI,'task','transition'],{status:'done',expected_revision:partial.revision},'qa_required')
    cli(checkArgs,{...check,check_kind:'gpu',device:'NullRHI',graphics_api:'Vulkan',expected_revision:partial.revision},'invalid_input')
    assert.equal((await get(route,owner)).status,'in_review')
    console.log('CLI: incomplete camera checks, missing kind and NullRHI cannot close the task')
  }
})
