// The executable creates the schema. Populate only its private temporary copy,
// before serving requests. All measured operations go through HTTPS.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

export const sha256 = (value) => createHash('sha256').update(value).digest('hex')
export function identity(seed, family, i) {
  const h = sha256(seed + '/' + family + '/' + i)
  return (
    h.slice(0, 8) +
    '-' +
    h.slice(8, 12) +
    '-4' +
    h.slice(13, 16) +
    '-8' +
    h.slice(17, 20) +
    '-' +
    h.slice(20, 32)
  )
}
export function random(seed) {
  let state = seed
  return (limit) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor((state / 0x100000000) * limit)
  }
}
export const sector = (i) => 'Сектор-' + String(i % 200).padStart(3, '0')
export function generate(file, profile) {
  const { seed, tasks, active, sessions } = profile
  const db = new DatabaseSync(file)
  const uid = (type, n = 0) => identity(seed, type, n)
  const project = uid('project'),
    team = uid('team'),
    sprint = uid('sprint')
  const rand = random(seed)
  const users = [],
    cards = []
  const created = '2025-01-02T12:00:00.000Z'
  const fingerprint = createHash('sha256')
  try {
    db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE')
    assert.equal(db.prepare('SELECT count(*) n FROM users').get().n, 0)
    db.exec('DELETE FROM invitations')
    db.prepare("INSERT INTO projects(id,key,name,next_num) VALUES(?,'LOAD','Tide',?)").run(project, tasks + 1)
    db.prepare("INSERT INTO teams(id,project,name) VALUES(?,?,'Мир')").run(team, project)
    db.prepare("INSERT INTO sprints(id,project,team,name,status) VALUES(?,?,?,'Маяк','active')").run(
      sprint,
      project,
      team,
    )
    const user = db.prepare('INSERT INTO users(id,username,lookup,admin) VALUES(?,?,?,?)')
    const member = db.prepare('INSERT INTO members(project,user_id,role,team_id) VALUES(?,?,?,?)')
    const invite = db.prepare(
      'INSERT INTO invitations(digest,user_id,project,expires) VALUES(?,?,?,unixepoch()+3600)',
    )
    for (let i = 0; i < sessions; i++) {
      const id = uid('user', i),
        username = 'playtester' + i,
        code = randomUUID()
      user.run(id, username, username, Number(i === 0))
      member.run(project, id, i === 0 ? 'owner' : 'member', team)
      invite.run(sha256(code), id, project)
      users.push({ id, username, code })
    }
    const task = db.prepare(
      'INSERT INTO tasks(id,project,key,number,kind,status,revision,archived,fields) VALUES(?,?,?,?,?,?,1,0,?)',
    )
    const plan = db.prepare(
      'INSERT INTO task_plan(seq,project,task,rank,sprint,title,description) VALUES(?,?,?,?,?,?,?)',
    )
    const fts = db.prepare('INSERT INTO plan_fts(rowid,key,title,description) VALUES(?,?,?,?)')
    const comment = db.prepare(
      'INSERT INTO comments(id,project,task,author,body,created_at,revision) VALUES(?,?,?,?,?,?,1)',
    )
    const audit = db.prepare(
      'INSERT INTO audit(actor,project,task,action,request_id,created_at,details) VALUES(?,?,?,?,?,?,?)',
    )
    for (let i = 1; i <= tasks; i++) {
      const id = uid('task', i),
        key = 'LOAD-' + i,
        kind = ['task', 'story', 'bug'][rand(3)]
      const status = rand(2) ? 'todo' : 'in_progress'
      const topic = ['Свет', 'Звук', 'Рельеф', 'Персонажи', 'Меню', 'Сохранение'][rand(6)]
      const title = topic + ' · ' + sector(i) + ' · сцена ' + i
      const description = 'Проверить переход к маяку и загрузку острова после сохранения в сцене ' + i + '.'
      const fields = {
        title,
        description,
        priority: ['low', 'medium', 'high'][rand(3)],
        team_id: team,
        assignee_id: users[rand(sessions)].id,
        discipline: topic,
      }
      const payload = JSON.stringify(fields)
      task.run(id, project, key, i, kind, status, payload)
      plan.run(
        i,
        project,
        id,
        i * 1048576,
        i <= active ? sprint : null,
        title.toLowerCase(),
        description.toLowerCase(),
      )
      fts.run(i, key.toLowerCase(), title.toLowerCase(), description.toLowerCase())
      audit.run(
        fields.assignee_id,
        project,
        id,
        'task.create',
        uid('create', i),
        created,
        JSON.stringify({ after: { id, key, status, type: kind, revision: 1, ...fields } }),
      )
      fingerprint.update(id + kind + status + payload)
      cards.push({ id, status })
      for (const j of [2 * i - 1, 2 * i]) {
        const cid = uid('comment', j),
          actor = users[rand(sessions)],
          body = 'Результат проверки сцены ' + i + ' · проход ' + j
        comment.run(cid, project, id, actor.id, body, created)
        audit.run(
          actor.id,
          project,
          id,
          'comment.add',
          uid('reply', j),
          created,
          JSON.stringify({ after: { id: cid, body, username: actor.username, revision: 1 } }),
        )
        fingerprint.update(cid + actor.id + body)
      }
    }
    db.exec('COMMIT')
    const counts = {}
    for (const name of ['tasks', 'task_plan', 'plan_fts', 'comments', 'audit', 'members', 'invitations']) {
      counts[name] = db.prepare('SELECT count(*) n FROM ' + name).get().n
    }
    counts.active = db
      .prepare("SELECT count(*) n FROM task_plan p JOIN sprints s ON p.sprint=s.id WHERE s.status='active'")
      .get().n
    assert.deepEqual(counts, {
      tasks,
      task_plan: tasks,
      plan_fts: tasks,
      comments: tasks * 2,
      audit: tasks * 3,
      members: sessions,
      invitations: sessions,
      active,
    })
    assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined)
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok')
    assert.equal(
      db
        .prepare('SELECT count(*) n FROM plan_fts WHERE plan_fts MATCH ?')
        .get('"' + sector(1).toLowerCase() + '"').n,
      Math.floor(tasks / 200),
    )
    const settings = {
      serverSynchronous: 'FULL',
      serverBusyTimeoutMs: 5000,
      settingsSource: 'potask-store connect, source defaults',
    }
    for (const name of ['user_version', 'journal_mode', 'page_size'])
      settings[name] = db.prepare('PRAGMA ' + name).get()[name]
    return {
      project,
      sprint,
      users,
      cards,
      stats: { counts, sha256: fingerprint.digest('hex'), sqlite: settings },
    }
  } finally {
    db.close()
  }
}
