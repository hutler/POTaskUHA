// Run every regression against the exact executable unpacked from the ZIP.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
const dir=resolve(process.argv[2] || 'target/candidate/extracted')
const read=name=>readFileSync(join(dir,name))
const hash=bytes=>createHash('sha256').update(bytes).digest('hex')
const manifest=JSON.parse(read('manifest.json'))
for(const [file,sha] of Object.entries(manifest.files)) assert.equal(hash(read(file)),sha,file)
assert(read('LICENSE').toString().startsWith('MIT License'))
assert(read('AGENTS.md').toString().includes('deploy plan'))
const binary=join(dir,manifest.binary.name)
const info=execFileSync(binary,['--version'],{cwd:dir,encoding:'utf8'}).trim()
assert.equal(info,'potask '+manifest.version)
const record={version:manifest.version,commit:manifest.commit,os:process.platform,node:process.version,
  sha256:manifest.binary.sha256,manifest:hash(read('manifest.json')),steps:[]}
const previous=process.argv[3] && resolve(process.argv[3])
if(previous){
  record.upgrade={from:execFileSync(previous,['--version'],{encoding:'utf8'}).trim(),
    sha256:hash(readFileSync(previous)),fixture:'Tide',gpu:false}
  assert.equal(record.upgrade.from,'potask 1.0.0-rc.2')
}
mkdirSync('target/ci',{recursive:true})
for(const test of ['deploy','maintenance','update','audit','e2e','planning','delegation','integrations',
  'gantt','imports','extensions','cli-writes','ux-server','ux-board','ux-quality','ux-gantt','ux-admin','observe']){
  console.log('RC',test,info)
  const step={test,ok:false}
  const at=performance.now()
  record.steps.push(step)
  try {
    const args=['tests/'+test+'.mjs',binary]
    if(test==='update' && previous)args.push(previous)
    execFileSync(process.execPath,args,{stdio:'inherit',timeout:240000,env:{...process.env,CI:'true'}})
    assert.equal(hash(read(manifest.binary.name)),record.sha256)
    step.ok=true
  }finally{
    step.ms=Math.round(performance.now()-at)
    writeFileSync('target/ci/candidate.json',JSON.stringify(record,null,2)+'\n')
  }
}
