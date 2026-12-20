// A8, entirely offline. Only the harness sees the checkout and creates processes.
// The author runs the extracted SDK with a separate empty workspace and no credentials.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { crc32 } from 'node:zlib'

const checkout = resolve(import.meta.dirname, '..')
const temp = mkdtempSync(join(tmpdir(), 'potask-sdk-'))
const kit = join(temp, 'kit'), work = join(temp, 'author')
const hash = (raw) => createHash('sha256').update(raw).digest('hex')
const bytes = (value) => Buffer.from(JSON.stringify(value))
const run = (args, exitCode = 0, cwd = temp) => {
  const r = spawnSync(process.execPath, args, {
    cwd, encoding: 'utf8', windowsHide: true, timeout: 20000,
    env: { ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}) },
  })
  if (r.error) throw r.error
  assert.equal(r.status, exitCode, r.stdout + r.stderr)
  const result = JSON.parse(r.stdout)
  assert.equal(result.ok, exitCode === 0)
  return result
}

// The portable SDK uses only stored ZIP entries. Check the directory, local offsets
// and CRCs independently without relying on unzip, an OS shell or npm modules.
function unpack(zip) {
  const end = zip.length - 22
  assert.equal(zip.readUInt32LE(end), 0x06054b50)
  let pos = zip.readUInt32LE(end + 16)
  for (let i = 0; i < zip.readUInt16LE(end + 10); i++) {
    assert.equal(zip.readUInt32LE(pos), 0x02014b50)
    const length = zip.readUInt16LE(pos + 28)
    const path = zip.toString('utf8', pos + 46, pos + 46 + length)
    assert.match(path, /^[a-zA-Z0-9._/-]+$/)
    assert(!path.startsWith('/') && !path.includes('..'))
    const offset = zip.readUInt32LE(pos + 42)
    assert.equal(zip.readUInt32LE(offset), 0x04034b50)
    assert.equal(zip.readUInt16LE(offset + 8), 0)
    assert.equal(zip.toString('utf8', offset + 30, offset + 30 + length), path)
    const start = offset + 30 + length
    const raw = zip.subarray(start, start + zip.readUInt32LE(pos + 24))
    assert.equal(crc32(raw), zip.readUInt32LE(pos + 16))
    const file = join(kit, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, raw, { flag: 'wx' })
    pos += 46 + length
  }
  assert.equal(pos, end)
}

try {
  const entry = join(checkout, 'sdk/sdk.mjs')
  const archive = run([entry, 'bundle', 'kit.zip'])
  const raw = readFileSync(join(temp, 'kit.zip'))
  assert.equal(archive.sha256, hash(raw))
  // Detect accidental CRLF changes in any bundled file, including the manual.
  const record = readFileSync(join(checkout, 'docs/ACCEPTANCE-M8.md'), 'utf8')
  const published = record.split('\n').find(line => line.startsWith('| `potask-sdk-0.8.0.zip`'))
  assert.equal(archive.sha256, published?.match(/[0-9a-f]{64}/)?.[0], 'SDK archive differs from the published checksum')
  unpack(raw)
  assert.deepEqual(readFileSync(join(kit, 'LICENSE')), readFileSync(join(checkout, 'LICENSE')))
  assert.match(readFileSync(join(kit, 'README.md'), 'utf8'), /node sdk.mjs init/)
  mkdirSync(work)
  // Older Node 24 releases did not gate every network API in --permission.
  // Intercept the standard network entry points as well, without opening a socket.
  const guard = join(work, 'offline.mjs')
  writeFileSync(guard, [
    "import { syncBuiltinESMExports } from 'node:module'",
    "import net from 'node:net'",
    "import dns from 'node:dns'",
    "import tls from 'node:tls'",
    "import http from 'node:http'",
    "import https from 'node:https'",
    "const denied = () => { throw Error('network forbidden') }",
    "if (process.permission.has('fs.read', " + JSON.stringify(checkout) + ")) throw Error('unexpected checkout access')",
    'net.Socket.prototype.connect = net.connect = net.createConnection = tls.connect = denied',
    'http.get = https.get = http.request = https.request = globalThis.fetch = denied',
    'dns.lookup = dns.promises.lookup = denied',
    'syncBuiltinESMExports()',
  ].join('\n'))
  const sandbox = ['--permission', '--allow-fs-read=' + kit, '--allow-fs-read=' + work,
    '--allow-fs-write=' + work, '--import', pathToFileURL(guard).href]
  const author = (args, code) => run([...sandbox, join(kit, 'sdk.mjs'), ...args], code, work)
  const load = (name) => readFileSync(join(work, name))
  assert.equal(author(['bundle', 'copy.zip']).sha256, archive.sha256)
  assert.equal(author(['init', 'studio']).mode, 'rule')
  assert.equal(author(['init', 'studio'], 5).error.code, 'already_exists')
  for (const name of ['manifest', 'package', 'event', 'delivery'])
    assert.equal(JSON.parse(load('studio/v1/' + name + '.schema.json')).type, 'object')
  assert.match(load('studio/v1/types.d.ts').toString(), /interface BuildLinked/)
  const pkg = JSON.parse(load('studio/extension.json'))
  pkg.manifest.id = 'studio.win64'
  pkg.template = 'Проверить {{task_key}} на {{platform}}, {{candidate_id}}, {{attempt_id}}, {{sha256}}'
  const sample = pkg.tests[0].event
  const expected = 'Проверить TIDE-142 на win64, b0, attempt-1, ' + sample.sha256
  for (const c of pkg.tests) if (c.expected !== null) c.expected = expected
  const source = Buffer.from(JSON.stringify(pkg, null, 2).replaceAll('\n', '\r\n') + '\r\n')
  writeFileSync(join(work, 'studio/extension.json'), source)
  const checked = author(['test', 'studio'])
  assert.deepEqual(checked.results, [expected, null, null, null, null, null, expected])
  const packed = author(['pack', 'studio', 'rule.json'])
  assert.deepEqual(load('rule.json'), source)
  assert.equal(packed.sha256, hash(source))
  assert.equal(checked.sha256, packed.sha256)
  assert.equal(packed.bytes, source.length)
  assert.equal(author(['pack', 'studio', 'rule.json'], 5).error.code, 'already_exists')
  const events = [sample, ...pkg.tests.slice(0, 6).map((t) => t.event)]
  writeFileSync(join(work, 'events.json'), bytes(events))
  const replay = author(['replay', 'rule.json', '--events', 'events.json', '--project', 'tide'])
  assert.deepEqual(replay.results, [expected, null, null, null, null, null, null])
  console.log('SDK sealed checkout, generated project, UTF-8/CRLF and replay OK', packed.sha256)

  const { testPackage } = await import(pathToFileURL(join(kit, 'host.mjs')))
  const rejects = (change, code = 'invalid_package') => {
    const bad = structuredClone(pkg)
    change(bad)
    assert.throws(() => testPackage(bytes(bad)), { code })
  }
  rejects(p => { p.manifest.api = 2 }, 'incompatible_api')
  rejects(p => { p.manifest.propose.kind = 'task.update' }, 'invalid_action')
  rejects(p => { p.manifest.requires.push('task.priority') }, 'permission_denied')
  rejects(p => { p.manifest.when.priority = 'high' }, 'permission_denied')
  rejects(p => { p.manifest.when.code = 'true' })
  rejects(p => { p.manifest.version = '1.0.00' })
  rejects(p => { p.tests[0].event.priority = 'high' })
  rejects(p => { p.tests[0].event.sha256 = 'f'.repeat(63) })
  rejects(p => { p.tests[0].expected = 'Неверно' }, 'test_failed')
  rejects(p => { p.tests = [p.tests[1]] }, 'test_failed')
  rejects(p => { p.tests = Array(33).fill(p.tests[0]) }, 'budget_exceeded')
  rejects(p => { p.manifest.when = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [i, 'v'])) },
    'budget_exceeded')
  rejects(p => { p.template = 'Я'.repeat(8193) }, 'budget_exceeded')
  rejects(p => { p.template = '{{sha256}}'.repeat(257) }, 'budget_exceeded')
  rejects(p => { p.template = '{{priority}}' })
  rejects(p => { p.template = 'a\0b' })
  rejects(p => { p.template = '{{task_key}}}' })
  const rawJSON = JSON.stringify(pkg)
  const decimal = rawJSON.replace('"api":1', '"api":1.0')
  assert.throws(() => testPackage(Buffer.from(decimal)), { code: 'invalid_package' })
  const duplicate = rawJSON.replace('"api":1', '"api":2,"\\u0061pi":1')
  assert.throws(() => testPackage(Buffer.from(duplicate)), { code: 'invalid_package' })
  assert.throws(() => testPackage(Buffer.from([0xff])), { code: 'invalid_package' })
  const limit = Buffer.concat([bytes(pkg), Buffer.alloc(65536 - bytes(pkg).length, 32)])
  assert.equal(testPackage(limit).results[0], expected)
  assert.throws(() => testPackage(Buffer.concat([limit, Buffer.from(' ')])), { code: 'budget_exceeded' })
  const extra = structuredClone(pkg)
  extra.manifest.when.priority = 'high'
  extra.manifest.requires.push('task.priority')
  extra.tests[0].event.priority = 'high'
  extra.tests.at(-1).expected = null
  assert.equal(testPackage(bytes(extra)).results[0], expected)
  console.log('SDK version, permissions, action, placeholders, malformed JSON and byte limits OK')

  const init = author(['init', 'consumer', '--external'])
  assert.equal(init.mode, 'external')
  author(['pack', 'consumer', 'consumer.json'])
  const sourceExt = testPackage(load('consumer.json'))
  const { consume } = await import(pathToFileURL(join(kit, 'external.mjs')))
  const cursor = join(work, 'cursor.json')
  // Fail before trying to read credentials or make a connection.
  for (const server of ['http://localhost', 'https://name:secret@localhost', 'https://localhost/path']) {
    const result = run([...sandbox, join(kit, 'external.mjs'), '--server', server, '--project', 'tide',
      '--package', 'consumer.json', '--token-file', 'absent.token', '--ca', 'absent.pem',
      '--cursor', cursor], 2, work)
    assert.equal(result.error.code, 'invalid_arguments')
    assert(!JSON.stringify(result).includes('secret'))
  }
  const cursorData = () => JSON.parse(load('cursor.json'))
  const receipts = new Map()
  const page = { items: [sample], package_sha256: sourceExt.sha256, next_since: sample.sequence }
  let posts = 0
  async function send(path, text, key) {
    if (path === '?since=0') return page
    if (path === '?since=' + sample.sequence) return { ...page, items: [] }
    assert.equal(path, '/evt-101/proposal')
    assert.equal(text, sourceExt.results[0])
    assert.match(key, /^[a-f0-9-]{36}$/)
    posts++
    if (!receipts.has(key)) receipts.set(key, { id: 'proposal-' + posts, status: 'submitted' })
    return receipts.get(key)
  }
  const opts = { source: sourceExt, origin: 'https://localhost', project: 'tide', cursor, send }
  await assert.rejects(consume({ ...opts, send: async () => ({ ...page, package_sha256: '0'.repeat(64) }) }),
    { code: 'conflict' })
  await assert.rejects(consume({ ...opts, send: async (path) =>
    path === '?since=0' ? page : { id: 'rejected', status: 'invalid' } }), { code: 'invalid_delivery' })
  assert(!existsSync(cursor))
  await assert.rejects(consume({ ...opts, interrupt: true }), { exitCode: 75 })
  assert(!existsSync(cursor))
  assert.deepEqual((await consume(opts)).sent, ['proposal-1'])
  assert.equal(posts, 2)
  assert.equal(receipts.size, 1)
  assert.equal(cursorData().since, sample.sequence)
  assert.deepEqual((await consume(opts)).sent, [])
  await assert.rejects(consume({ ...opts, project: 'foreign' }), { code: 'conflict' })
  assert.equal(cursorData().since, sample.sequence)
  console.log('SDK interrupted adapter, stable proposal key, page acknowledgement and cursor binding OK')
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 4 })
}
