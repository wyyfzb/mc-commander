/**
 * 格式化工具（纯函数可单测）
 */

const pad2 = (n: number) => String(n).padStart(2, '0')

/** 运行时长：>1天「Xd Xh」/>1小时「Xh Ym」/否则「Xm」；null 表示未运行 */
export function formatUptime(seconds: number | null | undefined): string {
  if (seconds == null || seconds <= 0) return '未运行'
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor((seconds % 86400) / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  if (days >= 1) return `${days}d ${hours}h`
  if (hours >= 1) return `${hours}h ${minutes}m`
  return `${minutes}m`
}

/** 启动时间：MM-dd HH:mm 本地时区；缺失/非法返回 emptyText（默认 '--'） */
export function formatStartTime(iso: string | null | undefined, emptyText = '--'): string {
  if (!iso) return emptyText
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return emptyText
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/** 相对时间：刚刚 / N分钟前 / N小时前 / N天前；空值/非法返回 emptyText（默认「未知」） */
export function formatRelativeTime(
  iso: string | null | undefined,
  now = Date.now(),
  emptyText = '未知',
): string {
  if (!iso) return emptyText
  const t = new Date(iso).getTime()
  if (Number.isNaN(t)) return emptyText
  const diffMs = now - t
  const minutes = Math.floor(diffMs / 60000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes}分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}小时前`
  const days = Math.floor(hours / 24)
  return `${days}天前`
}

/** 含秒时刻：MM-dd HH:mm:ss 本地时区；缺失/非法返回 emptyText */
export function formatDateTime(iso: string | null | undefined, emptyText = '--'): string {
  if (!iso) return emptyText
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return emptyText
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

/** 完整时刻：YYYY-MM-DD HH:mm:ss 本地时区；缺失/非法返回 emptyText。
 *  入参兼容 ISO 串与 epoch 毫秒（事件 timestamp 契约＝毫秒数，其余字段为 ISO 串） */
export function formatFullDateTime(
  value: string | number | null | undefined,
  emptyText = '--',
): string {
  if (value == null || value === '') return emptyText
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return emptyText
  return (
    `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
    `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
  )
}

/** 完整日期到分：YYYY-MM-DD HH:mm 本地时区；缺失/非法返回 emptyText */
export function formatFullDateMinute(iso: string | null | undefined, emptyText = '--'): string {
  if (!iso) return emptyText
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return emptyText
  return (
    `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
    `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  )
}

/** 时刻 HH:mm 本地时区；缺失/非法返回 emptyText。入参兼容 ISO 串与 epoch 毫秒 */
export function formatClock(value: string | number | null | undefined, emptyText = '--'): string {
  if (value == null || value === '') return emptyText
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return emptyText
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/** 通知时间：今天 HH:mm / 昨天 HH:mm / 更早 MM-dd HH:mm */
export function formatNotificationTime(timestamp: number, now = Date.now()): string {
  const d = new Date(timestamp)
  const n = new Date(now)
  const sameDay =
    d.getFullYear() === n.getFullYear() &&
    d.getMonth() === n.getMonth() &&
    d.getDate() === n.getDate()
  const yesterday = new Date(now - 86400_000)
  const isYesterday =
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate()
  const hh = pad2(d.getHours())
  const mi = pad2(d.getMinutes())
  if (sameDay) return `${hh}:${mi}`
  if (isYesterday) return `昨天 ${hh}:${mi}`
  const mm = pad2(d.getMonth() + 1)
  const dd = pad2(d.getDate())
  return `${mm}-${dd} ${hh}:${mi}`
}

/** 日志导出文件名：mc_server_log_YYYYMMDD_HHMMSS.txt */
export function formatLogFileName(d = new Date()): string {
  return (
    `mc_server_log_${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}` +
    `_${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}.txt`
  )
}

export const WORLD_TIME_SEGMENT = 6000
export const WORLD_TIME_PHASES = ['日出', '正午', '日落', '午夜'] as const
export type WorldTimePhase = (typeof WORLD_TIME_PHASES)[number]

export interface WorldTimeSegment {
  tick: number
  phase: WorldTimePhase
  nextPhase: WorldTimePhase
  progress: number
  remainingTicks: number
}

/** 世界时间 tick（0-24000）→ 时段中文名；每 6000 tick 一段，与时间选项组一致 */
export function worldTimePhase(worldTime: number | null | undefined): WorldTimePhase | '--' {
  return worldTime == null ? '--' : worldTimeSegment(worldTime).phase
}

/** 当前 6000 tick 分段的时段、进度与距下一节点 tick 数 */
export function worldTimeSegment(worldTime: number): WorldTimeSegment {
  const tick = ((worldTime % 24000) + 24000) % 24000
  const index = Math.floor(tick / WORLD_TIME_SEGMENT) % WORLD_TIME_PHASES.length
  const elapsed = tick % WORLD_TIME_SEGMENT
  return {
    tick,
    phase: WORLD_TIME_PHASES[index] ?? '日出',
    nextPhase: WORLD_TIME_PHASES[(index + 1) % WORLD_TIME_PHASES.length] ?? '日出',
    progress: elapsed / WORLD_TIME_SEGMENT,
    remainingTicks: WORLD_TIME_SEGMENT - elapsed,
  }
}

/**
 * 存档大小（GB 数值）→ 数值与单位拆分（CJK 单位拆出 mcs-num 的展示约定）。
 * <1GB 换 MB（0.6279 GB 显示「643 MB」而非误导性的「0.6」）；≥1GB 保留一位小数 GB
 */
export function worldSizeParts(sizeGB: number | null | undefined): { value: string; unit: string } {
  if (sizeGB == null || !Number.isFinite(sizeGB) || sizeGB <= 0) return { value: '0', unit: 'GB' }
  if (sizeGB < 1) return { value: String(Math.round(sizeGB * 1024)), unit: 'MB' }
  return { value: sizeGB.toFixed(1), unit: 'GB' }
}

/** 存档大小统一展示（服务器卡/世界页共用）：入参 = 契约的 GB 数值（worldSize 对齐后） */
export function formatWorldSize(raw: number | null | undefined): string {
  if (raw == null || !Number.isFinite(raw)) return '—'
  const { value, unit } = worldSizeParts(raw)
  return `${value} ${unit}`
}

/** 秒基聚合分解共享核心（负值按 0 处理）：formatDurationSec/Full 两套输出语义共用 */
function decomposeSeconds(sec: number): { h: number; m: number; s: number } {
  const total = Math.max(0, Math.floor(sec))
  return {
    h: Math.floor(total / 3600),
    m: Math.floor((total % 3600) / 60),
    s: total % 60,
  }
}

/** 短时长（毫秒基）：<1s 「Nms」/ 否则秒保留一位「X.Xs」；null/undefined → emptyText（默认 '-'） */
export function formatDurationMs(ms: number | null | undefined, emptyText = '-'): string {
  if (ms == null) return emptyText
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

/** 短时长（秒基聚合）：Xh Ym / Xm Ys / Xs */
export function formatDurationSec(sec: number): string {
  const { h, m, s } = decomposeSeconds(sec)
  if (h > 0) return `${h}h${String(m).padStart(2, '0')}m`
  if (m > 0) return `${m}m${String(s).padStart(2, '0')}s`
  return `${s}s`
}

/** 完整时长（秒基中文聚合）：X 时 Y 分 / X 分 Y 秒 / X 秒 */
export function formatDurationSecFull(sec: number): string {
  const { h, m, s } = decomposeSeconds(sec)
  if (h > 0) return `${h} 时 ${m} 分`
  if (m > 0) return `${m} 分 ${s} 秒`
  return `${s} 秒`
}

/**
 * 确认按钮里的对象名：按半角单位保留至多 26 个（CJK 记 2，其余记 1），超出者截断加「…」。
 * 按钮基座是 `whitespace-nowrap` + `shrink-0`：名字超宽时文字溢出按钮而不换行。
 * 14px 字号下 384px 对话框底栏给按钮留约 280px，「卸载「」」占 5 个全角字后只剩约 210px
 * ≈ 15 个汉字，故上限取 26 个单位（两阶段里更长的「永久卸载「」」也一并留出余量）。
 * 全名仍在同一对话框的 description 与列表行里，按钮只回答「点下去动的是哪一个」。
 */
const CONFIRM_LABEL_MAX_UNITS = 26

export function confirmTargetLabel(name: string | null | undefined): string {
  const chars = Array.from((name ?? '').trim())
  let units = 0
  for (let i = 0; i < chars.length; i += 1) {
    // CJK 统一表意文字、假名、全角标点都在 U+1100 以上，按 2 个半角单位计
    units += (chars[i] as string).codePointAt(0)! >= 0x1100 ? 2 : 1
    if (units > CONFIRM_LABEL_MAX_UNITS) return `${chars.slice(0, i).join('')}…`
  }
  return chars.join('')
}
