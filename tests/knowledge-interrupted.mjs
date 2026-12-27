// 16.6: stop the tracker bridge after sealing an L2 draft but before submission.
// Only the disposable tracker is restored. The real page service stays running.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createTracker, runKnowledgeAgent } from '../sdk/examples/knowledge-agent/index.mjs'
import { address, ca, cli, get, guardSecret, local, post, root, server, startServer,
  stopChild, temp } from './e2e.mjs'

export async function interrupt({ link, issuer, reviewer, localRequest, rpc, page, task, p,
  owner, base, card, links, backup, restore, manual }) {
  const agent = await post(base + '/agents', owner, { name: 'Interrupted',
    scopes: ['task.context', 'assignment.list', 'assignment.claim', 'assignment.renew',
      'assignment.submit', 'knowledge.attest'] })
  guardSecret(agent.token)
  const job = await post(card + '/assignments', owner, { goal: 'Prepare only', agent_id: agent.agent_id })
  const basis = { project_id: p.id, task_id: task.id, task_revision: task.revision, assignment_id: job.id,
    agent_id: agent.agent_id, page_id: page.id, base_revision: page.revision, link_id: link, link_revision: 1 }
  const action = (session, body, op = '', idempotencyKey) =>
    localRequest('/api/v1/l2' + op, { method: 'POST', session, body, idempotencyKey })
  const grant = await action(issuer, { action: 'grant', basis, ttl: 600 })
  assert.equal(grant.status, 200)
  const { token, grant_id } = grant.json
  guardSecret(token)
  const knowledge = Object.fromEntries(['read', 'challenge', 'prepare'].map(op =>
    [op, async (body, key) => {
      const result = await action(token, body, '/' + op, key)
      assert.equal(result.status, 200)
      if (op === 'prepare') assert.equal(result.json.draft_id, grant_id)
      return result.json
    }]))
  const transport = createTracker({ origin: 'https://' + address, ca, token: agent.token })
  let generation
  const tracker = request => {
    if (!request.path.endsWith('/submit')) return transport(request)
    generation = request.body.generation
    throw new Error('test interruption')
  }
  await assert.rejects(runKnowledgeAgent({ ...basis, tracker, knowledge, run_id: randomUUID(), patch: randomUUID() }))
  assert(Number.isInteger(generation) && generation > 0, 'Did not reach submission boundary')
  const info = async session => (await get(base + '/assignments?task_id=' + task.id, session))
    .items.find(item => item.id === job.id)
  assert.equal((await info(owner)).status, 'running')
  const review = () => action(reviewer, { action: 'review', link_id: link,
    revision: page.revision, assignment_id: job.id })
  assert.equal((await review()).status, 404)
  const settings = join(root, 'sharilla.json')
  const disabled = join(temp, 'stopped.json')
  if (manual) {
    console.log('Move the disposable settings file from', settings, 'to', disabled)
    const expires = performance.now() + 120000
    while (existsSync(settings) && performance.now() < expires) await delay(200)
    assert(!existsSync(settings) && existsSync(disabled), 'Operator stop not observed')
  } else renameSync(settings, disabled)
  const isOff = async () => !(await get('/projects', owner)).items.find(item => item.id === p.id).knowledge
  for (let n = 0; !(await isOff()); n++) {
    assert(n < 50, 'Bridge still enabled')
    await delay(100)
  }
  await get(links, owner, { fail: 'source_unavailable', status: 503 })
  await stopChild(server)
  await startServer()
  assert(await isOff())
  await get(links, owner, { fail: 'not_found' })
  assert((await get(base + '/board', owner)).items.some(item => item.id === task.id))
  const comment = await post(card + '/comments', owner, { body: 'Bridge stopped' })
  await get(card + '/qa', owner)
  const snapshot = cli([...local(), '--out', backup, 'backup', 'create'], {})
  assert.equal(cli([...local(), 'backup', 'verify'], { backup }).checksum, snapshot.checksum)
  await stopChild(server)
  const fresh = await restore('tide')
  const reset = await info(fresh)
  assert.equal(reset.status, 'queued')
  assert.equal(reset.generation, generation + 1)
  await post(base + '/assignments/' + job.id + '/submit', agent.token,
    { generation, result: 'Stale' }, { fail: true, status: 401 })
  await rpc(reviewer, 'open', { link_id: link, revision: 1 }, 404)
  assert.equal((await review()).status, 404)
  const history = await localRequest('/api/v1/pages/' + page.id + '/history')
  assert.equal(history.status, 200)
  assert.equal(history.json.length, 1)
  assert((await get(card, fresh)).comments.some(item => item.id === comment.id))
  assert.equal((await action(issuer, { action: 'revoke', grant_id })).status, 200)
  return { manual, prepared: true, submitted: false, bridgeStopped: true, localWriteRetained: true,
    oldSubmit: 401, review: 404, revisions: 1, generation, restoredGeneration: reset.generation,
    restoredStatus: reset.status }
}
