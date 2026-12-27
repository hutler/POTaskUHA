// Trusted local launcher for one already linked tracker. No registration,
// enrollment, inventory submission, grant management or public pipe endpoint.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { launchManaged } from './psina-web.mjs'

const baseline = 'ccb3e6372ab0e0a936139588649ee8385984e5bf'
const adapterRevision = '45b39e5a1a807c52473dcf004ff3ce23a34bb7ac'
function check(value) {
  if (!value) throw Error('Invalid PSina configuration')
}
function file(path, privateFile = false) {
  const stat = lstatSync(path)
  check(stat.isFile() && (!privateFile || process.platform === 'win32' || !(stat.mode & 0o077)))
  return path
}
function origin(value) {
  const url = new URL(value)
  check(url.protocol === 'https:' && url.origin === value)
  return url
}
const text = s => typeof s === 'string' && s.length > 0 && s.length <= 512 && !/[\x00-\x1f]/.test(s)
async function open(path) {
  const directory = dirname(resolve(path))
  const config = JSON.parse(readFileSync(file(path, true)))
  const fields = ['origin','dataDir','binary','binarySha256','psinaRoot','issuer','adapterOrigin','caFile',
    'certificateFile','keyFile','clientId','clientSecretFile','installation','project','localProject','team','policyFile']
  fields.push('mode','inventoryId')
  if (Object.hasOwn(config,'lanIp')) fields.push('lanIp')
  check(Object.keys(config).length === fields.length + 2 && fields.every(key => text(config[key])))
  const local = origin(config.origin)
  check(config.lanIp !== undefined ? config.origin === 'https://tasks.studio.test:8445' &&
    config.issuer === 'https://psina.studio.test:8443' && config.adapterOrigin === 'https://psina.studio.test:8444' :
    isIP(local.hostname) === 4 && local.hostname.startsWith('127.') && local.port &&
    local.hostname !== origin(config.issuer).hostname && local.hostname !== origin(config.adapterOrigin).hostname)
  const links = new Map()
  const users = new Set()
  check(Array.isArray(config.links) && config.links.length)
  for (const {subject,local_id,link_id} of config.links) {
    check([subject,local_id,link_id].every(text) && !links.has(subject) && !users.has(local_id))
    links.set(subject,{local_id,link_id})
    users.add(local_id)
  }
  const same = (values,expected) => Array.isArray(values) && values.length===expected.length &&
    new Set(values).size===values.length && expected.every(id=>values.includes(id))
  check(['managed','pilot'].includes(config.mode) && Array.isArray(config.pilot) &&
    config.pilot.every(id=>users.has(id)) && (config.mode==='pilot')===(config.pilot.length>0))
  const at = key => resolve(directory,config[key])
  const binary = file(at('binary')), dataDir = at('dataDir')
  file(join(dataDir,'potask.db'))
  check(createHash('sha256').update(readFileSync(binary)).digest('hex') === config.binarySha256)
  const policyFile = file(at('policyFile'),true)
  const ca = readFileSync(file(at('caFile')))
  const key = readFileSync(file(at('keyFile'),true))
  const cert = readFileSync(file(at('certificateFile')))
  const clientSecret = readFileSync(file(at('clientSecretFile'),true),'utf8').trim()
  check(text(clientSecret))
  const cwd = at('psinaRoot')
  const git = (...args) => execFileSync('git',args,{cwd,stdio:'pipe',windowsHide:true,timeout:10000})
  const modules = ['adapters/potask/bridge.mjs','adapters/lode','examples/adapter','examples/oidc']
  git('diff','--exit-code',baseline,'--','src','migrations','Cargo.lock','Cargo.toml','build.rs')
  git('diff','--exit-code',adapterRevision,'--',...modules)
  const load = name => import(pathToFileURL(join(cwd,name)).href)
  const {createClient} = await load('examples/oidc/client.mjs')
  const {createTransport} = await load('examples/adapter/client.mjs')
  const {bridge} = await load('adapters/potask/bridge.mjs')
  const {policy} = await load('adapters/lode/policy.mjs')
  const {issuer,clientId,installation,project,localProject:local_project,team:team_id} = config
  const redirectUri = config.origin + '/callback'
  const rp = await createClient({issuer,clientId,clientSecret,redirectUri,ca})
  const send = createTransport({origin:config.adapterOrigin,installation,cert,key,ca})
  const server = await launchManaged({binary,dataDir,origin:config.origin,lanIp:config.lanIp})
  let client
  try {
    const adapter = bridge({installation,call:server.call,team_id})
    const authorize = r => links.get(r.principal_id)?.local_id===r.local_id && r.project_id===project
    const accepts = r => authorize(r) && r.local_project===local_project && r.object_type==='team' &&
        r.object_id===team_id && r.operation==='team.tasks'
    client = policy({adapter,send,installation,file:policyFile,verifyRecovery:async()=>false,accepts,authorize})
    const verify = () => {
      const state=client.state()
      check(state.installation===installation && state.mode===config.mode && state.inventory_id===config.inventoryId &&
        same(state.users,[...users]) && same(state.pilot,config.pilot) && state.assignments.every(accepts))
      return state
    }
    verify()
    await client.sync()
    await client.sync()
    const state = verify()
    check(!state.reconcile && !state.pendingAck)
    server.attach({rp,client,issuer,clientId,installation,project,local_project,redirectUri,links},adapter)
    const stop = () => { void server.close() }
    process.once('SIGINT',stop)
    process.once('SIGTERM',stop)
    if (process.send) process.once('disconnect',stop)
    console.log('POTaskUHA · PSina · ' + config.origin)
    await server.exited
  } finally {
    await server.close()
    client?.close()
  }
}

try {
  check(process.argv.length===4 && process.argv[2]==='--config')
  await open(process.argv[3])
} catch {
  console.error('Запуск PSina отклонён. Проверьте --config, версии, регистрацию, ключи и доступность сервера.')
  process.exitCode = 1
}
