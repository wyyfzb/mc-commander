/**
 * 设置页组件接口契约
 * 设计纪律：实底卡片 + --mcs-* 语义 token + shadcn 基座；禁硬编码色值
 */

export interface ConnectionFormProps {
  /** 设置页展示连接状态，独立引导页保存并进入面板。 */
  variant?: 'settings' | 'onboarding'
  /** 页面已提供表面时只输出字段。 */
  bare?: boolean
  /** 保存成功回调（settings 页可省略仅 toast；onboarding 用于跳转 /dashboard） */
  onSaved?: () => void
}

export interface BackupPanelProps {
  /** 当前服务器 id（null 显示无服务器空态） */
  instanceId: string | null
}

export interface NotificationsPanelProps {
  // 无 props：内部读 useNotificationPreferenceStore
}

// 数据项形状归 API 层声明，这里只转发：另写一份会与响应契约各自漂移
export type { PanelDataItem } from '@/api/panel'
