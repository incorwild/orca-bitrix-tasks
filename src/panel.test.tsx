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
      'task.detail': {
        task: { ...tasks[0], description: 'Форма входа падает с **500**.', creator: 'Анна' },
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
  assert.equal(view.valueOf({ label: 'Проект' }), 'p1')
  await view.select({ label: 'Проект' }, 'p2')
  assert.ok(view.find({ text: /Создаст worktree в «api»/ }), 'says where before the press')
  await view.press({ role: 'button', text: /Запустить агента/ })
  assert.deepEqual(started, [{ id: '42', projectId: 'p2', hostId: 'local' }])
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
