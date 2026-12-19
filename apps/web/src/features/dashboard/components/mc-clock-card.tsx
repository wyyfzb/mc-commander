import { useId, useState } from 'react'
import { ChevronDown, CloudLightning, CloudRain, Moon, Sun } from 'lucide-react'
import { worldTimePhase } from '@/lib/format'
import { Chip } from '@/components/mcs/chip'
import { Button } from '@/components/ui/button'
import { Card, CardHeader, CardTitle } from '@/components/mcs/card'
import { WorldLandscape } from '@/components/mcs/world-landscape'
import { useServerStore } from '@/stores/server'
import { useSendCommand } from '@/hooks/use-send-command'
import { useRadioGroup } from '@/hooks/use-radio-group'
import { useNow } from '@/hooks/use-now'

/** 0 tick 是清晨 6 点，时针跟随服务器读数，昼夜循环可能被暂停。 */
export function worldClock(tick: number) {
  const t = ((tick % 24000) + 24000) % 24000
  const hours = (6 + Math.floor(t / 1000)) % 24
  const minutes = Math.floor(((t % 1000) * 60) / 1000)
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`
}

const WEATHER_PRESETS = [
  { key: 'clear', label: '晴天', cmd: 'weather clear' },
  { key: 'rain', label: '雨天', cmd: 'weather rain' },
  { key: 'thunder', label: '雷暴', cmd: 'weather thunder' },
] as const

type WeatherKey = (typeof WEATHER_PRESETS)[number]['key']

// /time set 不接受 sunset；黄昏用与 worldTimePhase 对齐的数值 tick。
const TIME_PRESETS = [
  { key: 'day', label: '白天', cmd: 'time set day', tick: 1000 },
  { key: 'noon', label: '正午', cmd: 'time set noon', tick: 6000 },
  { key: 'evening', label: '黄昏', cmd: 'time set 12000', tick: 12000 },
  { key: 'night', label: '夜晚', cmd: 'time set night', tick: 13000 },
  { key: 'midnight', label: '午夜', cmd: 'time set midnight', tick: 18000 },
] as const

const WEATHER_LABEL = { clear: '晴朗', rain: '雨天', thunder: '雷暴' } satisfies Record<
  WeatherKey,
  string
>

export function McClockCard() {
  const status = useServerStore((s) => (s.status?.id === s.instanceId ? s.status : null))
  const { send, isRunning } = useSendCommand()
  const [expanded, setExpanded] = useState(false)
  const controlsId = useId()
  const now = useNow(1000)
  const tick = status?.worldTime ?? null
  const weather = status?.weather ?? null
  const worldDay = status?.worldDay ?? null
  const blocked = !status
    ? '等待读取服务器状态'
    : status.startupState === 'starting'
      ? '服务器启动中，请等待就绪'
      : !isRunning
        ? '请先启动服务器'
        : !status.capabilities.rcon
          ? '请在服务器属性中启用 RCON'
          : tick == null
            ? '等待读取世界时间'
            : null

  // 仅游戏回执可短暂选中目标；时钟和天气仍以服务器采集的实际值为准。
  const [confirmed, setConfirmed] = useState<{
    weather?: WeatherKey
    timeTick?: number
    until: number
  }>({ until: 0 })
  const active = !blocked && now < confirmed.until
  const selectedWeather = active && confirmed.weather ? confirmed.weather : weather
  const selectedTick = active && confirmed.timeTick != null ? confirmed.timeTick : tick
  const phase = worldTimePhase(tick)
  const night = phase === '夜晚' || phase === '午夜'
  const Icon =
    weather === 'rain' ? CloudRain : weather === 'thunder' ? CloudLightning : night ? Moon : Sun

  function apply(cmd: string, value: { weather?: WeatherKey; timeTick?: number }) {
    if (blocked) return
    send(cmd, () => {
      const at = Date.now()
      setConfirmed((prev) => ({ ...(at < prev.until ? prev : {}), ...value, until: at + 3000 }))
    })
  }
  function applyWeather(key: WeatherKey) {
    const preset = WEATHER_PRESETS.find((w) => w.key === key)
    if (preset) apply(preset.cmd, { weather: key })
  }
  function applyTime(key: string) {
    const preset = TIME_PRESETS.find((p) => p.key === key)
    if (preset) apply(preset.cmd, { timeTick: preset.tick })
  }
  const weatherGroup = useRadioGroup<WeatherKey>({
    label: '天气',
    value: selectedWeather,
    values: WEATHER_PRESETS.map((w) => w.key),
    onChange: applyWeather,
  })
  const activeTimeKey =
    TIME_PRESETS.find((p) => worldTimePhase(p.tick) === worldTimePhase(selectedTick))?.key ?? null
  const timeGroup = useRadioGroup<string>({
    label: '时间',
    value: activeTimeKey,
    values: TIME_PRESETS.map((p) => p.key),
    onChange: applyTime,
  })

  return (
    <Card size="flush" className="@container flex shrink-0 flex-col overflow-hidden">
      {tick != null ? (
        <div className="relative isolate flex min-h-32 items-center overflow-hidden text-mcs-scene-ink @xs:min-h-34">
          <WorldLandscape world={night ? 'night' : 'overworld'} />
          <div className="relative flex w-[45%] flex-col gap-1.5 py-4 pl-4 @xs:pl-5">
            <div className="flex flex-wrap items-center gap-x-1 text-mcs-sm font-medium">
              <Icon className="size-4" aria-hidden />
              <span>{phase}</span> · <span>{weather ? WEATHER_LABEL[weather] : '天气未知'}</span>
            </div>
            <span className="tnum wrap-anywhere text-mcs-xl font-semibold">
              {worldDay != null ? `第 ${worldDay} 天` : '天数未知'}
            </span>
            <div className="tnum flex flex-wrap items-center gap-x-2 font-mono text-mcs-xs">
              <span>{worldClock(tick)}</span>
              <span>{tick} tick</span>
            </div>
            {!isRunning && <span className="text-mcs-xs">上次读数</span>}
          </div>
        </div>
      ) : (
        <div className="flex min-h-32 flex-col justify-center gap-1 bg-mcs-bg-inset p-4 text-mcs-sm text-mcs-text-muted">
          <span>世界时间未知</span>
          {worldDay != null && <span className="tnum">第 {worldDay} 天</span>}
          <span>{weather ? WEATHER_LABEL[weather] : '天气未知'}</span>
        </div>
      )}
      <CardHeader className="flex-wrap justify-between gap-2 px-3 py-3 @xs:px-4">
        <CardTitle>
          <span className="sr-only">MC 时钟 · </span>世界控制
        </CardTitle>
        <Button
          variant="secondary"
          size="sm"
          aria-expanded={expanded}
          aria-controls={controlsId}
          onClick={() => setExpanded(!expanded)}
        >
          天气与时间 <ChevronDown className={expanded ? 'rotate-180' : undefined} aria-hidden />
        </Button>
      </CardHeader>
      <div id={controlsId} hidden={!expanded} className="px-3 pb-3 @xs:px-4 @xs:pb-4">
        <p className="mb-2 text-mcs-xs text-mcs-text-muted">
          {blocked ?? '选择即发送命令，世界读数稍后同步。'}
        </p>
        <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2 gap-y-2 text-mcs-xs text-mcs-text-muted">
          <span>天气</span>
          <div className="grid grid-cols-3 gap-1" {...weatherGroup.groupProps}>
            {WEATHER_PRESETS.map((w, index) => (
              <Chip
                key={w.key}
                selected={selectedWeather === w.key}
                disabled={!!blocked}
                {...weatherGroup.itemProps(index)}
                onClick={() => applyWeather(w.key)}
                className="h-7 px-1"
              >
                {w.label}
              </Chip>
            ))}
          </div>
          <span>时间</span>
          <div className="grid grid-cols-5 gap-1" {...timeGroup.groupProps}>
            {TIME_PRESETS.map((p, index) => (
              <Chip
                key={p.key}
                selected={p.key === activeTimeKey}
                disabled={!!blocked}
                {...timeGroup.itemProps(index)}
                onClick={() => applyTime(p.key)}
                className="h-7 px-1"
              >
                {p.label}
              </Chip>
            ))}
          </div>
        </div>
      </div>
    </Card>
  )
}
