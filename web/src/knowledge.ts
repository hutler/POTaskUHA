interface KnowledgePair {
  state: 'unpaired' | 'pending' | 'review' | 'active'
  username: string
  peer_id: string
  space_id: string
  generation?: number
  pairing_code?: string
  remote_name?: string
  expires_at?: number
  pair_until?: number
}
interface KnowledgeLink {
  link_id: string
  link_revision: number
  title: string
  mode: 'live' | 'pinned'
  revision: number
  draft?: { assignment_id: string; base_revision: number; status: 'review' }
}
interface KnowledgePage {
  items: KnowledgeLink[]
  next_cursor: string | null
  can_manage: boolean
}

function knowledgeProfile() {
  const rows = projects.filter(p => p.knowledge && !p.archived).map(p =>
    `<task-knowledge data-project="${x(p.id)}"></task-knowledge>`)
  modal('Подключения SHARillA', rows.join(''))
}

// The drawer owns this component. Closing it or switching task invalidates every pending response.
class TaskKnowledge extends HTMLElement {
  private scope = new AbortController()
  private pending?: AbortController
  private expiry = 0
  private task = detail
  private peer!: NonNullable<Project['knowledge']>
  private pairing!: string
  private links = this.task ? taskPath(this.task.id) + '/knowledge' : ''
  private fold!: HTMLDetailsElement
  private body!: HTMLElement
  private returnTo?: { action: 'open' | 'compare' | 'link' | 'unlink'; row: number }

  connectedCallback() {
    if (this.dataset.project) this.task = null
    const target = this.task ? project : projects.find(p => p.id === this.dataset.project)
    if (!target?.knowledge) return
    this.peer = target.knowledge
    this.pairing = '/projects/' + enc(target.id) + '/knowledge/pairing'
    const label = this.task ? 'Документы' : x(target.key) + ' · ' + x(target.name)
    this.innerHTML = `<details><summary>${label}</summary><section aria-live="polite"></section></details>`
    this.fold = one('details', this)
    this.body = one('section', this)
    const options = { signal: this.scope.signal }
    this.fold.addEventListener('toggle', () => this.refresh(), options)
    window.addEventListener('hashchange', () => this.clear(), options)
    window.addEventListener('pagehide', () => this.clear(), options)
    window.addEventListener('focus', () => this.refresh(), options)
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.clear()
      else if (document.hasFocus()) this.refresh()
    }, options)
  }

  disconnectedCallback() {
    this.scope.abort()
    this.clear()
  }

  private clear() {
    this.pending?.abort()
    clearTimeout(this.expiry)
    this.body?.replaceChildren()
  }

  private refresh() {
    if (this.fold.open && !document.hidden) void this.load()
    else this.clear()
  }

  private display(html: string, ttl = 30_000) {
    this.body.innerHTML = html
    clearTimeout(this.expiry)
    this.expiry = window.setTimeout(() => {
      this.clear()
      this.retry('Для проверки доступа обновите список.')
    }, ttl)
  }

  private retry(message: string) {
    this.body.innerHTML = `<div class="row wrap"><span class="grow">${x(message)}</span><button>Обновить</button></div>`
    one('button', this.body).onclick = () => this.refresh()
  }

  private async status(signal: AbortSignal, command?: 'start' | 'confirm' | 'revoke', generation?: number) {
    const pair = await request<KnowledgePair>(
      this.pairing + (command ? '/' + command : ''), command ? 'POST' : 'GET',
      command ? { generation } : undefined, undefined, signal,
    )
    signal.throwIfAborted()
    const url = new URL(this.peer.origin)
    if (pair.peer_id !== this.peer.peer_id || pair.space_id !== this.peer.space_id ||
        pair.username !== me?.username || url.protocol !== 'https:' || url.origin !== this.peer.origin) {
      throw new Error()
    }
    return pair
  }

  private async load(command?: 'start' | 'confirm' | 'revoke', generation?: number, cursor?: string) {
    await this.perform(async (signal) => {
      const pair = await this.status(signal, command, generation)
      if (pair.state !== 'active') return this.showPair(pair)
      const ttl = () => pair.expires_at ? Math.min(30_000, pair.expires_at * 1000 - Date.now()) : 30_000
      if (!this.task) {
        const remaining = ttl()
        if (remaining <= 0) return this.retry('Срок действия подключения истёк.')
        this.display(`<b>${x(pair.username)} · ${x(pair.remote_name)}</b>
          <small>${x(this.peer.origin)} · ${x(pair.space_id)}</small>
          <button class="plain" data-revoke>Отключить</button>`, remaining)
        this.bindRevoke(pair)
        return
      }
      const page = await request<KnowledgePage>(this.links + (cursor ? '?cursor=' + enc(cursor) : ''),
        'GET', undefined, undefined, signal)
      signal.throwIfAborted()
      const remaining = ttl()
      if (remaining <= 0) return this.retry('Срок действия подключения истёк.')
      this.showLinks(pair, page, remaining, cursor)
    })
  }

  private async perform(work: (signal: AbortSignal) => Promise<void>) {
    if (!this.isConnected || !this.fold.open) return
    if (this.body.contains(document.activeElement)) one('summary', this).focus({ preventScroll: true })
    this.clear()
    this.body.textContent = 'Проверяем доступ…'
    this.pending = new AbortController()
    const { signal } = this.pending
    try {
      await work(signal)
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof RequestError) {
        if (error.status === 401) return showAuth(false, 'Сеанс завершён. Войдите снова.')
        if (error.status === 412) {
          this.body.innerHTML = 'Версия задачи изменилась. <button data-action="refresh">Обновить карточку</button>'
          return
        }
        if (error.status === 409) return this.retry('Версия изменилась.')
        if ([403, 404].includes(error.status)) {
          const pair = await this.status(signal).catch(() => null)
          if (signal.aborted) return
          if (pair && pair.state !== 'active') return this.showPair(pair)
          return this.retry('Объект недоступен.')
        }
      }
      this.retry('База знаний недоступна')
    }
  }

  private showPair(pair: KnowledgePair) {
    const { state, generation, pairing_code, remote_name } = pair
    const expires_at = pair.pair_until ?? pair.expires_at
    const ttl = expires_at ? expires_at * 1000 - Date.now() : 30_000
    if (ttl <= 0) return this.retry('Срок подтверждения истёк.')
    const scope = `<small>${x(this.peer.origin)} · ${x(pair.space_id)} · ${x(pair.username)}</small>`
    if (state === 'unpaired') {
      this.display(`<b>Подключите SHARillA</b>${scope}
        <p>Свяжите свой аккаунт с базой знаний, чтобы видеть доступные документы проекта.</p>
        <button class="primary">Подключить</button>`)
      one('button', this.body).onclick = () => this.load('start')
      return
    }
    const reviewing = state === 'review'
    if (!generation || !(reviewing ? remote_name : state === 'pending')) return this.retry('Объект недоступен.')
    this.display(`${scope}${reviewing
      ? `<p>Проверьте, что <b>${x(remote_name)}</b> в SHARillA — ваш аккаунт. После подтверждения можно будет видеть документы и управлять связями в пределах ваших прав.</p>`
      : pairing_code ? `<p>Войдите в <a href="${x(this.peer.origin)}" target="_blank" rel="noopener noreferrer">SHARillA</a>
        и введите одноразовый код в течение пяти минут. Вернитесь сюда и нажмите «Обновить».</p>
        <code>${x(pairing_code)}</code>` : '<p>Завершите подключение в исходном сеансе.</p>'}
      <div class="row wrap"><button class="primary">${reviewing ? 'Подтвердить аккаунт' : 'Обновить'}</button>
      <button class="plain" data-cancel>Отмена</button></div>`, ttl)
    one('button', this.body).onclick = () => reviewing ? this.load('confirm', generation) : this.refresh()
    one('[data-cancel]', this.body).onclick = () => this.load('revoke', generation)
  }

  private draft(item: KnowledgeLink) {
    const d = item.draft
    if (d?.status === 'review' && typeof d.assignment_id === 'string' && d.assignment_id.trim() &&
        Number.isSafeInteger(d.base_revision) && d.base_revision > 0 && d.base_revision === item.revision) return d
  }

  private showLinks(pair: KnowledgePair, page: KnowledgePage, ttl: number, cursor?: string) {
    const manage = page.can_manage && writable()
    const rows = page.items.map((item, index) => `<article class="row wrap line">
      <div class="grow" id="knowledge-row-${index}"><b>${x(item.title)}</b>
      <small>${item.mode === 'pinned' ? 'Закреплена' : 'Текущая'} · r${x(item.revision)}</small></div>
      <button data-open aria-describedby="knowledge-row-${index}">Открыть</button>
      ${manage ? `<button class="plain" data-unlink aria-describedby="knowledge-row-${index}">Снять связь</button>` : ''}
      ${this.draft(item) ? `<div class="knowledge-draft row wrap">
        <div class="grow"><b>Правка документа</b>
        <small>На основе r${x(item.revision)} · Решение о публикации принимается в базе знаний.</small></div>
        <button data-compare="${index}" aria-describedby="knowledge-row-${index}">Сравнить в SHARillA</button>
      </div>` : ''}
      </article>`).join('')
    this.display(`${rows || '<p>Нет доступных документов</p>'}
      <div class="row wrap">
        ${manage ? `<button data-link>${icon('link')}Связать документ</button>` : ''}
        ${cursor ? '<button data-first>В начало</button>' : ''}
        ${page.next_cursor ? '<button data-next>Далее</button>' : ''}
      </div>
      <div class="row wrap"><small class="grow">SHARillA · ${x(pair.remote_name)} · ${x(pair.space_id)}</small>
        <button class="plain" data-refresh>Обновить</button><button class="plain" data-revoke>Отключить</button>
      </div>`, ttl)
    const bind = (selector: string, action: (button: HTMLElement, i: number) => void) =>
      this.body.querySelectorAll<HTMLElement>(selector).forEach((button, i) => button.onclick = () => action(button, i))
    bind('[data-refresh]', () => this.refresh())
    bind('[data-first]', () => this.refresh())
    bind('[data-next]', () => this.load(undefined, undefined, page.next_cursor!))
    bind('[data-open]', (_, i) => this.visit('open', page.items[i], i))
    bind('[data-compare]', (button, i) => this.visit('compare', page.items[Number(button.dataset.compare)], i))
    bind('[data-link]', (button) => this.confirm(button, 'Выберите документ в SHARillA и подтвердите связь с задачей.', () => this.visit('link')))
    bind('[data-unlink]', (button, i) => this.confirm(button, 'Подтвердите снятие связи в SHARillA. Документ и задача сохранятся.', () => this.visit('unlink', page.items[i], i)))
    this.bindRevoke(pair)
    if (this.returnTo && document.activeElement === one('summary', this)) {
      const { action, row } = this.returnTo
      this.body.querySelectorAll<HTMLElement>(`[data-${action}]`)[row]?.focus({ preventScroll: true })
    }
    this.returnTo = undefined
  }

  private bindRevoke(pair: KnowledgePair) {
    const button = one('[data-revoke]', this.body)
    button.onclick = () => this.confirm(button, 'Отключить ваш аккаунт SHARillA от этого проекта?', () => this.load('revoke', pair.generation))
  }

  private confirm(button: HTMLElement, text: string, accept: () => void) {
    const box = document.createElement('div')
    box.className = 'knowledge-confirm'
    box.innerHTML = `<b>${x(this.peer.peer_id)} · ${x(this.peer.origin)}</b><p>${x(text)}</p>
      <div class="row wrap"><button class="primary">Подтвердить</button><button class="plain">Отмена</button></div>`
    this.body.querySelector('.knowledge-confirm')?.remove()
    button.closest('.row')?.after(box)
    if (!box.isConnected) this.body.append(box)
    one('.primary', box).onclick = accept
    one('.plain', box).onclick = () => {
      box.remove()
      button.focus()
    }
    one('.primary', box).focus()
  }

  private visit(intent: 'link' | 'unlink' | 'open' | 'compare', item?: KnowledgeLink, row = 0) {
    return this.perform(async (signal) => {
      let result: { url: string }
      if (intent === 'open' || intent === 'compare') {
        if (!item) return this.retry('Объект недоступен.')
        const query = new URLSearchParams({ link_revision: String(item.link_revision), revision: String(item.revision) })
        if (intent === 'compare') {
          const draft = this.draft(item)
          if (!draft) return this.retry('Объект недоступен.')
          query.set('assignment_id', draft.assignment_id)
        }
        result = await request(`${this.links}/${enc(item.link_id)}?${query}`, 'GET', undefined, undefined, signal)
      } else {
        result = await request(this.links + '/handoffs', 'POST',
          { intent, link_id: item?.link_id, link_revision: item?.link_revision }, this.task!.revision, signal)
      }
      signal.throwIfAborted()
      const url = new URL(result.url)
      if (url.protocol !== 'https:' || url.origin !== this.peer.origin || url.username || url.password) throw new Error()
      const link = document.createElement('a')
      link.href = url.href
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      this.returnTo = { action: intent, row }
      link.click()
      this.retry('Вернитесь из SHARillA, чтобы увидеть изменения.')
    })
  }
}
customElements.define('task-knowledge', TaskKnowledge)
