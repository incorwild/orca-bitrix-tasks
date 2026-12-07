// Pure helpers of the worker, kept apart so tests run them without Orca.
import { checkCount, checkRows } from '../src/view.ts'
import type { CheckItem, Comment, Task } from '../src/protocol.ts'

/** One Server-Sent Event. */
export type SseEvent = { id?: string; event: string; data: string }

/** Splits a text/event-stream into events. Feed chunks; call flush() at the end. */
export class SseParser {
  private buf = ''
  private cur: { id?: string; event?: string; data: string[] } = { data: [] }

  push(chunk: string): SseEvent[] {
    this.buf += chunk
    const out: SseEvent[] = []
    let nl: number
    while ((nl = this.buf.search(/\r?\n/)) >= 0) {
      const line = this.buf.slice(0, nl)
      this.buf = this.buf.slice(nl + (this.buf[nl] === '\r' ? 2 : 1))
      if (line === '') {
        if (this.cur.data.length > 0) {
          out.push({ id: this.cur.id, event: this.cur.event ?? 'message', data: this.cur.data.join('\n') })
        }
        this.cur = { data: [] }
        continue
      }
      if (line.startsWith(':')) continue
      const colon = line.indexOf(':')
      const field = colon < 0 ? line : line.slice(0, colon)
      let value = colon < 0 ? '' : line.slice(colon + 1)
      if (value.startsWith(' ')) value = value.slice(1)
      if (field === 'data') this.cur.data.push(value)
      else if (field === 'event') this.cur.event = value
      else if (field === 'id') this.cur.id = value
    }
    return out
  }
}

const translit: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k',
  л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts',
  ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya'
}

/** A branch-safe slug of the title, transliterated: komplekty-po-korpusam. */
export function slugFromTitle(title: string): string {
  const slug = [...title.toLowerCase()]
    .map((c) => translit[c] ?? c)
    .join('')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '')
  return slug || 'task'
}

/** What the agent must keep to in a repository whose work goes through a
 *  base branch (here: `origin/test`). */
export function repoRules(base: string): string {
  const short = base.replace(/^origin\//, '')
  return (
    `Правила репозитория: рабочая ветка уже создана от ${base}, работай только в ней. Не трогай ${short} и master, ` +
    'не делай merge и force-push. Автотестов в проекте нет: проверяй изменённое через ruby -c и rubocop по изменённым файлам ' +
    'и перечитай свой diff. Коммить с понятным сообщением, ветку пушь командой git push -u origin HEAD.'
  )
}

export function formatDate(iso: string | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })
}

const statusWords: Record<string, string> = {
  new: 'новая',
  pending: 'ждёт выполнения',
  in_progress: 'выполняется',
  review: 'ждёт контроля',
  completed: 'завершена',
  deferred: 'отложена',
  declined: 'отклонена'
}

export function statusWord(name: string | undefined): string {
  return (name && statusWords[name]) || name || ''
}

/** Orca refuses longer prompts and notification titles (host API limits). */
export const PROMPT_MAX = 4096
const TITLE_MAX = 120

/** s cut to at most max characters, ending with "…" when cut. */
export function clip(s: string, max: number): string {
  if (s.length <= max) return s
  // Do not leave half of a surrogate pair (an emoji) before the ellipsis.
  return s.slice(0, Math.max(0, max - 1)).replace(/[\uD800-\uDBFF]$/, '') + '…'
}

/** The task with its whole description and comments, for a file the agent reads
 *  when they do not fit in the prompt. */
export function fullTaskText(t: Task, comments: Comment[]): string {
  const lines = [...taskHeader(t), '', 'Описание:', (t.description || '(нет описания)').trim()]
  lines.push(...checklistText(t, false))
  const human = comments.filter((c) => !c.system)
  if (human.length) {
    lines.push('', 'Комментарии в чате задачи:')
    for (const c of human) lines.push('', `${c.author}, ${formatDate(c.date)}:`, c.text)
  }
  return lines.join('\n') + '\n'
}

/** The checklists as text, empty when there are none. With openOnly the done
 *  points are left out (a done point with an open one under it stays). */
function checklistText(t: Task, openOnly: boolean): string[] {
  if (t.checklist_error) return ['', 'Чек-листы задачи прочитать не удалось: проверь task_get или саму задачу.']
  const lists = t.checklists ?? []
  if (!lists.length) return []
  const { done, total } = checkCount(lists)
  const hasOpen = (it: CheckItem): boolean => !it.done || (it.items ?? []).some(hasOpen)
  const out = ['', `Чек-листы (выполнено ${done} из ${total}${openOnly && done ? ', ниже только невыполненное' : ''}):`]
  for (const list of lists) {
    const rows = checkRows(list.items ?? []).filter(({ item }) => !openOnly || hasOpen(item))
    if (!rows.length) continue
    out.push(`${list.title}:`)
    for (const { item, depth } of rows)
      out.push(`${'  '.repeat(depth)}- [${item.done ? 'x' : ' '}] ${item.important ? '(важно) ' : ''}${item.title.replace(/\s+/g, ' ')}`)
  }
  return out
}

function taskHeader(t: Task): string[] {
  const lines = [`Задача Битрикс24 #${t.id}: ${t.title}`, `Ссылка: ${t.url}`]
  if (t.deadline) lines.push(`Срок: ${formatDate(t.deadline)}`)
  const people = [
    t.creator && `постановщик ${t.creator}`,
    t.responsible && `ответственный ${t.responsible}`
  ].filter(Boolean)
  if (people.length) lines.push(`Люди: ${people.join(', ')}`)
  if (t.group) lines.push(`Проект: ${t.group}`)
  return lines
}

/** The agent estimates the backend work and proposes it; only the person sets
 *  the deadline, in the panel, and never over an existing one. */
function estimateLines(t: Task): string[] {
  const estimate = 'Вместе с планом оцени трудозатраты только на бэкенд в человеко-часах с краткой разбивкой.'
  if (t.deadline)
    return [`${estimate} Крайний срок уже стоит (${formatDate(t.deadline)}): не меняй его, только скажи, укладываемся ли.`]
  return [
    `${estimate} Крайнего срока нет: вызови task_estimate (task_id ${t.id}, hours, breakdown) из MCP bitrix24 ` +
      'и покажи мне часы и расчётную дату. Срок ставлю я сам кнопкой в панели задач: сам его не меняй.'
  ]
}

/** How the agent ends: commit, ask the reviewer bot, write the result, tell
 *  the task chat. Orca bots answer by mail, which wakes the agent. */
export function finishLines(t: Task, reviewer: string, reviewerHost = '', environment = ''): string[] {
  const on = reviewerHost && reviewerHost !== environment ? `--on ${reviewerHost} ` : ''
  const steps = [
    'закоммить и запушь ветку',
    ...(reviewer
      ? [
          `попроси бота «${reviewer}» проверить результат: orca orchestration send ${on}--to "bot:${reviewer}" --type question ` +
            `--subject "Проверь результат по задаче #${t.id}" --body "<ветка, путь worktree, что сделано, на что смотреть>"; ` +
            'его замечания придут тебе письмом: исправь существенное и повтори проверку (не больше двух кругов)'
        ]
      : []),
    `запиши краткий результат для фронтенда через task_result (task_id ${t.id}; какие эндпоинты, поля и параметры изменились и как ими пользоваться, с примерами; без деталей реализации; если фронту ничего не нужно, так и напиши): я решу, писать ли его в «Результат» задачи в Битриксе`,
    ...(t.chat_id ? ['одной строкой отпиши в чат задачи через task_note, что готово, в какой ветке' + (reviewer ? ' и что ревью пройдено' : '')] : [])
  ]
  return ['Когда закончишь: ' + steps.map((s, i) => `${i + 1}) ${s}`).join('; ') + '.']
}

/** The stage names of the "work stages" setting, in order. */
export function stageNames(setting: string): string[] {
  return setting.split(',').map((s) => s.trim()).filter(Boolean)
}

/** The first message the agent gets when a task is taken into work, at most
 *  PROMPT_MAX characters. The newest comments take up to 40% of the room left
 *  by the fixed lines, the description the rest. \`file\` holds the full text and
 *  is named in the prompt when something had to be cut. */
export function agentPrompt(
  t: Task,
  comments: Comment[],
  file?: string,
  rules?: string,
  finish: string[] = []
): { prompt: string; truncated: boolean } {
  const header = clip(taskHeader(t).join('\n'), 1200)
  const description = (t.description || '(нет описания)').trim()
  const human = comments.filter((c) => !c.system)
  const commentLines = human.slice(-10).map((c) => `- ${c.author}: ${clip(c.text.replace(/\s+/g, ' '), 500)}`)
  const footer = [
    'Сделай эту задачу в текущем рабочем дереве. Сначала изучи код и предложи план, если задача неоднозначна.',
    `Если подключён MCP-сервер bitrix24: task_get с task_id ${t.id} даёт задачу целиком, ` +
      (t.chat_id ? `chat_history с dialog_id "chat${t.chat_id}" — обсуждение. ` : '') +
      'Писать в Битрикс24 без моего подтверждения не нужно.',
    ...(rules ? [rules] : []),
    ...finish,
    ...estimateLines(t),
    ...(t.chat_id
      ? [
          'Связь с задачей сохраняется, пока она открыта: когда попрошу, читай новые вопросы в чате задачи, ' +
            `а ответ готовь через propose_reply (dialog_id "chat${t.chat_id}") — он уйдёт после моего подтверждения.`
        ]
      : [])
  ].join('\n')
  const cutNote = file
    ? `Описание и комментарии здесь сокращены. Сначала прочитай полный текст: ${file}`
    : 'Описание и комментарии здесь сокращены: полный текст даёт task_get.'

  const commentsTitle = 'Последние комментарии в чате задачи:'
  // The open points are often the work itself: they get their room first.
  const allChecks = checklistText(t, true).join('\n')
  // Section titles, blank lines and the note about cutting.
  const frame = header.length + footer.length + cutNote.length + commentsTitle.length + 'Описание:'.length + 12
  const free = Math.max(0, PROMPT_MAX - frame)
  const checks = allChecks ? clip(allChecks, Math.floor(free * 0.5)) : ''
  const room = Math.max(0, free - checks.length - 1)

  // Newest first until their share is used up; the description may leave more.
  const share = Math.max(Math.floor(room * 0.4), room - description.length)
  const kept: string[] = []
  let used = 0
  for (const line of [...commentLines].reverse()) {
    if (used + line.length + 1 > share) break
    kept.unshift(line)
    used += line.length + 1
  }
  const body = clip(description, room - used)
  const truncated =
    checks !== allChecks ||
    body !== description || kept.length < human.length || human.slice(-10).some((c) => c.text.length > 500)

  const lines = [header, '', 'Описание:', body]
  if (checks) lines.push(checks)
  if (kept.length) lines.push('', commentsTitle, ...kept)
  if (truncated) lines.push('', cutNote)
  lines.push('', footer)
  return { prompt: clip(lines.join('\n'), PROMPT_MAX), truncated }
}

export type Notify = 'all' | 'important' | 'off'

const activeStatuses = new Set(['new', 'pending', 'in_progress', 'review'])

/** On the work list: not completed, declined or deferred (as the bridge's /tasks). */
export function isActive(t: Task): boolean {
  return activeStatuses.has(t.status)
}

/** Whether userId has one of roles ("responsible,accomplice,...") in t. */
export function hasRole(t: Task, userId: string, roles: string): boolean {
  const me = String(userId)
  const want = new Set(roles.split(',').map((r) => r.trim()))
  return (
    (want.has('responsible') && String(t.responsible_id ?? '') === me) ||
    (want.has('accomplice') && (t.accomplices ?? []).map(String).includes(me)) ||
    (want.has('auditor') && (t.auditors ?? []).map(String).includes(me)) ||
    (want.has('creator') && String(t.creator_id ?? '') === me)
  )
}

/** Whether a task event is worth a desktop notification. */
export function shouldNotify(mode: Notify, kind: string, fields: string[] = []): boolean {
  if (mode === 'off') return false
  if (mode === 'all') return true
  if (kind === 'created' || kind === 'comment' || kind === 'closed') return true
  // "activity": something (usually a comment) the push missed.
  return ['status', 'stage', 'deadline', 'responsible', 'activity'].some((f) => fields.includes(f))
}

const fieldWords: Record<string, string> = {
  status: 'статус',
  stage: 'стадия',
  deadline: 'срок',
  title: 'название',
  responsible: 'ответственный',
  accomplices: 'соисполнители',
  priority: 'приоритет',
  description: 'описание',
  activity: 'новая активность (вероятно, комментарий)'
}

/** A task being worked on in a worktree reports every change, unless
 *  notifications are off. */
export function notifyMode(mode: Notify, linked: boolean): Notify {
  return linked && mode === 'important' ? 'all' : mode
}

/** The notification of a task that has a worktree: names it, and says it can
 *  go once the task is finished. */
export function linkedNotification(
  n: { title: string; body: string },
  kind: string,
  status: string,
  worktree: string
): { title: string; body: string } {
  const body =
    kind === 'closed' && status !== 'deferred'
      ? `${n.body}. Worktree «${worktree}» можно убрать`
      : `[${worktree}] ${n.body}`
  return { title: n.title, body: clip(body, 300) }
}

/** Notification text for a task.* event payload. */
export function notification(
  kind: string,
  t: Task,
  fields: string[] = [],
  comment?: { author?: string; text: string } | null
): { title: string; body: string } {
  const title = `#${t.id} ${t.title}`
  const n = notificationText(kind, t, title, fields, comment)
  return { title: clip(n.title, TITLE_MAX), body: clip(n.body, 300) }
}

function notificationText(
  kind: string,
  t: Task,
  title: string,
  fields: string[],
  comment?: { author?: string; text: string } | null
): { title: string; body: string } {
  switch (kind) {
    case 'created':
      return { title: `Новая задача: ${title}`, body: t.creator ? `от ${t.creator}` : statusWord(t.status) }
    case 'closed':
      return {
        title: t.status === 'deferred' ? `Задача отложена: ${title}` : `Задача закрыта: ${title}`,
        body: statusWord(t.status)
      }
    case 'comment':
      return {
        title: `Комментарий: ${title}`,
        body: `${comment?.author ? comment.author + ': ' : ''}${stripBB(comment?.text ?? '')}`
      }
    default: {
      const parts = fields.map((f) => fieldWords[f] ?? f)
      const now = [
        fields.includes('status') ? statusWord(t.status) : '',
        fields.includes('stage') && t.stage ? `«${t.stage}»` : ''
      ].filter(Boolean)
      const extra = now.length ? ` → ${now.join(', ')}` : ''
      return { title: `Изменена задача: ${title}`, body: `${parts.join(', ')}${extra}` }
    }
  }
}

export function stripBB(s: string): string {
  return s
    .replace(/\[user=\d+\](.*?)\[\/user\]/gi, '@$1')
    .replace(/\[\/?(b|i|u|s|url(=[^\]]*)?|quote|code|br|p|list|\*)\]/gi, '')
    // "**stage**" typed by people: comments and notifications show plain text.
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, '$1')
    .trim()
}

/** Bitrix's im.dialog.messages.get answer → comments, oldest first. */
export function parseMessages(raw: unknown): Comment[] {
  const r = raw as {
    messages?: { id: number; author_id: number; text: string; date: string }[]
    users?: { id: number; name: string }[]
  }
  const names = new Map((r.users ?? []).map((u) => [Number(u.id), u.name]))
  return (r.messages ?? [])
    .map((m) => ({
      id: Number(m.id),
      author: Number(m.author_id) === 0 ? 'Битрикс24' : names.get(Number(m.author_id)) ?? `#${m.author_id}`,
      text: stripBB(m.text ?? ''),
      date: m.date,
      system: Number(m.author_id) === 0
    }))
    .filter((c) => c.text !== '')
    .sort((a, b) => a.id - b.id)
}

/** Applies a task.* event to the list: tasks that are no longer active
 *  (closed, deferred) leave, others are upserted to the top. */
export function applyChange(list: Task[], kind: string, t: Task): Task[] {
  const rest = list.filter((x) => String(x.id) !== String(t.id))
  if (kind === 'closed' || !isActive(t)) return rest
  return [t, ...rest]
}

/** A task as the stored list keeps it: without the description, which only
 *  the task card needs (it fetches /task/{id}). */
export function slim(t: Task): Task {
  const { description: _d, ...rest } = t
  return rest
}

/** Orca keeps one storage value up to 256 KiB. Slims the tasks and, if the
 *  list is still too big, keeps the most recent ones that fit. */
export function fitList(list: Task[], maxBytes = 240 * 1024): { tasks: Task[]; dropped: number } {
  const tasks = list.map(slim)
  const size = (n: number) => new TextEncoder().encode(JSON.stringify(tasks.slice(0, n))).length
  if (size(tasks.length) <= maxBytes) return { tasks, dropped: 0 }
  let lo = 0
  let hi = tasks.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (size(mid) <= maxBytes) lo = mid
    else hi = mid - 1
  }
  return { tasks: tasks.slice(0, lo), dropped: tasks.length - lo }
}

/** The notification of an agent's estimate. */
export function estimateNotification(e: { task_id?: number; title?: string; hours: number; deadline: string }): {
  title: string
  body: string
} {
  return {
    title: clip(`Оценка: #${e.task_id} ${e.title ?? ''}`.trim(), TITLE_MAX),
    body: `${e.hours} ч, срок ${formatDate(e.deadline)}. Поставьте его в карточке задачи.`
  }
}

/** The notification that an agent saved the result of a task. */
export function resultNotification(e: { task_id?: number; title?: string; text: string }): { title: string; body: string } {
  return {
    title: clip(`Готово: #${e.task_id} ${e.title ?? ''}`.trim(), TITLE_MAX),
    body: clip(`${e.text.replace(/\s+/g, ' ')} Результат в карточке задачи.`, 300)
  }
}
