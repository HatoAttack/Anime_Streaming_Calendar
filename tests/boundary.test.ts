import { afterEach, describe, expect, it, vi } from 'vitest'
import { seasonsForWeek } from '../src/api'
import { createMemoryCache } from '../src/cache'
import { buildWeek, type DayColumn } from '../src/calendar'
import { loadSources, mergeSourceWorks, planSources, type SourceState } from '../src/loader'
import { mergeWorks, normalizeWork, type ScheduleWork } from '../src/schedule'
import type { Program } from '../src/types'
import { createMockServer, generateMockWorks, type MockWork } from './fixtures/mockAnnict'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

let nextId = 1
function program(startedAt: string, name: string): Program {
  return { annictId: nextId++, startedAt, rebroadcast: false, channel: { annictId: 1, name } }
}

function work(annictId: number, programs: Program[], overrides: Partial<ScheduleWork> = {}): ScheduleWork {
  return {
    ...normalizeWork({
      annictId,
      title: `作品${annictId}`,
      media: 'TV',
      officialSiteUrl: null,
      seasonName: 'SUMMER',
      programs: { nodes: programs, pageInfo: { hasNextPage: false, endCursor: null } },
    }),
    ...overrides,
  }
}

function summary(days: DayColumn[]) {
  return days.flatMap((day) => day.entries.map((entry) => ({
    date: day.dateLabel,
    workId: entry.workId,
    time: entry.time,
    status: entry.status,
    isLate: entry.isLate,
    services: entry.services.map((service) => service.key),
  })))
}

// 夏作品: Netflix が毎週土曜 0:00 先行、dアニメストアが月曜 12:00 に遅れ配信。最終回は 10/3(Netflix)と 10/5(dアニメストア)
function summerWork(): Program[] {
  const programs: Program[] = []
  for (let week = 0; week < 13; week++) {
    const netflix = new Date(Date.UTC(2026, 6, 10, 15) + week * 7 * 86400000)
    const danime = new Date(netflix.getTime() + 2 * 86400000 + 12 * 3600000)
    programs.push(program(netflix.toISOString(), 'Netflix'), program(danime.toISOString(), 'dアニメストア'))
  }
  return programs
}

describe('クール切り替え期の番組表', () => {
  it('2026年10月2日: 夏作品の最終回・遅れ配信と秋作品の第1話を同じ週に表示する', () => {
    const now = new Date('2026-10-02T03:00:00Z')
    const summer = work(1, summerWork())
    const autumn = work(2, [program('2026-10-04T14:00:00Z', 'Netflix'), program('2026-10-11T14:00:00Z', 'Netflix')], { seasonName: 'AUTUMN' })
    const result = summary(buildWeek([summer, autumn], null, now))
    expect(result).toEqual([
      { date: '10/3', workId: 1, time: '00:00', status: 'registered', isLate: false, services: ['netflix'] },
      { date: '10/4', workId: 2, time: '23:00', status: 'registered', isLate: false, services: ['netflix'] },
      { date: '10/5', workId: 1, time: '12:00', status: 'registered', isLate: true, services: ['danime'] },
    ])
  })

  it('最終話を配信し終えた作品は翌週に推定枠を出さない', () => {
    const now = new Date('2026-10-12T03:00:00Z')
    const programs = summerWork()
    const finals = programs.slice(-2).map((p) => p.annictId!)
    const ended = work(1, programs, { finalProgramIds: finals })
    expect(summary(buildWeek([ended], null, now))).toEqual([])
    // 最終話かどうか未確認なら、次回未登録として推定枠を出す
    const unknown = work(1, programs)
    expect(summary(buildWeek([unknown], null, now)).map(({ date, status }) => [date, status])).toEqual([
      ['10/12', 'estimated'],
      ['10/17', 'estimated'],
    ])
  })

  it('最終話を配信したサービスだけ終了扱いにし、最終話が未登録のサービスは推定枠を残す', () => {
    // Netflix は 10/3 に最終話を配信済み。dアニメストアは 9/28 の第12話までしか登録がない
    const now = new Date('2026-10-06T03:00:00Z')
    const programs = summerWork().slice(0, -1)
    const finalNetflix = programs[programs.length - 1].annictId!
    const result = summary(buildWeek([work(1, programs, { finalProgramIds: [finalNetflix] })], null, now))
    expect(result.map(({ date, status, services }) => [date, status, services])).toEqual([
      ['10/5', 'estimated', ['danime']],
    ])
  })

  it('特別編成では登録済みの日時を優先し、元の曜日に推定枠を出さない', () => {
    const now = new Date('2026-10-01T03:00:00Z')
    const programs = [
      program('2026-09-24T12:00:00Z', 'Netflix'),
      program('2026-10-02T13:30:00Z', 'Netflix'),
      program('2026-10-08T12:00:00Z', 'Netflix'),
    ]
    expect(summary(buildWeek([work(1, programs)], null, now)).map(({ date, time, status }) => [date, time, status])).toEqual([
      ['10/2', '22:30', 'registered'],
    ])
  })

  it('翌週以降が登録済みの休止週には推定枠を出さない', () => {
    const now = new Date('2026-10-01T03:00:00Z')
    const programs = [program('2026-09-24T12:00:00Z', 'Netflix'), program('2026-10-08T12:00:00Z', 'Netflix')]
    expect(summary(buildWeek([work(1, programs)], null, now))).toEqual([])
  })

  it('9/24 だけ登録された作品は 10/1 に推定枠として表示し、登録済みと区別する', () => {
    const now = new Date('2026-10-01T03:00:00Z')
    const days = buildWeek([work(1, [program('2026-09-24T03:00:00Z', 'Netflix')])], null, now)
    const entries = days.flatMap((day) => day.entries.map((entry) => [day.dateLabel, entry.status, entry.estimatedFromLabel]))
    expect(entries).toEqual([['10/1', 'estimated', '9/24']])
  })

  it('同じ作品が複数のクールから取得されても同一の配信枠を重複させない', () => {
    const now = new Date('2026-10-02T03:00:00Z')
    const programs = summerWork()
    const fromSummer = work(1, programs)
    const fromAutumn = work(1, programs.slice(-4), { seasonName: 'AUTUMN' })
    const merged = mergeWorks([[fromSummer], [fromAutumn]])
    expect(merged).toHaveLength(1)
    expect(summary(buildWeek(merged, null, now))).toHaveLength(2)
  })

  it('他クールのプレビューでは曜日ごとに全作品を並べる', () => {
    const now = new Date('2026-10-02T03:00:00Z')
    const result = summary(buildWeek([work(1, summerWork())], null, now, false))
    expect(result.map(({ date, status, isLate }) => [date, status, isLate])).toEqual([
      ['10/3', 'registered', false],
      ['10/5', 'registered', true],
    ])
  })
})

describe('読み込むクール', () => {
  it('9月下旬は夏と秋を読み込み、春から続く作品を引き継ぐ', () => {
    expect(planSources(new Date('2026-09-20T03:00:00Z'), null).map((s) => s.key)).toEqual([
      'airing:2026-summer', 'airing:2026-autumn', 'carry:2026-spring',
    ])
  })

  it('10月2日は秋を読み込み、夏から続く作品を引き継ぐ', () => {
    expect(planSources(new Date('2026-10-02T03:00:00Z'), null).map((s) => s.key)).toEqual([
      'airing:2026-autumn', 'carry:2026-summer',
    ])
  })

  it('年をまたぐ週は秋と翌年冬を読み込む', () => {
    expect(seasonsForWeek(new Date('2026-12-30T03:00:00Z'))).toEqual([
      { year: 2026, index: 3 }, { year: 2027, index: 0 },
    ])
    expect(planSources(new Date('2027-01-05T03:00:00Z'), null).map((s) => s.key)).toEqual([
      'airing:2027-winter', 'carry:2026-autumn',
    ])
  })

  it('他クールのプレビューは選んだクールだけを全件取得する', () => {
    expect(planSources(new Date('2026-10-02T03:00:00Z'), { year: 2026, index: 1 }).map((s) => s.key)).toEqual([
      'full:2026-spring',
    ])
  })
})

// 実 API の代わりにモックで、取得から番組表までを通して確かめる
function mockWithCrafted(now: Date): MockWork[] {
  const works = generateMockWorks({
    seasons: [{ year: 2026, index: 2 }, { year: 2026, index: 3 }, { year: 2027, index: 0 }],
    registeredUntil: new Date(now.getTime() + 14 * 86400000),
    worksPerSeason: 60,
  })
  const episodeIds = Array.from({ length: 13 }, (_, i) => 900000 + i)
  const summerPrograms = summerWork().map((p, i) => ({
    annictId: 800000 + i,
    startedAt: p.startedAt,
    rebroadcast: false,
    channel: p.channel,
    episodeId: episodeIds[Math.floor(i / 2)],
  }))
  // テレビ局の予定を大量に足して、続きのページの取得が必要な作品にする
  for (let i = 0; i < 150; i++) {
    summerPrograms.push({
      annictId: 850000 + i,
      startedAt: new Date(Date.UTC(2026, 6, 10, 10) + (i % 13) * 7 * 86400000 + Math.floor(i / 13) * 60000).toISOString(),
      rebroadcast: false,
      channel: { annictId: 99, name: `テレビ局${i % 10}` },
      episodeId: episodeIds[i % 13],
    })
  }
  works.push({
    annictId: 1, title: '夏の作品', media: 'TV', officialSiteUrl: null, seasonName: 'SUMMER', seasonSlug: '2026-summer',
    programs: summerPrograms, episodeIds, watchersCount: 1,
  })
  works.push({
    annictId: 2, title: '秋の作品', media: 'TV', officialSiteUrl: null, seasonName: 'AUTUMN', seasonSlug: '2026-autumn',
    programs: [{ annictId: 810000, startedAt: '2026-10-04T14:00:00Z', rebroadcast: false, channel: { annictId: 1, name: 'Netflix' }, episodeId: 910000 }],
    episodeIds: [910000], watchersCount: 1,
  })
  return works
}

async function runLoad(now: Date, server: ReturnType<typeof createMockServer>, cache = createMemoryCache()) {
  const updates: SourceState[][] = []
  const promise = loadSources(planSources(now, null), {
    token: 't', cache, now, onUpdate: (states) => updates.push(states),
  })
  await vi.runAllTimersAsync()
  return { states: await promise, updates, cache }
}

describe('取得から表示まで(モック)', () => {
  it('10月2日に夏作品の最終回・遅れ配信と秋作品の第1話がそろう', async () => {
    vi.useFakeTimers()
    const now = new Date('2026-10-02T03:00:00Z')
    vi.setSystemTime(now)
    const server = createMockServer({ works: mockWithCrafted(now), latencyMs: 100 })
    vi.stubGlobal('fetch', server.fetch)
    const { states } = await runLoad(now, server)
    expect(states.every((state) => !state.error && !state.partial)).toBe(true)
    const days = buildWeek(mergeSourceWorks(states), null, now)
    const crafted = summary(days).filter((entry) => entry.workId <= 2)
    expect(crafted.map(({ date, workId, status, isLate }) => [date, workId, status, isLate])).toEqual([
      ['10/3', 1, 'registered', false],
      ['10/4', 2, 'registered', false],
      ['10/5', 1, 'registered', true],
    ])
  })

  it('最終話を配信し終えた夏作品は、翌週に推定枠が出ない', async () => {
    vi.useFakeTimers()
    const now = new Date('2026-10-12T03:00:00Z')
    vi.setSystemTime(now)
    const server = createMockServer({ works: mockWithCrafted(now), latencyMs: 100 })
    vi.stubGlobal('fetch', server.fetch)
    const { states } = await runLoad(now, server)
    const summer = mergeSourceWorks(states).find((w) => w.annictId === 1)!
    expect(summer.finalProgramIds).toEqual(expect.arrayContaining([800024, 800025]))
    const days = buildWeek(mergeSourceWorks(states), null, now)
    expect(summary(days).filter((entry) => entry.workId === 1)).toEqual([])
  })

  it('再訪時は保存済みの番組表を通信前に表示し、裏で更新する', async () => {
    vi.useFakeTimers()
    const now = new Date('2026-10-02T03:00:00Z')
    vi.setSystemTime(now)
    const server = createMockServer({ works: mockWithCrafted(now), latencyMs: 100 })
    vi.stubGlobal('fetch', server.fetch)
    const { cache } = await runLoad(now, server)
    const firstRequests = server.requests.length

    const second = await runLoad(now, server, cache)
    const firstUpdate = second.updates[0]
    expect(mergeSourceWorks(firstUpdate).length).toBeGreaterThan(0)
    expect(firstUpdate.some((state) => state.loading)).toBe(true)
    expect(server.requests.length).toBe(firstRequests * 2)
  })

  it('一部のクールの取得に失敗しても、保存済みの番組表を残して欠損を知らせる', async () => {
    vi.useFakeTimers()
    const now = new Date('2026-10-02T03:00:00Z')
    vi.setSystemTime(now)
    const server = createMockServer({ works: mockWithCrafted(now), latencyMs: 100 })
    vi.stubGlobal('fetch', server.fetch)
    const { cache, states: before } = await runLoad(now, server)
    const carryCount = before.find((s) => s.source.kind === 'carry')!.works.length
    expect(carryCount).toBeGreaterThan(0)

    // 前クールの一覧(SeasonScan)だけ失敗させる
    vi.stubGlobal('fetch', async (url: string, init: { body: string }) => {
      if (init.body.includes('SeasonScan')) return { ok: false, status: 500, headers: new Headers() } as Response
      return server.fetch(url, init)
    })
    const { states } = await runLoad(now, server, cache)
    const carry = states.find((s) => s.source.kind === 'carry')!
    expect(carry.error).toContain('HTTP 500')
    expect(carry.works.length).toBe(carryCount)
    expect(states.find((s) => s.source.kind === 'airing')!.error).toBeNull()
  })

  it('中断した読み込みの結果で新しい表示を上書きしない', async () => {
    vi.useFakeTimers()
    const now = new Date('2026-10-02T03:00:00Z')
    vi.setSystemTime(now)
    const server = createMockServer({ works: mockWithCrafted(now), latencyMs: 100 })
    vi.stubGlobal('fetch', server.fetch)
    const controller = new AbortController()
    const updates: SourceState[][] = []
    const promise = loadSources(planSources(now, null), {
      token: 't', cache: createMemoryCache(), now, signal: controller.signal, onUpdate: (s) => updates.push(s),
    })
    await vi.advanceTimersByTimeAsync(150)
    controller.abort()
    const count = updates.length
    await vi.runAllTimersAsync()
    await promise
    expect(updates.length).toBe(count)
  })

  it('同時に送るリクエストを 3 件までに抑え、429 では待ってから再試行する', async () => {
    vi.useFakeTimers()
    const now = new Date('2026-10-02T03:00:00Z')
    vi.setSystemTime(now)
    const server = createMockServer({ works: mockWithCrafted(now), latencyMs: 100, maxConcurrent: 2 })
    vi.stubGlobal('fetch', server.fetch)
    const { states } = await runLoad(now, server)
    expect(server.maxInFlight).toBeLessThanOrEqual(2)
    expect(server.rateLimited).toBeGreaterThan(0)
    expect(states.every((state) => !state.error)).toBe(true)
  })
})
