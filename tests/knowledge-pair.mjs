// T147: both installations own their data, pair confirmations and mTLS endpoints.
// The optional browser check uses a separate, local HTTPS front for the web origin.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { release } from 'node:os'
import { join, resolve } from 'node:path'
import { children, cli, freePort, get, guardSecret, local, patch, post, root, server, startServer,
  stopChild, temp, withProject } from './e2e.mjs'
import { withPages } from './sharilla-stand.mjs'
import { markers, verifyBrowserCache, verifyIsolation } from './knowledge-isolation.mjs'

const [potask, sharilla, output, ...options] = process.argv.slice(2)
const drill = options.includes('--interrupted')
const l2 = drill || options.includes('--l2')
assert(potask && sharilla && output && !existsSync(output) && (drill
  ? options.every(v => ['--interrupted', '--manual-stop'].includes(v))
  : options.every(v => ['--browser', '--l2'].includes(v))),
  'node tests/knowledge-pair.mjs POTASK SHARILLA NEW.json [--browser --l2 | --interrupted [--manual-stop]]')
const denied = { fail: 'not_found' }
const identify = path => ({
  version: execFileSync(resolve(path), ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 10000 }).trim(),
  sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
})
const report = {
  schema: 1, started: new Date().toISOString(), system: process.platform, os: release(), arch: process.arch,
  node: process.version, potask: identify(potask), sharilla: identify(sharilla), protocol: 1, mode: l2 ? 'drafts' : 'links',
  psina: false, browser: false, checks: {}, passed: false, cleanup: false,
}
const checks = report.checks
let directory
const config = (file, value) => writeFileSync(file, JSON.stringify(value), { flag: 'wx', mode: 0o600 })

async function configure(project, web) {
  await stopChild(server)
  const tracker = join(root, 'sharilla'), peer = join(temp, 'peer')
  mkdirSync(tracker)
  cli([...local(peer), 'init'])
  const cert = join(temp, 'service')
  cli([...local(cert), 'init'])
  for (const name of ['cert.pem', 'key.pem']) copyFileSync(join(cert, name), join(tracker, name))
  copyFileSync(join(peer, 'cert.pem'), join(tracker, 'peer.pem'))
  copyFileSync(join(cert, 'cert.pem'), join(peer, 'peer.pem'))
  const listen = await freePort()
  let address = await freePort()
  while (address === listen) address = await freePort()
  config(join(root, 'sharilla.json'), {
    version: 1, mode: report.mode, installation_id: 'tide', peer_id: 'studio', epoch: 'one',
    projects: { [project]: 'main' }, web_origin: web, origin: 'https://' + address, listen,
  })
  config(join(peer, 'bridge.json'), {
    installation_id: 'studio', peer_id: 'tide', epoch: 'one', project_id: project, space_id: 'main',
    listen: address, peer: listen, ...(l2 && { l2 }),
  })
  await startServer()
  return peer
}

async function request(localRequest, path, body, session, status = 200) {
  const reply = await localRequest(path, { method: body ? 'POST' : 'GET', body, session })
  assert.equal(reply.status, status, (body?.action || path) + ' HTTP ' + reply.status)
  return reply.json
}

async function run({ owner, editor, p, base }, front) {
  const web = front?.origin ?? 'https://docs.invalid'
  const task = await post(base + '/tasks', editor.token, { title: 'Pinned instruction', description: 'private-marker' })
  const card = base + '/tasks/' + task.id
  const links = card + '/knowledge', pairing = base + '/knowledge/pairing'
  const invite = await post(base + '/members', owner, { username: 'observer', role: 'viewer' })
  const viewer = await post('/auth/activate', null, { username: 'observer', code: invite.code, password: randomUUID() })
  const bridge = await configure(p.id, web)
  const list = () => get(links, editor.token)
  const binary = resolve(sharilla)
  const backup = join(temp, 'snapshot')
  const settings = join(bridge, 'bridge.json')
  const trackerSettings = JSON.parse(readFileSync(join(root, 'sharilla.json')))
  let current, activeLink, authorPassword
  await withPages(binary, async ({ page, port, changePage, localRequest }) => {
    const api = (...args) => request(localRequest, ...args)
    const admin = body => api('/api/v1/admin', body, undefined, 204)
    const rpc = (session, action, fields = {}, status) => api('/api/v1/potask', { action, ...fields }, session, status)
    const pagePath = '/api/v1/pages/' + page.id
    async function member(login, team, permission) {
      const password = randomUUID()
      if (login === 'writer1') authorPassword = password
      await admin({ action: 'account', kind: 'member', login, password })
      await admin({ action: 'group', name: team, permission })
      await admin({ action: 'membership', login, team, add: true })
      const { session } = await api('/auth/local', { login, password }, null)
      assert(session)
      guardSecret(session)
      return session
    }
    const a = await member('writer1', 'QA', 'editor')
    const b = await member('reader2', 'Observers', 'reader')
    assert(a !== b)
    const { spaces } = await api('/api/v1/pages')
    const stamp = spaces.find(space => space.id === 'main').stamp
    await api('/api/v1/tree', { action: 'policy', id: page.id, stamp, rule: { groups: ['QA'], psina: false } })
    await api(pagePath, undefined, b, 404)
    async function pair({ token }, session) {
      const { pairing_code } = await post(pairing + '/start', token, {})
      assert(pairing_code)
      guardSecret(pairing_code)
      const { confirmation, project_id, tracker } = await rpc(session, 'inspect', { pairing_code })
      assert.equal(project_id, p.id)
      assert.equal(tracker, 'tide')
      const { generation } = await rpc(session, 'approve', { confirmation })
      await get(links, token, denied)
      assert.equal((await post(pairing + '/confirm', token, { generation })).state, 'active')
      return generation
    }
    const generation = await pair(editor, a)
    await pair(viewer, b)
    checks.pairs = 2
    const handoff = async (intent, fields = {}) => {
      const key = randomUUID()
      const start = () => post(links + '/handoffs', editor.token, { intent, ...fields }, { key, revision: task.revision })
      const { url } = await start()
      assert.equal((await start()).url, url)
      const handoff_id = new URL(url).pathname.split('/').at(-1)
      assert.equal(url, web + '/integrations/potask/handoffs/' + handoff_id)
      await rpc(b, 'review', { handoff_id }, 404)
      const review = await rpc(a, 'review', { handoff_id })
      assert.equal(review.intent, intent)
      assert.equal(review.task.task_id, task.id)
      assert.equal(review.task.project_id, p.id)
      assert(!JSON.stringify(review).includes('private-marker'))
      return handoff_id
    }
    const pin = async (mode = 'pinned') => {
      const handoff_id = await handoff('link')
      const data = { handoff_id, page_id: page.id, mode, revision: 1 }
      const result = await rpc(a, 'decide', data)
      assert.deepEqual(await rpc(a, 'decide', data), result)
      assert.equal(result.link_revision, 1)
      return result.link_id
    }
    const id = await pin()
    if (drill) {
      const issuer = await member('issuer', 'Review', 'editor')
      await admin({ action: 'membership', login: 'issuer', team: 'QA', add: true })
      await pair({ token: owner }, issuer)
      checks.pairs++
      const { interrupt } = await import('./knowledge-interrupted.mjs')
      checks.interrupted = await interrupt({ link: id, issuer, reviewer: a, localRequest, rpc,
        page, task, p, owner, base, card, links, backup, restore, manual: options.includes('--manual-stop') })
      return
    }
    const live = await pin('live')
    current = await changePage()
    assert.equal(current.revision, 2)
    const { items } = await list()
    assert.equal(items.length, 2)
    assert(items.some(item => item.link_id === live && item.mode === 'live' && item.revision === 2
      && item.title === current.title && current.title !== page.title))
    assert(items.some(item => item.link_id === id && item.mode === 'pinned' && item.revision === 1
      && item.title === page.title))
    assert.equal((await get(links + '/' + live + '?link_revision=1&revision=2', editor.token)).url,
      web + '/integrations/potask/links/' + live + '/2')
    const dropLive = await handoff('unlink', { link_id: live, link_revision: 1 })
    assert.equal((await rpc(a, 'decide', { handoff_id: dropLive })).removed, true)
    checks.liveAfterRename = 2
    const open = links + '/' + id + '?link_revision=1&revision=1'
    assert.equal((await get(open, editor.token)).url, web + '/integrations/potask/links/' + id + '/1')
    const read = link_id => ({ link_id, revision: 1 })
    assert.deepEqual(await rpc(a, 'open', read(id)), { page_id: page.id, revision: 1 })
    assert((await api(pagePath + '/revisions/1', undefined, a)).body === page.body)
    assert((await api(pagePath, undefined, a)).body === current.body)
    checks.pinned = { current: 2, opened: 1 }
    if (front) {
      report.browser = await front.check(port, task, editor.token, authorPassword, page.body)
      await verifyBrowserCache(links, editor, viewer)
      report.browser.cacheIsolated = true
    }
    assert.deepEqual(await get(links, viewer.token), { items: [], next_cursor: null, can_manage: false })
    await get(open, viewer.token, denied)
    await rpc(b, 'open', read(id), 404)
    checks.foreignDenied = true
    // Keep the pairing and space membership, change only the page policy.
    const policy = async groups => {
      const { spaces } = await api('/api/v1/pages')
      await api('/api/v1/tree', { action: 'policy', id: page.id,
        stamp: spaces.find(space => space.id === 'main').stamp, rule: { groups, psina: false } })
    }
    await policy([])
    assert.deepEqual((await list()).items, [])
    await get(open, editor.token, denied)
    await rpc(a, 'open', read(id), 404)
    await policy(['QA'])
    assert.equal((await list()).items.length, 1)
    checks.pageRevoked = true
    const remove = { handoff_id: await handoff('unlink', { link_id: id, link_revision: 1 }) }
    const removed = await rpc(a, 'decide', remove)
    assert.equal(removed.removed, true)
    assert.deepEqual((await list()).items, [])
    await rpc(a, 'open', read(id), 404)
    activeLink = await pin()
    assert.notEqual(activeLink, id)
    assert.deepEqual(await rpc(a, 'decide', remove), removed)
    assert.deepEqual((await list()).items.map(item => item.link_id), [activeLink])
    checks.unlinkReplay = true
    await post(pairing + '/revoke', editor.token, { generation })
    await get(links, editor.token, denied)
    await rpc(a, 'open', read(activeLink), 404)
    await rpc(a, 'revoke')
    await pair(editor, a)
    assert.equal((await list()).items.length, 1)
    assert.equal((await rpc(b, 'revoke')).notified, true)
    await get(links, viewer.token, denied)
    assert.equal((await get(card, viewer.token)).id, task.id)
    checks.revokedBothDirections = true
    await pair(viewer, b)
    await verifyIsolation({ owner, editor, viewer, base, card, task, p })
    checks.isolation = true
    if (l2) {
      const issuer = await member('issuer', 'Review', 'editor')
      await pair({ token: owner }, issuer)
      checks.pairs++
      const { verifyDecisions } = await import('./knowledge-decisions.mjs')
      checks.decisions = await verifyDecisions({ localRequest, rpc, api, issuer, reviewer: a, base, p, owner, editor })
    }
  }, { bridge, privatePage: markers })
  if (drill) return
  await get(links, editor.token, { fail: 'source_unavailable', status: 503 })
  assert((await get(base + '/board', editor.token)).items.some(item => item.id === task.id))
  await post(card + '/comments', editor.token, { body: 'Offline comment' })
  const author = async localRequest => {
    const session = (await request(localRequest, '/auth/local',
      { login: 'writer1', password: authorPassword }, null)).session
    assert(session)
    guardSecret(session)
    const act = (action, data, status) => request(localRequest, '/api/v1/potask',
      { action, ...data }, session, status)
    return act
  }
  async function reconnect(act, token) {
    const { pairing_code } = await post(pairing + '/start', token, {})
    const { confirmation } = await act('inspect', { pairing_code })
    const { generation } = await act('approve', { confirmation })
    await post(pairing + '/confirm', token, { generation })
  }
  async function restore(installation) {
    const restored = join(temp, 'restored-' + installation)
    const plan = cli([...local(restored), 'restore', 'plan'], { backup })
    const restoredState = cli([...local(restored), 'restore', 'apply'], { plan: plan.plan, approval: plan.sha256 })
    assert(restoredState.paused && !existsSync(join(restored, 'sharilla.json')))
    await startServer(restored)
    await get('/whoami', editor.token, { fail: true, status: 401 })
    const code = readFileSync(join(restored, 'activation.txt'), 'utf8').trim()
    guardSecret(code)
    const { token } = await post('/auth/activate', null,
      { username: restoredState.owner, password: randomUUID(), code })
    guardSecret(token)
    await post(card + '/comments', token, { body: 'Paused' }, { fail: 'recovery_pending' })
    await stopChild(server)
    cli([...local(restored), 'recovery', 'resume'], { cert_pem_sha256: restoredState.cert_pem_sha256 })
    cpSync(join(root, 'sharilla'), join(restored, 'sharilla'), { recursive: true })
    config(join(restored, 'sharilla.json'), {
      ...trackerSettings, epoch: 'restored', installation_id: installation,
    })
    await startServer(restored)
    return token
  }
  await withPages(binary, async ({ localRequest }) => {
    const history = await request(localRequest, '/api/v1/pages/' + current.id + '/history')
    assert.equal(history.length, 2)
    assert.deepEqual((await list()).items.map(item => item.link_id), [activeLink])
    const checkComments = async token => {
      const { comments } = await get(card, token)
      assert.equal(comments.length, 2)
      assert.equal(comments.filter(comment => comment.body === 'Offline comment').length, 1)
    }
    await checkComments(editor.token)
    checks.restarted = { links: 1, revisions: 2, comments: 2 }
    // Only the tracker is restored. The knowledge service keeps its database,
    // including the old binding, while the tracker gets new local trust.
    const act = await author(localRequest)
    await act('open', { link_id: activeLink, revision: 1 })
    await stopChild(server)
    const snapshot = cli([...local(), '--out', backup, 'backup', 'create'], {})
    assert.equal(cli([...local(), 'backup', 'verify'], { backup }).checksum, snapshot.checksum)
    const token = await restore('tide')
    await act('open', { link_id: activeLink, revision: 1 }, 404)
    assert.equal((await get(pairing, token)).state, 'unpaired')
    await act('revoke')
    await reconnect(act, token)
    assert.deepEqual((await get(links, token)).items.map(item => item.link_id), [activeLink])
    assert.equal((await act('open', { link_id: activeLink, revision: 1 })).page_id, current.id)
    await checkComments(token)
    checks.restore = { oldSession: 401, oldBinding: 404, freshConsent: true, comments: 2 }
    const archived = await patch(card, token, { archived: true }, (await get(card, token)).revision)
    assert.equal(archived.archived, true)
    await get(links, token, denied)
    await act('open', { link_id: activeLink, revision: 1 }, 404)
    checks.archivedDenied = true
  }, { bridge, existingPage: current })
  // Restore the same snapshot as another installation. All task/project IDs,
  // visible keys and even the disposable TLS pins deliberately collide.
  await stopChild(server)
  const other = await restore('tide-copy')
  const peer = JSON.parse(readFileSync(settings))
  writeFileSync(settings, JSON.stringify({ ...peer, peer_id: 'tide-copy' }))
  await withPages(binary, async ({ localRequest }) => {
    const act = await author(localRequest)
    assert.equal((await get(card, other)).key, task.key)
    assert.equal((await get(pairing, other)).state, 'unpaired')
    await reconnect(act, other)
    assert.deepEqual((await get(links, other)).items, [])
    await get(links + '/' + activeLink + '?link_revision=1&revision=1', other, denied)
    await act('open', { link_id: activeLink, revision: 1 }, 404)
    assert.equal((await act('revoke')).notified, true)
    checks.sameKeyOtherInstallation = true
  }, { bridge, existingPage: current })
}

try {
  await withProject(async project => {
    directory = temp
    const front = options.includes('--browser') ? await (await import('./knowledge-pair-browser.mjs')).testOrigin() : null
    try { await run(project, front) } finally { await front?.close() }
  })
  report.passed = true
} finally {
  report.finished = new Date().toISOString()
  report.cleanup = !!directory && !existsSync(directory) && children.size === 0
  report.passed &&= report.cleanup
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
}
assert(report.passed)
console.log(drill ? '16.6 OK: interrupted draft, stop and restore' :
  'T147 OK: two real services, exact revision, isolation, replay, revocation and restart')
