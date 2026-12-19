import { useEffect, useRef, useState } from 'react'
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
import { NoticeBanner, NoticeBannerAction } from '@/components/mcs/notice-banner'
import { Card, CardTitle } from '@/components/mcs/card'
import { ConfirmDialog } from '@/components/mcs/confirm-dialog'
import { TONE_SELECTED_SURFACE_CLASSES } from '@/components/mcs/tone'
import { useUnsavedGuard } from '@/hooks/use-unsaved-guard'
import { instanceLabel } from '@/lib/instance-label'
import { cn } from '@/lib/utils'
import { useInstances } from '@/api/queries'
import { preferenceSaveError, usePanelPreferencesStore } from '@/stores/panel-preferences'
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

function samePreferences(a: NotificationPreferences, b: NotificationPreferences) {
  return a.level === b.level && a.scope === b.scope && a.playerPresence === b.playerPresence
}

export function NotificationsPanel() {
  const { remote, loading, hydrate, generation } = usePanelPreferencesStore()
  if (!remote) {
    return loading ? (
      <NoticeBanner variant="neutral">正在读取服务端偏好……</NoticeBanner>
    ) : (
      <NoticeBanner variant="error" role="alert">
        <div className="flex flex-wrap items-center justify-between gap-2">
          未能读取站内提醒设置，请检查面板连接。
          <NoticeBannerAction onClick={() => void hydrate()}>重试读取</NoticeBannerAction>
        </div>
      </NoticeBanner>
    )
  }
  return <ReminderForm key={generation} />
}

function ReminderForm() {
  const prefs = useNotificationPreferenceStore((s) => s.prefs)
  const [draft, setDraft] = useState<NotificationPreferences>(prefs)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState('')
  const servers = useInstances()
  const instances = servers.data
  const selected = instances?.find((item) => item.id === draft.scope)
  // 列表暂时不可用或只剩一台，都不能据此扩大现有范围。
  const scopeNeedsReset = !!draft.scope && !!instances && !servers.isError && !selected
  const scope = scopeNeedsReset ? null : draft.scope
  const scopeName = scope ? (selected ? instanceLabel(selected) : scope) : '所有服务器'
  const edited = !samePreferences(draft, prefs)
  const dirty = scopeNeedsReset || edited
  const guard = useUnsavedGuard(edited && !saving)

  // 服务端快照可能来自另一设备；只同步尚未编辑的草稿。
  const previousPrefs = useRef(prefs)
  useEffect(() => {
    const previous = previousPrefs.current
    previousPrefs.current = prefs
    setDraft((current) => (samePreferences(current, previous) ? prefs : current))
  }, [prefs])

  const change = (patch: Partial<NotificationPreferences>) => {
    setDraft((current) => ({ ...current, ...patch }))
    setError('')
    setSaved(false)
  }
  const save = async () => {
    const next = { ...draft, scope }
    setSaving(true)
    setError('')
    try {
      await usePanelPreferencesStore.getState().save({ notificationPreferences: next })
      useNotificationPreferenceStore.getState().replaceAll(next)
      setDraft(next)
      setSaved(true)
    } catch (err) {
      setError(preferenceSaveError(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <fieldset disabled={saving} className="flex min-w-0 flex-col gap-4 border-0 p-0">
        <p className="text-mcs-sm text-mcs-text-muted">
          选择哪些后台事件需要提醒。关闭提醒不会删除记录。收件箱保留最近 30 天的通知记录。
        </p>
        <Card className="flex flex-col gap-3">
          <CardTitle>后台提醒</CardTitle>
          <p className="text-mcs-xs text-mcs-text-muted">
            保存到当前面板，对所有设备的新通知生效，不影响外部推送。
          </p>
          <RadioGroup
            aria-label="后台提醒"
            value={draft.level}
            onValueChange={(value) => change({ level: value as NotificationLevel })}
            className="gap-2"
          >
            {LEVELS.map((level) => (
              <div
                key={level.value}
                className={cn(
                  'flex items-start gap-3 rounded-mcs-sm border p-3 transition-colors',
                  draft.level === level.value
                    ? TONE_SELECTED_SURFACE_CLASSES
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
                  <span className="text-mcs-sm font-medium text-mcs-text-default">
                    {level.label}
                  </span>
                  <span className="text-mcs-xs font-normal text-mcs-text-muted">
                    {level.description}
                  </span>
                </Label>
              </div>
            ))}
          </RadioGroup>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-mcs-border-muted pt-3">
            <button
              type="button"
              className="flex min-h-9 items-center gap-2 text-mcs-sm font-medium text-mcs-text-default"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen(!advancedOpen)}
            >
              <ChevronDown
                className={cn('size-4 transition-transform', advancedOpen && 'rotate-180')}
                aria-hidden
              />
              高级提醒设置
            </button>
            <span className="text-mcs-xs text-mcs-text-muted wrap-anywhere">
              范围：{scopeName} · 玩家上下线：
              {draft.level !== 'record-only' && draft.playerPresence === 'toast'
                ? '弹窗提醒'
                : '仅记录'}
            </span>
          </div>
          {servers.isError && (
            <NoticeBanner variant="warning">
              服务器列表读取失败，保存时保留所选范围。{' '}
              <NoticeBannerAction
                onClick={() => void servers.refetch()}
                disabled={servers.isFetching}
              >
                重试读取列表
              </NoticeBannerAction>
            </NoticeBanner>
          )}
          {scopeNeedsReset && (
            <NoticeBanner variant="warning">
              原先选定的服务器已不存在，保存后将按「所有服务器」处理。可在高级提醒设置中另选服务器。
            </NoticeBanner>
          )}
          {advancedOpen && (
            <div className="flex flex-col gap-4">
              {!!instances?.length && (instances.length > 1 || !!draft.scope || !!prefs.scope) && (
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="notification-scope">提醒服务器</Label>
                  <Select
                    disabled={servers.isError || saving}
                    value={scope ?? ALL_SERVERS}
                    onValueChange={(value) =>
                      change({ scope: value === ALL_SERVERS ? null : value })
                    }
                  >
                    <SelectTrigger id="notification-scope" className="w-full max-w-sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="max-w-(--radix-select-content-available-width)">
                      <SelectItem value={ALL_SERVERS}>所有服务器</SelectItem>
                      {instances.map((item) => (
                        <SelectItem key={item.id} value={item.id} className="wrap-anywhere">
                          {instanceLabel(item)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <p className="text-mcs-xs text-mcs-text-muted">
                    整机内存、磁盘等主机告警不受服务器范围限制，仍按提醒级别判断。
                  </p>
                </div>
              )}
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="notification-player-presence">玩家上下线</Label>
                <Select
                  disabled={saving}
                  value={draft.playerPresence}
                  onValueChange={(value) =>
                    change({ playerPresence: value as NotificationPreferences['playerPresence'] })
                  }
                >
                  <SelectTrigger id="notification-player-presence" className="w-full max-w-sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="record">仅记录</SelectItem>
                    <SelectItem value="toast">弹窗提醒</SelectItem>
                  </SelectContent>
                </Select>
                <p className="text-mcs-xs text-mcs-text-muted">
                  {draft.level === 'record-only' &&
                    '后台提醒设为「仅记录」时，玩家上下线也不会弹窗。'}
                  聊天与其他玩家动态始终仅记录。
                </p>
              </div>
            </div>
          )}
        </Card>
        {error && (
          <NoticeBanner variant="error" role="alert">
            {error}
          </NoticeBanner>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={() => void save()} disabled={!dirty || saving}>
            <BellRing aria-hidden />
            {saving ? '正在保存……' : '保存提醒设置'}
          </Button>
          {edited && !saving && (
            <Button variant="ghost" onClick={() => change(prefs)}>
              放弃更改
            </Button>
          )}
          <span role="status" className="text-mcs-xs text-mcs-text-muted">
            {saving ? '' : dirty ? '尚未保存' : saved ? '站内提醒设置已保存。' : ''}
          </span>
        </div>
      </fieldset>
      <ConfirmDialog
        open={guard.isBlocked}
        onOpenChange={(open) => !open && guard.cancel()}
        title="提醒设置尚未保存"
        description="离开会丢失本次修改，已保存的提醒设置仍然有效。"
        confirmText="放弃并离开"
        cancelText="继续编辑"
        danger
        onConfirm={guard.proceed}
      />
    </>
  )
}
