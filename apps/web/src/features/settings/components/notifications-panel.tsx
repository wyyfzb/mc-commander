/**
 * NotificationsPanel —— 通知 → 站内提醒（按后果选，不再逐类型开关）。
 *
 * 偏好在服务端写入时决定事实的 remind，因此这里必须显式保存：改动未提交前
 * 铃铛行为不变，不能让用户以为「点一下就已经生效」。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { BellRing, ChevronDown } from 'lucide-react'
import type { NotificationPreferences } from '@mc-commander/schemas'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { NoticeBanner } from '@/components/mcs/notice-banner'
import { cn } from '@/lib/utils'
import { useInstances } from '@/api/queries'
import { usePanelPreferencesStore } from '@/stores/panel-preferences'
import {
  useNotificationPreferenceStore,
  type NotificationLevel,
} from '@/stores/notification-preferences'

const LEVELS: ReadonlyArray<{
  value: NotificationLevel
  label: string
  description: string
}> = [
  {
    value: 'faults-and-alerts',
    label: '故障和告警',
    description: '故障、后台操作失败和新出现的健康告警会提醒。',
  },
  {
    value: 'faults-only',
    label: '仅故障',
    description: '只提醒异常停机、严重告警和后台操作失败。',
  },
  {
    value: 'record-only',
    label: '仅记录',
    description: '不弹窗、不增加铃铛计数；收件箱记录仍然保留。',
  },
]

const ALL_SERVERS = '__all__'

type SaveState = 'idle' | 'saving' | 'saved' | 'error'

function samePreferences(a: NotificationPreferences, b: NotificationPreferences) {
  return a.level === b.level && a.scope === b.scope && a.playerPresence === b.playerPresence
}

export function NotificationsPanel() {
  const prefs = useNotificationPreferenceStore((s) => s.prefs)
  const prefsLoaded = usePanelPreferencesStore((s) => s.remote !== null)
  const [draft, setDraft] = useState<NotificationPreferences>(prefs)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [saveState, setSaveState] = useState<SaveState>('idle')
  const { data: instances } = useInstances()

  const multiServer = (instances?.length ?? 0) > 1
  // 指定的服务器可能已被删除：渲染与保存都收口到「所有服务器」，不展示一个不存在的范围
  const scopeExists = !draft.scope || (instances?.some((item) => item.id === draft.scope) ?? true)
  const scopeValue = multiServer && draft.scope && scopeExists ? draft.scope : ALL_SERVERS
  // 失效范围必须可保存，否则用户只剩「改点别的顺带归一化」这一条路
  const scopeNeedsReset = multiServer && draft.scope != null && !scopeExists
  const dirty = scopeNeedsReset || !samePreferences(draft, prefs)

  // 服务端偏好后到时只在用户没有未保存改动的情况下同步，避免覆盖正在编辑的值
  const previousPrefs = useRef(prefs)
  useEffect(() => {
    const previous = previousPrefs.current
    previousPrefs.current = prefs
    setDraft((current) => (samePreferences(current, previous) ? prefs : current))
  }, [prefs])

  const scopeOptions = useMemo(
    () => (instances ?? []).map((item) => ({ value: item.id, label: item.name })),
    [instances],
  )

  const save = async () => {
    const next: NotificationPreferences = {
      ...draft,
      scope: multiServer && scopeValue !== ALL_SERVERS ? scopeValue : null,
    }
    setSaveState('saving')
    try {
      await usePanelPreferencesStore.getState().save({ notificationPreferences: next })
      useNotificationPreferenceStore.getState().replaceAll(next)
      setDraft(next)
      setSaveState('saved')
    } catch {
      setSaveState('error')
    }
  }

  return (
    <fieldset
      // 保存期间锁定控件：草稿只代表提交时的快照，期间的新编辑不会被成功响应覆盖
      disabled={!prefsLoaded || saveState === 'saving'}
      className="flex min-w-0 flex-col gap-4 border-0 p-0"
    >
      <div className="flex flex-col gap-1">
        <p className="text-mcs-sm text-mcs-text-muted">
          选择哪些后台事件需要提醒。关闭提醒不会删除记录。收件箱保留最近 30 天的通知记录。
        </p>
      </div>

      <section
        aria-labelledby="notification-level-heading"
        className="flex flex-col gap-2 rounded-mcs-md border border-mcs-border-muted bg-mcs-bg-muted p-4"
      >
        <h3
          id="notification-level-heading"
          className="text-mcs-lg font-semibold text-mcs-text-default"
        >
          后台提醒
        </h3>
        <RadioGroup
          value={draft.level}
          onValueChange={(value) =>
            setDraft((current) => ({ ...current, level: value as NotificationLevel }))
          }
          className="gap-2"
        >
          {LEVELS.map((level) => (
            <div
              key={level.value}
              className={cn(
                'flex items-start gap-3 rounded-mcs-sm border p-3 transition-colors',
                draft.level === level.value
                  ? 'border-mcs-accent-border bg-mcs-accent-bg-subtle'
                  : 'border-mcs-border-muted bg-mcs-bg-default',
              )}
            >
              <RadioGroupItem
                value={level.value}
                id={`notification-level-${level.value}`}
                className="mt-0.5"
              />
              <Label
                htmlFor={`notification-level-${level.value}`}
                className="min-w-0 flex-1 cursor-pointer flex-col items-start gap-0.5"
              >
                <span className="text-mcs-sm font-medium text-mcs-text-default">{level.label}</span>
                <span className="text-mcs-xs font-normal text-mcs-text-muted">
                  {level.description}
                </span>
              </Label>
            </div>
          ))}
        </RadioGroup>
      </section>

      <section className="flex flex-col gap-3 rounded-mcs-md border border-mcs-border-muted bg-mcs-bg-muted p-4">
        <button
          type="button"
          className="flex items-center gap-2 self-start text-mcs-sm font-medium text-mcs-text-default"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((open) => !open)}
        >
          <ChevronDown
            className={cn('size-4 transition-transform', advancedOpen && 'rotate-180')}
            aria-hidden
          />
          高级提醒设置
        </button>

        {advancedOpen && (
          <div className="flex flex-col gap-4 border-t border-mcs-border-muted pt-3">
            {multiServer && (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="notification-scope">提醒服务器</Label>
                <Select
                  value={scopeValue}
                  onValueChange={(value) =>
                    setDraft((current) => ({
                      ...current,
                      scope: value === ALL_SERVERS ? null : value,
                    }))
                  }
                >
                  <SelectTrigger id="notification-scope" className="w-64">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={ALL_SERVERS}>所有服务器</SelectItem>
                    {scopeOptions.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-mcs-xs text-mcs-text-muted">
                  主机级告警（整机内存、磁盘）不属于任何服务器，不受服务器范围限制，仍按上面的提醒级别判断。
                </p>
                {scopeNeedsReset && (
                  <p className="text-mcs-xs text-mcs-warning-fg">
                    原先选定的服务器已不存在，保存后将按「所有服务器」处理。
                  </p>
                )}
              </div>
            )}

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="notification-player-presence">玩家上下线</Label>
              <Select
                value={draft.playerPresence}
                onValueChange={(value) =>
                  setDraft((current) => ({
                    ...current,
                    playerPresence: value as NotificationPreferences['playerPresence'],
                  }))
                }
              >
                <SelectTrigger id="notification-player-presence" className="w-64">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="record">仅记录</SelectItem>
                  <SelectItem value="toast">弹窗提醒</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-mcs-xs text-mcs-text-muted">聊天与其他玩家动态始终仅记录。</p>
            </div>
          </div>
        )}
      </section>

      {saveState === 'error' && (
        <NoticeBanner variant="error" role="alert">
          无法确认设置是否已保存。请重试或重新加载核对。
        </NoticeBanner>
      )}

      <div className="flex items-center gap-3">
        <Button onClick={() => void save()} disabled={!dirty || saveState === 'saving'}>
          <BellRing aria-hidden />
          {saveState === 'saving' ? '正在保存……' : '保存提醒设置'}
        </Button>
        <span role="status" className="text-mcs-xs text-mcs-text-muted">
          {!prefsLoaded
            ? '正在读取服务端偏好……'
            : saveState === 'saved' && !dirty
              ? '站内提醒设置已保存。'
              : ''}
        </span>
      </div>
    </fieldset>
  )
}
