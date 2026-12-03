// The plugin's worker: keeps the task list in storage, follows b24bridge's
// /events stream, shows notifications and the status bar count, and starts
// an agent in a new worktree for a task.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import type { OrcaWorkerApi } from 'orca/worker'
import type { BitrixResult, BridgeStatus, Estimate, Links, Project, Proposal, Task, TaskResult } from '../src/protocol.ts'
import {
  agentPrompt,
  applyChange,
  estimateNotification,
  finishLines,
  fitList,
  fullTaskText,
  hasRole,
  linkedNotification,
  notification,
  notifyMode,
  parseMessages,
  shouldNotify,
  SseParser,
  stageNames,
  repoRules,
  resultNotification,
  type Notify
} from './lib.ts'
import { chatArgs, createChatWorktree, NoCliError, orcaCliPath, orcaJson } from './chat.ts'
import { englishName } from './naming.ts'
import { computeLinks, type Remote } from './links.ts'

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

  /** Rebuilds `links` from Orca's worktrees; on failure the last ones stay. */
  async function syncLinks(): Promise<Links> {
    try {
      const r = await orca.host.call('workspace.list', {})
      const remembered = ((await orca.storage.get('workspaces')) as Record<string, string> | null) ?? {}
      const remote = ((await orca.storage.get('remoteLinks')) as Remote | null) ?? {}
      const links = computeLinks(r.workspaces, remembered, remote)
      await orca.storage.set('links', links)
      return links
    } catch (e) {
      orca.log(`links: ${e}`)
      return ((await orca.storage.get('links')) as Links | null) ?? {}
    }
  }

  /** The setting, else the first line of ~/.config/b24bridge/url (which
   *  `b24bridge mcp` reads too), else a bridge on this computer. */
  async function bridgeUrl(setting: string): Promise<string> {
    if (setting.trim()) return setting.trim()
    const fromFile = await readFile(`${homedir()}/.config/b24bridge/url`, 'utf8')
      .then((t) => t.split('\n')[0].trim())
      .catch(() => '')
    return /^https?:\/\/\S+$/.test(fromFile) ? fromFile : 'http://127.0.0.1:3077'
  }

  async function config(): Promise<Config> {
    const s = await orca.settings.get()
    const url = (await bridgeUrl(String(s.bridgeUrl ?? ''))).replace(/\/+$/, '')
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
    await syncLinks()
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
    if (c.kind === 'closed' && t.status !== 'deferred') {
      // The work is over: forget where it ran (the worktree itself stays).
      const remote = ((await orca.storage.get('remoteLinks')) as Remote | null) ?? {}
      if (remote[id]) {
        delete remote[id]
        await orca.storage.set('remoteLinks', remote)
      }
    }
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
    const link = (await syncLinks())[id]?.[0]
    if (shouldNotify(notifyMode(cfg.notify, Boolean(link)), c.kind, c.fields)) {
      const plain = notification(c.kind, t, c.fields, c.comment)
      const n = link ? linkedNotification(plain, c.kind, t.status, link.name) : plain
      await orca.host.call('notifications.show', n).catch((e) => orca.log(`notify: ${e}`))
    }
  }

  /** An agent proposed an estimate: tell the person, who sets the deadline. */
  async function onEstimate(e: Estimate & { task_id: number; title?: string }) {
    const cfg = await config()
    const id = String(e.task_id)
    const listed = await withTasks((list) => list.some((t) => String(t.id) === id))
    if (listed) {
      unseen.add(id)
      await saveUnseen()
      await updateStatusBar()
    }
    orca.panels.post('task.changed', { id, kind: 'estimate' })
    if (cfg.notify !== 'off') {
      await orca.host.call('notifications.show', estimateNotification(e)).catch((err) => orca.log(`notify: ${err}`))
    }
  }

  /** An agent saved the result of a task: tell the person. */
  async function onResult(e: { task_id: number; title?: string; text: string }) {
    const cfg = await config()
    const id = String(e.task_id)
    const listed = await withTasks((list) => list.some((t) => String(t.id) === id))
    if (listed) {
      unseen.add(id)
      await saveUnseen()
      await updateStatusBar()
    }
    orca.panels.post('task.changed', { id, kind: 'result' })
    if (cfg.notify !== 'off') {
      await orca.host.call('notifications.show', resultNotification(e)).catch((err) => orca.log(`notify: ${err}`))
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
              if (ev.event === 'task.result') {
                await onResult(JSON.parse(ev.data)).catch((e) => orca.log(`result: ${e}`))
              } else if (ev.event === 'task.estimate') {
                await onEstimate(JSON.parse(ev.data)).catch((e) => orca.log(`estimate: ${e}`))
              } else if (ev.event.startsWith('task.')) {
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
    // An older bridge has no proposals: the card then shows none.
    const p = await api<{ estimate: { hours: number; note?: string } | null; preview?: Estimate }>(
      `/task/${encodeURIComponent(id)}/estimate`
    ).catch(() => null)
    const proposal: Proposal | undefined =
      p?.estimate && p.preview
        ? { hours: p.estimate.hours, preview: p.preview, ...(p.estimate.note ? { note: p.estimate.note } : {}) }
        : undefined
    const res = await api<{ result: TaskResult | null }>(`/task/${encodeURIComponent(id)}/result`).catch(() => null)
    // What the task's own result block in Bitrix24 holds (an older bridge: nothing).
    const bx = await api<{ results: BitrixResult[] }>(`/task/${encodeURIComponent(id)}/results`).catch(() => null)
    return {
      task,
      comments,
      ...(proposal ? { proposal } : {}),
      ...(res?.result ? { result: res.result } : {}),
      ...(bx?.results?.length ? { bitrixResults: bx.results } : {})
    }
  })

  // Only a press in the panel reaches this; agents have no tool for it.
  orca.panels.handle('result.post', async ({ id, text }) =>
    api<{ comment_id: number }>(`/task/${encodeURIComponent(id)}/results`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text })
    })
  )

  // The person's own words for the result block.
  orca.panels.handle('result.save', async ({ id, text }) => {
    const r = await api<{ result: TaskResult }>(`/task/${encodeURIComponent(id)}/result`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text })
    })
    return r.result
  })

  orca.panels.handle('deadline.preview', async ({ id, hours }) =>
    api<Estimate>(`/task/${encodeURIComponent(id)}/deadline?hours=${encodeURIComponent(hours)}`)
  )

  // Only a press in the panel reaches this; agents have no tool for it.
  orca.panels.handle('deadline.set', async ({ id, hours, deadline }) =>
    api<Estimate>(`/task/${encodeURIComponent(id)}/deadline`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hours, deadline })
    })
  )

  const cliPath = async () => orcaCliPath(String((await orca.settings.get()).orcaCli ?? ''), process.execPath)

  /** Paired Orca servers an agent can run on, by name. */
  orca.panels.handle('agents.where', async () => {
    try {
      const r = await orcaJson<{ environments: { name: string }[] }>(await cliPath(), ['environment', 'list'])
      return r.environments.map((e) => e.name)
    } catch (e) {
      orca.log(`environments: ${e}`)
      return []
    }
  })

  orca.panels.handle('projects.list', async ({ environment }) => {
    if (environment) {
      const r = await orcaJson<{ repos: { id: string; displayName: string; kind?: string }[] }>(await cliPath(), [
        'repo', 'list', '--environment', environment
      ])
      return r.repos.filter((p) => p.kind !== 'folder').map((p) => ({ id: p.id, name: p.displayName, hostId: null }))
    }
    const r = await orca.host.call('project.list', {})
    const projects: Project[] = r.projects
      .filter((p) => p.kind === 'git' && !p.hidden)
      .map((p) => ({ id: p.id, name: p.name, hostId: p.hostId }))
    return projects
  })

  // Tasks whose agent is being started: a second press must not start another.
  const startingTasks = new Set<string>()

  orca.panels.handle('task.start', async (input) => {
    const id = String(input.id)
    if (startingTasks.has(id)) {
      throw Object.assign(new Error('Агент по этой задаче уже запускается, подождите'), { code: 'conflict' })
    }
    startingTasks.add(id)
    try {
      return await startTask(input)
    } finally {
      startingTasks.delete(id)
    }
  })

  async function startTask({
    id,
    projectId,
    projectName,
    hostId,
    environment
  }: {
    id: string
    projectId: string
    projectName?: string
    hostId?: string | null
    environment?: string
  }) {
    const cfg = await config()
    const settings = await orca.settings.get()
    const base = String(settings.baseBranch ?? '').trim()
    const task = await api<Task>(`/task/${encodeURIComponent(id)}`, {}, cfg)
    let comments: ReturnType<typeof parseMessages> = []
    if (task.chat_id) {
      const raw = await api<unknown>(`/chat/chat${task.chat_id}/messages?limit=30`, {}, cfg).catch(() => null)
      comments = raw ? parseMessages(raw) : []
    }
    const rules = base ? repoRules(base) : undefined
    const reviewer = String(settings.reviewer ?? 'Ревьюер').trim()
    const finish = finishLines(task, reviewer, String(settings.reviewerHost ?? '').trim(), environment ?? '')
    // A long task does not fit in the prompt: leave the full text in a file
    // the agent can read (only when the workspace is on this machine).
    let { prompt, truncated } = agentPrompt(task, comments, undefined, rules, finish)
    if (truncated && !environment && (!hostId || hostId === 'local')) {
      const dir = `${homedir()}/.cache/orca-bitrix-tasks`
      const file = `${dir}/task-${Number(task.id)}.md`
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 })
        await writeFile(file, fullTaskText(task, comments), { mode: 0o600 })
        prompt = agentPrompt(task, comments, file, rules, finish).prompt
      } catch (e) {
        orca.log(`task ${task.id}: full text not saved: ${e}`)
      }
    }
    const name = await englishName(task.title, String(settings.claudePath ?? ''))
    let started: { workspaceId: string; surface: 'chat' | 'terminal'; note?: string; name: string } | null = null
    let note: string | undefined
    // Chats open for projects on this machine, and on a paired Orca server.
    if (environment || (settings.view !== 'terminal' && (!hostId || hostId === 'local'))) {
      const cli = await cliPath()
      try {
        // A name taken by an earlier branch gets a number.
        for (let n = 1; ; n++) {
          const tryName = n === 1 ? name : `${name}-${n}`
          try {
            const r = await createChatWorktree(
              cli,
              chatArgs({ projectId, name: tryName, agent: cfg.agent, prompt, environment, base })
            )
            started = { workspaceId: r.worktreeId, surface: r.surface, note: r.note, name: tryName }
            break
          } catch (e) {
            if (n >= 4 || !/already exists|already in use|exists/i.test((e as Error).message)) throw e
          }
        }
      } catch (e) {
        // Only when nothing ran may the terminal be tried instead.
        if (!(e instanceof NoCliError) || environment) throw e
        orca.log(`chat: ${e.message}`)
        note = `чат недоступен (${e.message}), открыт терминал`
      }
    }
    if (!started) {
      const r = await orca.host.call('workspace.create', {
        projectId,
        ...(hostId ? { hostId } : {}),
        name,
        ...(base ? { baseBranch: base } : {}),
        agent: cfg.agent,
        prompt,
        open: true
      })
      started = { workspaceId: r.workspaceId, surface: 'terminal', note, name }
    }
    const links = ((await orca.storage.get('workspaces')) as Record<string, string> | null) ?? {}
    links[String(task.id)] = started.workspaceId
    await orca.storage.set('workspaces', links)
    if (environment) {
      const remote = ((await orca.storage.get('remoteLinks')) as Remote | null) ?? {}
      remote[String(task.id)] = { name: started.name, where: environment, ...(projectName ? { project: projectName } : {}) }
      await orca.storage.set('remoteLinks', remote)
    }
    await syncLinks()
    // Not awaited: the panel stops waiting after two minutes, and the worktree
    // exists already. The outcome follows as `task.stage`.
    if (settings.moveStage !== false) {
      const taskId = String(task.id)
      void moveStage(taskId, String(settings.workStages ?? ''), cfg).then((r) =>
        orca.panels.post('task.stage', { id: taskId, ...r })
      )
    }
    // Panel answers are JSON: no undefined keys.
    return {
      workspaceId: started.workspaceId,
      surface: started.surface,
      ...(started.note ? { note: started.note } : {})
    }
  }

  /** Marks the task as being worked on. The agent already runs, so a failure
   *  is only reported. */
  async function moveStage(
    id: string,
    setting: string,
    cfg: Config
  ): Promise<{ stage?: string; previous?: string; note?: string }> {
    try {
      const r = await api<{ moved: boolean; stage?: string; previous?: string; reason?: string }>(
        `/task/${encodeURIComponent(id)}/stage`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ names: stageNames(setting) })
        },
        cfg
      )
      if (r.moved || r.reason === 'уже на этой стадии') {
        return { ...(r.stage ? { stage: r.stage } : {}), ...(r.previous ? { previous: r.previous } : {}) }
      }
      return { note: `стадия не изменена: ${r.reason ?? 'причина неизвестна'}` }
    } catch (e) {
      orca.log(`task ${id}: stage: ${e}`)
      return { note: `стадия не изменена: ${(e as Error).message}` }
    }
  }

  orca.panels.handle('links.sync', async () => {
    await syncLinks()
    return null
  })

  orca.panels.handle('workspace.show', async ({ workspaceId }) => {
    await orca.host.call('workspace.open', { workspaceId })
    return null
  })

  // The person's own words, sent to the task chat as them.
  orca.panels.handle('task.reply', async ({ id, text }) => {
    const message = text.trim()
    if (!message) throw Object.assign(new Error('Пустое сообщение'), { code: 'invalid_params' })
    const cfg = await config()
    // The chat comes from the bridge, not from the caller.
    const task = await api<Task>(`/task/${encodeURIComponent(id)}`, {}, cfg)
    if (!task.chat_id) throw new Error('У задачи нет чата')
    await api(
      '/send/message',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dialog_id: `chat${task.chat_id}`, message })
      },
      cfg
    )
    return null
  })

  orca.events.on('workspace.created', async () => void (await syncLinks()))
  orca.events.on('workspace.removed', async () => void (await syncLinks()))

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
