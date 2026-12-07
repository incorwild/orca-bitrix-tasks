// The panel with the worker stubbed out: what it shows for each bridge state,
// filters, the task card and "take into work".
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel.tsx'

const tasks = [
  { id: 42, title: 'Починить вход в ЛК', status: 'in_progress', my_role: 'responsible', url: 'https://p/t/42/', deadline: '2026-11-01T18:00:00+03:00', chat_id: 420 },
  { id: 57, title: 'Отчёт по продажам', status: 'pending', my_role: 'accomplice', url: 'https://p/t/57/', responsible: 'Иван Петров' },
  { id: 60, title: 'Проверить деплой', status: 'review', url: 'https://p/t/60/' }
]
const online = { state: 'online', syncedAt: 1764500000000, portal: 'https://p' }

function host(status: unknown, extra: Record<string, unknown> = {}) {
  const started: unknown[] = []
  const h = mockHost({
    storage: { tasks, status: status as never, unseen: ['57'] },
    requests: {
      'tasks.refresh': { count: 3 },
      'task.seen': null,
      'links.sync': null,
      'task.detail': {
        task: { ...tasks[0], description: 'Форма входа падает с **500**.', creator: 'Анна',
          checklists: [{ title: 'Чек-лист 1', done: false, items: [{ title: 'проверить', done: false }, { title: 'готово', done: true }] }]
        },
        comments: [
          { id: 1, author: 'Битрикс24', text: 'Срок изменён', date: '', system: true },
          { id: 2, author: 'Иван', text: 'Логи в приложении', date: '2026-11-30T10:00:00+03:00', system: false }
        ]
      },
      'projects.list': [
        { id: 'p1', name: 'site', hostId: 'local' },
        { id: 'p2', name: 'api', hostId: 'local' }
      ],
      'task.start': (input: unknown) => (started.push(input), { workspaceId: 'ws-1' }),
      ...extra
    }
  })
  return { h, started }
}

test('lists tasks with filters and search', async () => {
  const { h } = host(online)
  const view = await mount(panel, { host: h })
  assert.deepEqual(view.errors, [])
  assert.equal(view.findAll({ type: 'ListItem' }).length, 3)
  assert.ok(view.find({ text: /● #57 Отчёт по продажам/ }), 'unseen marker')
  assert.ok(view.find({ text: /Иван Петров/ }), 'responsible shown when it is not me')

  await view.select({ label: 'Фильтр задач' }, 'review')
  assert.deepEqual(view.findAll({ type: 'ListItem' }).map((e) => e.label), ['#60 Проверить деплой'])
  await view.select({ label: 'Фильтр задач' }, 'active')
  await view.type({ label: 'Поиск' }, 'отчёт')
  assert.deepEqual(view.findAll({ type: 'ListItem' }).map((e) => e.label), ['● #57 Отчёт по продажам'])
  await view.unmount()
})

test('shows what is wrong with the bridge', async () => {
  for (const [status, title] of [
    [{ state: 'no_token' }, 'Нужен токен b24bridge'],
    [{ state: 'offline', message: 'connect ECONNREFUSED' }, 'b24bridge недоступен'],
    [{ state: 'logged_out' }, 'b24bridge потерял сессию Битрикс24']
  ] as const) {
    const { h } = host(status)
    const view = await mount(panel, { host: h })
    assert.ok(view.find({ type: 'Callout', label: title }) || view.find({ text: title }), title)
    await view.unmount()
  }
})

test('saves a token', async () => {
  const saved: unknown[] = []
  const { h } = host({ state: 'no_token' }, { 'token.save': (i: unknown) => (saved.push(i), { state: 'online' }) })
  const view = await mount(panel, { host: h })
  await view.type({ label: 'API_TOKEN' }, 'secret-token-123')
  await view.press({ role: 'button', text: 'Сохранить' })
  assert.deepEqual(saved, [{ token: 'secret-token-123' }])
  await view.unmount()
})

test('opens a task card and takes it into work', async () => {
  const { h, started } = host(online)
  const view = await mount(panel, { host: h })
  await view.press({ type: 'ListItem', label: '#42 Починить вход в ЛК' })
  assert.deepEqual(view.errors, [])
  assert.ok(view.find({ text: 'Форма входа падает с **500**.' }) || view.find({ type: 'Markdown' }))
  assert.ok(view.find({ text: /Анна/ }))
  assert.ok(view.find({ type: 'Collapsible', label: 'Комментарии (1)' }), 'system notices are not comments')
  assert.ok(view.find({ type: 'Collapsible', label: 'Чек-листы (1/2)' }), 'checklists with their count')
  assert.ok(view.find({ text: '☐ проверить' }))
  assert.equal(view.valueOf({ label: 'Проект' }), 'p1')
  await view.select({ label: 'Проект' }, 'p2')
  assert.ok(view.find({ text: /Создаст worktree в «api»/ }), 'says where before the press')
  await view.press({ role: 'button', text: /Запустить агента/ })
  assert.deepEqual(started, [{ id: '42', projectId: 'p2', projectName: 'api', hostId: 'local' }])
  assert.ok(view.find({ text: /Создан worktree в «api»/ }))
  await view.press({ role: 'button', text: 'К списку' })
  assert.equal(view.findAll({ type: 'ListItem' }).length, 3)
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('an old error goes away after a successful sync', async () => {
  const { h } = host(online, {
    'tasks.refresh': () => {
      throw new Error('fetch failed')
    }
  })
  const view = await mount(panel, { host: h })
  assert.ok(view.find({ text: 'fetch failed' }))
  await view.unmount()
  const later = host({ ...online, syncedAt: Date.now() + 60_000 }, { 'tasks.refresh': () => { throw new Error('fetch failed') } })
  const again = await mount(panel, { host: later.h })
  assert.equal(again.find({ text: 'fetch failed' }), null)
  await again.unmount()
})

test('a long description folds, links get short and comments group by author', async () => {
  const long = `Макет https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/view?node-id=100-200&p=f\n${'Текст задачи. '.repeat(60)}`
  const { h } = host(online, {
    'task.detail': {
      task: { ...tasks[0], description: long },
      comments: [
        { id: 1, author: 'Олег', text: 'Тестовый аккаунт готов', date: '', system: false },
        { id: 2, author: 'Олег', text: '@Пётр Смирнов', date: '', system: false },
        { id: 3, author: 'Анна', text: 'ага ок', date: '', system: false }
      ]
    }
  })
  const view = await mount(panel, { host: h })
  await view.press({ type: 'ListItem', label: '#42 Починить вход в ЛК' })
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.ok(view.find({ type: 'Collapsible', label: 'Описание' }))
  assert.equal(view.findAll({ text: /^Олег · / }).length, 1, 'one heading for two messages')
  await view.unmount()
})

test('shows a task in work, opens its worktree and sends a reply', async () => {
  const calls: unknown[] = []
  let fail = true
  const linked = mockHost({
    storage: { tasks: tasks as never, status: online as never, links: { '42': [{ workspaceId: 'w1', name: 'b24-42-login', project: 'site' }] } },
    requests: {
      'tasks.refresh': { count: 3 },
      'task.seen': null,
      'links.sync': null,
      'task.detail': { task: tasks[0], comments: [] },
      'workspace.show': (i: unknown) => (calls.push(i), null),
      'task.reply': (i: unknown) => {
        if (fail) {
          fail = false
          throw new Error('мост недоступен')
        }
        calls.push(i)
        return null
      }
    }
  })
  const view = await mount(panel, { host: linked })
  assert.ok(view.find({ text: /в работе у агента/ }))
  await view.press({ type: 'ListItem', label: '#42 Починить вход в ЛК' })
  assert.deepEqual(view.errors, [])
  assert.ok(view.find({ text: 'site · b24-42-login' }))
  await view.press({ role: 'button', text: 'Открыть worktree' })

  await view.type({ label: 'Написать в задачу' }, 'Поле называется icon_url')
  await view.press({ role: 'button', text: 'Отправить в задачу' })
  assert.ok(view.find({ text: 'мост недоступен' }))
  assert.equal(view.valueOf({ label: 'Написать в задачу' }), 'Поле называется icon_url', 'the draft survives')
  await view.press({ role: 'button', text: 'Отправить в задачу' })
  assert.ok(view.find({ text: 'Отправлено в чат задачи' }))
  assert.equal(view.valueOf({ label: 'Написать в задачу' }), '')
  assert.deepEqual(calls, [{ workspaceId: 'w1' }, { id: '42', text: 'Поле называется icon_url' }])
  await view.unmount()
})

test('filters the backend queue and shows the stage in the card', async () => {
  const staged = [{ ...tasks[0], stage: 'БЭКЭНД/В РАБОТЕ' }, { ...tasks[1], stage: 'БЭКУ' }]
  const h = mockHost({
    storage: { tasks: staged as never, status: online as never },
    requests: { 'tasks.refresh': { count: 2 }, 'task.seen': null, 'links.sync': null, 'task.detail': { task: staged[1], comments: [] }, 'projects.list': [] }
  })
  const view = await mount(panel, { host: h })
  await view.select({ label: 'Фильтр задач' }, 'queue')
  assert.deepEqual(view.findAll({ type: 'ListItem' }).map((e) => e.label), ['#57 Отчёт по продажам'])
  await view.press({ type: 'ListItem', label: '#57 Отчёт по продажам' })
  assert.deepEqual(view.errors, [])
  assert.ok(view.find({ text: /БЭКУ/ }) || view.find({ type: 'KeyValue' }))
  await view.press({ role: 'button', text: 'К списку' })
  await view.select({ label: 'Фильтр задач' }, 'active')
  await view.unmount()
})

test('the deadline is set by a press, from the agent proposal or typed hours', async () => {
  const calls: unknown[] = []
  const preview = (hours: number) => ({ hours, days: Math.ceil(hours / 8), deadline: `2026-12-0${Math.ceil(hours / 8) + 1}T12:00:00Z`, can_set: true, set: false })
  const task = { ...tasks[1], chat_id: 9 }
  const h = mockHost({
    storage: { tasks: [task] as never, status: online as never },
    requests: {
      'tasks.refresh': { count: 1 },
      'task.seen': null,
      'links.sync': null,
      'projects.list': [],
      'task.detail': { task, comments: [], proposal: { hours: 12, note: 'api 8, тесты 4', preview: preview(12) } },
      'deadline.preview': (i: { hours: number }) => (calls.push(['preview', i]), preview(i.hours)),
      'deadline.set': (i: { hours: number }) => (calls.push(['set', i]), { ...preview(i.hours), set: true })
    }
  })
  const view = await mount(panel, { host: h })
  await view.press({ type: 'ListItem', label: '#57 Отчёт по продажам' })
  assert.deepEqual(view.errors, [])
  assert.ok(view.find({ text: /Агент оценил: 12 ч/ }))
  assert.equal(view.valueOf({ label: 'Часы работы бэкенда' }), '12')
  assert.deepEqual(calls, [], 'nothing is written by opening a card')

  // Other hours: the old date is not offered until it is recalculated.
  await view.type({ label: 'Часы работы бэкенда' }, '20', { replace: true })
  assert.equal(view.find({ role: 'button', text: /Поставить срок/ }), null)
  await view.press({ role: 'button', text: 'Рассчитать срок' })
  await view.press({ role: 'button', text: /Поставить срок/ })
  assert.deepEqual(calls, [
    ['preview', { id: '57', hours: 20 }],
    ['set', { id: '57', hours: 20, deadline: preview(20).deadline }]
  ])
  assert.ok(view.find({ text: /Крайний срок поставлен/ }))
  await view.unmount()
})

test('a reply draft survives going back to the list', async () => {
  const task = { ...tasks[0], chat_id: 9 }
  const h = mockHost({
    storage: { tasks: [task] as never, status: online as never },
    requests: { 'tasks.refresh': { count: 1 }, 'task.seen': null, 'links.sync': null, 'projects.list': [], 'task.detail': { task, comments: [] } }
  })
  const view = await mount(panel, { host: h })
  await view.press({ type: 'ListItem', label: '#42 Починить вход в ЛК' })
  await view.type({ label: 'Написать в задачу' }, 'черновик')
  await view.press({ role: 'button', text: 'К списку' })
  await view.press({ type: 'ListItem', label: '#42 Починить вход в ЛК' })
  assert.equal(view.valueOf({ label: 'Написать в задачу' }), 'черновик')
  assert.equal(view.find({ role: 'button', text: 'Рассчитать срок' }), null, 'the task has a deadline')
  await view.unmount()
})

test('a task opened while the panel is hidden stays unread until it shows', async () => {
  const seen: unknown[] = []
  const h = mockHost({
    storage: { tasks: tasks as never, status: online as never },
    requests: { 'tasks.refresh': { count: 3 }, 'links.sync': null, 'projects.list': [], 'task.seen': (i: unknown) => (seen.push(i), null), 'task.detail': { task: tasks[0], comments: [] } }
  } as never)
  const view = await mount(panel, { host: h, visible: false })
  await view.press({ type: 'ListItem', label: '#42 Починить вход в ЛК' })
  assert.deepEqual(seen, [])
  await view.setVisible(true)
  assert.deepEqual(seen, [{ id: '42' }])
  await view.unmount()
})

test('an agent can be started on a paired server, with that server\'s projects', async () => {
  const asked: unknown[] = []
  const started: unknown[] = []
  const task = { ...tasks[0], chat_id: 9 }
  const h = mockHost({
    storage: { tasks: [task] as never, status: online as never },
    requests: {
      'tasks.refresh': { count: 1 },
      'task.seen': null,
      'links.sync': null,
      'agents.where': ['Mini'],
      'projects.list': (i: { environment?: string }) => (
        asked.push(i.environment ?? ''),
        i.environment === 'Mini' ? [{ id: 'r1', name: 'webapp', hostId: null }] : [{ id: 'p1', name: 'site', hostId: 'local' }]
      ),
      'task.detail': { task, comments: [] },
      'task.start': (i: unknown) => (started.push(i), { workspaceId: 'w', surface: 'chat' })
    }
  })
  const view = await mount(panel, { host: h })
  await view.press({ type: 'ListItem', label: '#42 Починить вход в ЛК' })
  assert.deepEqual(view.errors, [])
  assert.equal(view.valueOf({ label: 'Где запустить' }), 'local')
  assert.equal(view.valueOf({ label: 'Проект' }), 'p1')
  await view.select({ label: 'Где запустить' }, 'Mini')
  assert.deepEqual(asked, ['', 'Mini'])
  assert.equal(view.valueOf({ label: 'Проект' }), 'r1')
  assert.ok(view.find({ text: 'Создаст worktree в «webapp» на «Mini» и отдаст агенту задачу.' }))
  await view.press({ role: 'button', text: 'Запустить агента' })
  assert.deepEqual(started, [{ id: '42', projectId: 'r1', projectName: 'webapp', hostId: null, environment: 'Mini' }])
  assert.ok(view.find({ text: /на «Mini», агент в чате получил задачу/ }))
  await view.unmount()
})

test('a worktree that runs elsewhere is shown without an open button', async () => {
  const task = { ...tasks[0], chat_id: 9 }
  const h = mockHost({
    storage: { tasks: [task] as never, status: online as never, links: { '42': [{ workspaceId: '', name: 'kits-by-buildings', project: 'webapp', where: 'Mini' }] } },
    requests: { 'tasks.refresh': { count: 1 }, 'task.seen': null, 'links.sync': null, 'agents.where': ['Mini'], 'projects.list': [], 'task.detail': { task, comments: [] } }
  })
  const view = await mount(panel, { host: h })
  await view.press({ type: 'ListItem', label: '#42 Починить вход в ЛК' })
  assert.deepEqual(view.errors, [])
  assert.ok(view.find({ text: 'Mini: webapp · kits-by-buildings' }))
  assert.equal(view.find({ role: 'button', text: 'Открыть worktree' }), null)
  await view.unmount()
})

test('the result block shows what the agent wrote and keeps what the person types', async () => {
  const saved: unknown[] = []
  const task = { ...tasks[0], chat_id: 9 }
  const agent = { text: 'Готово: api.rb', branch: 'kits-by-buildings', by: 'agent', updated_at: '2026-12-03T10:00:00Z' }
  const h = mockHost({
    storage: { tasks: [task] as never, status: online as never },
    requests: {
      'tasks.refresh': { count: 1 },
      'task.seen': null,
      'links.sync': null,
      'projects.list': [],
      'task.detail': { task, comments: [], result: agent },
      'result.save': (i: { text: string }) => (saved.push(i), { text: i.text, by: 'user', updated_at: '2026-12-03T11:00:00Z' })
    }
  })
  const view = await mount(panel, { host: h })
  await view.press({ type: 'ListItem', label: '#42 Починить вход в ЛК' })
  assert.deepEqual(view.errors, [])
  assert.equal(view.valueOf({ label: 'Результат' }), 'Готово: api.rb')
  assert.ok(view.find({ text: /Записал агент · .* · ветка kits-by-buildings/ }))
  assert.equal(view.find({ role: 'button', text: 'Сохранить' })?.disabled, true, 'nothing changed yet')
  await view.type({ label: 'Результат' }, '\nПроверить на тесте')
  await view.press({ role: 'button', text: 'Сохранить' })
  assert.deepEqual(saved, [{ id: '42', text: 'Готово: api.rb\nПроверить на тесте' }])
  assert.ok(view.find({ text: 'Результат сохранён' }))
  assert.ok(view.find({ text: /Ваша запись/ }))
  await view.unmount()
})

test('a task without a result offers the empty block', async () => {
  const h = mockHost({
    storage: { tasks: [tasks[0]] as never, status: online as never },
    requests: { 'tasks.refresh': { count: 1 }, 'task.seen': null, 'links.sync': null, 'projects.list': [], 'task.detail': { task: tasks[0], comments: [] } }
  })
  const view = await mount(panel, { host: h })
  await view.press({ type: 'ListItem', label: '#42 Починить вход в ЛК' })
  assert.ok(view.find({ text: /Пока пусто: агент запишет итог/ }))
  assert.equal(view.valueOf({ label: 'Результат' }), '')
  await view.unmount()
})

test('the result goes into the task\'s own result block only by a press, and what is there is shown', async () => {
  const posted: unknown[] = []
  const task = { ...tasks[0], chat_id: 9 }
  const agent = { text: 'GET /menu: building_id', by: 'agent', updated_at: '2026-12-03T10:00:00Z' }
  const h = mockHost({
    storage: { tasks: [task] as never, status: online as never },
    requests: {
      'tasks.refresh': { count: 1 },
      'task.seen': null,
      'links.sync': null,
      'projects.list': [],
      'task.detail': {
        task,
        comments: [],
        result: agent,
        bitrixResults: [{ id: 44, created_by: 54, created_at: '2026-12-03T10:29:17+03:00', text: 'Старый результат\nс двумя строками' }]
      },
      'result.post': (i: unknown) => (posted.push(i), { comment_id: 777 })
    }
  })
  const view = await mount(panel, { host: h })
  await view.press({ type: 'ListItem', label: '#42 Починить вход в ЛК' })
  assert.deepEqual(view.errors, [])
  assert.deepEqual(posted, [], 'opening a card writes nothing')
  assert.ok(view.find({ type: 'Collapsible', label: 'В «Результате» задачи уже есть (1)' }))
  await view.press({ role: 'button', text: 'Записать в Битрикс24' })
  assert.deepEqual(posted, [{ id: '42', text: 'GET /menu: building_id' }])
  assert.ok(view.find({ text: 'Записано в «Результат» задачи в Битриксе' }))
  await view.unmount()
})

test('a result already written shows as written until the text changes', async () => {
  const task = { ...tasks[0], chat_id: 9 }
  const written = { text: 'GET /menu', by: 'user', updated_at: '2026-12-03T10:00:00Z', posted_at: '2026-12-03T10:05:00Z' }
  const h = mockHost({
    storage: { tasks: [task] as never, status: online as never },
    requests: { 'tasks.refresh': { count: 1 }, 'task.seen': null, 'links.sync': null, 'projects.list': [], 'task.detail': { task, comments: [], result: written }, 'result.save': { ...written, text: 'GET /menu 2', posted_at: undefined } }
  })
  const view = await mount(panel, { host: h })
  await view.press({ type: 'ListItem', label: '#42 Починить вход в ЛК' })
  const button = () => view.find({ role: 'button', text: /в Битрикс24/ })
  assert.equal(button()?.text, 'Записано в Битрикс24')
  assert.equal(button()?.disabled, true)
  await view.type({ label: 'Результат' }, ' и ещё')
  assert.equal(button()?.text, 'Записать в Битрикс24')
  assert.equal(button()?.disabled, false)
  await view.unmount()
})
