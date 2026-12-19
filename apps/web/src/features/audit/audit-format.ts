/**
 * 审计页格式化工具 —— 时间列/详情列的人性化收口（audit-tables 行渲染共用）
 */
import { formatDateTime } from '@/lib/format'
import { formatBackupSize } from '@/lib/mc-backup'
import type { AuditLogItem } from '@/api/types'

const TARGET_LABELS: Record<string, string> = {
  player: '玩家',
  backup: '备份',
  instance: '服务器',
  properties: '配置文件',
  task: '任务',
  panel: '面板',
  file: '文件',
  directory: '目录',
  plugin: '插件',
  mod: '模组',
  admin: '管理员',
  webhook: '推送通道',
}

export function formatTarget({ targetType, targetId }: AuditLogItem) {
  const type = targetType && (TARGET_LABELS[targetType] ?? targetType)
  return [type, targetId].filter(Boolean).join('：') || '-'
}

const SOURCE_LABELS: Record<string, string> = {
  web: '网页面板',
  api: 'API',
  rcon: 'RCON',
  cron: '定时任务',
  scheduler: '定时任务',
  replay: '历史重发',
}

export function formatSource(source: string) {
  return SOURCE_LABELS[source] ?? source
}

export function formatCommandResult(success: boolean, response: string | null) {
  if (!success) return '失败'
  return response === null ? '仅投递（未确认执行）' : '游戏已响应'
}

// 服务端为避免回显敏感参数，可能只保存回执存在性：空串有回执，null 没有。
export function commandReplyEvidence(response: string | null): string {
  if (response === null) return '未记录回执，请先核对执行结果'
  return response.trim().split(/[\r\n]/, 1)[0] || '收到了游戏回复，未记录正文'
}

export function auditSummary({ action, detail }: AuditLogItem): string {
  if (
    action === 'WEBHOOK_TEST' &&
    detail &&
    typeof detail === 'object' &&
    'success' in detail &&
    typeof detail.success === 'boolean'
  ) {
    const result = detail.success ? '测试投递成功' : '测试投递失败'
    return 'statusCode' in detail && typeof detail.statusCode === 'number' && detail.statusCode > 0
      ? `${result} · HTTP ${detail.statusCode}`
      : `${result} · 未记录 HTTP 状态码`
  }
  return formatAuditDetail(detail)
}

export function formatTime(iso: string): string {
  if (Number.isNaN(new Date(iso).getTime())) return iso
  return formatDateTime(iso)
}

/** 详情对象常见键的中文标签（未映射键原样展示；新增键按需补充） */
const DETAIL_KEY_LABELS: Record<string, string> = {
  reason: '原因',
  by: '操作人',
  key: '配置项',
  sizeBytes: '大小',
  name: '名称',
  id: 'ID',
}

/** 值字符串化：嵌套对象/数组降级 JSON（审计详情只出现标量，兜底） */
function detailValue(v: unknown): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

/**
 * 详情列人性化：对象 →「标签: 值 · 标签: 值」；key+from+to 三件套合并为
 * 「key值: from → to」；字符串原样；空值 '-'（替代裸 JSON.stringify）
 */
export function formatAuditDetail(detail: unknown): string {
  if (detail === null || detail === undefined || detail === '') return '-'
  if (typeof detail !== 'object') return String(detail)
  const entries = Object.entries(detail as Record<string, unknown>).filter(
    ([, v]) => v !== null && v !== undefined && v !== '',
  )
  if (entries.length === 0) return '-'
  const get = (k: string) => detailValue((detail as Record<string, unknown>)[k])
  const parts: string[] = []
  const isChange = get('from') !== '' && get('to') !== ''
  if (isChange) {
    const key = get('key')
    parts.push(key ? `${key}: ${get('from')} → ${get('to')}` : `${get('from')} → ${get('to')}`)
  }
  for (const [k, v] of entries) {
    if (isChange && (k === 'from' || k === 'to' || k === 'key')) continue
    const label = DETAIL_KEY_LABELS[k] ?? k
    const value =
      k === 'sizeBytes' && typeof v === 'number' ? formatBackupSize(v) || `${v} B` : detailValue(v)
    if (value) parts.push(`${label}: ${value}`)
  }
  return parts.join(' · ')
}
