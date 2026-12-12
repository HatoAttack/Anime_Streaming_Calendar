// 表示に必要なクールの取得結果をまとめて管理する。保存済みの結果をすぐに渡し、
// 裏で取得し直した結果に順次差し替える。React や DOM には依存しない。
import {
  AbortedError,
  addSeasons,
  fetchCarryOver,
  fetchSeason,
  RequestQueue,
  seasonLabel,
  seasonSlug,
  seasonsForWeek,
  type FetchContext,
  type Season,
} from './api'
import { CACHE_VERSION, type SourceCache } from './cache'
import { weekRange } from './calendar'
import { mergeWorks, type ScheduleWork } from './schedule'

export interface Source {
  key: string
  // airing: 今クール表示で読み込むクール / carry: 前クールから配信が続く作品 / full: 他クールのプレビュー
  kind: 'airing' | 'carry' | 'full'
  season: Season
  label: string
}

export interface SourceState {
  source: Source
  works: ScheduleWork[]
  // 表示中のデータを最後に取得した日時(ISO 8601)。未取得なら null
  fetchedAt: string | null
  // 欠けなく取得できた最後の日時。一部が欠けた取得の後は fetchedAt より古くなる
  completeAt: string | null
  loading: boolean
  // 表示中のデータの一部が欠けている可能性がある
  partial: boolean
  error: string | null
}

// selected が null なら今クール表示(列の日付にかかるクールと、前クールからの引き継ぎ)
export function planSources(now: Date, selected: Season | null): Source[] {
  if (selected) {
    return [{ key: `full:${seasonSlug(selected)}`, kind: 'full', season: selected, label: seasonLabel(selected) }]
  }
  const seasons = seasonsForWeek(now)
  const sources: Source[] = seasons.map((season) => ({
    key: `airing:${seasonSlug(season)}`, kind: 'airing', season, label: seasonLabel(season),
  }))
  const previous = addSeasons(seasons[0], -1)
  sources.push({ key: `carry:${seasonSlug(previous)}`, kind: 'carry', season: previous, label: `${seasonLabel(previous)}から続く作品` })
  return sources
}

export function mergeSourceWorks(states: readonly SourceState[]): ScheduleWork[] {
  return mergeWorks(states.map((state) => state.works))
}

export interface LoadOptions {
  token: string
  cache: SourceCache
  now: Date
  signal?: AbortSignal
  queue?: RequestQueue
  // 保存済みの結果がこの期間内に取得したもので欠けもなければ、取得し直さない。
  // 未指定なら常に裏で取得し直す(再読み込みボタン)
  maxAgeMs?: number
  onUpdate: (states: SourceState[]) => void
}

// 再訪時に取得し直さずに使う保存結果の鮮度
export const CACHE_MAX_AGE_MS = 60 * 60 * 1000

export async function loadSources(sources: readonly Source[], options: LoadOptions): Promise<SourceState[]> {
  const queue = options.queue ?? new RequestQueue()
  const states: SourceState[] = sources.map((source) => ({
    source, works: [], fetchedAt: null, completeAt: null, loading: true, partial: false, error: null,
  }))
  const emit = () => {
    if (!options.signal?.aborted) options.onUpdate(states.map((state) => ({ ...state })))
  }
  const range = weekRange(options.now)

  await Promise.all(sources.map(async (source, index) => {
    const update = (patch: Partial<SourceState>) => {
      states[index] = { ...states[index], ...patch }
      emit()
    }
    const rangeStart = source.kind === 'full' ? null : range.start
    const cached = await options.cache.read(source.key).catch(() => null)
    if (cached) {
      // 欠けがなく、今の表示期間で取得した結果なら、期限内は取得し直さない
      const fresh = options.maxAgeMs !== undefined && !cached.partial && cached.rangeStart === rangeStart &&
        Date.now() - new Date(cached.fetchedAt).getTime() < options.maxAgeMs
      update({
        works: cached.works,
        fetchedAt: cached.fetchedAt,
        completeAt: cached.partial ? null : cached.fetchedAt,
        partial: cached.partial,
        loading: !fresh,
      })
      if (fresh) return
    }

    const startedAt = new Date().toISOString()
    let warned = false
    const ctx: FetchContext = {
      token: options.token, queue, signal: options.signal, onWarning: () => { warned = true },
    }
    const fresh: ScheduleWork[] = []
    const onWorks = (works: ScheduleWork[]) => {
      fresh.push(...works)
      // 取得し直している間は、保存済みの結果に取得済みの分を重ねて表示する
      update({ works: cached ? mergeWorks([cached.works, fresh]) : [...fresh] })
    }
    const mode = { kind: 'airing' as const, range, now: options.now }
    try {
      if (source.kind === 'carry') await fetchCarryOver(ctx, source.season, { mode, onWorks })
      else await fetchSeason(ctx, source.season, { mode: source.kind === 'full' ? { kind: 'full' } : mode, onWorks })
      if (!warned) {
        // 欠けなく取得できたときだけ、保存済みの結果を丸ごと置き換える
        update({ works: [...fresh], fetchedAt: startedAt, completeAt: startedAt, partial: false, loading: false })
        await options.cache.write({ key: source.key, version: CACHE_VERSION, fetchedAt: startedAt, rangeStart, works: fresh, partial: false })
          .catch(() => undefined)
        return
      }
      // 一部が欠けた取得では、保存済みの結果に取得できた分を重ね、欠けた作品や予定を消さない。
      // 欠けのない保存結果は上書きしない
      const merged = cached ? mergeWorks([cached.works, fresh]) : [...fresh]
      update({
        works: merged,
        fetchedAt: startedAt,
        completeAt: cached && !cached.partial ? cached.fetchedAt : null,
        partial: true,
        loading: false,
      })
      if (!cached || cached.partial) {
        await options.cache.write({ key: source.key, version: CACHE_VERSION, fetchedAt: startedAt, rangeStart, works: merged, partial: true })
          .catch(() => undefined)
      }
    } catch (e) {
      if (e instanceof AbortedError || options.signal?.aborted) return
      // 表示済みのデータは消さず、欠損として知らせる
      update({
        loading: false,
        partial: true,
        error: e instanceof Error ? e.message : String(e),
        works: cached ? mergeWorks([cached.works, fresh]) : [...fresh],
        fetchedAt: cached?.fetchedAt ?? null,
        completeAt: cached && !cached.partial ? cached.fetchedAt : null,
      })
    }
  }))
  return states
}
