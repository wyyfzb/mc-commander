/**
 * 排障面板（帮助页「排障」标签页）
 *
 * 为什么在帮助页：面板自身的错、服务器崩溃史都是**用户主动求助**时才要的东西。仪表盘那张崩溃卡
 * 解决的是「刚崩了、现在就要看」；这里解决的是「我来查一下为什么」，它天然落在「帮助」这条
 * 心理路径上，故不进常态首屏。
 *
 * 常规数据来自既有只读契约，页面**不主动去连服务器**；唯一的主动探测是用户点按的
 * Server List Ping（免配置、只读，见 ServerPingCard），用于 RCON/MSMP 都不可用时确认
 * 端口与服务器自述。服务器状态（运行态 / RCON / MSMP 推送面）、机器资源（磁盘 / 内存，
 * 阈值由服务端下发）、崩溃历史、面板自身错误日志仍全部来自只读端点。
 *
 * 自检的每一条都必须给得出**依据**，且判不出来就说「未知」——一条没有依据的「正常」比没有这一项更糟。
 */
import { AUTO_START_PAUSED_TEXT } from '@/lib/notifications'
import { useState, type FormEvent, type ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'
import {
  CircleCheck,
  CircleHelp,
  CircleX,
  ClipboardCopy,
  FileWarning,
  History,
  Radar,
  Search,
  Stethoscope,
  TriangleAlert,
} from 'lucide-react'
import { useMutation } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Link } from 'react-router'
import { queryFailed } from '@/lib/query-phase'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { NoticeBanner } from '@/components/mcs/notice-banner'
import { Chip } from '@/components/mcs/chip'
import { Card, CardBody, CardHeader, CardTitle } from '@/components/mcs/card'
import { CountBadge } from '@/components/mcs/count-badge'
import { EmptyState } from '@/components/mcs/empty-state'
import { StatusPill } from '@/components/mcs/status-pill'
import { SEMANTIC_TONE_CLASSES, TONE_SELECTED_CLASSES } from '@/components/mcs/tone'
import type { ChipTone } from '@/components/mcs/chip'
import { cn } from '@/lib/utils'
import { copyText } from '@/lib/clipboard'
import { formatRelativeTime, formatUptime } from '@/lib/format'
import { compareVersions } from '@/lib/mc-version'
import { readHostMemory } from '@/lib/instance-memory'
import { MSMP_MIN_MC_VERSION } from '@mc-commander/schemas'
import { useNow } from '@/hooks/use-now'
import {
  useCrashArtifact,
  useCrashHistory,
  useInstanceStatus,
  useSystemErrors,
  useSystemStats,
} from '@/api/queries'
import { apiPingServer, apiSearchLogs, apiThreadDump } from '@/api/instances'
import { getFriendlyErrorText } from '@/api/errors'
import type {
  CrashArtifactHistory,
  InstanceStatus,
  PanelErrors,
  ServerPing,
  SystemStats,
  ThreadDump,
} from '@/api/types'
import { useServerStore } from '@/stores/server'
import { useConnectionStore } from '@/stores/connection'
import { useUiStore } from '@/stores/ui'
import { instanceLabel } from '@/lib/instance-label'
import { CrashReportView, RECENT_CRASH_MS } from '@/features/dashboard/components/crash-report-card'

const ISSUES = [
  {
    id: 'start',
    label: '启动失败',
    hint: '先看服务器运行状态。若连续退出，先查末尾日志和崩溃报告，再决定是否重启。',
    links: [
      ['检查运行状态', '#self-check'],
      ['查退出记录', '#crash-history'],
    ],
  },
  {
    id: 'join',
    label: '玩家进不去',
    hint: '先探测游戏端口。面板能收到响应，不代表玩家的网络可达；再核对地址、端口与客户端版本。',
    links: [
      ['检查游戏端口', '#server-ping'],
      ['查登录日志', '#log-search'],
    ],
  },
  {
    id: 'lag',
    label: '服务器卡顿',
    hint: '卡顿时取一次性能快照。若进程卡死、命令无响应，可改查线程转储。',
    links: [['查看线程工具', '#thread-dump']],
  },
  {
    id: 'crash',
    label: '意外崩溃',
    hint: '按退出时间匹配报告。历史报告不等于当前故障，没有对应报告时再查归档日志。',
    links: [
      ['核对崩溃报告', '#crash-history'],
      ['查归档日志', '#log-search'],
    ],
  },
  {
    id: 'command',
    label: '命令没反应',
    hint: '在命令历史中核对服务器与时间。仅投递不代表执行成功，重发前先核对游戏内结果。',
    links: [
      ['核对命令历史', '/audit?tab=commands'],
      ['检查命令通道', '#self-check'],
    ],
  },
  {
    id: 'backup',
    label: '备份异常',
    hint: '核对失败原因和磁盘余量。备份仍在创建或恢复时，先等任务结束。',
    links: [
      ['检查磁盘余量', '#self-check'],
      ['查看面板日志', '#panel-errors'],
    ],
  },
] as const

function Troubleshooting({
  instanceId,
  instanceName,
}: {
  instanceId: string | null
  instanceName?: string
}) {
  const [selected, setSelected] = useState<string | null>(null)
  const issue = ISSUES.find((item) => item.id === selected)
  const openPerf = useUiStore((s) => s.setPerfSheetInstanceId)
  return (
    <Card surface="plain" size="flush" className="flex flex-col gap-3">
      <CardHeader className="flex-wrap justify-between gap-2">
        <CardTitle>遇到了什么问题？</CardTitle>
        <span className="min-w-0 text-mcs-sm text-mcs-text-muted wrap-anywhere">
          {instanceId ? `排查对象：${instanceName ?? instanceId}` : '请在顶栏选择服务器'}
        </span>
      </CardHeader>
      <div role="group" aria-label="按问题排查" className="flex flex-wrap gap-2">
        {ISSUES.map(({ id, label }) => (
          <Chip
            key={id}
            className="h-9 px-3 text-mcs-sm"
            selected={id === selected}
            onClick={() => setSelected(id === selected ? null : id)}
          >
            {label}
          </Chip>
        ))}
      </div>
      {issue && (
        <div className="flex flex-col gap-2 border-l-2 border-mcs-accent-border-strong pl-3">
          <p className="text-mcs-sm text-mcs-text-default">{issue.hint}</p>
          <div className="flex flex-wrap items-center gap-2">
            {issue.id === 'lag' && (
              <Button size="sm" disabled={!instanceId} onClick={() => openPerf(instanceId)}>
                打开性能诊断
              </Button>
            )}
            {issue.id === 'backup' && instanceId && (
              <Button size="sm" asChild>
                <Link to={`/backups?instance=${encodeURIComponent(instanceId)}`}>查看备份记录</Link>
              </Button>
            )}
            {issue.links.map(([label, to]) => (
              <CheckLink key={to} action={{ label, to }} />
            ))}
            {issue.id === 'start' && (
              <CheckLink
                action={{
                  label: '管理服务器',
                  to: instanceId
                    ? `/instances?focus=${encodeURIComponent(instanceId)}`
                    : '/instances',
                }}
              />
            )}
          </div>
        </div>
      )}
      <nav
        aria-label="排障工具"
        className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-mcs-border-muted pt-2"
      >
        {(
          [
            ['自检', '#self-check'],
            ['端口探测', '#server-ping'],
            ['线程转储', '#thread-dump'],
            ['归档日志', '#log-search'],
            ['崩溃历史', '#crash-history'],
            ['面板错误', '#panel-errors'],
          ] as const
        ).map(([label, to]) => (
          <CheckLink key={to} action={{ label, to }} />
        ))}
        <Button
          variant="outline"
          size="sm"
          disabled={!instanceId}
          onClick={() => openPerf(instanceId)}
        >
          性能取样
        </Button>
      </nav>
    </Card>
  )
}

// ── 自检 ────────────────────────────────────────────────────────────────────

type CheckTone = 'ok' | 'warn' | 'bad' | 'unknown' | 'history'

export interface Check {
  key: string
  name: string
  tone: CheckTone
  /** 结论：一句话说清「这项怎么样」 */
  verdict: string
  /** 依据：实测值或判据来源，缺了它这条结论就不可信 */
  basis: string
  action?: { label: string; to: string }
  /** 异常现场的第二个出口（主出口保留「去服务器页」，这里给「用上一代存档回退」） */
  secondaryAction?: { label: string; to: string }
}

const TONE_ICON: Record<CheckTone, { icon: LucideIcon; className: string }> = {
  ok: { icon: CircleCheck, className: SEMANTIC_TONE_CLASSES.success.text },
  warn: { icon: TriangleAlert, className: SEMANTIC_TONE_CLASSES.warning.text },
  bad: { icon: CircleX, className: SEMANTIC_TONE_CLASSES.error.text },
  // 未知不染语义色：它不是「轻微的问题」，而是「这条判不出来」
  unknown: { icon: CircleHelp, className: 'text-mcs-text-muted' },
  history: { icon: History, className: 'text-mcs-text-muted' },
}

const NO_INSTANCE: Pick<Check, 'tone' | 'verdict' | 'basis'> = {
  tone: 'unknown',
  verdict: '未选择服务器',
  basis: '先在顶栏选择一个服务器，这一项才有判据',
}

/**
 * 判不出时的结论。**「没选服务器」与「状态没拿到」必须分开**：顶栏明明写着服务器名，
 * 页面却说「未选择服务器」，会把用户推去改一个不存在的问题。
 */
function statusMissing(instanceId: string | null): Pick<Check, 'tone' | 'verdict' | 'basis'> {
  return instanceId
    ? {
        tone: 'unknown',
        verdict: '读不到服务器状态',
        basis: '面板没取到状态（请求失败或还没返回）',
      }
    : NO_INSTANCE
}

type CheckResult = Pick<Check, 'tone' | 'verdict' | 'basis' | 'action' | 'secondaryAction'>

const CHANNEL_STOPPED: CheckResult = {
  tone: 'unknown',
  verdict: '服务器未运行，无需连通',
  basis: '实时通道只在服务器运行时使用。',
}

const CHANNEL_STARTING: CheckResult = {
  tone: 'unknown',
  verdict: '等待服务器就绪',
  basis: '服务器仍在启动，暂不判断通道是否可用。',
}

function checkRcon(instanceId: string | null, status?: InstanceStatus): CheckResult {
  if (!status) return statusMissing(instanceId)
  if (status.startupState === 'stopped') return CHANNEL_STOPPED
  if (status.startupState === 'starting') return CHANNEL_STARTING
  // capabilities.rcon 只检查启用开关和密码，不验证端口或握手。
  if (status.capabilities.rcon) {
    return {
      tone: 'unknown',
      verdict: '已配置，连通性未验证',
      basis: '面板读到了 RCON 配置；这不代表端口可达或认证成功。',
    }
  }
  const ready = status.startupState === 'ready'
  return {
    tone: ready ? 'warn' : 'unknown',
    verdict: ready ? 'RCON 配置不可用' : '未确认 RCON 可用',
    basis: ready
      ? '切到此服务器后，在服务器属性中检查 RCON 开关、端口与密码。'
      : '面板尚未确认服务器就绪，也未读到可用的 RCON 配置。',
    action: ready
      ? { label: '去服务器页', to: `/instances?focus=${encodeURIComponent(status.id)}` }
      : undefined,
  }
}

function checkMsmp(instanceId: string | null, status?: InstanceStatus): CheckResult {
  if (!status) return statusMissing(instanceId)
  if (status.startupState === 'stopped') return CHANNEL_STOPPED
  if (status.startupState === 'starting') return CHANNEL_STARTING
  if (status.capabilities.msmpPush) {
    return { tone: 'ok', verdict: '已连通', basis: '面板已建立 MSMP 实时推送连接。' }
  }
  if (status.capabilities.msmp) {
    return {
      tone: 'warn',
      verdict: '查询面可用，推送面未连通',
      basis: '面板可以查询服务器，名单与统计会使用轮询更新。',
    }
  }
  const version = compareVersions(status.mcVersion, MSMP_MIN_MC_VERSION)
  if (version === null) {
    return {
      tone: 'unknown',
      verdict: '未确认此版本支持推送',
      basis: `面板无法从版本号 ${status.mcVersion} 判断 MSMP 支持情况。`,
    }
  }
  if (version < 0) {
    return {
      tone: 'ok',
      verdict: `不适用（${status.mcVersion} 无此通道）`,
      basis: `MSMP 需要 MC ${MSMP_MIN_MC_VERSION} 及以上。`,
    }
  }
  return {
    tone: 'unknown',
    verdict: '未确认推送可用',
    basis:
      '此版本支持 MSMP，面板会在每次启动前自动配置；若仍未连通，确认服务器由面板启动（外部启动不会写这份配置）。',
  }
}

function percent(n: number): string {
  return `${n.toFixed(1)}%`
}

/**
 * 组装自检项。纯函数：判据与文案的用例不必穿过网络层，也不受取数时机影响。
 *
 * 阈值一律用服务端下发的（`diskAlert` / `memoryAlert`），前端不另写一份数字——写两份必然漂移。
 */
export function buildChecks(input: {
  instanceId: string | null
  status?: InstanceStatus
  stats?: SystemStats
  history?: CrashArtifactHistory
  errors?: PanelErrors
  /** 判定时点（时效类判据用）。注入而非内部取 Date.now()：否则用例随真实时间漂移 */
  nowMs?: number
}): Check[] {
  const { instanceId, status, stats, history, errors, nowMs = Date.now() } = input
  const checks: Check[] = []
  const instanceAction = status
    ? { label: '去服务器页', to: `/instances?focus=${encodeURIComponent(status.id)}` }
    : undefined
  // 有崩溃史才给回退出口：没崩过的时间点回退 level.dat 只会丢进度，不是可用选项。
  // 带上目标实例：排障页可针对非当前服务器，备份页据此切到同一台再滚到回退卡
  const rollbackAction =
    status && status.consecutiveCrashes > 0
      ? {
          label: '回退上一代存档',
          to: `/backups?rollback=1&instance=${encodeURIComponent(status.id)}`,
        }
      : undefined

  if (!status) {
    checks.push({ key: 'instance', name: '服务器运行', ...statusMissing(instanceId) })
  } else if (status.circuitBreakerTripped) {
    const stopped = status.startupState === 'stopped'
    const starting = status.startupState === 'starting'
    const next = stopped
      ? '先到下方崩溃历史查看末尾日志，再去服务器页手动启动。'
      : starting
        ? '若迟迟未就绪，可到下方崩溃历史查看末尾日志。'
        : status.checkingStartupStability
          ? '请等待稳定性检查完成。'
          : '可到下方查看末尾日志。'
    checks.push({
      key: 'instance',
      name: '服务器运行',
      tone: stopped ? 'bad' : 'warn',
      verdict: stopped
        ? AUTO_START_PAUSED_TEXT
        : starting
          ? '试启动中，尚未确认就绪'
          : status.startupState === 'unknown'
            ? '服务器就绪状态未知'
            : status.checkingStartupStability
              ? '正在确认服务器能否稳定运行'
              : '服务器已就绪，自动启动仍暂停',
      basis: `连续意外退出 ${status.consecutiveCrashes} 次。${next}确认稳定后，面板会解除对自动启动的暂时限制，不会更改启动设置。`,
      action: instanceAction,
      secondaryAction: rollbackAction,
    })
  } else if (status.startupState === 'stopped') {
    checks.push({
      key: 'instance',
      name: '服务器运行',
      tone: 'warn',
      verdict: '未运行',
      basis: status.autoRestart
        ? '已开启崩溃后自动重启，手动停止不会触发。'
        : '崩溃后自动重启已关闭，可手动启动服务器。',
      action: instanceAction,
      secondaryAction: rollbackAction,
    })
  } else {
    const ready = status.startupState === 'ready'
    checks.push({
      key: 'instance',
      name: '服务器运行',
      tone: ready ? 'ok' : 'unknown',
      verdict: ready
        ? '已就绪'
        : status.startupState === 'starting'
          ? '服务器启动中'
          : '服务器就绪状态未知',
      basis: ready
        ? `已运行 ${formatUptime(status.uptime)}`
        : `进程已运行 ${formatUptime(status.uptime)}，面板尚未观察到本次启动完成。`,
    })
  }

  checks.push(
    { key: 'rcon', name: '命令通道（RCON）', ...checkRcon(instanceId, status) },
    { key: 'msmp', name: '实时推送（MSMP）', ...checkMsmp(instanceId, status) },
  )

  // ④ 磁盘余量：阈值来自服务端，前端只做比较
  const disk = stats?.diskUsage?.primary
  const diskAlert = stats?.diskAlert
  if (!disk || !diskAlert) {
    checks.push({
      key: 'disk',
      name: '磁盘余量',
      tone: 'unknown',
      verdict: '读不到磁盘占用',
      basis: '资源统计还没取到（或这台机器读不到挂载点信息）',
    })
  } else {
    const tone: CheckTone =
      disk.percent >= diskAlert.errorPercent
        ? 'bad'
        : disk.percent >= diskAlert.warningPercent
          ? 'warn'
          : 'ok'
    checks.push({
      key: 'disk',
      name: '磁盘余量',
      tone,
      verdict: `已用 ${percent(disk.percent)}`,
      basis: `阈值 ${diskAlert.warningPercent}% 提醒 / ${diskAlert.errorPercent}% 告警 · ${disk.usedGB.toFixed(1)} / ${disk.totalGB.toFixed(1)} GB（${disk.mountpoint}）`,
    })
  }

  // ⑤ 内存：整机口径（与 memoryPercent 同源），不是 JVM 堆——判「机器吃紧」只能用这个口径
  const memoryAlert = stats?.memoryAlert
  const memory = readHostMemory(stats)
  if (!memory || !memoryAlert) {
    checks.push({
      key: 'memory',
      name: '整机内存',
      tone: 'unknown',
      verdict: '读不到内存占用',
      basis: '资源统计还没取到',
    })
  } else {
    const over = memory.percent >= memoryAlert.warningPercent
    checks.push({
      key: 'memory',
      name: '整机内存',
      tone: over ? 'warn' : 'ok',
      verdict: `已用 ${percent(memory.percent)}`,
      basis: `阈值 ${memoryAlert.warningPercent}% · ${memory.used.toFixed(1)} / ${memory.total} GB（整机口径，非 JVM 堆）`,
    })
  }

  // ⑥ 崩溃记录：历史按产物文件计数；恢复保护计数不含时间，不能用于判断报告是否近期。
  if (!instanceId) {
    checks.push({ key: 'crash', name: '崩溃记录', ...NO_INSTANCE })
  } else if (!history) {
    checks.push({
      key: 'crash',
      name: '崩溃记录',
      tone: 'unknown',
      verdict: '读不到崩溃历史',
      basis: '请求还没回来或读取失败（与「从未崩溃过」在接口上同形，故不当作正常）',
    })
  } else if (history.total === 0) {
    checks.push({
      key: 'crash',
      name: '崩溃记录',
      tone: 'ok',
      verdict: '没有读到崩溃记录',
      // 枚举失败与「从未崩溃过」在接口上同形，所以不能断言「服务器目录里没有产物」
      basis: '可能从未崩溃过，也可能是产物目录读不到',
    })
  } else {
    const newest = history.items[0]
    const recent = newest != null && nowMs - newest.mtimeMs < RECENT_CRASH_MS
    const when = formatRelativeTime(
      newest ? new Date(newest.mtimeMs).toISOString() : null,
      nowMs,
      '时间未知',
    )
    checks.push({
      key: 'crash',
      name: '崩溃记录',
      tone: 'history',
      verdict: recent
        ? `最近 24 小时内有崩溃报告（共 ${history.total} 份）`
        : `有历史崩溃报告（共 ${history.total} 份）`,
      basis: `最新一份：${when}`,
      action: { label: '看崩溃历史', to: '#crash-history' },
    })
  }

  // ⑦ 面板自身错误：`available=false` 既可能是文件不存在，也可能是存在但读不到——两种都只说
  // 「没有读到」，不替用户断言「面板没有出错」
  const errorCount = errors?.available ? errors.entries.length : 0
  if (!errors) {
    // 请求失败或还没返回：这一项**判不出来**。说成「没有读到错误」是在用绿灯替面板背书
    // （契约里 available=false 也是「没读到」，故两者都不能当正常）
    checks.push({
      key: 'panel',
      name: '面板自身错误',
      tone: 'unknown',
      verdict: '读不到面板错误日志',
      basis: '请求失败或还没返回；这一项判不出来，不代表面板没出错',
    })
  } else if (errors.readState === 'unreadable') {
    // 这是**确定的事实**（文件在，面板读不到：权限/磁盘），不是「判不出来」——
    // 不说出来，用户会把「看不到错误史」读成「面板没出错」
    checks.push({
      key: 'panel',
      name: '面板自身错误',
      tone: 'warn',
      verdict: '读不到错误日志',
      basis: '日志文件存在但读不到（多为权限或磁盘问题）；看不到错误史 ≠ 没有出错',
    })
  } else if (errorCount === 0) {
    checks.push({
      key: 'panel',
      name: '面板自身错误',
      tone: 'ok',
      verdict: '没有读到错误',
      basis:
        errors.readState === 'no-file'
          ? '面板错误日志还不存在（全新安装的常态）'
          : '日志文件里没有条目',
    })
  } else {
    const latest = errors!.entries[0]!
    checks.push({
      key: 'panel',
      name: '面板自身错误',
      tone: 'history',
      verdict: `记录 ${errorCount} 条`,
      basis: `历史记录，不代表当前故障。最近一条：${formatRelativeTime(latest.time, nowMs, '时间未知')} · ${latest.message.split('\n')[0]}`,
      action: { label: '看错误列表', to: '#panel-errors' },
    })
  }

  return checks
}

/**
 * 自检结果的复制载荷：结论 + 依据逐条列出。
 *
 * 为什么要它能被带走：排障的最后一公里常常是「把现象交给维护者」。截图会丢文本、也不便检索，
 * 所以这里给一份可直接粘贴的文本；依据行必须一起带上——只给结论，接收方无从判断。
 */
export function selfCheckCopyText(
  checks: Check[],
  meta: { instanceName?: string; mcVersion?: string; nowMs: number; panelVersion?: string },
): string {
  const head = ['MC_Commander 自检结果']
  // 面板版本要带上：接收方据此定位「这行为属于哪一版」
  if (meta.panelVersion) head.push(`面板版本：${meta.panelVersion}`)
  if (meta.instanceName)
    head.push(`服务器：${meta.instanceName}${meta.mcVersion ? `（MC ${meta.mcVersion}）` : ''}`)
  head.push(`时间：${new Date(meta.nowMs).toISOString()}`)
  const lines = checks.map((c) => `- ${c.name}：${c.verdict}｜${c.basis}`)
  return [...head, '', ...lines].join('\n')
}

function CheckLink({ action }: { action: { label: string; to: string } }) {
  const className =
    'shrink-0 text-mcs-xs font-medium text-mcs-accent-fg underline-offset-2 hover:underline'
  // 页内锚点用原生 <a>：路由的 pushState 不会滚动（本仓未挂 ScrollRestoration），
  // 用 <Link to="#…"> 只会改地址栏，用户点了没反应；跨页跳转才走路由
  return action.to.startsWith('#') ? (
    <a href={action.to} className={className}>
      {action.label}
    </a>
  ) : (
    <Link to={action.to} className={className}>
      {action.label}
    </Link>
  )
}

function CheckRow({ check }: { check: Check }) {
  const { icon: Icon, className } = TONE_ICON[check.tone]
  return (
    <li className="flex items-start gap-3 py-2.5">
      <Icon className={cn('mt-1 size-4 shrink-0', className)} aria-hidden="true" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p className="flex flex-wrap items-baseline gap-x-2">
          {/* 标签弱于结论：扫读时先该看到「已用 92%」而不是「磁盘余量」 */}
          <span className="text-mcs-sm text-mcs-text-muted">{check.name}</span>
          <span className="text-mcs-sm font-medium text-mcs-text-default">{check.verdict}</span>
        </p>
        <p className="text-mcs-xs break-all text-mcs-text-muted">{check.basis}</p>
      </div>
      {(check.action || check.secondaryAction) && (
        <div className="flex shrink-0 flex-col items-end gap-1">
          {check.action && <CheckLink action={check.action} />}
          {check.secondaryAction && <CheckLink action={check.secondaryAction} />}
        </div>
      )}
    </li>
  )
}

/** 复制自检结果并给出反馈：成功/失败都要说，静默失败等于让用户以为已经贴出去了 */
async function copySelfCheck(
  checks: Check[],
  meta: { instanceName?: string; mcVersion?: string; nowMs: number; panelVersion?: string },
) {
  const ok = await copyText(selfCheckCopyText(checks, meta))
  if (ok) toast.success('自检结果已复制', { duration: 1500 })
  else toast.error('复制失败，请手动复制')
}

/** 排序：有事的排前面。自检的价值是「哪一项要处理」，把它埋在六行绿灯之后等于没有 */
const TONE_ORDER: Record<CheckTone, number> = { bad: 0, warn: 1, unknown: 2, history: 3, ok: 4 }

function SelfCheckCard({
  checks,
  instanceName,
  mcVersion,
  nowMs,
  panelVersion,
}: {
  checks: Check[]
  instanceName?: string
  mcVersion?: string
  nowMs: number
  panelVersion?: string
}) {
  const [showNormal, setShowNormal] = useState(false)
  const bad = checks.filter((c) => c.tone === 'bad').length
  const warn = checks.filter((c) => c.tone === 'warn').length
  const unknown = checks.filter((c) => c.tone === 'unknown').length
  const ordered = [...checks].sort((a, b) => TONE_ORDER[a.tone] - TONE_ORDER[b.tone])
  const attention = ordered.filter((c) => c.tone !== 'ok')
  const normal = ordered.filter((c) => c.tone === 'ok')
  const visible = showNormal ? ordered : attention
  // 摘要按**最差项**聚合：只在确实什么都判不出来时才说「未能判定」，
  // 只在没有任何 bad/warn/unknown 时才说「全部正常」——否则绿灯会替面板背书
  const summary: { tone: ChipTone; text: string; title?: string } = bad
    ? { tone: 'error', text: `${bad} 项异常` }
    : warn
      ? { tone: 'warning', text: `${warn} 项注意` }
      : unknown
        ? { tone: 'muted', text: `${unknown} 项未能判定` }
        : attention.length
          ? { tone: 'muted', text: '有历史记录' }
          : { tone: 'success', text: '全部正常' }
  // 聚合结论要指名：只有数字的话，用户还得回去逐行比对
  if (attention.length > 0 && attention.length <= 3) {
    summary.title = attention.map((c) => c.name).join('、')
  }

  return (
    <Card size="default" id="self-check" data-testid="self-check" className="flex flex-col gap-3">
      <CardHeader className="flex-row items-center justify-between gap-2">
        <CardTitle className="flex items-center gap-2">
          <Stethoscope className="size-4 text-mcs-text-muted" aria-hidden="true" />
          {instanceName ? `自检 · ${instanceName}` : '自检'}
        </CardTitle>
        <StatusPill tone={summary.tone} title={summary.title}>
          {summary.text}
        </StatusPill>
      </CardHeader>
      <CardBody className="flex flex-col gap-2">
        <p className="text-mcs-xs text-mcs-text-muted">
          依据面板已有的数据逐项判定，
          <strong className="font-medium">不会主动去连你的服务器</strong>
          （实时状态来自面板自己维护的连接与最近一次采样）。
        </p>
        <ul className="flex flex-col divide-y divide-mcs-border-subtle">
          {visible.map((c) => (
            <CheckRow key={c.key} check={c} />
          ))}
        </ul>
        {normal.length > 0 && (
          <Button
            size="xs"
            variant="ghost"
            aria-expanded={showNormal}
            onClick={() => setShowNormal((v) => !v)}
            className="self-start"
          >
            {showNormal ? '收起正常项' : `其余 ${normal.length} 项正常`}
          </Button>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="xs"
            variant="ghost"
            onClick={() =>
              void copySelfCheck(checks, { instanceName, mcVersion, nowMs, panelVersion })
            }
          >
            <ClipboardCopy className="size-3.5" aria-hidden="true" />
            复制自检结果
          </Button>
        </div>
      </CardBody>
    </Card>
  )
}

// ── 免配置探测（Server List Ping）────────────────────────────────────────────

const PING_STATE: Record<ServerPing['state'], { tone: ChipTone; label: string }> = {
  ok: { tone: 'success', label: '响应正常' },
  refused: { tone: 'warning', label: '端口拒绝连接' },
  timeout: { tone: 'warning', label: '连接超时' },
  invalid: { tone: 'warning', label: '响应不可识别' },
  not_running: { tone: 'muted', label: '服务器未运行' },
}

const PING_FAILURE_HINT: Record<Exclude<ServerPing['state'], 'ok'>, string> = {
  refused: '端口没有在监听：服务器可能未启动，或已被别的程序占用。',
  timeout: '连接没有回应：服务器可能仍在启动，或网络/防火墙拦住了这条连接。',
  invalid: '端口上有响应，但不是 Minecraft 状态协议——可能连到了别的服务。',
  not_running: '面板记录的运行状态是未运行；启动服务器后再探测。',
}

/** 从 "Paper 1.21.4" / "1.21.4" 这类自述名里取版本号，取不到返回 null */
function reportedVersion(name: string): string | null {
  return name.match(/\d+\.\d+(?:\.\d+)?/)?.[0] ?? null
}

/**
 * Server List Ping 的显式入口。
 *
 * 它只回答「游戏端口上是不是一个能自述状态的 MC 服务端」，不替代 RCON/MSMP：
 * 零配置是它的价值，也是它的边界（不能执行命令、拿不到完整名单）。
 * 结果不自动刷新——每次点按都是一次新的实时探测，页面上写明这一点。
 */
function ServerPingCard({
  instanceId,
  status,
}: {
  instanceId: string | null
  status?: InstanceStatus
}) {
  const config = useConnectionStore()
  const mutation = useMutation({
    mutationFn: () => apiPingServer(config, instanceId ?? ''),
  })
  const result = mutation.data
  const state = result ? PING_STATE[result.state] : null
  const reported = result?.version ? reportedVersion(result.version.name) : null
  // 版本对不上时不能只说「不一致」：面板记录可能滞后，服务器自述才是端口上的事实。
  // compareVersions 的 null 是「不可解析」，不是「不相等」——把它当不一致会凭空造告警
  const versionCmp =
    reported && status?.mcVersion ? compareVersions(reported, status.mcVersion) : null
  const mismatch = versionCmp !== null && versionCmp !== 0

  return (
    <Card id="server-ping" data-testid="server-ping" className="flex flex-col gap-3">
      <CardHeader className="flex-row items-center justify-between gap-2">
        <CardTitle className="flex items-center gap-2">
          <Radar className="size-4 text-mcs-text-muted" aria-hidden="true" />
          免配置状态探测
        </CardTitle>
        {state && <StatusPill tone={state.tone}>{state.label}</StatusPill>}
      </CardHeader>
      <CardBody className="flex flex-col gap-3">
        <p className="text-mcs-xs text-mcs-text-muted">
          直接向游戏端口发一次 Server List Ping（无需 RCON / MSMP、无需配置），读取服务器自述的
          版本、MOTD 与在线数。只读，不会执行任何命令；每次点按都是一次新的实时探测。
        </p>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="xs"
            variant="ghost"
            onClick={() => mutation.mutate()}
            disabled={!instanceId || mutation.isPending}
          >
            {mutation.isPending ? '正在探测…' : '探测服务器列表信息'}
          </Button>
          {!instanceId && (
            <span className="text-mcs-xs text-mcs-text-muted">先在顶栏选择一台服务器</span>
          )}
          {result?.checkedAt && (
            <span className="text-mcs-xs text-mcs-text-muted">
              探测于 {new Date(result.checkedAt).toLocaleTimeString('zh-CN')}
            </span>
          )}
        </div>

        {mutation.isError && (
          <NoticeBanner variant="error" role="alert">
            探测请求失败：{getFriendlyErrorText(mutation.error)}
          </NoticeBanner>
        )}

        {result && result.state !== 'ok' && (
          <NoticeBanner variant={result.state === 'not_running' ? 'neutral' : 'warning'}>
            <span className="font-medium">{state?.label}</span>
            {result.error ? ` · ${result.error}` : ''}
            <span className="text-mcs-text-muted"> {PING_FAILURE_HINT[result.state]}</span>
          </NoticeBanner>
        )}

        {result?.state === 'ok' && (
          <div className="flex flex-col gap-2">
            <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-mcs-xs">
              <div className="col-span-2 flex flex-wrap items-baseline gap-x-2">
                <dt className="text-mcs-text-muted">服务器自述版本</dt>
                <dd className="font-mono text-mcs-text-default">
                  {result.version
                    ? `${result.version.name}（协议 ${result.version.protocol}）`
                    : '未提供'}
                </dd>
              </div>
              <div className="flex items-baseline gap-2">
                <dt className="text-mcs-text-muted">在线</dt>
                <dd className="text-mcs-text-default">
                  {result.players ? `${result.players.online} / ${result.players.max}` : '未提供'}
                </dd>
              </div>
              <div className="flex items-baseline gap-2">
                <dt className="text-mcs-text-muted">延迟</dt>
                <dd className="font-mono text-mcs-text-default">
                  {result.latencyMs == null ? '—' : `${result.latencyMs} ms`}
                </dd>
              </div>
            </dl>

            {result.players && result.players.sample.length > 0 && (
              <p className="text-mcs-xs text-mcs-text-muted">
                采样玩家：{result.players.sample.map((p) => p.name).join('、')}
              </p>
            )}

            {result.motd && (
              <p className="rounded-mcs-sm bg-mcs-bg-inset p-2 text-mcs-xs whitespace-pre-wrap text-mcs-text-default">
                {result.motd}
              </p>
            )}

            {mismatch && (
              <NoticeBanner variant="warning">
                服务器自述版本是 <span className="font-mono">{reported}</span>，面板记录的是{' '}
                <span className="font-mono">{status?.mcVersion}</span>。以服务器实际响应为准；
                面板记录可能滞后于手工替换的 jar。
              </NoticeBanner>
            )}
          </div>
        )}
      </CardBody>
    </Card>
  )
}

// ── 线程转储 ────────────────────────────────────────────────────────────────

const THREAD_DUMP_STATE: Record<
  ThreadDump['state'],
  { tone: 'success' | 'warning'; label: string }
> = {
  collected: { tone: 'success', label: '已获取' },
  requested: { tone: 'warning', label: '已请求' },
  unsupported: { tone: 'warning', label: '不可用' },
}

/**
 * 线程转储卡：服务器卡住 / TPS 归零时，让 JVM 自己把线程栈打到 stdout。
 *
 * 这是 RCON / MSMP 之外的排障通道：命令通道依赖服务端应用线程，线程卡死时它也可能不响应；
 * SIGQUIT/SIGBREAK 由 JVM 直接处理，只要进程还活着就能产出。
 */
function ThreadDumpCard({
  instanceId,
  status,
}: {
  instanceId: string | null
  status: InstanceStatus | undefined
}) {
  const config = useConnectionStore()
  const mutation = useMutation({
    mutationFn: () => apiThreadDump(config, instanceId ?? ''),
  })
  const result = mutation.data
  const state = result ? THREAD_DUMP_STATE[result.state] : null

  const handleCopy = async () => {
    if (!result || result.lines.length === 0) return
    const ok = await copyText(result.lines.join('\n'))
    if (ok) toast.success('线程转储已复制')
    else toast.error('复制失败，请手动选择文本')
  }

  return (
    <Card id="thread-dump" data-testid="thread-dump" className="flex flex-col gap-3">
      <CardHeader className="flex-row items-center justify-between gap-2">
        <CardTitle className="flex items-center gap-2">
          <FileWarning className="size-4 text-mcs-text-muted" aria-hidden="true" />
          线程转储
        </CardTitle>
        {state && <StatusPill tone={state.tone}>{state.label}</StatusPill>}
      </CardHeader>
      <CardBody className="flex flex-col gap-3">
        <p className="text-mcs-xs text-mcs-text-muted">
          服务器卡住、TPS 掉零或怀疑死锁时用。向 JVM 发一次 Ctrl+Break /
          SIGQUIT，它会自己把全部线程栈打进 控制台日志，不需要
          RCON、也不需要额外工具；只读取线程状态，不会停止服务器。
        </p>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="xs"
            variant="outline"
            onClick={() => mutation.mutate()}
            disabled={!instanceId || mutation.isPending || (status != null && !status.isRunning)}
          >
            {mutation.isPending ? '正在获取…' : '生成线程转储'}
          </Button>
          {!instanceId && (
            <span className="text-mcs-xs text-mcs-text-muted">先在顶栏选择一台服务器</span>
          )}
          {instanceId && !status && (
            <span className="text-mcs-xs text-mcs-text-muted">
              读不到服务器状态；仍可尝试（服务端会拒绝未运行）
            </span>
          )}
          {instanceId && status && !status.isRunning && (
            <span className="text-mcs-xs text-mcs-text-muted">服务器未运行，无法生成</span>
          )}
          {result?.lines.length ? (
            <Button size="xs" variant="ghost" onClick={() => void handleCopy()}>
              <ClipboardCopy aria-hidden />
              复制
            </Button>
          ) : null}
        </div>

        {mutation.isError && (
          <NoticeBanner variant="error" role="alert">
            线程转储请求失败：{getFriendlyErrorText(mutation.error)}
          </NoticeBanner>
        )}

        {result && result.state !== 'collected' && (
          <NoticeBanner variant="warning">
            <span className="font-medium">{state?.label}</span>
            {result.message ? ` · ${result.message}` : ''}
          </NoticeBanner>
        )}

        {result?.state === 'collected' && (
          <div className="flex flex-col gap-2">
            <p className="text-mcs-xs text-mcs-text-muted">
              共 {result.lines.length} 行，来自进程 {result.pid}
            </p>
            <pre
              tabIndex={0}
              aria-label="线程转储输出"
              className="max-h-80 overflow-auto rounded-mcs-sm bg-mcs-bg-inset p-2 font-mono text-mcs-xs whitespace-pre text-mcs-text-default focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-mcs-focus-ring"
            >
              {result.lines.join('\n')}
            </pre>
          </div>
        )}
      </CardBody>
    </Card>
  )
}

// ── 归档日志搜索 ─────────────────────────────────────────────────────────────

/**
 * 归档日志搜索：`logs/*.log.gz` 是「昨天/上次崩之前报了什么」的载体，当前运行日志
 * 已有实时终端。搜索只在本机解压匹配，不上传任何内容。
 */
function LogSearchCard({ instanceId }: { instanceId: string | null }) {
  const config = useConnectionStore()
  const [query, setQuery] = useState('')
  const [submitted, setSubmitted] = useState('')
  const mutation = useMutation({
    mutationFn: (q: string) => apiSearchLogs(config, instanceId ?? '', q),
  })
  const result = mutation.data

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    const q = query.trim()
    if (q.length < 2 || !instanceId) return
    setSubmitted(q)
    mutation.mutate(q)
  }

  return (
    <Card id="log-search" data-testid="log-search" className="flex flex-col gap-3">
      <CardHeader className="flex-row items-center justify-between gap-2">
        <CardTitle className="flex items-center gap-2">
          <Search className="size-4 text-mcs-text-muted" aria-hidden="true" />
          归档日志搜索
        </CardTitle>
      </CardHeader>
      <CardBody className="flex flex-col gap-3">
        <p className="text-mcs-xs text-mcs-text-muted">
          在 logs/*.log.gz
          里找历史行（当前运行日志看仪表盘终端）。只在本机解压与匹配，不上传任何内容； 最多扫描最近
          20 个归档，命中过多时只返回前 50 条。
        </p>

        <form className="flex flex-wrap items-center gap-2" onSubmit={handleSubmit}>
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="输入关键字（至少 2 个字符）…"
            aria-label="搜索归档日志"
            disabled={!instanceId}
            className="h-7 w-64"
          />
          <Button
            type="submit"
            size="sm"
            variant="ghost"
            disabled={!instanceId || query.trim().length < 2 || mutation.isPending}
          >
            {mutation.isPending ? '搜索中…' : '搜索'}
          </Button>
          {!instanceId && (
            <span className="text-mcs-xs text-mcs-text-muted">先在顶栏选择一台服务器</span>
          )}
        </form>

        {mutation.isError && (
          <NoticeBanner variant="error" role="alert">
            搜索失败：{getFriendlyErrorText(mutation.error)}
          </NoticeBanner>
        )}

        {result && (
          <div className="flex flex-col gap-2">
            <p className="text-mcs-xs text-mcs-text-muted">
              扫描 {result.scannedFiles} 个归档，命中 {result.matches.length} 条
              {result.truncated ? '（结果已截断，还有更多）' : ''}
            </p>
            {result.matches.length > 0 ? (
              <ul
                tabIndex={0}
                aria-label="归档日志搜索结果"
                className="flex max-h-80 flex-col gap-1 overflow-y-auto rounded-mcs-sm bg-mcs-bg-inset p-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-mcs-focus-ring"
              >
                {result.matches.map((match) => (
                  <li
                    key={`${match.file}-${match.line}`}
                    className="flex min-w-0 flex-col gap-0.5 border-b border-mcs-border-subtle pb-1 last:border-b-0 last:pb-0"
                  >
                    <span className="font-mono text-mcs-2xs text-mcs-text-muted">
                      {match.file}:{match.line}
                    </span>
                    <span className="font-mono text-mcs-xs break-all whitespace-pre-wrap text-mcs-text-default">
                      {match.text}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-mcs-xs text-mcs-text-muted">
                {result.scannedFiles === 0
                  ? '没有扫描到可读归档（目录为空、读不到或文件损坏）'
                  : `没有匹配「${submitted}」的行`}
              </p>
            )}
          </div>
        )}
      </CardBody>
    </Card>
  )
}

// ── 崩溃历史 ────────────────────────────────────────────────────────────────

const KIND_LABEL: Record<string, string> = {
  'crash-report': '崩溃报告',
  'jvm-crash': 'JVM 崩溃日志',
}

/**
 * 单份产物的完整诊断。取不到时说清是「这份已被清理」——列表里仍留着它的摘要，
 * 不能悄悄换成最新那份（那会让用户以为自己点错了）。
 */
function CrashArtifactDetail({ instanceId, fileName }: { instanceId: string; fileName: string }) {
  const query = useCrashArtifact(instanceId, fileName)
  const nowMs = useNow()
  const panelVersion = __APP_VERSION__

  if (query.isLoading) {
    return <p className="text-mcs-xs text-mcs-text-muted">读取中…</p>
  }
  if (queryFailed(query)) {
    return (
      <NoticeBanner variant="warning" icon={TriangleAlert}>
        读取这份产物失败（面板没能取到它），可以稍后重试或直接看服务器目录里的崩溃产物文件。
      </NoticeBanner>
    )
  }
  if (!query.data) {
    return (
      <NoticeBanner variant="warning" icon={TriangleAlert}>
        {fileName} 已不在（日志轮转或手工清理会删掉旧产物），上面列表里的摘要仍然有效。
      </NoticeBanner>
    )
  }
  return <CrashReportView data={query.data} nowMs={nowMs} panelVersion={panelVersion} />
}

/**
 * 崩溃历史一节 = 可选列表 + 选中那份的完整诊断。
 * 诊断呈现复用仪表盘的 `CrashReportView`：同一套解析只有一份渲染实现，两处同源。
 */
function CrashHistorySection({
  failed,
  onRetry,
  instanceId,
  status,
  history,
  nowMs,
}: {
  failed: boolean
  onRetry: () => void
  instanceId: string | null
  status?: InstanceStatus
  history?: CrashArtifactHistory
  nowMs: number
}) {
  const setLastOutputInstanceId = useUiStore((s) => s.setLastOutputInstanceId)
  const [selected, setSelected] = useState<string | null>(null)

  const items = history?.items ?? []
  // 默认看最新一份；选中项已从列表消失（清理/刷新）时回落到最新，不留一个点不中的选中态
  const selectedFile = items.some((i) => i.fileName === selected)
    ? selected
    : (items[0]?.fileName ?? null)

  return (
    // 锚点放在容器上：卡座不声明 id（基座只收它列出的属性），自检里的「看崩溃历史」要能跳到这里
    <div id="crash-history" className="flex flex-col gap-4">
      <Card size="default" className="flex flex-col gap-3">
        <CardHeader className="flex-row items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2">
            <History className="size-4 text-mcs-text-muted" aria-hidden="true" />
            崩溃历史
          </CardTitle>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {history && history.total > 0 && (
              <CountBadge title={`${history.total} 份`}>{history.total}</CountBadge>
            )}
            {instanceId && status?.circuitBreakerTripped && (
              <Button
                size="xs"
                variant="outline"
                onClick={() => setLastOutputInstanceId(instanceId)}
              >
                查看末尾日志
              </Button>
            )}
          </div>
        </CardHeader>
        <CardBody className="flex flex-col gap-3">
          {failed && history && (
            <NoticeBanner variant="warning">
              历史更新失败，显示上次结果。
              <Button size="xs" variant="outline" onClick={onRetry}>
                重试读取崩溃历史
              </Button>
            </NoticeBanner>
          )}
          {!instanceId ? (
            <EmptyState
              icon={History}
              title="未选择服务器"
              hint="崩溃历史按服务器记录，先在顶栏选一个"
            />
          ) : !history && failed ? (
            <NoticeBanner role="alert" variant="error">
              崩溃历史读取失败。
              <Button size="xs" variant="outline" onClick={onRetry}>
                重试读取崩溃历史
              </Button>
            </NoticeBanner>
          ) : !history ? (
            <p className="text-mcs-xs text-mcs-text-muted">读取中…</p>
          ) : history.total === 0 ? (
            <EmptyState
              icon={CircleCheck}
              title="没有读到崩溃记录"
              // 枚举失败与「从未崩溃过」在接口上同形（都是空列表），不能替服务端断言原因
              hint="可能从未崩溃过，也可能是产物目录读不到"
            />
          ) : (
            <>
              <p className="text-mcs-xs text-mcs-text-muted">
                {status ? instanceLabel(status) : instanceId} · 崩溃产物跨面板重启留存
              </p>
              {status?.circuitBreakerTripped && (
                <p className="text-mcs-xs text-mcs-text-muted">
                  历史报告不一定对应触发保护的退出。
                </p>
              )}
              <ul className="flex flex-col gap-1">
                {items.map((item) => (
                  <li key={item.fileName}>
                    {/* 条目即选择器：整块可点；选中态用 tone 的强描边（不只靠颜色，另带 aria-current） */}
                    <button
                      type="button"
                      aria-current={item.fileName === selectedFile ? 'true' : undefined}
                      onClick={() => setSelected(item.fileName)}
                      className={cn(
                        'flex w-full flex-col gap-1 rounded-mcs-sm border p-2 text-left',
                        item.fileName === selectedFile
                          ? TONE_SELECTED_CLASSES
                          : 'border-transparent hover:bg-mcs-state-hover',
                        'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-mcs-focus-ring',
                      )}
                    >
                      <div className="flex flex-wrap items-baseline gap-x-2">
                        <span className="font-mono text-mcs-2xs text-mcs-text-muted">
                          {formatRelativeTime(
                            new Date(item.mtimeMs).toISOString(),
                            nowMs,
                            '时间未知',
                          )}
                        </span>
                        <span className="text-mcs-2xs text-mcs-text-muted">
                          {KIND_LABEL[item.kind] ?? item.kind} · {item.fileName}
                        </span>
                      </div>
                      <p className="text-mcs-sm break-all text-mcs-text-default">
                        {item.reason ?? '未记录原因'}
                      </p>
                      {item.detail && (
                        <p className="truncate text-mcs-xs text-mcs-text-muted" title={item.detail}>
                          {item.detail}
                        </p>
                      )}
                    </button>
                  </li>
                ))}
              </ul>
              {history.hasMore && (
                <p className="text-mcs-xs text-mcs-text-muted">
                  只显示最近 {history.items.length} 份（共 {history.total} 份）
                </p>
              )}
            </>
          )}
        </CardBody>
      </Card>
      {instanceId && selectedFile && (
        <CrashArtifactDetail instanceId={instanceId} fileName={selectedFile} />
      )}
    </div>
  )
}

// ── 面板自身错误 ────────────────────────────────────────────────────────────

/** 复制载荷上限：错误消息可能带长堆栈，避免把剪贴板与粘贴框塞满 */
const COPY_TEXT_MAX = 8000

/** 默认展开几条：错误量级本就低频，超过这个数说明是批量故障，其余折叠后按需看 */
const EXPANDED_LIMIT = 3

const LEVEL_TONES: Record<string, ChipTone> = {
  ERROR: 'error',
  WARN: 'warning',
  INFO: 'info',
}

/**
 * 复制正文：只放日志里的原始内容，不加面板的推断。
 *
 * 截断必须**留痕**：消息体本身可能被切在中间，接收方把半截堆栈当完整堆栈比少几条更难查。
 * 尾部说明放在截断判定之后，否则一段长堆栈会把「只取了最近 N 条」一起挤掉——那是
 * 「这不是全部」的唯一交代。
 */
export function panelErrorsCopyText(data: PanelErrors, panelVersion?: string): string {
  const head = ['MC_Commander 面板错误反馈']
  if (panelVersion) head.push(`面板版本：${panelVersion}`)
  head.push(`日志文件：${data.logFile}`)
  const body = data.entries.map((e) => `[${e.time}] [${e.level}] ${e.message}`)
  const tail = data.hasMore ? [`（只取了最近 ${data.entries.length} 条，更早的见日志文件）`] : []
  const text = [...head, ...body].join('\n')
  const truncated = text.length > COPY_TEXT_MAX
  return [truncated ? `${text.slice(0, COPY_TEXT_MAX)}\n…（正文已截断）` : text, ...tail].join('\n')
}

function PanelErrorsCard() {
  const errorsQuery = useSystemErrors()
  const panelVersion = __APP_VERSION__
  const nowMs = useNow()
  const data = errorsQuery.data
  const [expanded, setExpanded] = useState(false)

  const failed = queryFailed(errorsQuery)
  const entries = data?.available ? data.entries : []
  const visible = expanded ? entries : entries.slice(0, EXPANDED_LIMIT)

  const copy = async () => {
    if (!data) return
    const ok = await copyText(panelErrorsCopyText(data, panelVersion))
    if (ok) toast.success('面板错误日志已复制', { duration: 1500 })
    else toast.error('复制失败，请手动复制')
  }

  return (
    <div id="panel-errors">
      <Card size="default" className="flex flex-col gap-3">
        <CardHeader className="flex-row items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2">
            <FileWarning className="size-4 text-mcs-text-muted" aria-hidden="true" />
            面板自身错误
          </CardTitle>
          {entries.length > 0 && (
            <CountBadge title={`${entries.length} 条`}>{entries.length}</CountBadge>
          )}
        </CardHeader>
        <CardBody className="flex flex-col gap-3">
          <p className="text-mcs-xs text-mcs-text-muted">
            面板自己在运行中记录的错误（不是你服务器的崩溃）。遇到「操作失败但界面没说为什么」时，
            这里通常有原因。
          </p>

          {failed ? (
            // 请求失败要有自己的样子：面板日志读不到时，排障页最该告诉用户的就是这件事
            <NoticeBanner variant="warning" icon={TriangleAlert}>
              读取面板错误日志失败（面板没能取到它）。日志文件本身可能没问题，可稍后重试。
            </NoticeBanner>
          ) : !data ? (
            <p className="text-mcs-xs text-mcs-text-muted">读取中…</p>
          ) : data.readState === 'unreadable' ? (
            // 读不到要说出来：不说的话，用户会把「看不到错误史」读成「面板没出错」
            <NoticeBanner variant="warning" icon={TriangleAlert}>
              面板读不到自己的错误日志（文件存在但读取失败，多为权限或磁盘问题）。这一段看不到
              错误史，不代表面板没出错 —— 可检查 {data.logFile} 的权限。
            </NoticeBanner>
          ) : entries.length === 0 ? (
            <EmptyState
              icon={CircleCheck}
              title="没有读到错误"
              // 契约把「文件不在」与「读不到」分成了两个事实，这里也就敢把话说死
              hint={
                data.readState === 'no-file'
                  ? '面板错误日志还不存在（全新安装的常态）'
                  : '日志文件里没有条目'
              }
            />
          ) : (
            <>
              <ul className="flex flex-col gap-3">
                {visible.map((entry, i) => (
                  <li key={`${entry.time}-${i}`} className="flex flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusPill tone={LEVEL_TONES[entry.level] ?? 'muted'}>
                        {entry.level}
                      </StatusPill>
                      <span className="font-mono text-mcs-2xs text-mcs-text-muted">
                        {formatRelativeTime(entry.time, nowMs, '时间未知')}
                      </span>
                    </div>
                    <pre
                      tabIndex={0}
                      aria-label="面板错误正文"
                      className="max-h-40 overflow-auto rounded-mcs-sm bg-mcs-bg-inset p-2 text-mcs-xs whitespace-pre-wrap text-mcs-text-default focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-mcs-focus-ring"
                    >
                      {entry.message}
                    </pre>
                  </li>
                ))}
              </ul>

              <div className="flex flex-wrap items-center gap-2">
                <Button size="xs" variant="ghost" onClick={() => void copy()}>
                  <ClipboardCopy className="size-3.5" aria-hidden="true" />
                  复制面板错误日志
                </Button>
                {entries.length > EXPANDED_LIMIT && (
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-expanded={expanded}
                    onClick={() => setExpanded((v) => !v)}
                  >
                    {expanded ? '只看最近几条' : `展开其余 ${entries.length - EXPANDED_LIMIT} 条`}
                  </Button>
                )}
              </div>

              {/* 完整日志在哪：自托管的用户要自己 SSH 去看原文时，这是唯一能告诉他路径的地方 */}
              <p
                className="font-mono text-mcs-xs break-all text-mcs-text-muted"
                title={data?.logFile}
              >
                日志文件：{data?.logFile}
              </p>
            </>
          )}
        </CardBody>
      </Card>
    </div>
  )
}

export function DiagnosticsPanel({ targetInstanceId }: { targetInstanceId?: string }): ReactNode {
  const currentInstanceId = useServerStore((s) => s.instanceId)
  const instanceId = targetInstanceId ?? currentInstanceId
  const statusQuery = useInstanceStatus(instanceId)
  const instanceName = statusQuery.data ? instanceLabel(statusQuery.data) : targetInstanceId
  const statsQuery = useSystemStats()
  const historyQuery = useCrashHistory(instanceId)
  const errorsQuery = useSystemErrors()

  const nowMs = useNow()
  const checks = buildChecks({
    instanceId,
    status: statusQuery.data,
    stats: statsQuery.data,
    history: historyQuery.data,
    errors: errorsQuery.data,
    nowMs,
  })

  return (
    <div className="flex flex-col gap-4">
      <Troubleshooting instanceId={instanceId} instanceName={instanceName} />
      <SelfCheckCard
        checks={checks}
        instanceName={instanceName}
        mcVersion={statusQuery.data?.mcVersion}
        panelVersion={__APP_VERSION__}
        nowMs={nowMs}
      />
      <ServerPingCard
        key={`server-ping-${instanceId ?? 'no-instance'}`}
        instanceId={instanceId}
        status={statusQuery.data}
      />
      <ThreadDumpCard
        key={`thread-dump-${instanceId ?? 'no-instance'}`}
        instanceId={instanceId}
        status={statusQuery.data}
      />
      <LogSearchCard key={`log-search-${instanceId ?? 'no-instance'}`} instanceId={instanceId} />
      <CrashHistorySection
        key={instanceId}
        instanceId={instanceId}
        status={statusQuery.data}
        failed={historyQuery.isError}
        onRetry={() => void historyQuery.refetch()}
        history={historyQuery.data}
        nowMs={nowMs}
      />
      <PanelErrorsCard />
    </div>
  )
}
