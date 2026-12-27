// Isolated Windows pilot. Replace only the future SHARillA client, keeping both
// independent inputs real: imported POTaskUHA facts and a live Smelter reader.
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { get as http } from 'node:http'
import { get as https } from 'node:https'
import { withProject, root, get, post } from './e2e.mjs'
import { configure } from './sources.mjs'
import { sources } from '../sdk/examples/knowledge-agent/sources.mjs'

// Read the temporary service directly. A revoked token must fail at the service,
// independently of the already imported task facts. No redirects or token logging.
async function observe({ origin, token, ca }, path) {
  assert(/^https?:\/\/127\.0\.0\.1:\d+$/.test(origin))
  const res = await new Promise((resolve, reject) => {
    const req = (ca ? https : http)(origin + path, {
      ca, agent: false, headers: { authorization: 'Bearer ' + token },
    }, resolve)
    req.setTimeout(5000, () => req.destroy(new Error('Pilot read timed out')))
    req.on('error', reject)
  })
  const parts = []
  for await (const part of res) parts.push(part)
  if ([401, 403, 404].includes(res.statusCode)) return null
  assert.equal(res.statusCode, 200)
  return { headers: res.headers, json: () => JSON.parse(Buffer.concat(parts)) }
}

export async function verifySmelter(binary, directory, item, { reader, lode, shnir, ci }) {
  await withProject(async ({ owner, base, p }) => {
    const task = await post(base + '/tasks', owner, {
      title: 'Tide assembly check', type: 'bug', qa_required: true, qa_profile: 'logic',
    })
    assert.equal(task.key, 'TIDE-1')
    const card = base + '/tasks/' + task.id
    configure(root, p.id, directory)
    await post(base + '/connections/sync', owner, {})
    for (let i = 0; ; i++) {
      const rows = (await get(base + '/connections', owner)).items
      if (rows.length === 4 && rows.every(c => c.last_sync && c.status === 'online')) break
      assert(i < 100, 'Incomplete pilot import')
      await delay(100)
    }
    const changes = (await get(base + '/changes', owner)).items
    for (const src of item.sources) {
      const change = changes.find(c => c.source.instance === src.instance &&
        (src.oid ? c.source.oid === src.oid : c.source.revision === src.revision))
      assert(change)
      const { revision } = await get(card, owner)
      await post(card + '/evidence', owner, { change_id: change.id, role: 'fix' }, { revision })
    }
    const pkg = (await get(card + '/evidence', owner)).packages.find(b => b.external_id === item.id)
    assert.equal(pkg?.quality, 'confirmed')
    const { revision } = await get(card, owner)
    await post(card + '/qa/select', owner, { candidate_id: pkg.id }, { revision })
    const agent = await post(base + '/agents', owner, {
      name: 'Instructions', scopes: ['task.context', 'task.evidence', 'qa.get'],
    })
    const ctx = await get(card + '/context', agent.token)
    const fact = ctx.facts.find(f => f.kind === 'verify_in')
    assert.equal(fact?.source.id, pkg.id)
    const ref = { instance_id: 'ci', project: 'tide', pipeline_id: item.pipeline_id,
      run_id: item.run_id, attempt_id: item.attempt_id, path: 'scene.exe', sha256: item.package.sha256 }
    const smelter = { ...ref, evidence_id: fact.id }
    const revisionId = item.sources.find(s => s.kind === 'lode').revision
    const readLode = () => observe(lode, '/api/v1/depots/game/files?rev=' + revisionId + '&path=tide.hlsl')
    const lodeRef = { instance_id: 'source', depot: 'game', path: 'tide.hlsl', revision: revisionId,
      lode_id: (await readLode()).headers['x-lode-id'] }
    const shnirRef = { instance_id: 'crash', project: 'tide', issue_id: shnir.issue }
    const knowledge = {
      async lode() {
        const row = await readLode()
        return row && { ...lodeRef, allowed: true, 'X-Lode-Id': row.headers['x-lode-id'] }
      },
      async shnir() {
        const row = await observe(shnir, '/api/v1/projects/tide/issues')
        if (!row) return null
        assert(row.json().items.some(i => i.issue_id === shnir.issue))
        return { allowed: true, ...shnirRef }
      },
      async smelter(input) {
        if (input.instance_id !== 'ci' || input.project !== 'tide') return { allowed: false }
        const response = await observe(ci, '/api/v1/pipelines/' + encodeURIComponent(input.pipeline_id))
        if (!response) return { allowed: false }
        const plan = response.json()
        if (plan.project !== 'tide' || plan.pipeline_id !== input.pipeline_id) return { allowed: false }
        const run = plan.runs.find(r => r.run_id === input.run_id)
        if (!run || run.attempt_id !== input.attempt_id || run.status !== 'succeeded') return { allowed: false }
        const game = reader('game', run.run_id)
        if (game.run_id !== run.run_id || game.attempt_id !== run.attempt_id ||
            game.build.package !== input.path || game.build.sha256 !== input.sha256) return { allowed: false }
        const rows = reader('artifacts', run.run_id).filter(a => a.run_id === run.run_id &&
          a.attempt_id === run.attempt_id && a.path === input.path)
        if (rows.length !== 1) return { allowed: false }
        return { allowed: true, instance_id: 'ci', project: plan.project, pipeline_id: plan.pipeline_id,
          run_id: run.run_id, attempt_id: run.attempt_id, path: rows[0].path, sha256: rows[0].sha256 }
      },
    }
    assert.deepEqual((await sources({ smelter, knowledge }, fact)).smelter, ref)
    for (const change of [{ project: 'other' }, { pipeline_id: 'other' }, { run_id: 'other' },
      { attempt_id: 'other' }, { path: 'other.exe' }, { sha256: '0'.repeat(64) }]) {
      await assert.rejects(sources({ knowledge, smelter: { ...smelter, ...change } }, fact),
        { code: change.path ? 'source_unavailable' : 'source_mismatch' })
    }
    const read = () => sources({ knowledge, smelter, lode: lodeRef, shnir: shnirRef }, fact)
    assert.deepEqual(await read(), { smelter: ref, lode: lodeRef, shnir: shnirRef })
    lode.revoke()
    assert.deepEqual(await read(), { smelter: ref, shnir: shnirRef })
    shnir.revoke()
    assert.deepEqual(await read(), { smelter: ref })
    await ci.revoke()
    assert.equal(reader('details', item.pipeline_id).project, 'tide')
    await assert.rejects(read(), { code: 'source_unavailable' })
    console.log('F16 Smelter evidence and Lode, Shnir, Smelter revocation OK · SHARillA client simulated', JSON.stringify(ref))
  }, binary)
}
