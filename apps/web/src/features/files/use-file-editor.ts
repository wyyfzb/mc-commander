import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { isBinaryFileName } from '@/lib/mc-files'
import { useSnapshotSave } from '@/hooks/use-snapshot-save'
import type { useFileContent, useSaveFile } from './queries'

interface UseFileEditorOptions {
  selectedPath: string | null
  setSelectedPath: (path: string | null) => void
  contentQuery: ReturnType<typeof useFileContent>
  saveMutation: ReturnType<typeof useSaveFile>
}

export function useFileEditor({
  selectedPath,
  setSelectedPath,
  contentQuery,
  saveMutation,
}: UseFileEditorOptions) {
  const source = contentQuery.data?.path === selectedPath ? contentQuery.data : undefined
  const [document, setDocument] = useState({
    path: selectedPath,
    source,
    baseline: source?.content,
    draft: source?.content ?? '',
    session: Symbol(),
    revision: 0,
  })
  const { draft, baseline, session } = document
  const dirty = baseline !== undefined && draft !== baseline
  if (document.path !== selectedPath) {
    setDocument({
      path: selectedPath,
      source,
      baseline: source?.content,
      draft: source?.content ?? '',
      session: Symbol(),
      revision: 0,
    })
  } else if (document.source !== source && source) {
    // 后台回读可以刷新基线，不能覆盖保存过程中继续输入的内容。
    setDocument({
      ...document,
      source,
      baseline: source.content,
      draft: dirty ? draft : source.content,
      revision: dirty || draft === source.content ? document.revision : document.revision + 1,
    })
  }
  const [savingFor, setSavingFor] = useState<symbol | null>(null)
  const request = useSnapshotSave<{ path: string; content: string }>({
    onSave: async (snapshot) => {
      await saveMutation.mutateAsync(snapshot)
    },
    onSaved: (snapshot) => {
      setDocument((current) =>
        current.session === session ? { ...current, baseline: snapshot.content } : current,
      )
      toast.success(
        snapshot.path.endsWith('server.properties')
          ? '文件已保存，部分属性需重启服务器后生效'
          : '文件已保存',
      )
    },
  })
  const fileSave = {
    isSaving: savingFor === session && request.isSaving,
    error: savingFor === session ? request.error : null,
  }
  const save = useCallback(() => {
    if (!selectedPath || !dirty || fileSave.isSaving) return
    setSavingFor(session)
    request.save({ path: selectedPath, content: draft })
  }, [selectedPath, dirty, fileSave.isSaving, session, request, draft])

  useEffect(() => {
    const name = selectedPath?.split('/').pop() ?? ''
    if (selectedPath && isBinaryFileName(name)) {
      toast.info('二进制文件无法在线编辑，可使用行内下载按钮导出到本地', {
        description: selectedPath,
      })
      setSelectedPath(null)
    }
  }, [selectedPath, setSelectedPath])

  const setDraft = (value: string) =>
    setDocument((current) => (current.session === session ? { ...current, draft: value } : current))
  const restoreDraft = () => {
    if (baseline !== undefined) {
      setDocument((current) => ({ ...current, draft: baseline, revision: current.revision + 1 }))
      setSavingFor(null)
      toast.info('已恢复到上次保存版本')
    }
  }
  return { draft, setDraft, fileSave, save, dirty, restoreDraft, revision: document.revision }
}
