import { useState } from 'react'
import { Pencil, Plus, Send, X } from 'lucide-react'
import { toast } from 'sonner'
import { Textarea } from '@/components/ui/textarea'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import type { AnnouncementPreset } from '@mc-commander/schemas'
import { NoticeBanner, NoticeBannerAction } from '@/components/mcs/notice-banner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useSendCommand } from '@/hooks/use-send-command'
import { useServerStore } from '@/stores/server'
import { ConfirmDialog } from '@/components/mcs/confirm-dialog'
import { Card, CardHeader, CardTitle } from '@/components/mcs/card'
import { primaryModifierLabel } from '@/lib/platform'
import { instanceLabel } from '@/lib/instance-label'
import {
  preferenceSaveError,
  usePanelPreferencesStore,
  writePreference,
} from '@/stores/panel-preferences'

/**
 * 公告发送卡
 * - say 全服广播：预设胶囊填充 → 发送 → 命令回显终端
 * - 多行文本域：Enter 换行，Ctrl/⌘+Enter 发送；多行公告用 tellraw（JSON 文本组件）
 * - 广播影响全体在线玩家：发送前 ConfirmDialog 二次确认（Tasteful Friction）
 * - 预设（名称+文案）存面板偏好：换设备/换浏览器后仍是同一份（与命令快捷指令同模式）
 */

type PresetAction =
  | { kind: 'add' }
  | { kind: 'edit' | 'delete'; index: number; original: AnnouncementPreset }

const DEFAULT_PRESETS: AnnouncementPreset[] = [
  { name: '重启预告', content: '服务器将在 5 分钟后重启，请及时停靠' },
  { name: '维护结束', content: '维护结束，祝游玩愉快！' },
]

function PresetLoadNotice() {
  const loading = usePanelPreferencesStore((s) => s.loading)
  if (loading) return <NoticeBanner variant="neutral">正在读取公告预设…</NoticeBanner>
  return (
    <NoticeBanner variant="warning" role="alert">
      公告预设尚未加载，请先读取面板中的预设。{' '}
      <NoticeBannerAction onClick={() => void usePanelPreferencesStore.getState().hydrate()}>
        重新加载
      </NoticeBannerAction>
    </NoticeBanner>
  )
}

function PresetDialog({
  action,
  presets,
  onClose,
}: {
  action: PresetAction
  presets: AnnouncementPreset[]
  onClose: () => void
}) {
  const original = action.kind === 'add' ? null : action.original
  const [name, setName] = useState(original?.name ?? '')
  const [content, setContent] = useState(original?.content ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const loaded = usePanelPreferencesStore((s) => s.remote !== null)
  const generation = usePanelPreferencesStore((s) => s.generation)
  const [openedFor] = useState(generation)
  const deleting = action.kind === 'delete'
  const current = action.kind === 'add' ? null : presets[action.index]
  const stale =
    generation !== openedFor ||
    (original && (original.name !== current?.name || original.content !== current?.content))
  const save = async () => {
    if (saving || !loaded || stale) return
    const draft = { name: name.trim(), content: content.trim() }
    const next = [...presets]
    if (action.kind === 'add') next.push(draft)
    else if (action.kind === 'edit') next[action.index] = draft
    else next.splice(action.index, 1)
    setSaving(true)
    setError('')
    try {
      await writePreference('announcementPresets', next)
      onClose()
      toast.success(deleting ? `已删除预设「${name}」` : `已保存预设「${draft.name}」`)
    } catch (err) {
      setError(preferenceSaveError(err))
      setSaving(false)
    }
  }

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      title={deleting ? '删除预设' : original ? '编辑预设' : '添加预设'}
      description={
        deleting
          ? `确定从面板删除预设「${name}」？`
          : '保存不会发送公告。点选预设可将文案填入公告框。'
      }
      confirmText={deleting ? '删除' : '保存'}
      danger={deleting}
      loading={saving}
      confirmDisabled={!loaded || !!stale || !name.trim() || !content.trim()}
      onConfirm={() => void save()}
    >
      {deleting ? (
        <p className="max-h-40 overflow-y-auto text-mcs-sm wrap-anywhere whitespace-pre-wrap">
          {content}
        </p>
      ) : (
        <fieldset disabled={saving} className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="preset-name">预设名</Label>
            <Input
              id="preset-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="如：重启预告"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="preset-content">公告文案</Label>
            <Textarea
              id="preset-content"
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="公告内容…（支持多行）"
              className="min-h-16"
            />
          </div>
        </fieldset>
      )}
      {!loaded ? (
        <PresetLoadNotice />
      ) : stale ? (
        <NoticeBanner variant="warning" role="alert">
          面板或目标预设已变更，请取消后重新选择预设。
        </NoticeBanner>
      ) : (
        error && (
          <NoticeBanner variant="error" role="alert">
            {deleting ? '删除' : '保存'}预设失败：{error}
          </NoticeBanner>
        )
      )}
    </ConfirmDialog>
  )
}

export function AnnouncementCard() {
  const [text, setText] = useState('')
  const [confirmOpen, setConfirmOpen] = useState(false)
  const { send, isRunning, sending } = useSendCommand()
  const status = useServerStore((s) => (s.status?.id === s.instanceId ? s.status : null))
  const canSend = isRunning && !sending
  const remote = usePanelPreferencesStore((s) => s.remote)
  const presets = remote?.announcementPresets ?? DEFAULT_PRESETS
  const [action, setAction] = useState<PresetAction | null>(null)

  const requestSend = () => {
    if (!canSend || !text.trim()) return
    setConfirmOpen(true)
  }

  const confirmSend = () => {
    const t = text.trim()
    if (!canSend || !t) return
    // 多行公告用 tellraw（JSON 文本组件支持 \n），单行保持 say
    const cmd = t.includes('\n') ? `tellraw @a ${JSON.stringify({ text: t })}` : `say ${t}`
    if (send(cmd)) setText('')
    setConfirmOpen(false)
  }

  return (
    <Card className="flex shrink-0 flex-col gap-2.5">
      <CardHeader className="gap-2">
        <CardTitle>公告发送</CardTitle>
        <Button
          variant="secondary"
          size="sm"
          onClick={requestSend}
          disabled={!canSend || !text.trim()}
          aria-label="发送公告"
          className="ml-auto"
        >
          <Send className="size-3.5" aria-hidden />
          发送
        </Button>
      </CardHeader>

      <Textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          // 文本域：Enter 换行（多行公告），Ctrl/Cmd+Enter 发送（同样经二次确认）
          if (!e.nativeEvent.isComposing && (e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault()
            requestSend()
          }
        }}
        placeholder={`输入公告，${primaryModifierLabel()}+Enter 发送`}
        disabled={!canSend}
        aria-label="公告内容"
        className="min-h-16 w-full"
      />

      {/* 预设胶囊行：点击名称填充文案；tooltip 预览全文；铅笔编辑 / X 移除 */}
      <div className="flex flex-wrap items-center gap-2">
        {presets.map((preset, index) => (
          <span
            key={`${preset.name}-${index}`}
            className="inline-flex max-w-full items-center gap-0.5 rounded-mcs-sm border border-mcs-border-muted bg-mcs-bg-secondary px-1 text-mcs-xs text-mcs-text-muted"
          >
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  className="h-7 max-w-40 cursor-pointer truncate rounded-mcs-xs px-1 hover:bg-mcs-state-hover hover:text-mcs-text-default"
                  onClick={() => setText(preset.content)}
                >
                  {preset.name}
                </button>
              </TooltipTrigger>
              <TooltipContent side="top" className="max-w-60 whitespace-pre-wrap">
                {preset.content}
              </TooltipContent>
            </Tooltip>
            <button
              type="button"
              aria-label={`编辑预设 ${preset.name}`}
              className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-mcs-xs hover:bg-mcs-state-hover hover:text-mcs-text-default"
              onClick={() => setAction({ kind: 'edit', index, original: preset })}
            >
              <Pencil className="size-3" aria-hidden />
            </button>
            <button
              type="button"
              aria-label={`删除预设 ${preset.name}`}
              className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-mcs-xs hover:bg-mcs-state-hover hover:text-mcs-error-fg"
              onClick={() => setAction({ kind: 'delete', index, original: preset })}
            >
              <X className="size-3" aria-hidden />
            </button>
          </span>
        ))}
        <button
          type="button"
          aria-label="添加预设"
          className="inline-flex size-7 cursor-pointer items-center justify-center rounded-mcs-sm border border-dashed border-mcs-border-default text-mcs-text-muted hover:bg-mcs-state-hover hover:text-mcs-text-default"
          title="添加预设"
          onClick={() => setAction({ kind: 'add' })}
        >
          <Plus className="size-4" aria-hidden />
        </button>
      </div>

      {!remote && !action && <PresetLoadNotice />}
      {action && <PresetDialog action={action} presets={presets} onClose={() => setAction(null)} />}

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="发送全服公告"
        description={`将向「${status ? instanceLabel(status) : '当前服务器'}」的全体在线玩家广播，确认发送？`}
        confirmText="发送"
        loading={sending}
        confirmDisabled={!canSend}
        onConfirm={confirmSend}
      >
        <p className="max-h-40 overflow-y-auto rounded-mcs-sm border border-mcs-border-muted bg-mcs-bg-inset p-2 text-mcs-xs text-mcs-text-muted whitespace-pre-wrap">
          {text.trim()}
        </p>
      </ConfirmDialog>
    </Card>
  )
}
