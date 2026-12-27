import { parseArgs } from 'node:util'
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  statfsSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir, availableParallelism, cpus, totalmem, release } from 'node:os'
import { join, resolve, dirname, basename } from 'node:path'
import { generate, sha256 } from './fixture.mjs'

const switches = ['smoke', 'full', 'generate', 'help', 'knowledge']
const strings = ['binary', 'seed', 'warmup', 'seconds', 'out', 'storage', 'cpu-note', 'knowledge-mode']
const { values: args } = parseArgs({
  options: Object.fromEntries([
    ...switches.map((k) => [k, { type: 'boolean' }]),
    ...strings.map((k) => [k, { type: 'string' }]),
  ]),
})
if (args.help || [args.smoke, args.full, args.generate].filter(Boolean).length !== 1) {
  console.error(
    'node tests/load/run.mjs (--smoke | --full | --generate) [--knowledge [--knowledge-mode off|online|offline]] [--binary path] [--seed 20261220] [--warmup seconds] [--seconds seconds] [--out file.json] [--storage description] [--cpu-note description]',
  )
  process.exit(args.help ? 0 : 2)
}
function integer(name, fallback, min, max) {
  const value = Number(args[name] ?? fallback)
  if (!Number.isInteger(value) || value < min || value > max) throw Error('Invalid --' + name)
  return value
}
const mode = args.smoke ? 'smoke' : args.generate ? 'generate' : 'full'
const binary = resolve(args.binary || 'target/debug/potask' + (process.platform === 'win32' ? '.exe' : ''))
const profile = {
  mode,
  seed: integer('seed', 20261220, 0, 0xffffffff),
  tasks: args.smoke && !args.knowledge ? 1000 : 50000,
  active: 500,
  sessions: args.smoke && !args.knowledge ? 8 : 100,
  warmup: args.generate ? 0 : integer('warmup', args.smoke ? 1 : 300, 0, 3600),
  seconds: args.generate ? 0 : integer('seconds', args.smoke ? 4 : 1800, 1, 3600),
}
if (args['knowledge-mode'] && (!args.knowledge || !['off', 'online', 'offline'].includes(args['knowledge-mode'])))
  throw Error('Expected --knowledge --knowledge-mode off|online|offline')
if (args.knowledge && (args.generate || (args.full && (profile.warmup !== 300 || profile.seconds !== 1800))))
  throw Error('A16 needs --smoke or exactly 300 + 1800 seconds per --full mode')
if (10 * (profile.warmup + profile.seconds) > profile.tasks)
  throw Error('Requested duration would reuse write targets. Use fewer seconds.')
if (args.out && existsSync(args.out)) throw Error('Choose a new --out path')
const shutdown = new AbortController()
const abort = () => shutdown.abort()
process.on('SIGINT', abort)
process.on('SIGTERM', abort)
const tmp = mkdtempSync(join(tmpdir(), 'potask-load-'))
const root = join(tmp, 'data'),
  file = join(root, 'potask.db'),
  bin = join(tmp, basename(binary))
const spawnOptions = { cwd: tmp, windowsHide: true, encoding: 'utf8' }
function filesystem(fsType) {
  if (process.platform === 'win32') {
    try {
      return execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '([IO.DriveInfo]::new((Get-Location).Path)).DriveFormat',
        ],
        { ...spawnOptions, timeout: 10000 },
      ).trim()
    } catch {
      return 'unknown'
    }
  }
  return (
    {
      '0x794c7630': 'overlayfs',
      '0xef53': 'ext-family',
      '0x1021994': 'tmpfs',
      '0x58465342': 'xfs',
      '0x9123683e': 'btrfs',
    }[fsType] || 'unknown'
  )
}
const report = { schema: 1, started: new Date().toISOString(), profile }
try {
  copyFileSync(binary, bin)
  const version = execFileSync(bin, ['--version'], spawnOptions).trim()
  report.binary = { sha256: sha256(readFileSync(bin)), version }
  const fsType = '0x' + (statfsSync(tmp).type >>> 0).toString(16)
  report.host = {
    os: process.platform,
    release: release(),
    arch: process.arch,
    cpu: cpus()[0]?.model.trim(),
    logicalCPUs: availableParallelism(),
    ramBytes: totalmem(),
    cpuAllocation: args['cpu-note'] || 'unknown',
    storage: args.storage || 'unknown',
    fsType,
    filesystem: filesystem(fsType),
    node: process.version,
    clientSQLite: process.versions.sqlite,
    browser: null,
    network: 'loopback',
  }
  execFileSync(bin, ['--data-dir', root, 'init'], { ...spawnOptions, stdio: 'ignore' })
  const start = performance.now()
  const fixture = generate(file, profile)
  report.fixture = {
    ...fixture.stats,
    dbBytes: statSync(file).size,
    generationMs: Math.round(performance.now() - start),
  }
  console.error(
    'Fixture ready:',
    report.fixture.counts.tasks,
    'tasks,',
    report.fixture.counts.comments,
    'comments',
  )
  if (!args.generate) {
    const { run } = args.knowledge ? await import('./knowledge.mjs') : await import('./workload.mjs')
    await run({ report, fixture, bin, root, tmp, file, signal: shutdown.signal }, args['knowledge-mode'])
    if (!report.checks.passed) process.exitCode = 1
  }
} catch (e) {
  report.failure = e.code || e.name || 'Error'
  console.error('Load test stopped:', report.failure, e.safeReason || 'see the last stage above')
  process.exitCode = 1
} finally {
  try {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
  } catch {
    report.cleanupFailed = true
    process.exitCode = 1
    console.error('Temporary folder could not be removed:', tmp)
  }
  process.removeListener('SIGINT', abort)
  process.removeListener('SIGTERM', abort)
  report.finished = new Date().toISOString()
  const data = JSON.stringify(report, null, 2) + '\n'
  if (args.out) {
    mkdirSync(dirname(resolve(args.out)), { recursive: true })
    writeFileSync(args.out, data, { flag: 'wx' })
    console.error('Report written:', args.out)
  } else process.stdout.write(data)
}
