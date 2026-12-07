// The "Задачи Битрикс24" panel: the list the worker keeps in storage, a task
// card with comments, and "Взять в работу", which asks the worker to create a
// worktree and start the agent there.
import {
  atom,
  Badge,
  Button,
  Callout,
  Collapsible,
  derived,
  EmptyState,
  Heading,
  IconButton,
  Input,
  KeyValue,
  Link,
  List,
  ListItem,
  Markdown,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Skeleton,
  Stack,
  Text,
  Textarea,
  update,
  type PanelContext
} from 'orca'
import { formatDate, statusWord } from '../worker/lib.ts'
import type { BitrixResult, BridgeStatus, Comment, Estimate, Links, Project, Proposal, Task, TaskDetail, TaskResult } from './protocol.ts'
import { checkCount, checkRows,
  filterTasks,
  groupComments,
  isLong,
  isMentionOnly,
  isOverdue,
  parseHours,
  shortenLinks,
  stageLine,
  type View
} from './view.ts'

const tasks = atom<Task[]>('tasks', [], { persist: 'storage' })
const status = atom<BridgeStatus | null>('status', null, { persist: 'storage' })
const unseen = atom<string[]>('unseen', [], { persist: 'storage' })

const view = atom<View>('view', 'active', { persist: 'plugin' })
const query = atom('query', '')
const selected = atom<string | null>('selected', null)
const detail = atom<TaskDetail | null>(null)
const detailError = atom<string | null>(null)
const projects = atom<Project[] | null>(null)
/** Paired Orca servers an agent can run on; null until asked. */
const servers = atom<string[] | null>(null)
/** Where the agent runs: a server's name, empty for this computer. */
const where = atom<string>('where', '', { persist: 'plugin' })
const projectId = atom<string>('projectId', '', { persist: 'plugin' })
const busy = atom(false)
/** A worktree is being created; apart from `busy`, so a list refresh does not block the button. */
const starting = atom(false)
const notice = atom<{ tone: 'success' | 'danger'; text: string; at: number } | null>(null)
const tokenDraft = atom('')
const links = atom<Links>('links', {}, { persist: 'storage' })
/** Unsent messages to task chats, by task id. */
const drafts = atom<Record<string, string>>('drafts', {})
const sending = atom(false)
type Result = { id: string; tone: 'success' | 'danger'; text: string }
const replyResult = atom<Result | null>(null)
const resultNote = atom<Result | null>(null)
/** The stage outcome of the last start. */
const stageResult = atom<Result | null>(null)
// The deadline block of the open task.
const hours = atom('')
const estimate = atom<Estimate | null>(null)
const proposal = atom<Proposal | null>(null)
const deadlineBusy = atom(false)
// The result block of the open task.
const resultText = atom('')
const saved = atom<TaskResult | null>(null)
const resultBusy = atom(false)
const deadlineResult = atom<Result | null>(null)

/** Read while drawing a card, so that becoming visible redraws it. */
let visibility: PanelContext['visible'] | null = null
/** From setup: whether the person can see the panel. */
let panelVisible: { current: () => boolean } = { current: () => true }
/** A task that changed while the panel was hidden: still unread. */
let unreadOpen: string | null = null

/** Marks a task read only when the person can see it. */
function markSeen(id: string) {
  if (!panelVisible.current()) {
    unreadOpen = id
    return
  }
  unreadOpen = null
  void plugin.request('task.seen', { id }).catch(() => undefined)
}

/** Shows the saved result, unless the person is typing in the block. */
function applyResult(r: TaskResult | undefined) {
  const before = read(saved)
  const untouched = read(resultText) === '' || (before !== null && read(resultText) === before.text)
  set(saved, r ?? null)
  if (untouched) set(resultText, r?.text ?? '')
}

/** Shows the agent's proposal, unless the person is typing their own hours. */
function applyProposal(p: Proposal | undefined) {
  const before = read(proposal)
  const untouched = read(hours) === '' || (before !== null && read(hours) === String(before.hours))
  set(proposal, p ?? null)
  if (p && untouched) {
    set(hours, String(p.hours))
    set(estimate, p.preview)
  }
}

const visible = derived(() => filterTasks(read(tasks), read(view), read(query), Date.now()))

const views: { value: View; label: string }[] = [
  { value: 'active', label: 'Все' },
  { value: 'queue', label: 'Бэку' },
  { value: 'in_progress', label: 'В работе' },
  { value: 'overdue', label: 'Просрочены' },
  { value: 'review', label: 'На контроле' }
]
/** The filter with how many tasks each choice shows. */
const viewOptions = derived(() =>
  views.map((v) => ({
    value: v.value,
    label: `${v.label} (${filterTasks(read(tasks), v.value, '', Date.now()).length})`
  }))
)

async function refresh() {
  set(busy, true)
  set(notice, null)
  try {
    await plugin.request('tasks.refresh', {})
  } catch (e) {
    fail(message(e))
  } finally {
    set(busy, false)
  }
}

/** The open task again, without blanking the card (new comments). */
async function reload(id: string) {
  markSeen(id)
  try {
    const d = await plugin.request('task.detail', { id })
    if (read(selected) !== id) return
    set(detail, d)
    applyProposal(d.proposal)
    applyResult(d.result)
  } catch {
    // The card keeps what it had; the status line reports a lost bridge.
  }
}

function draftOf(id: string | null): string {
  return (id && read(drafts)[id]) || ''
}

async function sendReply() {
  const id = read(selected)
  const text = draftOf(id).trim()
  if (!id || !text || read(sending)) return
  set(sending, true)
  set(replyResult, null)
  try {
    await plugin.request('task.reply', { id, text })
    update(drafts, (all) => ({ ...all, [id]: '' }))
    set(replyResult, { id, tone: 'success', text: 'Отправлено в чат задачи' })
    if (read(selected) === id) await reload(id)
  } catch (e) {
    // The draft stays for another try.
    set(replyResult, { id, tone: 'danger', text: message(e) })
  } finally {
    set(sending, false)
  }
}

async function showWorkspace(workspaceId: string) {
  set(notice, null)
  try {
    await plugin.request('workspace.show', { workspaceId })
  } catch (e) {
    fail(message(e))
    void plugin.request('links.sync', {}).catch(() => undefined)
  }
}

/** Writes the text into the task's own "Результат" block in Bitrix24. */
async function postResult() {
  const id = read(selected)
  const text = read(resultText).trim()
  if (!id || !text || read(resultBusy)) return
  set(resultBusy, true)
  set(resultNote, null)
  try {
    await plugin.request('result.post', { id, text })
    set(resultNote, { id, tone: 'success', text: 'Записано в «Результат» задачи в Битриксе' })
    if (read(selected) === id) await reload(id)
  } catch (e) {
    set(resultNote, { id, tone: 'danger', text: message(e) })
  } finally {
    set(resultBusy, false)
  }
}

async function saveResult() {
  const id = read(selected)
  const text = read(resultText).trim()
  if (!id || !text || read(resultBusy)) return
  set(resultBusy, true)
  set(resultNote, null)
  try {
    const r = await plugin.request('result.save', { id, text })
    set(resultNote, { id, tone: 'success', text: 'Результат сохранён' })
    if (read(selected) === id) {
      set(saved, r)
      set(resultText, r.text)
    }
  } catch (e) {
    // The text stays for another try.
    set(resultNote, { id, tone: 'danger', text: message(e) })
  } finally {
    set(resultBusy, false)
  }
}

async function calculate() {
  const id = read(selected)
  const n = parseHours(read(hours))
  if (!id || n === null || read(deadlineBusy)) return
  set(deadlineBusy, true)
  set(deadlineResult, null)
  try {
    const e = await plugin.request('deadline.preview', { id, hours: n })
    if (read(selected) === id && parseHours(read(hours)) === n) set(estimate, e)
  } catch (e) {
    set(deadlineResult, { id, tone: 'danger', text: message(e) })
  } finally {
    set(deadlineBusy, false)
  }
}

async function setDeadline() {
  const id = read(selected)
  const e = read(estimate)
  if (!id || !e || read(deadlineBusy)) return
  set(deadlineBusy, true)
  set(deadlineResult, null)
  try {
    const r = await plugin.request('deadline.set', { id, hours: e.hours, deadline: e.deadline })
    if (r.set) {
      set(deadlineResult, { id, tone: 'success', text: `Крайний срок поставлен: ${formatDate(r.deadline)}` })
      await reload(id)
      return
    }
    if (read(selected) === id) set(estimate, r)
    set(deadlineResult, { id, tone: 'danger', text: `Срок не поставлен: ${r.reason ?? 'причина неизвестна'}` })
  } catch (err) {
    set(deadlineResult, { id, tone: 'danger', text: message(err) })
  } finally {
    set(deadlineBusy, false)
  }
}

async function open(id: string) {
  if (read(selected) !== id) {
    set(hours, '')
    set(estimate, null)
    set(proposal, null)
    set(resultText, '')
    set(saved, null)
  }
  set(selected, id)
  void plugin.request('links.sync', {}).catch(() => undefined)
  set(detail, null)
  set(detailError, null)
  set(notice, null)
  markSeen(id)
  try {
    const d = await plugin.request('task.detail', { id })
    set(detail, d)
    applyProposal(d.proposal)
    applyResult(d.result)
  } catch (e) {
    set(detailError, message(e))
  }
  if (read(servers) === null) {
    try {
      const names = await plugin.request('agents.where', {})
      set(servers, names)
      // A remembered server that is gone: back to this computer.
      if (read(where) && !names.includes(read(where))) set(where, '')
    } catch {
      set(servers, [])
    }
  }
  if (read(projects) === null) await loadProjects()
}

async function loadProjects() {
  set(projects, null)
  const env = read(where)
  try {
    const ps = await plugin.request('projects.list', env ? { environment: env } : {})
    if (read(where) !== env) return // another choice came meanwhile
    set(projects, ps)
    if (!ps.some((p) => p.id === read(projectId)) && ps[0]) set(projectId, ps[0].id)
  } catch (e) {
    if (read(where) !== env) return
    set(projects, [])
    fail(`Проекты не загрузились: ${message(e)}`)
  }
}

async function chooseWhere(v: string) {
  set(where, v)
  set(projectId, '')
  await loadProjects()
}

async function start() {
  const d = read(detail)
  const p = read(projects)?.find((x) => x.id === read(projectId))
  if (!d || !p || read(starting)) return
  set(starting, true)
  set(notice, null)
  set(stageResult, null)
  try {
    const env = read(where)
    const r = await plugin.request(
      'task.start',
      { id: String(d.task.id), projectId: p.id, projectName: p.name, hostId: p.hostId, ...(env ? { environment: env } : {}) },
      { timeoutMs: 120_000 }
    )
    const how = r.surface === 'chat' ? ' в чате' : ''
    const on = env ? ` на «${env}»` : ''
    const text = `Создан worktree в «${p.name}»${on}, агент${how} получил задачу${r.note ? `. Внимание: ${r.note}` : ''}`
    set(notice, { tone: 'success', text, at: Date.now() })
  } catch (e) {
    // After a timeout the worktree may exist: the links show it.
    void plugin.request('links.sync', {}).catch(() => undefined)
    const timedOut = (e as { code?: string }).code === 'timeout'
    fail(timedOut ? 'Orca ещё запускает агента. Не нажимайте повторно: проверьте список worktree.' : message(e))
  } finally {
    set(starting, false)
  }
}

async function saveToken() {
  set(busy, true)
  try {
    const st = await plugin.request('token.save', { token: read(tokenDraft) })
    set(tokenDraft, '')
    if (st.state !== 'online') fail(st.message ?? 'Мост не ответил')
  } finally {
    set(busy, false)
  }
}

function fail(text: string) {
  set(notice, { tone: 'danger', text, at: Date.now() })
}

/** The last result of an action. An error disappears once a later sync with
 *  the bridge succeeds: it no longer describes anything. */
function Notice() {
  const n = read(notice)
  if (!n) return null
  const st = read(status)
  if (n.tone === 'danger' && st?.state === 'online' && (st.syncedAt ?? 0) > n.at) return null
  return <Text tone={n.tone}>{n.text}</Text>
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

export function setup(ctx: PanelContext) {
  panelVisible = { current: () => read(ctx.visible) }
  visibility = ctx.visible
  ctx.subscriptions.push(
    plugin.on('task.changed', ({ id }) => {
      if (read(selected) === id) void reload(id)
    }),
    plugin.on('task.stage', (r) => {
      const text = stageLine(r)
      if (text) set(stageResult, { id: r.id, tone: r.note ? 'danger' : 'success', text })
    })
  )
  // Wakes the worker (it starts on the first request) and syncs once.
  void refresh()
  // A reload keeps the open task but not its loaded text.
  const id = read(selected)
  if (id) void open(id)
}

function StatusLine() {
  const st = read(status)
  if (!st || st.state === 'connecting') return <Badge tone="neutral">подключение…</Badge>
  if (st.state === 'online') return <Badge tone="success">онлайн</Badge>
  if (st.state === 'logged_out') return <Badge tone="danger">нет сессии Б24</Badge>
  if (st.state === 'no_token') return <Badge tone="warning">нет токена</Badge>
  return <Badge tone="danger">мост недоступен</Badge>
}

function Problems() {
  const st = read(status)
  if (!st) return null
  if (st.state === 'no_token')
    return (
      <Callout tone="warning" title="Нужен токен b24bridge">
        <Stack gap="sm">
          <Text size="sm">
            Вставьте API_TOKEN моста или положите его в ~/.config/b24bridge/token. Токен хранится в
            зашифрованных секретах плагина.
          </Text>
          <Row gap="xs">
            <Input
              label="API_TOKEN"
              labelHidden
              type="password"
              placeholder="API_TOKEN"
              value={read(tokenDraft)}
              onChange={(v) => set(tokenDraft, v)}
              onSubmit={() => void saveToken()}
            />
            <Button disabled={!read(tokenDraft).trim() || read(busy)} onPress={() => void saveToken()}>
              Сохранить
            </Button>
          </Row>
          {st.message ? <Text size="xs" muted>{st.message}</Text> : null}
        </Stack>
      </Callout>
    )
  if (st.state === 'logged_out')
    return (
      <Callout tone="danger" title="b24bridge потерял сессию Битрикс24">
        <Text size="sm">
          Войдите в портал в браузере и отправьте новый Cookie на /session/cookies моста (см. README
          b24bridge). Список ниже может быть устаревшим.
        </Text>
      </Callout>
    )
  if (st.state === 'offline')
    return (
      <Callout tone="danger" title="b24bridge недоступен">
        <Text size="sm">{st.message ?? 'Мост не отвечает'}. Плагин переподключится сам.</Text>
      </Callout>
    )
  return null
}

function TaskList() {
  const list = read(visible)
  const fresh = new Set(read(unseen))
  const working = read(links)
  if (read(status) === null) return <Skeleton shape="text" lines={4} label="Загрузка задач" />
  if (list.length === 0)
    return (
      <EmptyState
        icon="check"
        title={read(query) ? 'Ничего не найдено' : 'Задач нет'}
        description={
          read(view) === 'active'
            ? 'Активных задач, где вы участвуете, нет.'
            : read(view) === 'queue'
              ? 'Среди ваших задач нет стоящих на стадии «Бэку».'
              : undefined
        }
      />
    )
  return (
    <List label="Задачи">
      {list.map((t) => {
        const id = String(t.id)
        const linked = Boolean(working[id]?.length)
        const parts = [...(linked ? ['в работе у агента'] : []), statusWord(t.status)]
        if (t.deadline) parts.push(`до ${formatDate(t.deadline)}`)
        if (t.responsible && t.my_role !== 'responsible') parts.push(t.responsible)
        return (
          <ListItem
            key={id}
            icon={
              fresh.has(id)
                ? 'bell'
                : isOverdue(t, Date.now())
                  ? 'warning'
                  : linked
                    ? 'branch'
                    : t.status === 'in_progress'
                    ? 'play'
                    : t.status === 'review'
                      ? 'check'
                      : 'flag'
            }
            title={`${fresh.has(id) ? '● ' : ''}#${id} ${t.title}`}
            description={parts.join(' · ')}
            onPress={() => void open(id)}
          />
        )
      })}
    </List>
  )
}

/** Where the task is being worked on; starting another agent folds away. */
function Work({ taskId }: { taskId: number }) {
  const mine = read(links)[String(taskId)] ?? []
  // The result of a start stays in sight when the block below folds away.
  if (mine.length === 0)
    return (
      <Stack gap="sm" align="stretch">
        <StartWork />
        <Notice />
        <StageNote taskId={taskId} />
      </Stack>
    )
  return (
    <Stack gap="sm" align="stretch">
      <Heading level={3}>В работе</Heading>
      {mine.map((l) => (
        <Stack gap="xs" align="stretch" key={l.workspaceId}>
          {l.workspaceId ? (
            <Button icon="branch" onPress={() => void showWorkspace(l.workspaceId)}>
              Открыть worktree
            </Button>
          ) : null}
          <Text muted size="xs">
            {`${l.where ? `${l.where}: ` : ''}${l.project ? `${l.project} · ` : ''}${l.name}`}
          </Text>
        </Stack>
      ))}
      <Notice />
      <StageNote taskId={taskId} />
      <Collapsible key={`start-${taskId}`} title="Запустить ещё одного агента">
        <StartWork />
      </Collapsible>
    </Stack>
  )
}

function ResultLine({ result, id }: { result: Result | null; id: string }) {
  return result && result.id === id ? <Text tone={result.tone}>{result.text}</Text> : null
}

function StageNote({ taskId }: { taskId: number }) {
  return <ResultLine result={read(stageResult)} id={String(taskId)} />
}

/** For a task without a deadline: the estimate in hours, the date it gives and
 *  the press that writes it to Bitrix24. */
function Deadline({ task }: { task: Task }) {
  const id = String(task.id)
  if (task.deadline) return <ResultLine result={read(deadlineResult)} id={id} />
  const agent = read(proposal)
  const e = read(estimate)
  const n = parseHours(read(hours))
  const current = e !== null && e.hours === n
  return (
    <Stack gap="xs" align="stretch">
      <Heading level={3}>Крайний срок</Heading>
      {agent ? (
        <Text size="sm">
          {`Агент оценил: ${agent.hours} ч.`}
          {agent.note ? ` ${agent.note}` : ''}
        </Text>
      ) : null}
      <Input
        label="Часы работы бэкенда"
        placeholder="Например, 12"
        value={read(hours)}
        onChange={(v) => set(hours, v)}
        onSubmit={() => void calculate()}
      />
      {current && e.can_set ? (
        <Button icon="calendar" disabled={read(deadlineBusy)} onPress={() => void setDeadline()}>
          {`Поставить срок: ${formatDate(e.deadline)}`}
        </Button>
      ) : (
        <Button disabled={read(deadlineBusy) || n === null} onPress={() => void calculate()}>
          Рассчитать срок
        </Button>
      )}
      {current && !e.can_set && e.reason ? (
        <Text muted size="xs">
          {e.reason}
        </Text>
      ) : null}
      <ResultLine result={read(deadlineResult)} id={id} />
    </Stack>
  )
}

/** The brief result for the frontend: the agent writes it when it finishes;
 *  the person can edit it and, when it is worth it, write it into the task's
 *  own "Результат" in Bitrix24. */
function ResultBlock({ task }: { task: Task }) {
  const id = String(task.id)
  const s = read(saved)
  const text = read(resultText)
  const changed = text.trim() !== '' && text.trim() !== (s?.text ?? '')
  const posted = Boolean(s?.posted_at) && !changed
  const who = s ? `${s.by === 'agent' ? 'Записал агент' : 'Ваша запись'} · ${formatDate(s.updated_at)}${s.branch ? ` · ветка ${s.branch}` : ''}` : ''
  const inBitrix = read(detail)?.bitrixResults ?? []
  return (
    <Stack gap="xs" align="stretch">
      <Heading level={3}>Результат для фронта</Heading>
      {s ? (
        <Text muted size="xs">
          {who}
        </Text>
      ) : (
        <Text muted size="xs">
          Пока пусто: агент запишет итог, когда закончит, или напишите сами.
        </Text>
      )}
      <Textarea
        label="Результат"
        labelHidden
        placeholder="Что изменилось для фронта: эндпоинты, поля, параметры"
        rows={5}
        maxLength={6000}
        value={text}
        onChange={(v) => set(resultText, v)}
      />
      <Row gap="xs" wrap>
        <Button variant="outline" disabled={read(resultBusy) || !changed} onPress={() => void saveResult()}>
          Сохранить
        </Button>
        <Button
          icon="upload"
          disabled={read(resultBusy) || text.trim() === '' || posted}
          onPress={() => void postResult()}
        >
          {posted ? 'Записано в Битрикс24' : 'Записать в Битрикс24'}
        </Button>
      </Row>
      {posted && s?.posted_at ? (
        <Text muted size="xs">
          {`Попало в «Результат» задачи ${formatDate(s.posted_at)}.`}
        </Text>
      ) : null}
      <ResultLine result={read(resultNote)} id={id} />
      {inBitrix.length > 0 ? (
        <Collapsible key={`bitrix-results-${id}`} title={`В «Результате» задачи уже есть (${inBitrix.length})`}>
          <Stack gap="sm">
            {inBitrix.map((r: BitrixResult) => (
              <Stack gap="xs" key={String(r.id)}>
                <Text size="xs" muted>
                  {formatDate(r.created_at)}
                </Text>
                <Text size="sm">{r.text}</Text>
              </Stack>
            ))}
          </Stack>
        </Collapsible>
      ) : null}
    </Stack>
  )
}

function Reply() {
  const id = read(selected)
  const text = draftOf(id)
  return (
    <Stack gap="xs" align="stretch">
      <Textarea
        label="Написать в задачу"
        placeholder="Сообщение в чат задачи от вашего имени"
        rows={3}
        maxLength={4000}
        value={text}
        onChange={(v) => id && update(drafts, (all) => ({ ...all, [id]: v }))}
        onSubmit={() => void sendReply()}
      />
      <Button icon="upload" disabled={read(sending) || !text.trim()} onPress={() => void sendReply()}>
        {read(sending) ? 'Отправляю…' : 'Отправить в задачу'}
      </Button>
      <ResultLine result={read(replyResult)} id={id ?? ''} />
    </Stack>
  )
}

/** "Взять в работу": above the description, so it needs no scrolling. */
function StartWork() {
  const ps = read(projects)
  const chosen = ps?.find((p) => p.id === read(projectId))
  return (
    <Stack gap="sm" align="stretch">
      <Heading level={3}>Взять в работу</Heading>
      {ps === null ? (
        <Skeleton shape="text" lines={2} label="Загрузка проектов" />
      ) : ps.length === 0 ? (
        <Text muted size="sm">
          В Orca нет Git-проектов. Добавьте репозиторий в Orca и откройте задачу снова.
        </Text>
      ) : (
        <Stack gap="xs" align="stretch">
          {read(servers) && read(servers)!.length > 0 ? (
            <Select
              label="Где запустить"
              labelHidden
              value={read(where) || 'local'}
              // An option cannot have an empty value: "local" is this computer.
              options={[{ value: 'local', label: 'Этот компьютер' }, ...read(servers)!.filter((n) => n !== 'local').map((n) => ({ value: n, label: n }))]}
              onChange={(v) => void chooseWhere(v === 'local' ? '' : v)}
            />
          ) : null}
          <Select
            label="Проект"
            labelHidden
            placeholder="Выберите проект"
            value={read(projectId)}
            options={ps.map((p) => ({ value: p.id, label: p.name }))}
            onChange={(v) => set(projectId, v)}
          />
          <Button icon="agent" disabled={read(starting) || !chosen} onPress={() => void start()}>
            {read(starting) ? 'Создаю worktree…' : 'Запустить агента'}
          </Button>
          {chosen ? (
            <Text muted size="xs">
              {`Создаст worktree в «${chosen.name}»${read(where) ? ` на «${read(where)}»` : ''} и отдаст агенту задачу.`}
            </Text>
          ) : null}
        </Stack>
      )}
    </Stack>
  )
}

function Description({ task }: { task: Task }) {
  const text = (task.description ?? '').trim()
  if (!text)
    return (
      <Text muted size="sm">
        Без описания
      </Text>
    )
  // Plain text from the portal: keep its line breaks (Markdown would join them).
  const body = <Markdown content={shortenLinks(text).replace(/\n/g, '  \n').slice(0, 60_000)} />
  if (!isLong(text)) return body
  // A URL says nothing in one line of preview.
  const preview = text.replace(/https?:\/\/\S+/g, '(ссылка)').replace(/\s+/g, ' ').trim()
  return (
    <Collapsible
      key={`description-${task.id}`}
      title="Описание"
      description={preview.length > 120 ? `${preview.slice(0, 120)}…` : preview}
    >
      {body}
    </Collapsible>
  )
}

function Checklists({ task }: { task: Task }) {
  if (task.checklist_error)
    return (
      <Text size="sm" muted>
        Чек-листы прочитать не удалось: {task.checklist_error}
      </Text>
    )
  const lists = task.checklists ?? []
  if (!lists.length) return null
  const { done, total } = checkCount(lists)
  return (
    <Collapsible key={`checklists-${task.id}`} title={`Чек-листы (${done}/${total})`} defaultOpen={total > done && total <= 10}>
      <Stack gap="sm">
        {lists.map((list, i) => (
          <Stack gap="xs" key={`list-${i}`}>
            <Text size="xs" muted>
              {list.title}
            </Text>
            {checkRows(list.items ?? []).map(({ item, depth }, j) => (
              <Text size="sm" muted={item.done} key={`point-${j}`}>
                {`${'— '.repeat(depth)}${item.done ? '☑' : '☐'} ${item.important ? '❗ ' : ''}${item.title}`}
              </Text>
            ))}
          </Stack>
        ))}
      </Stack>
    </Collapsible>
  )
}

function Comments({ taskId, comments }: { taskId: number; comments: Comment[] }) {
  const groups = groupComments(comments)
  return (
    <Collapsible
      key={`comments-${taskId}`}
      title={`Комментарии (${comments.length})`}
      defaultOpen={comments.length > 0 && comments.length <= 5}
    >
      {comments.length === 0 ? (
        <Text muted size="sm">
          В чате задачи пока пусто
        </Text>
      ) : (
        <Stack gap="sm">
          {groups.map((g, i) => (
            <Stack gap="xs" key={String(g.items[0].id)}>
              {i > 0 ? <Separator /> : null}
              <Text size="xs" muted>
                {g.author} · {formatDate(g.date)}
              </Text>
              {g.items.map((c) => (
                <Text size="sm" muted={isMentionOnly(c.text)} key={String(c.id)}>
                  {c.text}
                </Text>
              ))}
            </Stack>
          ))}
        </Stack>
      )}
    </Collapsible>
  )
}

function TaskCard() {
  const d = read(detail)
  const err = read(detailError)
  const back = (
    <Row justify="between" wrap gap="xs">
      <Button variant="ghost" onPress={() => set(selected, null)}>
        К списку
      </Button>
      {d ? <Link href={d.task.url}>Открыть в Битрикс24</Link> : null}
    </Row>
  )
  if (err)
    return (
      <Stack gap="md">
        {back}
        <Callout tone="danger" title="Не удалось загрузить задачу">
          <Text size="sm">{err}</Text>
        </Callout>
        <Button onPress={() => void open(read(selected)!)}>Повторить</Button>
      </Stack>
    )
  if (!d)
    return (
      <Stack gap="md">
        {back}
        <Skeleton shape="text" lines={6} label="Загрузка задачи" />
      </Stack>
    )
  const t = d.task
  // A change that came while the panel was hidden is read once it shows.
  if (visibility && read(visibility) && unreadOpen === String(t.id)) {
    queueMicrotask(() => unreadOpen === String(t.id) && markSeen(String(t.id)))
  }
  const items = [
    { label: 'Статус', value: statusWord(t.status), tone: isOverdue(t, Date.now()) ? ('danger' as const) : undefined },
    ...(t.deadline
      ? [{ label: 'Срок', value: `${formatDate(t.deadline)}${isOverdue(t, Date.now()) ? ' (просрочено)' : ''}` }]
      : []),
    ...(t.creator ? [{ label: 'Постановщик', value: t.creator }] : []),
    ...(t.responsible ? [{ label: 'Ответственный', value: t.responsible }] : []),
    ...(t.group ? [{ label: 'Проект', value: t.group }] : []),
    ...(t.stage ? [{ label: 'Стадия', value: t.stage }] : [])
  ]
  return (
    <Stack gap="md">
      {back}
      <Heading level={2}>
        #{String(t.id)} {t.title}
      </Heading>
      <KeyValue items={items} />
      <Work taskId={t.id} />
      <Deadline task={t} />
      <ResultBlock task={t} />
      <Separator />
      <Description task={t} />
      <Checklists task={t} />
      <Comments taskId={t.id} comments={d.comments.filter((c) => !c.system).slice(-15)} />
      {t.chat_id ? <Reply /> : null}
    </Stack>
  )
}

export default function Panel() {
  const st = read(status)
  return (
    <Stack gap="md">
      <Row justify="between">
        <Row gap="xs">
          <Heading>Битрикс24</Heading>
          <StatusLine />
        </Row>
        <IconButton icon="refresh" label="Обновить" disabled={read(busy)} onPress={() => void refresh()} />
      </Row>
      <Problems />
      {read(selected) ? (
        <TaskCard />
      ) : (
        <Stack gap="sm" align="stretch">
          <Select
            label="Фильтр задач"
            labelHidden
            value={read(view)}
            options={read(viewOptions)}
            onChange={(v) => set(view, v as View)}
          />
          <Input
            label="Поиск"
            labelHidden
            type="search"
            placeholder="Поиск по названию или номеру"
            value={read(query)}
            onChange={(v) => set(query, v)}
          />
          <TaskList />
          {st?.syncedAt ? (
            <Text size="xs" muted>
              Обновлено <RelativeTime at={st.syncedAt} format="long" muted />
            </Text>
          ) : null}
          <Notice />
        </Stack>
      )}
    </Stack>
  )
}
