import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Package } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet'
import { ConfirmDialog } from '@/components/mcs/confirm-dialog'
import { getFriendlyErrorText } from '@/api/errors'
import type { Player } from '@/api/types'
import { useContainerWidth } from '@/hooks/use-container-width'
import { instanceLabel } from '@/lib/instance-label'
import { MINECRAFT_ITEMS } from '@/lib/mc-items'
import { DEFAULT_KIT_ICON, kitsFromPreferences, saveKits, type KitPreset } from '@/lib/mc-kits'
import { runBatchForTargets, type BatchTarget } from '@/lib/mc-batch'
import {
  buildGivePlan,
  itemAvailabilityError,
  type GiveLine,
  type GivePlan,
  type GiveReceipt,
} from '@/lib/mc-give'
import { pushRecentItemId, readRecentItemIds } from '@/lib/mc-give-recents'
import { preferenceSaveError, usePanelPreferencesStore } from '@/stores/panel-preferences'
import { useServerStore } from '@/stores/server'
import { useGiveDraftStore } from '../give-draft'
import { isPlayerActionUnconfirmed, type PlayerActionRequest } from '../mutations'
import { playerSelectionKey } from '../store'
import { GiveCatalog } from './give-item-catalog'
import { GiveReview, GiveTicket } from './give-item-ticket'
import { KitEditorDialog, KitManagerDialog } from './give-item-kit-editor'

export interface GiveItemPanelProps {
  instanceId: string
  instanceName?: string
  player: Player | null
  batchTargets: Player[]
  isBatchMode: boolean
  mcVersion: string
  isRconConnected: boolean
  commandWriteDisabledReason?: string
  onAction: (req: PlayerActionRequest) => Promise<void>
  onDone?: () => void
}

// 清单 352px，目录至少留出四列物品、内距与滚动条。
const TWO_COLUMN_MIN_WIDTH = 760

export function GiveItemPanel(props: GiveItemPanelProps) {
  const { isBatchMode, player, batchTargets, instanceId } = props
  const targets = isBatchMode ? batchTargets : player ? [player] : []
  const scope = JSON.stringify([instanceId, isBatchMode, targets.map(playerSelectionKey).sort()])
  const active = useGiveDraftStore((s) => s.scope)
  useLayoutEffect(() => {
    useGiveDraftStore.getState().activateScope(scope)
  }, [scope])
  // 步进器的未提交输入、抽屉和确认都不能跨玩家复用。
  return active === scope ? <GiveWorkbench key={scope} {...props} targets={targets} /> : null
}

function GiveWorkbench({
  instanceId,
  instanceName,
  targets,
  isBatchMode,
  mcVersion,
  isRconConnected,
  commandWriteDisabledReason,
  onAction,
  onDone,
}: GiveItemPanelProps & { targets: Player[] }) {
  const {
    entries,
    receipts,
    running,
    scope,
    addItem,
    removeItem,
    setCount,
    setEnchants,
    setPotion,
    clear,
  } = useGiveDraftStore()
  const [openPanel, setOpenPanel] = useState<{ id: string; kind: 'ench' | 'potion' } | null>(null)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [review, setReview] = useState<GivePlan | null>(null)
  const [kitManagerOpen, setKitManagerOpen] = useState(false)
  const [editing, setEditing] = useState<{ index: number | null; kit: KitPreset } | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<{ index: number; kit: KitPreset } | null>(null)
  const [savingKit, setSavingKit] = useState(false)
  const savingKitRef = useRef(false)
  const submitRef = useRef<HTMLButtonElement>(null)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const [recentIds, setRecentIds] = useState<string[]>(readRecentItemIds)
  const [rootRef, containerWidth] = useContainerWidth<HTMLDivElement>()
  const twoColumn = containerWidth === null || containerWidth >= TWO_COLUMN_MIN_WIDTH
  const kits = kitsFromPreferences(usePanelPreferencesStore((s) => s.remote))
  const activeInstance = useServerStore((s) => s.instanceId)
  const serverName = useServerStore((s) =>
    s.status?.id === instanceId ? s.status.name : undefined,
  )
  const server = instanceLabel({ id: instanceId, name: instanceName ?? serverName })
  const disabledReason =
    activeInstance !== instanceId
      ? '当前服务器已切换，请重新选择玩家。'
      : (commandWriteDisabledReason ??
        (!isRconConnected
          ? '需要 RCON 连接，请核对服务器设置。'
          : !mcVersion || mcVersion === 'unknown'
            ? '服务器版本未确认，请刷新后重试。'
            : undefined))
  const plan = buildGivePlan({
    instanceId,
    mcVersion,
    batch: isBatchMode,
    entries,
    receipts,
    disabledReason,
    targets: targets.map((target) => ({
      key: playerSelectionKey(target),
      name: target.name,
      isOnline: target.isOnline,
    })),
  })
  const reviewChanged =
    review !== null && (review.fingerprint !== plan.fingerprint || review.entries !== entries)
  const [reviewExpired, setReviewExpired] = useState(false)
  if (reviewChanged) {
    setReview(null)
    setReviewExpired(true)
  }

  const togglePanel = useCallback((id: string, kind: 'ench' | 'potion') => {
    setOpenPanel((current) => (current?.id === id && current.kind === kind ? null : { id, kind }))
  }, [])
  const toggleEnchant = (id: string, enchId: string) => {
    const entry = entries.find((e) => e.item.id === id)
    if (!entry) return
    const enchants = { ...entry.enchants }
    if (enchants[enchId] !== undefined) delete enchants[enchId]
    else enchants[enchId] = 1
    setEnchants(id, enchants)
  }
  const setEnchantLevel = (id: string, enchId: string, level: number) => {
    const entry = entries.find((e) => e.item.id === id)
    if (entry) setEnchants(id, { ...entry.enchants, [enchId]: level })
  }

  const persistKits = async (next: KitPreset[]): Promise<boolean> => {
    if (savingKitRef.current) return false
    savingKitRef.current = true
    setSavingKit(true)
    try {
      await saveKits(next)
      return true
    } catch (error) {
      toast.error(preferenceSaveError(error))
      return false
    } finally {
      savingKitRef.current = false
      setSavingKit(false)
    }
  }

  // 偏好刷新可能使原下标指向另一个礼包，重试前必须核对原目标。
  const targetChanged = (index: number, kit: KitPreset) =>
    JSON.stringify(kits[index]) !== JSON.stringify(kit)
  const saveKit = async (draft: KitPreset) => {
    if (!editing) return
    const { index, kit } = editing
    if (index !== null && targetChanged(index, kit)) {
      toast.warning('礼包已变化，请关闭编辑器并重新核对。')
      return
    }
    const next = [...kits]
    if (index === null) next.push(draft)
    else next[index] = draft
    if (!(await persistKits(next))) return
    toast.success(index === null ? `已添加礼包「${draft.name}」` : `已更新礼包「${draft.name}」`)
    setEditing(null)
  }

  const deleteTargetChanged = !!deleteTarget && targetChanged(deleteTarget.index, deleteTarget.kit)
  const doDeleteKit = async () => {
    if (!deleteTarget || deleteTargetChanged) return
    const { kit, index } = deleteTarget
    if (!(await persistKits(kits.filter((_, i) => i !== index)))) return
    toast.info(`已删除礼包「${kit.name}」`)
    setDeleteTarget(null)
  }

  const applyKit = (kit: KitPreset) => {
    if (running || plan.retry) return
    const missing: string[] = []
    const wrongVersion: string[] = []
    let added = 0
    for (const ki of kit.items) {
      const item = MINECRAFT_ITEMS.find((i) => i.id === ki.id)
      if (!item) {
        missing.push(ki.id)
      } else if (itemAvailabilityError(item, mcVersion)) {
        wrongVersion.push(item.name)
      } else {
        addItem(item, ki.count)
        added++
      }
    }
    const skipped: string[] = []
    if (missing.length)
      skipped.push(`${missing.length} 件物品不在目录中已跳过：${missing.join('、')}`)
    if (wrongVersion.length)
      skipped.push(
        `${wrongVersion.length} 件物品在 MC ${mcVersion} 不存在已跳过：${wrongVersion.join('、')}`,
      )
    if (skipped.length || !added) {
      toast.warning(
        `${added ? '已部分添加' : '未添加'}「${kit.name}」：${skipped.join('；') || '礼包为空'}`,
      )
    } else toast.success(`已添加「${kit.name}」到发放清单`)
  }

  const runGive = async (snapshot: GivePlan) => {
    const store = useGiveDraftStore.getState()
    if (
      !snapshot.lines.length ||
      snapshot.fingerprint !== plan.fingerprint ||
      useServerStore.getState().instanceId !== instanceId ||
      !store.start(scope, snapshot.entries)
    )
      return
    setReview(null)
    setOpenPanel(null)
    const results = new Map(snapshot.receipts.map((receipt) => [receipt.key, receipt]))
    const attempted: GiveReceipt[] = []
    const byTarget = new Map<BatchTarget, GiveLine[]>()
    for (const line of snapshot.lines) {
      const lines = byTarget.get(line.target) ?? []
      lines.push(line)
      byTarget.set(line.target, lines)
    }
    await runBatchForTargets({
      targets: snapshot.recipients,
      requireOnline: true,
      execute: async (target) => {
        for (const line of byTarget.get(target) ?? []) {
          let receipt: GiveReceipt
          try {
            if (useServerStore.getState().instanceId !== instanceId)
              throw new Error('服务器已切换，未发出命令')
            await onAction({ kind: 'command', command: line.command })
            receipt = { ...line, status: 'success' }
          } catch (error) {
            receipt = {
              ...line,
              status: isPlayerActionUnconfirmed(error) ? 'unconfirmed' : 'failed',
              error: getFriendlyErrorText(error),
            }
          }
          results.set(line.key, receipt)
          attempted.push(receipt)
        }
      },
    })
    const current = useGiveDraftStore.getState()
    const visible =
      mountedRef.current &&
      current.scope === scope &&
      current.entries === snapshot.entries &&
      useServerStore.getState().instanceId === instanceId
    const all = [...results.values()]
    store.finish(scope, snapshot.entries, all)
    const success = attempted.filter((r) => r.status === 'success')
    let next = readRecentItemIds()
    for (const id of new Set(success.map((r) => r.entry.item.id))) next = pushRecentItemId(id, next)
    if (!visible) return
    setRecentIds(next)
    if (all.every((r) => r.status === 'success')) {
      const skipped = snapshot.offline.length ? `，跳过离线 ${snapshot.offline.length} 人` : ''
      toast.success(`发放命令已收到 ${success.length} 条回执${skipped}`)
      setDrawerOpen(false)
    } else {
      toast.warning('发放有未完成项，请在清单核对回执。')
    }
    onDone?.()
  }

  const ticket = (
    <GiveTicket
      expired={reviewExpired}
      plan={plan}
      running={running}
      submitRef={submitRef}
      openPanelId={openPanel?.id ?? null}
      openPanelKind={openPanel?.kind ?? null}
      onTogglePanel={togglePanel}
      onSetCount={setCount}
      onToggleEnchant={toggleEnchant}
      onSetEnchantLevel={setEnchantLevel}
      onSetPotion={setPotion}
      onRemove={removeItem}
      onClear={() => {
        clear()
        setOpenPanel(null)
      }}
      onGive={() => {
        if (!plan.lines.length || running) return
        setReviewExpired(false)
        if (isBatchMode) setReview(plan)
        else void runGive(plan)
      }}
      onCloseDrawer={twoColumn ? undefined : () => setDrawerOpen(false)}
    />
  )

  return (
    <div
      ref={rootRef}
      role="region"
      aria-label="物品工作台"
      className="@container flex min-h-0 flex-1 flex-col"
    >
      <div
        className="grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)]"
        style={{ gridTemplateColumns: twoColumn ? 'minmax(0, 1fr) 352px' : 'minmax(0, 1fr)' }}
      >
        <GiveCatalog
          mcVersion={mcVersion}
          kits={kits}
          recentIds={recentIds}
          locked={running || plan.retry}
          onManageKits={() => setKitManagerOpen(true)}
          onApplyKit={applyKit}
        />
        {twoColumn && ticket}
      </div>
      {!twoColumn && (
        <Sheet open={drawerOpen} onOpenChange={setDrawerOpen}>
          <div className="flex shrink-0 items-center gap-2 border-t border-mcs-border-muted bg-mcs-bg-muted px-3 py-2">
            <div
              className="min-w-0 flex-1 text-mcs-xs text-mcs-text-muted [overflow-wrap:anywhere]"
              aria-live="polite"
            >
              <p className="font-medium text-mcs-text-default">
                {plan.scope}
                {plan.batch && ` · 跳过 ${plan.offline.length + plan.skipped.length} 人`}
              </p>
              <p>{running ? '执行中…' : (plan.blocked ?? plan.summary)}</p>
            </div>
            <SheetTrigger asChild>
              <Button size="sm">
                <Package aria-hidden />
                查看清单
              </Button>
            </SheetTrigger>
          </div>
          <SheetContent
            side="bottom"
            showCloseButton={false}
            className="max-h-[90dvh] gap-0 overflow-hidden rounded-t-mcs-lg p-0 data-[side=bottom]:h-[min(42rem,90dvh)]"
          >
            <SheetTitle className="sr-only">发放清单</SheetTitle>
            <SheetDescription className="sr-only">核对发放对象、物品数量和命令</SheetDescription>
            {ticket}
          </SheetContent>
        </Sheet>
      )}
      {kitManagerOpen && (
        <KitManagerDialog
          kits={kits}
          onApply={(kit) => {
            applyKit(kit)
            setKitManagerOpen(false)
          }}
          onEdit={(index, kit) => setEditing({ index, kit })}
          onDelete={(index) => {
            const kit = kits[index]
            if (kit) setDeleteTarget({ index, kit })
          }}
          onNew={() =>
            setEditing({
              index: null,
              kit: { name: '', icon: DEFAULT_KIT_ICON, desc: '', items: [] },
            })
          }
          onClose={() => setKitManagerOpen(false)}
        />
      )}
      {editing !== null && (
        <KitEditorDialog
          initial={editing.kit}
          isNew={editing.index === null}
          onSave={(draft) => void saveKit(draft)}
          onClose={() => setEditing(null)}
        />
      )}
      <ConfirmDialog
        open={review !== null && !reviewChanged}
        onOpenChange={(open) => {
          if (!open) setReview(null)
        }}
        onCloseAutoFocus={(event) => {
          if (submitRef.current && !submitRef.current.disabled) {
            event.preventDefault()
            submitRef.current.focus()
          }
        }}
        title="确认批量给予"
        description={`${server} · MC ${review?.mcVersion ?? mcVersion}`}
        confirmText="确认给予"
        warning="逐条发送命令，无法撤销。"
        confirmDisabled={reviewChanged || !plan.lines.length || running}
        onConfirm={() => {
          if (review && !reviewChanged) void runGive(review)
        }}
      >
        {review && <GiveReview plan={review} />}
      </ConfirmDialog>
      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !savingKit) setDeleteTarget(null)
        }}
        title="删除礼包"
        description={
          deleteTarget ? `确定要删除「${deleteTarget.kit.name}」吗？此操作不可撤销。` : ''
        }
        confirmText="删除"
        danger
        loading={savingKit}
        confirmDisabled={deleteTargetChanged}
        warning={deleteTargetChanged ? '礼包已变化，请取消后重新核对。' : undefined}
        onConfirm={() => void doDeleteKit()}
      />
    </div>
  )
}
