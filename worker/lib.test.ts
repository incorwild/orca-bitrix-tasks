import { assert, test } from 'orca/testing'
import { orcaCliPath } from './chat.ts'
import type { Task } from '../src/protocol.ts'
import { agentPrompt, applyChange, clip, fitList, fullTaskText, PROMPT_MAX, hasRole, notification, parseMessages, shouldNotify, SseParser, workspaceName } from './lib.ts'

const task = (over: Record<string, unknown> = {}): Task => ({
  id: 42,
  title: 'Починить вход',
  status: 'in_progress',
  url: 'https://p.bitrix24.ru/company/personal/user/54/tasks/task/view/42/',
  chat_id: 420,
  ...over
}) as Task

test('SSE parser handles split chunks, comments, multi-line data and CRLF', () => {
  const p = new SseParser()
  assert.deepEqual(p.push(': connected\n\nid: 1\nevent: task.upd'), [])
  assert.deepEqual(p.push('ated\ndata: {"a":\ndata: 1}\n\n: ping\r\n\r\nid: 2\r\nevent: x\r\ndata: y\r\n\r\n'), [
    { id: '1', event: 'task.updated', data: '{"a":\n1}' },
    { id: '2', event: 'x', data: 'y' }
  ])
})

test('workspace names are branch-safe and transliterated', () => {
  assert.equal(workspaceName('42', 'Починить вход: «Ошибка 500»!'), 'b24-42-pochinit-vhod-oshibka-500')
  assert.equal(workspaceName('7', '!!!'), 'b24-7')
  assert.ok(workspaceName('1', 'а'.repeat(100)).length <= 'b24-1-'.length + 40)
})

test('agent prompt carries the task, people and human comments', () => {
  const { prompt: s, truncated } = agentPrompt(
    task({ description: 'Не работает форма', creator: 'Анна', deadline: '2026-12-01T18:00:00+03:00' }),
    [
      { id: 1, author: 'Битрикс24', text: 'Срок изменён', date: '', system: true },
      { id: 2, author: 'Иван', text: 'Логи\nв приложении', date: '', system: false }
    ]
  )
  assert.equal(truncated, false)
  assert.match(s, /#42: Починить вход/)
  assert.match(s, /постановщик Анна/)
  assert.match(s, /Не работает форма/)
  assert.match(s, /- Иван: Логи в приложении/)
  assert.ok(!s.includes("Срок изменён"))
  assert.match(s, /dialog_id "chat420"/)
})

test('notification rules', () => {
  assert.equal(shouldNotify('off', 'created'), false)
  assert.equal(shouldNotify('important', 'updated', ['title']), false)
  assert.equal(shouldNotify('important', 'updated', ['deadline']), true)
  assert.equal(shouldNotify('important', 'comment'), true)
  assert.equal(shouldNotify('all', 'updated', ['priority']), true)
  const n = notification('updated', task(), ['status', 'deadline'])
  assert.equal(n.title, 'Изменена задача: #42 Починить вход')
  assert.equal(n.body, 'статус, срок → выполняется')
  assert.equal(notification('comment', task(), [], { author: 'Иван', text: '[B]глянь[/B] [USER=1]Анна[/USER]' }).body, 'Иван: глянь @Анна')
  assert.equal(notification('comment', task(), [], { text: 'Версия 1.11 **stage**, 2 ** 3' }).body, 'Версия 1.11 stage, 2 ** 3')
})

test('messages are parsed oldest first with names', () => {
  const c = parseMessages({
    messages: [
      { id: 11, author_id: 20, text: 'второе', date: 'd2' },
      { id: 10, author_id: 0, text: 'Задача создана', date: 'd1' },
      { id: 12, author_id: 20, text: '', date: 'd3' }
    ],
    users: [{ id: 20, name: 'Иван' }]
  })
  assert.deepEqual(c, [
    { id: 10, author: 'Битрикс24', text: 'Задача создана', date: 'd1', system: true },
    { id: 11, author: 'Иван', text: 'второе', date: 'd2', system: false }
  ])
})

test('changes move a task to the top or drop it when closed', () => {
  const list = [task({ id: 1 }), task({ id: 2 })]
  assert.deepEqual(applyChange(list, 'updated', task({ id: 2, title: 'new' })).map((t) => `${t.id}:${t.title}`), ['2:new', '1:Починить вход'])
  assert.deepEqual(applyChange(list, 'closed', task({ id: 1 })).map((t) => t.id), [2])
})

test('deferred and activity-only changes', () => {
  const list = [task({ id: 1 }), task({ id: 2 })]
  assert.deepEqual(applyChange(list, 'comment', task({ id: 1, status: 'deferred' })).map((t) => t.id), [2])
  assert.deepEqual(applyChange(list, 'comment', task({ id: 3, status: 'deferred' })).map((t) => t.id), [1, 2])
  assert.equal(notification('closed', task({ status: 'deferred' })).title, 'Задача отложена: #42 Починить вход')
  assert.equal(shouldNotify('important', 'updated', ['activity']), true)
  assert.match(notification('updated', task(), ['activity']).body, /новая активность/)
})

test('roles', () => {
  const t = task({ responsible_id: 7, accomplices: [54], auditors: [9], creator_id: 9 })
  assert.equal(hasRole(t, '54', 'responsible'), false)
  assert.equal(hasRole(t, '54', 'responsible,accomplice'), true)
  assert.equal(hasRole(t, '9', 'responsible,accomplice'), false)
  assert.equal(hasRole(t, '9', 'responsible,accomplice,auditor,creator'), true)
})

test('the stored list fits in 256 KiB', () => {
  const big = Array.from({ length: 300 }, (_, i) =>
    task({ id: i, description: 'x'.repeat(5000) })
  )
  const small = fitList(big.slice(0, 2))
  assert.equal(small.dropped, 0)
  assert.equal(small.tasks[0].description, undefined)
  const { tasks, dropped } = fitList(big, 20_000)
  assert.ok(dropped > 0 && tasks.length + dropped === 300)
  assert.ok(new TextEncoder().encode(JSON.stringify(tasks)).length <= 20_000)
  assert.equal(tasks[0].id, 0, 'keeps the most recent (first) tasks')
})

test('a long task fits the prompt limit and keeps the newest comments', () => {
  const t = task({ description: 'Описание. '.repeat(2000), title: 'Т'.repeat(300) })
  const comments = Array.from({ length: 30 }, (_, i) => ({ id: i, author: 'Иван', text: `${i} ${'к'.repeat(900)}`, date: '', system: false }))
  const { prompt, truncated } = agentPrompt(t, comments, '/tmp/task-42.md')
  assert.equal(truncated, true)
  assert.ok(prompt.length <= PROMPT_MAX, String(prompt.length))
  assert.ok(prompt.includes('/tmp/task-42.md'))
  assert.ok(prompt.includes('- Иван: 29 '), 'the newest comment')
  assert.ok(prompt.includes('Описание. Описание.'))
  assert.ok(prompt.endsWith('без моего подтверждения не нужно.'), 'the instructions survive')
  const full = fullTaskText(t, comments)
  assert.ok(full.includes('к'.repeat(900)) && full.includes('Описание. '.repeat(1999)))
  // A short description leaves its room to the comments.
  const few = agentPrompt(task({ description: 'коротко' }), comments)
  assert.ok(few.prompt.length <= PROMPT_MAX && few.prompt.split('- Иван:').length - 1 >= 6)
})

test('clip and notification titles respect Orca limits', () => {
  assert.equal(clip('abc', 3), 'abc')
  assert.equal(clip('abcd', 3), 'ab…')
  assert.equal(clip('a😀b', 3), 'a…')
  const n = notification('updated', task({ title: 'д'.repeat(300) }), ['status'])
  assert.ok(n.title.length <= 120 && n.body.length <= 300)
})

test('finds the CLI next to the app that runs the worker', () => {
  assert.equal(orcaCliPath('', '/Applications/Orca.app/Contents/MacOS/Orca'), '/Applications/Orca.app/Contents/Resources/bin/orca')
  assert.equal(
    orcaCliPath('', '/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper'),
    '/Applications/Orca.app/Contents/Resources/bin/orca'
  )
  assert.equal(orcaCliPath('', '/usr/lib/orca/orca'), 'orca')
  assert.equal(orcaCliPath(' /opt/orca ', '/x.app/Contents/MacOS/x'), '/opt/orca')
})
