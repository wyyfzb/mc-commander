import { useState } from 'react'
import type { TeleportPoint } from '@/lib/mc-teleport'
import type { Player } from '@/api/types'

export interface CoordsValue {
  x: string
  y: string
  z: string
}

export function useCoordsForm(displayPlayer: Player | null) {
  // 未编辑时跟随采样；跨维度缺测时清空，不把旧坐标或主世界原点当成当前位置。
  const [draft, setDraft] = useState<CoordsValue | null>(null)
  const position = displayPlayer?.position
  const coords = draft ?? {
    x: position ? String(Math.round(position.x)) : '',
    y: position ? String(Math.round(position.y)) : '',
    z: position ? String(Math.round(position.z)) : '',
  }
  const setCoord = (axis: keyof CoordsValue, value: string) => {
    setDraft((current) => ({ ...(current ?? coords), [axis]: value }))
  }

  /** 解析当前表单为数值坐标；非法返回 null（调用方负责 toast 拦截） */
  const parseCoords = (): TeleportPoint | null => {
    const x = Number.parseFloat(coords.x)
    const y = Number.parseFloat(coords.y)
    const z = Number.parseFloat(coords.z)
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null
    return { x, y, z }
  }

  return { coords, setCoord, parseCoords }
}
