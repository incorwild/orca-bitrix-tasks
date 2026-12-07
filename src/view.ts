import type { CheckItem, Comment, Task } from './protocol.ts'

export type View = 'active' | 'queue' | 'in_progress' | 'overdue' | 'review'

/** The task waits for the backend: its stage is "Бэку" (any case, "э" or "е"). */
export function isQueued(t: Task): boolean {
  return (t.stage ?? '').toLowerCase().replace(/э/g, 'е').trim() === 'беку'
}

export function isOverdue(t: Task, now: number): boolean {
  if (!t.deadline) return false
  const d = Date.parse(t.deadline)
  return !Number.isNaN(d) && d < now && t.status !== 'review'
}

export function filterTasks(list: Task[], view: View, query: string, now: number): Task[] {
  const q = query.trim().toLowerCase().replace(/^#/, '')
  return list.filter((t) => {
    if (view === 'queue' && !isQueued(t)) return false
    if (view === 'in_progress' && t.status !== 'in_progress') return false
    if (view === 'overdue' && !isOverdue(t, now)) return false
    if (view === 'review' && t.status !== 'review') return false
    if (q && !String(t.id).startsWith(q) && !t.title.toLowerCase().includes(q)) return false
    return true
  })
}

/** Long bare URLs become short Markdown links ("figma.com/design/…"); links
 *  already written as Markdown stay as they are. */
export function shortenLinks(text: string): string {
  return text.replace(/(^|[^(<[\]"'=])(https?:\/\/[^\s<>[\]"']+)/g, (all, before: string, raw: string) => {
    // Punctuation and an unmatched ")" after a URL belong to the sentence.
    let url = raw
    while (/[.,;:!?*_]$/.test(url) || (url.endsWith(')') && count(url, ')') > count(url, '('))) {
      url = url.slice(0, -1)
    }
    if (url.length <= 30) return all
    const [, host = url, path = ''] = /^https?:\/\/(?:www\.)?([^/?#]+)([^?#]*)/.exec(url) ?? []
    const parts = path.split('/').filter(Boolean)
    const first = parts[0] && parts[0].length <= 20 ? `/${parts[0]}` : ''
    const label = `${host}${first}/…`.replace(/[\\`*_]/g, '\\$&')
    const href = url.replace(/\(/g, '%28').replace(/\)/g, '%29')
    return `${before}[${label}](${href})${raw.slice(url.length)}`
  })
}

function count(s: string, c: string): number {
  return s.split(c).length - 1
}

/** Roughly more than `lines` lines in a narrow sidebar (about 40 characters each). */
export function isLong(text: string, lines = 10): boolean {
  return text.split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / 40)), 0) > lines
}

/** Consecutive comments of one author, to show the name once. */
export function groupComments(comments: Comment[]): { author: string; date: string; items: Comment[] }[] {
  const out: { author: string; date: string; items: Comment[] }[] = []
  for (const c of comments) {
    const last = out[out.length - 1]
    if (last && last.author === c.author) last.items.push(c)
    else out.push({ author: c.author, date: c.date, items: [c] })
  }
  return out
}

/** Nothing but "@Имя Фамилия" mentions: a ping, not content. */
export function isMentionOnly(text: string): boolean {
  return /^(@\p{Lu}[\p{L}-]*(\s+\p{Lu}[\p{L}-]*)?[\s,.!]*)+$/u.test(text.trim())
}

/** What the panel says about the stage after a start. */
export function stageLine(r: { stage?: string; previous?: string; note?: string }): string {
  if (r.note) return r.note.charAt(0).toUpperCase() + r.note.slice(1)
  if (!r.stage) return ''
  return `Стадия: «${r.stage}»${r.previous ? ` (была «${r.previous}»)` : ''}`
}

/** Hours as typed ("12", "1,5"); null when it is not a usable number. */
export function parseHours(text: string): number | null {
  const n = Number(text.trim().replace(',', '.'))
  return text.trim() !== '' && Number.isFinite(n) && n > 0 && n <= 1000 ? n : null
}

/** The points of the checklists (their headings are not points), nested ones too. */
export function checkCount(lists: CheckItem[]): { done: number; total: number } {
  let done = 0
  let total = 0
  const walk = (items: CheckItem[]) => {
    for (const it of items) {
      total++
      if (it.done) done++
      walk(it.items ?? [])
    }
  }
  for (const list of lists) walk(list.items ?? [])
  return { done, total }
}

/** A checklist's points in order, with their nesting depth. */
export function checkRows(items: CheckItem[], depth = 0): { item: CheckItem; depth: number }[] {
  return items.flatMap((item) => [{ item, depth }, ...checkRows(item.items ?? [], depth + 1)])
}
