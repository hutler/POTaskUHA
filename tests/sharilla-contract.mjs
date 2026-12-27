import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const read = (file) => JSON.parse(readFileSync(new URL('../schemas/v1/' + file, import.meta.url)))
const contract = read('sharilla.json')
const preview = contract['task.preview']
const text = (value) => typeof value === 'string' && value.trim().length > 0
const exact = (obj, keys) => obj !== null && typeof obj === 'object' && !Array.isArray(obj)
  && Object.keys(obj).length === keys.length && keys.every((key) => Object.hasOwn(obj, key))

// Keep assertion failures out of diagnostic payloads. A rejected DTO can contain private text.
export function assertTaskPreview(data) {
  if (!exact(data, preview.fields)
      || !text(data.project_id) || !text(data.task_id)
      || !text(data.project_key) || !/^[A-Z][A-Z0-9]{1,9}$/.test(data.project_key)
      || !text(data.task_key) || !data.task_key.startsWith(data.project_key + '-')
      || !/^[1-9][0-9]*$/.test(data.task_key.slice(data.project_key.length + 1))
      || !text(data.title) || !preview.statuses.includes(data.status)
      || !Number.isSafeInteger(data.revision) || data.revision < 1) {
    throw new Error('invalid_task_preview')
  }
  return data
}

export function assertPreviewResponse(response) {
  if (response?.schema_version !== 1) throw new Error('unsupported_version')
  if (!exact(response, ['schema_version', 'request_id', 'data']) || !text(response.request_id)) {
    throw new Error('invalid_preview_response')
  }
  return assertTaskPreview(response.data)
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [a, b] = preview.examples
  const data = a.response.data

  test('RC3 · чтение по каталогу и проекция полной карточки', () => {
    const operations = read('operations.json')
    const rc3 = contract.potaskuha_rc3
    for (const [name, path] of Object.entries(rc3.reads)) {
      const op = operations.find((operation) => operation.name === name)
      assert.equal(op.method, 'GET')
      assert.equal(op.path, path)
    }
    const task = read('examples.json')['task.get'].response.data
    assert.deepEqual(assertPreviewResponse(a.response), {
      project_id: rc3.project.id, project_key: rc3.project.key,
      task_id: task.id, task_key: task.key, title: task.title,
      status: task.status, revision: task.revision,
    })
    assert.throws(() => assertTaskPreview(task), /invalid_task_preview/)
  })

  test('Одинаковые ключи и ID на двух установках адресуют разные задачи', () => {
    const identity = ({ installation_id, response }) => {
      const { project_id, task_id } = assertPreviewResponse(response)
      return [installation_id, project_id, task_id]
    }
    assert.equal(data.task_key, b.response.data.task_key)
    assert.deepEqual(identity(a).slice(1), identity(b).slice(1))
    assert.notDeepEqual(identity(a), identity(b))
  })

  test('Проекция отклоняет лишние, пропущенные и некорректные поля', () => {
    for (const field of preview.fields) {
      const copy = { ...data }
      delete copy[field]
      assert.throws(() => assertTaskPreview(copy), /invalid_task_preview/)
    }
    for (const field of ['description', 'comments', 'attachments', 'qa', 'installation_id', 'custom']) {
      assert.throws(() => assertTaskPreview({ ...data, [field]: 'private' }), /^Error: invalid_task_preview$/)
    }
    for (const change of [
      { project_id: null }, { task_id: 7 }, { project_key: 'tide' }, { task_key: 'TIDE-01' },
      { task_key: 'OTHER-142' }, { title: [] }, { status: 'unknown' }, { revision: 0 }, { revision: 1.5 },
    ]) assert.throws(() => assertTaskPreview({ ...data, ...change }), /invalid_task_preview/)
    assert.throws(() => assertPreviewResponse({ ...a.response, error: 'private' }), /invalid_preview_response/)
  })

  test('M01 · изменение текущей страницы не даёт прочитать старую версию', () => {
    const m01 = contract.sharilla_m01
    const { id, title, revision } = m01.current
    assert.deepEqual(m01.list.pages, [{ id, title, revision }])
    assert.equal(m01.after_edit.id, id)
    assert.notEqual(m01.after_edit.revision, revision)
    assert.equal(m01.historical_read, false)
    assert.deepEqual(Object.keys(m01.reads).sort(), ['current', 'list'])
  })

  test('Ошибки не выдают данные закрытого объекта', () => {
    for (const { input, result } of contract.failures) {
      if (input.response) {
        assert.throws(() => assertPreviewResponse(input.response), { message: result })
      } else if (input.timeout) {
        assert.equal(result, 'timeout')
      } else {
        assert([401, 403, 404].includes(input.http))
        assert.equal(result, 'unavailable')
      }
    }
  })
}
