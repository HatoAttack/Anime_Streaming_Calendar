import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  addSeasons,
  getCurrentSeason,
  sameSeason,
  seasonLabel,
} from './api'
import { createIndexedDbCache } from './cache'
import { buildWeek, type CalendarEntry, type DayColumn } from './calendar'
import { CACHE_MAX_AGE_MS, initialStates, loadSources, mergeSourceWorks, planSources, type SourceState } from './loader'
import type { ScheduleWork } from './schedule'
import { faviconUrl, SERVICES, serviceSearchUrl } from './services'
import type { Season } from './api'

const TOKEN_STORAGE_KEY = 'annict_token'
const HIDDEN_STORAGE_KEY = 'hidden_work_ids'
const FAVORITE_STORAGE_KEY = 'favorite_work_ids'
const SERVICES_STORAGE_KEY = 'enabled_service_keys'
const HIDE_LATE_STORAGE_KEY = 'hide_late_entries'
const THEME_STORAGE_KEY = 'theme_mode'

type ThemeMode = 'system' | 'light' | 'dark'
const DAY_MS = 24 * 60 * 60 * 1000
const JST_OFFSET_MS = 9 * 60 * 60 * 1000

const THEME_ORDER: ThemeMode[] = ['system', 'light', 'dark']
const THEME_LABELS: Record<ThemeMode, string> = {
  system: '🖥️ システム',
  light: '☀️ ライト',
  dark: '🌙 ダーク',
}

function loadThemeMode(): ThemeMode {
  const raw = localStorage.getItem(THEME_STORAGE_KEY)
  return raw === 'light' || raw === 'dark' ? raw : 'system'
}

// テーマ選択(システム/ライト/ダーク)を <html> の data-theme に反映する。
// 「システム」では OS の設定に追従し、OS 側の切り替えにもリアルタイムで反応する
function useTheme(): [ThemeMode, () => void] {
  const [mode, setMode] = useState<ThemeMode>(loadThemeMode)

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: light)')
    const apply = () => {
      const resolved = mode === 'system' ? (mq.matches ? 'light' : 'dark') : mode
      document.documentElement.dataset.theme = resolved
    }
    apply()
    if (mode !== 'system') return
    mq.addEventListener('change', apply)
    return () => mq.removeEventListener('change', apply)
  }, [mode])

  const cycle = () => {
    setMode((current) => {
      const next = THEME_ORDER[(THEME_ORDER.indexOf(current) + 1) % THEME_ORDER.length]
      localStorage.setItem(THEME_STORAGE_KEY, next)
      return next
    })
  }

  return [mode, cycle]
}

// カードを縦に伸ばさないため favicon はこの数まで表示し、残りは +N バッジにまとめる
const MAX_FAVICONS = 4

function loadToken(): string {
  const saved = localStorage.getItem(TOKEN_STORAGE_KEY)
  if (saved !== null) return saved
  // Vite は環境変数の値をビルド時に埋め込む。公開する JS にトークンが混入しないよう、
  // 参照ごと開発時に限定し、本番ビルドではこの分岐を取り除かせる
  if (import.meta.env.DEV) return (import.meta.env.VITE_ANNICT_TOKEN as string | undefined) ?? ''
  return ''
}

function loadIdList(key: string): number[] {
  try {
    const raw = localStorage.getItem(key)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'number') : []
  } catch {
    return []
  }
}

// 保存がなければ全サービス有効。保存済みの場合は現存するサービスキーだけ残す
function loadEnabledServiceKeys(): string[] {
  const allKeys = SERVICES.map((s) => s.key)
  try {
    const raw = localStorage.getItem(SERVICES_STORAGE_KEY)
    if (!raw) return allKeys
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return allKeys
    return allKeys.filter((key) => parsed.includes(key))
  } catch {
    return allKeys
  }
}

function formatFetchedAt(iso: string): string {
  const d = new Date(new Date(iso).getTime() + JST_OFFSET_MS)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`
}

function TokenSetup({ onSave }: { onSave: (token: string) => void }) {
  const [input, setInput] = useState('')
  return (
    <div className="token-setup">
      <h2>Annict アクセストークンの設定</h2>
      <p>
        このアプリは <a href="https://annict.com" target="_blank" rel="noreferrer">Annict</a> の API
        から今クールの放送・配信情報を取得します。利用には個人用アクセストークンが必要です。
      </p>
      <ol>
        <li>
          <a href="https://annict.com/settings/apps" target="_blank" rel="noreferrer">
            Annict の設定 → アプリケーション
          </a>
          を開く
        </li>
        <li>「個人用アクセストークン」を作成(スコープは「読み込み専用」を選ぶ)</li>
        <li>発行されたトークンを下に貼り付けて保存</li>
      </ol>
      <div className="token-notice" id="token-notice">
        <h3>トークンの取り扱いについて</h3>
        <ul>
          <li>
            <strong>トークンは他人に教えないでください。</strong>
            読み取り専用でも、トークンを持つ人は権限の範囲内でアカウントに関連する情報を取得できます。
          </li>
          <li>必ず読み取り専用の個人用アクセストークンを使用してください。</li>
          <li>アニ曜日は、作品情報と放送・配信予定の取得にのみトークンを使用します。</li>
          <li>
            入力したトークンはこのブラウザの localStorage に保存されます。共用端末での利用にはご注意ください。
          </li>
        </ul>
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (input.trim()) onSave(input.trim())
        }}
      >
        <input
          type="password"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="アクセストークンを貼り付け"
          aria-label="Annict の個人用アクセストークン"
          aria-describedby="token-notice"
          autoFocus
        />
        <button type="submit" disabled={!input.trim()}>保存</button>
      </form>
    </div>
  )
}

// スマートフォン幅では 7 列グリッドではなく 1 日表示+曜日タブ/スワイプに切り替える
function useIsMobile(): boolean {
  const [isMobile, setIsMobile] = useState(() => window.matchMedia('(max-width: 640px)').matches)
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 640px)')
    const handler = (e: MediaQueryListEvent) => setIsMobile(e.matches)
    mq.addEventListener('change', handler)
    return () => mq.removeEventListener('change', handler)
  }, [])
  return isMobile
}

// 開いたまま日本時間の日付が変わっても列と取得対象のクールを更新する。
function useJstNow(): Date {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const elapsedToday = (now.getTime() + JST_OFFSET_MS) % DAY_MS
    const timer = window.setTimeout(() => setNow(new Date()), DAY_MS - elapsedToday + 100)
    return () => window.clearTimeout(timer)
  }, [now])
  return now
}

function FavButton({
  isFavorite,
  title,
  onToggle,
}: {
  isFavorite: boolean
  title: string
  onToggle: () => void
}) {
  return (
    <button
      className={`fav-button${isFavorite ? ' on' : ''}`}
      title={isFavorite ? 'お気に入りから外す' : 'お気に入りに登録'}
      aria-label={`${title} を${isFavorite ? 'お気に入りから外す' : 'お気に入りに登録'}`}
      aria-pressed={isFavorite}
      onClick={onToggle}
    >
      {isFavorite ? '★' : '☆'}
    </button>
  )
}

function EntryCard({
  entry,
  isFavorite,
  onToggleFavorite,
  onHide,
}: {
  entry: CalendarEntry
  isFavorite: boolean
  onToggleFavorite: (workId: number) => void
  onHide: (workId: number) => void
}) {
  const [expanded, setExpanded] = useState(false)
  // クール別の淡い背景色(春・夏・秋・冬)
  const seasonClass = entry.season ? ` season-${entry.season}` : ''

  // 遅れ配信は畳んだコンパクト表示が既定。ただしお気に入りは見逃さないよう常に展開する。
  // クリックで展開すると favicon 付きの通常カードになる
  if (entry.isLate && !expanded && !isFavorite) {
    return (
      <article className={`entry late collapsed${entry.status === 'estimated' ? ' estimated' : ''}${seasonClass}`}>
        <button
          className="expand-row"
          title="展開して配信サービスを表示"
          aria-expanded={false}
          onClick={() => setExpanded(true)}
        >
          <span className="chevron">▸</span>
          <span className="time">{entry.time}</span>
          {entry.status === 'estimated' && <span className="estimated-badge">推定</span>}
          <span className="collapsed-title">{entry.title}</span>
        </button>
        <FavButton
          isFavorite={isFavorite}
          title={entry.title}
          onToggle={() => onToggleFavorite(entry.workId)}
        />
      </article>
    )
  }

  return (
    <article
      className={`entry${entry.isLate ? ' late' : ''}${isFavorite ? ' favorite' : ''}${entry.status === 'estimated' ? ' estimated' : ''}${seasonClass}`}
    >
      <div className="entry-meta">
        <FavButton
          isFavorite={isFavorite}
          title={entry.title}
          onToggle={() => onToggleFavorite(entry.workId)}
        />
        {entry.isLate && !isFavorite && (
          <button
            className="expand-toggle"
            title="畳む"
            aria-expanded={true}
            onClick={() => setExpanded(false)}
          >
            ▾
          </button>
        )}
        <span className="time">{entry.time}</span>
        {entry.status === 'estimated' && (
          <span
            className="estimated-badge"
            title={`次回の配信予定が Annict に未登録です。最後の登録(${entry.estimatedFromLabel})と同じ曜日・時刻から推定しています`}
          >
            推定
          </span>
        )}
        {entry.isUpcoming && entry.premiereLabel && (
          <span className="premiere-badge" title={`登録済み予定から推定した配信開始日: ${entry.premiereLabel}`}>
            開始目安 {entry.premiereLabel}
          </span>
        )}
        <span className="favicons">
          {entry.services.slice(0, MAX_FAVICONS).map((service) => (
            <a
              key={service.key}
              className="favicon-link"
              href={serviceSearchUrl(service, entry.title)}
              target="_blank"
              rel="noreferrer"
              title={`${service.label} で「${entry.title}」を検索`}
            >
              <img
                src={faviconUrl(service)}
                alt={service.label}
                width={16}
                height={16}
                loading="lazy"
              />
            </a>
          ))}
          {entry.services.length > MAX_FAVICONS && (
            <span
              className="more-favicons"
              title={entry.services.slice(MAX_FAVICONS).map((s) => s.label).join(' / ')}
            >
              +{entry.services.length - MAX_FAVICONS}
            </span>
          )}
        </span>
        <button
          className="hide-button"
          title="このタイトルを非表示にする"
          aria-label={`${entry.title} を非表示にする`}
          onClick={() => onHide(entry.workId)}
        >
          ×
        </button>
      </div>
      <a
        className="title"
        href={entry.url}
        target="_blank"
        rel="noreferrer"
        title={entry.premiereLabel ? `${entry.title}\n登録済み予定から推定した配信開始日: ${entry.premiereLabel}` : entry.title}
      >
        {entry.title}
      </a>
    </article>
  )
}

// お気に入りを先頭へ浮上させる(元の時刻順は各グループ内で保たれる)。
// 「遅れ配信を隠す」はお気に入りにも等しく適用し、最速配信だけを残す
function orderEntries(
  entries: CalendarEntry[],
  hideLate: boolean,
  favorites: ReadonlySet<number>,
): CalendarEntry[] {
  const filtered = hideLate ? entries.filter((e) => !e.isLate) : entries
  return [...filtered].sort(
    (a, b) => (favorites.has(a.workId) ? 0 : 1) - (favorites.has(b.workId) ? 0 : 1),
  )
}

function Calendar({
  days,
  hideLate,
  favorites,
  onToggleFavorite,
  onHide,
}: {
  days: DayColumn[]
  hideLate: boolean
  favorites: ReadonlySet<number>
  onToggleFavorite: (workId: number) => void
  onHide: (workId: number) => void
}) {
  return (
    <div className="calendar">
      {days.map((day) => {
        const entries = orderEntries(day.entries, hideLate, favorites)
        return (
          <section key={day.dateLabel} className={`day-column${day.isToday ? ' today' : ''}`}>
            <header className={`day-header weekday-${day.weekday}`}>
              <span className="weekday">{day.weekdayLabel}</span>
              <span className="date">{day.dateLabel}</span>
              {day.isToday && <span className="today-badge">今日</span>}
            </header>
            <div className="day-entries">
              {entries.length === 0 && <p className="empty">配信なし</p>}
              {entries.map((entry) => (
                <EntryCard
                  key={`${entry.workId}-${entry.status}-${entry.minutes}`}
                  entry={entry}
                  isFavorite={favorites.has(entry.workId)}
                  onToggleFavorite={onToggleFavorite}
                  onHide={onHide}
                />
              ))}
            </div>
          </section>
        )
      })}
    </div>
  )
}

function MobileCalendar({
  days,
  hideLate,
  favorites,
  onToggleFavorite,
  onHide,
}: {
  days: DayColumn[]
  hideLate: boolean
  favorites: ReadonlySet<number>
  onToggleFavorite: (workId: number) => void
  onHide: (workId: number) => void
}) {
  // 初期表示は今日(先頭列は昨日なので通常 index 1)
  const [dayIndex, setDayIndex] = useState(() => Math.max(days.findIndex((d) => d.isToday), 0))
  const touchStart = useRef<{ x: number; y: number } | null>(null)

  const day = days[dayIndex]
  const entries = orderEntries(day.entries, hideLate, favorites)

  const handleTouchStart = (e: React.TouchEvent) => {
    touchStart.current = { x: e.touches[0].clientX, y: e.touches[0].clientY }
  }

  const handleTouchEnd = (e: React.TouchEvent) => {
    const start = touchStart.current
    touchStart.current = null
    if (!start) return
    const dx = e.changedTouches[0].clientX - start.x
    const dy = e.changedTouches[0].clientY - start.y
    // 縦スクロールと区別するため、横方向に十分大きい移動だけ曜日送りにする
    if (Math.abs(dx) < 48 || Math.abs(dx) < Math.abs(dy) * 1.5) return
    if (dx < 0) {
      setDayIndex((i) => Math.min(i + 1, days.length - 1))
    } else {
      setDayIndex((i) => Math.max(i - 1, 0))
    }
  }

  return (
    <div className="mobile-calendar">
      <div className="day-tabs">
        {days.map((d, i) => (
          <button
            key={d.dateLabel}
            className={`day-tab weekday-${d.weekday}${i === dayIndex ? ' active' : ''}${d.isToday ? ' is-today' : ''}`}
            onClick={() => setDayIndex(i)}
          >
            <span className="weekday">{d.weekdayLabel}</span>
            <span className="date">{d.dateLabel}</span>
          </button>
        ))}
      </div>
      <section
        className="day-column mobile"
        onTouchStart={handleTouchStart}
        onTouchEnd={handleTouchEnd}
      >
        <header className={`day-header weekday-${day.weekday}`}>
          <span className="weekday">{day.weekdayLabel}曜日</span>
          <span className="date">{day.dateLabel}</span>
          {day.isToday && <span className="today-badge">今日</span>}
        </header>
        <div className="day-entries">
          {entries.length === 0 && <p className="empty">配信なし</p>}
          {entries.map((entry) => (
            <EntryCard
              key={`${entry.workId}-${entry.status}-${entry.minutes}`}
              entry={entry}
              isFavorite={favorites.has(entry.workId)}
              onToggleFavorite={onToggleFavorite}
              onHide={onHide}
            />
          ))}
        </div>
      </section>
      <p className="swipe-hint">左右にスワイプで曜日を移動できます</p>
    </div>
  )
}

function ServicePanel({
  enabledKeys,
  onToggle,
  onSelectAll,
  onDeselectAll,
}: {
  enabledKeys: string[]
  onToggle: (key: string) => void
  onSelectAll: () => void
  onDeselectAll: () => void
}) {
  return (
    <div className="service-panel">
      <div className="service-panel-header">
        <h2>表示するサービス</h2>
        <div className="service-panel-actions">
          <button className="secondary" onClick={onSelectAll}>すべて選択</button>
          <button className="secondary" onClick={onDeselectAll}>すべて解除</button>
        </div>
      </div>
      <div className="service-grid">
        {SERVICES.map((service) => {
          const enabled = enabledKeys.includes(service.key)
          return (
            <label key={service.key} className={`service-item${enabled ? ' on' : ''}`}>
              <input type="checkbox" checked={enabled} onChange={() => onToggle(service.key)} />
              <img src={faviconUrl(service)} alt="" width={16} height={16} loading="lazy" />
              <span>{service.label}</span>
            </label>
          )
        })}
      </div>
      <p className="note">チェックを外したサービスの配信予定はカレンダーに表示されません(契約していないサービスの除外に)。</p>
    </div>
  )
}

function HiddenPanel({
  hiddenWorks,
  onRestore,
  onRestoreAll,
}: {
  hiddenWorks: ScheduleWork[]
  onRestore: (workId: number) => void
  onRestoreAll: () => void
}) {
  return (
    <div className="hidden-panel">
      <div className="hidden-panel-header">
        <h2>非表示中のタイトル({hiddenWorks.length})</h2>
        {hiddenWorks.length > 0 && (
          <button className="secondary" onClick={onRestoreAll}>すべて戻す</button>
        )}
      </div>
      {hiddenWorks.length === 0 ? (
        <p className="note">非表示にしたタイトルはありません。カレンダーの × ボタンで非表示にできます。</p>
      ) : (
        <ul>
          {hiddenWorks.map((work) => (
            <li key={work.annictId}>
              <span>{work.title}</span>
              <button className="secondary" onClick={() => onRestore(work.annictId)}>戻す</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export default function App() {
  const now = useJstNow()
  const [token, setToken] = useState(loadToken)
  const [sourceStates, setSourceStates] = useState<SourceState[] | null>(null)
  const [hiddenIds, setHiddenIds] = useState<number[]>(() => loadIdList(HIDDEN_STORAGE_KEY))
  const [showHiddenPanel, setShowHiddenPanel] = useState(false)
  const [favoriteIds, setFavoriteIds] = useState<number[]>(() => loadIdList(FAVORITE_STORAGE_KEY))
  const [enabledKeys, setEnabledKeys] = useState<string[]>(loadEnabledServiceKeys)
  const [showServicePanel, setShowServicePanel] = useState(false)
  const [hideLate, setHideLate] = useState(() => localStorage.getItem(HIDE_LATE_STORAGE_KEY) === '1')
  const isMobile = useIsMobile()
  const [themeMode, cycleTheme] = useTheme()

  const currentSeason = useMemo(() => getCurrentSeason(now), [now])
  const [selectedSeason, setSelectedSeason] = useState<Season | null>(null)
  const season = selectedSeason ?? currentSeason
  const isCurrentSeason = selectedSeason === null || sameSeason(season, currentSeason)

  // 今クール表示のときは、列の日付と 14 日先までにかかるクールを読み込み、
  // 前クールからは配信が続いている作品だけを引き継ぐ。
  // ◀ ▶ で明示的にクールを選んでいるときは、そのクールだけを見せる。
  const sources = useMemo(
    () => planSources(now, isCurrentSeason ? null : season),
    [isCurrentSeason, season, now],
  )
  const cache = useMemo(() => createIndexedDbCache(), [])
  const loadController = useRef<AbortController | null>(null)
  // 直前に表示していた状態(どのトークンで取得したものか)
  const shownRef = useRef<{ token: string; states: SourceState[] } | null>(null)

  const load = useCallback(async (accessToken: string, force = false) => {
    // 古い読み込みの応答で新しい結果を上書きしないよう、前の読み込みを止める
    loadController.current?.abort()
    const controller = new AbortController()
    loadController.current = controller
    // 同じトークンで直前に表示していた番組表は、取り直しの間も失敗時も残す
    const previous = shownRef.current?.token === accessToken ? shownRef.current.states : undefined
    setSourceStates(initialStates(sources, now, previous))
    await loadSources(sources, {
      previous,
      token: accessToken,
      cache,
      now,
      signal: controller.signal,
      // 再読み込みボタンでは保存済みの結果が新しくても取得し直す
      maxAgeMs: force ? undefined : CACHE_MAX_AGE_MS,
      onUpdate: (states) => {
        if (loadController.current !== controller) return
        shownRef.current = { token: accessToken, states }
        setSourceStates(states)
      },
    })
  }, [sources, cache, now])

  useEffect(() => {
    if (token) void load(token)
    return () => loadController.current?.abort()
  }, [token, load])

  const works = useMemo(() => (sourceStates ? mergeSourceWorks(sourceStates) : null), [sourceStates])
  const loading = sourceStates?.some((state) => state.loading) ?? false
  const failedSources = sourceStates?.filter((state) => state.error) ?? []
  const authError = failedSources.find((state) => state.error?.startsWith('認証に失敗'))?.error ?? null
  const partialSources = sourceStates?.filter((state) => state.partial && !state.error && !state.loading) ?? []
  const lastFetchedAt = sourceStates
    ?.map((state) => state.fetchedAt)
    .filter((v): v is string => v !== null)
    .sort()[0] ?? null
  const hasData = (works?.length ?? 0) > 0 || (sourceStates !== null && !loading)

  const saveToken = (value: string) => {
    localStorage.setItem(TOKEN_STORAGE_KEY, value)
    setToken(value)
  }

  const clearToken = () => {
    localStorage.removeItem(TOKEN_STORAGE_KEY)
    setToken('')
    loadController.current?.abort()
    shownRef.current = null
    setSourceStates(null)
  }

  const updateHiddenIds = (ids: number[]) => {
    setHiddenIds(ids)
    localStorage.setItem(HIDDEN_STORAGE_KEY, JSON.stringify(ids))
  }

  const hideWork = (workId: number) => {
    if (!hiddenIds.includes(workId)) updateHiddenIds([...hiddenIds, workId])
  }

  const restoreWork = (workId: number) => {
    updateHiddenIds(hiddenIds.filter((id) => id !== workId))
  }

  const restoreAll = () => {
    updateHiddenIds([])
    setShowHiddenPanel(false)
  }

  const toggleFavorite = (workId: number) => {
    const next = favoriteIds.includes(workId)
      ? favoriteIds.filter((id) => id !== workId)
      : [...favoriteIds, workId]
    setFavoriteIds(next)
    localStorage.setItem(FAVORITE_STORAGE_KEY, JSON.stringify(next))
  }

  const updateEnabledKeys = (keys: string[]) => {
    setEnabledKeys(keys)
    localStorage.setItem(SERVICES_STORAGE_KEY, JSON.stringify(keys))
  }

  const toggleService = (key: string) => {
    updateEnabledKeys(
      enabledKeys.includes(key) ? enabledKeys.filter((k) => k !== key) : [...enabledKeys, key],
    )
  }

  const toggleHideLate = () => {
    setHideLate((v) => {
      localStorage.setItem(HIDE_LATE_STORAGE_KEY, v ? '0' : '1')
      return !v
    })
  }

  const days = useMemo(
    () =>
      works && hasData
        ? buildWeek(
            works.filter((w) => !hiddenIds.includes(w.annictId)),
            new Set(enabledKeys),
            now,
            // 初回前のフィルタは今クール表示のときだけ。過去・未来クールの
            // プレビューでは曜日別の全作品を表示する。
            isCurrentSeason,
          )
        : null,
    [works, hasData, hiddenIds, enabledKeys, isCurrentSeason, now],
  )
  const shownCount = useMemo(
    () => (days ? new Set(days.flatMap((d) => d.entries.map((e) => e.workId))).size : 0),
    [days],
  )
  const hiddenWorks = useMemo(
    () =>
      (works ?? [])
        .filter((w) => hiddenIds.includes(w.annictId))
        .sort((a, b) => a.title.localeCompare(b.title, 'ja')),
    [works, hiddenIds],
  )
  const favorites = useMemo(() => new Set(favoriteIds), [favoriteIds])

  return (
    <div className="app">
      <header className="app-header">
        <div>
          <h1>
            アニ曜日
            <span className="tagline">このアニメ、サブスク配信は何曜日?</span>
          </h1>
          <div className="season-nav">
            <button
              className="secondary season-arrow"
              title="前のクール"
              onClick={() => setSelectedSeason(addSeasons(season, -1))}
            >
              ◀
            </button>
            {/* ラベルは ◀ ▶ の基準になるクールだけを出す。変わり目の週に読み込む
                隣のクールはカードの色分けで分かるので、ここには並べない */}
            <span
              className="season"
              title={`${sources.map((source) => source.label).join('・')}を表示中`}
            >
              {seasonLabel(season)}
            </span>
            <button
              className="secondary season-arrow"
              title="次のクール"
              onClick={() => setSelectedSeason(addSeasons(season, 1))}
            >
              ▶
            </button>
            {!isCurrentSeason && (
              <button className="secondary" onClick={() => setSelectedSeason(null)}>
                今クールへ
              </button>
            )}
            {days && <span className="work-count">配信中 {shownCount} 作品</span>}
          </div>
        </div>
        <div className="actions">
          <button
            className="secondary"
            onClick={cycleTheme}
            title="テーマ切り替え(システム → ライト → ダーク)"
          >
            {THEME_LABELS[themeMode]}
          </button>
          {token && (
            <>
            <label className="toggle" title="週内で 2 番目以降の配信(遅れ配信)をカレンダーから隠します。選択中のサービスの中で最も早い配信は常に表示されます。">
              <input type="checkbox" checked={hideLate} onChange={toggleHideLate} />
              遅れ配信を隠す
            </label>
            <button
              className="secondary"
              onClick={() => {
                setShowServicePanel((v) => !v)
                setShowHiddenPanel(false)
              }}
              aria-expanded={showServicePanel}
            >
              サービス({enabledKeys.length}/{SERVICES.length})
            </button>
            <button
              className="secondary"
              onClick={() => {
                setShowHiddenPanel((v) => !v)
                setShowServicePanel(false)
              }}
              aria-expanded={showHiddenPanel}
            >
              非表示リスト({hiddenIds.length})
            </button>
            <button onClick={() => void load(token, true)} disabled={loading}>再読み込み</button>
            <button className="secondary" onClick={clearToken}>トークン変更</button>
            </>
          )}
        </div>
      </header>

      {!token && <TokenSetup onSave={saveToken} />}
      {token && showServicePanel && (
        <ServicePanel
          enabledKeys={enabledKeys}
          onToggle={toggleService}
          onSelectAll={() => updateEnabledKeys(SERVICES.map((s) => s.key))}
          onDeselectAll={() => updateEnabledKeys([])}
        />
      )}
      {token && showHiddenPanel && (
        <HiddenPanel hiddenWorks={hiddenWorks} onRestore={restoreWork} onRestoreAll={restoreAll} />
      )}
      {token && loading && (
        <p className="status" role="status">
          {works && works.length > 0 ? 'Annict から更新中…(表示中の番組表は取得済みの分です)' : 'Annict から取得中…'}
        </p>
      )}
      {token && !loading && lastFetchedAt && (
        <p className="status updated">最終更新 {formatFetchedAt(lastFetchedAt)}</p>
      )}
      {token && partialSources.length > 0 && (
        <p className="status" role="status">
          {partialSources.map((state) => state.source.label).join('・')}の一部の配信予定を取得できませんでした。取得できた分を前回までの結果に重ねて表示しているため、欠けや古い予定がある可能性があります。
          {partialSources.every((state) => state.completeAt) &&
            `(欠けなく取得できた最後の日時: ${formatFetchedAt(partialSources.map((state) => state.completeAt!).sort()[0])})`}
        </p>
      )}
      {token && failedSources.length > 0 && (
        <div className="error">
          <p>
            {authError ?? `${failedSources.map((state) => state.source.label).join('・')}を取得できませんでした(${failedSources[0].error})。`}
            {!authError && (failedSources.some((state) => state.works.length > 0)
              ? '前回までに取得できた分を表示しています。'
              : 'この分は番組表に含まれていません。')}
          </p>
          <button onClick={() => void load(token, true)} disabled={loading}>再試行</button>
        </div>
      )}
      {token && days && (
        isMobile ? (
          <MobileCalendar
            days={days}
            hideLate={hideLate}
            favorites={favorites}
            onToggleFavorite={toggleFavorite}
            onHide={hideWork}
          />
        ) : (
          <Calendar
            days={days}
            hideLate={hideLate}
            favorites={favorites}
            onToggleFavorite={toggleFavorite}
            onHide={hideWork}
          />
        )
      )}
    </div>
  )
}
