// Automated rehearsal of the packaged operator guide. This is not a usability trial.
// Each invocation sees only the unpacked kit, a temporary host and an empty PATH.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { cpSync, mkdtempSync, readFileSync, rmSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const kit = resolve(process.argv[2] || 'target/candidate/extracted')
const tmp = mkdtempSync(join(tmpdir(), 'potask-operator-'))
const root = join(tmp, 'data')
const cwd = join(tmp, 'kit')
const exe = join(cwd, process.platform === 'win32' ? 'potask.exe' : 'potask')
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex')
const env = { PATH: '', HOME: tmp, TMP: tmp, TEMP: tmp, TMPDIR: tmp, USERPROFILE: tmp }
if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot
const socket = createServer()
try {
  cpSync(kit, cwd, {recursive:true})
  const read = path => readFileSync(join(cwd, path), 'utf8')
  const manifest = JSON.parse(read('manifest.json'))
  assert.equal(sha(exe), manifest.binary.sha256)
  const guide = read('AGENTS.md')
  for (const [,file] of guide.matchAll(/\]\(([^)]+)\)/g)) assert(read(file).trim())
  const request = JSON.parse(read('examples/deploy.json'))
  assert.equal(request.service, false)
  socket.listen(0, '127.0.0.1')
  await once(socket,'listening')
  const address = '127.0.0.1:' + socket.address().port
  await new Promise(resolve => socket.close(resolve))
  const report = {mode:'automated', os:process.platform, version:manifest.version, binary:sha(exe), passes:[]}
  for (const existing of [false, true]) {
    const start = performance.now()
    const pass = {existing, commands:[], retries:0, simulatedApprovals:0, manualSteps:0}
    const invoke = (name, body, failure) => {
      const flags = ['--json','--listen',address,'--data-dir',root]
      if (body) flags.push('--input','-')
      const args = name === '--version' ? [name] : [...flags, ...name.split(' ')]
      const r = spawnSync(exe, args, {cwd, env, input:JSON.stringify(body), encoding:'utf8', windowsHide:true, timeout:30000})
      if (r.error) throw r.error
      pass.commands.push(name)
      if (name === '--version') {
        assert.equal(r.status, 0)
        return r.stdout.trim()
      }
      const result = JSON.parse(r.stdout)
      if (failure) {
        assert(r.status > 0)
        assert.equal(result.error?.code, failure)
        return
      }
      assert.equal(r.status, 0, name + ' ' + result.error?.code)
      return result.data
    }
    const keys = () => ['cert.pem','key.pem','installation.json','potask.db'].map(f=>sha(join(root,f)))
    assert.equal(existsSync(root), existing)
    const previous = existing && keys()
    assert.equal(invoke('--version'), 'potask ' + manifest.version)
    const expected = existing ? undefined : 'not_initialized'
    const doctor = invoke('doctor', undefined, expected)
    const initial = invoke('deploy check', undefined, expected)
    if (existing) assert.equal(doctor.cert_pem_sha256, initial.cert_pem_sha256)
    const preview = invoke('deploy plan', request)
    assert.equal(preview.status, existing ? 'unchanged' : 'planned')
    if (!existing) {
      // Only a test fixture may simulate the operator's decision.
      assert.equal(preview.plan.service, false)
      assert.equal(preview.plan.target, root)
      pass.simulatedApprovals++
      assert.equal(invoke('deploy apply', {plan:preview.plan,approval:preview.sha256}).status, 'installed')
    }
    const result = invoke('deploy check')
    assert.equal(result.status,'ready')
    assert.equal(result.cert_pem_sha256, sha(join(root, 'cert.pem')))
    assert.equal(result.version,manifest.version)
    assert.equal(invoke('deploy plan',request).status,'unchanged')
    assert.equal(invoke('support').version,manifest.version)
    if (existing) assert.deepEqual(keys(),previous)
    pass.ms = Math.round(performance.now()-start)
    report.passes.push(pass)
  }
  if (process.env.GITHUB_ACTIONS === 'true') {
    mkdirSync('target/ci', {recursive:true})
    writeFileSync('target/ci/operator.json', JSON.stringify(report,null,2)+'\n',{flag:'wx'})
  }
  console.log(JSON.stringify(report))
} finally {
  if (socket.listening) socket.close()
  rmSync(tmp,{recursive:true,force:true,maxRetries:5})
}
