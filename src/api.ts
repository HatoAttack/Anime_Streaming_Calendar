import { CHANNEL_REPEAT_MS, weekColumnMonths } from './calendar'
import { normalizeWork, type ScheduleWork } from './schedule'
import { matchService } from './services'
import type { Program, ProgramConnection, Work } from './types'

// クールは年と 0-3 のインデックス(0: 冬 / 1: 春 / 2: 夏 / 3: 秋)で表す
export interface Season {
  year: number
  index: number
}

const SEASON_SLUGS = ['winter', 'spring', 'summer', 'autumn']
const SEASON_LABELS = ['冬', '春', '夏', '秋']

export function seasonSlug(season: Season): string {
  return `${season.year}-${SEASON_SLUGS[season.index]}`
}

export function seasonLabel(season: Season): string {
  return `${season.year}年${SEASON_LABELS[season.index]}クール`
}

// 今クールを日本時間基準で判定する(1-3月: 冬 / 4-6月: 春 / 7-9月: 夏 / 10-12月: 秋)
export function getCurrentSeason(now: Date = new Date()): Season {
  const parts = new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: 'numeric',
  }).formatToParts(now)
  const year = Number(parts.find((p) => p.type === 'year')!.value)
  const month = Number(parts.find((p) => p.type === 'month')!.value)
  return { year, index: Math.floor((month - 1) / 3) }
}

// delta クール分だけ前後に移動したクールを返す(年またぎ対応)
export function addSeasons(season: Season, delta: number): Season {
  const total = season.year * 4 + season.index + delta
  return { year: Math.floor(total / 4), index: ((total % 4) + 4) % 4 }
}

export function sameSeason(a: Season, b: Season): boolean {
  return a.year === b.year && a.index === b.index
}

// 今クール表示で作品一覧をまるごと読み込むクール(重複なし)。
// 7 列の日付に加え、その 14 日後までにかかるクールも含める。クール開始前の
// 週に先行して始まる次クールの第 1 話を、前クールの日付の列に出すため。
export function seasonsForWeek(now: Date = new Date()): Season[] {
  const seen = new Set<string>()
  const seasons: Season[] = []
  for (const { year, month } of weekColumnMonths(now, 14)) {
    const season = { year, index: Math.floor((month - 1) / 3) }
    const key = seasonSlug(season)
    if (seen.has(key)) continue
    seen.add(key)
    seasons.push(season)
  }
  return seasons
}

// 複数クールをまとめた見出し。同じ年なら「2026年夏・秋クール」のように縮める
export function seasonsLabel(seasons: Season[]): string {
  if (seasons.length === 1) return seasonLabel(seasons[0])
  if (seasons.every((s) => s.year === seasons[0].year)) {
    return `${seasons[0].year}年${seasons.map((s) => SEASON_LABELS[s.index]).join('・')}クール`
  }
  return seasons.map(seasonLabel).join(' / ')
}

// ---- 取得処理 ----

// Program.episode は GraphQL では必須だが、話数が未登録の予定(これからの回に多い)では
// エラーになり、その予定ごと null で返る。予定そのものを取りこぼさないよう、ここでは
// 話数を取得しない。話数が必要な予定だけ fetchEpisodeDetails で別に問い合わせる
const PROGRAM_FIELDS = 'annictId startedAt rebroadcast channel { annictId name }'
const WORK_FIELDS = `annictId
      title
      media
      officialSiteUrl
      # カードをクール別に淡く色分けするのに使う
      seasonName
      # 100件を超える作品は pageInfo から続きのページを取得する。
      programs(orderBy: { field: STARTED_AT, direction: DESC }, first: 100) {
        pageInfo { hasNextPage endCursor }
        nodes { ${PROGRAM_FIELDS} }
      }`

const SEASON_QUERY = `
query SeasonWorks($seasons: [String!], $after: String) {
  searchWorks(
    seasons: $seasons
    orderBy: { field: WATCHERS_COUNT, direction: DESC }
    first: 50
    after: $after
  ) {
    pageInfo { hasNextPage endCursor }
    nodes {
      ${WORK_FIELDS}
    }
  }
}
`

// 前クールから配信が続く作品を探すための軽いクエリ。作品ごとに最新の予定 1 件だけを見る
const SCAN_QUERY = `
query SeasonScan($seasons: [String!], $after: String) {
  searchWorks(
    seasons: $seasons
    orderBy: { field: WATCHERS_COUNT, direction: DESC }
    first: 50
    after: $after
  ) {
    pageInfo { hasNextPage endCursor }
    nodes {
      annictId
      media
      programs(orderBy: { field: STARTED_AT, direction: DESC }, first: 1) {
        nodes { startedAt }
      }
    }
  }
}
`

const WORKS_BY_IDS_QUERY = `
query WorksByIds($ids: [Int!]) {
  searchWorks(annictIds: $ids, first: 50) {
    nodes {
      ${WORK_FIELDS}
    }
  }
}
`

interface SearchWorksResponse {
  data?: {
    searchWorks: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null }
      nodes: (Work | null)[]
    }
  }
  errors?: { message: string }[]
}

interface ScanResponse {
  data?: {
    searchWorks: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null }
      nodes: ({ annictId: number; media: Work['media']; programs: { nodes: ({ startedAt: string } | null)[] } | null } | null)[]
    }
  }
  errors?: { message: string }[]
}

interface EpisodeProgram {
  annictId: number
  startedAt?: string
  episode: {
    annictId: number
    title: string | null
    numberText: string | null
    nextEpisode: { annictId: number } | null
  } | null
}

// 話数のタイトルや話数表記で最終話と明示されているか
const FINAL_EPISODE_RE = /最終話|最終回/

// 最終話と確認できる配信予定か。次の話数が未登録なだけ(全 12 話の第 8 話までしか
// 登録がない場合など)では確定させず、最終話と明示されているものに限る。
export function isConfirmedFinal(program: EpisodeProgram | null): boolean {
  const episode = program?.episode
  if (!episode || episode.nextEpisode !== null) return false
  return FINAL_EPISODE_RE.test(`${episode.title ?? ''} ${episode.numberText ?? ''}`)
}

interface AliasResponse<T> {
  data?: Record<string, { nodes: ({ programs: T | null } | null)[] } | null>
  errors?: { message: string }[]
}

// 開発時は Vite のプロキシ経由(CORS 回避と挙動確認のため)、
// 本番ビルド(GitHub Pages などの静的ホスティング)では Annict API を直接呼ぶ
const GRAPHQL_ENDPOINT = import.meta.env.DEV ? '/graphql' : 'https://api.annict.com/graphql'

const DAY_MS = 24 * 60 * 60 * 1000
// 最後の登録予定からこの期間は推定枠を出す(calendar.ts と揃える)
const GRACE_MS = 14 * DAY_MS
// 同時に送るリクエスト数。Annict のレート制限(トークンごとに毎分 600 件)に十分収まる
const DEFAULT_CONCURRENCY = 3

export class AbortedError extends Error {
  constructor() {
    super('aborted')
    this.name = 'AbortedError'
  }
}

// 同時実行数を制限するキュー。429 を受けたら Retry-After の間キュー全体を止める
export class RequestQueue {
  private active = 0
  private waiting: (() => void)[] = []
  private pausedUntil = 0
  requestCount = 0

  constructor(private readonly concurrency = DEFAULT_CONCURRENCY) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.concurrency) {
      await new Promise<void>((resolve) => this.waiting.push(resolve))
    } else {
      this.active++
    }
    try {
      return await task()
    } finally {
      const next = this.waiting.shift()
      if (next) next()
      else this.active--
    }
  }

  pause(ms: number): void {
    this.pausedUntil = Math.max(this.pausedUntil, Date.now() + ms)
  }

  async waitIfPaused(): Promise<void> {
    const wait = this.pausedUntil - Date.now()
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
  }
}

export interface FetchContext {
  token: string
  queue: RequestQueue
  signal?: AbortSignal
  // 取得の一部が欠けたとき(GraphQL の部分エラーや続きの取得の失敗)に呼ぶ
  onWarning?: () => void
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new AbortedError()
}

async function requestGraphql<T extends { data?: unknown; errors?: { message: string }[] }>(
  ctx: FetchContext,
  query: string,
  variables: Record<string, unknown>,
  { warnOnPartial = true }: { warnOnPartial?: boolean } = {},
): Promise<T> {
  return ctx.queue.run(async () => {
    for (let attempt = 0; attempt < 5; attempt++) {
      await ctx.queue.waitIfPaused()
      checkAborted(ctx.signal)
      ctx.queue.requestCount++
      let res: Response
      try {
        res = await fetch(GRAPHQL_ENDPOINT, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${ctx.token}`,
          },
          body: JSON.stringify({ query, variables }),
          signal: ctx.signal,
        })
      } catch (e) {
        if (ctx.signal?.aborted) throw new AbortedError()
        throw e
      }
      if (res.status === 401) {
        throw new Error('認証に失敗しました。アクセストークンを確認してください。')
      }
      if (res.status === 429 && attempt < 4) {
        const retryAfter = Number(res.headers.get('Retry-After'))
        const delay = Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : Math.min(1000 * 2 ** attempt, 8000)
        ctx.queue.pause(delay)
        continue
      }
      if (!res.ok) throw new Error(`Annict API エラー (HTTP ${res.status})`)
      const json = await res.json() as T
      checkAborted(ctx.signal)
      // GraphQL は HTTP 200 でも一部フィールドだけ失敗する。取得できた
      // データは使い、画面に欠損の可能性を知らせる。
      if (json.errors?.length) {
        if (!json.data) throw new Error(`Annict API エラー: ${json.errors[0].message}`)
        if (warnOnPartial) ctx.onWarning?.()
      }
      return json
    }
    throw new Error('Annict API のリクエストを再試行できませんでした。')
  })
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = []
  for (let i = 0; i < items.length; i += size) result.push(items.slice(i, i + size))
  return result
}

// 複数作品の配信予定を GraphQL の別名で 1 リクエストにまとめて取得する
async function fetchProgramsBatch<T>(
  ctx: FetchContext,
  items: { work: Work; after: string | null }[],
  direction: 'ASC' | 'DESC',
  first: number,
  fields: string,
  options?: { warnOnPartial?: boolean },
): Promise<{ result: (T | null)[]; hadErrors: boolean }> {
  const variables: Record<string, unknown> = {}
  const declarations: string[] = []
  const selections: string[] = []
  for (const [index, { work, after }] of items.entries()) {
    variables[`id${index}`] = work.annictId
    declarations.push(`$id${index}: Int!`)
    let afterArg = ''
    if (after) {
      variables[`after${index}`] = after
      declarations.push(`$after${index}: String!`)
      afterArg = `, after: $after${index}`
    }
    selections.push(`w${index}: searchWorks(annictIds: [$id${index}], first: 1) {
        nodes { programs(orderBy: { field: STARTED_AT, direction: ${direction} }, first: ${first}${afterArg}) {
          ${fields}
        } }
      }`)
  }
  const query = `query Programs(${declarations.join(', ')}) { ${selections.join('\n')} }`
  const json = await requestGraphql<AliasResponse<T>>(ctx, query, variables, options)
  return {
    result: items.map((_, index) => json.data?.[`w${index}`]?.nodes?.[0]?.programs ?? null),
    hadErrors: Boolean(json.errors?.length),
  }
}

// 降順の続きのページをたどる。作品をまたいで 5 件ずつまとめ、まとめた単位は並列に送る。
// until を渡すと、取得済みの最も古い予定がその時刻より前になった作品はそこで止める。
async function completeDescending(ctx: FetchContext, works: Work[], until?: number): Promise<void> {
  const needsMore = (work: Work) => Boolean(work.programs?.pageInfo.hasNextPage) &&
    (until === undefined || oldestStart(work.programs!.nodes) >= until)
  let pending = works.filter(needsMore)
  const seenCursors = new Map<number, Set<string>>()
  while (pending.length > 0) {
    const next: Work[] = []
    await Promise.all(chunk(pending, 5).map(async (batch) => {
      for (const work of batch) {
        const after = work.programs?.pageInfo.endCursor
        const seen = seenCursors.get(work.annictId) ?? new Set<string>()
        if (!after || seen.has(after)) {
          throw new Error(`Annict API のページングに失敗しました (${work.title})`)
        }
        seen.add(after)
        seenCursors.set(work.annictId, seen)
      }
      const { result, hadErrors } = await fetchProgramsBatch<ProgramConnection>(
        ctx,
        batch.map((work) => ({ work, after: work.programs!.pageInfo.endCursor })),
        'DESC', 100, `pageInfo { hasNextPage endCursor }\n          nodes { ${PROGRAM_FIELDS} }`,
      )
      for (const [index, work] of batch.entries()) {
        const page = result[index]
        if (!page || !work.programs) {
          if (hadErrors) continue
          throw new Error(`Annict API の配信予定を取得できませんでした (${work.title})`)
        }
        work.programs.nodes.push(...page.nodes)
        work.programs.pageInfo = page.pageInfo
        if (needsMore(work)) next.push(work)
      }
    }))
    pending = next
  }
}

function serviceKeys(nodes: readonly (Program | null)[]): Set<string> {
  const keys = new Set<string>()
  for (const program of nodes) {
    if (!program || program.rebroadcast) continue
    const service = matchService(program.channel.name)
    if (service) keys.add(service.key)
  }
  return keys
}

function oldestStart(nodes: readonly (Program | null)[]): number {
  let oldest = Infinity
  for (const program of nodes) {
    if (program) oldest = Math.min(oldest, new Date(program.startedAt).getTime())
  }
  return oldest
}

export type FetchMode =
  // 今クール表示。表示期間に関係しない履歴の取得を省く
  | { kind: 'airing'; range: { start: number; end: number }; now: Date }
  // 他クールのプレビュー。全履歴を取得する
  | { kind: 'full' }

// 1 ページ分の作品について、表示に必要な配信予定をそろえて正規化する。
// 今クール表示では、降順に表示期間の開始の 14 日前までたどり(推定枠と遅れ配信の判定に
// 使う範囲)、昇順の先頭ページで各サービスの初回を得る。降順のページにしか出てこない
// サービス(途中から配信を始めたもの)がある作品だけ、現行どおり最後のページまでたどる。
async function completeWorks(ctx: FetchContext, works: Work[], mode: FetchMode): Promise<ScheduleWork[]> {
  const shown = works.filter((work) => work.media === 'TV' || work.media === 'WEB')
  if (mode.kind === 'full') {
    await completeDescending(ctx, shown)
    const normalized = works.map((work) => normalizeWork(work))
    await fetchEpisodeDetails(ctx, normalized, mode)
    return normalized
  }

  const threshold = mode.range.start - GRACE_MS
  const skipped = new Set<number>()
  const needFull: Work[] = []
  const relevant: Work[] = []
  for (const work of shown) {
    const programs = work.programs
    if (!programs?.pageInfo.hasNextPage) continue
    const latest = programs.nodes.find((program) => program)
    if (!latest || new Date(latest.startedAt).getTime() < threshold) {
      // どのサービスも表示対象にならないので続きを取得しない
      skipped.add(work.annictId)
    } else {
      relevant.push(work)
    }
  }
  await completeDescending(ctx, relevant, threshold)
  const needAscending = relevant.filter((work) => work.programs?.pageInfo.hasNextPage)

  // 昇順に、降順のページに出てくる全サービスの初回が見つかるまで(または 2 つの
  // 範囲がつながるまで)たどる。途中から配信を始めたサービスも、多くは数ページで見つかる。
  let pending = needAscending.map((work) => ({ work, nodes: [] as (Program | null)[], after: null as string | null }))
  while (pending.length > 0) {
    const next: typeof pending = []
    await Promise.all(chunk(pending, 10).map(async (batch) => {
      const { result } = await fetchProgramsBatch<ProgramConnection>(
        ctx, batch.map(({ work, after }) => ({ work, after })), 'ASC', 100,
        `pageInfo { hasNextPage endCursor }\n          nodes { ${PROGRAM_FIELDS} }`,
      )
      for (const [index, state] of batch.entries()) {
        const page = result[index]
        if (!page) {
          needFull.push(state.work)
          continue
        }
        state.nodes.push(...page.nodes)
        const descending = state.work.programs!
        const newestAscending = Math.max(...state.nodes.map((p) => (p ? new Date(p.startedAt).getTime() : -Infinity)))
        const overlaps = !page.pageInfo.hasNextPage || oldestStart(descending.nodes) <= newestAscending
        const ascendingKeys = serviceKeys(state.nodes)
        const missing = [...serviceKeys(descending.nodes)].some((key) => !ascendingKeys.has(key))
        if (overlaps || !missing) {
          // 2 つの範囲の間の予定は、表示にも初回の判定にも影響しないので省く
          descending.nodes.push(...state.nodes)
          descending.pageInfo = { hasNextPage: false, endCursor: null }
        } else if (!page.pageInfo.endCursor || page.pageInfo.endCursor === state.after) {
          needFull.push(state.work)
        } else {
          state.after = page.pageInfo.endCursor
          next.push(state)
        }
      }
    }))
    pending = next
  }
  await completeDescending(ctx, needFull)

  const normalized = works.map((work) => normalizeWork(work, !skipped.has(work.annictId)))
  await fetchEpisodeDetails(ctx, normalized, mode)
  return normalized
}

// 配信予定の話数を問い合わせ、次の 2 つに使う。
// ・次回が未登録のサービスについて、その最後の予定が最終話と確認できるか
// ・同じサービスの別チャンネルが近い時間に配信する予定(同じ回の再配信か)の話数
// 確認したい予定が見つかるか、その日時より古いページに達するまで新しい順にたどる
// (他局の予定が多い作品でも取りこぼさない)。話数が未登録の予定はエラーで null に
// なるため、部分エラーは欠損として扱わない。取得に失敗した予定は未確認のままにする。
async function fetchEpisodeDetails(
  ctx: FetchContext,
  works: ScheduleWork[],
  mode: FetchMode,
): Promise<void> {
  interface Target {
    work: ScheduleWork
    // 確認したい予定と、その日時
    wanted: Map<number, number>
    // 最終話かを確かめる予定(サービスごとの最後の予定で、推定枠の候補になるもの)
    finalCandidates: Set<number>
    found: number[]
    after: string | null
  }
  let pending: Target[] = []
  for (const work of works) {
    if (work.media !== 'TV' && work.media !== 'WEB') continue
    const wanted = new Map<number, number>()
    const finalCandidates = new Set<number>()
    const lastByService = new Map<string, { id: number; start: number }>()
    for (const plan of work.programs) {
      const key = matchService(plan.channelName)?.key ?? plan.channelName
      lastByService.set(key, { id: plan.id, start: new Date(plan.startedAt).getTime() })
    }
    // 再配信をまとめるかを判定する範囲。今クール表示では表示期間と推定に使う範囲、
    // 他クールのプレビューでは表示に使うサービスごとの最新の予定の付近
    const inWindow = (key: string, start: number) => mode.kind === 'airing'
      ? start >= mode.range.start - GRACE_MS - CHANNEL_REPEAT_MS && start < mode.range.end
      : start >= lastByService.get(key)!.start - 2 * CHANNEL_REPEAT_MS
    const recentByService = new Map<string, { id: number; start: number; channel: string }[]>()
    for (const plan of work.programs) {
      const key = matchService(plan.channelName)?.key ?? plan.channelName
      const start = new Date(plan.startedAt).getTime()
      if (!inWindow(key, start)) continue
      const recent = (recentByService.get(key) ?? []).filter((other) => start - other.start <= CHANNEL_REPEAT_MS)
      for (const other of recent) {
        if (other.channel === plan.channelName) continue
        wanted.set(other.id, other.start)
        wanted.set(plan.id, start)
      }
      recent.push({ id: plan.id, start, channel: plan.channelName })
      recentByService.set(key, recent)
    }
    if (mode.kind === 'airing') {
      const threshold = mode.range.start - GRACE_MS
      for (const { id, start } of lastByService.values()) {
        if (start <= mode.now.getTime() && start >= threshold) {
          wanted.set(id, start)
          finalCandidates.add(id)
        }
      }
    }
    if (wanted.size > 0) pending.push({ work, wanted, finalCandidates, found: [], after: null })
  }
  const pseudo = (work: ScheduleWork) => ({ annictId: work.annictId }) as Work
  const seenCursors = new Map<number, Set<string>>()
  while (pending.length > 0) {
    const next: Target[] = []
    await Promise.all(chunk(pending, 10).map(async (batch) => {
      try {
        const { result } = await fetchProgramsBatch<{
          pageInfo: { hasNextPage: boolean; endCursor: string | null }
          nodes: (EpisodeProgram | null)[]
        }>(
          ctx, batch.map(({ work, after }) => ({ work: pseudo(work), after })), 'DESC', 100,
          'pageInfo { hasNextPage endCursor }\n          nodes { annictId startedAt episode { annictId title numberText nextEpisode { annictId } } }',
          { warnOnPartial: false },
        )
        for (const [index, target] of batch.entries()) {
          const page = result[index]
          if (!page) continue
          let oldest = Infinity
          for (const node of page.nodes) {
            if (!node) continue
            const startedAt = node.startedAt
            if (startedAt) oldest = Math.min(oldest, new Date(startedAt).getTime())
            if (!target.wanted.has(node.annictId)) continue
            target.wanted.delete(node.annictId)
            const plan = target.work.programs.find((p) => p.id === node.annictId)
            if (plan && node.episode) plan.episodeId = node.episode.annictId
            if (target.finalCandidates.has(node.annictId) && isConfirmedFinal(node)) target.found.push(node.annictId)
          }
          const earliestWanted = Math.min(...target.wanted.values())
          const cursor = page.pageInfo.endCursor
          const seen = seenCursors.get(target.work.annictId) ?? new Set<string>()
          if (target.wanted.size > 0 && page.pageInfo.hasNextPage && cursor && !seen.has(cursor) && oldest >= earliestWanted) {
            seen.add(cursor)
            seenCursors.set(target.work.annictId, seen)
            target.after = cursor
            next.push(target)
          } else {
            if (target.finalCandidates.size > 0) target.work.finalProgramIds = target.found
          }
        }
      } catch (e) {
        if (e instanceof AbortedError) throw e
        // 終了判定の材料が取れなくても表示は続ける(推定枠が残るだけ)
      }
    }))
    pending = next
  }
}

export interface SeasonFetchOptions {
  mode: FetchMode
  // 50 作品のページごとに、配信予定がそろった作品を渡す
  onWorks?: (works: ScheduleWork[]) => void
}

// クールの作品と配信予定を取得する。作品一覧の次のページの取得と、
// 取得済みページの続きの取得は並行して進める。
export async function fetchSeason(
  ctx: FetchContext,
  season: Season,
  { mode, onWorks }: SeasonFetchOptions,
): Promise<ScheduleWork[]> {
  const all: ScheduleWork[] = []
  const completions: Promise<void>[] = []
  let after: string | null = null
  const seenCursors = new Set<string>()
  try {
    while (true) {
      const json: SearchWorksResponse = await requestGraphql<SearchWorksResponse>(
        ctx, SEASON_QUERY, { seasons: [seasonSlug(season)], after },
      )
      const search = json.data?.searchWorks
      if (!search) throw new Error('Annict API から予期しない応答が返りました。')
      const pageWorks = (search.nodes ?? []).filter((work): work is Work => Boolean(work))
      completions.push(completeWorks(ctx, pageWorks, mode).then((works) => {
        all.push(...works)
        onWorks?.(works)
      }))
      if (!search.pageInfo.hasNextPage) break
      if (!search.pageInfo.endCursor || seenCursors.has(search.pageInfo.endCursor)) {
        throw new Error('Annict API の作品一覧のページングに失敗しました。')
      }
      seenCursors.add(search.pageInfo.endCursor)
      after = search.pageInfo.endCursor
    }
  } finally {
    // 途中で失敗しても、取得済みページの処理は最後まで待つ(結果は onWorks で渡る)
    const results = await Promise.allSettled(completions)
    const failure = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
    if (failure) {
      throw failure.reason
    }
  }
  return all
}

// 前クールから配信が続いている作品を取得する。前クールの作品一覧を軽いクエリで調べ、
// 最新の予定が表示期間の開始から 14 日前以降にある作品だけを個別に取得する。
export async function fetchCarryOver(
  ctx: FetchContext,
  season: Season,
  { mode, onWorks }: { mode: Extract<FetchMode, { kind: 'airing' }>; onWorks?: (works: ScheduleWork[]) => void },
): Promise<ScheduleWork[]> {
  const threshold = mode.range.start - GRACE_MS
  const ids: number[] = []
  let after: string | null = null
  const seenCursors = new Set<string>()
  while (true) {
    const json: ScanResponse = await requestGraphql<ScanResponse>(
      ctx, SCAN_QUERY, { seasons: [seasonSlug(season)], after },
    )
    const search = json.data?.searchWorks
    if (!search) throw new Error('Annict API から予期しない応答が返りました。')
    for (const work of search.nodes ?? []) {
      if (!work || (work.media !== 'TV' && work.media !== 'WEB')) continue
      const latest = work.programs?.nodes?.[0]
      if (latest && new Date(latest.startedAt).getTime() >= threshold) ids.push(work.annictId)
    }
    if (!search.pageInfo.hasNextPage) break
    if (!search.pageInfo.endCursor || seenCursors.has(search.pageInfo.endCursor)) {
      throw new Error('Annict API の作品一覧のページングに失敗しました。')
    }
    seenCursors.add(search.pageInfo.endCursor)
    after = search.pageInfo.endCursor
  }

  const all: ScheduleWork[] = []
  await Promise.all(chunk(ids, 50).map(async (batch) => {
    const json = await requestGraphql<SearchWorksResponse>(ctx, WORKS_BY_IDS_QUERY, { ids: batch })
    const works = (json.data?.searchWorks.nodes ?? []).filter((work): work is Work => Boolean(work))
    const completed = await completeWorks(ctx, works, mode)
    all.push(...completed)
    onWorks?.(completed)
  }))
  return all
}

// 互換用: 1 クール分を全件取得する(テストや外部スクリプトから使う)
export async function fetchSeasonWorks(
  token: string,
  slug: string,
  onWarning?: () => void,
): Promise<ScheduleWork[]> {
  const [year, name] = slug.split('-')
  const season = { year: Number(year), index: ['winter', 'spring', 'summer', 'autumn'].indexOf(name) }
  return fetchSeason({ token, queue: new RequestQueue(), onWarning }, season, { mode: { kind: 'full' } })
}
