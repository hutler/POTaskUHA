// Two real binaries, independent installations. Never infer A14–A16 from a route probe.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { release } from 'node:os'
import { resolve } from 'node:path'
import { children, get, post, temp, withProject } from './e2e.mjs'
import { withPages } from './sharilla-stand.mjs'

const [tracker, knowledge, out, baseline] = process.argv.slice(2)
const versions = new Map([['--baseline-m05', 'sharilla 0.5.0'], ['--baseline-m06', 'sharilla 0.6.0']])
assert(tracker && out && !existsSync(out) && (!baseline || versions.has(baseline)),
  'node tests/knowledge-native.mjs POTASK SHARILLA NEW.json [--baseline-m05 | --baseline-m06]')
const report = {
  schema: 1, system: process.platform, os: release(), arch: process.arch, node: process.version,
  services: {}, a14: 'blocked', a15: 'blocked', a16: 'blocked', cleanup: false,
  sources: { psina: 'off', smelter: 'not-tested', lode: 'off', shnir: 'off' },
}
function identify(name, binary) {
  const version = execFileSync(resolve(binary), ['--version'], {
    windowsHide: true, timeout: 10000, encoding: 'utf8',
  }).trim()
  assert(new RegExp('^' + name + ' [0-9][0-9a-z.-]+$', 'i').test(version))
  report.services[name] = { version, sha256: createHash('sha256').update(readFileSync(binary)).digest('hex') }
}
async function probe({ page, changePage, localRequest }) {
  const path = '/api/v1/pages/' + page.id
  async function send(url, method, body, session, status = 200) {
    const reply = await localRequest(url, { method, body, session })
    assert.equal(reply.status, status)
    return reply.json
  }
  const admin = body => send('/api/v1/admin', 'POST', body, undefined, 204)
  async function account(login) {
    const password = randomUUID()
    await admin({ action: 'account', kind: 'member', login, password })
    return (await send('/auth/local', 'POST', { login, password }, null)).session
  }
  const a = await account('reader1')
  const b = await account('reader2')
  assert(a && b && a !== b)
  await admin({ action: 'group', name: 'QA', permission: 'reader' })
  const access = add => admin({ action: 'membership', login: 'reader1', team: 'QA', add })
  await access(true)
  const next = await changePage()
  assert.equal((await send(path + '/revisions/1', 'GET', null, a)).body, page.body)
  assert.equal((await send(path, 'GET', null, a)).body, next.body)
  await send(path, 'GET', null, b, 404)
  if (report.services.sharilla.version.toLowerCase() === 'sharilla 0.6.0') {
    // Personal author-only drafts are separate from proposed assignment drafts.
    const { spaces } = await send('/api/v1/pages', 'GET')
    const space = spaces.find(s => s.id === 'main')
    const body = { space_id: space.id, stamp: space.stamp, page_id: page.id,
      base_revision: next.revision, title: 'Local note', body: randomUUID() }
    const created = await send('/api/v1/drafts', 'POST', body)
    const draft = '/api/v1/drafts/' + created.id
    assert((await send(draft, 'GET')).body === body.body)
    await send(draft, 'GET', null, a, 404)
    assert.deepEqual(await send('/api/v1/drafts', 'GET', null, a), [])
    await send(draft + '?version=' + created.version, 'DELETE', null, undefined, 204)
    report.personalDraft = { author: 200, otherUser: 404, publication: false }
  }
  await access(false)
  await send(path, 'GET', null, a, 404)
  const bridge = await localRequest('/bridge/v1', { method: 'POST', body: {} })
  const drafts = await localRequest(path + '/drafts')
  assert.equal((await send(path, 'GET')).revision, 2)
  report.sharilla = { revisions: [1, 2], secondReader: 404, revoked: 404,
    httpBridge: bridge.status, httpDrafts: drafts.status, mtls: 'not-configured' }
  report.reason = 'No verified pairing, draft publication or real Smelter attempt'
}
let directory
try {
  assert(['win32', 'linux'].includes(process.platform))
  assert(!/microsoft/i.test(release()), 'Use a native Windows or Linux runner')
  identify('potask', tracker)
  const installed = knowledge && existsSync(knowledge)
  if (installed) identify('sharilla', knowledge)
  await withProject(async ({ base, owner, editor, p }) => {
    directory = temp
    if (installed) await withPages(resolve(knowledge), probe)
    else report.reason = 'SHARillA executable missing'
    // No bridge, event source, remote login provider or external agent is required.
    assert.equal((await get('/projects', owner)).items.find(v => v.id === p.id).knowledge, undefined)
    assert.equal((await get(base + '/connections', owner)).items.length, 0)
    const issue = await post(base + '/tasks', editor.token, { title: 'Local QA' })
    const card = base + '/tasks/' + issue.id
    assert((await get(base + '/board', owner)).items.some(t => t.id === issue.id))
    await get(card + '/qa', owner)
    const job = await post(card + '/assignments', owner, { goal: 'Check the local build' })
    const agent = await post(base + '/agents', owner, { name: 'Local QA', scopes: ['assignment.claim','assignment.submit'] })
    const route = base + '/assignments/' + job.id
    const { generation } = await post(route + '/claim', agent.token, {})
    const result = await post(route + '/submit', agent.token, { generation, result: 'Local review required' })
    assert.equal(result.status, 'submitted')
    await get(card + '/knowledge', editor.token, { fail: 'not_found' })
    report.tracker = { localAuth: true, board: true, qaRead: true, assignment: 'submitted', adapter: 'off' }
  })
  if (baseline && installed) {
    assert.equal(report.services.sharilla.version.toLowerCase(), versions.get(baseline))
    assert.equal(report.sharilla.httpBridge, 404)
    assert.equal(report.sharilla.httpDrafts, 404)
  } else process.exitCode = 2
} finally {
  report.cleanup = !!directory && !existsSync(directory) && children.size === 0
  writeFileSync(out, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
}
assert(report.cleanup)
console.log(JSON.stringify(report))
