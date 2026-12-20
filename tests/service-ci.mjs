// Privileged A9 smoke test for disposable GitHub-hosted Windows/Ubuntu VMs only.
// There is deliberately no local override. The normal deploy.mjs never registers a service.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, chownSync, copyFileSync, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync } from 'node:fs'
import { get } from 'node:https'
import { createServer } from 'node:net'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

if (process.env.GITHUB_ACTIONS !== 'true' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted') {
  throw Error('Refusing service registration outside GitHub-hosted Actions')
}
const windows = process.platform === 'win32'
assert(windows || (process.platform === 'linux' && process.getuid() === 0), 'Requires hosted Windows or root on hosted Ubuntu')
assert.equal(process.argv.length, 3, 'Pass the trusted potask executable as the only argument')
const src = realpathSync(process.argv[2])
assert(lstatSync(src).isFile())
const account = windows ? 'NT SERVICE\\POTaskUHA' : 'potask'
const system = windows ? join(process.env.SystemRoot, 'System32') : '/usr/bin'
const unit = '/etc/systemd/system/potask.service'
// /opt can be writable by the hosted runner. Never relax the server's parent
// directory checks or chmod a shared location to make a service test pass.
const base = realpathSync(windows ? process.env.ProgramData : '/var/lib')
if (!windows) {
  for (const dir of ['/', '/var', '/var/lib']) {
    const meta = lstatSync(dir)
    assert(meta.isDirectory() && meta.uid === 0 && (meta.mode & 0o022) === 0, 'Unsafe system directory ' + dir)
  }
}
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
const exec = (command, args, allowed = [0], input) => {
  const r = spawnSync(command, args, { windowsHide: true, encoding: 'utf8', timeout: 60000, input })
  if (r.error) throw r.error
  assert(allowed.includes(r.status), basename(command) + ' failed, status ' + r.status)
  return { status: r.status, text: r.stdout.trim() }
}
const ctl = (...args) => exec(join(system, 'systemctl'), ['--system', '--no-pager', ...args])
const sc = (...args) => exec(join(system, 'sc.exe'), args)
const getent = (kind) => exec('/usr/bin/getent', [kind, 'potask'], [0, 2])
const ps = (script) => exec(join(system, 'WindowsPowerShell/v1.0/powershell.exe'),
  ['-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference='Stop';" + script]).text
const winService = () => {
  const json = ps('Get-CimInstance Win32_Service -Filter "Name=\'POTaskUHA\'" | Select-Object Name,StartName,PathName,State,ProcessId | ConvertTo-Json -Compress')
  return json ? JSON.parse(json) : null
}
const linuxService = () => {
  const { status, text } = exec(join(system, 'systemctl'), ['--system', '--no-pager', 'show',
    'potask.service', '--property=LoadState,User,Group,MainPID,ActiveState,FragmentPath'], [0, 4])
  const state = Object.fromEntries(text.split(/\r?\n/).map((line) => line.split('=')))
  if (status === 4) assert.equal(state.LoadState, 'not-found')
  return state
}
async function waitFor(fn) {
  for (let i = 0; i < 50; i++) {
    if (fn()) return
    await sleep(250)
  }
  throw Error('Service did not reach expected state')
}

if (windows) {
  assert.equal(winService(), null, 'A pre-existing service must not be changed')
} else {
  assert.equal(linuxService().LoadState, 'not-found')
  assert(!lstatSync(unit, { throwIfNoEntry: false }))
  assert.equal(getent('passwd').status, 2)
  assert.equal(getent('group').status, 2)
}
const probe = createServer().listen(0, '127.0.0.1')
await once(probe, 'listening')
const host = '127.0.0.1:' + probe.address().port
await new Promise((ok) => probe.close(ok))
const tmp = mkdtempSync(join(base, 'potask-a9-'))
const binary = join(tmp, windows ? 'potask.exe' : 'potask')
const root = join(tmp, 'data')
const cert = join(root, 'cert.pem')
let accountCreated = false
let registrationAttempted = false

function deploy(action, args = {}, expected = 0) {
  const result = exec(binary, ['--json', '--listen', host, '--data-dir', root, '--input', '-', 'deploy', action],
    [0, 1, 2, 3, 4, 5, 6], JSON.stringify(args))
  const reply = JSON.parse(result.text)
  assert.equal(result.status, expected, 'deploy ' + action + ': ' + (reply.error?.code || 'unexpected success') +
    (reply.error?.code === 'service_unavailable' ? ' ' + reply.error.message : ''))
  if (expected) return reply.error
  assert(reply.data)
  return reply.data
}

async function cleanService() {
  if (!registrationAttempted) return
  if (windows) {
    const current = winService()
    if (!current) return
    assert.equal(current.PathName, '"' + binary + '" --data-dir "' + root + '" --listen ' + host + ' service')
    assert.equal(current.StartName.toLowerCase(), account.toLowerCase())
    if (current.State !== 'Stopped') {
      sc('stop', 'POTaskUHA')
      await waitFor(() => winService()?.State === 'Stopped')
    }
    sc('delete', 'POTaskUHA')
    await waitFor(() => !winService())
  } else {
    if (!existsSync(unit)) return
    assert(lstatSync(unit).isFile())
    const text = readFileSync(unit, 'utf8')
    assert(text.includes('ExecStart="' + binary + '" --data-dir "' + root + '" --listen ' + host + ' serve\n'))
    assert(text.includes('\nUser=potask\n'))
    ctl('disable', '--now', 'potask.service')
    assert.equal(linuxService().MainPID, '0')
    unlinkSync(unit)
    ctl('daemon-reload')
    assert.equal(linuxService().LoadState, 'not-found')
  }
}

try {
  assert.equal(dirname(realpathSync(tmp)), base)
  copyFileSync(src, binary)
  if (!windows) {
    // A privileged copy can preserve the unprivileged build user's ownership.
    // Install only the new private copy as root, never change the build output.
    assert(lstatSync(binary).isFile() && lstatSync(binary).nlink === 1)
    chownSync(binary, 0, 0)
    chmodSync(tmp, 0o755)
    chmodSync(binary, 0o755)
    for (const path of [binary, tmp]) {
      assert.equal(lstatSync(path).uid, 0)
      assert.equal(lstatSync(path).mode & 0o022, 0)
    }
    exec('/usr/sbin/useradd', ['--system', '--user-group', '--no-create-home', '--shell', '/usr/sbin/nologin', 'potask'])
    accountCreated = true
    // Exercise the refusal before using an administrator-owned directory.
    chmodSync(tmp, 0o775)
    assert.equal(deploy('plan', { service: true }, 5).code, 'service_unavailable')
    assert(!existsSync(root))
    chmodSync(tmp, 0o755)
  }
  const { status, plan, sha256 } = deploy('plan', { service: true })
  assert.equal(status, 'planned')
  assert.equal(plan.account, account)
  assert.equal(plan.binary_sha256, sha(src))
  const request = { plan, approval: sha256 }
  assert.equal(deploy('apply', request, 3).code, 'forbidden')
  assert(!existsSync(root))
  registrationAttempted = true
  request.register_service = true
  const created = deploy('apply', request)
  assert.equal(created.status, 'installed')
  assert.equal(created.cert_pem_sha256, sha(cert))
  const live = deploy('check')
  assert.equal(live.status, 'running')
  assert(live.health_checked && live.service)
  assert.equal(live.account, account)
  assert.equal(live.version, plan.version)
  await new Promise((ok, reject) => {
    const req = get('https://' + host + '/health', { ca: readFileSync(cert), agent: false }, (res) => {
      let body = ''
      res.on('data', (b) => { body += b })
      res.on('error', reject)
      res.on('end', () => {
        try {
          assert.equal(res.statusCode, 200)
          assert.deepEqual(JSON.parse(body), { version: plan.version, status: 'ok' })
          ok()
        } catch (e) { reject(e) }
      })
    })
    req.setTimeout(5000, () => req.destroy(Error('Health timeout')))
    req.on('error', reject)
  })
  const identity = () => {
    if (windows) {
      const current = winService()
      assert.equal(current.State, 'Running')
      assert.equal(current.StartName.toLowerCase(), account.toLowerCase())
      const principal = ps('(Get-Process -Id ' + Number(current.ProcessId) + ' -IncludeUserName).UserName')
      assert.equal(principal.toLowerCase(), account.toLowerCase())
      return current.ProcessId
    }
    const current = linuxService()
    assert.equal(current.FragmentPath, unit)
    assert.equal(current.ActiveState, 'active')
    assert.equal(current.User, account)
    assert.equal(current.Group, account)
    const pid = Number(current.MainPID)
    assert(Number.isSafeInteger(pid) && pid > 1)
    assert.equal(realpathSync('/proc/' + pid + '/exe'), binary)
    const status = readFileSync('/proc/' + pid + '/status', 'utf8')
    const uid = Number(status.match(/^Uid:\s+\d+\s+(\d+)/m)?.[1])
    assert(uid > 0 && uid === Number(getent('passwd').text.split(':')[2]))
    assert.match(status, /^CapEff:\s+0+$/m)
    assert.match(status, /^NoNewPrivs:\s+1$/m)
    return pid
  }
  const pid = identity()
  const key = sha(join(root, 'key.pem'))
  assert.equal(deploy('apply', request).status, 'unchanged')
  assert.equal(deploy('plan').status, 'unchanged')
  assert.equal(identity(), pid)
  assert.equal(sha(join(root, 'key.pem')), key)
  assert.equal(sha(cert), live.cert_pem_sha256)
  console.log('A9 native service', process.platform, plan.version, account, 'TLS, health, restricted process and repeat OK')
} finally {
  await cleanService()
  if (accountCreated) {
    exec('/usr/sbin/userdel', ['potask'])
    if (getent('group').status === 0) exec('/usr/sbin/groupdel', ['potask'])
    assert.equal(getent('passwd').status, 2)
    assert.equal(getent('group').status, 2)
  }
  assert.equal(realpathSync(tmp), resolve(tmp))
  assert.equal(dirname(tmp), base)
  assert(basename(tmp).startsWith('potask-a9-'))
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 })
  console.log('A9 disposable service and owned files removed')
}
