import { useState } from 'react'
import { quickTeleportsFromPreferences, saveQuickTeleports } from '@/lib/mc-teleport'
import { preferenceSaveError, usePanelPreferencesStore } from '@/stores/panel-preferences'

export interface CustomPointDraft {
  name: string
  x: string
  y: string
  z: string
}

export function useQuickTeleports() {
  const quickSchema = quickTeleportsFromPreferences(usePanelPreferencesStore((s) => s.remote))
  const [removalError, setRemovalError] = useState('')

  const addCustom = async (draft: CustomPointDraft) => {
    const name = draft.name.trim()
    if (!name) return '请输入名称'
    const values = [draft.x, draft.y, draft.z]
    if (values.some((value) => !value.trim() || !Number.isFinite(Number(value)))) {
      return '请输入有效的坐标数值'
    }
    const point = { name, x: Number(draft.x), y: Number(draft.y), z: Number(draft.z) }
    try {
      await saveQuickTeleports({ ...quickSchema, items: [...quickSchema.items, point] })
      setRemovalError('')
      return null
    } catch (err) {
      return `快捷传送点保存失败：${preferenceSaveError(err)}`
    }
  }

  const remove = async (index: number | null) => {
    const point = index === null ? null : quickSchema.items[index]
    if (point === undefined) return
    setRemovalError('')
    try {
      // 名称允许重复，删除只针对点选的这一项。
      await saveQuickTeleports(
        index === null
          ? { ...quickSchema, hideOrigin: true }
          : { ...quickSchema, items: quickSchema.items.filter((_, i) => i !== index) },
      )
    } catch (err) {
      setRemovalError(`删除「${point?.name ?? '主世界原点'}」失败：${preferenceSaveError(err)}`)
    }
  }

  return { quickSchema, addCustom, remove, removalError }
}
