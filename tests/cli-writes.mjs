// End-to-end verification for the quick start, using an isolated data directory.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

const exe = resolve(process.argv[2] || (process.platform === 'win32' ? 'target/debug/potask.exe' : 'target/debug/potask'))
const cwd = mkdtempSync(join(tmpdir(), 'potask-cli-'))
const password = randomUUID()
const secrets = [password]

function invoke(args, body, failure=false) {
  const mcp = args.includes('mcp')
  const cmd = [...(mcp ? [] : ['--json']), ...args]
  if (!mcp && body) cmd.push('--input', '-')
  const input = body ? JSON.stringify(body)+'\n' : undefined
  const p = spawnSync(exe,cmd,{cwd,input,encoding:'utf8',timeout:20000})
  if(p.error) throw p.error
  for(const key of secrets) assert(!(p.stdout+p.stderr).includes(key),'private value printed')
  const result = JSON.parse(p.stdout)
  assert.equal(p.status===0,!failure,result.error?.code)
  return failure ? result.error : mcp ? result.result.structuredContent.data : result.data
}

let proc
try {
  const probe=createServer().listen(0,'127.0.0.1')
  await once(probe,'listening')
  const host='127.0.0.1:'+probe.address().port
  await new Promise(resolve=>probe.close(resolve))
  const remote=['--server','https://'+host]
  invoke(['init'])
  const initial=readFileSync(join(cwd,'.potask/activation.txt'),'utf8').trim()
  secrets.push(initial)
  invoke(['activation','renew','--out','renewed.token'])
  const code=readFileSync(join(cwd,'renewed.token'),'utf8').trim()
  secrets.push(code)
  proc=spawn(exe,['--listen',host,'serve'],{cwd,windowsHide:true})
  await once(proc.stderr,'data')
  const activate=[...remote,'auth','activate','--out','admin.token']
  const credentials={username:'test-cli',password}
  assert.equal(invoke(activate,{...credentials,code:initial},true).code,'unauthenticated')
  assert(!existsSync(join(cwd,'admin.token')))
  invoke(activate,{...credentials,code})
  secrets.push(readFileSync(join(cwd,'admin.token'),'utf8').trim())
  const owner=[...remote,'--token-file','admin.token']
  const project=invoke([...owner,'project','create'],{name:'Маяк',key:'TIDE'})
  const scope=['--project',project.id]
  const member=invoke([...owner,...scope,'member','add','--out','invite.token'],{username:'Ира',role:'member'})
  assert(!member.code && existsSync(join(cwd,'invite.token')))
  const agent=invoke([...owner,...scope,'agent','create','--out','writer.token'],{
    name:'Помощник',scopes:['task.get','task.create','comment.add']
  })
  assert(!agent.token)
  secrets.push(readFileSync(join(cwd,'writer.token'),'utf8').trim())
  const writer=[...remote,...scope,'--token-file','writer.token']
  const task=invoke([...writer,'task','create'],{title:'Проверить сборку маяка'})
  const revision=invoke([...owner,...scope,'--task',task.key,'task','update','--expected-revision','1'],{priority:'high'})
  assert.equal(revision.revision,2)
  const call={jsonrpc:'2.0',id:1,method:'tools/call',params:{
    name:'comment_add',arguments:{task_id:task.key,body:'Проверка MCP',idempotency_key:randomUUID()}
  }}
  const result=invoke([...writer,'mcp'],call)
  assert.equal(result.body,'Проверка MCP')
  assert.equal(invoke([...writer,'mcp'],call).id,result.id)
  assert.equal(invoke([...writer,'task','get','--task',task.key]).comments.length,1)
  proc.kill()
  await once(proc,'exit')
  await wait(50)
  assert.equal(invoke(['activation','renew','--out','disabled.token'],undefined,true).code,'forbidden')
  assert(!existsSync(join(cwd,'disabled.token')))
  console.log('CLI writes, invitation, bootstrap renewal, narrow MCP writer and safe replay OK')
} finally {
  if(proc && proc.exitCode===null && proc.signalCode===null) {
    proc.kill()
    await once(proc,'exit')
  }
  rmSync(cwd,{recursive:true,force:true,maxRetries:4})
}
