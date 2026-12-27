// Windows x64, Node 22+, Git, VS C++ with CMake. Run: node scripts/pilot.mjs
// All services and credentials are temporary. Only the verified export survives.
// Use --check for a fresh rehearsal without keeping or touching any exports.
// Use --knowledge-check POTASK for the isolated M16 pilot on Smelter 1.3.1.
// POTASK_PILOT_HANDSHAKE=1 uses target/pilot-next. After ready, read export,
// verify B1 and create the sibling file approved. Wait for finished before
// reading export again. Only the operator writes approved, never this script.
// Optional overrides: PILOT_LODE (bin directory), PILOT_SMELT (Smelter checkout),
// PILOT_SHNIR (exe), CMAKE (exe). An existing export is never overwritten.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { request } from 'node:https'
import { createServer } from 'node:net'
import { basename, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const repo = resolve(import.meta.dirname, '..')
const tools = resolve(repo, '..')
const lodeBin = resolve(process.env.PILOT_LODE ?? join(tools, 'LODEAUDIT/lode/target/debug'))
const smelt = resolve(process.env.PILOT_SMELT ?? join(tools, 'smelt'))
const scene = join(smelt, 'examples/scene')
const shnir = resolve(process.env.PILOT_SHNIR ?? join(tools, 'Shnir/dist/0.8.0/shnir.exe'))
const handshake = process.env.POTASK_PILOT_HANDSHAKE === '1'
const runTag = process.env.POTASK_PILOT_RUN ?? 'next'
assert(/^[a-zA-Z0-9_-]{1,48}$/.test(runTag))
const smoke = join(repo,handshake ? 'target/pilot-'+runTag : 'target/pilot')
const marker = name => join(smoke,name)
const signal = name => writeFileSync(marker(name),new Date().toISOString()+'\n',{flag:'wx'})
const destination = join(smoke, 'export')
const knowledge = process.argv[2] === '--knowledge-check'
const check = knowledge || process.argv[2] === '--check'
assert.equal(process.argv.length,knowledge ? 4 : check ? 3 : 2,
  'Usage: node scripts/pilot.mjs [--check | --knowledge-check POTASK]')
if (knowledge) assert(statSync(resolve(process.argv[3])).isFile(), 'Expected a tracker binary')
if (handshake) {
  assert(!check,'Do not combine a handshake with --check')
  for (const name of ['ready','approved','finished']) {
    assert(!existsSync(marker(name)),'Stale pilot marker: '+name)
  }
}
assert(check || !existsSync(destination), 'Previous export exists. Use --check to repeat the verification.')
mkdirSync(smoke, {recursive:true})
const work = mkdtempSync(join(smoke, 't-'))
const dir = name => { const p = join(work, name); mkdirSync(p); return p }
const bin = dir('bin'), temp = dir('tmp')
// Keep the Git URL stable across the handshake so both runs use the same source.
const out = handshake ? destination : join(work,'export')
const client = join(out,'client')
mkdirSync(out)
mkdirSync(client)
const writer = dir('writer'), server = join(work, 'ci'), data = join(work, 'shnir')
const read = p => readFileSync(p, 'utf8')
const write = (p, obj) => writeFileSync(p, JSON.stringify(obj, null, 2) + '\n')
const sha = p => createHash('sha256').update(readFileSync(p)).digest('hex')
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
  /^(SystemRoot|WINDIR|COMSPEC|PATHEXT|OS|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|ProgramFiles.*|ProgramData|CommonProgramFiles.*|USERPROFILE|APPDATA|LOCALAPPDATA|HOMEDRIVE|HOMEPATH|USERNAME|SYSTEMDRIVE)$/i.test(k)))
Object.assign(env, {PATH:lodeBin+';'+process.env.PATH, TEMP:temp, TMP:temp,
  GIT_CONFIG_GLOBAL:'NUL', GIT_CONFIG_NOSYSTEM:'1', GIT_TERMINAL_PROMPT:'0',
  GIT_ALLOW_PROTOCOL:'file', NO_PROXY:'127.0.0.1,localhost', VSCMD_SKIP_SENDTELEMETRY:'1',
  DOTNET_CLI_TELEMETRY_OPTOUT:'1'})
const children = new Set()
let cancelled = false
for (const signal of ['SIGINT','SIGTERM']) process.on(signal,()=>{ cancelled = true })
function run(exe, args, cwd=work, extra={}, quiet=false) {
  if (cancelled) throw Error('Pilot interrupted')
  const result = spawnSync(exe, args, {cwd, env:{...env,...extra}, encoding:'utf8',
    windowsHide:true, timeout:60000, maxBuffer:8<<20})
  if (result.error) throw result.error
  if (result.status !== 0) {
    // Never echo initialization output, token values, or child environments.
    let code
    try { code = JSON.parse(result.stdout).error.code } catch {}
    throw Error(basename(exe)+' '+args[0]+' failed: '+(code || (quiet || knowledge ? result.status : result.stderr.slice(-800))))
  }
  return result.stdout.trim()
}
const parse = str => str ? JSON.parse(str) : null
async function start(exe, args, extra={}) {
  const c = spawn(exe, args, {cwd:work, env:{...env,...extra}, windowsHide:true, stdio:'ignore'})
  children.add(c)
  await once(c,'spawn')
  return c
}
async function wait(fn, seconds=20) {
  const end = Date.now()+1000*seconds
  do {
    if (cancelled) throw Error('Pilot interrupted')
    for (const c of children) assert(c.exitCode===null && !c.signalCode,basename(c.spawnfile)+' exited')
    const value = fn()
    if (value) return value
    await sleep(160)
  } while (Date.now() < end)
  throw Error('Timed out waiting for '+fn.toString())
}
async function ready(fn) {
  await wait(() => { try { fn(); return true } catch { return false } })
}
async function address() {
  const listener = createServer().listen(0,'127.0.0.1')
  await once(listener,'listening')
  const host = '127.0.0.1:'+listener.address().port
  listener.close()
  await once(listener,'close')
  return host
}
async function finish() {
  for (const child of [...children].reverse()) {
    if (child.pid && child.exitCode===null && !child.signalCode) {
      const stopped = once(child,'exit')
      child.kill()
      await stopped
    }
  }
  rmSync(work, {recursive:true,force:true,maxRetries:5})
}

const git = (...args) => run('git', ['-c','user.name=Tide pilot','-c','user.email=tide@example.invalid',...args],client)
const loded = join(lodeBin,'loded.exe'), lode = join(lodeBin,'lode.exe')
const smelter = join(bin,'smelter.exe'), agent = join(bin,'smelter-agent.exe'), game = join(bin,'smelter-game.exe')
const lodeKeys = { LODE_TOKEN_FILE:join(work,'admin.token'), LODE_CONFIG_DIR:join(work,'lode-client') }
const depot = (...args) => parse(run(lode, ['--json',...args], writer, lodeKeys))
const sm = (...args) => parse(run(smelter, ['--data-dir',server,'--server',ciURL,'--json',...args]))
const token = role => role==='admin' ? join(data,'admin.token') : join(work,'sh-'+role+'.token')
const sn = (role,...args) => parse(run(shnir, ['--data-dir',data,'--server',crashURL,'--json',
  ...(role ? ['--token-file',token(role)] : []),...args]))
let ciURL, crashURL, cmake
const lodeItems = [], packages = [], events = []
const pilot = { initial:[],channels:[],versions:{} }
const sources = [{kind:'git',url:client,branch:'main',path:'code'},
  {kind:'lode',url:'',branch:'main',path:'assets'}]
const manifest = join(work,'game.json')

async function setup() {
  const version = knowledge ? '1.3.1' : '1.2.1'
  const archive = join(smelt,'releases',version,'Smelter-'+version+'-windows-x64.zip')
  assert.equal(sha(archive),knowledge
    ? '70e2af8890504ee0accbfd55aa0d71ca7f8985c6112612c37d213b068adc0b09'
    : '09d6be3cb50068ae06b1484bebbb0e06b5442acff0c21f16bd987fc87914aaba')
  run('tar',['-xf',archive,'-C',bin,'smelter.exe','smelter-agent.exe','smelter-game.exe'])
  const vswhere = join(process.env['ProgramFiles(x86)'],'Microsoft Visual Studio/Installer/vswhere.exe')
  cmake = process.env.CMAKE || run(vswhere,['-latest','-prerelease','-products','*','-find',
    'Common7/IDE/CommonExtensions/Microsoft/CMake/CMake/bin/cmake.exe']).split(/\r?\n/)[0] || 'cmake'
  for (const command of ['git',lode,loded,smelter,agent,shnir,cmake]) {
    pilot.versions[basename(command,'.exe')] = run(command,['--version']).split(/\r?\n/)[0]
  }
  console.log(pilot.versions)
  git('init','-b','main')
  for (const file of ['main.cpp','CMakeLists.txt','shader.hpp.in','hardware.hpp']) copyFileSync(join(scene,file),join(client,file))
  const host = await address(), storage = join(work,'loded')
  const secret = run(loded,['init',storage],work,{},true).split(/\r?\n/).at(-1)
  writeFileSync(lodeKeys.LODE_TOKEN_FILE,secret,{flag:'wx',mode:0o600})
  const config = join(storage,'loded.toml')
  writeFileSync(config,'listen = "'+host+'"\ndata_dir = "."\n[modules]\nchecks = true\n')
  await start(loded,['serve','--config',config])
  lodeKeys.LODE_SERVER = 'http://'+host
  sources[1].url = lodeKeys.LODE_SERVER+'/game'
  await ready(()=>depot('whoami'))
  revise(0)
  const reader = join(work,'reader.token')
  const grant = depot('admin','agent','create','pilot-reader','--owner','admin',
    '--grant','game=read','--with-token','--scope','read')
  writeFileSync(reader,grant.token.token,{flag:'wx',mode:0o600})
  const readEnv = {...lodeKeys,LODE_TOKEN_FILE:reader}
  const ci = await address()
  ciURL = 'https://'+ci
  sm('init')
  write(join(server,'projects.json'),{projects:[{name:'tide',file:'tide.yml'}]})
  write(join(server,'tide.yml'),{version:1,sources,jobs:{tide:{command:[game,manifest],
    artifacts:['scene.exe','game.jsonl','junit.xml','crash.dmp','screen.png'],timeout_secs:180}}})
  const serve = () => start(smelter,['--data-dir',server,'serve','--listen',ci],readEnv)
  const ciProcess = await serve()
  await ready(()=>sm('list'))
  const ticket = join(work,'enroll.token')
  sm('token','--out',ticket)
  const ciAgent = await start(agent,['--server',ciURL,'--data-dir',join(work,'agent'),'--ca',join(server,'cert.pem'),
    '--token-file',ticket,'--label','tide'],readEnv)
  const crash = await address()
  crashURL = 'https://'+crash
  sn(null,'init')
  await start(shnir,['--data-dir',data,'serve','--listen',crash])
  await ready(()=>sn('admin','whoami'))
  sn('admin','projects','create','tide','Tide')
  for (const role of ['reader','publisher','agent']) {
    sn('admin','token','issue','tide',role,role,'--out',token(role),...role==='agent'?['--owner','qa']:[])
  }
  // Only for the disposable M16 installation. Rotate after all builds finish.
  return async () => {
    for (const child of [ciAgent, ciProcess]) {
      const done = once(child, 'exit')
      assert(child.kill())
      await done
      children.delete(child)
    }
    run(smelter, ['--data-dir', server, 'rotate-tokens', '--confirm'], work, {}, true)
    await serve()
    await ready(() => sm('list'))
  }
}

let revision, oid, shelf, phase
function revise(n) {
  phase = n
  const message = ['TIDE-10 Initial scene','TIDE-1 Fix Cove crash','TIDE-12 Controlled regression'][n]
  const original = read(join(scene,'main.cpp'))
  const code = original.replace('if (mode == "crash")',n===1?'if (mode == "disabled-crash")':'if (mode == "crash")')
  assert.equal(code.split('\n').findIndex(line=>line.includes('RaiseException('))+1,100)
  writeFileSync(join(client,'main.cpp'),code)
  git('add','.')
  git('commit','-m',message)
  const parent = oid
  oid = git('rev-parse','HEAD')
  if (parent) assert.equal(git('rev-parse','HEAD^'),parent)
  writeFileSync(join(writer,'tide.hlsl'),read(join(scene,'tide.hlsl'))+'\n// Cove revision '+n+'\n')
  if (n===0) depot('init',sources[1].url,'-m',message)
  else depot('commit','-m',message)
  const record = depot('log','--depot','game','--branch','main','-n','1').revisions[0]
  console.log('source',oid,record.rev,message)
  assert.equal(record.message,message)
  assert.equal(record.branch,'main')
  if (n) {
    // Both histories must advance together. Rebuilding unchanged inputs keeps
    // the same sequence even if the package or QA assignment changes.
    assert.equal(record.parent,revision)
    assert(record.rev>revision)
  }
  revision = record.rev
  lodeItems.push({branch:'main',revision,message:record.message})
  if (n<2) {
    const file = join(writer,'tide.hlsl')
    const previous = read(file)
    writeFileSync(file,previous+'// proposed\n')
    const identity = join(work,'shelf.token')
    if (!n) {
      const grant = depot('admin','agent','create','pilot-shelf','--owner','admin',
        '--grant','game=write','--with-token','--scope','read,shelve')
      writeFileSync(identity,grant.token.token,{flag:'wx',mode:0o600})
    }
    const result = parse(run(lode,['--json','shelve',...(n?['--update',String(shelf)]:[]),'-m',message],
      writer,{...lodeKeys,LODE_TOKEN_FILE:identity}))
    if (n) assert.equal(result.shelf,shelf)
    shelf = result.shelf
    assert.equal(result.version,n+1)
    lodeItems.push({shelf_id:String(shelf),version:result.version,message})
    writeFileSync(file,previous)
  }
}

async function build(name, mode='crash', cacheType='b'+phase) {
  const cache = join(work,cacheType)
  write(manifest,{
    engine:'Tide 1.0', scene:'Cove',camera:'harbor',seed:42,time_ms:1000,settings:'640x360',warmup:5,
    assets:[{path:'assets/tide.hlsl',sha256:sha(join(writer,'tide.hlsl'))}],
    build:[[process.execPath,join(import.meta.dirname,'pilot-build.mjs'),cmake,cache]],
    toolchain_file:'toolchain.json',game:['./scene.exe',mode,'cpu'],package:'scene.exe',
    timeout_secs:mode==='timeout'?1:25,gpu:'software',driver:'software',max_diff:0.001,max_bytes:32<<20
  })
  const start = sm('start','tide')
  const id = start.runs[0].run_id
  assert.match(id,/^[a-f0-9-]{36}$/)
  const run = await wait(()=>{ const state=sm('status',id)
    return ['failed','lost','succeeded'].includes(state.status) && state },190)
  const expected = phase===1?'succeeded':'failed'
  if (!knowledge && (run.status!==expected || !existsSync(join(cache,'scene.exe')))) console.log(sm('logs',id).text?.slice(-1500))
  assert.equal(run.status,expected)
  const plan = sm('details',start.pipeline_id||start.id)
  const report = sm('--role','reader','game',id), artifacts = sm('artifacts',id)
  const {attempt_id,build:pkg} = report
  console.log(name,id,attempt_id,report.result.status,pkg?.sha256)
  assert.equal(report.result.status,phase===1?'passed':mode)
  assert.equal(report.run_id,id)
  assert.equal(plan.runs[0].run_id,id)
  assert.equal(plan.runs[0].status,expected)
  assert(attempt_id)
  assert.equal(plan.runs[0].attempt_id,attempt_id)
  assert.equal(plan.plan.sources.length,2)
  if (phase!==1 && mode==='crash') assert.equal(report.dump.path,'crash.dmp')
  assert.equal(plan.plan.sources[0].revision,oid)
  assert.equal(plan.plan.sources[1].revision,String(revision))
  for (const [i,src] of sources.entries()) {
    assert.equal(plan.plan.sources[i].kind,src.kind)
    assert.equal(plan.plan.sources[i].url,src.url)
  }
  assert.equal(plan.plan.sources[1].branch,'main')
  assert.equal(pkg.package,'scene.exe')
  assert.equal(pkg.sha256,sha(join(cache,pkg.package)))
  const exportDir = dir(id)
  for (const [label,body] of Object.entries({plan,report,artifacts})) write(join(exportDir,label+'.json'),body)
  for (const file of [pkg.package,'game.jsonl',...(report.dump ? ['crash.dmp'] : [])]) {
    const row = artifacts.find(a=>a.path===file)
    assert.equal(artifacts.filter(a=>a.path===file).length,1)
    assert.equal(row.job_id,report.job_id)
    assert.equal(row.attempt_id,attempt_id)
    assert.equal(row.run_id,id)
    const p = join(exportDir,file)
    sm('download',id,file,'--out',p)
    assert.equal(row.sha256,sha(p))
    assert.equal(row.size,statSync(p).size)
  }
  const image = join(exportDir,pkg.package)
  assert.equal(pkg.sha256,sha(image))
  assert.equal(pkg.size,statSync(image).size)
  const file = pkg.sha256+'.exe'
  if (!existsSync(join(out,file))) copyFileSync(image,join(out,file))
  const item = {id,run_id:id,attempt_id,platform:'windows-x64',
    package:{name:pkg.package,size:pkg.size,sha256:pkg.sha256,file},
    sources:[{kind:'git',instance:'git',repository:'client',oid},
      {kind:'lode',instance:'source',depot:'game',branch:'main',revision}],
    lineage:'tide-main',sequence:revision}
  if (knowledge) {
    assert.equal(plan.project,'tide')
    assert.equal(plan.pipeline_id,start.pipeline_id)
    assert(plan.pipeline_id)
    item.pipeline_id=plan.pipeline_id
  }
  packages.push(item)
  return {item,exportDir,cache,plan}
}

const issues = () => sn('reader','issues','list','tide').items
async function deliver({item,exportDir,cache}, repeat=false) {
  const send = () => sn('publisher','import','smelter','tide',exportDir,'--instance','ci')
  const {event_id,build_id,receipt_id} = send()
  assert(receipt_id && event_id && build_id)
  if (repeat) assert.equal(send().receipt_id,receipt_id)
  if (existsSync(join(exportDir,'crash.dmp'))) {
    const trace = () => sn('reader','stacktrace','tide',event_id)
    await wait(()=>!['pending','dump_pending'].includes(trace().status))
    if (trace().status!=='complete') sn('publisher','symbols','upload','tide',build_id,join(cache,'scene.pdb'))
    await wait(()=>trace().status==='complete')
    const frame = trace().frames.find(f=>f.project)
    assert.equal(frame.file,'main.cpp')
    assert.equal(frame.line,100)
  }
  const event = await wait(()=>{
    const e = sn('reader','events','show','tide',event_id)
    return e.issue_id && e
  })
  const {issue_id,occurred_at,build} = event
  assert.equal(event.source,'trusted')
  assert.equal(event.build_id,build_id)
  assert.equal(build.ci.instance,'ci')
  assert.equal(build.ci.project,'tide')
  assert.equal(build.ci.run_id,item.run_id)
  assert.equal(build.ci.attempt_id,item.attempt_id)
  assert.equal(build.package.sha256,item.package.sha256)
  assert.equal(build.package.name,item.package.name)
  assert.equal(build.package.size,item.package.size)
  assert.equal(build.sources.find(s=>s.kind==='git').commit,item.sources[0].oid)
  const l = build.sources.find(s=>s.kind==='lode')
  assert.equal(l.instance,'127.0.0.1')
  assert.equal(l.port,Number(new URL(sources[1].url).port))
  assert.equal(l.revision,item.sources[1].revision)
  assert.equal(l.depot,'game')
  assert.equal(l.branch,'main')
  const input = join(work,'context.json')
  write(input,{project_id:'tide',issue_id,event_id})
  const {snapshot_id} = sn('agent','op','get_context','--input',input)
  assert(snapshot_id)
  const summary = issues().find(group=>group.issue_id===issue_id).title
  assert(summary)
  console.log('Shnir',summary,issue_id,event_id)
  events.push({issue_id,event_id,occurred_at,summary,build_id,snapshot_id,
    package_id:item.id,package_instance:'ci',package_sha256:item.package.sha256})
  return event_id
}
async function promote({item}) {
  const expected_id = pilot.channels.at(-1)?.id ?? null
  const body = {project:'tide',channel:'qa',action:'assign',expected_id,
    request_id:randomUUID(),run_id:item.run_id,sha256:item.package.sha256,confirm:true}
  const published = await new Promise((ok,fail)=>{
    const req = request(ciURL+'/api/v1/channels',{method:'POST',ca:readFileSync(join(server,'cert.pem')),agent:false,
      headers:{'content-type':'application/json',authorization:'Bearer '+read(join(server,'publisher.token')).trim()}}, res=>{
      res.resume()
      res.on('end',()=>res.statusCode===200?ok(true):fail(Error('QA HTTP '+res.statusCode)))
    })
    req.setTimeout(15000,()=>req.destroy(Error('QA request timeout')))
    req.on('error',fail)
    req.end(JSON.stringify(body))
  })
  assert(published)
  const active = sm('channels','tide').find(c=>c.channel==='qa' && c.active)
  assert.equal(active.run_id,item.run_id)
  assert.equal(active.attempt_id,item.attempt_id)
  assert.equal(active.sha256,item.package.sha256)
  assert.equal(active.previous_id,expected_id)
  const {id,run_id,attempt_id,sha256,channel,previous_id} = active
  pilot.channels.push({id,run_id,attempt_id,sha256,channel,previous_id})
  item.channel_at_selection = channel
}
function exportData(visiblePackages=packages) {
  function publish(name,body) {
    const file = name+'.json'
    write(join(work,file),body)
    renameSync(join(work,file),join(out,file))
  }
  const save = (name,instance,project,items) =>
    publish(name,{schema_version:1,instance,project,items})
  save('lode','source','game',lodeItems)
  save('smelter','ci','tide',visiblePackages)
  save('shnir','crash','tide',events)
  publish('pilot',pilot)
  if (knowledge) return
  if (check) return console.log('Pilot verification passed, discarding temporary work')
  if (!handshake) renameSync(out,destination)
  console.log('Verified export',destination)
}

async function rehearsal() {
  const b0 = await build('B0')
  pilot.b0 = b0.item.id
  pilot.initial.push(await deliver(b0,true))
  const again = await build('B0 repeat')
  assert.equal(again.item.package.sha256,b0.item.package.sha256)
  pilot.initial.push(await deliver(again))
  assert.equal(issues().length,1)
  assert.equal(issues()[0].count,2)
  pilot.second_issue = await deliver(await build('timeout','timeout'))
  assert.equal(issues().length,2)
  const late = await build('B0 delayed')
  assert.equal(late.item.package.sha256,b0.item.package.sha256)
  revise(1)
  const b1 = await build('B1')
  pilot.b1 = b1.item.id
  await promote(b1)
  if (handshake) {
    exportData(packages.filter(item=>item.id!==late.item.id))
    assert(!existsSync(marker('approved')),'Approval arrived before B1 was ready')
    signal('ready')
    console.log('B1 ready. Awaiting',marker('approved'))
    await wait(()=>existsSync(marker('approved')) && statSync(marker('approved')).isFile(),40*60)
    assert.equal(sm('channels','tide').find(c=>c.channel==='qa' && c.active)?.run_id,pilot.b1)
    console.log('Approval received. Advancing QA.')
  }
  const next = await build('QA follow-up','crash','qa-rebuild')
  assert.notEqual(next.item.package.sha256,b1.item.package.sha256)
  await promote(next)
  pilot.qa_next = next.item.id
  pilot.late = await deliver(late)
  revise(2)
  const b2 = await build('B2')
  assert.notEqual(b2.item.package.sha256,b1.item.package.sha256)
  pilot.b2 = b2.item.id
  pilot.regression = await deliver(b2,true)
  assert.equal(issues().length,2)
  assert.equal(issues().find(i=>i.issue_id===events[0].issue_id).count,4)
  assert.equal(events.at(-1).issue_id,events[0].issue_id)
  assert.equal(new Set(events.map(e=>e.event_id)).size,events.length)
  assert.deepEqual(sm('details',b0.plan.pipeline_id).plan.sources,b0.plan.plan.sources)
  assert.deepEqual(sm('details',b1.plan.pipeline_id).plan.sources,b1.plan.plan.sources)
  exportData()
}

try {
  const rotatePilot = await setup()
  if (knowledge) {
    const { verifySmelter } = await import('../tests/knowledge-smelter.mjs')
    const previous = await build('B0')
    await deliver(previous,true)
    revise(1)
    const current = await build('B1')
    exportData()
    await verifySmelter(resolve(process.argv[3]), out, current.item, {
      reader: (...args) => sm('--role','reader',...args),
      lode: { origin: lodeKeys.LODE_SERVER, token: read(join(work,'reader.token')).trim(),
        revoke: () => depot('admin','agent','disable','pilot-reader') },
      shnir: { origin: crashURL, token: read(token('reader')).trim(), ca: read(join(data,'cert.pem')),
        issue: events[0].issue_id, revoke: () => sn('admin','token','revoke','tide','reader') },
      ci: { origin: ciURL, token: read(join(server,'reader.token')).trim(), ca: read(join(server,'cert.pem')),
        revoke: rotatePilot },
    })
  } else await rehearsal()
} finally { await finish() }
if (handshake) signal('finished')
