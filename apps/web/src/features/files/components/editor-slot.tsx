/**
 * EditorSlot —— Monaco 编辑器窗格容器
 * - desktop：桌面端内联 section（w-[45%]，path 空串兜底未选中态）
 * - fullscreen：移动端全屏覆盖层（fixed inset-0，仅选中文件时由父组件条件渲染）
 * - isLoading 差异：desktop 附加 selectedPath!==null 条件（未选中不显示加载骨架），
 *   fullscreen 只在选中时渲染故直接透传
 * - encoding/loadError 由 contentQuery 派生
 */
import { getFriendlyErrorText } from '@/api/errors'
import { NoticeBanner } from '@/components/mcs/notice-banner'
import { Card } from '@/components/mcs/card'
import type { ResolvedTheme } from '@/stores/ui'
import { MonacoEditorPane } from './monaco-editor-pane'
import { useFileContent } from '../queries'

interface EditorSlotProps {
  variant: 'desktop' | 'fullscreen'
  /** 当前选中文件路径（desktop 未选中时渲染空态） */
  selectedPath: string | null
  /** 内容查询结果（派生 encoding/isLoading/loadError） */
  contentQuery: ReturnType<typeof useFileContent>
  /** 编辑器草稿（组件 state，与 query 缓存隔离） */
  draft: string
  /** 编辑器主题（跟随全局 UI 主题） */
  theme: ResolvedTheme
  isSaving: boolean
  saveError: Error | null
  dirty: boolean
  onChange: (v: string) => void
  onSave: () => void
  onRestore: () => void
  onClose: () => void
  onRetry: () => void
}

export function EditorSlot({
  variant,
  selectedPath,
  contentQuery,
  draft,
  theme,
  isSaving,
  saveError,
  dirty,
  onChange,
  onSave,
  onRestore,
  onClose,
  onRetry,
}: EditorSlotProps) {
  const loadError =
    contentQuery.isError && !contentQuery.data
      ? `文件加载失败：${getFriendlyErrorText(contentQuery.error)}`
      : null
  const editor = (
    <>
      {saveError && selectedPath && (
        <NoticeBanner variant="error" role="alert">
          保存失败：{getFriendlyErrorText(saveError)}。草稿已保留，请重试保存。
        </NoticeBanner>
      )}
      {contentQuery.isError && contentQuery.data && (
        <NoticeBanner variant="warning">
          文件更新失败，显示上次读取的内容。
          <button type="button" className="underline" onClick={onRetry}>
            重试读取
          </button>
        </NoticeBanner>
      )}
      <MonacoEditorPane
        path={selectedPath ?? ''}
        content={draft}
        encoding={contentQuery.data?.encoding ?? 'utf-8'}
        theme={theme}
        isLoading={
          variant === 'desktop'
            ? contentQuery.isLoading && selectedPath !== null
            : contentQuery.isLoading
        }
        loadError={loadError}
        isSaving={isSaving}
        dirty={dirty}
        onChange={onChange}
        onSave={onSave}
        onRestore={onRestore}
        onClose={onClose}
        onRetry={onRetry}
      />
    </>
  )
  if (variant === 'desktop') {
    return (
      <Card size="flush" className="flex h-full min-h-0 w-[45%] shrink-0 flex-col">
        {editor}
      </Card>
    )
  }
  return (
    <div className="fixed inset-0 z-(--mcs-z-overlay) flex flex-col bg-mcs-bg-muted">{editor}</div>
  )
}
