import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { calculate } from '../src/lib/math'
import { emptyNotebook, mergeArchive, previewArchive, uniqueEntries, openNotebook, readNotebook, saveNotebook, type Notebook } from '../src/lib/storage'

let db: IDBDatabase
beforeEach(async () => {
  vi.stubGlobal('indexedDB', new IDBFactory())
  db = await openNotebook()
})
afterEach(() => { db.close(); vi.unstubAllGlobals() })

function append(state: Notebook, expression: string): Notebook {
  const result = calculate(expression, state.variables)
  return { ...state, variables: result.variables, entries: [{ id: crypto.randomUUID(), expression, value: result.value, createdAt: Date.now() }, ...state.entries] }
}

test('重开数据库同时恢复变量和历史，修改变量不改写旧答案', async () => {
  let state = await saveNotebook(db, append(emptyNotebook(), 'price = 128'))
  state = await saveNotebook(db, append(state, 'price * 3'))
  await saveNotebook(db, append(state, 'price = 5'))
  db.close()
  db = await openNotebook()
  const restored = await readNotebook(db)
  expect(restored.variables.price).toBe('5')
  expect(restored.entries[1].value).toBe('384')
  expect(restored.entries).toHaveLength(3)
})

test('拒绝过期窗口覆盖，不丢失已提交历史', async () => {
  const first = await saveNotebook(db, append(emptyNotebook(), '1 + 2'))
  await expect(saveNotebook(db, append(emptyNotebook(), '4 + 5'))).rejects.toThrow('另一个窗口')
  expect(await readNotebook(db)).toEqual(first)
})

test('事务中止时历史和变量一起回滚', async () => {
  const first = await saveNotebook(db, append(emptyNotebook(), 'a = 3'))
  const original = db.transaction.bind(db)
  vi.spyOn(db, 'transaction').mockImplementation((...args) => {
    const transaction = original(...args)
    if (args[1] === 'readwrite') {
      const objectStore = transaction.objectStore.bind(transaction)
      vi.spyOn(transaction, 'objectStore').mockImplementation(name => {
        const store = objectStore(name)
        vi.spyOn(store, 'put').mockImplementation(() => { throw new DOMException('Disk full', 'QuotaExceededError') })
        return store
      })
    }
    return transaction
  })
  await expect(saveNotebook(db, append(first, 'a = 99'))).rejects.toThrow('保存失败')
  expect(await readNotebook(db)).toEqual(first)
})

test('清空历史不删除变量，不自动截断旧记录', async () => {
  const first = append(emptyNotebook(), 'a = 3')
  first.entries = Array.from({ length: 1100 }, (_, i) => ({ ...first.entries[0], id: String(i) }))
  const saved = await saveNotebook(db, first)
  expect((await readNotebook(db)).entries).toHaveLength(1100)
  await saveNotebook(db, { ...saved, entries: [] })
  expect((await readNotebook(db)).variables.a).toBe('3')
})

test('损坏的存档不会被当成空历史继续写入', async () => {
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction('notebook', 'readwrite')
    transaction.objectStore('notebook').put({ ...emptyNotebook(), variables: { x: '<script>' } }, 'state')
    transaction.oncomplete = () => resolve()
    transaction.onabort = () => reject(transaction.error)
  })
  await expect(readNotebook(db)).rejects.toThrow('停止写入')
})

test('onversionchange 关闭连接并通知上层重开恢复读写', async () => {
  const onClose = vi.fn()
  db.close()
  db = await openNotebook(onClose)
  const first = await saveNotebook(db, append(emptyNotebook(), 'x = 42'))
  db.onversionchange?.(new Event('versionchange') as IDBVersionChangeEvent)
  expect(onClose).toHaveBeenCalledTimes(1)
  db = await openNotebook(onClose)
  expect(await readNotebook(db)).toEqual(first)
})

test('旧存档只读预览、按项选择冲突与重复合并，不执行表达式，不沿用存档修订号或记录 ID', async () => {
  const saved = await saveNotebook(db, append(emptyNotebook(), 'price = 150'))
  const incoming = {
    version: 1, revision: 80, variables: { price: '128', ans: '130', count: '2' },
    entries: [...saved.entries, { id: saved.entries[0].id, expression: '1 / 0', value: '130', createdAt: 3 }],
  }
  const plan = previewArchive(JSON.stringify(incoming), saved)
  expect(plan).toMatchObject({ total: 2, added: 1, fresh: ['count'], conflicts: ['price', 'ans'] })
  expect(await readNotebook(db)).toEqual(saved)
  expect(mergeArchive(plan, ['price']).variables).toEqual({ price: '128', ans: '150' })
  const next = mergeArchive(plan, plan.fresh)
  expect(next.variables).toEqual({ price: '150', ans: '150', count: '2' })
  expect(next.entries[1].id).not.toBe(saved.entries[0].id)
  expect(next.entries[1].inputs).toBeUndefined()
  expect(next.entries[1].value).toBe('130')
  expect((await saveNotebook(db, next)).revision).toBe(2)
  await expect(saveNotebook(db, mergeArchive(plan, ['ans']))).rejects.toThrow('另一个窗口')
  const current = await readNotebook(db)
  expect(current.variables).toEqual(next.variables)
  expect(previewArchive(JSON.stringify(incoming), current).added).toBe(0)
})

test('损坏 JSON、无效快照与不规则矩阵不得开始写入，合并变量不超过容量', async () => {
  const state = append(emptyNotebook(), 'x = 1')
  const entry = state.entries[0]
  for (const bad of [
    null, { version: 2 }, { ...state, variables: { x: [['1'], ['2', '3']] } },
    { ...state, entries: [{ ...entry, inputs: { fake: [null] } }] },
    { ...state, entries: [{ ...entry, value: [['1'], []] }] },
    { ...state, variables: { constructor: '1' } },
    { ...state, entries: [{ ...entry, expression: 'x'.repeat(501) }] },
  ]) expect(() => previewArchive(JSON.stringify(bad), state)).toThrow()
  expect(() => previewArchive('{', state)).toThrow('JSON')
  const variables = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`v${i}`, '1']))
  const plan = previewArchive(JSON.stringify({ ...state, variables }), state)
  expect(() => mergeArchive(plan, plan.fresh)).toThrow('64')
  expect(mergeArchive(plan, []).variables).toEqual(state.variables)
  expect(await readNotebook(db)).toEqual(emptyNotebook())
})

test('相同结果但输入不同的记录都能追溯，输入顺序不影响去重', () => {
  const entry = append(emptyNotebook(), '1').entries[0]
  const first = { ...entry, inputs: { x: '3', y: '4' } }
  const second = { ...entry, inputs: { y: '4', x: '3' } }
  const third = { ...entry, inputs: { x: '4', y: '3' } }
  expect(uniqueEntries([first, second, third, entry])).toEqual([first, third, entry])
})
