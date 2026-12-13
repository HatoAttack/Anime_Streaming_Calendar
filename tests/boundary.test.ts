import { afterEach, describe, expect, it, vi } from 'vitest'
import { seasonsForWeek } from '../src/api'
import { createMemoryCache } from '../src/cache'
import { buildWeek, type DayColumn } from '../src/calendar'
import { CACHE_MAX_AGE_MS, loadSources, mergeSourceWorks, planSources, type SourceState } from '../src/loader'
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

  it('最終話と確認できた回を配信し終えた作品は翌週に推定枠を出さない', () => {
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

  it('推定枠だけを根拠に、登録済みの最速配信を遅れ配信扱いにしない', () => {
    // A(Netflix)は初回が最速で、今週は 10/3 23:00 に登録済み。
    // B(dアニメストア)は後発で、9/26 21:00 を最後に未登録のため 10/3 21:00 が推定枠になる
    const now = new Date('2026-10-02T03:00:00Z')
    const programs = [
      program('2026-07-01T14:00:00Z', 'Netflix'),
      program('2026-07-02T12:00:00Z', 'dアニメストア'),
      program('2026-09-26T12:00:00Z', 'dアニメストア'),
      program('2026-10-03T14:00:00Z', 'Netflix'),
    ]
    const result = summary(buildWeek([work(1, programs)], null, now))
    expect(result.map(({ date, time, status, isLate, services }) => [date, time, status, isLate, services])).toEqual([
      ['10/3', '21:00', 'estimated', true, ['danime']],
      ['10/3', '23:00', 'registered', false, ['netflix']],
    ])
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
function mockWithCrafted(now: Date, { finalTitled = true, registeredEpisodes = 13 } = {}): MockWork[] {
  const works = generateMockWorks({
    seasons: [{ year: 2026, index: 2 }, { year: 2026, index: 3 }, { year: 2027, index: 0 }],
    registeredUntil: new Date(now.getTime() + 14 * 86400000),
    worksPerSeason: 60,
  })
  const episodeIds = Array.from({ length: 13 }, (_, i) => 900000 + i)
  const summerPrograms = summerWork().slice(0, registeredEpisodes * 2).map((p, i) => ({
    annictId: 800000 + i,
    startedAt: p.startedAt,
    rebroadcast: false,
    channel: p.channel,
    episodeId: episodeIds[Math.floor(i / 2)],
  }))
  // テレビ局の予定を大量に足して、続きのページの取得が必要な作品にする
  for (let i = 0; i < 150; i++) {
    if (i % 13 >= registeredEpisodes) continue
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
    programs: summerPrograms, episodeIds: episodeIds.slice(0, registeredEpisodes), finalTitled, watchersCount: 1,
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

  it('次の話数が未登録なだけ(全12話の第8話まで登録)では終了扱いせず、推定枠を出す', async () => {
    vi.useFakeTimers()
    // 第8話は Netflix 8/29(土)・dアニメストア 8/31(月)。9/2 に開くと次回は未登録
    const now = new Date('2026-09-02T03:00:00Z')
    vi.setSystemTime(now)
    const server = createMockServer({ works: mockWithCrafted(now, { registeredEpisodes: 8, finalTitled: false }), latencyMs: 100 })
    vi.stubGlobal('fetch', server.fetch)
    const { states } = await runLoad(now, server)
    const summer = mergeSourceWorks(states).find((w) => w.annictId === 1)!
    expect(summer.finalProgramIds).toEqual([])
    const days = buildWeek(mergeSourceWorks(states), null, now)
    expect(summary(days).filter((entry) => entry.workId === 1).map(({ date, status }) => [date, status])).toEqual([
      ['9/5', 'estimated'],
      ['9/7', 'estimated'],
    ])
  })

  it('最終話の遅れ配信は、先行サービスの終了確定後も登録済みの枠として残す', async () => {
    vi.useFakeTimers()
    // Netflix は 10/3 に最終話を配信済み(未確認なら 10/10 に推定枠が出る)。dアニメストアの最終話は 10/5
    const now = new Date('2026-10-06T03:00:00Z')
    vi.setSystemTime(now)
    const server = createMockServer({ works: mockWithCrafted(now), latencyMs: 100 })
    vi.stubGlobal('fetch', server.fetch)
    const { states } = await runLoad(now, server)
    const days = buildWeek(mergeSourceWorks(states), null, now)
    expect(summary(days).filter((entry) => entry.workId === 1).map(({ date, status, services }) => [date, status, services])).toEqual([
      ['10/5', 'registered', ['danime']],
    ])
  })

  it('両端のページに同じサービスがあり、中間ページだけにある今週の特別編成も取得する', async () => {
    vi.useFakeTimers()
    const now = new Date('2026-10-02T03:00:00Z')
    vi.setSystemTime(now)
    const programs: MockWork['programs'] = []
    let id = 700000
    const push = (startedAt: number, name: string) => programs.push({
      annictId: id++, startedAt: new Date(startedAt).toISOString(), rebroadcast: false, channel: { annictId: 1, name }, episodeId: null,
    })
    const day = 86400000
    // 古い予定 300 件(Netflix の毎週配信を含む)
    for (let i = 0; i < 300; i++) push(Date.UTC(2026, 6, 1) + i * 3600000 * 6, i % 10 === 0 ? 'Netflix' : `テレビ局${i % 7}`)
    // 今週の特別編成(Netflix、10/3 22:30)。古い順でも新しい順でも 100 件目より内側にある
    push(Date.UTC(2026, 9, 3, 13, 30), 'Netflix')
    for (let i = 0; i < 99; i++) push(Date.UTC(2026, 9, 1) + i * 3600000, `テレビ局${i % 7}`)
    // 将来の予定 150 件(Netflix を含む)
    for (let i = 0; i < 150; i++) push(Date.UTC(2026, 9, 8) + i * 3600000 * 4, i % 10 === 0 ? 'Netflix' : `テレビ局${i % 7}`)
    const works = mockWithCrafted(now)
    works.push({
      annictId: 3, title: '特別編成の作品', media: 'TV', officialSiteUrl: null, seasonName: 'AUTUMN', seasonSlug: '2026-autumn',
      programs, episodeIds: [], watchersCount: 0,
    })
    const server = createMockServer({ works, latencyMs: 100 })
    vi.stubGlobal('fetch', server.fetch)
    const { states } = await runLoad(now, server)
    const days = buildWeek(mergeSourceWorks(states), null, now)
    expect(summary(days).filter((entry) => entry.workId === 3).map(({ date, time, status }) => [date, time, status])).toEqual([
      ['10/3', '22:30', 'registered'],
    ])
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

  it('有効な保存結果があれば通信せずに表示し、表示期間が変わると表示したまま取得し直す', async () => {
    vi.useFakeTimers()
    const now = new Date('2026-10-02T03:00:00Z')
    vi.setSystemTime(now)
    const server = createMockServer({ works: mockWithCrafted(now), latencyMs: 100 })
    vi.stubGlobal('fetch', server.fetch)
    const cache = createMemoryCache()
    const load = async (at: Date) => {
      const updates: SourceState[][] = []
      const promise = loadSources(planSources(at, null), {
        token: 't', cache, now: at, maxAgeMs: CACHE_MAX_AGE_MS, onUpdate: (s) => updates.push(s),
      })
      await vi.runAllTimersAsync()
      await promise
      return updates
    }
    await load(now)
    const requests = server.requests.length
    const cached = await load(now)
    expect(server.requests.length).toBe(requests)
    expect(cached[cached.length - 1].every((state) => !state.loading)).toBe(true)
    // 翌日は表示期間が変わるので、保存結果を表示したまま取得し直す
    const nextDay = new Date(now.getTime() + 86400000)
    const updates = await load(nextDay)
    expect(server.requests.length).toBeGreaterThan(requests)
    expect(mergeSourceWorks(updates[0]).length).toBeGreaterThan(0)
  })

  it('話数IDのない旧版の保存結果は期限内でも使わず、別の話数を両方表示する', async () => {
    vi.useFakeTimers()
    const now = new Date('2026-10-02T03:00:00Z')
    vi.setSystemTime(now)
    const plan = (annictId: number, startedAt: string, name: string, episodeId: number) =>
      ({ annictId, startedAt, rebroadcast: false, channel: { annictId: 1, name }, episodeId })
    const works: MockWork[] = [{
      annictId: 3, title: '別話の作品', media: 'TV', officialSiteUrl: null, seasonName: 'AUTUMN', seasonSlug: '2026-autumn',
      programs: [
        plan(820000, '2026-10-03T14:30:00Z', 'ABEMAビデオ', 920011),
        plan(820001, '2026-10-03T16:00:00Z', 'ABEMAアニメ', 920012),
      ],
      episodeIds: [920011, 920012], watchersCount: 1,
    }]
    const server = createMockServer({ works, latencyMs: 100 })
    vi.stubGlobal('fetch', server.fetch)
    const { cache } = await runLoad(now, server)
    const sources = planSources(now, null)
    for (const { key } of sources) {
      const entry = await cache.read(key)
      if (!entry) continue
      const old = entry.works.map((w) => ({ ...w, programs: w.programs.map((p) => ({ ...p, episodeId: undefined })) }))
      await cache.write({ ...entry, version: 2, works: old })
    }
    const promise = loadSources(sources, { token: 't', cache, now, maxAgeMs: CACHE_MAX_AGE_MS, onUpdate: () => {} })
    await vi.runAllTimersAsync()
    const days = buildWeek(mergeSourceWorks(await promise), null, now)
    expect(days.flatMap((day) => day.entries.map((entry) => [day.dateLabel, entry.time]))).toEqual([
      ['10/3', '23:30'], ['10/4', '01:00'],
    ])
  })

  it('話数が未登録の予定も取りこぼさず、同じ回の再配信は 1 枚にまとめ、欠損扱いにしない', async () => {
    vi.useFakeTimers()
    const now = new Date('2026-10-02T03:00:00Z')
    vi.setSystemTime(now)
    const plan = (annictId: number, startedAt: string, name: string, episodeId: number | null) =>
      ({ annictId, startedAt, rebroadcast: false, channel: { annictId: 1, name }, episodeId })
    // 先週の第10話は話数登録済み。今週の第11話はまだ話数が登録されていない
    const works: MockWork[] = [{
      annictId: 5, title: '話数未登録の作品', media: 'TV', officialSiteUrl: null, seasonName: 'AUTUMN', seasonSlug: '2026-autumn',
      programs: [
        plan(830000, '2026-09-29T14:30:00Z', 'ABEMAビデオ', 930010),
        plan(830001, '2026-09-29T15:00:00Z', 'ABEMAアニメ', 930010),
        plan(830002, '2026-10-06T14:30:00Z', 'ABEMAビデオ', null),
        plan(830003, '2026-10-06T15:00:00Z', 'ABEMAアニメ', null),
      ],
      episodeIds: [930010], watchersCount: 1,
    }]
    const server = createMockServer({ works, latencyMs: 100 })
    vi.stubGlobal('fetch', server.fetch)
    const { states } = await runLoad(now, server)
    expect(states.every((state) => !state.partial && state.error === null)).toBe(true)
    const work5 = mergeSourceWorks(states).find((w) => w.annictId === 5)!
    expect(work5.programs.map((p) => [p.id, p.episodeId ?? null])).toEqual([
      [830000, 930010], [830001, 930010], [830002, null], [830003, null],
    ])
    const days = buildWeek(mergeSourceWorks(states), null, now)
    expect(summary(days).filter((entry) => entry.workId === 5).map(({ date, time, status }) => [date, time, status])).toEqual([
      ['10/6', '23:30', 'registered'],
    ])
  })

  it.each([
    ['別の話数なら後の回を表示する', 930012, ['10/7', '01:00']],
    ['同じ話数なら早い回だけを表示する', 930011, ['10/6', '23:30']],
    ['話数が未登録なら時間の近さでまとめ、予定は残す', null, ['10/6', '23:30']],
  ] as const)('他クールのプレビューでも話数を確かめて再配信をまとめる: %s', async (_, lastEpisode, expected) => {
    vi.useFakeTimers()
    const now = new Date('2026-10-02T03:00:00Z')
    vi.setSystemTime(now)
    const plan = (annictId: number, startedAt: string, name: string, episodeId: number | null) =>
      ({ annictId, startedAt, rebroadcast: false, channel: { annictId: 1, name }, episodeId })
    const works: MockWork[] = [{
      annictId: 6, title: 'プレビューの作品', media: 'TV', officialSiteUrl: null, seasonName: 'SUMMER', seasonSlug: '2026-summer',
      programs: [
        plan(840000, '2026-09-22T14:30:00Z', 'ABEMAビデオ', 930010),
        plan(840001, '2026-09-22T16:00:00Z', 'ABEMAアニメ', 930010),
        plan(840002, '2026-09-29T14:30:00Z', 'ABEMAビデオ', lastEpisode === null ? null : 930011),
        plan(840003, '2026-09-29T16:00:00Z', 'ABEMAアニメ', lastEpisode),
      ],
      episodeIds: [930010, 930011, 930012], watchersCount: 1,
    }]
    const server = createMockServer({ works, latencyMs: 100 })
    vi.stubGlobal('fetch', server.fetch)
    const promise = loadSources(planSources(now, { year: 2026, index: 2 }), {
      token: 't', cache: createMemoryCache(), now, onUpdate: () => {},
    })
    await vi.runAllTimersAsync()
    const states = await promise
    expect(states.every((state) => !state.partial && state.error === null)).toBe(true)
    const merged = mergeSourceWorks(states)
    expect(merged.find((w) => w.annictId === 6)!.programs).toHaveLength(4)
    const days = buildWeek(merged, null, now, false)
    expect(summary(days).map(({ date, time }) => [date, time])).toEqual([expected])
  })

  it('部分応答で一部の作品が欠けても、保存済みの番組を表示に残し、欠けのない保存結果を上書きしない', async () => {
    vi.useFakeTimers()
    const now = new Date('2026-10-02T03:00:00Z')
    vi.setSystemTime(now)
    const server = createMockServer({ works: mockWithCrafted(now), latencyMs: 100 })
    vi.stubGlobal('fetch', server.fetch)
    const cache = createMemoryCache()
    await runLoad(now, server, cache)
    const good = await cache.read('airing:2026-autumn')
    expect(good!.works.some((w) => w.annictId === 2)).toBe(true)

    // 更新時は HTTP 200 で、秋の作品(ID 2)だけ null と GraphQL の errors を返す
    vi.setSystemTime(now.getTime() + 2 * 60 * 60 * 1000)
    vi.stubGlobal('fetch', async (url: string, init: { body: string }) => {
      const res = await server.fetch(url, init)
      if (!init.body.includes('SeasonWorks')) return res
      const body = await res.json() as { data: { searchWorks: { nodes: ({ annictId: number } | null)[] } } }
      body.data.searchWorks.nodes = body.data.searchWorks.nodes.map((node) => (node?.annictId === 2 ? null : node))
      return { ...res, ok: true, status: 200, json: async () => ({ ...body, errors: [{ message: 'partial' }] }) } as Response
    })
    const { states } = await runLoad(now, server, cache)
    const autumn = states.find((s) => s.source.key === 'airing:2026-autumn')!
    expect(autumn.partial).toBe(true)
    expect(autumn.loading).toBe(false)
    // 最後に欠けなく取得できた日時と、今回の取得日時を区別する
    expect(autumn.completeAt).toBe(good!.fetchedAt)
    expect(autumn.fetchedAt).not.toBe(good!.fetchedAt)
    const days = buildWeek(mergeSourceWorks(states), null, now)
    expect(summary(days).filter((entry) => entry.workId === 2).map(({ date, status }) => [date, status])).toEqual([
      ['10/4', 'registered'],
    ])
    expect(await cache.read('airing:2026-autumn')).toEqual(good)
  })

  it('部分取得で表示した新番組は、再読み込み中も通信失敗後も消さない', async () => {
    vi.useFakeTimers()
    const now = new Date('2026-10-02T03:00:00Z')
    vi.setSystemTime(now)
    const server = createMockServer({ works: mockWithCrafted(now), latencyMs: 100 })
    type Body = { data: { searchWorks: { nodes: ({ annictId: number } | null)[] } } }
    // 秋の作品(ID 2)を含めるかと、GraphQL の errors を付けるかを切り替える
    const respond = (includeB: boolean, partial: boolean) => async (url: string, init: { body: string }) => {
      const res = await server.fetch(url, init)
      if (!init.body.includes('SeasonWorks')) return res
      const body = await res.json() as Body
      if (!includeB) body.data.searchWorks.nodes = body.data.searchWorks.nodes.filter((node) => node?.annictId !== 2)
      const json = partial ? { ...body, errors: [{ message: 'partial' }] } : body
      return { ...res, ok: true, status: 200, json: async () => json } as Response
    }
    const cache = createMemoryCache()
    const load = async (previous?: SourceState[]) => {
      const updates: SourceState[][] = []
      const promise = loadSources(planSources(now, null), {
        token: 't', cache, now, previous, onUpdate: (s) => updates.push(s),
      })
      await vi.runAllTimersAsync()
      return { states: await promise, updates }
    }
    const hasB = (states: readonly SourceState[]) => mergeSourceWorks(states).some((w) => w.annictId === 2)

    // 1. 欠けなく取得(B はまだ登録されていない)
    vi.stubGlobal('fetch', respond(false, false))
    const first = await load()
    expect(hasB(first.states)).toBe(false)
    // 2. 部分応答で B を取得。画面には出るが、欠けのない保存結果(B なし)は上書きしない
    vi.stubGlobal('fetch', respond(true, true))
    const second = await load(first.states)
    expect(hasB(second.states)).toBe(true)
    expect((await cache.read('airing:2026-autumn'))!.works.some((w) => w.annictId === 2)).toBe(false)
    // 3. 再読み込みして通信に失敗しても、直前の表示にあった B を残す
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 503, headers: new Headers() }) as Response)
    const third = await load(second.states)
    expect(third.updates.every(hasB)).toBe(true)
    expect(hasB(third.states)).toBe(true)
    expect(third.states.find((s) => s.source.key === 'airing:2026-autumn')!.error).toContain('HTTP 503')
    const days = buildWeek(mergeSourceWorks(third.states), null, now)
    expect(summary(days).filter((entry) => entry.workId === 2).map(({ date }) => date)).toEqual(['10/4'])

    // 4. 欠けなく取り直せたら最新の結果に置き換え、消えた作品は残さない
    vi.stubGlobal('fetch', respond(false, false))
    const fourth = await load(third.states)
    expect(hasB(fourth.states)).toBe(false)
  })

  it('最新100件より後ろにある先行サービスの最終話も確認し、翌週に推定枠を出さない', async () => {
    vi.useFakeTimers()
    const now = new Date('2026-10-12T03:00:00Z')
    vi.setSystemTime(now)
    const programs: MockWork['programs'] = []
    let id = 600000
    const push = (startedAt: number, name: string, episodeId: number | null) => programs.push({
      annictId: id++, startedAt: new Date(startedAt).toISOString(), rebroadcast: false, channel: { annictId: 1, name }, episodeId,
    })
    const day = 86400000
    // 第1話〜第12話: Netflix は土曜 0:00、dアニメストアは月曜 12:00
    for (let e = 0; e < 12; e++) {
      push(Date.UTC(2026, 6, 17, 15) + e * 7 * day, 'Netflix', 500 + e)
      push(Date.UTC(2026, 6, 20, 3) + e * 7 * day, 'dアニメストア', 500 + e)
    }
    // Netflix の最終話(10/3)の後に、他局の予定が 120 件と dアニメストアの最終話の遅れ配信(10/5)が続く
    for (let i = 0; i < 120; i++) push(Date.UTC(2026, 9, 3, 1) + i * 3600000, `テレビ局${i % 9}`, 511)
    push(Date.UTC(2026, 9, 10, 3), 'dアニメストア', 511)
    const works = mockWithCrafted(now)
    works.push({
      annictId: 4, title: '他局の多い作品', media: 'TV', officialSiteUrl: null, seasonName: 'SUMMER', seasonSlug: '2026-summer',
      programs, episodeIds: Array.from({ length: 12 }, (_, e) => 500 + e), finalTitled: true, watchersCount: 0,
    })
    const server = createMockServer({ works, latencyMs: 100 })
    vi.stubGlobal('fetch', server.fetch)
    const { states } = await runLoad(now, server)
    const work4 = mergeSourceWorks(states).find((w) => w.annictId === 4)!
    const netflixFinal = work4.programs.filter((p) => p.channelName === 'Netflix').at(-1)!.id
    expect(work4.finalProgramIds).toContain(netflixFinal)
    const days = buildWeek(mergeSourceWorks(states), null, now)
    // Netflix は 10/3 で終了(10/17 の推定枠なし)。dアニメストアの遅れ配信の最終話(10/10)は過ぎたので推定しない
    expect(summary(days).filter((entry) => entry.workId === 4)).toEqual([])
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
