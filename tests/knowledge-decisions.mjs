// A15.3: each case gets a distinct task, assignment and page on two real services.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createTracker, runKnowledgeAgent } from '../sdk/examples/knowledge-agent/index.mjs'
import { address, ca, get, guardSecret, patch as updateTask, post } from './e2e.mjs'

export async function verifyDecisions({ localRequest, rpc, api, issuer, reviewer, base, p, owner, editor }) {
  const agent = await post(base + '/agents', owner, {
    name: 'Documentation',
    scopes: ['task.context', 'assignment.list', 'assignment.claim', 'assignment.renew',
      'assignment.submit', 'knowledge.attest', 'proposal.create'],
  })
  guardSecret(agent.token)
  const rival = await post(base + '/agents', owner, { name: 'Other worker', scopes: ['assignment.claim'] })
  guardSecret(rival.token)
  const transport = createTracker({ origin: 'https://' + address, ca, token: agent.token })
  let races = 0
  const tracker = async request => {
    if (!request.path.endsWith('/claim')) return transport(request)
    const [lease] = await Promise.all([transport(request),
      post(request.path.slice('/api/v1'.length), rival.token, {}, { fail: 'forbidden' })])
    assert.equal(lease.agent_id, agent.agent_id)
    assert.equal(lease.generation, 1)
    races++
    return lease
  }
  async function l2(session, body, op = '', idempotencyKey) {
    const reply = await localRequest('/api/v1/l2' + op, { method: 'POST', session, body, idempotencyKey })
    assert.equal(reply.status, 200, 'L2 ' + (op || body.action) + ' HTTP ' + reply.status)
    return reply.json
  }
  async function scenario(first, publish, comment, changed) {
    const task = await post(base + '/tasks', owner, { title: 'Review ' + randomUUID() })
    const card = base + '/tasks/' + task.id
    const initialQA = await get(card + '/qa', owner)
    const page = await api('/api/v1/pages', { base_revision: 0, title: 'Article ' + randomUUID(), body: 'Initial' })
    const read = () => api('/api/v1/pages/' + page.id, undefined, reviewer)
    const { url } = await post(card + '/knowledge/handoffs', editor.token, { intent: 'link' }, { revision: task.revision })
    const handoff_id = new URL(url).pathname.split('/').at(-1)
    await rpc(reviewer, 'review', { handoff_id })
    const { link_id, link_revision } = await rpc(reviewer, 'decide', {
      handoff_id, page_id: page.id, mode: 'live', revision: page.revision,
    })
    const job = await post(card + '/assignments', owner, { goal: 'Clarify QA step', agent_id: agent.agent_id })
    const basis = { project_id: p.id, task_id: task.id, task_revision: task.revision, assignment_id: job.id,
      agent_id: agent.agent_id, page_id: page.id, base_revision: page.revision, link_id, link_revision }
    const { token, grant_id } = await l2(issuer, { action: 'grant', basis, ttl: 600 })
    guardSecret(token)
    const knowledge = Object.fromEntries(['read', 'challenge', 'prepare'].map(op =>
      [op, (body, key) => l2(token, body, '/' + op, key)]))
    const patch = 'Reviewed ' + randomUUID()
    const done = await runKnowledgeAgent({ ...basis, tracker, knowledge, run_id: randomUUID(), patch })
    assert.equal(done.status, 'submitted')
    const snapshot = await get(card + '/context', agent.token)
    const text = 'Check ' + randomUUID()
    const proposalData = {
      assignment_id: job.id, evidence_ids: [snapshot.facts.find(fact => fact.kind === 'title').id],
      missing: snapshot.missing, hypothesis: 'Check the instruction', action: { kind: 'comment.add', text },
    }
    await post(card + '/proposals', agent.token, { ...proposalData, evidence_ids: [page.id] },
      { revision: snapshot.revision, fail: true })
    const proposal = await post(card + '/proposals', agent.token, proposalData, { revision: snapshot.revision })
    const review = await l2(reviewer, { action: 'review', link_id, revision: page.revision, assignment_id: job.id })
    assert(review.after === patch)
    const documentKey = randomUUID(), commentKey = randomUUID()
    const decision = { action: 'decide', draft_id: grant_id, digest: review.digest, accept: publish }
    const decideDocument = () => l2(reviewer, decision, '', documentKey)
    const decideComment = () => post(base + '/proposals/' + proposal.id + '/decision', editor.token,
      comment ? { decision: 'accept' } : { decision: 'reject', reason: 'Unnecessary' }, { key: commentKey })
    const check = async (changed, posted, revision = initialQA.revision) => {
      const current = await read()
      assert.equal(current.revision, changed ? 2 : 1)
      assert(current.body === (changed ? patch : page.body))
      const state = await get(card, owner)
      assert.equal(state.status, task.status)
      assert(!JSON.stringify(state).includes(patch))
      assert.deepEqual(await get(card + '/qa', owner), { ...initialQA, revision })
      assert.equal(state.comments.length, Number(posted))
      if (posted) assert(state.comments[0].body.includes(text))
    }
    await check(false, false)
    if (changed) {
      let revision = initialQA.revision
      if (changed === 'task') {
        const updated = await updateTask(card, owner, { title: 'Updated task' }, task.revision)
        revision = updated.revision
        assert.equal(revision, task.revision + 1)
      } else {
        const unlink = await post(card + '/knowledge/handoffs', editor.token,
          { intent: 'unlink', link_id, link_revision }, { revision: task.revision })
        const removal = new URL(unlink.url).pathname.split('/').at(-1)
        await rpc(reviewer, 'review', { handoff_id: removal })
        assert.equal((await rpc(reviewer, 'decide', { handoff_id: removal })).removed, true)
      }
      const { status } = await localRequest('/api/v1/l2',
        { method: 'POST', session: reviewer, body: decision, idempotencyKey: documentKey })
      assert([404, 409].includes(status), changed + ' HTTP ' + status)
      await check(false, false, revision)
      return { changed, status, revision: 1 }
    }
    const actions = first === 'comment' ? [decideComment, decideDocument] : [decideDocument, decideComment]
    // Drop the acknowledgement before the application sees the result.
    // The following retry must return the same revision and no new publication.
    if (first === 'document' && publish) await decideDocument()
    const before = await actions[0]()
    if (first === 'document') assert.equal(before.accepted, publish)
    else assert.equal(before.status, comment ? 'accepted' : 'rejected')
    await check(first === 'document' && publish, first === 'comment' && comment)
    const after = await actions[1]()
    if (first === 'comment') assert.equal(after.accepted, publish)
    else assert.equal(after.status, comment ? 'accepted' : 'rejected')
    assert.deepEqual(await actions[0](), before)
    assert.deepEqual(await actions[1](), after)
    await check(publish, comment)
    return { first, published: publish, commented: comment, revision: publish ? 2 : 1 }
  }
  const cases = []
  for (const [first, publish, comment] of [
    ['comment', true, true], ['document', true, true],
    ['comment', true, false], ['document', false, true],
  ]) cases.push(await scenario(first, publish, comment))
  const stale = []
  for (const changed of ['task', 'link']) stale.push(await scenario(null, true, false, changed))
  assert.equal(races, 6)
  return { cases, stale, races }
}
