import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router'
import {
  CloudLightning,
  CloudRain,
  CloudSun,
  MoonStar,
  Sun,
  Sunrise,
  Sunset,
  type LucideIcon,
} from 'lucide-react'
import { queryKeys } from '@/api/queries'
import type { InstanceStatus, WeatherType } from '@/api/types'
import {
  WORLD_TIME_PHASES,
  WORLD_TIME_SEGMENT,
  worldTimeSegment,
  type WorldTimePhase,
} from '@/lib/format'
import { Card } from '@/components/mcs/card'
import { NoticeBanner } from '@/components/mcs/notice-banner'
import { SegmentedControl } from '@/components/mcs/segmented-control'
import { WorldLandscape, type WorldSky } from '@/components/mcs/world-landscape'
import { useServerStore } from '@/stores/server'
import { useSendCommand } from '@/hooks/use-send-command'
import { useNow } from '@/hooks/use-now'

/** 0 tick 对应清晨 6 点。 */
export function worldClock(tick: number) {
  const t = ((tick % 24000) + 24000) % 24000
  const hours = (6 + Math.floor(t / 1000)) % 24
  const minutes = Math.floor(((t % 1000) * 60) / 1000)
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`
}

const WEATHER_OPTIONS = [
  { value: 'clear', label: '晴天', icon: CloudSun },
  { value: 'rain', label: '雨天', icon: CloudRain },
  { value: 'thunder', label: '雷暴', icon: CloudLightning },
] as const

// /time set day 落在 1000，sunset 不是原版时标。
const TIME_PRESETS = {
  日出: { cmd: 'time set 0', sky: 'day', icon: Sunrise },
  正午: { cmd: 'time set noon', sky: 'noon', icon: Sun },
  日落: { cmd: 'time set 12000', sky: 'evening', icon: Sunset },
  午夜: { cmd: 'time set midnight', sky: 'midnight', icon: MoonStar },
} satisfies Record<WorldTimePhase, { cmd: string; sky: WorldSky; icon: LucideIcon }>

const TIME_OPTIONS = WORLD_TIME_PHASES.map((phase, index) => ({
  value: phase,
  label: phase,
  description: `立即调至 ${worldClock(index * WORLD_TIME_SEGMENT)}`,
  icon: TIME_PRESETS[phase].icon,
}))

const TICKS_PER_SECOND = 20
// 世界采样间隔为 10 秒，留出串行查询的延迟。性能推送可能反复携带同一次采样。
const SAMPLE_EXPIRY_MS = 15_000

function useWorldTick(tick: number | null, live: boolean) {
  const now = useNow(1000)
  const [sample, setSample] = useState({ tick, live, at: now, moving: false })
  if (sample.tick !== tick || sample.live !== live) {
    const elapsed = now - sample.at
    const delta = tick == null || sample.tick == null ? 0 : (tick - sample.tick + 24000) % 24000
    // 只补间正常流逝；秒级计时器允许约一秒的采样偏差，跳时不能当作速率依据。
    const moving =
      live &&
      sample.live &&
      elapsed > 0 &&
      elapsed <= SAMPLE_EXPIRY_MS &&
      delta > 0 &&
      Math.abs(delta / TICKS_PER_SECOND - elapsed / 1000) <= 1
    setSample({ tick, live, at: now, moving })
  }

  const age = Math.max(0, now - sample.at)
  const moving = live && sample.moving && sample.tick === tick && age < SAMPLE_EXPIRY_MS
  const seconds = moving ? Math.floor(age / 1000) : 0
  return {
    tick: tick == null ? null : tick + seconds * TICKS_PER_SECOND,
    estimated: seconds > 0,
    moving,
    stale: age >= SAMPLE_EXPIRY_MS,
  }
}

function formatRemaining(ticks: number) {
  const seconds = Math.ceil(ticks / TICKS_PER_SECOND)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

// 天气和时间各自等待游戏回执，互不阻塞。只有服务器读数可以改变选中项。
function useWorldControl(field: 'weather' | 'worldTime', current: string | null) {
  const queryClient = useQueryClient()
  const { send, sending, failed } = useSendCommand()
  const [target, setTarget] = useState<string | null>(null)
  if (target && (current === target || failed)) setTarget(null)

  function apply(status: InstanceStatus, command: string, label: string) {
    if (sending) return
    const sent = send(command, async () => {
      const latest = useServerStore.getState().status
      if (latest?.id === status.id && latest[field] === status[field]) {
        await queryClient.invalidateQueries({
          queryKey: queryKeys.instance(status.id),
          exact: true,
        })
      }
    })
    if (sent) setTarget(label)
  }

  return { apply, sending, target }
}

export function McClockCard() {
  const status = useServerStore((s) => (s.status?.id === s.instanceId ? s.status : null))
  const connected = useServerStore((s) => s.socketConnected)
  const tick = status?.worldTime ?? null
  const weather = status?.weather ?? null
  const worldDay = status?.worldDay ?? null
  const running = status?.isRunning && status.startupState !== 'starting'
  const blocked = !status
    ? '等待读取服务器状态'
    : status.startupState === 'starting'
      ? '服务器启动中，请等待就绪'
      : !running
        ? '请先启动服务器'
        : !status.capabilities.rcon
          ? '需要启用 RCON 并重启服务器'
          : null

  const clock = useWorldTick(tick, connected && !blocked)
  const segment = clock.tick != null ? worldTimeSegment(clock.tick) : null
  const time = segment && TIME_PRESETS[segment.phase]
  const currentWeather = WEATHER_OPTIONS.find((option) => option.value === weather)
  const weatherControl = useWorldControl('weather', currentWeather?.label ?? null)
  const timeControl = useWorldControl(
    'worldTime',
    tick == null ? null : worldTimeSegment(tick).phase,
  )
  const missingTime = tick == null && (worldDay != null || clock.stale)
  const diagnosis = running && (!status.capabilities.rcon || missingTime)

  return (
    <Card
      size="flush"
      aria-label="MC 时钟"
      aria-busy={weatherControl.sending || timeControl.sending}
      className="@container flex shrink-0 flex-col overflow-hidden"
    >
      {segment && time ? (
        <div className="relative isolate flex min-h-32 items-center overflow-hidden text-mcs-scene-ink @xs:min-h-34">
          <WorldLandscape world="overworld" sky={time.sky} weather={weather} />
          <div aria-hidden className="mcs-scene-fade" />
          <div className="relative flex w-[45%] min-w-0 flex-col gap-1.5 py-4 pl-4 @xs:pl-5">
            <div className="flex flex-col items-center self-start gap-1.5">
              {currentWeather ? (
                <>
                  <currentWeather.icon
                    key={weather}
                    className="size-7 animate-mcs-icon-swap"
                    aria-hidden
                  />
                  <span className="sr-only">{currentWeather.label}</span>
                </>
              ) : (
                <span className="text-mcs-xs">天气未知</span>
              )}
              <span className="tnum wrap-anywhere text-mcs-xl font-semibold">
                {worldDay != null ? `第 ${worldDay} 天` : '天数未知'}
              </span>
            </div>
            <div className="tnum flex flex-wrap items-center gap-x-2 font-mono text-mcs-sm font-semibold">
              <span>{worldClock(segment.tick)}</span>
              <span className="inline-flex items-center gap-1 font-sans font-medium">
                <time.icon key={time.sky} className="size-4 animate-mcs-icon-swap" aria-hidden />
                <span>{segment.phase}</span>
              </span>
            </div>
            {!running && <span className="text-mcs-xs">上次读数</span>}
          </div>
        </div>
      ) : (
        <div className="flex min-h-32 flex-col justify-center gap-1 bg-mcs-bg-inset p-4 text-mcs-sm text-mcs-text-muted @xs:min-h-34">
          <span>世界时间未知</span>
          {worldDay != null && <span className="tnum">第 {worldDay} 天</span>}
          <span>{currentWeather?.label ?? '天气未知'}</span>
        </div>
      )}
      <div className="flex flex-col gap-2 px-3 py-3 @xs:px-4 @xs:pb-4">
        <div className="flex flex-col gap-1">
          <div className="flex justify-between gap-2 text-mcs-xs text-mcs-text-muted">
            <span>天气</span>
            <span role="status">{weatherControl.sending && '正在切换天气…'}</span>
          </div>
          <SegmentedControl<WeatherType>
            label="天气"
            value={weather}
            options={WEATHER_OPTIONS}
            onChange={(value) => {
              const option = WEATHER_OPTIONS.find((item) => item.value === value)
              if (status && option) weatherControl.apply(status, `weather ${value}`, option.label)
            }}
            disabled={!!blocked}
            busy={weatherControl.sending}
          />
          {!blocked && !weatherControl.sending && weatherControl.target && (
            <NoticeBanner variant="warning">
              未确认切换至{weatherControl.target}，请核对当前天气
            </NoticeBanner>
          )}
        </div>
        <div className="flex flex-col gap-1">
          <div className="flex justify-between gap-2 text-mcs-xs text-mcs-text-muted">
            <span>时间</span>
            <span role="status">
              {timeControl.sending
                ? '正在调整时间…'
                : !blocked && segment && '选择其他时段，立即调至起点'}
            </span>
          </div>
          <SegmentedControl
            label="时间"
            value={segment?.phase ?? null}
            options={TIME_OPTIONS}
            onChange={(phase) =>
              status && timeControl.apply(status, TIME_PRESETS[phase].cmd, phase)
            }
            disabled={!!blocked || tick == null}
            busy={timeControl.sending}
            progress={running && segment ? segment.progress : null}
          />
          {running && segment && (
            <div className="tnum flex items-center justify-between gap-2 text-mcs-xs text-mcs-text-muted">
              <span>
                {clock.estimated && <span aria-label="估算">≈</span>}
                <span>{segment.tick} tick</span>
              </span>
              <span>
                距{segment.nextPhase}{' '}
                {clock.moving
                  ? `约 ${formatRemaining(segment.remainingTicks)}`
                  : `${segment.remainingTicks} tick`}
              </span>
            </div>
          )}
          {!blocked && !timeControl.sending && timeControl.target && (
            <NoticeBanner variant="warning">
              未确认调至{timeControl.target}，请核对当前时间
            </NoticeBanner>
          )}
        </div>
        {diagnosis ? (
          <NoticeBanner variant="warning">
            <div className="flex items-center justify-between gap-2">
              <span>{blocked ?? '未读到世界时间'}</span>
              <Link
                className="inline-flex min-h-6 shrink-0 items-center font-medium underline underline-offset-2"
                to={`/help?instance=${encodeURIComponent(status.id)}`}
              >
                检查 RCON
              </Link>
            </div>
          </NoticeBanner>
        ) : blocked || tick == null ? (
          <p className="text-mcs-xs text-mcs-text-muted">{blocked ?? '等待读取世界时间'}</p>
        ) : null}
      </div>
    </Card>
  )
}
