// The plugin's worker: keeps the task list in storage, follows b24bridge's
// /events stream, shows notifications and the status bar count, and starts
// an agent in a new worktree for a task.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import type { OrcaWorkerApi } from 'orca/worker'
import type { BridgeStatus, Project, Task } from '../src/protocol.ts'
import {
  agentPrompt,
  applyChange,
  fitList,
  fullTaskText,
  hasRole,
  notification,
  parseMessages,
  shouldNotify,
  SseParser,
  workspaceName,
  type Notify
} from './lib.ts'
import { chatArgs, createChatWorktree, NoCliError, orcaCliPath } from './chat.ts'

type Config = { url: string; token: string | null; roles: string; notify: Notify; agent: string }

let stop: AbortController | null = null

/** How long the /events stream may stay silent (the bridge pings every 25 s)
 *  before the worker drops it and reconnects. Tests shorten these. */
export const timing = { staleMs: 60_000, checkMs: 15_000 }

type ListOp = (list: Task[]) => Task[]

export default async function activate(orca: OrcaWorkerApi) {
  stop = new AbortController()
  const signal = stop.signal
  // Ids of tasks that changed since the person last opened them.
  let unseen = new Set<string>(((await orca.storage.get('unseen')) as string[] | null) ?? [])
  // The bridge account's user id, from /tasks; null until the first list.
  let me: string | null = null

  // Every write of `tasks` goes through this chain, so an event and a full
  // re-list never interleave their read-modify-write.
  let chain: Promise<unknown> = Promise.resolve()
  function withTasks<T>(fn: (list: Task[]) => Promise<T> | T): Promise<T> {
    const run = chain.then(async () => fn(((await orca.storage.get('tasks')) as Task[] | null) ?? []))
    chain = run.catch(() => undefined)
    return run
  }
  // Changes that arrive while a re-list is in flight, replayed on top of it:
  // the list it fetched may predate them.
  const recorders = new Set<ListOp[]>()

  /** Writes the list within Orca's storage limit; returns what was kept. */
  async function saveTasks(list: Task[]): Promise<Task[]> {
    const { tasks, dropped } = fitList(list)
    if (dropped) orca.log(`tasks: list too big for storage, ${dropped} oldest left out`)
    await orca.storage.set('tasks', tasks)
    return tasks
  }

  async function config(): Promise<Config> {
    const s = await orca.settings.get()
    const url = String(s.bridgeUrl || 'http://127.0.0.1:3077').replace(/\/+$/, '')
    let token = await orca.secrets.get('token').catch(() => null)
    if (!token) {
      const file = String(s.tokenFile || '~/.config/b24bridge/token').replace(/^~(?=\/|$)/, homedir())
      token = await readFile(file, 'utf8')
        .then((t) => t.split('\n')[0].trim() || null)
        .catch(() => null)
    }
    return {
      url,
      token,
      roles: String(s.roles || 'responsible,accomplice'),
      notify: (s.notify as Notify) || 'important',
      agent: String(s.agent || 'claude')
    }
  }

  async function api<T>(path: string, init: RequestInit = {}, cfg?: Config): Promise<T> {
    const c = cfg ?? (await config())
    if (!c.token) throw Object.assign(new Error('Нет токена b24bridge'), { code: 'no_token' })
    const res = await fetch(c.url + path, {
      ...init,
      headers: { Authorization: `Bearer ${c.token}`, ...(init.headers ?? {}) },
      signal: init.signal ?? AbortSignal.timeout(30_000)
    })
    const body = await res.text()
    if (!res.ok) {
      let msg = body
      try {
        const j = JSON.parse(body)
        msg = j.error_description || j.error || body
      } catch {}
      throw Object.assign(new Error(`b24bridge ${res.status}: ${msg}`), { status: res.status })
    }
    return JSON.parse(body) as T
  }

  async function setStatus(s: BridgeStatus) {
    const prev = ((await orca.storage.get('status')) as BridgeStatus | null) ?? null
    // Storage takes JSON only: drop keys set to undefined (a cleared message).
    const next = JSON.parse(JSON.stringify({ ...prev, ...s, message: s.message ?? null }))
    if (next.message === null) delete next.message
    await orca.storage.set('status', next)
    await updateStatusBar()
  }

  async function updateStatusBar() {
    const tasks = ((await orca.storage.get('tasks')) as Task[] | null) ?? []
    const st = ((await orca.storage.get('status')) as BridgeStatus | null)?.state
    const fresh = tasks.filter((t) => unseen.has(String(t.id))).length
    const params =
      st === 'online'
        ? {
            id: 'tasks',
            text: fresh ? `Б24 ${tasks.length} · ${fresh} нов.` : `Б24 ${tasks.length}`,
            tone: (fresh ? 'accent' : 'neutral') as 'accent' | 'neutral',
            icon: (fresh ? 'bell' : 'check') as 'bell' | 'check',
            tooltip: `Задачи Битрикс24: ${tasks.length} активных${fresh ? `, ${fresh} с изменениями` : ''}`
          }
        : {
            id: 'tasks',
            text: 'Б24 —',
            tone: 'warning' as const,
            icon: 'warning' as const,
            tooltip:
              st === 'no_token'
                ? 'Нет токена b24bridge: откройте панель «Задачи Битрикс24»'
                : st === 'logged_out'
                  ? 'b24bridge потерял сессию Битрикс24: обновите cookie'
                  : 'b24bridge недоступен'
          }
    await orca.host.call('statusBar.update', params).catch(() => undefined)
  }

  async function saveUnseen() {
    await orca.storage.set('unseen', [...unseen])
  }

  async function refresh(): Promise<number> {
    const cfg = await config()
    if (!cfg.token) {
      await setStatus({ state: 'no_token', message: 'Укажите API_TOKEN моста' })
      return 0
    }
    const missed: ListOp[] = []
    recorders.add(missed)
    let r: { tasks: Task[]; portal: string; user_id?: number }
    try {
      r = await api<{ tasks: Task[]; portal: string; user_id?: number }>(
        `/tasks?limit=200&roles=${encodeURIComponent(cfg.roles)}`,
        {},
        cfg
      )
    } catch (e) {
      recorders.delete(missed)
      throw e
    }
    if (r.user_id) me = String(r.user_id)
    const list = await withTasks(async () => {
      recorders.delete(missed)
      return saveTasks(missed.reduce((l, op) => op(l), r.tasks))
    })
    // Forget marks of tasks that left the list.
    const ids = new Set(list.map((t) => String(t.id)))
    unseen = new Set([...unseen].filter((id) => ids.has(id)))
    await saveUnseen()
    await setStatus({ state: 'online', syncedAt: Date.now(), portal: r.portal })
    return list.length
  }

  type Change = {
    kind: string
    task: Task
    fields?: string[]
    comment?: { author?: string; text: string } | null
  }

  async function onTaskEvent(c: Change) {
    const cfg = await config()
    const t = c.task
    const id = String(t.id)
    // The bridge reports every task where the account is responsible or
    // accomplice; the list shows only the roles chosen in Settings.
    // Without role data (an older bridge) there is nothing to judge by.
    const hasRoleData = t.responsible_id !== undefined
    const relevant = me === null || !hasRoleData || hasRole(t, me, cfg.roles)
    const op: ListOp = relevant ? (l) => applyChange(l, c.kind, t) : (l) => l.filter((x) => String(x.id) !== id)
    for (const r of recorders) r.push(op)
    const { before, after } = await withTasks(async (list) => {
      const next = await saveTasks(op(list))
      return { before: list.some((x) => String(x.id) === id), after: next.some((x) => String(x.id) === id) }
    })
    if (!relevant && !before) return // not a task this list follows
    if (after) unseen.add(id)
    else unseen.delete(id)
    await saveUnseen()
    await updateStatusBar()
    orca.panels.post('task.changed', { id, kind: c.kind })
    if (shouldNotify(cfg.notify, c.kind, c.fields)) {
      const n = notification(c.kind, t, c.fields, c.comment)
      await orca.host.call('notifications.show', n).catch((e) => orca.log(`notify: ${e}`))
    }
  }

  // Follows /events until the worker stops; reconnects with backoff.
  async function follow() {
    let delay = 1000
    let lastId = 0
    while (!signal.aborted) {
      const cfg = await config()
      if (!cfg.token) {
        await setStatus({ state: 'no_token', message: 'Укажите API_TOKEN моста' })
        await sleep(15_000, signal)
        continue
      }
      // One controller per connection: the watchdog aborts it when the
      // stream goes silent (a half-open TCP connection after sleep or a
      // network change never errors by itself), and stopping the worker too.
      const conn = new AbortController()
      const onStop = () => conn.abort()
      signal.addEventListener('abort', onStop, { once: true })
      let watchdog: ReturnType<typeof setInterval> | undefined
      try {
        await refresh()
        const res = await fetch(`${cfg.url}/events?types=task.*,session.*`, {
          headers: { Authorization: `Bearer ${cfg.token}`, Accept: 'text/event-stream' },
          signal: conn.signal
        })
        if (!res.ok || !res.body) throw new Error(`events: HTTP ${res.status}`)
        delay = 1000
        lastId = 0
        const parser = new SseParser()
        const decoder = new TextDecoder()
        let alive = Date.now()
        watchdog = setInterval(() => {
          if (Date.now() - alive > timing.staleMs)
            conn.abort(new Error(`мост молчит дольше ${Math.round(timing.staleMs / 1000)} с, переподключение`))
        }, timing.checkMs)
        try {
          for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
            alive = Date.now()
            for (const ev of parser.push(decoder.decode(chunk, { stream: true }))) {
              const id = Number(ev.id)
              if (lastId && id > lastId + 1) {
                orca.log(`events: missed ${id - lastId - 1}, re-listing`)
                await refresh().catch(() => undefined)
              }
              if (id) lastId = id
              if (ev.event.startsWith('task.')) {
                await onTaskEvent(JSON.parse(ev.data)).catch((e) => orca.log(`task event: ${e}`))
              } else if (ev.event === 'session.logged_out') {
                await setStatus({ state: 'logged_out', message: 'Мост потерял сессию Битрикс24' })
              } else if (ev.event === 'session.restored') {
                await refresh().catch(() => undefined)
              }
            }
          }
        } finally {
          clearInterval(watchdog)
        }
        throw new Error('поток событий закрыт')
      } catch (e) {
        clearInterval(watchdog)
        if (signal.aborted) return
        const err = (conn.signal.aborted && conn.signal.reason instanceof Error ? conn.signal.reason : e) as Error & {
          code?: string
          status?: number
        }
        orca.log(`events: ${err.message ?? err}`)
        await setStatus(
          err.status === 503
            ? { state: 'logged_out', message: 'Мост потерял сессию Битрикс24: обновите cookie' }
            : err.status === 401
              ? { state: 'no_token', message: 'Токен не подошёл' }
              : { state: 'offline', message: String(err.message ?? err) }
        )
        await sleep(delay, signal)
        delay = Math.min(delay * 2, 60_000)
      } finally {
        signal.removeEventListener('abort', onStop)
      }
    }
  }

  orca.panels.handle('tasks.refresh', async () => ({ count: await refresh() }))

  orca.panels.handle('task.seen', async ({ id }) => {
    if (unseen.delete(String(id))) {
      await saveUnseen()
      await updateStatusBar()
    }
    return null
  })

  orca.panels.handle('task.detail', async ({ id }) => {
    const task = await api<Task>(`/task/${encodeURIComponent(id)}`)
    let comments: ReturnType<typeof parseMessages> = []
    if (task.chat_id) {
      const raw = await api<unknown>(`/chat/chat${task.chat_id}/messages?limit=30`).catch(() => null)
      comments = raw ? parseMessages(raw) : []
    }
    return { task, comments }
  })

  orca.panels.handle('projects.list', async () => {
    const r = await orca.host.call('project.list', {})
    const projects: Project[] = r.projects
      .filter((p) => p.kind === 'git' && !p.hidden)
      .map((p) => ({ id: p.id, name: p.name, hostId: p.hostId }))
    return projects
  })

  orca.panels.handle('task.start', async ({ id, projectId, hostId }) => {
    const cfg = await config()
    const task = await api<Task>(`/task/${encodeURIComponent(id)}`, {}, cfg)
    let comments: ReturnType<typeof parseMessages> = []
    if (task.chat_id) {
      const raw = await api<unknown>(`/chat/chat${task.chat_id}/messages?limit=30`, {}, cfg).catch(() => null)
      comments = raw ? parseMessages(raw) : []
    }
    // A long task does not fit in the prompt: leave the full text in a file
    // the agent can read (only when the workspace is on this machine).
    let { prompt, truncated } = agentPrompt(task, comments)
    if (truncated && (!hostId || hostId === 'local')) {
      const dir = `${homedir()}/.cache/orca-bitrix-tasks`
      const file = `${dir}/task-${Number(task.id)}.md`
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 })
        await writeFile(file, fullTaskText(task, comments), { mode: 0o600 })
        prompt = agentPrompt(task, comments, file).prompt
      } catch (e) {
        orca.log(`task ${task.id}: full text not saved: ${e}`)
      }
    }
    const settings = await orca.settings.get()
    const name = workspaceName(String(task.id), task.title)
    let started: { workspaceId: string; surface: 'chat' | 'terminal'; note?: string } | null = null
    let note: string | undefined
    // Chats open only for projects on this machine.
    if (settings.view !== 'terminal' && (!hostId || hostId === 'local')) {
      const cli = orcaCliPath(String(settings.orcaCli ?? ''), process.execPath)
      try {
        const r = await createChatWorktree(cli, chatArgs({ projectId, name, agent: cfg.agent, prompt }))
        started = { workspaceId: r.worktreeId, surface: r.surface, note: r.note }
      } catch (e) {
        // Only when nothing ran may the terminal be tried instead.
        if (!(e instanceof NoCliError)) throw e
        orca.log(`chat: ${e.message}`)
        note = `чат недоступен (${e.message}), открыт терминал`
      }
    }
    if (!started) {
      const r = await orca.host.call('workspace.create', {
        projectId,
        ...(hostId ? { hostId } : {}),
        name,
        agent: cfg.agent,
        prompt,
        open: true
      })
      started = { workspaceId: r.workspaceId, surface: 'terminal', note }
    }
    const links = ((await orca.storage.get('workspaces')) as Record<string, string> | null) ?? {}
    links[String(task.id)] = started.workspaceId
    await orca.storage.set('workspaces', links)
    // Panel answers are JSON: no undefined keys.
    return {
      workspaceId: started.workspaceId,
      surface: started.surface,
      ...(started.note ? { note: started.note } : {})
    }
  })

  orca.panels.handle('token.save', async ({ token }) => {
    const t = token.trim()
    if (t) await orca.secrets.set('token', t)
    else await orca.secrets.delete('token')
    await refresh().catch(async (e) => {
      const err = e as Error & { status?: number }
      await setStatus(
        err.status === 401 ? { state: 'no_token', message: 'Токен не подошёл' } : { state: 'offline', message: err.message }
      )
    })
    return ((await orca.storage.get('status')) as BridgeStatus) ?? { state: 'connecting' }
  })

  orca.commands.register('bitrix.refresh', async () => {
    const n = await refresh()
    return `Задач Битрикс24: ${n}`
  })

  orca.settings.onDidChange(() => void refresh().catch(() => undefined))

  await setStatus({ state: 'connecting' })
  void follow()
}

export async function deactivate() {
  stop?.abort()
}

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true })
  })
}
