;(() => {
  const $ = (s) => document.querySelector(s)
  const panel = $('#panel'),
    nav = $('#nav'),
    content = $('#content')
  const escapeText = (v) =>
    String(v).replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    )
  const paths = {
    board: 'M3 4h18v16H3z M9 4v16 M15 4v16',
    list: 'M8 6h13M8 12h13M8 18h13 M3 6h.5M3 12h.5M3 18h.5',
    inbox: 'M3 14l3-10h12l3 10v6H3z M3 14h5l2 3h4l2-3h5',
    user: 'M4 21v-2a6 6 0 016-6h4a6 6 0 016 6v2 M16 6a4 4 0 11-8 0 4 4 0 018 0',
    flag: 'M5 21V4q4-3 8 0t8 0v10q-4 3-8 0t-8 0',
    bug: 'M6 11a6 6 0 0112 0v5a6 6 0 01-12 0z M6 13H2m20 0h-4 M3 6l3 3m15-3-3 3M7 3l2 3m8-3-2 3M6 17l-3 3m15-3 3 3M12 14v7M6 10h12',
    task: 'M4 4h16v16H4z M8 12l3 3 5-6',
    story: 'M6 3h12v18l-6-4-6 4z',
    build: 'M12 2l9 5v10l-9 5-9-5V7z M3 7l9 5 9-5 M12 12v10',
    search: 'M18 10a8 8 0 11-16 0 8 8 0 0116 0M16 16l6 6',
    plus: 'M12 5v14M5 12h14',
    close: 'M5 5l14 14M19 5L5 19',
    ai: 'M10 3q0 9 9 10-9 1-9 10-1-9-9-10 8-1 9-10z M19 1v6m-3-3h6',
    reset: 'M4 10a8.5 8.5 0 11.6 6 M4 4v6h6',
    menu: 'M3 5h18M3 12h18M3 19h18',
    stop: 'M21 12a9 9 0 11-18 0 9 9 0 0118 0M6 6l12 12',
    check: 'M4 12l6 6L20 6',
    branch:
      'M6 3v12M8 18a2.5 2.5 0 11-5 0 2.5 2.5 0 015 0M18 8q0 8-10 9M21 5a2.5 2.5 0 11-5 0 2.5 2.5 0 015 0',
    urgent: 'M6 12l6-6 6 6 M6 18l6-6 6 6',
    normal: 'M6 10h12M6 15h12',
    low: 'M6 10l6 6 6-6',
    crash: 'M2 12h5l3-9 4 18 3-9h5',
    time: 'M12 2a10 10 0 100 20 10 10 0 000-20M12 6v6l4 2',
  }
  function icon(name, size = 17, color = 'currentColor') {
    return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" stroke="${color}" stroke-width="1.85" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[name]}"/></svg>`
  }
  const people = ['Антон Ким', 'Лена Волкова', 'Илья Миронов', 'Оля Громова', 'Вера Лис', 'Макс Орлов']
  const faces = people.map((_, i) => portrait(i))
  const face = (i, size = 25) =>
    `<img class="avatar" style="width:${size}px;height:${size}px" alt="${people[i]}" title="${people[i]}" src="${faces[i]}">`
  const types = ['Задача', 'Баг', 'История']
  const disciplines = ['Геймплей', 'Арт', 'Звук', 'Интерфейс', 'Движок', 'Дизайн']
  const tagColors = [
    ['#e3effe', '#3166a6'],
    ['#eee8fd', '#7850aa'],
    ['#ffefd9', '#955b1e'],
    ['#fbe5ee', '#a04770'],
    ['#e6eaf0', '#536583'],
    ['#def4ef', '#287566'],
  ]
  const states = ['К работе', 'В работе', 'На проверке', 'Готово', 'Бэклог']
  const priority = ['Высокий', 'Средний', 'Низкий']
  const screens = ['Доска', 'Бэклог', 'Мои задачи', 'Разбор падений', 'Блокировки', 'Проверка QA']
  const sample = [
    [
      147,
      'Настроить отдачу сигнального пистолета',
      0,
      0,
      0,
      2,
      1,
      'Сделать короткий толчок камеры. Сверить ощущения на геймпаде и мыши.',
    ],
    [
      151,
      'Записать скрип причала в шторм',
      0,
      0,
      2,
      5,
      2,
      'Нужны три варианта без слышимых повторов на петле.',
    ],
    [
      149,
      'Исправить масштаб карты на Steam Deck',
      0,
      1,
      3,
      4,
      1,
      'При масштабе интерфейса 125% кнопки выходят за границу карты.',
    ],
    [
      138,
      'Собрать освещение у старого маяка',
      1,
      2,
      1,
      1,
      0,
      'Задать цветовой ориентир с моря. Проверить силуэт с дальнего берега и читаемость входа в сумерках.',
    ],
    [
      145,
      'Синхронизировать волны в кооперативе',
      1,
      0,
      4,
      0,
      0,
      'Проверить расхождение положения лодки при задержке 120 мс.',
      'Ждём сетевой стенд',
    ],
    [148, 'Озвучить запуск генератора', 1, 0, 2, 5, 1, 'Синхронизировать звук с анимацией рычага.'],
    [
      142,
      'Вылет при загрузке маяка из сохранения',
      2,
      1,
      4,
      0,
      0,
      'Загрузить сохранение у входа в маяк, подняться по лестнице и дождаться автосохранения. Игра закрывается при повторной загрузке.\n\nКритерий приёмки — три загрузки подряд без вылета на Win64.',
    ],
    [
      140,
      'Показать запас кислорода под водой',
      2,
      2,
      3,
      4,
      1,
      'Под водой отображается запас кислорода. На поверхности индикатор исчезает.',
    ],
    [143, 'Убрать рывок камеры у лодки', 2, 1, 0, 2, 1, 'Проверить посадку с обоих бортов на волне.'],
    [
      131,
      'Проложить маршрут от бухты к маяку',
      3,
      2,
      5,
      3,
      1,
      'Игрок видит маяк и может пройти к нему от лодки.',
    ],
    [129, 'Починить коллизию на лестнице', 3, 1, 0, 2, 1, 'Пройти лестницу в обе стороны без прыжка.'],
    [134, 'Добавить шум прибоя у скал', 3, 0, 2, 5, 2, 'Звук плавно меняется при приближении к скалам.'],
    [154, 'Сделать туман над проливом', 4, 0, 1, 1, 2, 'Исследовать два варианта плотности.'],
    [
      155,
      'Проверить сохранения на слабых ПК',
      4,
      0,
      4,
      0,
      1,
      'Замерить длительность загрузки на минимальной конфигурации.',
    ],
    [158, 'Показать направление ветра на компасе', 4, 2, 3, 4, 1, 'Сверить с направлением паруса.'],
  ]
  const storageKey = 'potaskuha.tide.demo.1'
  function initial() {
    return {
      tasks: sample.map(([id, title, status, type, area, who, level, desc, block]) => ({
        id,
        title,
        status,
        type,
        area,
        who,
        level,
        desc,
        block,
        history: [],
      })),
      link: null,
    }
  }
  let data = initial()
  try {
    data = JSON.parse(localStorage.getItem(storageKey)) || data
  } catch {}
  let page = 0,
    member = -1,
    area = -1,
    bugs = false,
    list = false,
    timer,
    dragId
  function say(msg) {
    clearTimeout(timer)
    $('#toast').textContent = msg
    timer = setTimeout(() => ($('#toast').textContent = ''), 2900)
  }
  function save() {
    try {
      localStorage.setItem(storageKey, JSON.stringify(data))
    } catch {
      say('Изменения доступны до перезагрузки страницы')
    }
    render()
  }
  const task = (id) => data.tasks.find((t) => t.id === Number(id))
  const options = (items, selected) =>
    items.map((s, i) => `<option value="${i}" ${i == selected ? 'selected' : ''}>${s}</option>`).join('')
  const key = (t) =>
    `<span class="key" title="${types[t.type]}">${icon(['task', 'bug', 'story'][t.type], 16, ['#3d80dc', '#e04e57', '#289b78'][t.type])}TIDE-${t.id}</span>`
  const tag = (t) =>
    `<span class="badge" style="background:${tagColors[t.area][0]};color:${tagColors[t.area][1]}">${disciplines[t.area]}</span>`
  const level = (t) =>
    `<span class="end" title="Приоритет · ${priority[t.level]}">${icon(['urgent', 'normal', 'low'][t.level], 17, ['#df573d', '#d29335', '#6c93b4'][t.level])}</span>`
  function dot(i) {
    return `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" fill="${i === 3 ? '#3aa07c' : 'none'}" stroke="${['#959eaf', '#527fe0', '#d49937', '#3aa07c', '#959eaf'][i]}" stroke-width="2"/>${['', '<path fill="#527fe0" d="M8 4a4 4 0 010 8z"/>', '<circle cx="8" cy="8" r="3" fill="#d49937"/>', '<path d="M4.6 8l2.4 2.4 4.5-5" fill="none" stroke="white" stroke-width="1.5"/>', ''][i]}</svg>`
  }
  function card(t) {
    const info = t.block
      ? ['stop', escapeText(t.block), 'risk']
      : t.id === 142
        ? ['build', 'QA #842 · Win64', 'good']
        : t.id === 138
          ? ['branch', 'Lode · shelf 76 v2', '']
          : data.link === t.id
            ? ['crash', 'Shnir · 4 повтора', 'risk']
            : null
    return `<button class="card" data-id="${t.id}" draggable="true">
 <span class="row">${key(t)}${level(t)}</span>
 ${t.id === 138 ? '<canvas width="240" height="96" aria-label="Концепт маяка"></canvas>' : ''}
 <h3>${escapeText(t.title)}</h3>
 ${info ? `<span class="info ${info[2]}">${icon(info[0], 15)}${info[1]}</span>` : ''}
 <span class="foot">${tag(t)}${t.id === 142 ? '<span class="key" title="12 падений в Shnir">' + icon('crash', 16, '#de6262') + '12</span>' : ''}<span class="end">${face(t.who)}</span></span></button>`
  }
  function rows(items) {
    return (
      '<div class="list">' +
      (items
        .map(
          (t) =>
            `<button class="line" data-id="${t.id}">${key(t)}<strong>${escapeText(t.title)}</strong><span class="end"></span>${tag(t)}<span class="muted">${states[t.status]}</span>${face(t.who)}</button>`,
        )
        .join('') || '<p class="empty">Задач нет</p>') +
      '</div>'
    )
  }
  function clearFilters() {
    member = area = -1
    bugs = false
    $('#query').value = ''
  }
  function go(n) {
    clearFilters()
    page = n
    $('#rail').classList.remove('open')
    render()
    window.scrollTo(0, 0)
  }
  function render() {
    const all = data.tasks,
      sprint = all.filter((t) => t.status !== 4),
      done = sprint.filter((t) => t.status === 3).length
    const blocked = all.filter((t) => t.block),
      review = all.filter((t) => t.status === 2)
    const counts = [null, null, null, data.link ? 0 : 1, blocked.length, review.length]
    $('#page').textContent = screens[page]
    nav.innerHTML = screens
      .map(
        (s, i) =>
          (i === 0 ? '<small>ПРОЕКТ</small>' : i === 4 ? '<small>ФИЛЬТРЫ</small>' : '') +
          `<button data-nav="${i}" class="${i === page ? 'on' : ''}">${icon(['board', 'list', 'user', 'inbox', 'stop', 'check'][i], 18)}${s}${counts[i] ? '<span class="num">' + counts[i] + '</span>' : ''}</button>`,
      )
      .join('')
    const sub = [
      'Версия 0.8  ·  7–20 декабря  ·  Задач в спринте — ' + sprint.length,
      'Планирование спринта',
      'Антон Ким · все мои задачи',
      'Shnir · группы падений проекта Tide',
      'Задачи, которым нужна помощь',
      'Задачи со статусом «На проверке»',
    ]
    $('#heading').innerHTML =
      `<div class="headingline"><div><h1>${page ? screens[page] : 'Спринт 14'}</h1><p>${sub[page]}</p></div>${
        !page
          ? `<div class="stats">Готово ${done} из ${sprint.length}<div class="progress">${sprint
              .slice(0, 24)
              .map(
                (_, i) =>
                  '<i class="' +
                  (i < Math.round((done / Math.max(1, sprint.length)) * Math.min(24, sprint.length))
                    ? 'hit'
                    : '') +
                  '"></i>',
              )
              .join('')}</div></div>`
          : ''
      }</div>`
    const q = $('#query').value.trim().toLowerCase()
    if (page === 3) {
      $('#toolbar').innerHTML = ''
      content.innerHTML =
        '<div class="list">' +
        [
          { id: 142, label: '12 падений · #836', title: 'SaveReader · Загрузка маяка' },
          { id: data.link, label: '4 падения · #842', title: 'MapWidget · Открытие карты' },
        ]
          .filter((g) => (g.title + g.label + ' TIDE-' + g.id).toLowerCase().includes(q))
          .map(
            (g) =>
              `<button class="line" ${g.id ? 'data-id="' + g.id + '"' : 'data-intake'}>${icon('crash', 20, '#db6862')}<strong>${g.title}</strong><span class="muted">${g.label}</span><span class="end"></span>${g.id ? key(task(g.id)) : 'Разобрать →'}</button>`,
          )
          .join('') +
        '</div>'
      if (!content.querySelector('button')) content.innerHTML = '<p class="empty">Нет совпадений</p>'
      return
    }
    const filtered = all.filter(
      (t) =>
        [t.status !== 4, true, t.who === 0, false, !!t.block, t.status === 2][page] &&
        (member < 0 || t.who === member) &&
        (area < 0 || t.area === area) &&
        (!bugs || t.type === 1) &&
        ('TIDE-' + t.id + ' ' + t.title + ' ' + t.desc + ' ' + people[t.who] + ' ' + disciplines[t.area])
          .toLowerCase()
          .includes(q),
    )
    $('#toolbar').innerHTML =
      (page !== 2
        ? '<div class="stack">' +
          people
            .map(
              (s, i) =>
                `<button title="${s}" data-member="${i}" class="${member === i ? 'selected' : ''}">${face(i, 29)}</button>`,
            )
            .join('') +
          '</div>'
        : '') +
      `<select id="areas" aria-label="Дисциплина"><option value="-1">Все дисциплины</option>${options(disciplines, area)}</select>
 <button class="chip ${bugs ? 'active' : ''}" id="bugs">${icon('bug', 15)}Баги</button>
 ${member !== -1 || area !== -1 || bugs || q ? '<button id="clear" class="chip">Сбросить</button>' : ''}
 ${page ? '' : `<div class="seg"><button id="cards" class="${list ? '' : 'on'}" title="Доска">${icon('board', 15)}Доска</button><button id="rows" class="${list ? 'on' : ''}" title="Список">${icon('list', 15)}Список</button></div>`}`
    if (page === 1) {
      content.innerHTML =
        '<h2>Спринт 14</h2>' +
        rows(filtered.filter((t) => t.status !== 4)) +
        '<h2>Бэклог</h2>' +
        rows(filtered.filter((t) => t.status === 4))
    } else if (!filtered.length) {
      content.innerHTML = '<p class="empty">Нет подходящих задач</p>'
    } else if (page || list) {
      content.innerHTML = rows(filtered)
    } else {
      content.innerHTML =
        '<div class="board">' +
        states
          .slice(0, 4)
          .map((s, i) => {
            const tasks = filtered.filter((t) => t.status === i)
            return `<div class="column" data-state="${i}"><div class="colhead">${dot(i)}${s}<span class="num">${tasks.length}</span><button aria-label="Добавить в ${s}" data-add="${i}">${icon('plus')}</button></div>${tasks.map(card).join('')}<button class="add" data-add="${i}">${icon('plus', 15)}Добавить задачу</button></div>`
          })
          .join('') +
        '</div>'
      if ($('.card canvas')) drawCoast($('.card canvas'), false)
    }
  }

  function showPanel(html, wide = false) {
    panel.className = wide ? 'drawer' : ''
    panel.innerHTML = html
    panel.showModal()
    panel.scrollTop = 0
  }
  function top(title) {
    return `<div class="detailTop">${title}<button class="end" aria-label="Закрыть" data-close>${icon('close', 20)}</button></div>`
  }
  function move(t, n) {
    if (n === t.status) return
    t.history.push('Статус · ' + states[t.status] + ' → ' + states[n])
    t.status = n
    save()
  }
  const pendingComments = new Map()
  function issue(t) {
    const proof =
      t.id === 142
        ? [
            ['crash', 'Shnir', '12 падений · группа S-31 · Win64 · сборка #836'],
            ['branch', 'Git', 'tide/client · 2ac9e18 · исправление загрузки'],
            ['branch', 'Lode', 'game / main · r1841 · контент маяка'],
            ['build', 'Smelter', 'QA #842 · попытка 2 · пакет 6c10…a28d'],
          ]
        : t.id === 138
          ? [['branch', 'Lode', 'game / main · shelf 76 v2 · LP_Lighthouse']]
          : []
    if (data.link === t.id) proof.push(['crash', 'Shnir', '4 падения · группа S-52 · MapWidget · #842'])
    const draft =
      t.id === 142
        ? 'Проверить QA #842 (Win64, попытка 2). Трижды загрузить сохранение у маяка. После каждой загрузки подняться по лестнице и дождаться автосохранения. Приложить результат и сверить новые события группы S-31.'
        : t.block
          ? 'Уточнить срок устранения блокировки «' +
            t.block +
            '». Затем проверить результат по описанию задачи.'
          : 'Проверить задачу «' +
            t.title +
            '». Записать версию сборки, шаги, ожидаемый и фактический результат.'
    showPanel(
      top(key(t) + tag(t)) +
        `<h2>${escapeText(t.title)}</h2>
 <div class="fields">
 <label>Статус<select id="status">${options(states, t.status)}</select></label>
 <label>Ответственный<select id="owner">${options(people, t.who)}</select></label></div>
 ${t.block ? `<div class="info risk">${icon('stop')}${escapeText(t.block)}<button class="end" id="unblock">Снять блокировку</button></div>` : ''}
 <p>${escapeText(t.desc || 'Описание не добавлено')}</p>
 ${proof.length ? '<h3>Связи</h3>' + proof.map(([i, title, v]) => `<div class="crate">${icon(i, 16, '#74829b')}<b>${title}</b><span>${v}</span></div>`).join('') : ''}
 <div class="ai"><div class="row">${icon('ai', 19)}<b>ИИ-агент · демо</b>${t.draft ? 'Черновик принят' : '<button id="propose">Подготовить проверку</button>'}</div><div id="proposal"></div></div>
 ${t.id === 142 && t.status === 2 ? `<div class="row"><b>QA #842</b><button class="chip" id="failed">Вернуть в работу</button><button class="primary" id="passed">${icon('check')}Проверено</button></div>` : ''}
 <h3>История и комментарии</h3>
 ${t.history.map((s) => '<p>' + escapeText(s) + '</p>').join('')}
 <form id="comment"><textarea name="body" placeholder="Написать комментарий…" aria-label="Комментарий" required maxlength="2000"></textarea><div class="row"><button class="primary end">Добавить</button></div></form>`,
      true,
    )
    $('#comment textarea').value = pendingComments.get(t.id) || ''
    $('#comment textarea').oninput = (e) => pendingComments.set(t.id, e.target.value)
    if ($('#passed')) {
      const verdict = (ok) => {
        t.history.push(
          'Антон Ким · QA #842 · Win64 · попытка 2 · 6c10…a28d\n' +
            (ok ? 'Проверка пройдена' : 'Проверка не пройдена'),
        )
        move(t, ok ? 3 : 1)
        issue(t)
      }
      $('#passed').onclick = () => verdict(true)
      $('#failed').onclick = () => verdict(false)
    }
    $('#status').onchange = (e) => {
      move(t, +e.target.value)
      issue(t)
    }
    $('#owner').onchange = (e) => {
      t.who = +e.target.value
      t.history.push('Ответственный · ' + people[t.who])
      save()
      issue(t)
    }
    if (t.block)
      $('#unblock').onclick = () => {
        t.block = ''
        t.history.push('Блокировка снята')
        save()
        issue(t)
      }
    if (!t.draft)
      $('#propose').onclick = () => {
        $('#proposal').innerHTML =
          `<p>${escapeText(draft)}</p><div class="row"><button id="approve">В комментарий</button><button id="discard">Отклонить</button></div>`
        $('#approve').onclick = () => {
          t.draft = true
          t.history.push('ИИ-агент · одобрил Антон Ким\n' + draft)
          save()
          issue(t)
        }
        $('#discard').onclick = () => {
          $('#proposal').textContent = ''
        }
      }
    $('#comment').onsubmit = (e) => {
      e.preventDefault()
      const msg = e.target.elements.body.value.trim()
      if (msg) {
        pendingComments.delete(t.id)
        t.history.push('Антон Ким · ' + msg)
        save()
        issue(t)
      }
    }
  }
  function create(status = 4, signal = false) {
    showPanel(
      top('<b>Новая задача · Tide</b>') +
        `<form id="new">
 <label>Название<input name="title" required maxlength="160" autofocus value="${signal ? 'Вылет при открытии карты' : ''}"></label>
 <div class="fields">
 <label>Тип<select name="type">${options(types, signal || bugs ? 1 : 0)}</select></label>
 <label>Статус<select name="status">${options(states, status)}</select></label>
 <label>Ответственный<select name="who">${options(people, Math.max(0, member))}</select></label>
 <label>Дисциплина<select name="area">${options(disciplines, signal ? 3 : Math.max(0, area))}</select></label>
 </div>
 <label>Описание<textarea name="desc" maxlength="4000">${signal ? 'Shnir S-52 · MapWidget · четыре события в #842 на Win64.' : ''}</textarea></label>
 <div class="row"><button type="button" class="end" data-close>Отмена</button><button class="primary">Создать</button></div></form>`,
    )
    $('#new').onsubmit = (e) => {
      e.preventDefault()
      const t = Object.fromEntries(new FormData(e.target))
      t.title = t.title.trim()
      if (!t.title) return e.target.elements.title.focus()
      for (const field of ['status', 'area', 'type', 'who']) t[field] = +t[field]
      t.id = Math.max(...data.tasks.map((a) => a.id)) + 1
      t.level = 1
      t.history = ['Антон Ким · задача создана']
      if (signal) data.link = t.id
      data.tasks.unshift(t)
      panel.close()
      go(t.status === 4 ? 1 : 0)
      save()
      issue(t)
    }
  }
  function intake() {
    showPanel(
      top('<b>Shnir · S-52</b>') +
        `<h2>Вылет при открытии карты</h2>
 <p>MapWidget · Win64 · 4 падения в сборке #842</p>
 <div class="ai"><b>${icon('ai')} ИИ-агент · демо</b><p>В TIDE-149 тоже упоминается карта. Там описана проблема масштаба на Steam Deck. Связь с вылетом на Win64 пока не подтверждена.</p></div>
 <label>Привязать к задаче<select id="existing">${data.tasks.map((t) => `<option value="${t.id}" ${t.id === 149 ? 'selected' : ''}>TIDE-${t.id} · ${escapeText(t.title)}</option>`).join('')}</select></label>
 <div class="row" style="margin-top:20px"><button id="attach" class="chip">Привязать</button><button class="primary end" id="convert">Создать баг</button></div>`,
    )
    $('#attach').onclick = () => {
      const t = task($('#existing').value)
      data.link = t.id
      t.history.push('Shnir · привязана группа S-52 · 4 падения в #842')
      save()
      issue(t)
    }
    $('#convert').onclick = () => create(4, true)
  }
  $('#menu').innerHTML = icon('menu', 21)
  $('#create').insertAdjacentHTML('afterbegin', icon('plus', 18))
  $('#lookup').insertAdjacentHTML('afterbegin', icon('search'))
  $('#restart').insertAdjacentHTML('afterbegin', icon('reset'))
  $('#profile').innerHTML = face(0, 33) + '<div>Антон Ким<span>Разработчик · Демо</span></div>'
  $('#create').onclick = () => create(page === 0 ? 0 : 4)
  $('#query').oninput = render
  $('#menu').onclick = () => $('#rail').classList.add('open')
  $('#restart').onclick = () => {
    showPanel(
      top('<b>Сбросить демо?</b>') +
        '<p>Созданные в этом браузере задачи и комментарии демо будут удалены.</p><div class="row"><button class="end" data-close>Отмена</button><button class="primary" id="confirm">Сбросить</button></div>',
    )
    $('#confirm').onclick = () => {
      panel.close()
      pendingComments.clear()
      data = initial()
      list = false
      go(0)
      save()
    }
  }
  document.addEventListener('click', (e) => {
    const b = e.target.closest('button')
    if (!e.target.closest('aside,#menu')) $('#rail').classList.remove('open')
    if (!b) return
    const d = b.dataset
    if ('close' in d) return panel.close()
    if ('nav' in d) return go(+d.nav)
    if ('id' in d) return issue(task(d.id))
    if ('add' in d) return create(+d.add)
    if ('intake' in d) return intake()
    if ('member' in d) member = member === +d.member ? -1 : +d.member
    else if (b.id === 'bugs') bugs = !bugs
    else if (b.id === 'clear') clearFilters()
    else if (['cards', 'rows'].includes(b.id)) list = b.id === 'rows'
    else return
    render()
  })
  document.addEventListener('change', (e) => {
    if (e.target.id === 'areas') {
      area = +e.target.value
      render()
    }
  })
  document.addEventListener('keydown', (e) => {
    if (panel.open || e.altKey || e.ctrlKey || e.metaKey) return
    if (e.key === 'Escape') {
      $('#rail').classList.remove('open')
      clearFilters()
      render()
      $('#query').blur()
    }
    if (e.target.matches('input,textarea,select')) return
    if (e.key === '/') {
      e.preventDefault()
      $('#query').focus()
    }
    if (e.code === 'KeyC') {
      e.preventDefault()
      create(page === 0 ? 0 : 4)
    }
  })
  panel.addEventListener('click', (e) => {
    if (e.target === panel) {
      const r = panel.getBoundingClientRect()
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)
        panel.close()
    }
  })
  content.ondragstart = (e) => {
    const b = e.target.closest('[data-id]')
    if (!b) return
    dragId = +b.dataset.id
    e.dataTransfer.setData('text/plain', 'TIDE-' + dragId)
  }
  function endDrag() {
    document.querySelectorAll('.over').forEach((el) => el.classList.remove('over'))
  }
  content.ondragover = (e) => {
    const col = e.target.closest('.column')
    if (col && dragId) {
      e.preventDefault()
      endDrag()
      col.classList.add('over')
    }
  }
  content.ondrop = (e) => {
    e.preventDefault()
    const col = e.target.closest('.column')
    if (col && dragId) {
      const n = +col.dataset.state
      move(task(dragId), n)
      say('TIDE-' + dragId + ' · ' + states[n])
    }
    dragId = null
    endDrag()
  }
  content.ondragend = () => {
    dragId = null
    endDrag()
  }
  render()
})()
