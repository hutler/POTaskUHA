import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'

export function configure(root, project_id, dir, roles = ['owner', 'qa', 'member', 'planner'], links = true) {
  const connections = [
    {kind:'git',instance:'git',project:'client',path:'client',branch:'main',roles},
    {kind:'lode',instance:'source',project:'game',path:'lode.json',branch:'main',roles},
    {kind:'smelter',instance:'ci',project:'tide',path:'smelter.json',roles},
    {kind:'shnir',instance:'crash',project:'tide',path:'shnir.json',roles},
  ]
  if(links){
    connections.find(c=>c.kind==='lode').permalink='https://lode.example.test/{project}/{branch}/{revision}'
    connections.find(c=>c.kind==='smelter').permalink='https://ci.example.test/{project}/{run_id}/{attempt_id}/{package_id}/{sha256}'
    connections.find(c=>c.kind==='shnir').permalink='https://shnir.example.test/{project}/issues/{issue_id}'
  }
  writeFileSync(join(root,'integrations.json'), JSON.stringify({schema_version:1,projects:[{project_id,root:dir,connections}]}))
}

export async function seedSources(root, project, key, fixRevision = 2, links = true) {
  const dir = join(root, 'sources')
  const cwd = join(dir,'client')
  mkdirSync(cwd, {recursive:true})
  const git = (...args) => execFileSync('git',['-c','user.name=Tide','-c','user.email=test@example.invalid',
    '-c','commit.gpgsign=false',...args],{cwd,encoding:'utf8',windowsHide:true}).trim()
  git('init','-b','main')
  const write = (name,instance,project,items) => writeFileSync(join(dir,name+'.json'),JSON.stringify({schema_version:1,instance,project,items}))
  const lode = [], packages = []
  for (const n of [0,1]) {
    const message = n ? key+' '+key+' Исправление маяка' : key+'0 Первая сцена'
    git('commit','--allow-empty','-m',message)
    const revision = n ? fixRevision : 1
    lode.push({branch:'main',revision,message},{shelf_id:'lighthouse',version:n+1,message:key+' Проверка'})
    const file = 'scene-'+n+'.bin'
    const bytes = Buffer.from('lighthouse '+n)
    writeFileSync(join(dir,file),bytes)
    packages.push({id:'B'+n,run_id:'build-'+n,attempt_id:'try-1',platform:'Win64',lineage:'main',sequence:n+1,
      package:{name:'Tide.exe',size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),file},
      sources:[{kind:'git',instance:'git',repository:'client',oid:git('rev-parse','HEAD')},
        {kind:'lode',instance:'source',depot:'game',branch:'main',revision}],channel_at_selection:'qa'})
  }
  write('lode','source','game',lode)
  write('smelter','ci','tide',packages)
  const events = [1,2,1,3].map(n=>({issue_id:n===3?'island':'lighthouse',event_id:'event-'+n,
    occurred_at:'2026-01-02T10:00:0'+n+'Z',summary:n===3?'Тайм-аут загрузки острова':'Сбой при загрузке маяка',
    build_id:'scene',snapshot_id:'level-'+n,package_instance:'ci',package_id:'B0',package_sha256:packages[0].package.sha256}))
  write('shnir','crash','tide',events)
  configure(root,project,dir,undefined,links)
  return {dir,packages,events,write,git,lode}
}
