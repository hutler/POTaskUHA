function projectLabel(p: Project) {
  return p.name + (p.demo ? ' · Демо' : '') + (p.archived ? ' · Архив' : '')
}

function demoBanner() {
  return `<section class="demo-banner" aria-label="Демонстрация Tide">
    <div><strong>Демо Tide</strong><span>Учебные задачи, история QA и пример предложения агента.</span></div>
    <a href="#/">К проектам</a>
  </section>`
}

function demoTaskNotice(t: Task) {
  if (!project?.demo) return ''
  const note = t.labels?.includes('demo-qa') ? 'Учебная история QA'
    : t.labels?.includes('demo-agent') ? 'Пример предложения без запуска агента'
    : 'Учебный проект'
  return `<p class="demo-notice">Демо Tide · ${note}</p>`
}

function projectChoices() {
  const links = projects.map(p =>
    `<a href="#/${enc(p.key)}"><b>${x(p.key)}</b> ${x(projectLabel(p))}</a>`).join('')
  return `<div class="empty"><h2>Выберите проект</h2>
    ${links ? `<div class="project-choices">${links}</div>` : ''}
    ${me!.admin ? '<button data-action="project" class="primary">Создать проект</button>'
      : links ? '' : '<p>Если проекта ещё нет, попросите владельца добавить вас в команду.</p>'}
  </div>`
}
