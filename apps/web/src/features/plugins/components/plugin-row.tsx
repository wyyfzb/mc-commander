/**
 * PluginRow —— 插件列表单行卡片
 * 复选框 + 元数据主列 + 状态/操作列；行点击打开详情
 */
import { Package, Power, PowerOff, Trash2 } from 'lucide-react'
import type { MarketKind, PluginInfo, PluginUpdateStatus } from '@/api/types'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { StatusPill } from '@/components/mcs/status-pill'
import { formatFileSize, formatModifiedAt } from '@/lib/mc-files'
import { TARGET_TEXT } from '../market-config'

interface PluginRowProps {
  plugin: PluginInfo
  /** 装载目标：模组没有文件层启停，行内不出现启停按钮与启停状态 */
  kind?: MarketKind
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  toggling: boolean
  deleting: boolean
  onToggle: (plugin: PluginInfo, enabled: boolean) => Promise<void>
  onDelete: () => void
  onOpenDetail: () => void
  /** 更新检测结果（未检测/未收录为 undefined；hasNewer=true 展示「可更新」徽章） */
  updateInfo?: PluginUpdateStatus
  /** 点击「更新」：打开市场并预填搜索 */
  onUpdate: (plugin: PluginInfo) => void
}

export function PluginRow({
  plugin,
  kind = 'plugin',
  checked,
  onCheckedChange,
  toggling,
  deleting,
  onToggle,
  onDelete,
  onOpenDetail,
  updateInfo,
  onUpdate,
}: PluginRowProps) {
  const supportsToggle = kind === 'plugin'
  const noun = TARGET_TEXT[kind].noun
  const displayName = plugin.meta?.name ?? plugin.name
  const version = plugin.meta?.version
  const apiVersion = plugin.meta?.apiVersion
  const authors = plugin.meta?.authors ?? []
  const depend = plugin.meta?.depend ?? []

  return (
    <li
      className="grid cursor-pointer grid-cols-[auto_auto_minmax(0,1fr)] items-start gap-2 p-3 transition-colors hover:bg-mcs-state-hover @md:grid-cols-[auto_auto_minmax(0,1fr)_auto] @md:gap-3 @md:p-4"
      onClick={onOpenDetail}
      onKeyDown={(e) => {
        // 只处理落在行本身的键：行若不判落点，会抢走「可更新」徽章的空格（跳市场失败反开详情）
        if (e.target !== e.currentTarget) return
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onOpenDetail()
        }
      }}
      role="button"
      tabIndex={0}
      aria-label={`查看${noun} ${displayName} 详情`}
    >
      {/* 复选框（阻止行点击）：容器与图标块同顶同高（mt-0.5 + h-9），
          16px 的框在其中垂直居中 → 与 36px 图标块中线一致 */}
      <div
        className="mt-0.5 flex h-9 shrink-0 items-center"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
        role="presentation"
      >
        <Checkbox
          checked={checked}
          onCheckedChange={(c) => onCheckedChange(c === true)}
          aria-label={`选择 ${displayName}`}
        />
      </div>

      <div className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-mcs-md border border-mcs-border-muted bg-mcs-bg-default">
        <Package className="size-4 text-mcs-text-muted" aria-hidden />
      </div>

      {/* 主列：名称 + 元数据 */}
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className="truncate text-mcs-sm font-medium text-mcs-text-default"
            title={displayName}
          >
            {displayName}
          </span>
          {version && <StatusPill tone="muted">v{version}</StatusPill>}
          {apiVersion && <StatusPill tone="info">API {apiVersion}</StatusPill>}
          {supportsToggle && (
            <StatusPill tone={plugin.enabled ? 'success' : 'muted'}>
              {plugin.enabled ? '已启用' : '已禁用'}
            </StatusPill>
          )}
          {updateInfo?.hasNewer && (
            <button
              type="button"
              data-testid="update-badge"
              className="rounded-full bg-mcs-accent-bg-subtle px-2 py-0.5 text-mcs-2xs font-medium text-mcs-accent-fg transition-colors duration-mcs-fast hover:bg-mcs-state-hover"
              onClick={(e) => {
                e.stopPropagation()
                onUpdate(plugin)
              }}
              title={`Modrinth 最新版 ${updateInfo.latestVersion ?? ''}，点击前往市场更新`}
            >
              可更新 → {updateInfo.latestVersion}
            </button>
          )}
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-mcs-xs text-mcs-text-muted">
          <span className="truncate font-mono" title={plugin.file}>
            {plugin.file}
          </span>
          <span>{formatFileSize(plugin.sizeBytes)}</span>
          <span>{formatModifiedAt(new Date(plugin.mtimeMs).toISOString())} 修改</span>
          {authors.length > 0 && <span className="truncate">作者 {authors.join(', ')}</span>}
        </div>
        {depend.length > 0 && (
          <div className="mt-1 wrap-anywhere text-mcs-xs text-mcs-text-muted">
            依赖：{depend.join('、')}
            <span className="ml-1 opacity-70">（不做自动解析，缺失时插件可能无法加载）</span>
          </div>
        )}
      </div>

      {/* 操作列：启停 + 删除（阻止行点击冒泡） */}
      <div
        className="col-span-full flex items-center justify-end gap-2 @md:col-span-1"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
        role="presentation"
      >
        {supportsToggle &&
          (plugin.enabled ? (
            <Button
              variant="outline"
              size="sm"
              disabled={toggling}
              onClick={() => void onToggle(plugin, false)}
              aria-label={`禁用 ${displayName}`}
              title="禁用（重启服务器后生效）"
            >
              <PowerOff className="size-3.5" aria-hidden />
              禁用
            </Button>
          ) : (
            <Button
              variant="outline"
              size="sm"
              disabled={toggling}
              onClick={() => void onToggle(plugin, true)}
              aria-label={`启用 ${displayName}`}
              title="启用（重启服务器后生效）"
            >
              <Power className="size-3.5" aria-hidden />
              启用
            </Button>
          ))}
        <Button
          variant="ghost"
          size="sm"
          disabled={deleting}
          onClick={onDelete}
          aria-label={`删除 ${displayName}`}
          className="text-mcs-error-fg hover:text-mcs-error-fg"
        >
          <Trash2 className="size-3.5" aria-hidden />
        </Button>
      </div>
    </li>
  )
}
