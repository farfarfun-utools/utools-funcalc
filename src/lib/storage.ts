import { validName, type Value, type Variables } from './math'

export interface Entry {
  id: string
  expression: string
  value: Value
  createdAt: number
  inputs?: Variables
}

export interface Notebook {
  version: 1
  revision: number
  entries: Entry[]
  variables: Variables
}

export function emptyNotebook(): Notebook {
  return { version: 1, revision: 0, entries: [], variables: {} }
}

function validValue(value: unknown): value is Value {
  const number = (item: unknown): item is string => typeof item === 'string' && item.length <= 128 && /^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(item)
  if (number(value)) return true
  if (!Array.isArray(value) || !value.length || value.length > 16) return false
  if (value.every(number)) return true
  const width = Array.isArray(value[0]) ? value[0].length : 0
  return width > 0 && width <= 16 && value.every(row => Array.isArray(row) && row.length === width && row.every(number))
}

function validVariables(variables: unknown): variables is Variables {
  return !!variables && typeof variables === 'object' && !Array.isArray(variables)
    && Object.keys(variables).filter(name => name !== 'ans').length <= 64
    && Object.entries(variables).every(([name, value]) => (name === 'ans' || validName(name)) && validValue(value))
}

function validNotebook(state: Notebook): boolean {
  return state.version === 1 && Number.isSafeInteger(state.revision) && state.revision >= 0
    && Array.isArray(state.entries) && state.entries.every(entry => entry && typeof entry.id === 'string'
      && typeof entry.expression === 'string' && entry.expression.trim().length > 0 && entry.expression.length <= 500
      && (entry.inputs === undefined || validVariables(entry.inputs))
      && Number.isFinite(entry.createdAt) && entry.createdAt >= 0 && entry.createdAt <= 8640000000000000 && validValue(entry.value))
    && validVariables(state.variables)
}

export function uniqueEntries(entries: Entry[]): Entry[] {
  const seen = new Set<string>()
  return entries.filter(entry => {
    const inputs = entry.inputs
    const key = JSON.stringify([entry.expression, entry.value, inputs && Object.keys(inputs).sort().map(name => [name, inputs[name]])])
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

// 导入只读取数值和文本，不解析或执行历史表达式。
export function previewArchive(text: string, current: Notebook) {
  let archive: Notebook
  try { archive = JSON.parse(text) } catch { throw new Error('无法读取 JSON，请选择 FunCalc 导出的存档') }
  if (archive?.version !== 1) throw new Error('不支持此存档版本，目前支持版本 1')
  if (!validNotebook(archive)) throw new Error('存档中的历史、变量或数值格式无效，未导入')
  const incoming = archive.entries.map(({ expression, value, createdAt, inputs }) =>
    ({ id: crypto.randomUUID(), expression, value, createdAt, inputs }))
  const entries = uniqueEntries([...current.entries, ...incoming])
  const added = entries.length - current.entries.length
  const names = Object.keys(archive.variables)
  const fresh = names.filter(name => !Object.hasOwn(current.variables, name))
  const conflicts = names.filter(name => Object.hasOwn(current.variables, name)
    && JSON.stringify(archive.variables[name]) !== JSON.stringify(current.variables[name]))
  return {
    version: archive.version, total: incoming.length, added, fresh, conflicts,
    variables: archive.variables,
    next: { ...current, entries: entries.sort((a, b) => b.createdAt - a.createdAt) },
  }
}

export function mergeArchive(plan: ReturnType<typeof previewArchive>, selected: string[]): Notebook {
  const variables = { ...plan.next.variables }
  for (const name of selected) {
    if (Object.hasOwn(plan.variables, name)) variables[name] = plan.variables[name]
  }
  if (!validVariables(variables)) throw new Error('合并后超过 64 个变量，请减少勾选或只导入历史')
  return { ...plan.next, variables }
}

function errorDetail(cause: unknown): { name?: string; message?: string } | undefined {
  if (!cause || typeof cause !== 'object') return undefined
  const record = cause as { name?: unknown; message?: unknown }
  return {
    name: typeof record.name === 'string' ? record.name : undefined,
    message: typeof record.message === 'string' ? record.message : undefined,
  }
}

function saveErrorMessage(cause: unknown): string {
  const detail = errorDetail(cause)
  if (detail?.name === 'QuotaExceededError') return '保存失败：磁盘空间不足；原记录没有被覆盖'
  if (detail?.message) return `保存失败（${detail.message}），原记录没有被覆盖`
  return '保存失败，请检查磁盘空间；原记录没有被覆盖'
}

export function openNotebook(onClose?: () => void): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('funcalc-notebook', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('notebook')
    request.onsuccess = () => {
      const db = request.result
      let closed = false
      const notifyClose = () => {
        if (closed) return
        closed = true
        onClose?.()
      }
      db.onversionchange = () => {
        db.close()
        notifyClose()
      }
      db.onclose = notifyClose
      resolve(db)
    }
    request.onerror = () => reject(new Error('无法打开本机历史库，请检查磁盘空间和存储权限'))
    request.onblocked = () => reject(new Error('请关闭另一个算有所得窗口后重试'))
  })
}

export function readNotebook(db: IDBDatabase): Promise<Notebook> {
  return new Promise((resolve, reject) => {
    let settled = false
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    const transaction = db.transaction('notebook', 'readonly')
    const request = transaction.objectStore('notebook').get('state')
    let message = '读取历史失败，请重新载入'
    request.onerror = () => {
      const detail = errorDetail(request.error)
      if (detail?.message) message = `读取历史失败：${detail.message}`
    }
    transaction.oncomplete = () => {
      if (settled) return
      settled = true
      const state = request.result as Notebook | undefined
      if (state !== undefined && (!state || !validNotebook(state))) {
        reject(new Error('历史数据格式无法读取，已停止写入以保护原记录'))
      } else resolve(state ?? emptyNotebook())
    }
    transaction.onerror = () => {
      const detail = errorDetail(transaction.error ?? request.error)
      if (detail?.message) message = `读取历史失败：${detail.message}`
      fail(new Error(message))
    }
    transaction.onabort = () => {
      const detail = errorDetail(transaction.error ?? request.error)
      if (detail?.message && message === '读取历史失败，请重新载入') message = `读取历史失败：${detail.message}`
      fail(new Error(message))
    }
  })
}

// 历史与变量在同一事务提交；失败保留原记录，多窗口修改则拒绝覆盖。
export function saveNotebook(db: IDBDatabase, next: Notebook): Promise<Notebook> {
  return new Promise((resolve, reject) => {
    let settled = false
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    const transaction = db.transaction('notebook', 'readwrite')
    const store = transaction.objectStore('notebook')
    const request = store.get('state')
    let message = '保存失败，请检查磁盘空间；原记录没有被覆盖'
    let conflict = false
    let putError: unknown
    const saved = { ...next, revision: next.revision + 1 }
    request.onerror = () => {
      message = saveErrorMessage(request.error)
    }
    request.onsuccess = () => {
      if ((request.result?.revision ?? 0) !== next.revision) {
        conflict = true
        message = '历史已在另一个窗口更新，请重新载入后再计算'
        transaction.abort()
        return
      }
      try {
        const putRequest = store.put(saved, 'state')
        putRequest.onerror = () => {
          putError = putRequest.error
          message = saveErrorMessage(putRequest.error)
        }
      } catch (cause) {
        putError = cause
        message = saveErrorMessage(cause)
        transaction.abort()
      }
    }
    transaction.oncomplete = () => {
      if (settled) return
      settled = true
      resolve(saved)
    }
    transaction.onerror = () => {
      if (!conflict) {
        const cause = transaction.error ?? putError ?? request.error
        if (cause) message = saveErrorMessage(cause)
      }
      fail(new Error(message))
    }
    transaction.onabort = () => {
      if (!conflict) {
        const cause = transaction.error ?? putError ?? request.error
        if (cause) message = saveErrorMessage(cause)
      }
      fail(new Error(message))
    }
  })
}
