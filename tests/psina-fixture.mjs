// Real isolated issuer, temporary databases, actual tracker UI. Start with cwd = PSina.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { launchManaged } from '../scripts/psina-web.mjs'

export const binary = resolve(import.meta.dirname, '../target/debug/potask' + (process.platform === 'win32' ? '.exe' : ''))
const from = name => import(pathToFileURL(resolve(name)).href)
const { exchange } = await from('scripts/account-lab.mjs')
export { exchange }
const { bridge } = await from('adapters/potask/bridge.mjs')
const digest = data => createHash('sha256').update(data).digest('hex')

export async function fixture({lab,db,connect,host,peerName,clientOrigin,check=()=>{},tls=name=>readFileSync(join(db.root,'tls',name+'.pem'))}) {
  const probe = createServer().listen(0, host)
  await once(probe, 'listening')
  const origin = 'https://' + host + ':' + probe.address().port
  await new Promise(resolve => probe.close(resolve))
  const dataDir = join(db.root, 'tracker-'+randomUUID())
  execFileSync(binary, ['init', '--data-dir', dataDir], { stdio: 'pipe', windowsHide: true })
  const cert = tls('cert')
  const spki = createHash('sha256').update(new X509Certificate(cert).publicKey.export({format:'der',type:'spki'})).digest('base64')
  for (const name of ['cert.pem','key.pem']) writeFileSync(join(dataDir,name),tls(name.slice(0,-4)))
  writeFileSync(join(dataDir,'installation.json'), JSON.stringify({version:1,cert_pem_sha256:digest(cert)}))
  check('start')
  const server = await launchManaged({binary,dataDir,origin})
  try {
    async function api(path,token,body,denied=false) {
      const r=await exchange(origin+'/api/v1'+path,lab.ca,body?'POST':'GET',{
        'Content-Type':'application/json','Idempotency-Key':randomUUID(), ...(token && {Authorization:'Bearer '+token})
      },JSON.stringify(body))
      if(denied) return assert([401,403,404].includes(r.status))
      assert([200,201].includes(r.status),'tracker HTTP '+r.status+' '+JSON.parse(r.raw).error?.code)
      return JSON.parse(r.raw).data
    }
    check('local onboarding')
    const user={username:'artist',password:randomUUID()}
    const {token}=await api('/auth/activate',null,{...user,code:readFileSync(join(dataDir,'activation.txt'),'utf8').trim()})
    const {user_id:owner}=await api('/whoami',token)
    const {id:project}=await api('/projects',token,{key:'TIDE',name:'Tide'})
    const base='/projects/'+project
    const {id:team_id}=await api(base+'/teams',token,{name:'Свет'})
    const {id:other}=await api(base+'/teams',token,{name:'Звук'})
    await api(base+'/members',token,{username:user.username,role:'owner',team_id})
    const admin={username:'coordinator',password:randomUUID()}
    const invitation=await api(base+'/members',token,{username:admin.username,role:'owner',team_id:other})
    await api('/auth/activate',null,{...admin,code:invitation.code})
    await api(base+'/tasks',token,{team_id,title:'Освещение маяка'})
    await api(base+'/tasks',token,{team_id:other,title:'Чужая задача'})
    check('link')
    const installation='potask-sq'
    const team={object_type:'team',object_id:team_id,operation:'team.tasks'}
    const adapter=bridge({installation,call:server.call,team_id})
    const site=await connect({peerName,kind:'potaskuha',installation,local_id:owner,local_project:project,
      targets:[team],adapter,prove:async()=>adapter.identify((await api('/auth/login',null,user)).token),
      redirectUri:(clientOrigin??origin)+'/callback',logoutUri:(clientOrigin??origin)+'/backchannel'})
    // In a LAN pilot provision only on loopback. The operator binds the
    // registered HTTPS client after this bootstrap listener has stopped.
    if (!clientOrigin) server.attach(site,adapter)
    await site.setMode('pilot')
    await api('/whoami',token,null,true)
    await api('/auth/login',null,user,true)
    return {api,user,admin,base,team_id,other,owner,origin,server,site,team,spki,dataDir}
  } catch (error) {
    await server.close()
    throw error
  }
}
