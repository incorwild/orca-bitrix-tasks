// The worker against a fake b24bridge on localhost: list, the /events
// stream, notifications, the status bar and "take into work".
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './main.ts'

const TOKEN = 'test-token-0123456789'

function fakeBridge() {
  let stream: ServerResponse | null = null
  const seen: string[] = []
  let stageAnswer: Record<string, unknown> = { moved: true, stage: 'В РАБОТЕ' }
  // While set, /tasks waits for it: lets a test deliver an event mid re-list.
  let hold: Promise<void> | null = null
  const task42 = {
    id: 42, title: 'Починить вход', status: 'in_progress', chat_id: 420, responsible_id: 54,
    url: 'https://p/t/42/', description: 'Форма падает', creator: 'Анна'
  }
  const srv = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`)
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.writeHead(401).end('{"error":"unauthorized"}')
      return
    }
    const json = (v: unknown) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(v))
    if (req.url?.startsWith('/tasks')) {
      const h = hold
      if (h) return void h.then(() => json({ tasks: [task42], portal: 'https://p', user_id: 54 }))
      return json({ tasks: [task42], portal: 'https://p', user_id: 54 })
    }
    if (req.url === '/task/42') return json(task42)
    if (req.url === '/task/42/results') {
      if (req.method === 'GET') return json({ results: [{ id: 44, created_by: 54, created_at: '2026-12-03T10:29:17+03:00', text: 'Старый' }], me: 54 })
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        seen.push(`POSTRESULT ${raw}`)
        json({ comment_id: 777 })
      })
      return
    }
    if (req.url === '/task/42/result') {
      if (req.method === 'GET') return json({ result: { text: 'Готово: api.rb', branch: 'kits', by: 'agent', updated_at: '2026-12-03T10:00:00Z' } })
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        seen.push(`RESULT ${raw}`)
        json({ result: { text: JSON.parse(raw).text, by: 'user', updated_at: '2026-12-03T11:00:00Z' } })
      })
      return
    }
    const preview = { hours: 12, days: 2, deadline: '2026-12-03T19:00:00+03:00', can_set: true, set: false }
    if (req.url === '/task/42/estimate') return json({ estimate: { hours: 12, note: 'api' }, preview })
    if (req.url?.startsWith('/task/42/deadline')) {
      if (req.method === 'GET') return json(preview)
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        seen.push(`DEADLINE ${raw}`)
        json({ ...preview, set: true })
      })
      return
    }
    if (req.url === '/task/42/stage') {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        seen.push(`STAGE ${raw}`)
        json(stageAnswer)
      })
      return
    }
    if (req.url === '/send/message') {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        seen.push(`BODY ${req.headers['content-type']} ${raw}`)
        json({ message_id: 5 })
      })
      return
    }
    if (req.url?.startsWith('/chat/chat420/messages'))
      return json({ messages: [{ id: 1, author_id: 7, text: 'Смотри логи', date: 'd' }], users: [{ id: 7, name: 'Иван' }] })
    if (req.url?.startsWith('/events')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(': connected\n\n')
      stream = res
      return
    }
    res.writeHead(404).end('{}')
  })
  return {
    seen,
    stage(answer: Record<string, unknown>) {
      stageAnswer = answer
    },
    describe(text: string) {
      task42.description = text
    },
    hold(p: Promise<void> | null) {
      hold = p
    },
    events: () => seen.filter((x) => x.startsWith('GET /events')).length,
    async listen() {
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
      return `http://127.0.0.1:${(srv.address() as AddressInfo).port}`
    },
    send(id: number, event: string, data: unknown) {
      stream?.write(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    },
    connected: () => stream !== null,
    close() {
      stream?.end()
      srv.closeAllConnections()
      srv.close()
    }
  }
}

async function until(what: string, ok: () => boolean, ms = 3000) {
  const end = Date.now() + ms
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

test('lists tasks, follows events and starts an agent', async () => {
  const bridge = fakeBridge()
  const url = await bridge.listen()
  const host = mockHost({
    settings: { bridgeUrl: url, notify: 'important', agent: 'claude', view: 'terminal', claudePath: '/nonexistent/claude' },
    secrets: { token: TOKEN },
    results: {
      'project.list': { projects: [{ id: 'p1', name: 'site', kind: 'git', hostId: 'local', path: '/x' }], truncated: false },
      'workspace.create': { workspaceId: 'ws-1' }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    await until('the stream', bridge.connected)
    const data = () => host.data().storage as Record<string, any>
    assert.equal(data().tasks.length, 1)
    assert.equal(data().status.state, 'online')

    bridge.send(1, 'task.comment', {
      kind: 'comment',
      task: { id: 42, title: 'Починить вход', status: 'in_progress', chat_id: 420, url: 'u' },
      comment: { author: 'Иван', text: '[B]глянь[/B]' }
    })
    await until('the notification', () => host.callsOf('notifications.show').length === 1)
    assert.deepEqual(host.callsOf('notifications.show')[0], { title: 'Комментарий: #42 Починить вход', body: 'Иван: глянь' })
    assert.deepEqual(data().unseen, ['42'])
    assert.deepEqual(worker.posts.at(-1), { event: 'task.changed', payload: { id: '42', kind: 'comment' } })
    const bar = host.callsOf('statusBar.update').at(-1) as { text: string; tone: string }
    assert.equal(bar.text, 'Б24 1 · 1 нов.')

    // A title-only edit is not worth a notification in "important" mode.
    bridge.send(2, 'task.updated', {
      kind: 'updated', fields: ['title'],
      task: { id: 42, title: 'Починить вход в ЛК', status: 'in_progress', url: 'u' }
    })
    await until('the rename', () => data().tasks[0].title === 'Починить вход в ЛК')
    assert.equal(host.callsOf('notifications.show').length, 1)

    await worker.request('task.seen', { id: '42' })
    assert.deepEqual(data().unseen, [])

    const detail = await worker.request('task.detail', { id: '42' })
    assert.equal(detail.comments[0].author, 'Иван')

    assert.deepEqual(await worker.request('projects.list', {}), [{ id: 'p1', name: 'site', hostId: 'local' }])
    const r = await worker.request('task.start', { id: '42', projectId: 'p1', hostId: 'local' })
    assert.equal(r.workspaceId, 'ws-1')
    const create = host.callsOf('workspace.create')[0] as Record<string, string>
    assert.equal(create.name, 'pochinit-vhod', 'no model to ask: the transliterated title')
    assert.equal(create.agent, 'claude')
    assert.ok(create.prompt.includes('Форма падает') && create.prompt.includes('- Иван: Смотри логи'))
    assert.deepEqual(data().workspaces, { '42': 'ws-1' })

    // Closing removes it from the list.
    bridge.send(3, 'task.closed', { kind: 'closed', fields: ['status'], task: { id: 42, title: 'x', status: 'completed', url: 'u' } })
    await until('the close', () => data().tasks.length === 0)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    bridge.close()
  }
})

test('asks for a token when there is none', async () => {
  const host = mockHost({ settings: { bridgeUrl: 'http://127.0.0.1:9', tokenFile: '/nonexistent/token' } })
  const worker = await mountWorker(main, { host })
  try {
    await until('no_token', () => (host.data().storage as any).status?.state === 'no_token')
    const bar = host.callsOf('statusBar.update').at(-1) as { tooltip: string }
    assert.ok(bar.tooltip.includes('Нет токена'))
  } finally {
    await worker.deactivate()
  }
})

const ev = (kind: string, task: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  kind, task: { status: 'in_progress', url: 'u', ...task }, ...extra
})

async function setup(settings: Record<string, unknown> = {}) {
  const bridge = fakeBridge()
  const url = await bridge.listen()
  const host = mockHost({ settings: { bridgeUrl: url, notify: 'important', ...settings }, secrets: { token: TOKEN } })
  const worker = await mountWorker(main, { host })
  await until('the stream', bridge.connected)
  const data = () => host.data().storage as Record<string, any>
  return { bridge, host, worker, data }
}

test('reconnects when the stream goes silent', async () => {
  const saved = { ...main.timing }
  Object.assign(main.timing, { staleMs: 150, checkMs: 30 })
  const { bridge, worker } = await setup()
  try {
    // The fake never pings: the watchdog must drop the stream and reconnect.
    await until('a reconnect', () => bridge.events() >= 2)
    await until('the log', () => worker.logs.some((l) => l.includes('мост молчит')))
  } finally {
    Object.assign(main.timing, saved)
    await worker.deactivate()
    bridge.close()
  }
})

test('follows only the roles chosen in Settings', async () => {
  const { bridge, host, worker, data } = await setup({ roles: 'responsible' })
  try {
    // An accomplice task: the bridge reports it, the list ignores it.
    bridge.send(1, 'task.created', ev('created', { id: 77, title: 'чужая', responsible_id: 7, accomplices: [54] }))
    // A known task handed to someone else leaves the list (with a notification).
    bridge.send(2, 'task.updated', ev('updated', { id: 42, title: 'Починить вход', responsible_id: 7, accomplices: [54] }, { fields: ['responsible'] }))
    await until('the hand-over', () => data().tasks.length === 0)
    assert.deepEqual(host.callsOf('notifications.show').map((n: any) => n.title), ['Изменена задача: #42 Починить вход'])
    assert.deepEqual(data().unseen, [])
  } finally {
    await worker.deactivate()
    bridge.close()
  }
})

test('deferred tasks leave the list; their comments still notify', async () => {
  const { bridge, host, worker, data } = await setup()
  try {
    bridge.send(1, 'task.closed', ev('closed', { id: 42, title: 'Починить вход', status: 'deferred', responsible_id: 54 }, { fields: ['status'] }))
    await until('the deferral', () => data().tasks.length === 0)
    bridge.send(2, 'task.comment', ev('comment', { id: 42, title: 'Починить вход', status: 'deferred', responsible_id: 54 }, { comment: { author: 'Иван', text: 'а когда?' } }))
    await until('the comment', () => host.callsOf('notifications.show').length === 2)
    assert.equal(data().tasks.length, 0)
    assert.deepEqual(host.callsOf('notifications.show').map((n: any) => n.title), [
      'Задача отложена: #42 Починить вход',
      'Комментарий: #42 Починить вход'
    ])
    assert.deepEqual(data().unseen, [])
  } finally {
    await worker.deactivate()
    bridge.close()
  }
})

test('an event during a re-list is not lost', async () => {
  const { bridge, worker, data } = await setup()
  try {
    let release!: () => void
    bridge.hold(new Promise<void>((r) => (release = r)))
    const listed = worker.request('tasks.refresh', {})
    await until('the re-list request', () => bridge.seen.filter((x) => x.startsWith('GET /tasks')).length >= 2)
    bridge.send(1, 'task.updated', ev('updated', { id: 42, title: 'Новое название', responsible_id: 54 }, { fields: ['title'] }))
    await until('the event', () => data().tasks[0]?.title === 'Новое название')
    bridge.hold(null)
    release()
    await listed
    // /tasks answered with the old title, fetched before the event.
    assert.equal(data().tasks[0].title, 'Новое название')
  } finally {
    await worker.deactivate()
    bridge.close()
  }
})

test('a long task starts the agent with a short prompt and the full text in a file', async () => {
  const home = process.env.HOME
  process.env.HOME = await mkdtemp(`${tmpdir()}/b24-home-`)
  const bridge = fakeBridge()
  const url = await bridge.listen()
  bridge.describe('Очень длинное описание. '.repeat(1000))
  const host = mockHost({
    settings: { bridgeUrl: url, view: 'terminal', claudePath: '/nonexistent/claude' },
    secrets: { token: TOKEN },
    results: { 'workspace.create': { workspaceId: 'ws-2' } }
  })
  const worker = await mountWorker(main, { host })
  try {
    await until('the stream', bridge.connected)
    await worker.request('task.start', { id: '42', projectId: 'p1', hostId: 'local' })
    const { prompt } = host.callsOf('workspace.create')[0] as { prompt: string }
    assert.ok(prompt.length <= 4096)
    const file = `${process.env.HOME}/.cache/orca-bitrix-tasks/task-42.md`
    assert.ok(prompt.includes(file))
    assert.ok((await readFile(file, 'utf8')).length > 20_000)
    assert.deepEqual(worker.refusals, [])
  } finally {
    process.env.HOME = home
    await worker.deactivate()
    bridge.close()
  }
})

/** A stand-in for the orca CLI: records its arguments and prints \`answer\`. */
async function fakeCli(answer: unknown, exit = 0) {
  const dir = await mkdtemp(`${tmpdir()}/b24-cli-`)
  const cli = `${dir}/orca`
  await writeFile(`${dir}/answer.json`, JSON.stringify(answer))
  await writeFile(cli, `#!/bin/sh\nprintf '%s\\0' "$@" > "${dir}/args"\ncat "${dir}/answer.json"\nexit ${exit}\n`)
  await chmod(cli, 0o755)
  return { cli, args: async () => (await readFile(`${dir}/args`, 'utf8')).split('\0').slice(0, -1) }
}

/** A stand-in for `claude -p`: answers with a branch name. */
async function fakeClaude(answer: string) {
  const dir = await mkdtemp(`${tmpdir()}/b24-claude-`)
  const bin = `${dir}/claude`
  await writeFile(bin, `#!/bin/sh\necho '${answer}'\n`)
  await chmod(bin, 0o755)
  return bin
}

async function startWith(settings: Record<string, unknown>, hostId = 'local') {
  const bridge = fakeBridge()
  const url = await bridge.listen()
  const host = mockHost({
    settings: { bridgeUrl: url, claudePath: await fakeClaude('fix-login-entry'), ...settings } as never,
    secrets: { token: TOKEN },
    results: { 'workspace.create': { workspaceId: 'ws-term' }, 'workspace.list': { workspaces: [], truncated: false } }
  })
  const worker = await mountWorker(main, { host })
  await until('the stream', bridge.connected)
  const done = async () => {
    await worker.deactivate()
    bridge.close()
  }
  return {
    bridge,
    host,
    worker,
    done,
    start: (extra: Record<string, unknown> = {}) => worker.request('task.start', { id: '42', projectId: 'p1', hostId, ...extra } as never)
  }
}

test('starts the agent as a chat through the orca CLI', async () => {
  const { cli, args } = await fakeCli({
    ok: true,
    result: { launch: { worktreeId: 'p1::/w', outcome: { kind: 'structured', handle: 'h' } } }
  })
  const t = await startWith({ orcaCli: cli })
  try {
    assert.deepEqual(await t.start(), { workspaceId: 'p1::/w', surface: 'chat' })
    await until('the stage outcome', () => t.worker.posts.some((p) => p.event === 'task.stage'))
    assert.deepEqual(t.worker.posts.find((p) => p.event === 'task.stage')?.payload, { id: '42', stage: 'В РАБОТЕ' })
    assert.ok(t.bridge.seen.some((x) => x.startsWith('STAGE {"names":')))
    const a = await args()
    assert.deepEqual(a.slice(0, 6), ['worktree', 'create', '--repo', 'id:p1', '--name', 'fix-login-entry'])
    assert.equal(a[a.indexOf('--surface') + 1], 'chat')
    assert.ok(a[a.indexOf('--prompt') + 1].includes('Форма падает\n'), 'the prompt arrives as one argument')
    assert.equal(t.host.callsOf('workspace.create').length, 0)
  } finally {
    await t.done()
  }
})

test('reports a terminal fallback and a refusal without starting twice', async () => {
  const back = await fakeCli({
    ok: true,
    result: { launch: { worktreeId: 'w', outcome: { kind: 'terminal', handle: 'h' }, receipt: { detail: 'no chat here' } } }
  })
  const a = await startWith({ orcaCli: back.cli })
  try {
    assert.deepEqual(await a.start(), { workspaceId: 'w', surface: 'terminal', note: 'открыт терминал, а не чат: no chat here' })
  } finally {
    await a.done()
  }
  const refused = await fakeCli({ ok: false, error: { message: 'chat unsupported' } }, 1)
  const b = await startWith({ orcaCli: refused.cli })
  try {
    await b.start().then(
      () => assert.ok(false, 'must fail'),
      (e: Error) => assert.match(e.message, /chat unsupported/)
    )
    assert.equal(b.host.callsOf('workspace.create').length, 0)
    assert.ok(!b.bridge.seen.some((x) => x.startsWith('STAGE')), 'a failed start leaves the stage alone')
  } finally {
    await b.done()
  }
})

test('uses the terminal when there is no CLI or the project is remote', async () => {
  const a = await startWith({ orcaCli: '/nonexistent/orca' })
  try {
    const r = await a.start()
    assert.equal(r.surface, 'terminal')
    assert.match(String(r.note), /чат недоступен/)
    assert.equal(a.host.callsOf('workspace.create').length, 1)
  } finally {
    await a.done()
  }
  const b = await startWith({ orcaCli: '/nonexistent/orca' }, 'ssh:box')
  try {
    assert.deepEqual(await b.start(), { workspaceId: 'ws-term', surface: 'terminal' })
  } finally {
    await b.done()
  }
})

test('a task in work: linked, notified with its worktree, replied to', async () => {
  const bridge = fakeBridge()
  const url = await bridge.listen()
  const workspace = { id: 'identity:w1', kind: 'worktree', name: 'b24-42-login', project: 'site', projectId: 'p1', path: '/w/b24-42-login', branch: 'refs/heads/b24-42-login', hostId: 'local' }
  const host = mockHost({
    settings: { bridgeUrl: url },
    secrets: { token: TOKEN },
    results: { 'workspace.list': { workspaces: [workspace], truncated: false }, 'workspace.open': { opened: true } }
  })
  const worker = await mountWorker(main, { host })
  try {
    await until('the stream', bridge.connected)
    const data = () => host.data().storage as Record<string, any>
    await until('the links', () => data().links?.['42']?.length === 1)

    // A title edit is not "important", but this task has a worktree.
    bridge.send(1, 'task.updated', ev('updated', { id: 42, title: 'Новое', responsible_id: 54 }, { fields: ['title'] }))
    await until('the notification', () => host.callsOf('notifications.show').length === 1)
    assert.match((host.callsOf('notifications.show')[0] as { body: string }).body, /^\[b24-42-login\] /)

    await worker.request('workspace.show', { workspaceId: 'identity:w1' })
    assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: 'identity:w1' }])

    await worker.request('task.reply', { id: '42', text: '  готово  ' })
    assert.ok(bridge.seen.includes('BODY application/json {"dialog_id":"chat420","message":"готово"}'))
    await worker.request('task.reply', { id: '42', text: '   ' }).then(
      () => assert.ok(false, 'must fail'),
      (e: Error) => assert.match(e.message, /Пустое/)
    )
    assert.equal(bridge.seen.filter((x) => x === 'POST /send/message').length, 1)

    host.respond('workspace.list', { workspaces: [], truncated: false })
    await worker.emit('workspace.removed', { workspaceId: 'x', kind: 'worktree', path: '/w/b24-42-login' })
    assert.deepEqual(data().links, {})
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    bridge.close()
  }
})

test('the stage outcome follows the start; the switch turns moving off', async () => {
  const settings = { orcaCli: '/nonexistent/orca', view: 'terminal' }
  const a = await startWith(settings)
  try {
    const stages = () => a.worker.posts.filter((p) => p.event === 'task.stage').map((p) => p.payload)
    a.bridge.stage({ moved: false, reason: 'в проекте нет стадии' })
    await a.start()
    await until('the note', () => stages().length === 1)
    a.bridge.stage({ moved: true, stage: 'БЭКЭНД/В РАБОТЕ', previous: 'ФРОНТ/В РАБОТЕ' })
    await a.start()
    await until('the move', () => stages().length === 2)
    assert.deepEqual(stages(), [
      { id: '42', note: 'стадия не изменена: в проекте нет стадии' },
      { id: '42', stage: 'БЭКЭНД/В РАБОТЕ', previous: 'ФРОНТ/В РАБОТЕ' }
    ])
  } finally {
    await a.done()
  }
  const b = await startWith({ ...settings, moveStage: false } as never)
  try {
    await b.start()
    await new Promise((r) => setTimeout(r, 100))
    assert.ok(!b.bridge.seen.some((x) => x.startsWith('STAGE')))
  } finally {
    await b.done()
  }
})

test('a second press while the agent starts is refused', async () => {
  const slow = await fakeCli({ ok: true, result: { launch: { worktreeId: 'w', outcome: { kind: 'structured' } } } })
  const t = await startWith({ orcaCli: slow.cli })
  try {
    const first = t.start()
    await t.start().then(
      () => assert.ok(false, 'must be refused'),
      (e: Error) => assert.match(e.message, /уже запускается/)
    )
    await first
    await t.start() // free again once the first is done
  } finally {
    await t.done()
  }
})

test('an estimate notifies and the deadline is set only on request', async () => {
  const bridge = fakeBridge()
  const url = await bridge.listen()
  const host = mockHost({ settings: { bridgeUrl: url }, secrets: { token: TOKEN } })
  const worker = await mountWorker(main, { host })
  try {
    await until('the stream', bridge.connected)
    bridge.send(1, 'task.estimate', { task_id: 42, title: 'Починить вход', hours: 12, days: 2, deadline: '2026-12-03T19:00:00+03:00' })
    await until('the notification', () => host.callsOf('notifications.show').length === 1)
    assert.match((host.callsOf('notifications.show')[0] as { title: string }).title, /^Оценка: #42/)
    assert.deepEqual((host.data().storage as any).unseen, ['42'])
    assert.equal((host.data().storage as any).tasks.length, 1, 'an estimate does not change the list')
    assert.deepEqual(worker.posts.at(-1), { event: 'task.changed', payload: { id: '42', kind: 'estimate' } })

    const detail = await worker.request('task.detail', { id: '42' })
    assert.equal(detail.proposal?.hours, 12)
    assert.equal(detail.proposal?.preview.days, 2)
    assert.ok(!bridge.seen.some((x) => x.startsWith('DEADLINE')))

    await worker.request('deadline.preview', { id: '42', hours: 1.5 })
    assert.ok(bridge.seen.includes('GET /task/42/deadline?hours=1.5'))
    await worker.request('deadline.set', { id: '42', hours: 12, deadline: '2026-12-03T19:00:00+03:00' })
    assert.ok(bridge.seen.includes('DEADLINE {"hours":12,"deadline":"2026-12-03T19:00:00+03:00"}'))
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    bridge.close()
  }
})

test('the bridge address comes from the setting, then ~/.config/b24bridge/url', async () => {
  const home = process.env.HOME
  const dir = await mkdtemp(`${tmpdir()}/b24-url-`)
  process.env.HOME = dir
  await mkdir(`${dir}/.config/b24bridge`, { recursive: true })
  const bridge = fakeBridge()
  const real = await bridge.listen()
  const host = mockHost({ settings: { bridgeUrl: '' }, secrets: { token: TOKEN } })
  let worker: Awaited<ReturnType<typeof mountWorker>> | undefined
  try {
    // A file that names the real bridge wins over the built-in address.
    await writeFile(`${dir}/.config/b24bridge/url`, `${real}/\nignored\n`)
    worker = await mountWorker(main, { host })
    await until('the stream', bridge.connected)
    assert.equal((host.data().storage as any).status.state, 'online')
    await worker.deactivate()
    worker = undefined

    // The setting wins over the file.
    await writeFile(`${dir}/.config/b24bridge/url`, 'http://127.0.0.1:9\n')
    const set = mockHost({ settings: { bridgeUrl: real }, secrets: { token: TOKEN } })
    worker = await mountWorker(main, { host: set })
    await until('online', () => (set.data().storage as any).status?.state === 'online')
  } finally {
    process.env.HOME = home
    await worker?.deactivate()
    bridge.close()
  }
})

test('an agent on another computer: its server, the base branch, a numbered name on a clash, a remembered link', async () => {
  const dir = await mkdtemp(`${tmpdir()}/b24-multi-`)
  const cli = `${dir}/orca`
  await writeFile(`${dir}/answer.json`, JSON.stringify({ ok: true, result: { launch: { worktreeId: 'r::/m/fix-login-entry-2', outcome: { kind: 'structured' } } } }))
  await writeFile(`${dir}/clash.json`, JSON.stringify({ ok: false, error: { message: 'A worktree named "fix-login-entry" already exists' } }))
  await writeFile(
    cli,
    `#!/bin/sh\nn=$(cat "${dir}/n" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${dir}/n"\nprintf '%s\\0' "$@" > "${dir}/args-$n"\nif [ $n -eq 1 ]; then cat "${dir}/clash.json"; exit 1; fi\ncat "${dir}/answer.json"\n`
  )
  await chmod(cli, 0o755)
  const t = await startWith({ orcaCli: cli, baseBranch: 'origin/test' })
  try {
    const r = await t.start({ environment: 'Mini', projectName: 'webapp' })
    assert.deepEqual(r, { workspaceId: 'r::/m/fix-login-entry-2', surface: 'chat' })
    const args = async (n: number) => (await readFile(`${dir}/args-${n}`, 'utf8')).split('\0').slice(0, -1)
    const first = await args(1)
    const second = await args(2)
    assert.equal(first[first.indexOf('--name') + 1], 'fix-login-entry')
    assert.equal(second[second.indexOf('--name') + 1], 'fix-login-entry-2')
    assert.equal(second[second.indexOf('--environment') + 1], 'Mini')
    assert.equal(second[second.indexOf('--base-branch') + 1], 'origin/test')
    assert.ok(!second.includes('--activate'))
    assert.ok(second[second.indexOf('--prompt') + 1].includes('рабочая ветка уже создана от origin/test'))
    assert.equal(t.host.callsOf('workspace.create').length, 0, 'never the local terminal for another computer')
    const storage = t.host.data().storage as Record<string, any>
    assert.deepEqual(storage.remoteLinks['42'], { name: 'fix-login-entry-2', where: 'Mini', project: 'webapp' })
    assert.deepEqual(storage.links['42'], [{ workspaceId: '', name: 'fix-login-entry-2', project: 'webapp', where: 'Mini' }])
  } finally {
    await t.done()
  }
})

test('without the Orca CLI an agent on another computer is an error, not a local terminal', async () => {
  const t = await startWith({ orcaCli: '/nonexistent/orca' })
  try {
    await t.start({ environment: 'Mini' }).then(
      () => assert.ok(false, 'must fail'),
      (e: Error) => assert.match(e.message, /не найдена программа/)
    )
    assert.equal(t.host.callsOf('workspace.create').length, 0)
  } finally {
    await t.done()
  }
})

test('the servers and their projects come from the Orca CLI', async () => {
  const dir = await mkdtemp(`${tmpdir()}/b24-lists-`)
  const cli = `${dir}/orca`
  await writeFile(
    cli,
    `#!/bin/sh\ncase "$1 $2" in\n"environment list") echo '{"ok":true,"result":{"environments":[{"name":"Mini"},{"name":"main"}]}}';;\n"repo list") echo "{\\"ok\\":true,\\"result\\":{\\"repos\\":[{\\"id\\":\\"r1\\",\\"displayName\\":\\"webapp\\"}]},\\"env\\":\\"$4\\"}";;\nesac\n`
  )
  await chmod(cli, 0o755)
  const t = await startWith({ orcaCli: cli })
  try {
    assert.deepEqual(await t.worker.request('agents.where', {}), ['Mini', 'main'])
    assert.deepEqual(await t.worker.request('projects.list', { environment: 'Mini' }), [{ id: 'r1', name: 'webapp', hostId: null }])
  } finally {
    await t.done()
  }
})

test('an agent\'s result notifies, shows in the card and can be written by the person', async () => {
  const bridge = fakeBridge()
  const url = await bridge.listen()
  const host = mockHost({ settings: { bridgeUrl: url }, secrets: { token: TOKEN } })
  const worker = await mountWorker(main, { host })
  try {
    await until('the stream', bridge.connected)
    bridge.send(1, 'task.result', { task_id: 42, title: 'Починить вход', text: 'Готово: api.rb', branch: 'kits', by: 'agent' })
    await until('the notification', () => host.callsOf('notifications.show').length === 1)
    const n = host.callsOf('notifications.show')[0] as { title: string; body: string }
    assert.match(n.title, /^Готово: #42/)
    assert.match(n.body, /Готово: api\.rb Результат в карточке задачи\./)
    assert.deepEqual(worker.posts.at(-1), { event: 'task.changed', payload: { id: '42', kind: 'result' } })
    assert.deepEqual((host.data().storage as any).unseen, ['42'])

    const detail = await worker.request('task.detail', { id: '42' })
    assert.equal(detail.result?.text, 'Готово: api.rb')
    assert.equal(detail.bitrixResults?.[0].text, 'Старый')
    assert.deepEqual(await worker.request('result.post', { id: '42', text: 'для фронта' }), { comment_id: 777 })
    assert.ok(bridge.seen.includes('POSTRESULT {"text":"для фронта"}'))
    const saved = await worker.request('result.save', { id: '42', text: 'моя правка' })
    assert.equal(saved.by, 'user')
    assert.ok(bridge.seen.includes('RESULT {"text":"моя правка"}'))
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    bridge.close()
  }
})

test('a closed task is forgotten as running elsewhere; a deferred one is not', async () => {
  const bridge = fakeBridge()
  const url = await bridge.listen()
  const host = mockHost({
    settings: { bridgeUrl: url },
    secrets: { token: TOKEN },
    storage: { remoteLinks: { '42': { name: 'kits', where: 'Mini' }, '43': { name: 'other', where: 'Mini' } } }
  })
  const worker = await mountWorker(main, { host })
  try {
    await until('the stream', bridge.connected)
    const keys = () => Object.keys(((host.data().storage as Record<string, any>).remoteLinks ?? {}) as object).sort()
    bridge.send(1, 'task.closed', ev('closed', { id: 42, title: 'x', status: 'deferred', responsible_id: 54 }, { fields: ['status'] }))
    await until('the first event is handled', () => host.callsOf('notifications.show').length === 1)
    assert.deepEqual(keys(), ['42', '43'], 'deferred is not finished')
    bridge.send(2, 'task.closed', ev('closed', { id: 42, title: 'x', status: 'completed', responsible_id: 54 }, { fields: ['status'] }))
    await until('forgotten', () => keys().join() === '43')
  } finally {
    await worker.deactivate()
    bridge.close()
  }
})
