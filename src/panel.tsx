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
  type PanelContext
} from 'orca'
import { formatDate, statusWord } from '../worker/lib.ts'
import type { BridgeStatus, Comment, Project, Task, TaskDetail } from './protocol.ts'
import {
  filterTasks,
  groupComments,
  isLong,
  isMentionOnly,
  isOverdue,
  shortenLinks,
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
const projectId = atom<string>('projectId', '', { persist: 'plugin' })
const busy = atom(false)
/** A worktree is being created; apart from `busy`, so a list refresh does not block the button. */
const starting = atom(false)
const notice = atom<{ tone: 'success' | 'danger'; text: string; at: number } | null>(null)
const tokenDraft = atom('')

const visible = derived(() => filterTasks(read(tasks), read(view), read(query), Date.now()))

const views: { value: View; label: string }[] = [
  { value: 'active', label: 'Все' },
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

async function open(id: string) {
  set(selected, id)
  set(detail, null)
  set(detailError, null)
  set(notice, null)
  void plugin.request('task.seen', { id }).catch(() => undefined)
  try {
    set(detail, await plugin.request('task.detail', { id }))
  } catch (e) {
    set(detailError, message(e))
  }
  if (read(projects) === null) {
    try {
      const ps = await plugin.request('projects.list', {})
      set(projects, ps)
      if (!ps.some((p) => p.id === read(projectId)) && ps[0]) set(projectId, ps[0].id)
    } catch {
      set(projects, [])
    }
  }
}

async function start() {
  const d = read(detail)
  const p = read(projects)?.find((x) => x.id === read(projectId))
  if (!d || !p || read(starting)) return
  set(starting, true)
  set(notice, null)
  try {
    const r = await plugin.request('task.start', { id: String(d.task.id), projectId: p.id, hostId: p.hostId }, { timeoutMs: 120_000 })
    const how = r.surface === 'chat' ? ' в чате' : ''
    const text = `Создан worktree в «${p.name}», агент${how} получил задачу${r.note ? `. Внимание: ${r.note}` : ''}`
    set(notice, { tone: 'success', text, at: Date.now() })
  } catch (e) {
    fail(message(e))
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
  ctx.subscriptions.push(
    plugin.on('task.changed', ({ id }) => {
      if (read(selected) === id) void open(id)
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
  if (read(status) === null) return <Skeleton shape="text" lines={4} label="Загрузка задач" />
  if (list.length === 0)
    return (
      <EmptyState
        icon="check"
        title={read(query) ? 'Ничего не найдено' : 'Задач нет'}
        description={read(view) === 'active' ? 'Активных задач, где вы участвуете, нет.' : undefined}
      />
    )
  return (
    <List label="Задачи">
      {list.map((t) => {
        const id = String(t.id)
        const parts = [statusWord(t.status)]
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
              {`Создаст worktree в «${chosen.name}» и отдаст агенту задачу.`}
            </Text>
          ) : null}
        </Stack>
      )}
      <Notice />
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
  const items = [
    { label: 'Статус', value: statusWord(t.status), tone: isOverdue(t, Date.now()) ? ('danger' as const) : undefined },
    ...(t.deadline
      ? [{ label: 'Срок', value: `${formatDate(t.deadline)}${isOverdue(t, Date.now()) ? ' (просрочено)' : ''}` }]
      : []),
    ...(t.creator ? [{ label: 'Постановщик', value: t.creator }] : []),
    ...(t.responsible ? [{ label: 'Ответственный', value: t.responsible }] : []),
    ...(t.group ? [{ label: 'Проект', value: t.group }] : [])
  ]
  return (
    <Stack gap="md">
      {back}
      <Heading level={2}>
        #{String(t.id)} {t.title}
      </Heading>
      <KeyValue items={items} />
      <StartWork />
      <Separator />
      <Description task={t} />
      <Comments taskId={t.id} comments={d.comments.filter((c) => !c.system).slice(-15)} />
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
