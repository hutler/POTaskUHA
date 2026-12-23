import assert from 'node:assert/strict'
import { once } from 'node:events'
import { join, resolve, dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { createServer } from 'node:net'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, existsSync, copyFileSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { withProject, post, get, stopChild, children, root, temp, startServer, address } from './e2e.mjs'

const win=process.platform==='win32'
const name=win?'potask.exe':'potask'
const hash=f=>createHash('sha256').update(readFileSync(f)).digest('hex')
const yes=q=>({plan:q.plan,approval:q.sha256})
await withProject(async ({base,owner})=>{
  const task=await post(base+'/tasks',owner,{title:'Tide upgrade'})
  await stopChild([...children][0])
  const data=join(root,'potask.db')
  const db=new DatabaseSync(data)
  // Reproduce the supported pre-import schema with real accounts, data and FTS.
  db.exec('ALTER TABLE connections DROP COLUMN permalink')
  for(const sql of ['reports','release','checks','extensions','imports']){
    const source=readFileSync('crates/potask-store/src/'+sql+'.sql','utf8')
    for(const [,table] of [...source.matchAll(/^CREATE TABLE (\w+) /gm)].reverse()) db.exec('DROP TABLE '+table)
  }
  db.exec('PRAGMA user_version=3')
  db.close()
  const check=()=>{
    const db=new DatabaseSync(data,{readOnly:true})
    try{
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
      assert.equal(db.prepare('SELECT key FROM tasks WHERE id=?').get(task.id).key,task.key)
      return db.prepare('PRAGMA user_version').get().user_version
    }finally{db.close()}
  }
  const installDir=join(temp,'installed')
  mkdirSync(installDir)
  const installed=join(installDir,name)
  const candidate=process.argv[2]?resolve(process.argv[2]):join(temp,name)
  const manifest=join(dirname(candidate),'manifest.json')
  if(!process.argv[2]){
    copyFileSync(resolve('target/debug',name),candidate)
    const version=execFileSync(candidate,['--version'],{encoding:'utf8'}).trim().split(' ')[1]
    writeFileSync(manifest,JSON.stringify({version,format:1,arch:'x86_64',os:win?'windows':'linux',schema:6,min_schema:1,
      binary:{name,sha256:hash(candidate)},files:{[name]:hash(candidate)}}))
  }
  copyFileSync(candidate,installed)
  appendFileSync(installed,'previous-build-test')
  const prior=hash(installed)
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
  assert.equal(check(),6)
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
  assert.equal(check(),6)
  await startServer()
  assert.equal((await get(base+'/tasks/'+task.id,owner)).title,task.title)
  console.log('Update: verified binary, schema 3 to 6, rollback, interrupted switch recovery, retry and retained session OK')
})
