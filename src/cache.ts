// クールごとの取得結果をブラウザの IndexedDB に保存する。
// localStorage では 2 クール分で容量(5MB 前後)を超えるおそれがあるため使わない。
// IndexedDB が使えない環境(プライベートモードの一部やテスト)ではメモリに保存する。
import type { ScheduleWork } from './schedule'

// 保存形式や判定方法を変えたら上げる。古い版の保存データは読まない
export const CACHE_VERSION = 3

export interface CachedSource {
  key: string
  version: number
  // 取得を始めた日時(ISO 8601)
  fetchedAt: string
  // 取得時の表示期間の開始(UTC ミリ秒)。今クール表示では、表示期間が変わると
  // 続きの取得を省いた範囲や前クールの引き継ぎ対象が変わるので、鮮度の判定に使う
  rangeStart: number | null
  works: ScheduleWork[]
  // 取得の一部が欠けていたか
  partial: boolean
}

export interface SourceCache {
  read(key: string): Promise<CachedSource | null>
  write(entry: CachedSource): Promise<void>
}

function currentVersion(entry: CachedSource | undefined): CachedSource | null {
  return entry && entry.version === CACHE_VERSION ? entry : null
}

const DB_NAME = 'aniyoubi'
const STORE = 'sources'

export function createMemoryCache(): SourceCache {
  const store = new Map<string, CachedSource>()
  return {
    async read(key) {
      return currentVersion(store.get(key))
    },
    async write(entry) {
      store.set(entry.key, structuredClone(entry))
    },
  }
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE, { keyPath: 'key' })
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export function createIndexedDbCache(): SourceCache {
  if (typeof indexedDB === 'undefined') return createMemoryCache()
  const fallback = createMemoryCache()
  let db: Promise<IDBDatabase> | null = null
  const getDb = () => (db ??= openDb())
  return {
    async read(key) {
      try {
        const database = await getDb()
        const entry = await new Promise<CachedSource | undefined>((resolve, reject) => {
          const request = database.transaction(STORE, 'readonly').objectStore(STORE).get(key)
          request.onsuccess = () => resolve(request.result as CachedSource | undefined)
          request.onerror = () => reject(request.error)
        })
        return currentVersion(entry)
      } catch {
        return fallback.read(key)
      }
    },
    async write(entry) {
      try {
        const database = await getDb()
        await new Promise<void>((resolve, reject) => {
          const tx = database.transaction(STORE, 'readwrite')
          tx.objectStore(STORE).put(entry)
          tx.oncomplete = () => resolve()
          tx.onerror = () => reject(tx.error)
        })
      } catch {
        await fallback.write(entry)
      }
    },
  }
}
