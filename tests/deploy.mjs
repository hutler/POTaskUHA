// Isolated A9 installation. This test never approves or registers an OS service.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const src = resolve(process.argv[2] || (process.platform === 'win32' ? 'target/debug/potask.exe' : 'target/debug/potask'))
const tmp = mkdtempSync(join(tmpdir(), 'potask-deploy-'))
const binary = join(tmp, basename(src))
const root = join(tmp, 'Данные Tide')
const digest = (raw) => createHash('sha256').update(raw).digest('hex')
const approval = (result) => ({ plan: result.plan, approval: result.sha256 })
let server, reserve
const listeners = new Set()
async function occupy(port = 0) {
  const tcp = createServer().listen(port, '127.0.0.1')
  listeners.add(tcp)
  await once(tcp, 'listening')
  return tcp
}
async function release(tcp) {
  if (listeners.delete(tcp)) await new Promise((ok) => tcp.close(ok))
}
let listen
function run(action, input, failure, dir = root, address = listen) {
  const args = ['--json', '--data-dir', dir, '--listen', address]
  if (input !== undefined) args.push('--input', '-')
  const result = spawnSync(binary, [...args, 'deploy', action], {
    input: JSON.stringify(input), cwd: tmp, encoding: 'utf8', windowsHide: true, timeout: 30000,
  })
  if (result.error) throw result.error
  assert.doesNotMatch(result.stdout + result.stderr, /BEGIN PRIVATE KEY|BEGIN CERTIFICATE/)
  const answer = JSON.parse(result.stdout)
  assert.equal(answer.schema_version, 1)
  if (failure) {
    assert(result.status > 0, 'unexpected success on ' + action)
    assert.equal(answer.error.code, failure)
    return
  }
  assert.equal(result.status, 0, action + ': ' + JSON.stringify(answer.error))
  return answer.data
}
function snapshot() {
  return Object.fromEntries(readdirSync(root).map((name) => [name, digest(readFileSync(join(root, name)))]))
}
try {
  copyFileSync(src, binary)
  reserve = await occupy()
  const port = reserve.address().port
  listen = '127.0.0.1:' + port
  run('plan', {}, 'listen_unavailable')
  assert(!existsSync(root))
  await release(reserve)
  run('check', undefined, 'not_initialized')
  run('plan', { ttl_seconds: 0 }, 'invalid_input')
  run('plan', { wrong: true }, 'invalid_input')
  run('plan', { service: 'true' }, 'invalid_input')
  run('check', { wrong: 1 }, 'invalid_input')
  run('apply', { wrong: 1 }, 'invalid_input')
  const short = run('plan', { ttl_seconds: 1 })
  await sleep(1100)
  run('apply', approval(short), 'approval_expired')
  assert(!existsSync(root))
  const fresh = run('plan')
  const { plan, sha256 } = fresh
  assert.equal(fresh.status, 'planned')
  assert.equal(plan.service, false)
  assert.equal(plan.account, 'operator')
  assert.equal(plan.target, root)
  assert.equal(plan.listen, listen)
  assert.equal(plan.binary_sha256, digest(readFileSync(binary)))
  assert.equal(sha256, digest(JSON.stringify(plan)))
  assert(plan.free_bytes >= plan.minimum_free_bytes)
  assert(plan.added.includes('potask.db'))
  assert(plan.unchanged.includes('firewall'))
  const signed = approval(fresh)
  run('apply', { ...signed, approval: '0'.repeat(64) }, 'deployment_conflict')
  run('apply', { ...signed, plan: { ...plan, host: 'different' } }, 'deployment_conflict')
  run('apply', { ...signed, register_service: true }, 'forbidden')
  const unsignedService = { ...plan, service: true }
  run('apply', { plan: unsignedService, approval: digest(JSON.stringify(unsignedService)) }, 'forbidden')
  run('apply', signed, 'deployment_conflict', join(tmp, 'другой'))
  reserve = await occupy(port)
  run('apply', signed, 'listen_unavailable')
  await release(reserve)
  assert(!existsSync(root))
  assert(!existsSync(join(tmp, 'другой')))
  const foreign = join(tmp, 'foreign')
  mkdirSync(foreign)
  writeFileSync(join(foreign, 'existing.txt'), 'untouched')
  run('apply', signed, 'incomplete_installation', foreign)
  assert.deepEqual(readdirSync(foreign), ['existing.txt'])
  const link = join(tmp, 'indirect')
  symlinkSync(foreign, link, process.platform === 'win32' ? 'junction' : 'dir')
  run('plan', {}, 'deployment_conflict', link)
  // Even an empty directory appearing after approval invalidates the plan.
  mkdirSync(root)
  run('apply', signed, 'deployment_conflict')
  assert.deepEqual(readdirSync(root), [])
  console.log('Deploy: port, expiry, altered plan, explicit service consent, foreign path and path drift OK')

  const empty = run('plan', { service: false })
  assert.equal(empty.plan.state, 'empty')
  const initialized = run('apply', approval(empty))
  assert.equal(initialized.status, 'installed')
  const snapshot1 = snapshot()
  assert.equal(initialized.cert_pem_sha256, snapshot1['cert.pem'])
  assert.equal(run('check').status, 'ready')
  assert.equal(run('apply', approval(empty)).status, 'unchanged')
  const steady = run('plan')
  assert.equal(steady.status, 'unchanged')
  assert.deepEqual(steady.plan.added, [])
  assert.equal(run('apply', approval(steady)).status, 'unchanged')
  assert.deepEqual(snapshot(), snapshot1)
  assert(!JSON.stringify(steady).includes(readFileSync(join(root, 'activation.txt'), 'utf8').trim()))

  const second = join(tmp, 'new')
  const other = run('plan', undefined, undefined, second)
  assert.equal(run('apply', approval(other), undefined, second).status, 'installed')
  assert.notEqual(digest(readFileSync(join(second, 'cert.pem'))), snapshot1['cert.pem'])
  writeFileSync(join(second, 'cert.pem'), 'changed')
  run('check', undefined, 'incomplete_installation', second)
  console.log('Deploy: new and existing directories, TLS, no secret output or repeated writes OK')

  server = spawn(binary, ['--data-dir', root, '--listen', listen, 'serve'], {
    cwd: tmp, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
  })
  await Promise.race([
    once(server.stderr, 'data'),
    once(server, 'exit').then(() => { throw Error('server startup failed') }),
    sleep(10000, null, { ref: false }).then(() => { throw Error('server startup timeout') }),
  ])
  const live = run('check')
  assert.equal(live.status, 'running')
  assert.equal(live.version, plan.version)
  assert.equal(live.cert_pem_sha256, initialized.cert_pem_sha256)
  assert.equal(live.health_checked, true)
  assert.equal(run('plan').status, 'unchanged')
  run('apply', approval(steady), 'deployment_conflict')
  assert.equal(run('apply', approval(empty)).status, 'unchanged')
  assert.equal(digest(readFileSync(join(root, 'key.pem'))), snapshot1['key.pem'])
  console.log('Deploy: pinned HTTPS /health, live version, unchanged replay and process-state conflict OK')
} finally {
  if (server?.pid && server.exitCode === null && !server.signalCode) {
    const stopped = once(server, 'exit')
    server.kill()
    await stopped
  }
  for (const tcp of listeners) await release(tcp)
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 })
}
