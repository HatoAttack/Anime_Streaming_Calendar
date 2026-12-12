// 取得処理の計測(モック)。実 API の代わりに tests/fixtures/mockAnnict.ts の応答を使い、
// フェイクタイマー上の仮想時間でリクエスト数と表示までの時間を測る。実測ではない。
//
//   npm run bench
//
// 修正前のコード(fetchWorksForSeasons がある版)でも同じファイルを動かせるようにしてある。
import { afterAll, it, vi } from 'vitest'
import * as api from '../src/api'
import * as calendar from '../src/calendar'
import { createMockServer, generateMockWorks } from '../tests/fixtures/mockAnnict'

const LATENCY_MS = 400
const SCENARIOS = [
  ['通常期', '2026-08-15T03:00:00Z'],
  ['切り替え期', '2026-09-28T15:30:00Z'],
  ['切り替え期', '2026-10-01T15:30:00Z'],
] as const

interface Measure {
  requests: number
  firstDisplayMs: number | null
  completeMs: number
}

const rows: string[] = []

async function measureLegacy(now: Date): Promise<Measure> {
  const legacy = api as unknown as {
    fetchWorksForSeasons: (token: string, seasons: unknown[]) => Promise<unknown[]>
    seasonsForWeek: (now: Date) => unknown[]
  }
  const t0 = Date.now()
  const promise = legacy.fetchWorksForSeasons('t', legacy.seasonsForWeek(now))
  await vi.runAllTimersAsync()
  await promise
  const ms = Date.now() - t0
  return { requests: 0, firstDisplayMs: ms, completeMs: ms }
}

async function measureCurrent(now: Date, cache: unknown, maxAgeMs?: number): Promise<Measure> {
  const loader = await import('../src/loader')
  const t0 = Date.now()
  let first: number | null = null
  const promise = loader.loadSources(loader.planSources(now, null), {
    token: 't',
    cache: cache as never,
    now,
    maxAgeMs,
    onUpdate: (states) => {
      if (first !== null) return
      const { buildWeek } = calendar
      const days = buildWeek(loader.mergeSourceWorks(states) as never, null, now)
      if (days.some((day) => day.entries.length > 0)) first = Date.now() - t0
    },
  })
  await vi.runAllTimersAsync()
  await promise
  return { requests: 0, firstDisplayMs: first, completeMs: Date.now() - t0 }
}

function seconds(ms: number | null): string {
  return ms === null ? '-' : `${(ms / 1000).toFixed(1)}秒`
}

for (const [label, iso] of SCENARIOS) {
  it(`${label} ${iso}`, async () => {
    vi.useFakeTimers()
    const now = new Date(iso)
    vi.setSystemTime(now)
    const works = generateMockWorks({
      seasons: [1, 2, 3].map((index) => ({ year: 2026, index })),
      registeredUntil: new Date(now.getTime() + 14 * 86400000),
    })
    const server = createMockServer({ works, latencyMs: LATENCY_MS })
    vi.stubGlobal('fetch', server.fetch)
    const date = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric' }).format(now)
    const isLegacy = 'fetchWorksForSeasons' in api
    if (isLegacy) {
      const result = await measureLegacy(now)
      rows.push(`|${label} ${date}|初回|${server.requests.length}|${seconds(result.firstDisplayMs)}|${seconds(result.completeMs)}|`)
      // 修正前は結果を保存しないので、再訪時も初回と同じ
      rows.push(`|${label} ${date}|再訪(全件取得)|${server.requests.length}|${seconds(result.firstDisplayMs)}|${seconds(result.completeMs)}|`)
    } else {
      const { createMemoryCache } = await import('../src/cache')
      const cache = createMemoryCache()
      const first = await measureCurrent(now, cache)
      const firstRequests = server.requests.length
      rows.push(`|${label} ${date}|初回|${firstRequests}|${seconds(first.firstDisplayMs)}|${seconds(first.completeMs)}|`)
      // 30 分以内の再訪は保存済みの結果だけで表示し、それより後は表示したまま裏で取得し直す
      const { CACHE_MAX_AGE_MS } = await import('../src/loader')
      const before = server.requests.length
      const recent = await measureCurrent(now, cache, CACHE_MAX_AGE_MS)
      rows.push(`|${label} ${date}|再訪(30分以内)|${server.requests.length - before}|${seconds(recent.firstDisplayMs)}|${seconds(recent.completeMs)}|`)
      vi.setSystemTime(Date.now() + CACHE_MAX_AGE_MS)
      const afterRecent = server.requests.length
      const revisit = await measureCurrent(now, cache, CACHE_MAX_AGE_MS)
      rows.push(`|${label} ${date}|再訪(30分以降)|${server.requests.length - afterRecent}|${seconds(revisit.firstDisplayMs)}|${seconds(revisit.completeMs)}|`)
      void firstRequests
    }
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }, 120000)
}

afterAll(() => {
  process.stdout.write(`\n|閲覧日(日本時間)|訪問|リクエスト数|最初に表示されるまで|全取得完了まで|\n|---|---|---|---|---|\n${rows.join('\n')}\n`)
})
