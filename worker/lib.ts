// Pure helpers of the worker, kept apart so tests run them without Orca.
import type { Comment, Task } from '../src/protocol.ts'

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

/** A branch-safe name for a task: b24-123-fix-the-login-form. */
export function workspaceName(id: string, title: string): string {
  const slug = [...title.toLowerCase()]
    .map((c) => translit[c] ?? c)
    .join('')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '')
  return slug ? `b24-${id}-${slug}` : `b24-${id}`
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

/** The first message the agent gets when a task is taken into work. */
export function agentPrompt(t: Task, comments: Comment[]): string {
  const lines = [`Задача Битрикс24 #${t.id}: ${t.title}`, `Ссылка: ${t.url}`]
  if (t.deadline) lines.push(`Срок: ${formatDate(t.deadline)}`)
  const people = [
    t.creator && `постановщик ${t.creator}`,
    t.responsible && `ответственный ${t.responsible}`
  ].filter(Boolean)
  if (people.length) lines.push(`Люди: ${people.join(', ')}`)
  if (t.group) lines.push(`Проект: ${t.group}`)
  lines.push('', 'Описание:', (t.description || '(нет описания)').trim())
  const human = comments.filter((c) => !c.system).slice(-10)
  if (human.length) {
    lines.push('', 'Последние комментарии в чате задачи:')
    for (const c of human) lines.push(`- ${c.author}: ${c.text.replace(/\s+/g, ' ').slice(0, 500)}`)
  }
  lines.push(
    '',
    'Сделай эту задачу в текущем рабочем дереве. Сначала изучи код и предложи план, если задача неоднозначна.',
    `Если подключён MCP-сервер bitrix24: task_get с task_id ${t.id} даёт задачу целиком, ` +
      (t.chat_id ? `chat_history с dialog_id "chat${t.chat_id}" — обсуждение. ` : '') +
      'Писать в Битрикс24 без моего подтверждения не нужно.'
  )
  return lines.join('\n')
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
  return ['status', 'deadline', 'responsible', 'activity'].some((f) => fields.includes(f))
}

const fieldWords: Record<string, string> = {
  status: 'статус',
  deadline: 'срок',
  title: 'название',
  responsible: 'ответственный',
  accomplices: 'соисполнители',
  priority: 'приоритет',
  description: 'описание',
  activity: 'новая активность (вероятно, комментарий)'
}

/** Notification text for a task.* event payload. */
export function notification(
  kind: string,
  t: Task,
  fields: string[] = [],
  comment?: { author?: string; text: string } | null
): { title: string; body: string } {
  const title = `#${t.id} ${t.title}`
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
        body: `${comment?.author ? comment.author + ': ' : ''}${stripBB(comment?.text ?? '')}`.slice(0, 300)
      }
    default: {
      const parts = fields.map((f) => fieldWords[f] ?? f)
      const extra = fields.includes('status') ? ` → ${statusWord(t.status)}` : ''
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
