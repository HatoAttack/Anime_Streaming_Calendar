// Annict の応答を、カレンダー表示(と #15 の外部向け JSON)が使う形に正規化する。
// React や DOM に依存させないこと。ブラウザ外(定期更新スクリプト)からも再利用する。
import { matchService } from './services'
import type { Program, SeasonName, Work } from './types'

// ストリーミングサービスでの非再放送の配信予定。テレビ局の予定は持たない
export interface SchedulePlan {
  // Annict の Program.annictId。日時が変わっても同じ配信回を指す
  id: number
  startedAt: string
  channelName: string
  // Annict の Episode.annictId。話数が未登録の予定では null
  episodeId?: number | null
}

export interface ScheduleWork {
  annictId: number
  title: string
  media: Work['media']
  officialSiteUrl: string | null
  seasonName: SeasonName | null
  // startedAt 昇順・Program.annictId で重複なし
  programs: SchedulePlan[]
  // 全チャンネル(テレビ局を含む)で最も新しい予定の日時。今後の予定の有無の判定に使う
  latestProgramAt: string | null
  // 最終話と確認できた(最終話と明示され、次の話数が登録されていない)配信予定の ID。
  // null は未確認(取得していない、または取得に失敗した)
  finalProgramIds: number[] | null
  // 各サービスの初回配信まで遡って予定を取得できているか。
  // false の作品は、表示対象外と判断して続きの取得を省いたもの
  complete: boolean
}

function programTime(iso: string): number {
  return new Date(iso).getTime()
}

// Program の配列からストリーミングサービスの予定だけを取り出す
export function streamingPlans(nodes: readonly (Program | null)[]): SchedulePlan[] {
  const byId = new Map<number, SchedulePlan>()
  let fallbackId = -1
  for (const program of nodes) {
    if (!program || program.rebroadcast) continue
    if (!matchService(program.channel.name)) continue
    // テスト用の古い形式など annictId がない予定は、日時とチャンネルで区別する
    const id = program.annictId ?? fallbackId--
    byId.set(id, {
      id,
      startedAt: program.startedAt,
      channelName: program.channel.name,
      episodeId: program.episode?.annictId ?? null,
    })
  }
  return sortPlans([...byId.values()])
}

function sortPlans(plans: SchedulePlan[]): SchedulePlan[] {
  return plans.sort((a, b) => programTime(a.startedAt) - programTime(b.startedAt) || a.id - b.id)
}

export function latestStartedAt(nodes: readonly (Program | null)[]): string | null {
  let latest: string | null = null
  for (const program of nodes) {
    if (!program) continue
    if (latest === null || programTime(program.startedAt) > programTime(latest)) latest = program.startedAt
  }
  return latest
}

export function normalizeWork(work: Work, complete = true): ScheduleWork {
  const nodes = work.programs?.nodes ?? []
  return {
    annictId: work.annictId,
    title: work.title,
    media: work.media,
    officialSiteUrl: work.officialSiteUrl,
    seasonName: work.seasonName,
    programs: streamingPlans(nodes),
    latestProgramAt: latestStartedAt(nodes),
    finalProgramIds: null,
    complete,
  }
}

// 複数のクールから取得した同じ作品をまとめる。予定は Program.annictId で重複を除く。
// 後から来た情報で既存の予定を消さない(部分的な取得結果で欠けた分を補い合う)。
export function mergeWorks(lists: readonly (readonly ScheduleWork[])[]): ScheduleWork[] {
  const byId = new Map<number, ScheduleWork>()
  for (const list of lists) {
    for (const work of list) {
      const current = byId.get(work.annictId)
      if (!current) {
        byId.set(work.annictId, work)
        continue
      }
      const plans = new Map(current.programs.map((plan) => [plan.id, plan]))
      for (const plan of work.programs) {
        // 話数は別に問い合わせて埋めるため、分かっている側の値を残す
        const known = plans.get(plan.id)?.episodeId
        plans.set(plan.id, plan.episodeId == null && known != null ? { ...plan, episodeId: known } : plan)
      }
      const latest = [current.latestProgramAt, work.latestProgramAt]
        .filter((v): v is string => v !== null)
        .sort((a, b) => programTime(b) - programTime(a))[0] ?? null
      byId.set(work.annictId, {
        ...current,
        seasonName: current.seasonName ?? work.seasonName,
        programs: sortPlans([...plans.values()]),
        latestProgramAt: latest,
        finalProgramIds: current.finalProgramIds || work.finalProgramIds
          ? [...new Set([...(current.finalProgramIds ?? []), ...(work.finalProgramIds ?? [])])]
          : null,
        complete: current.complete || work.complete,
      })
    }
  }
  return [...byId.values()]
}
