// A16.1 tracker-side drill. Real binaries, SQLite, updater, HTTPS and mTLS.
// Only the SHARillA client is simulated. This is not joint acceptance.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { request } from 'node:https'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  withProject, cli, local, get, post, send, guardSecret, root, temp, startServer, server, stopChild,
} from './e2e.mjs'

const exe = process.platform === 'win32' ? 'potask.exe' : 'potask'
const current = resolve(process.argv[2] || join('target', 'debug', exe))
const rc3 = process.argv[3] && resolve(process.argv[3])
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const approve = result => ({ plan: result.plan, approval: result.sha256 })
const stop = () => stopChild(server)
const host = '127.0.0.1'
const report = { test: 'A16.1', platform: process.platform, peer: 'simulated-mTLS-client', joint: false }
const run = (bin, args, input) => execFileSync(bin, args, {
  cwd: temp, input: JSON.stringify(input), encoding: 'utf8', timeout: 30000, windowsHide: true,
})
let stage = 'versions', sandbox

function build(bin) {
  const version = run(bin, ['--version']).trim().split(' ')[1]
  const catalog = JSON.parse(run(bin, ['--json', 'catalog'])).data.items.map(op => op.name)
  return { version, sha256: sha(bin), preview: catalog.includes('task.preview'), attest: catalog.includes('knowledge.attest') }
}

// Stage a minimal local package. Its manifest and the installation both live
// under withProject's disposable directory, never next to the supplied builds.
function upgrade(installed) {
  const dir = join(temp, 'candidate')
  mkdirSync(dir)
  const binary = join(dir, exe)
  copyFileSync(current, binary)
  const manifest = join(dir, 'manifest.json')
  const { version, sha256 } = report.current
  const schema = 7
  writeFileSync(manifest, JSON.stringify({
    version, format: 1, arch: process.arch === 'x64' ? 'x86_64' : 'aarch64',
    os: process.platform === 'win32' ? 'windows' : process.platform,
    schema, min_schema: 1, binary: { name: exe, sha256 }, files: { [exe]: sha256 },
  }))
  const update = (action, input) => JSON.parse(run(binary, [
    '--json', ...local(), '--input', '-', 'update', action,
  ], input)).data
  const plan = update('plan', { installed, manifest_sha256: sha(manifest) })
  assert.equal(plan.plan.details.from_sha256, report.rc3.sha256)
  assert.equal(plan.plan.details.to_schema, schema)
  const result = update('apply', approve(plan))
  assert.equal(result.status, 'updated')
  assert.equal(result.schema, schema)
  assert.equal(sha(installed), sha256)
  assert.equal(sha(join(result.backup, exe)), report.rc3.sha256)
  report.upgrade = 'verified'
}

function command(name, input, dir = root, out, fail) {
  return cli([...local(dir), ...(out ? ['--out', out] : []), ...name.split(' ')], input, fail)
}

function snapshot(name) {
  const backup = join(temp, name)
  const created = command('backup create', {}, root, backup)
  assert.equal(created.status, 'created')
  assert.equal(command('backup verify', { backup }).checksum, created.checksum)
  for (const file of ['cert.pem', 'key.pem', 'sharilla.json', 'sharilla']) {
    assert(!existsSync(join(backup, file)))
  }
  const db = new DatabaseSync(join(backup, 'potask.db'), { readOnly: true })
  try {
    assert.equal(db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name GLOB 'knowledge_*'").get().n, 0)
    assert.equal(db.prepare('SELECT count(*) n FROM sessions').get().n, 0)
  } finally { db.close() }
  return { backup, checksum: created.checksum }
}

async function seed({ base, owner }) {
  const task = await post(base + '/tasks', owner, { title: 'RC3 сохранение', description: 'Версия для проверки' })
  const card = base + '/tasks/' + task.id
  await post(card + '/comments', owner, { body: 'Проверено на стенде' })
  const contents = Buffer.from('fixture ' + randomUUID())
  const file = await post(card + '/attachments', owner, { name: 'proof.txt', content_base64: contents.toString('base64') })
  const worker = await post(base + '/agents', owner, { name: 'Tester', scopes: ['assignment.claim', 'assignment.submit'] })
  guardSecret(worker.token)
  const job = await post(card + '/assignments', owner, { agent_id: worker.agent_id, goal: 'Проверить сохранение' })
  const path = base + '/assignments/' + job.id
  const { generation } = await post(path + '/claim', worker.token, {})
  const result = 'Проверка завершена'
  await post(path + '/submit', worker.token, { generation, result })
  const before = await get(card, owner)
  const history = await get(card + '/history', owner)
  assert(history.items.length > 0 && before.comments.length === 1)
  return async token => {
    assert.deepEqual(await get(card, token), before)
    assert.deepEqual(await get(card + '/history', token), history)
    const reports = await get(base + '/assignments?task_id=' + task.id, token)
    assert(reports.items.some(item => item.id === job.id && item.status === 'submitted' && item.result === result))
    const download = await send('/api/v1' + card + '/attachments/' + file.id, { token })
    assert.equal(download.status, 200)
    assert(contents.equals(download.bytes))
  }
}

async function port() {
  const socket = createServer().listen(0, host)
  await once(socket, 'listening')
  const id = socket.address().port
  await new Promise(resolve => socket.close(resolve))
  return id
}

function identity() {
  const dir = join(temp, randomUUID())
  command('init', undefined, dir)
  return { cert: readFileSync(join(dir, 'cert.pem')), key: readFileSync(join(dir, 'key.pem')) }
}

function configure(dir, config, tracker, peer) {
  const trust = join(dir, 'sharilla')
  mkdirSync(trust, { recursive: true })
  for (const name of ['cert', 'key']) writeFileSync(join(trust, name + '.pem'), tracker[name], { mode: 0o600 })
  writeFileSync(join(trust, 'peer.pem'), peer.cert)
  writeFileSync(join(dir, 'sharilla.json'), JSON.stringify(config))
}

// There is no external registry, L2 publication or mock server. Exercise only
// the authenticated terminal methods on the tracker with a test client.
function client(port, project_id, tracker, peer) {
  return (op, data, expected = 'ok') => new Promise((resolve, reject) => {
    const request_id = randomUUID()
    const req = request({
      ...peer, ca: tracker.cert, hostname: host, port, agent: false, method: 'POST',
      path: '/bridge/v1', headers: { 'Content-Type': 'application/json' }, timeout: 5000,
    }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('error', reject)
      res.on('end', () => {
        try {
          assert.equal(res.statusCode, 200)
          const reply = JSON.parse(Buffer.concat(chunks))
          assert.equal(reply.request_id, request_id)
          assert.equal(reply.result, expected)
          if (expected === 'unavailable') assert.deepEqual(reply.data, {})
          resolve(reply.data)
        } catch (e) { reject(e) }
      })
    })
    req.on('timeout', () => req.destroy(new Error('mTLS timeout')))
    req.on('error', reject)
    req.end(JSON.stringify({ version: 1, sender: 'studio', recipient: 'tracker', request_id, project_id, space_id: 'qa', op, data }))
  })
}

async function bind(pairing, token, rpc) {
  assert.equal((await get(pairing, token)).state, 'unpaired')
  const { pairing_code } = await post(pairing + '/start', token, {})
  guardSecret(pairing_code)
  const binding_id = randomUUID()
  const { generation } = await rpc('pair.approve', {
    binding_id, pairing_code, remote_name: 'Operator', expires_at: Math.floor(Date.now() / 1000) + 3600,
  })
  assert.equal((await post(pairing + '/confirm', token, { generation })).state, 'active')
  return { binding_id, generation }
}

async function attempt({ base, owner }, task, binding, rpc) {
  const { agent_id, token } = await post(base + '/agents', owner, {
    name: 'Draft', scopes: ['assignment.claim', 'assignment.submit', 'knowledge.attest'],
  })
  guardSecret(token)
  const job = await post(base + '/tasks/' + task.id + '/assignments', owner, { agent_id, goal: 'Проверить документ' })
  const path = base + '/assignments/' + job.id
  const { generation } = await post(path + '/claim', token, {})
  const challenge_id = randomUUID()
  const { attestation } = await post(path + '/knowledge/attest', token, { generation, task_revision: task.revision, challenge_id })
  guardSecret(attestation)
  const shared = {
    assignment_id: job.id, agent_id, generation, task_id: task.id, task_revision: task.revision,
    binding_id: binding.binding_id, binding_generation: binding.generation,
  }
  const { attempt_ref } = await rpc('knowledge.assignment_check', { ...shared, mode: 'prepare', challenge_id, attestation })
  guardSecret(attempt_ref)
  await post(path + '/submit', token, { generation, result: 'Требуется решение' })
  const review = { ...shared, mode: 'review', attempt_ref }
  assert.equal((await rpc('knowledge.assignment_check', review)).status, 'submitted')
  return review
}

async function activateRestored(restored, applied, { base, owner }, check) {
  const trust = { cert_pem_sha256: applied.cert_pem_sha256 }
  await startServer(restored)
  await get('/whoami', owner, { fail: true, status: 401 })
  const code = readFileSync(join(restored, 'activation.txt'), 'utf8').trim()
  guardSecret(code)
  const password = randomUUID()
  guardSecret(password)
  const fresh = await post('/auth/activate', null, { username: applied.owner, password, code })
  guardSecret(fresh.token)
  await check(fresh.token)
  await post(base + '/tasks', fresh.token, { title: 'Forbidden' }, { fail: 'recovery_pending' })
  await stop()
  assert.equal(command('recovery resume', trust, restored).paused, false)
  return fresh
}

async function drill(f, installed) {
  sandbox = temp
  const { p, base, owner } = f
  const pairing = base + '/knowledge/pairing'
  stage = 'seed'
  const check = await seed(f)
  const before = snapshot('before')
  await stop()
  if (report.rc3) {
    stage = 'update'
    upgrade(installed)
    stage = 'restore-rc3'
    // Backups require the matching schema. Restore with RC3 in isolation,
    // then let the installed build migrate the restored store on first open.
    const dir = join(temp, 'restored-rc3')
    const source = { backup: before.backup }
    command('backup verify', source, root, undefined, 'unsupported_version')
    const legacy = (args, input) => JSON.parse(run(rc3, [
      '--json', ...local(dir), '--input', '-', ...args,
    ], input)).data
    const verified = legacy(['backup', 'verify'], source)
    assert.equal(verified.schema, 6)
    assert.equal(verified.checksum, before.checksum)
    const plan = legacy(['restore', 'plan'], source)
    const applied = legacy(['restore', 'apply'], approve(plan))
    assert(applied.paused)
    await activateRestored(dir, applied, f, check)
    const migrated = join(temp, 'migrated')
    const created = command('backup create', {}, dir, migrated)
    assert.equal(created.schema, 7)
    assert.equal(command('backup verify', { backup: migrated }, dir).checksum, created.checksum)
    report.rc3Restore = 'verified'
  } else {
    assert.equal(command('backup verify', { backup: before.backup }).checksum, before.checksum)
  }
  await startServer()
  await check(owner)
  const task = await post(base + '/tasks', owner, { title: 'M16' })
  await stop()

  stage = 'legacy-config'
  const inbound = await port()
  const legacy = {
    installation_id: 'tracker', peer_id: 'studio', projects: { [p.id]: 'qa' }, epoch: 'first',
    web_origin: 'https://docs.invalid', origin: 'https://127.0.0.1:1', listen: host + ':' + inbound,
  }
  const config = { ...legacy, version: 1, mode: 'drafts' }
  const oldTracker = identity(), oldPeer = identity()
  configure(root, legacy, oldTracker, oldPeer)
  await startServer()
  const original = client(inbound, p.id, oldTracker, oldPeer)
  const oldBinding = await bind(pairing, owner, original)
  const preview = { ...oldBinding, task_id: task.id, intent: 'read' }
  assert.equal((await original('task.preview', preview)).task_id, task.id)
  await stop()
  configure(root, config, oldTracker, oldPeer)
  await startServer()
  assert.equal((await original('task.preview', preview)).task_id, task.id)
  const oldReview = await attempt(f, task, oldBinding, original)
  await stop()

  stage = 'certificate-rotation'
  const tracker = identity(), peer = identity()
  configure(root, config, tracker, peer)
  await startServer()
  const rpc = client(inbound, p.id, tracker, peer)
  assert((await rpc('capabilities', {})).operations.includes('task.preview'))
  await assert.rejects(client(inbound, p.id, oldTracker, peer)('capabilities', {}), /certificate|self.signed/i)
  await assert.rejects(client(inbound, p.id, tracker, oldPeer)('capabilities', {}), /alert|reset|hang up|certificate/i)
  await rpc('task.preview', preview, 'unavailable')
  await rpc('knowledge.assignment_check', oldReview, 'unavailable')
  const rotated = await bind(pairing, owner, rpc)
  assert.notEqual(rotated.generation, oldBinding.generation)
  await stop()
  // Even reinstalling both previous certificate files cannot restore consent.
  configure(root, config, oldTracker, oldPeer)
  await startServer()
  assert.equal((await get(pairing, owner)).state, 'unpaired')
  await original('task.preview', preview, 'unavailable')
  await original('knowledge.assignment_check', oldReview, 'unavailable')
  await stop()
  configure(root, config, tracker, peer)
  await startServer()
  const active = await bind(pairing, owner, rpc)
  const submitted = await attempt(f, task, active, rpc)
  const pending = await post(pairing + '/start', f.editor.token, {})
  guardSecret(pending.pairing_code)
  await rpc('pair.inspect', { pairing_code: pending.pairing_code })
  const currentPreview = { ...active, task_id: task.id, intent: 'read' }
  assert.equal((await rpc('task.preview', currentPreview)).task_id, task.id)
  report.rotation = 'both certificates replaced, old grants rejected after rollback'

  stage = 'portable-backup'
  const after = snapshot('after')
  await check(owner)
  await stop()

  // Roll back the feature, never run an older executable against upgraded data.
  stage = 'feature-rollback'
  unlinkSync(join(root, 'sharilla.json'))
  await startServer()
  await get(pairing, owner, { fail: 'not_found' })
  await check(owner)
  const localTask = await post(base + '/tasks', owner, { title: 'Local edits after snapshot' })
  await stop()
  configure(root, config, tracker, peer)
  await startServer()
  await rpc('knowledge.assignment_check', submitted, 'unavailable')
  await rpc('pair.inspect', { pairing_code: pending.pairing_code }, 'unavailable')
  assert.equal((await get(pairing, f.editor.token)).state, 'unpaired')
  assert.equal((await rpc('task.preview', currentPreview)).task_id, task.id)
  assert.equal((await get(base + '/tasks/' + localTask.id, owner)).title, localTask.title)
  await check(owner)
  await stop()
  report.rollback = 'adapter off, local edits retained, old attempt refused'

  stage = 'restore-paused'
  const restored = join(temp, 'restored')
  const plan = command('restore plan', { backup: after.backup }, restored)
  const applied = command('restore apply', approve(plan), restored)
  assert(applied.paused)
  assert.notEqual(applied.cert_pem_sha256, sha(join(root, 'cert.pem')))
  assert(!existsSync(join(restored, 'sharilla.json')))
  const trust = { cert_pem_sha256: applied.cert_pem_sha256 }
  command('recovery resume', trust, restored, undefined, 'recovery_pending')
  const fresh = await activateRestored(restored, applied, f, check)
  stage = 'restore-resumed'
  configure(restored, { ...config, epoch: 'second' }, tracker, peer)
  await startServer(restored)
  await rpc('task.preview', currentPreview, 'unavailable')
  await rpc('knowledge.assignment_check', submitted, 'unavailable')
  const paired = await bind(pairing, fresh.token, rpc)
  assert.equal((await rpc('task.preview', { ...paired, task_id: task.id, intent: 'read' })).task_id, task.id)
  await rpc('knowledge.assignment_check', {
    ...submitted, binding_id: paired.binding_id, binding_generation: paired.generation,
  }, 'unavailable')
  await check(fresh.token)
  await post(base + '/tasks', fresh.token, { title: 'Recovery accepted' })
  await stop()
  assert.equal(command('backup verify', { backup: after.backup }).checksum, after.checksum)
  // The drill never overwrites the live installation with an older snapshot.
  await startServer()
  await check(owner)
  assert.equal((await get(base + '/tasks/' + localTask.id, owner)).title, localTask.title)
  report.recovery = 'isolated restore, activation, new epoch and pairing verified'
  report.retained = ['task', 'history', 'comment', 'assignment result', 'attachment bytes']
  stage = 'cleanup'
}

try {
  assert(process.argv.length <= 4, 'Use node tests/knowledge-recovery.mjs <current-bin> [rc3-bin]')
  report.current = build(current)
  assert(report.current.preview && report.current.attest)
  if (rc3 && existsSync(rc3)) {
    const previous = build(rc3)
    if (previous.version === '1.0.0-rc.3' && !previous.preview && !previous.attest &&
        previous.sha256 !== report.current.sha256) report.rc3 = previous
  }
  if (!report.rc3) report.upgrade = 'blocked: supply the pre-M13 RC3 binary (1722ef2)'
  await withProject(drill, report.rc3 ? rc3 : current)
  assert(sandbox && !existsSync(sandbox))
  report.cleanup = 'ok'
  console.log(JSON.stringify(report))
  if (!report.rc3) process.exitCode = 2
} catch (error) {
  // Diagnostics must never include credentials, paths or raw API payloads.
  console.error(JSON.stringify({
    stage, failure: error.code || error.name, at: error.stack?.match(/knowledge-recovery\.mjs:(\d+)/)?.[1],
    cleanup: sandbox && !existsSync(sandbox),
  }))
  process.exitCode = 1
}
