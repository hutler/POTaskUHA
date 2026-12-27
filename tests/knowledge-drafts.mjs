// Real tracker and SDK, simulated SHARillA L2. This does not claim A15.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { address, ca, get, post, del, mcp, tokenFile } from './e2e.mjs'
import { createTracker, runKnowledgeAgent } from '../sdk/examples/knowledge-agent/index.mjs'

export async function verifyDrafts({ owner, editor, p, base, card, task, links, item, open,
  pair, editorBinding, peerCall, drafts, webOrigin }) {
  const author = await pair({ token: owner })
  const scopes = ['task.context', 'assignment.list', 'assignment.claim', 'assignment.renew',
    'assignment.submit', 'knowledge.attest', 'proposal.create', 'proposal.list']
  const worker = await post(base + '/agents', owner, { name: 'Instructions', scopes })
  const { agent_id, token } = worker
  const caps = async actor => (await get('/capabilities?project_id=' + p.id, actor)).operations
  assert((await caps(token)).includes('knowledge.attest'))
  assert(!(await caps(owner)).includes('knowledge.attest'))
  const rpc = await mcp(tokenFile(token), p.id)
  try {
    assert(!(await rpc.list()).some(op => op.startsWith('knowledge_')))
    await rpc.call('knowledge_attest', {}, true)
  } finally { await rpc.close() }

  const tracker = createTracker({ origin: 'https://' + address, ca, token })
  const assignment = await post(card + '/assignments', owner, { goal: 'Проверить инструкцию', agent_id })
  const common = {
    assignment_id: assignment.id, agent_id, task_id: task.id, task_revision: task.revision,
  }
  const check = (mode, binding, data) => peerCall('knowledge.assignment_check', {
    mode, binding_id: binding.binding_id, binding_generation: binding.generation, ...common, ...data,
  })
  const page = { id: 'hidden_page_id', revision: item.revision, body: 'private-page-marker' }
  const options = {
    tracker, project_id: p.id, task_id: task.id, assignment_id: assignment.id,
    page_id: page.id, base_revision: page.revision, link_id: item.link_id,
    link_revision: item.link_revision, run_id: randomUUID(), patch: 'private-diff-marker',
  }
  const forbidden = { result: 'unavailable', data: {} }
  let saved, key, proof, prepared, review
  const challenge_id = randomUUID()
  const knowledge = {
    async read({ page_id, revision }) {
      assert.equal(page_id, page.id)
      assert.equal(revision, page.revision)
      return page
    },
    async challenge(input) {
      assert.equal(input.agent_id, agent_id)
      assert.equal(input.task_revision, task.revision)
      assert.equal(input.link_id, item.link_id)
      return { challenge_id }
    },
    async prepare(input, requestKey) {
      if (saved) {
        assert.equal(requestKey, key)
        return saved
      }
      assert.equal(input.challenge_id, challenge_id)
      assert.equal(input.patch, options.patch)
      proof = { challenge_id, attestation: input.attestation, generation: input.generation }
      for (const change of [{ generation: 99 }, { challenge_id: 'other' },
        { task_id: 'foreign' }, { agent_id: 'other' }, { task_revision: task.revision + 1 },
        { username: 'admin' }]) {
        assert.deepEqual(await check('prepare', author, { ...proof, ...change }), forbidden)
      }
      assert.deepEqual(await check('prepare', editorBinding, proof), forbidden)
      prepared = await check('prepare', author, proof)
      assert.equal(prepared.result, 'ok')
      assert.equal(prepared.data.status, 'running')
      assert.deepEqual(await check('prepare', author, proof), prepared)
      const { attempt_ref, generation } = prepared.data
      assert.deepEqual(prepared.data, { ...common, generation, attempt_ref, status: 'running', project_id: p.id })
      review = { attempt_ref, generation }
      assert.deepEqual(await check('review', editorBinding, review), forbidden)
      key = requestKey
      saved = { draft_id: 'private-draft-marker' }
      throw Object.assign(new Error('Lost acknowledgement'), { code: 'response_lost' })
    },
  }
  const run = () => runKnowledgeAgent({ ...options, knowledge })
  const result = await run()
  assert.equal(result.status, 'submitted')
  assert.deepEqual(await run(), result)
  assert.deepEqual(await check('prepare', author, proof), forbidden)
  const checked = await check('review', editorBinding, review)
  assert.deepEqual(checked, { result: 'ok', data: { ...prepared.data, status: 'submitted' } })
  assert.deepEqual(await check('review', editorBinding, { ...review, attempt_ref: 'other' }), forbidden)
  const compare = open + '&assignment_id=' + assignment.id
  const hidden = { fail: 'not_found' }
  const list = async () => (await get(links, editor.token)).items[0]
  await get(compare, editor.token, hidden) // M14-compatible peer, no drafts capability.
  drafts.enabled = true
  const exposed = { assignment_id: assignment.id, base_revision: item.revision, status: 'review' }
  const visible = { ...exposed, ...review, agent_id, task_revision: task.revision,
    link_id: item.link_id, link_revision: item.link_revision }
  drafts.visible = visible
  assert.deepEqual(await list(), { ...item, draft: exposed })
  assert.equal((await get(compare, editor.token)).url,
    webOrigin + '/integrations/potask/links/doc/7/drafts/' + assignment.id)
  await get(open + '&assignment_id=other', editor.token, hidden)
  for (const change of [{ link_revision: 10 }, { base_revision: 9 }, { task_revision: 99 },
    { attempt_ref: 'other' }, { status: 'published' }, { extra: 'private' }]) {
    drafts.visible = { ...visible, ...change }
    assert.deepEqual(await list(), item)
    await get(compare, editor.token, hidden)
  }
  drafts.visible = visible
  const ctx = await get(card + '/context', token)
  const body = {
    assignment_id: assignment.id, hypothesis: 'Нужна повторная проверка',
    action: { kind: 'comment.add', text: 'Повторите проверку загрузки.' },
  }
  await post(card + '/proposals', token, { ...body, evidence_ids: [saved.draft_id] },
    { revision: ctx.revision, fail: 'stale_evidence' })
  const proposal = await post(card + '/proposals', token,
    { ...body, evidence_ids: [ctx.facts.find(f => f.kind === 'title').id] }, { revision: ctx.revision })
  await post(base + '/proposals/' + proposal.id + '/decision', editor.token, { decision: 'accept' })
  assert.equal(page.revision, 7)
  assert.deepEqual((await list()).draft, exposed)
  const after = await get(card, editor.token)
  assert.equal(after.status, task.status)
  assert.equal(after.revision, task.revision)
  const visibleToProject = JSON.stringify([after, await get(card + '/history', owner),
    await get(base + '/assignments', owner), await get(base + '/proposals', owner), ctx])
  for (const marker of [page.id, page.body, saved.draft_id, options.patch,
    challenge_id, proof.attestation, review.attempt_ref]) {
    assert(!visibleToProject.includes(marker), 'Document data escaped into a tracker surface')
  }
  // Revoking the worker also hides a stale draft sent by a lagging peer.
  await del(base + '/agents/' + agent_id, owner)
  assert.deepEqual(await check('review', editorBinding, review), forbidden)
  assert.deepEqual(await list(), item)
  await get(compare, editor.token, hidden)
  drafts.enabled = false
  drafts.visible = null
  console.log('M15 tracker + simulated L2: claim, renew, proof, recovery, review, comment and revoke OK')
}
