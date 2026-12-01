import { assert, test } from 'orca/testing'
import type { Task } from './protocol.ts'
import { filterTasks, groupComments, isLong, isMentionOnly, shortenLinks } from './view.ts'

const t = (id: string, status: string, title: string, deadline?: string): Task =>
  ({ id: Number(id), status, title, url: '', deadline }) as Task

test('filters by tab and query', () => {
  const now = Date.parse('2026-11-30T12:00:00Z')
  const list = [
    t('1', 'in_progress', 'Логин', '2026-11-29T00:00:00Z'),
    t('2', 'pending', 'Отчёт'),
    t('13', 'review', 'Деплой', '2026-11-01T00:00:00Z')
  ]
  const ids = (v: Parameters<typeof filterTasks>[1], q = '') => filterTasks(list, v, q, now).map((x) => String(x.id))
  assert.deepEqual(ids('active'), ['1', '2', '13'])
  assert.deepEqual(ids('in_progress'), ['1'])
  assert.deepEqual(ids('overdue'), ['1'])
  assert.deepEqual(ids('review'), ['13'])
  assert.deepEqual(ids('active', '#1'), ['1', '13'])
  assert.deepEqual(ids('active', 'отч'), ['2'])
})

test('shortens long bare links only', () => {
  const url = 'https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/view?node-id=100-200&p=f'
  assert.equal(shortenLinks(`Макет\n${url}.`), `Макет\n[figma.com/design/…](${url}).`)
  const md = `[макет](${url}) и <${url}>`
  assert.equal(shortenLinks(md), md)
  assert.equal(shortenLinks('см. https://ya.ru/a'), 'см. https://ya.ru/a')
  const wiki = 'https://en.wikipedia.org/wiki/Orca_(software)_with_a_long_name'
  assert.equal(shortenLinks(`(${wiki} )`), `(${wiki} )`)
  assert.equal(shortenLinks(`тут ${wiki}`), 'тут [en.wikipedia.org/wiki/…](https://en.wikipedia.org/wiki/Orca_%28software%29_with_a_long_name)')
})

test('long text, comment groups and mention pings', () => {
  assert.equal(isLong('коротко'), false)
  assert.equal(isLong('строка\n'.repeat(11)), true)
  assert.equal(isLong('а'.repeat(401)), true)
  const c = (id: number, author: string) => ({ id, author, text: 'x', date: String(id), system: false })
  assert.deepEqual(
    groupComments([c(1, 'А'), c(2, 'А'), c(3, 'Б'), c(4, 'А')]).map((g) => `${g.author}:${g.items.length}`),
    ['А:2', 'Б:1', 'А:1']
  )
  assert.equal(isMentionOnly('@Пётр Смирнов'), true)
  assert.equal(isMentionOnly('@Анна, @Олег Иванов!'), true)
  assert.equal(isMentionOnly('@Пётр Смирнов твой чек-лист выполнен'), false)
})
