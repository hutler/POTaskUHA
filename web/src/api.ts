interface User {
  username: string
  user_id: string
  admin: boolean
}
interface Project {
  demo?: boolean
  id: string
  key: string
  name: string
  archived: boolean
  revision: number
  role: Role
  knowledge?: { origin: string; peer_id: string; space_id: string }
}
interface Team {
  id: string
  name: string
}
interface Member {
  user_id: string
  username: string
  role: Role
  team_id?: string
}
interface Summary {
  id: string
  key: string
  title: string
  status: Status
}
interface Task extends Summary {
  revision: number
  type: TaskType
  priority: Priority
  archived: boolean
  blocked: boolean
  sprint_id?: string
  build_label?: string
  preview_id?: string
  rank?: number
  description?: string
  assignee_id?: string
  team_id?: string
  discipline?: string
  labels?: string[]
  start_date?: string | null
  due_date?: string | null
  old_keys?: string[]
  blocked_by_ids?: string[]
  estimate?: number
  version?: string
  parent_id?: string
  block_reason?: string
  platform?: string
  steps?: string
  expected?: string
  actual?: string
  qa_required?: boolean
  qa_profile?: QAProfile
}
interface Remark {
  id: string
  body: string
  username: string
  created_at: string
  revision: number
}
interface TaskView extends Task {
  comments: Remark[]
  children: Summary[]
  links: { id: string; kind: keyof typeof linkNames; target_id: string; target_key: string }[]
  attachments: { id: string; name: string; size: number; mime: string; preview: boolean }[]
}
interface Activity {
  action: string
  username: string
  created_at: string
  details: unknown
}

const statuses = { todo: 'К работе', in_progress: 'В работе', in_review: 'На проверке', done: 'Готово' }
const types = { task: 'Задача', story: 'История', bug: 'Баг', epic: 'Эпик', subtask: 'Подзадача' }
const priorities = { low: 'Низкий', medium: 'Средний', high: 'Высокий' }
const roles = {
  member: 'Участник',
  viewer: 'Наблюдатель',
  qa: 'Проверяющий QA',
  planner: 'Планировщик',
  owner: 'Владелец',
}
const linkNames = {
  related: 'Связано',
  blocks: 'Блокирует',
  blocked_by: 'Зависит от',
  duplicate: 'Дубликат',
  duplicated_by: 'Имеет дубликат',
}
type Role = keyof typeof roles
type Status = keyof typeof statuses
type TaskType = keyof typeof types
type Priority = keyof typeof priorities
const apiRoot = '/api/v1'

const messages: Record<string, string> = {
  unauthenticated: 'Не удалось войти. Проверьте имя, пароль и код активации.',
  forbidden: 'У вас нет прав на это действие.',
  not_found: 'Запись не найдена или недоступна.',
  revision_conflict: 'Данные изменились. Сверьте изменения с новой версией.',
  invalid_transition: 'Этот переход недоступен. Проверьте статус, блокировки и подзадачи.',
  dependency_cycle: 'Связь создаст цикл. Выберите другую задачу.',
  qa_required: 'Для завершения нужна проверка QA.',
  busy: 'Сервер занят. Повторите запрос позже.',
  payload_too_large: 'Размер файла или текста превышает ограничение.',
  import_changed:
    'Файл или настройки отличаются от проверенных. Выберите исходный файл или начните новую проверку.',
  import_stale: 'После проверки карточка изменилась. Перепроверьте файл перед переносом.',
  blocked: 'Сначала снимите блокировки.',
  archived: 'Архив доступен только для чтения.',
  last_owner: 'Передайте права владельца другому участнику.',
  already_exists: 'Такая запись уже существует.',
}
class RequestError extends Error {
  constructor(
    public status: number,
    public code: string,
    msg: string,
  ) {
    super(messages[code] || msg || code)
  }
}
async function request<T>(path: string, method = 'GET', body?: unknown, revision?: number, signal?: AbortSignal, idempotencyKey?: string): Promise<T> {
  const headers: Record<string, string> = {}
  if (method !== 'GET') {
    headers['X-Potask'] = '1'
    if (!path.startsWith('/auth/')) headers['Idempotency-Key'] = idempotencyKey ?? crypto.randomUUID()
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    if (revision !== undefined) headers['If-Match'] = '"' + revision + '"'
  }
  const options = { method, headers, signal, cache: 'no-store' as const, body: JSON.stringify(body) }
  // Only retry a lost response when the operation has a stable replay key.
  let response: Response
  try {
    response = await fetch(apiRoot + path, options)
  } catch (e) {
    // Callers providing their own key reconcile with the server before resubmitting.
    if (signal?.aborted || idempotencyKey !== undefined || !headers['Idempotency-Key']) throw e
    response = await fetch(apiRoot + path, options)
  }
  const envelope = await response.json()
  if (!response.ok || envelope.error) {
    const err = envelope.error || {}
    throw new RequestError(response.status, err.code || 'error', err.message)
  }
  return envelope.data as T
}
async function items<T>(path: string) {
  return (await request<{ items: T[] }>(path)).items
}
const send = <T>(path: string, body: unknown, revision?: number, idempotencyKey?: string) =>
  request<T>(path, 'POST', body, revision, undefined, idempotencyKey)
const patch = <T>(path: string, body: unknown, revision: number) => request<T>(path, 'PATCH', body, revision)
const removeItem = (path: string) => request(path, 'DELETE')
