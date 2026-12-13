import type { SeasonName } from './types'
import type { ScheduleWork } from './schedule'
import { matchService, type StreamingService } from './services'

export interface CalendarEntry {
  workId: number
  title: string
  url: string
  time: string
  minutes: number
  services: StreamingService[]
  // 選択中サービスの初回配信がこの枠より早い場合 true
  isLate: boolean
  // 取得できた中で最初の配信日。"10/1" 形式
  premiereLabel: string | null
  // その初回配信がまだ先(=これから始まる作品)かどうか
  isUpcoming: boolean
  // 作品が属するクール。カードの淡い色分けに使う
  season: 'winter' | 'spring' | 'summer' | 'autumn' | null
  // registered: その日付に登録済みの予定 / estimated: 次回が未登録で、最後の予定から推定した枠
  status: 'registered' | 'estimated'
  // 推定枠の根拠にした最後の登録予定の日付。"9/24" 形式
  estimatedFromLabel: string | null
}

export interface DayColumn {
  weekday: number
  weekdayLabel: string
  dateLabel: string
  isToday: boolean
  entries: CalendarEntry[]
}

const WEEKDAY_LABELS = ['日', '月', '火', '水', '木', '金', '土']
const JST_OFFSET_MS = 9 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

// 日本時間で「今日」の 0:00 をシフト座標(UTC の各フィールドが日本時間を表す)で返す
function jstTodayMidnight(now: Date): number {
  const jstNow = new Date(now.getTime() + JST_OFFSET_MS)
  return Date.UTC(jstNow.getUTCFullYear(), jstNow.getUTCMonth(), jstNow.getUTCDate())
}

// カレンダー 7 列それぞれの日本時間での年・月(1-12)。
// 列の日付がどのクールに属するかを判定するのに使う(週がクールをまたぐ移行期用)。
// extraDays を指定すると、最後の列からさらにその日数先までの日付も含める。
export function weekColumnMonths(now: Date = new Date(), extraDays = 0): { year: number; month: number }[] {
  const todayMidnight = jstTodayMidnight(now)
  const out: { year: number; month: number }[] = []
  for (let offset = -1; offset <= 5 + extraDays; offset++) {
    const d = new Date(todayMidnight + offset * DAY_MS)
    out.push({ year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 })
  }
  return out
}

// 表示中の 7 日間の範囲(実時刻の UTC ミリ秒、終端は含まない)
export function weekRange(now: Date = new Date()): { start: number; end: number } {
  const todayMidnight = jstTodayMidnight(now) - JST_OFFSET_MS
  return { start: todayMidnight - DAY_MS, end: todayMidnight + 6 * DAY_MS }
}

interface Column {
  day: DayColumn
  // シフト座標(UTC の各フィールドが日本時間を表す)での列の開始・終了
  start: number
  end: number
}

interface ServicePlan {
  service: StreamingService
  channelName: string
  id: number
  episodeId: number | null
  // シフト座標の開始時刻
  start: number
}

interface Occurrence {
  service: StreamingService
  column: number
  start: number
  status: CalendarEntry['status']
  estimatedFrom: number | null
}

interface Slot {
  column: number
  weekday: number
  minutes: number
  endMinutes: number
  time: string
  status: CalendarEntry['status']
  estimatedFrom: number | null
  services: StreamingService[]
}

const SIMULCAST_TOLERANCE_MINUTES = 30
// 最後の登録予定からこの期間は、未登録の次回を推定枠として表示する
const STALE_PROGRAM_GRACE_MS = 14 * DAY_MS
const WEEK_MS = 7 * DAY_MS
// 同じサービスの別チャンネルがこの時間内に続けて配信したら、同じ回の再配信とみなす
export const CHANNEL_REPEAT_MS = DAY_MS

function createColumns(now: Date): Column[] {
  const todayMidnight = jstTodayMidnight(now)
  const columns: Column[] = []
  for (let offset = -1; offset <= 5; offset++) {
    const start = todayMidnight + offset * DAY_MS
    const d = new Date(start)
    columns.push({
      day: {
        weekday: d.getUTCDay(),
        weekdayLabel: WEEKDAY_LABELS[d.getUTCDay()],
        dateLabel: dateLabel(start),
        isToday: offset === 0,
        entries: [],
      },
      start,
      end: start + DAY_MS,
    })
  }
  return columns
}

function dateLabel(shifted: number): string {
  const d = new Date(shifted)
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`
}

function minutesOfDay(shifted: number): number {
  const d = new Date(shifted)
  return d.getUTCHours() * 60 + d.getUTCMinutes()
}

function formatMinutes(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}

// 昨日を先頭にした 7 日分のカレンダーを組み立てる。
// restrictToAiring が true(今クール表示)のときは、各列の日付に登録済みの予定を
// 実際の日時で表示する。次回が未登録のサービスは、最後の予定から 14 日以内に限り
// 同じ曜日・時刻に推定枠を出す。最終話と確認できる回を配信し終えたサービスは推定しない。
// false(他クールのプレビュー)では、サービスごとの最新の予定の曜日・時刻で全作品を並べる。
export function buildWeek(
  works: readonly ScheduleWork[],
  enabledServiceKeys: ReadonlySet<string> | null = null,
  now: Date = new Date(),
  restrictToAiring = true,
): DayColumn[] {
  const columns = createColumns(now)
  for (const work of works) {
    if (work.media !== 'TV' && work.media !== 'WEB') continue
    const allPlans = servicePlans(work, enabledServiceKeys)
    if (allPlans.length === 0) continue
    const plans = dropChannelRepeats(allPlans)
    const occurrences = restrictToAiring
      ? airingOccurrences(work, plans, allPlans, columns, now)
      : previewOccurrences(plans, columns)
    for (const { column, entry } of entriesForWork(work, plans, occurrences, columns, now)) {
      columns[column].day.entries.push(entry)
    }
  }

  const days = columns.map((column) => column.day)
  for (const day of days) {
    day.entries.sort((a, b) => a.minutes - b.minutes || a.title.localeCompare(b.title, 'ja'))
  }
  return days
}

function servicePlans(work: ScheduleWork, enabledServiceKeys: ReadonlySet<string> | null): ServicePlan[] {
  const result: ServicePlan[] = []
  for (const plan of work.programs) {
    const service = matchService(plan.channelName)
    if (!service) continue
    if (enabledServiceKeys && !enabledServiceKeys.has(service.key)) continue
    result.push({
      service,
      channelName: plan.channelName,
      id: plan.id,
      episodeId: plan.episodeId ?? null,
      start: new Date(plan.startedAt).getTime() + JST_OFFSET_MS,
    })
  }
  return result.sort((a, b) => a.start - b.start)
}

// 「ABEMAビデオ」と「ABEMAアニメ」のように、1 つのサービスが複数のチャンネルで同じ回を
// 時間差で配信することがある。その場合は早いほうだけを残す。
// 話数が両方とも分かれば同じ話だけをまとめ、未登録なら時間の近さで判定する。
// 1 つの枠には各チャンネルから 1 件しかまとめない(同じチャンネルの続きは別の話数のため)。
function dropChannelRepeats(sorted: readonly ServicePlan[]): ServicePlan[] {
  interface Group {
    start: number
    episodeId: number | null
    channels: Set<string>
  }
  const kept: ServicePlan[] = []
  const recentByService = new Map<string, Group[]>()
  for (const plan of sorted) {
    const recent = (recentByService.get(plan.service.key) ?? [])
      .filter((group) => plan.start - group.start <= CHANNEL_REPEAT_MS)
    recentByService.set(plan.service.key, recent)
    const candidates = recent.filter((group) => !group.channels.has(plan.channelName))
    const original =
      candidates.find((group) => group.episodeId !== null && group.episodeId === plan.episodeId) ??
      candidates.find((group) => group.episodeId === null || plan.episodeId === null)
    if (original) {
      original.channels.add(plan.channelName)
      original.episodeId ??= plan.episodeId
    } else {
      kept.push(plan)
      recent.push({ start: plan.start, episodeId: plan.episodeId, channels: new Set([plan.channelName]) })
    }
  }
  return kept
}

function plansByService(plans: readonly ServicePlan[]): Map<string, ServicePlan[]> {
  const byService = new Map<string, ServicePlan[]>()
  for (const plan of plans) {
    const list = byService.get(plan.service.key) ?? []
    list.push(plan)
    byService.set(plan.service.key, list)
  }
  return byService
}

// そのサービスの最後の予定が最終話と確認でき、すでに配信済みか。
// 他のサービスの登録済みの遅れ配信は、この判定に関係なく表示する。
function hasEnded(work: ScheduleWork, last: ServicePlan, now: Date): boolean {
  if (!work.finalProgramIds?.includes(last.id)) return false
  return last.start <= now.getTime() + JST_OFFSET_MS
}

function airingOccurrences(
  work: ScheduleWork,
  plans: readonly ServicePlan[],
  // 別チャンネルの再配信をまとめる前の予定。最終話の確認はサービスの最後の予定で行うため
  allPlans: readonly ServicePlan[],
  columns: readonly Column[],
  now: Date,
): Occurrence[] {
  const nowShifted = now.getTime() + JST_OFFSET_MS
  const occurrences: Occurrence[] = []
  const lastByService = new Map(allPlans.map((plan) => [plan.service.key, plan]))
  for (const [key, list] of plansByService(plans)) {
    const last = list[list.length - 1]
    const ended = hasEnded(work, lastByService.get(key) ?? last, now)
    for (const [index, column] of columns.entries()) {
      const registered = list.filter((plan) => plan.start >= column.start && plan.start < column.end)
      for (const plan of registered) {
        occurrences.push({ service: plan.service, column: index, start: plan.start, status: 'registered', estimatedFrom: null })
      }
      // 推定は最後に登録された予定より後の日付にだけ出す。今週が未登録でも
      // 来週以降が登録済み(休止など)なら推定しない。
      if (registered.length > 0 || last.start >= column.start || ended) continue
      if (nowShifted - last.start >= STALE_PROGRAM_GRACE_MS) continue
      for (let weeks = 1; weeks * WEEK_MS <= STALE_PROGRAM_GRACE_MS; weeks++) {
        const candidate = last.start + weeks * WEEK_MS
        if (candidate >= column.start && candidate < column.end) {
          occurrences.push({ service: last.service, column: index, start: candidate, status: 'estimated', estimatedFrom: last.start })
        }
      }
    }
  }
  return occurrences
}

// 他クールのプレビュー: サービスごとの最新の予定の曜日・時刻を、同じ曜日の列に置く
function previewOccurrences(plans: readonly ServicePlan[], columns: readonly Column[]): Occurrence[] {
  const occurrences: Occurrence[] = []
  for (const list of plansByService(plans).values()) {
    const latest = list[list.length - 1]
    const weekday = new Date(latest.start).getUTCDay()
    const column = columns.findIndex((c) => c.day.weekday === weekday)
    const start = columns[column].start + minutesOfDay(latest.start) * 60 * 1000
    occurrences.push({ service: latest.service, column, start, status: 'registered', estimatedFrom: null })
  }
  return occurrences
}

// 同じ列・同じ状態で、最初の時刻から 30 分以内の配信を 1 枚のカードにまとめる
function groupSlots(occurrences: readonly Occurrence[], columns: readonly Column[]): Slot[] {
  const slots: Slot[] = []
  const sorted = [...occurrences].sort((a, b) => a.column - b.column || a.start - b.start)
  for (const occurrence of sorted) {
    const minutes = minutesOfDay(occurrence.start)
    const slot = slots.find((s) =>
      s.column === occurrence.column && s.status === occurrence.status &&
      minutes >= s.minutes && minutes - s.minutes <= SIMULCAST_TOLERANCE_MINUTES,
    )
    if (slot) {
      if (!slot.services.some((service) => service.key === occurrence.service.key)) slot.services.push(occurrence.service)
      slot.endMinutes = Math.max(slot.endMinutes, minutes)
      slot.time = slot.endMinutes === slot.minutes
        ? formatMinutes(slot.minutes)
        : `${formatMinutes(slot.minutes)}–${formatMinutes(slot.endMinutes)}`
      if (occurrence.estimatedFrom !== null) {
        slot.estimatedFrom = Math.max(slot.estimatedFrom ?? 0, occurrence.estimatedFrom)
      }
    } else {
      slots.push({
        column: occurrence.column,
        weekday: columns[occurrence.column].day.weekday,
        minutes,
        endMinutes: minutes,
        time: formatMinutes(minutes),
        status: occurrence.status,
        estimatedFrom: occurrence.estimatedFrom,
        services: [occurrence.service],
      })
    }
  }
  return slots
}

function entriesForWork(
  work: ScheduleWork,
  plans: readonly ServicePlan[],
  occurrences: readonly Occurrence[],
  columns: readonly Column[],
  now: Date,
): { column: number; entry: CalendarEntry }[] {
  if (occurrences.length === 0) return []
  // Program.episode が欠ける予定もあるため、最古の登録予定を初回の推定値とする。
  const firstStartByService = new Map<string, number>()
  for (const plan of plans) {
    if (!firstStartByService.has(plan.service.key)) firstStartByService.set(plan.service.key, plan.start)
  }
  const premiereMs = Math.min(...firstStartByService.values())
  const premiereLabel = dateLabel(premiereMs)
  const isUpcoming = premiereMs > now.getTime() + JST_OFFSET_MS
  const season = workSeason(work.seasonName, new Date(premiereMs))
  const slots = groupSlots(occurrences, columns)
  const fastest = pickFastestSlots(slots, firstStartByService)
  return slots.map((slot, index) => ({
    column: slot.column,
    entry: {
      workId: work.annictId,
      title: work.title,
      url: work.officialSiteUrl || `https://annict.com/works/${work.annictId}`,
      time: slot.time,
      minutes: slot.minutes,
      services: slot.services,
      isLate: fastest.size > 0 && !fastest.has(index),
      premiereLabel,
      isUpcoming,
      season,
      status: slot.status,
      estimatedFromLabel: slot.estimatedFrom === null ? null : dateLabel(slot.estimatedFrom),
    },
  }))
}

const SEASON_BY_NAME: Record<SeasonName, CalendarEntry['season']> = {
  WINTER: 'winter',
  SPRING: 'spring',
  SUMMER: 'summer',
  AUTUMN: 'autumn',
}

// 作品のクール。Annict の seasonName を使い、未登録なら初回配信月から補う
// (1-3月: 冬 / 4-6月: 春 / 7-9月: 夏 / 10-12月: 秋)
function workSeason(
  seasonName: SeasonName | null,
  premiereDate: Date | null,
): CalendarEntry['season'] {
  if (seasonName && SEASON_BY_NAME[seasonName]) return SEASON_BY_NAME[seasonName]
  if (!premiereDate) return null
  const order: CalendarEntry['season'][] = ['winter', 'spring', 'summer', 'autumn']
  return order[Math.floor(premiereDate.getUTCMonth() / 3)]
}

// 初回配信が最も早いサービスを最速とし、そのサービスが入る各列で表示時刻が
// 最も早い枠を最速枠にする(それ以外が遅れ配信)。曜日順や 00:00 をまたぐ
// 時刻順には依存させない。同じ列なのに遅い 1 サービスだけ残るのも防ぐ。
// ただし最速サービスの枠が登録済みなら、同じ列の推定枠は比較に使わない
// (推定枠だけを根拠に、登録済みの最速配信を遅れ配信として隠さない)。
function pickFastestSlots(
  slots: readonly Slot[],
  firstStartByService: ReadonlyMap<string, number>,
): Set<number> {
  let fastestKey: string | null = null
  let fastestStart = Infinity
  for (const slot of slots) {
    for (const service of slot.services) {
      const startedAt = firstStartByService.get(service.key)
      if (startedAt !== undefined && startedAt < fastestStart) {
        fastestStart = startedAt
        fastestKey = service.key
      }
    }
  }
  const result = new Set<number>()
  if (fastestKey === null) return result
  const columns = new Set(slots.filter((slot) => slot.services.some((s) => s.key === fastestKey)).map((slot) => slot.column))
  for (const column of columns) {
    const fastestRegistered = slots.some((slot) =>
      slot.column === column && slot.status === 'registered' && slot.services.some((s) => s.key === fastestKey),
    )
    let earliest = -1
    for (const [index, slot] of slots.entries()) {
      if (slot.column !== column) continue
      if (fastestRegistered && slot.status !== 'registered') continue
      if (earliest < 0 || slot.minutes < slots[earliest].minutes) earliest = index
    }
    result.add(earliest)
  }
  return result
}
