// Both runners execute this file from the workspace root. Only share the
// structured report, never the temporary project directories or process output.
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { release } from 'node:os'
import { performance } from 'node:perf_hooks'
import { checked, nodeCount, rustCount } from './ci-reports.mjs'

const report = {
  system: process.platform, architecture: process.arch, release: release(),
  node: process.version, steps: [], tests: {},
}
mkdirSync('target/ci', { recursive: true })

function step(name, work) {
  console.log('>', name)
  const entry = { name, passed: false }
  report.steps.push(entry)
  const start = performance.now()
  try {
    const result = work()
    entry.passed = true
    return result
  } finally {
    entry.elapsed_ms = Math.round(performance.now() - start)
    writeFileSync('target/ci/report.json', JSON.stringify(report, null, 2) + '\n')
  }
}

function run(cmd, capture = false, verify) {
  return step(cmd, () => {
    const [file, ...args] = cmd.split(' ')
    const shim = process.platform === 'win32' && file === 'npm'
    const test = verify || cmd.startsWith('node tests/')
    const result = spawnSync(shim ? 'cmd.exe' : file, shim ? ['/d', '/c', cmd] : args, {
      stdio: ['ignore', capture || test ? 'pipe' : 'inherit', test ? 'pipe' : 'inherit'],
      maxBuffer: 32 * 1024 * 1024,
      encoding: 'utf8',
    })
    checked(result, cmd)
    if (verify) verify(result.stdout)
    return result.stdout?.trim()
  })
}

step('Require Node 24+ and x64', () => {
  assert(Number(process.versions.node.split('.')[0]) >= 24)
  assert.equal(process.arch, 'x64')
})
report.npm = run('npm --version', true)
report.rustc = run('rustc -Vv', true)
report.cargo = run('cargo -V', true)
console.log(report.rustc, report.node, report.npm)
run('npm --prefix web ci --no-fund --no-audit')
run('npm --prefix web run build')
run('npm --prefix web test', true, out => { report.tests.web = nodeCount(out, 2) })

const target = report.rustc.match(/^host: ([\w-]+)$/m)[1]
const manifest = JSON.parse(run('cargo metadata --format-version 1 --locked --filter-platform ' + target, true))
const web = JSON.parse(readFileSync('web/package-lock.json', 'utf8'))

// Record target-specific license metadata. New combinations require review.
const reviewed = new Set([
  'MIT', 'Apache-2.0', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', '0BSD', 'Zlib',
  'Unicode-3.0', 'CDLA-Permissive-2.0', 'BSL-1.0', 'Unlicense', 'Apache-2.0 WITH LLVM-exception',
])
function review({ name, license }) {
  const tokens = license?.replace(/[()]/g, '').split(/\s+(?:AND|OR)\s+|\s*\/\s*/)
  assert(tokens?.every(t => reviewed.has(t)), 'Review license for ' + name + ': ' + license)
}

step('License inventory and negative fixture', () => {
  assert.throws(() => review({ name: 'fixture', license: 'MIT AND Unknown' }), /Review license/)
  assert.match(readFileSync('LICENSE', 'utf8'), /^MIT License/)
  const inventory = [
    ...manifest.packages.map(({ name, version, license, source }) => {
      if (!source) assert.equal(license, 'MIT', name)
      return { type: 'cargo', name, version, license }
    }),
    ...Object.entries(web.packages).map(([name, p]) => {
      if (!name) assert.equal(p.license, 'MIT')
      return { type: 'npm', name: name || p.name, version: p.version, license: p.license }
    }),
  ]
  writeFileSync('target/ci/licenses.json', JSON.stringify(inventory, null, 2) + '\n')
  inventory.forEach(review)
})
run('node tests/sdk.mjs')
run('node --test tests/release-audit.mjs', true, out => { report.tests.release = nodeCount(out, 3) })
run('node --test scripts/ci-reports.test.mjs', true, out => { report.tests.guard = nodeCount(out, 3) })
run('node --test tests/sharilla-contract.mjs', true, out => { report.tests.contract = nodeCount(out, 5) })
run('node web/node_modules/typescript/bin/tsc --noEmit --strict sdk/v1/types.d.ts')
run('cargo fmt --all -- --check')
run('cargo clippy --locked --workspace --all-targets -- -D warnings')
run('cargo test --locked --workspace', true, out => { report.tests.rust = rustCount(out) })
run('cargo build --locked --workspace')
run(process.platform === 'win32' ? 'target/debug/potask.exe --version' : 'target/debug/potask --version')
run('node tests/e2e.mjs')
const tracker = process.platform === 'win32' ? 'target/debug/potask.exe' : 'target/debug/potask'
run('node tests/knowledge.mjs ' + tracker + (process.env.POTASK_TEST_CHROME === '1' ? ' --browser-cache' : ''))
run('node tests/knowledge-agent.mjs')
run('node tests/planning.mjs')
run('node tests/delegation.mjs')
run('node tests/integrations.mjs')
run('node tests/gantt.mjs')
run('node tests/imports.mjs')
run('node tests/extensions.mjs')
run('node tests/deploy.mjs')
run('node tests/maintenance.mjs')
run('node tests/update.mjs')
run('node tests/audit.mjs target/debug/potask' + (process.platform === 'win32' ? '.exe' : ''))
run('node tests/load/run.mjs --smoke', true, out => {
  const load = JSON.parse(out)
  assert(load.checks.passed && load.measured.reads.ok > 0 && load.measured.writes.ok > 0)
  report.tests.smoke = load.measured.reads.ok + load.measured.writes.ok
})
