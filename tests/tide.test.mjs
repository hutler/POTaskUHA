import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const f = JSON.parse(readFileSync(new URL('./tide.json', import.meta.url)))
test('Tide · изолированные проекты и две команды', () => {
  assert.deepEqual(
    f.projects.map((p) => p.key),
    ['TIDE', 'OTHER'],
  )
  assert.equal(new Set(f.projects[0].teams).size, 2)
  for (const t of f.tasks)
    assert(f.projects.some((p) => t.key.startsWith(p.key + '-') && p.teams.includes(t.team)))
  assert(f.tasks.find((t) => t.key === 'TIDE-145').block)
})
test('Tide · один повтор и отдельный кандидат', () => {
  const t = f.tasks.find((t) => t.key === 'TIDE-142')
  assert.deepEqual(
    f.packages.map((p) => p.run),
    [t.observed_in, t.verify_in],
  )
  assert.equal(new Set(f.packages.map((p) => p.sha256)).size, 2)
  for (const p of f.packages) assert.match(p.sha256, /^[a-f0-9]{64}$/)
  assert(f.events.every((e) => e.group === 'S-31' && e.project === 'TIDE' && e.run === t.observed_in))
  assert.equal(new Set(f.events.map((e) => e.id)).size, 2)
  assert.deepEqual(f.events[0], f.events[2])
  assert.equal(t.revision, f.states.conflict.current_revision)
  assert(f.states.conflict.expected_revision < t.revision)
  assert.deepEqual(f.states.empty.tasks, [])
  assert.equal(f.states.unauthorized.http, 403)
})
