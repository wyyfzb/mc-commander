import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { defaultFilter } from 'cmdk'
import type { Player } from '@/api/types'
import {
  BellRing,
  CalendarClock,
  CircleAlert,
  CircleHelp,
  CloudUpload,
  FolderOpen,
  Globe,
  History,
  LayoutDashboard,
  LayoutGrid,
  Moon,
  Puzzle,
  RefreshCw,
  ScrollText,
  Server,
  Settings,
  Square,
  Sun,
  Terminal,
  Users,
  type LucideIcon,
} from 'lucide-react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from '@/components/ui/command'
import { useUiStore } from '@/stores/ui'
import { changeThemeFrom, useResolvedTheme } from '@/hooks/use-resolved-theme'
import { queryFailed } from '@/lib/query-phase'
import { useCommandBus } from '@/stores/command-bus'
import { useServerStore } from '@/stores/server'
import { useConnectionStore } from '@/stores/connection'
import { usePlayers } from '@/features/players/queries'
import { usePlayersUiStore } from '@/features/players/store'
import { useCreateBackup } from '@/features/backup/queries'
import { useStopInstance } from '@/hooks/use-instance-stop'
import { usePanelPreferencesStore } from '@/stores/panel-preferences'
import { apiRestartInstance, INSTANCE_RESTART_SPAWNED } from '@/api/instances'
import { getFriendlyErrorText } from '@/api/errors'
import { instanceLabel } from '@/lib/instance-label'
import { queryKeys } from '@/api/queries'
import { iconForCommand } from '@/lib/mc-commands'
import { DEFAULT_COMMAND_PRESETS } from '@/lib/mc-command-presets'
import { ConfirmDialog } from '@/components/mcs/confirm-dialog'

/**
 * CommandPalette —— Cmd+K 全局命令面板
 * 能力：页面跳转 / 主题切换 / 命令域（预设快捷命令经命令总线执行）
 * / 玩家搜索、给予/传送/封禁快捷入口
 * / 服务器操作（重启/备份/停止：破坏性操作二次确认，备份直接执行）
 */

interface PaletteAction {
  label: string
  icon: LucideIcon
  keywords?: string
  /** 右侧路径提示（导航项的落点面包屑；无落点语义的项不设） */
  hint?: string
  run: () => void
}

const PLAYER_LIMIT = 50

function commandScore(value: string, search: string, keywords?: string[]) {
  // 玩家名独立作 value，避免同前缀的在线玩家挤掉精确命中的离线玩家。
  if (value.toLowerCase() === search.toLowerCase()) return 1
  return defaultFilter(value, search, keywords)
}

function PlayerCommands({ players, search }: { players: Player[]; search: string }) {
  const navigate = useNavigate()
  const openPlayerDetail = usePlayersUiStore((s) => s.openPlayerDetail)
  const setOpen = useUiStore((s) => s.setCommandPaletteOpen)
  const candidates = useMemo(
    () =>
      [...players]
        .sort((a, b) => Number(b.isOnline) - Number(a.isOnline))
        .map((p) => {
          const status = `${p.isOnline ? '' : '（离线）'}${p.isOp ? ' · OP' : ''}${p.isBanned || p.isIpBanned ? ' · 已封禁' : ''}`
          return {
            name: p.name,
            label: p.name + status,
            keywords: [
              `${status} 玩家 player ${p.name} ${p.isOnline ? '在线' : '离线'} 封禁 ban 传送 tp 给予 give`,
            ],
          }
        }),
    [players],
  )
  const matches = useMemo(() => {
    if (!search) return candidates.slice(0, PLAYER_LIMIT)
    return candidates
      .map((item) => ({ item, score: commandScore(item.name, search, item.keywords) }))
      .filter(({ score }) => score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, PLAYER_LIMIT)
      .map(({ item }) => item)
  }, [candidates, search])

  return (
    <CommandGroup heading="玩家（点选打开详情）">
      {matches.map(({ name, label, keywords }) => (
        <CommandItem
          key={name}
          value={name}
          keywords={keywords}
          onSelect={() => {
            navigate(`/players?player=${encodeURIComponent(name)}`)
            openPlayerDetail(name)
            setOpen(false)
          }}
        >
          <Users className="size-4" aria-hidden />
          {label}
        </CommandItem>
      ))}
    </CommandGroup>
  )
}

export function CommandPalette() {
  const open = useUiStore((s) => s.commandPaletteOpen)
  const setOpen = useUiStore((s) => s.setCommandPaletteOpen)
  // 输入受控，让新候选先注册，再由 cmdk 选择首项，避免回车命中上一批玩家。
  const [search, setSearch] = useState('')
  if (!open && search) setSearch('')
  const theme = useResolvedTheme()
  const navigate = useNavigate()
  // 双槽消费：仪表盘终端回显优先，否则全局执行器
  const overlayRunner = useCommandBus((s) => s.overlayRunner)
  const baseRunner = useCommandBus((s) => s.baseRunner)
  const commandRunner = overlayRunner ?? baseRunner
  const instanceId = useServerStore((s) => s.instanceId)
  // 展示名走 instanceLabel：状态载荷自带 id，空名/纯空白名回退 id，命令项不会渲染成空白
  const instanceStatus = useServerStore((s) => s.status)
  const instanceName = instanceStatus ? instanceLabel(instanceStatus) : null
  const isInstanceRunning = useServerStore((s) => s.status?.isRunning ?? false)

  // 服务器操作：重启/备份/停止；破坏性操作关面板后二次确认
  const queryClient = useQueryClient()
  const config = useConnectionStore()
  const stopMutation = useStopInstance()
  const createBackupMutation = useCreateBackup(instanceId)
  const [pendingAction, setPendingAction] = useState<{
    action: '重启' | '停止'
    instanceId: string
    instanceName: string
  } | null>(null)
  const [confirmExecuting, setConfirmExecuting] = useState(false)
  const targetChanged = pendingAction !== null && pendingAction.instanceId !== instanceId

  const restartMutation = useMutation({
    mutationFn: async (id: string) => {
      await apiRestartInstance(config, id)
      return id
    },
    onSuccess: (_data, id) => {
      toast.success(INSTANCE_RESTART_SPAWNED)
      void queryClient.invalidateQueries({ queryKey: queryKeys.instance(id) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.instances() })
    },
    onError: (e) => {
      toast.error(`重启失败：${getFriendlyErrorText(e)}`)
    },
  })

  /** 破坏性操作确认回调（面板已关，ConfirmDialog 独立挂载） */
  const executePendingAction = async () => {
    if (!pendingAction || targetChanged || confirmExecuting) return
    setConfirmExecuting(true)
    try {
      const mutation = pendingAction.action === '停止' ? stopMutation : restartMutation
      await mutation.mutateAsync(pendingAction.instanceId)
    } catch {
      // 两个 mutation 的 onError 各自负责失败提示。
    } finally {
      setConfirmExecuting(false)
      setPendingAction(null)
    }
  }

  /** 备份：非破坏性直接执行 */
  const runBackup = async () => {
    try {
      await createBackupMutation.mutateAsync()
      toast.success('备份任务已启动')
    } catch (e) {
      toast.error(`操作失败：${getFriendlyErrorText(e)}`)
    }
  }

  // Cmd/Ctrl+K 全局快捷键；Esc 由 Dialog 自身处理
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        if (useUiStore.getState().mobileNavOpen) useUiStore.getState().setMobileNavOpen(false)
        if (!pendingAction) setOpen(!open)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, pendingAction, setOpen])

  const go = (path: string) => {
    navigate(path)
    setOpen(false)
  }

  const pageActions: PaletteAction[] = [
    {
      label: '仪表盘',
      icon: LayoutDashboard,
      hint: '/dashboard',
      keywords: 'dashboard 首页 状态 终端',
      run: () => go('/dashboard'),
    },
    {
      label: '玩家',
      icon: Users,
      hint: '/players',
      keywords: 'players 玩家列表 封禁 传送',
      run: () => go('/players'),
    },
    {
      label: '世界',
      icon: Globe,
      hint: '/world',
      keywords: 'world 属性 gamelogic 规则',
      run: () => go('/world'),
    },
    {
      label: '文件',
      icon: FolderOpen,
      hint: '/files',
      keywords: 'files 文件管理 编辑器',
      run: () => go('/files'),
    },
    {
      label: '定时任务',
      icon: CalendarClock,
      hint: '/tasks',
      keywords: 'tasks 任务 定时 cron 自动化',
      run: () => go('/tasks'),
    },
    {
      /* 「备份」这个词只归备份页：任务页那条若也带它，用户搜「备份」会落到 cron 列表，
         而他要的是能恢复的时间点列表 */
      label: '备份',
      icon: History,
      hint: '/backups',
      keywords: 'backups 备份 存档 快照 恢复 回滚',
      run: () => go('/backups'),
    },
    {
      label: '插件',
      icon: Puzzle,
      hint: '/plugins',
      keywords: 'plugins 插件市场 modrinth 上传 启用 禁用',
      run: () => go('/plugins'),
    },
    {
      label: '服务器',
      icon: Server,
      hint: '/instances',
      keywords: 'instances 服务器 部署 服务器 服务器管理',
      run: () => go('/instances'),
    },
    {
      /* 与侧栏同名的「服务器总览」：命令面板少这一条，用户按名字搜不到一个明明在侧栏里
         存在的页面，只能以为它没有 */
      label: '服务器总览',
      icon: LayoutGrid,
      hint: '/fleet',
      keywords: 'fleet 全局总览 所有服务器 服务器 对比 一览',
      run: () => go('/fleet'),
    },
    {
      label: '通知设置',
      icon: BellRing,
      hint: '/settings/notifications',
      keywords: 'settings 设置 通知 提醒 偏好 notifications',
      run: () => go('/settings/notifications'),
    },
    {
      label: '操作记录',
      icon: ScrollText,
      hint: '/audit',
      keywords: 'audit 审计日志 操作记录 命令历史',
      run: () => go('/audit'),
    },
    {
      label: '帮助',
      icon: CircleHelp,
      hint: '/help',
      keywords: 'help 帮助 向导 文档 手册 使用说明 怎么用',
      run: () => go('/help'),
    },
    {
      label: '设置',
      icon: Settings,
      hint: '/settings',
      keywords: 'settings 连接 通用 关于',
      run: () => go('/settings'),
    },
  ]

  const themeAction: PaletteAction = {
    label: theme === 'dark' ? '切换到亮色主题' : '切换到暗色主题',
    icon: theme === 'dark' ? Sun : Moon,
    keywords: 'theme 主题 暗色 亮色 dark light',
    run: () => {
      changeThemeFrom(null)
      setOpen(false)
    },
  }

  // 命令域：预设快捷命令。派生自面板偏好而非读一次快照——偏好是异步拉回的，
  // 读一次会把「还没拉回来」的默认值当成用户配置
  const presets = usePanelPreferencesStore(
    (s) => s.remote?.commandPresets ?? DEFAULT_COMMAND_PRESETS,
  )

  // 玩家域：搜索玩家（远程数据），点选打开玩家页详情；cmdk 按 value 过滤
  const playersQuery = usePlayers(open ? instanceId : null)
  /* 取不到玩家列表与「确实没有玩家」在 UI 上都是空列表，必须分开呈现：
     失败时给一条说明项，否则用户搜不到会以为是自己记错了名字 */
  const playersFailed = queryFailed(playersQuery) && playersQuery.data === undefined
  const players = playersQuery.data

  return (
    <>
      <CommandDialog open={open} onOpenChange={setOpen}>
        {/* shadcn 4.x：CommandDialog 仅提供 Dialog 外壳，cmdk 根必须显式包裹 */}
        <Command filter={commandScore}>
          <CommandInput
            value={search}
            onValueChange={setSearch}
            placeholder="输入页面名称或命令…"
          />
          <CommandList>
            <CommandEmpty>未找到匹配项</CommandEmpty>
            <CommandGroup heading="页面">
              {pageActions.map((action) => (
                <CommandItem
                  key={action.label}
                  value={`${action.label} ${action.keywords ?? ''}`}
                  onSelect={action.run}
                >
                  <action.icon className="size-4" aria-hidden />
                  {action.label}
                  {action.hint && <CommandShortcut>{action.hint}</CommandShortcut>}
                </CommandItem>
              ))}
            </CommandGroup>
            {instanceId && players && players.length > 0 && (
              <>
                <CommandSeparator />
                <PlayerCommands players={players} search={search} />
              </>
            )}
            {/* 玩家列表取不到时必须说一句：否则搜玩家名得零结果，会被读成「没有这个玩家」。
                「没有匹配」与「没取到」是两件事，用户据此决定「换个词搜」还是「重试」。

                forceMount 挂 **group** 而非 item：cmdk 按 item 的 value 做模糊匹配，
                本条的 value 是中文句子、而用户搜的是玩家名（`^[A-Za-z0-9_]{3,16}$`），
                匹配分为 0 ⇒ 不挂 group 时它会被过滤掉，正好在最需要它的时刻（用户
                搜不到玩家）消失。cmdk 的 Item 会解构掉自身的 forceMount 而不用于可见性
                判定，可见性取的是 group 上下文，故只有 group 级生效。 */}
            {instanceId && playersFailed && (
              <>
                <CommandSeparator />
                <CommandGroup heading="玩家" forceMount>
                  <CommandItem value="玩家列表加载失败，无法搜索玩家" disabled>
                    <CircleAlert className="size-4 text-mcs-warning-fg" aria-hidden />
                    玩家列表加载失败，无法搜索玩家
                  </CommandItem>
                </CommandGroup>
              </>
            )}
            {commandRunner && presets.length > 0 && (
              <>
                <CommandSeparator />
                <CommandGroup heading="命令">
                  {presets.map((preset) => {
                    const Icon = iconForCommand(preset.split(' ')[0]?.replace('/', '') ?? '')
                    return (
                      <CommandItem
                        key={preset}
                        value={`命令 ${preset}`}
                        onSelect={() => {
                          commandRunner(preset)
                          setOpen(false)
                        }}
                      >
                        <Icon className="size-4" aria-hidden />
                        <span className="font-mono text-mcs-xs">{preset}</span>
                        <Terminal className="ml-auto size-3.5 text-mcs-text-muted" aria-hidden />
                      </CommandItem>
                    )
                  })}
                </CommandGroup>
              </>
            )}
            {instanceId && instanceName && (
              <>
                <CommandSeparator />
                <CommandGroup heading={`服务器操作 · ${instanceName}`}>
                  <CommandItem
                    value={`重启服务器 ${instanceName} restart 重启`}
                    disabled={!isInstanceRunning}
                    onSelect={() => {
                      setOpen(false)
                      setPendingAction({ action: '重启', instanceId, instanceName })
                    }}
                  >
                    <RefreshCw className="size-4 text-mcs-info-fg" aria-hidden />
                    重启服务器 · {instanceName}
                  </CommandItem>
                  <CommandItem
                    value={`备份服务器 ${instanceName} backup 备份 save`}
                    onSelect={() => {
                      setOpen(false)
                      void runBackup()
                    }}
                  >
                    <CloudUpload className="size-4 text-mcs-accent-fg" aria-hidden />
                    备份服务器 · {instanceName}
                  </CommandItem>
                  <CommandItem
                    value={`停止服务器 ${instanceName} stop 停止 shutdown`}
                    disabled={!isInstanceRunning}
                    onSelect={() => {
                      setOpen(false)
                      setPendingAction({ action: '停止', instanceId, instanceName })
                    }}
                  >
                    <Square className="size-4 text-mcs-error-fg" aria-hidden />
                    停止服务器 · {instanceName}
                  </CommandItem>
                </CommandGroup>
              </>
            )}
            <CommandSeparator />
            <CommandGroup heading="外观">
              <CommandItem value={`主题 ${themeAction.keywords ?? ''}`} onSelect={themeAction.run}>
                <themeAction.icon className="size-4" aria-hidden />
                {themeAction.label}
              </CommandItem>
            </CommandGroup>
          </CommandList>
        </Command>
      </CommandDialog>
      {/* 服务器操作二次确认（破坏性：重启/停止；必须在面板 Dialog 外独立挂载：
          面板关闭时其 children 会卸载，嵌套会连带丢掉确认弹窗） */}
      <ConfirmDialog
        open={pendingAction !== null}
        onOpenChange={(o) => {
          if (!o) setPendingAction(null)
        }}
        title={pendingAction ? `${pendingAction.action}服务器` : ''}
        description={
          pendingAction?.action === '重启'
            ? `确定要重启「${pendingAction.instanceName}」吗？重启期间玩家将断开连接。`
            : `确定要停止「${pendingAction?.instanceName ?? ''}」吗？`
        }
        warning={
          targetChanged && !confirmExecuting
            ? '当前服务器已切换，请取消后重新选择操作。'
            : undefined
        }
        confirmDisabled={targetChanged}
        confirmText={pendingAction?.action ?? '确定'}
        danger={pendingAction?.action === '停止'}
        loading={confirmExecuting}
        onConfirm={() => void executePendingAction()}
      />
    </>
  )
}
