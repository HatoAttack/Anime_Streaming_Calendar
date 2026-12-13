// Annict GraphQL API の挙動を模したモック。実 API を使えない環境で、取得処理の
// リクエスト数と所要時間(フェイクタイマー上の仮想時間)を比較するために使う。
// データは疑似乱数で決定的に生成するので、同じ条件なら何度実行しても同じ結果になる。

export interface MockProgram {
  annictId: number
  startedAt: string
  rebroadcast: boolean
  channel: { annictId: number; name: string }
  episodeId: number | null
}

export interface MockWork {
  annictId: number
  title: string
  media: 'TV' | 'OVA' | 'MOVIE' | 'WEB' | 'OTHER'
  officialSiteUrl: string | null
  seasonName: 'WINTER' | 'SPRING' | 'SUMMER' | 'AUTUMN' | null
  seasonSlug: string
  programs: MockProgram[]
  // 登録済みの話数の annictId(sortNumber 順)
  episodeIds: number[]
  // 最後の話数のタイトルに「最終話」と書かれているか(全話の登録が済んでいるか)
  finalTitled?: boolean
  watchersCount: number
}

const DAY_MS = 24 * 60 * 60 * 1000
const SEASON_NAMES = ['WINTER', 'SPRING', 'SUMMER', 'AUTUMN'] as const
const SLUGS = ['winter', 'spring', 'summer', 'autumn']

const TV_STATIONS = Array.from({ length: 30 }, (_, i) => `テレビ局${i + 1}`)
const STREAMING = [
  'dアニメストア', 'Netflix', 'Prime Video', 'ABEMA', 'U-NEXT', 'Hulu', 'FOD', 'DMM TV',
  'Lemino', 'バンダイチャンネル', 'YouTube', 'ディズニープラス', 'アニメ放題', 'dアニメストア ニコニコ支店',
]

function rng(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

function pick<T>(random: () => number, items: readonly T[]): T {
  return items[Math.floor(random() * items.length)]
}

export interface GenerateOptions {
  // 生成するクール(年と 0-3 のインデックス)
  seasons: { year: number; index: number }[]
  worksPerSeason?: number
  // この日時より後の予定は「未登録」として生成しない(Annict の先行登録を模す)
  registeredUntil: Date
  seed?: number
}

// クールごとに作品と配信予定を生成する。
// TV・WEB 作品は 1 話ずつ週 1 回、テレビ局と複数のストリーミングサービスで配信される。
export function generateMockWorks(options: GenerateOptions): MockWork[] {
  const random = rng(options.seed ?? 1)
  const works: MockWork[] = []
  let programId = 1
  let episodeId = 1
  const horizon = options.registeredUntil.getTime()
  for (const season of options.seasons) {
    const count = options.worksPerSeason ?? 200
    for (let i = 0; i < count; i++) {
      const annictId = (season.year * 4 + season.index) * 1000 + i
      const media = random() < 0.82 ? pick(random, ['TV', 'TV', 'TV', 'WEB'] as const) : pick(random, ['MOVIE', 'OVA', 'OTHER'] as const)
      // クール開始月の 1 日(日本時間 0:00)から数えた初回日。1 割はクール開始前の週に始まる
      const seasonStart = Date.UTC(season.year, season.index * 3, 1) - 9 * 60 * 60 * 1000
      const startOffsetDays = random() < 0.1 ? -Math.floor(random() * 6) - 1 : Math.floor(random() * 21)
      const premiere = seasonStart + startOffsetDays * DAY_MS + (18 + Math.floor(random() * 8)) * 60 * 60 * 1000
      const episodeCount = random() < 0.2 ? 24 : pick(random, [12, 12, 13, 11])
      const stationCount = pick(random, [2, 4, 8, 14, 22])
      const serviceCount = pick(random, [2, 4, 7, 10, 13])
      const episodes = Array.from({ length: episodeCount }, () => episodeId++)
      const channels: { name: string; offset: number; delayStart: number }[] = []
      for (let s = 0; s < stationCount; s++) {
        channels.push({ name: TV_STATIONS[s], offset: s * 30 * 60 * 1000 + (s > 3 ? (s % 7) * DAY_MS : 0), delayStart: 0 })
      }
      const services = [...STREAMING].sort(() => random() - 0.5).slice(0, serviceCount)
      for (const [s, name] of services.entries()) {
        // 先行・同時・遅れ配信。2 割のサービスは数週遅れて配信を始める
        const offset = s === 0 ? 0 : Math.floor(random() * 4) * 30 * 60 * 1000 + (random() < 0.4 ? Math.floor(random() * 6) * DAY_MS : 0)
        const delayStart = random() < 0.2 ? (1 + Math.floor(random() * 3)) : 0
        channels.push({ name, offset, delayStart })
      }
      const programs: MockProgram[] = []
      if (media === 'TV' || media === 'WEB') {
        for (const [c, channel] of channels.entries()) {
          for (let e = channel.delayStart; e < episodeCount; e++) {
            const startedAt = premiere + channel.offset + e * 7 * DAY_MS
            if (startedAt > horizon) continue
            programs.push({
              annictId: programId++,
              startedAt: new Date(startedAt).toISOString().replace('.000Z', 'Z'),
              rebroadcast: false,
              channel: { annictId: c + 1, name: channel.name },
              episodeId: episodes[e],
            })
          }
        }
      }
      works.push({
        annictId,
        title: `${season.year}${SLUGS[season.index]}-${i}`,
        media,
        officialSiteUrl: null,
        seasonName: SEASON_NAMES[season.index],
        seasonSlug: `${season.year}-${SLUGS[season.index]}`,
        programs,
        episodeIds: episodes,
        finalTitled: true,
        watchersCount: Math.floor(random() * 10000),
      })
    }
  }
  return works
}

export interface MockServerOptions {
  works: MockWork[]
  // 1 リクエストあたりの応答時間(ミリ秒)
  latencyMs?: number
  // 同時に処理できるリクエスト数を超えたら 429 を返す(未指定なら無制限)
  maxConcurrent?: number
}

export interface MockServer {
  fetch: (url: string, init: { body: string }) => Promise<Response>
  requests: { query: string; variables: Record<string, unknown> }[]
  rateLimited: number
  maxInFlight: number
}

const PROGRAMS_RE = /programs\(orderBy: \{ field: STARTED_AT, direction: (ASC|DESC) \}, first: (\d+)(?:, after: \$(\w+))?\)/

function encodeCursor(direction: string, offset: number): string {
  return `${direction}:${offset}`
}

function decodeCursor(cursor: string | null | undefined): number {
  if (!cursor) return 0
  return Number(cursor.split(':')[1])
}

// 実際の API と同じく、話数が未登録の予定で episode を求めると、その予定は null になり
// errors に記録される(Program.episode は必須のフィールドのため)
function programNode(program: MockProgram, work: MockWork, withEpisode: boolean, errors: string[]) {
  const node: Record<string, unknown> = {
    annictId: program.annictId,
    startedAt: program.startedAt,
    rebroadcast: program.rebroadcast,
    channel: program.channel,
  }
  if (withEpisode) {
    const index = work.episodeIds.indexOf(program.episodeId ?? -1)
    if (index < 0) {
      errors.push(`Program ${program.annictId} has no episode`)
      return null
    }
    const isLast = index === work.episodeIds.length - 1
    node.episode = {
      annictId: work.episodeIds[index],
      title: isLast && work.finalTitled ? '最終話 旅の終わり' : `サブタイトル${index + 1}`,
      numberText: `第${index + 1}話`,
      nextEpisode: isLast ? null : { annictId: work.episodeIds[index + 1] },
    }
  }
  return node
}

function programConnection(work: MockWork, direction: string, first: number, after: string | null, withEpisode: boolean, errors: string[]) {
  const sorted = [...work.programs].sort((a, b) =>
    direction === 'DESC' ? b.startedAt.localeCompare(a.startedAt) : a.startedAt.localeCompare(b.startedAt),
  )
  const offset = decodeCursor(after)
  const slice = sorted.slice(offset, offset + first)
  const end = offset + slice.length
  return {
    pageInfo: { hasNextPage: end < sorted.length, endCursor: slice.length ? encodeCursor(direction, end) : null },
    nodes: slice.map((program) => programNode(program, work, withEpisode, errors)),
  }
}

function workNode(work: MockWork, query: string, variables: Record<string, unknown>, selection: string, errors: string[]) {
  const node: Record<string, unknown> = {
    annictId: work.annictId,
    title: work.title,
    media: work.media,
    officialSiteUrl: work.officialSiteUrl,
    seasonName: work.seasonName,
  }
  const match = PROGRAMS_RE.exec(selection)
  if (match) {
    const [, direction, first, afterVar] = match
    const after = afterVar ? (variables[afterVar] as string) : null
    node.programs = programConnection(work, direction, Number(first), after, /episode \{/.test(selection), errors)
  }
  void query
  return node
}

// GraphQL のクエリ文字列を、アプリが送る形に限って簡易的に解釈する。
export function createMockServer(options: MockServerOptions): MockServer {
  const latency = options.latencyMs ?? 400
  const byId = new Map(options.works.map((work) => [work.annictId, work]))
  const server: MockServer = { fetch: undefined as never, requests: [], rateLimited: 0, maxInFlight: 0 }
  let inFlight = 0

  const handle = (query: string, variables: Record<string, unknown>) => {
    const errors: string[] = []
    const withErrors = <T extends object>(body: T) =>
      errors.length > 0 ? { ...body, errors: errors.map((message) => ({ message })) } : body
    const data: Record<string, unknown> = {}
    // 別名付きの searchWorks(annictIds: [...]) を 1 つずつ解決する
    const aliasRe = /(\w+): searchWorks\(annictIds: \[\$(\w+)\], first: 1\) \{/g
    const aliases = [...query.matchAll(aliasRe)]
    if (aliases.length > 0) {
      for (const [index, alias] of aliases.entries()) {
        const start = alias.index!
        const end = index + 1 < aliases.length ? aliases[index + 1].index! : query.length
        const selection = query.slice(start, end)
        const work = byId.get(variables[alias[2]] as number)
        data[alias[1]] = { nodes: work ? [workNode(work, query, variables, selection, errors)] : [] }
      }
      return withErrors({ data })
    }
    if (/searchWorks\(annictIds: \$ids, first: \d+\)/.test(query)) {
      const ids = variables.ids as number[]
      const selection = query.slice(query.indexOf('nodes {'))
      return withErrors({
        data: {
          searchWorks: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: ids.map((id) => byId.get(id)).filter((work): work is MockWork => Boolean(work))
              .map((work) => workNode(work, query, variables, selection, errors)),
          },
        },
      })
    }
    const seasonsMatch = /searchWorks\(\s*seasons: \$seasons/.exec(query)
    if (seasonsMatch) {
      const firstMatch = /orderBy: \{ field: WATCHERS_COUNT, direction: DESC \}\s*first: (\d+)/.exec(query)
      const pageSize = firstMatch ? Number(firstMatch[1]) : 50
      const slugs = variables.seasons as string[]
      const sorted = options.works
        .filter((work) => slugs.includes(work.seasonSlug))
        .sort((a, b) => b.watchersCount - a.watchersCount || a.annictId - b.annictId)
      const offset = decodeCursor(variables.after as string | null)
      const slice = sorted.slice(offset, offset + pageSize)
      const end = offset + slice.length
      const selection = query.slice(query.indexOf('nodes {'))
      return withErrors({
        data: {
          searchWorks: {
            pageInfo: { hasNextPage: end < sorted.length, endCursor: slice.length ? encodeCursor('W', end) : null },
            nodes: slice.map((work) => workNode(work, query, variables, selection, errors)),
          },
        },
      })
    }
    throw new Error(`mock: unsupported query\n${query}`)
  }

  server.fetch = async (_url, init) => {
    const { query, variables } = JSON.parse(init.body) as { query: string; variables: Record<string, unknown> }
    server.requests.push({ query, variables })
    if (options.maxConcurrent !== undefined && inFlight >= options.maxConcurrent) {
      server.rateLimited++
      await new Promise((resolve) => setTimeout(resolve, 50))
      return { ok: false, status: 429, headers: new Headers({ 'Retry-After': '1' }) } as Response
    }
    inFlight++
    server.maxInFlight = Math.max(server.maxInFlight, inFlight)
    try {
      await new Promise((resolve) => setTimeout(resolve, latency))
      const body = handle(query, variables)
      return { ok: true, status: 200, headers: new Headers(), json: async () => body } as Response
    } finally {
      inFlight--
    }
  }
  return server
}
