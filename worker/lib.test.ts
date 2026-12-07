import { assert, test } from 'orca/testing'
import { chatArgs, orcaCliPath } from './chat.ts'
import { cleanBranchName } from './naming.ts'
import { estimateNotification, finishLines, linkedNotification, notifyMode, resultNotification, stageNames } from './lib.ts'
import { computeLinks } from './links.ts'
import type { Task } from '../src/protocol.ts'
import { agentPrompt, applyChange, clip, fitList, fullTaskText, PROMPT_MAX, hasRole, notification, parseMessages, shouldNotify, SseParser, slugFromTitle, repoRules } from './lib.ts'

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
  assert.equal(slugFromTitle('Починить вход: «Ошибка 500»!'), 'pochinit-vhod-oshibka-500')
  assert.equal(slugFromTitle('!!!'), 'task')
  assert.ok(slugFromTitle('а'.repeat(100)).length <= 40)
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
  assert.equal(notification('updated', task({ stage: 'БЭКУ' }), ['stage']).body, 'стадия → «БЭКУ»')
  assert.equal(shouldNotify('important', 'updated', ['stage']), true)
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
  assert.ok(prompt.includes('без моего подтверждения не нужно.') && prompt.includes('task_estimate') && prompt.endsWith('после моего подтверждения.'), 'the instructions survive')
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

test('links worktrees to tasks by name and by what was remembered', () => {
  const w = (id: string, branch: string, path: string, extra = {}) => ({ id, kind: 'worktree' as const, name: path.split('/').pop()!, path, branch, project: 'site', ...extra })
  const links = computeLinks(
    [
      w('a', 'refs/heads/b24-42-login', '/w/site/b24-42-login'),
      w('b', 'refs/heads/renamed', '/w/site/other'),
      w('c', 'refs/heads/b24-421-x', '/w/site/b24-421-x'),
      w('d', 'refs/heads/main', '/code/site'),
      w('f', 'b24-42', '/w/f', { kind: 'folder' })
    ],
    { '42': 'repo::/w/site/other', '7': 'gone' }
  )
  assert.deepEqual(Object.keys(links).sort(), ['42', '421'])
  assert.deepEqual(links['42'].map((l) => l.workspaceId), ['a', 'b'])
})

test('notifications of a task in work', () => {
  assert.equal(notifyMode('important', true), 'all')
  assert.equal(notifyMode('important', false), 'important')
  assert.equal(notifyMode('off', true), 'off')
  const n = { title: 't', body: 'Иван: когда?' }
  assert.equal(linkedNotification(n, 'comment', 'in_progress', 'b24-42').body, '[b24-42] Иван: когда?')
  assert.equal(linkedNotification({ title: 't', body: 'завершена' }, 'closed', 'completed', 'b24-42').body, 'завершена. Worktree «b24-42» можно убрать')
  assert.ok(!linkedNotification(n, 'closed', 'deferred', 'b24-42').body.includes('убрать'))
})

test('the prompt tells the agent how to keep in touch', () => {
  const { prompt } = agentPrompt(task(), [])
  assert.match(prompt, /propose_reply \(dialog_id "chat420"\)/)
})

test('estimate instructions depend on the deadline', () => {
  const without = agentPrompt(task(), []).prompt
  assert.match(without, /только на бэкенд в человеко-часах/)
  assert.match(without, /task_estimate \(task_id 42, hours, breakdown\)/)
  assert.match(without, /Срок ставлю я сам кнопкой/)
  assert.ok(!without.includes('task_set_deadline'))
  const withOne = agentPrompt(task({ deadline: '2026-12-03T17:00:00+07:00' }), []).prompt
  assert.match(withOne, /Крайний срок уже стоит .*не меняй/)
  assert.ok(!withOne.includes('task_set_deadline'))
  assert.deepEqual(stageNames(' бэкенд/в работе , ,в работе'), ['бэкенд/в работе', 'в работе'])
})

test('the estimate notification names the hours and where to set the date', () => {
  const n = estimateNotification({ task_id: 42, title: 'д'.repeat(300), hours: 12, deadline: '2026-12-03T19:00:00+03:00' })
  assert.ok(n.title.startsWith('Оценка: #42') && n.title.length <= 120)
  assert.match(n.body, /^12 ч, срок .*Поставьте его в карточке задачи\.$/)
})

test('what the model answers becomes a branch name, or nothing', () => {
  assert.equal(cleanBranchName('kits-by-buildings\n'), 'kits-by-buildings')
  assert.equal(cleanBranchName('`Journal External Service`.'), 'journal-external-service')
  assert.equal(cleanBranchName('"Add-Modules-Block-Link"'), 'add-modules-block-link')
  assert.equal(cleanBranchName('Here is a name:\nkits-by-buildings'), 'kits-by-buildings', 'chatter before the answer is skipped')
  assert.equal(cleanBranchName('single'), null)
  assert.equal(cleanBranchName('комплекты-по-корпусам'), null)
  assert.equal(cleanBranchName(''), null)
  assert.equal(cleanBranchName('a-b-c-d-e-f-g'), null, 'too many words')
  assert.equal(cleanBranchName('configure-synchronization-between-schools'), 'configure-synchronization-between', 'cut at a word')
})

test('launch arguments for another computer and a base branch', () => {
  const here = chatArgs({ projectId: 'p', name: 'n', agent: 'claude', prompt: 'x' })
  assert.ok(here.includes('--activate') && !here.includes('--environment') && !here.includes('--base-branch'))
  const there = chatArgs({ projectId: 'p', name: 'n', agent: 'claude', prompt: 'x', environment: 'Mini', base: 'origin/test' })
  assert.deepEqual(there.slice(0, 8), ['worktree', 'create', '--environment', 'Mini', '--repo', 'id:p', '--name', 'n'])
  assert.equal(there[there.indexOf('--base-branch') + 1], 'origin/test')
  assert.ok(!there.includes('--activate'), "another computer's window is not in front of the person")
})

test('the repository rules name the base branch', () => {
  const r = repoRules('origin/test')
  assert.match(r, /создана от origin\/test/)
  assert.match(r, /Не трогай test и master/)
  assert.match(agentPrompt(task(), [], undefined, r).prompt, /Правила репозитория/)
  assert.ok(!agentPrompt(task(), []).prompt.includes('Правила репозитория'))
})

test('the prompt ends with the review, the result and a note to the chat', () => {
  const finish = finishLines(task(), 'Ревьюер')[0]
  assert.match(finish, /^Когда закончишь: 1\) закоммить и запушь ветку; 2\) попроси бота «Ревьюер»/)
  assert.ok(finish.includes('orca orchestration send --to "bot:Ревьюер" --type question'))
  assert.ok(finish.includes('--subject "Проверь результат по задаче #42"'))
  assert.match(finish, /3\) запиши краткий результат для фронтенда через task_result \(task_id 42/)
  assert.match(finish, /4\) одной строкой отпиши в чат задачи через task_note, что готово, в какой ветке и что ревью пройдено\.$/)
  // The bot lives on another server than the agent's: --on names it.
  assert.ok(finishLines(task(), 'Ревьюер', 'Mini', '')[0].includes('send --on Mini --to'))
  assert.ok(!finishLines(task(), 'Ревьюер', 'Mini', 'Mini')[0].includes('--on'))
  // No reviewer: no review step, the rest renumbers.
  const none = finishLines(task(), '')[0]
  assert.ok(!none.includes('orca orchestration') && none.includes('2) запиши краткий результат для фронтенда') && none.endsWith('что готово, в какой ветке.'))
  assert.ok(!finishLines(task({ chat_id: 0 }), 'Ревьюер')[0].includes('task_note'))
  const { prompt } = agentPrompt(task(), [], undefined, undefined, finishLines(task(), 'Ревьюер'))
  assert.ok(prompt.includes('Когда закончишь:') && prompt.length <= PROMPT_MAX)
})

test('the result notification', () => {
  const n = resultNotification({ task_id: 42, title: 'д'.repeat(300), text: 'Сделано:\napi.rb' })
  assert.ok(n.title.startsWith('Готово: #42') && n.title.length <= 120)
  assert.equal(n.body, 'Сделано: api.rb Результат в карточке задачи.')
})

test('checklists reach the prompt (open points) and the full text (all)', () => {
  const task = {
    id: 7,
    title: 'T',
    status: 'pending',
    url: 'u',
    description: 'd',
    checklists: [
      { title: 'Чек-лист 1', done: false, items: [{ title: 'сделано', done: true }, { title: 'осталось', done: false }] }
    ]
  }
  const { prompt, truncated } = agentPrompt(task, [])
  assert.match(prompt, /выполнено 1 из 2/)
  assert.match(prompt, /- \[ \] осталось/)
  assert.doesNotMatch(prompt, /сделано/)
  assert.equal(truncated, false)
  assert.match(fullTaskText(task, []), /- \[x\] сделано/)

  const many = Array.from({ length: 300 }, (_, i) => ({ title: `пункт номер ${i} `.repeat(3), done: false }))
  const long = agentPrompt({ ...task, checklists: [{ title: 'L', done: false, items: many }] }, [])
  assert.ok(long.prompt.length <= PROMPT_MAX)
  assert.equal(long.truncated, true)
  assert.match(long.prompt, /task_get/)

  assert.match(agentPrompt({ ...task, checklists: undefined, checklist_error: 'x' }, []).prompt, /прочитать не удалось/)
})
