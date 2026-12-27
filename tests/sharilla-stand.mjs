// A13 fixture. Supply both binaries explicitly. No existing server or profile is used.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { request } from 'node:http'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { withProject, send, post, get, del, cli, remote, temp, children } from './e2e.mjs'

function version(binary, name) {
  const { status, stdout } = spawnSync(binary, ['--version'], {
    cwd: temp, encoding: 'utf8', timeout: 10000, windowsHide: true,
  })
  const match = stdout?.trim().match(/^([a-z]+) (\d+\.\d+\.\d+[\w.-]*)$/i)
  assert(status === 0 && match?.[1].toLowerCase() === name, name + ' version unavailable')
  return match[2]
}

function response(status, bytes) {
  try {
    return { status, json: bytes.length ? JSON.parse(bytes) : null }
  } catch {
    throw new Error('Invalid JSON response from A13 server')
  }
}

// Keep the destination fixed. In particular, never follow a redirect with the owner key.
function pagesRequest(port, path, key, method = 'GET', body, idempotencyKey) {
  return new Promise((resolve, reject) => {
    const headers = {}
    if (key) headers.Authorization = 'Bearer ' + key
    if (body) headers['Content-Type'] = 'application/json'
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey
    const req = request({
      host: '127.0.0.1', port, path, headers, method, agent: false, timeout: 5000,
    }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('error', reject)
      res.on('end', () => resolve([res.statusCode, Buffer.concat(chunks)]))
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end(JSON.stringify(body))
  }).then(([status, bytes]) => response(status, bytes))
}

export async function withPages(binary, test, { bridge, existingPage, privatePage } = {}) {
  const key = randomBytes(32).toString('base64url')
  const env = { ...process.env, SHARILLA_OWNER_KEY: key }
  for (const name of Object.keys(env)) {
    if (/^SHARILLA_/i.test(name) && name !== 'SHARILLA_OWNER_KEY') delete env[name]
  }
  const args = ['--db', 'm01.db', '--port', '0']
  if (bridge) args.push('--potask', bridge)
  const child = spawn(binary, args, {
    cwd: temp, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let logs = ''
  child.stderr.on('data', chunk => { logs += chunk })
  const closed = new Promise(resolve => child.once('close', resolve))
  const lines = createInterface({ input: child.stdout })
  const stopSharilla = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
    assert(!logs.includes(key), 'SHARillA logged its owner key')
  }
  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('SHARillA startup timeout')), 15000)
      child.once('error', reject)
      lines.once('close', () => {
        clearTimeout(timer)
        reject(new Error('SHARillA terminated before startup'))
      })
      lines.on('line', line => {
        logs += line + '\n'
        const match = line.match(/^http:\/\/127\.0\.0\.1:(\d{1,5})$/)
        if (match) {
          clearTimeout(timer)
          resolve(Number(match[1]))
        }
      })
    })
    const health = await pagesRequest(port, '/healthz')
    assert(health.status === 200 && health.json.ready && health.json.psina === false,
      'Expected a standalone SHARillA server with PSina disabled')
    if (bridge) assert.equal(health.json.potask, true)
    const save = async prior => {
      const path = '/api/v1/pages' + (prior ? '/' + prior.id : '')
      const result = await pagesRequest(port, path, key, prior ? 'PUT' : 'POST', {
        base_revision: prior?.revision ?? 0,
        title: prior ? 'Проверка сохранений' : (privatePage?.title ?? 'Проверка сохранений'),
        body: prior ? 'Сверить новую сборку' : (privatePage?.body ?? 'Проверить загрузку у маяка'),
      })
      assert(result.status === 200 && result.json?.id && result.json.revision === (prior?.revision ?? 0) + 1,
        'Expected a new SHARillA page revision')
      return result.json
    }
    let page = existingPage || await save()
    return await test({
      page,
      port,
      localRequest(path, { method = 'GET', body, session = key, idempotencyKey } = {}) {
        assert(/^\/(api\/v1\/|auth\/local$|bridge\/v1$)/.test(path))
        return pagesRequest(port, path, session, method, body, idempotencyKey)
      },
      async changePage() {
        page = await save(page)
        return page
      },
      pagesGet(path, { invalid = false } = {}) {
        assert(path.startsWith('/api/v1/pages'))
        // The socket may have been reused after the shutdown probe.
        const live = child.exitCode === null && child.signalCode === null
        return pagesRequest(port, path, live && !invalid ? key : 'invalid-test-key')
      },
      stopSharilla,
    })
  } finally {
    await stopSharilla()
  }
}

export async function withSharillaStand({ potask, sharilla }, test) {
  const knowledge = resolve(sharilla)
  let result
  await withProject(async ({ owner, editor, p, base, noAccess }, binary) => {
    const versions = { potask: version(binary, 'potask'), sharilla: version(knowledge, 'sharilla') }
    assert.equal(versions.sharilla, '0.1.0', 'A13 requires SHARillA M01')
    const projects = await get('/projects', owner)
    const otherProject = projects.items.find(item => '/projects/' + item.id === noAccess)
    assert(otherProject && otherProject.id !== p.id)
    const otherTask = await post(noAccess + '/tasks', owner, { title: 'Закрытый проект' })
    await get(noAccess + '/tasks/' + otherTask.id, editor.token, { fail: 'not_found' })
    const task = await post(base + '/tasks', owner, {
      title: 'Проверить загрузку у маяка', description: 'Не переносить в краткую карточку',
    })
    await post(base + '/tasks/' + task.id + '/comments', editor.token, { body: 'Только для проекта' })
    result = await withPages(knowledge, pages => test({
      ...pages, versions, temp, project: p, task, otherProject, otherTask,
      async trackerGet(path) {
        assert(path.startsWith('/api/v1/'))
        const { status, bytes } = await send(path, { token: editor.token })
        return response(status, bytes)
      },
      cli: args => cli([...remote(editor.file), ...args]),
      revoke: () => del(base + '/members/' + editor.user_id, owner),
    }))
  }, resolve(potask))
  return result
}

if (import.meta.main ?? resolve(process.argv[1] || '.') === import.meta.filename) {
  const [, , potask, sharilla] = process.argv
  assert(potask && sharilla, 'Usage: node tests/sharilla-stand.mjs <potask> <sharilla>')
  const interruption = new Error('A13 intentional interruption')
  let directory
  for (const interrupt of [false, true]) {
    try {
      await withSharillaStand({ potask, sharilla }, async stand => {
        directory = stand.temp
        if (interrupt) throw interruption
        const { versions, page, task, project } = stand
        const path = '/api/v1/pages/' + page.id
        assert.equal((await stand.pagesGet(path)).status, 200)
        assert.equal((await stand.pagesGet(path, { invalid: true })).status, 401)
        assert.equal((await stand.changePage()).revision, page.revision + 1)
        const card = '/api/v1/projects/' + project.id + '/tasks/' + task.id
        assert.equal((await stand.trackerGet(card)).status, 200)
        await stand.revoke()
        assert([401, 403, 404].includes((await stand.trackerGet(card)).status))
        await stand.stopSharilla()
        await assert.rejects(stand.pagesGet(path), { code: 'ECONNREFUSED' })
        console.log('A13 stand: POTaskUHA', versions.potask, '+ SHARillA', versions.sharilla)
      })
      assert(!interrupt, 'Interruption was swallowed')
    } catch (error) {
      if (error !== interruption) throw error
    }
    assert(!existsSync(directory) && children.size === 0, 'A13 cleanup failed')
  }
  console.log('A13 stand: normal and interrupted cleanup OK')
}
