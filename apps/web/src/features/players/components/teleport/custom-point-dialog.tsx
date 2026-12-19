import { useState } from 'react'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/mcs/confirm-dialog'
import { NoticeBanner, NoticeBannerAction } from '@/components/mcs/notice-banner'
import { Label } from '@/components/ui/label'
import { Input } from '@/components/ui/input'
import { usePanelPreferencesStore } from '@/stores/panel-preferences'
import type { CustomPointDraft } from '../../use-quick-teleports'
import { CoordField } from './coord-field'

export function QuickPointLoadNotice() {
  const loading = usePanelPreferencesStore((s) => s.loading)
  if (loading) return <NoticeBanner variant="neutral">正在读取快捷传送点…</NoticeBanner>
  return (
    <NoticeBanner variant="warning" role="alert">
      快捷传送点尚未加载，请先读取面板中的传送点。{' '}
      <NoticeBannerAction onClick={() => void usePanelPreferencesStore.getState().hydrate()}>
        重新加载
      </NoticeBannerAction>
    </NoticeBanner>
  )
}

export function CustomPointDialog({
  onAdd,
  onClose,
}: {
  onAdd: (draft: CustomPointDraft) => Promise<string | null>
  onClose: () => void
}) {
  const [draft, setDraft] = useState({ name: '', x: '0', y: '64', z: '0' })
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const loaded = usePanelPreferencesStore((s) => s.remote !== null)
  const generation = usePanelPreferencesStore((s) => s.generation)
  const [openedFor] = useState(generation)
  const stale = generation !== openedFor
  const handleConfirm = async () => {
    if (saving || !loaded || stale) return
    setSaving(true)
    setError('')
    const message = await onAdd(draft)
    if (message) {
      setError(message)
      setSaving(false)
      return
    }
    onClose()
    toast.success(`已添加快捷传送点「${draft.name.trim()}」`)
  }

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      title="添加快捷传送点"
      description="保存到面板后，换台设备也能用。添加不会传送玩家。"
      confirmText="添加"
      loading={saving}
      confirmDisabled={!loaded || stale}
      onConfirm={() => void handleConfirm()}
    >
      <fieldset disabled={saving} className="flex min-w-0 flex-col gap-2.5">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="quick-point-name">名称</Label>
          <Input
            id="quick-point-name"
            value={draft.name}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            placeholder="如：基地、刷怪塔"
            maxLength={24}
          />
        </div>
        <div className="grid grid-cols-3 gap-2">
          {(['x', 'y', 'z'] as const).map((axis) => (
            <CoordField
              key={axis}
              label={axis.toUpperCase()}
              value={draft[axis]}
              onChange={(value) => setDraft({ ...draft, [axis]: value })}
            />
          ))}
        </div>
      </fieldset>
      {!loaded ? (
        <QuickPointLoadNotice />
      ) : stale ? (
        <NoticeBanner variant="warning" role="alert">
          面板已切换，请取消后在当前面板重新添加。
        </NoticeBanner>
      ) : (
        error && (
          <NoticeBanner variant="error" role="alert">
            {error}
          </NoticeBanner>
        )
      )}
    </ConfirmDialog>
  )
}
