/**
 * InstanceSettingsDialog —— 服务器设置弹窗
 * - 字段：内存滑块 maxMemory/minMemory（0.5 GB 步进）+ Aikar Flags 开关
 *   （生成 G1GC 优化参数同步进 jvmArgs 多行输入）+ javaPath 可选输入 + jvmArgs 多行
 * - 预填（新旧兼容）：优先解析服务器旧 startCommand；无则回退结构化字段
 *   （detail.maxMemory / detail.jvmArgs / detail.javaPath，服务端持久化主路径）
 * - 保存调 PUT /instances/:id（白名单 maxMemory/minMemory/jvmArgs/javaPath/autoRestart），成功后 toast +
 *   失效服务器详情查询 + 关闭；遗留 startCommand 服务器保存时一并传 startCommand:null 清除
 *   （否则 jvmArgs 空数组时 start() 回退旧命令，新配置被静默覆盖）
 * - 意外停止自动重启（autoRestart）：本服务器的配置，不是面板偏好；草稿随「保存配置」一起
 *   提交，取消退得回来。服务端 `PUT` 立即改内存态，故它不像内存/JVM 那样要重启才生效
 *   - 说明里必须写出「默认开启」：开关躺着就是开的，用户不知道自己从没设置过它，
 *   也就不会想到这件事是可以关掉的
 * - 弹窗面走基座 bg-popover（全站统一）+ 表单输入实底；token 纪律，禁硬编码
 */
import type { ReactNode } from 'react'
import { useState } from 'react'
import type { LucideIcon } from 'lucide-react'
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Gauge,
  Info,
  Loader2,
  RotateCcw,
  Save,
  Settings,
} from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Switch } from '@/components/ui/switch'
import { Slider } from '@/components/ui/slider'
import { ConfirmDialog } from '@/components/mcs/confirm-dialog'
import { NoticeBanner } from '@/components/mcs/notice-banner'
import { cn } from '@/lib/utils'
import { instanceLabel } from '@/lib/instance-label'
import {
  formatMemoryForJvm,
  hasRoomForInstance,
  memoryBudget,
  parseMemoryGB,
} from '@/lib/instance-memory'
import { getFriendlyErrorText } from '@/api/errors'
import { useRestartPendingStore } from '@/stores/restart-pending'
import { useUpdateInstance } from '../queries'
import type { InstanceStatus, InstanceSummary, InstanceUpdatePayload } from '@/api/types'

// ── 启动命令解析/生成纯函数 ──

/** Aikar 生成的参数名全集（识别并移除旧生成行——参数值随内存变化，不能按整行精确匹配） */
const AIKAR_FLAG_NAMES = [
  '-XX:+UseG1GC',
  '-XX:+ParallelRefProcEnabled',
  '-XX:MaxGCPauseMillis',
  '-XX:+UnlockExperimentalVMOptions',
  '-XX:+DisableExplicitGC',
  '-XX:+AlwaysPreTouch',
  '-XX:G1NewSizePercent',
  '-XX:G1MaxNewSizePercent',
  '-XX:G1HeapRegionSize',
  '-XX:G1ReservePercent',
  '-XX:G1HeapWastePercent',
  '-XX:G1MixedGCCountTarget',
  '-XX:InitiatingHeapOccupancyPercent',
  '-XX:G1MixedGCLiveThresholdPercent',
  '-XX:G1RSetUpdatingPauseTimePercent',
  '-XX:SurvivorRatio',
  '-XX:+PerfDisableSharedMem',
  '-XX:MaxTenuringThreshold',
  '-Dusing.aikars.flags',
  '-Daikars.new.flags',
]

/** 判断参数行是否为 Aikar 生成行（参数名命中，可带 =值 后缀） */
export function isAikarFlagLine(line: string): boolean {
  return AIKAR_FLAG_NAMES.some((n) => line === n || line.startsWith(`${n}=`))
}

/**
 * 按当前内存生成 Aikar Flags，取值为 Aikar 原文（mcflags.emc.gs）的两个分支：
 * -Xmx ≤ 12G 用基准档（30/40、8M、20、15），> 12G 才动其余三个值。
 * 小堆不另设更小的档：基准档本身就是给「12G 或更少」用的，再调小只会让新生代更小、GC 更频。
 */
export function generateAikarFlags(allocMem: number): string[] {
  // 严格大于 12：原文的边界是「12GB or less 不要调整」，恰好 12G 属基准档
  const big = allocMem > 12
  return [
    '-XX:+UseG1GC',
    '-XX:+ParallelRefProcEnabled',
    '-XX:MaxGCPauseMillis=200',
    '-XX:+UnlockExperimentalVMOptions',
    '-XX:+DisableExplicitGC',
    '-XX:+AlwaysPreTouch',
    `-XX:G1NewSizePercent=${big ? '40' : '30'}`,
    `-XX:G1MaxNewSizePercent=${big ? '50' : '40'}`,
    `-XX:G1HeapRegionSize=${big ? '16M' : '8M'}`,
    `-XX:G1ReservePercent=${big ? '15' : '20'}`,
    '-XX:G1HeapWastePercent=5',
    '-XX:G1MixedGCCountTarget=4',
    `-XX:InitiatingHeapOccupancyPercent=${big ? '20' : '15'}`,
    '-XX:G1MixedGCLiveThresholdPercent=90',
    '-XX:G1RSetUpdatingPauseTimePercent=5',
    '-XX:SurvivorRatio=32',
    '-XX:+PerfDisableSharedMem',
    '-XX:MaxTenuringThreshold=1',
    '-Dusing.aikars.flags=https://mcflags.emc.gs',
    '-Daikars.new.flags=true',
  ]
}

export interface ParsedStartCommand {
  /** 未命中 -Xmx 时的默认内存 */
  memory: number
  useAikarFlags: boolean
  jvmArgsTokens: string[]
}

/** 解析既有启动命令：内存 / Aikar 开关 / 附加参数 */
export function parseStartCommand(cmd: string | null | undefined): ParsedStartCommand {
  if (cmd == null || cmd.trim() === '') {
    // 默认不开 Aikar：PaperMC 官方口径是 JVM 17/21+ 先不加 flag 试运行，出现 GC 问题再加。
    // 默认开等于替用户先决定了调优，与他的实际症状无关
    return { memory: 2.0, useAikarFlags: false, jvmArgsTokens: [] }
  }
  let memory = 2.0
  const xmx = cmd.match(/-Xmx(\d+(?:\.\d+)?)(G|M)/)
  if (xmx) {
    const val = parseFloat(xmx[1]!)
    memory = xmx[2] === 'G' ? val : val / 1024
  }
  const useAikar = cmd.includes('aikars')

  // -jar 之前、排除 java/-Xms/-Xmx 及（开关开启时）Aikar 的 -XX/-D 标志
  const tokens = cmd
    .split('-jar')[0]!
    .split(/\s+/)
    .filter((t) => t.length > 0)
  const extraTokens: string[] = []
  for (const tok of tokens) {
    if (tok === 'java') continue
    if (tok.startsWith('-Xms') || tok.startsWith('-Xmx')) continue
    if (useAikar && (tok.startsWith('-XX:') || tok.startsWith('-XX+') || tok.startsWith('-D'))) {
      continue
    }
    extraTokens.push(tok)
  }
  return { memory, useAikarFlags: useAikar, jvmArgsTokens: extraTokens }
}

// ── 组件 ──────────────────────────────────────────────────────────

export interface InstanceSettingsDialogProps {
  instance: InstanceSummary
  /** 服务器详情（GET /instances/:id 结果；含 startCommand/jvmArgs/javaPath/内存，缺失时用默认值） */
  detail: InstanceStatus | undefined
  /** 其他服务器已分配的 -Xmx（不含本服务器） */
  othersMemory?: readonly (string | number | null | undefined)[]
  /** 关闭回调（保存成功后同样触发） */
  onOpenChange: (open: boolean) => void
}

/** 多行输入 → 参数行数组（去空行、去首尾空白） */
function splitLines(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
}

/** Aikar 开关同步：开启按当前内存重新生成（替换旧生成行、保留自定义行），关闭仅移除生成行 */
function syncAikar(lines: string[], useAikar: boolean, allocMem: number): string[] {
  const kept = lines.filter((l) => !isAikarFlagLine(l))
  return useAikar ? [...kept, ...generateAikarFlags(allocMem)] : kept
}

/**
 * 保存结果文案：按**实际改了哪一类**分说。
 *
 * 启动配置需要重启服务器。自动重启偏好保存后立即应用，但服务器反复退出时会暂停。
 * 逐字未变时不宣称「已修改」——那会诱导一次无必要重启（保存按钮不判 dirty，原样保存也会走到这里）。
 */
function savedToastText(
  configDirty: boolean,
  autoRestartDirty: boolean,
  autoRestartNext: boolean,
  circuitBreakerTripped: boolean,
): string {
  const autoRestartText = autoRestartDirty
    ? autoRestartNext && circuitBreakerTripped
      ? '已保存设置，自动重启仍暂停'
      : `自动重启已${autoRestartNext ? '开启' : '关闭'}，立即生效`
    : null
  const configRestartText = configDirty ? '启动配置重启服务器后生效' : null

  if (autoRestartText) {
    return configRestartText ? `${autoRestartText}；${configRestartText}` : autoRestartText
  }
  if (configRestartText) return '启动配置已保存，重启服务器后生效'
  return '设置已保存（与之前一致，无需重启）'
}

/**
 * 设置行：图标 + 标题/说明 + 右侧控件的三栏行，弹窗内两处开关共用这一份配方
 * （行高、描边、内距只有一处声明——改一处即同时作用于两行）。
 * 圆角取 sm 而非卡片档 md：它是弹窗内的设置行，不是卡片面（卡片面配方归 components/mcs/card）。
 * 图标是否处于「亮起」态由调用点给：两行的亮灭跟随各自的开关，着色语义留在调用侧。
 */
function SettingsRow({
  icon: Icon,
  iconClassName,
  title,
  description,
  control,
}: {
  icon: LucideIcon
  iconClassName?: string
  title: string
  description: string
  control: ReactNode
}) {
  return (
    <div className="flex items-center gap-3 rounded-mcs-sm border border-mcs-border-muted bg-mcs-bg-default px-3 py-2">
      <Icon className={cn('size-4 shrink-0', iconClassName)} aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="text-mcs-sm font-semibold text-mcs-text-default">{title}</p>
        <p className="text-mcs-xs text-mcs-text-muted">{description}</p>
      </div>
      {control}
    </div>
  )
}

export function InstanceSettingsDialog({
  instance,
  detail,
  othersMemory,
  onOpenChange,
}: InstanceSettingsDialogProps) {
  const updateMutation = useUpdateInstance()
  const markPending = useRestartPendingStore((s) => s.markPending)

  // ── 意外停止自动重启：本服务器的配置，草稿随「保存配置」落库（拨了就落库会让「取消」退不回来）。
  //    detail 缺失时不当成默认 true——读不到 ≠ 已开启 ──
  const [autoRestartDraft, setAutoRestartDraft] = useState<boolean | null>(null)
  const autoRestartKnown = detail !== undefined
  const autoRestart = autoRestartDraft ?? detail?.autoRestart
  /** 脏 = 草稿与服务端现值不等；detail 缺失时无现值可比，恒 false（不提交） */
  const autoRestartDirty = autoRestartDraft !== null && autoRestartDraft !== detail?.autoRestart

  // ── 初始预填（挂载即打开：父组件条件渲染保证服务器切换时重置）──
  const [initial] = useState(() => {
    const parsed = parseStartCommand(detail?.startCommand)
    // 旧 startCommand 优先（旧服务器兼容）；无则回退结构化持久化字段
    const memory =
      detail?.startCommand != null && detail.startCommand.trim() !== ''
        ? parsed.memory
        : (parseMemoryGB(detail?.maxMemory) ?? 2.0)
    const useAikar =
      detail?.startCommand != null && detail.startCommand.trim() !== ''
        ? parsed.useAikarFlags
        : (detail?.jvmArgs?.some(isAikarFlagLine) ?? false)
    const jvmArgsInit =
      detail?.startCommand != null && detail.startCommand.trim() !== ''
        ? parsed.jvmArgsTokens
        : (detail?.jvmArgs ?? [])
    return {
      memory,
      useAikar,
      // 仅开关开启时同步生成，关闭时原样保留解析出的附加参数
      jvmArgsText: useAikar
        ? syncAikar(jvmArgsInit, true, memory).join('\n')
        : jvmArgsInit.join('\n'),
      javaPath: detail?.javaPath ?? '',
    }
  })

  const [allocatedMemory, setAllocatedMemory] = useState(initial.memory)
  const [useAikarFlags, setUseAikarFlags] = useState(initial.useAikar)
  const [jvmArgsText, setJvmArgsText] = useState(initial.jvmArgsText)
  const [javaPath, setJavaPath] = useState(initial.javaPath)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false)

  /** 启动配置四条是否偏离初始值（不含自动重启——它立即生效，见 savedToastText） */
  const javaPathTrimmed = javaPath.trim()
  const javaChanged = (javaPathTrimmed || 'java') !== (initial.javaPath.trim() || 'java')
  const configDirty =
    allocatedMemory !== initial.memory ||
    useAikarFlags !== initial.useAikar ||
    jvmArgsText !== initial.jvmArgsText ||
    javaChanged

  // 脏状态：弹窗里**任何**一项偏离服务端现值（启动配置 + 自动重启）。
  // 任何一项若不算进来，「拨了开关直接关闭」既不提示、也没人提醒它还没落库
  const dirty = configDirty || autoRestartDirty

  /* totalMemory 缺失（<=1）按 16 兜底，与部署向导同一默认值。
     用整机内存当滑块上限会显示出一个给不出来的数：两个 4G 服务器并存时仍能拖到 16 */
  const machineTotalGB = detail && detail.totalMemory > 1 ? detail.totalMemory : 16
  const budget = memoryBudget(machineTotalGB, othersMemory ?? [])
  const totalMax = Math.max(budget.availableGB, initial.memory, 1)
  const overCommitted = !hasRoomForInstance(budget.availableGB)
  const jvmArgsLines = splitLines(jvmArgsText)
  const startMem = Math.min(Math.max(allocatedMemory / 2, 1), allocatedMemory)

  const handleMemoryChange = (mem: number) => {
    setAllocatedMemory(mem)
    // 内存档位影响 G1NewSizePercent 等生成行 → 同步重生成
    setJvmArgsText((t) => syncAikar(splitLines(t), useAikarFlags, mem).join('\n'))
  }

  const handleToggleAikar = (on: boolean) => {
    setUseAikarFlags(on)
    setJvmArgsText((t) => syncAikar(splitLines(t), on, allocatedMemory).join('\n'))
  }

  /** 生成的启动命令预览（与提交的结构化配置一致：javaPath + -Xms/-Xmx + jvmArgs + -jar server.jar nogui） */
  const startCommandPreview = [
    javaPath.trim() === '' ? 'java' : javaPath.trim(),
    `-Xms${formatMemoryForJvm(startMem)}`,
    `-Xmx${formatMemoryForJvm(allocatedMemory)}`,
    ...jvmArgsLines,
    '-jar',
    'server.jar',
    'nogui',
  ].join(' ')

  const handleSave = async () => {
    if (isSaving) return
    const payload: InstanceUpdatePayload = {
      maxMemory: formatMemoryForJvm(allocatedMemory),
      minMemory: formatMemoryForJvm(startMem),
      jvmArgs: jvmArgsLines,
    }
    // 遗留 startCommand 服务器：保存结构化配置时显式清除旧命令（startCommand:null）——否则
    // jvmArgs 为空数组时 start() 回退旧 startCommand，新内存配置被静默覆盖
    if (detail?.startCommand != null && detail.startCommand.trim() !== '') {
      payload.startCommand = null
    }
    // 不改路径时不重新探测 Java；清空自定义路径需要显式通知服务端恢复默认。
    if (javaChanged) {
      payload.javaPath = javaPathTrimmed
    }
    /* 自动重启随整包提交：服务端 PUT 立即改内存态，不像内存/JVM 那样要重启才生效。
       只在真的偏离现值时才带上——读不到现值时 autoRestartDirty 恒 false，不会把「不知道」写成 false */
    if (autoRestartDirty && autoRestart !== undefined) {
      payload.autoRestart = autoRestart
    }
    setIsSaving(true)
    try {
      const updated = await updateMutation.mutateAsync({ instanceId: instance.id, payload })
      /* 只有启动配置要重启才生效；自动重启改的是服务端内存态，不置「待重启」 */
      if (configDirty) markPending(instance.id)
      toast.success(
        savedToastText(
          configDirty,
          autoRestartDirty,
          autoRestart === true,
          updated.circuitBreakerTripped,
        ),
      )
      onOpenChange(false)
    } catch (e) {
      toast.error(`保存失败：${getFriendlyErrorText(e)}`)
      setIsSaving(false)
    }
  }

  // 几何随 ui/input 基座，只保留 accent 焦点语义（启动配置项的「可写」视觉线索）
  const accentFocus = 'focus-visible:border-mcs-accent-border focus-visible:ring-mcs-accent-border'

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        /* 保存中不接受关闭：在途写入照样落库，放行会让确认框的「改动将丢失」变成假话 */
        if (!open && isSaving) return
        if (!open && dirty) {
          setCloseConfirmOpen(true)
        } else if (!open) {
          onOpenChange(false)
        }
      }}
    >
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader className="flex-row items-center gap-3 space-y-0">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-mcs-sm bg-mcs-accent-bg-subtle text-mcs-accent-fg">
            <Settings className="size-4.5" aria-hidden />
          </span>
          <div className="min-w-0">
            <DialogTitle className="text-mcs-xl font-semibold text-mcs-text-default">
              服务器设置
            </DialogTitle>
            <DialogDescription className="truncate text-mcs-xs text-mcs-text-muted">
              {instanceLabel(instance)}
            </DialogDescription>
          </div>
        </DialogHeader>

        <div className="flex flex-col gap-4">
          {/* ── 内存分配滑块（0.5 GB 步进）── */}
          <div className="flex flex-col gap-1.5">
            <span className="text-mcs-lg font-semibold text-mcs-text-default">内存分配</span>
            <p>
              <span className="font-mono text-mcs-xl font-semibold text-mcs-accent-fg">
                {allocatedMemory.toFixed(1)} GB
              </span>
              <span className="ml-1 text-mcs-sm text-mcs-text-muted">
                {/* 超卖时显示 0 会和滑块上仍停在 4G 的手柄自相矛盾：
                    改成「已无余量」，说的是「不该再加」而不是「现值错了」 */}
                {overCommitted ? '/ 已无余量可分' : `/ 最多 ${budget.availableGB.toFixed(1)} GB`}
              </span>
            </p>
            <Slider
              aria-label="内存分配"
              min={1}
              max={totalMax}
              step={0.5}
              value={[allocatedMemory]}
              onValueChange={([v]) => handleMemoryChange(v!)}
            />
            {/* 只在「滑块拖不到底」时解释为什么：此时用户会本能地怀疑上限算错了。
                没有别的服务器占内存时上限 = 整机减保留，报整机与保留等于让他自己相减，
                而他要的信息（最多能拖到几）上面那行已经给了 */}
            {budget.otherCount > 0 && (
              <p className="text-mcs-xs text-mcs-text-muted">
                {`这台最多只能分到 ${budget.availableGB.toFixed(1)} GB：其他 ${budget.otherCount} 个服务器已分配 ${budget.othersGB} GB`}
              </p>
            )}
            {overCommitted && (
              <NoticeBanner variant="warning" icon={AlertTriangle}>
                这台机器已经没有余量可分了。再把内存调大会和已有服务器抢内存，轻则卡顿、重则被系统杀掉——建议先把不用的服务器卸载，或把它的内存调小。
              </NoticeBanner>
            )}
          </div>

          {/* ── JVM 优化开关：说明写「什么时候该开」而不是参数名——服主判断不了
                「G1GC 停顿」是什么，但能判断「服务器卡不卡」 ── */}
          <SettingsRow
            icon={Gauge}
            iconClassName={useAikarFlags ? 'text-mcs-accent-fg' : 'text-mcs-text-muted'}
            title="JVM 优化 (Aikar's Flags)"
            description="玩家说卡、面板上 TPS 长期偏低时再打开；现代 Java 的默认参数通常够用"
            control={
              <Switch
                checked={useAikarFlags}
                onCheckedChange={handleToggleAikar}
                aria-label="JVM 优化 (Aikar's Flags)"
              />
            }
          />

          {/* ── 意外停止后自动重启：紧接 JVM 优化，因为改完内存/参数之后紧接着要决定
                「崩了要不要自己起来」——调优与自愈是同一轮「让它稳定跑」的动作。
                说明里必须写出「默认开启」：开关躺着就是开的，用户不知道自己从没设过它，
                也就不会想到这件事可以关（调试期正是要关掉它，否则崩溃被自动掩盖） ── */}
          <SettingsRow
            icon={RotateCcw}
            iconClassName={autoRestart ? 'text-mcs-accent-fg' : 'text-mcs-text-muted'}
            title="意外停止后自动重启"
            description={
              detail?.circuitBreakerTripped
                ? '服务器反复退出，自动重启已暂停。'
                : '服务器意外退出后自动重启，新建服务器默认开启。手动停止不会触发。'
            }
            control={
              /* 读不到详情时给「状态未知」而不是开关：`?? true` 会把「读不到」显示成
                 「已开启」，用户会以为崩溃后真会自动重启——那是肯定式假信息 */
              autoRestartKnown && autoRestart !== undefined ? (
                <Switch
                  checked={autoRestart}
                  onCheckedChange={setAutoRestartDraft}
                  aria-label="意外停止后自动重启"
                />
              ) : (
                <span className="shrink-0 text-mcs-xs text-mcs-text-muted">状态未知</span>
              )
            }
          />

          {/* ── 高级参数（启动命令 + javaPath + jvmArgs + 参数说明）：默认收起。
                这些是「出了问题时才需要看」的内容，常驻会让弹窗读起来像一份调优手册，
                而打开这个弹窗的多数人只是想改一下内存 ── */}
          <div className="flex flex-col gap-1.5">
            <button
              type="button"
              onClick={() => setShowAdvanced((s) => !s)}
              aria-expanded={showAdvanced}
              className="flex cursor-pointer items-center gap-1 self-start rounded-mcs-sm text-mcs-sm font-medium text-mcs-text-muted transition-colors hover:bg-mcs-state-hover hover:text-mcs-text-default"
            >
              {showAdvanced ? (
                <ChevronUp className="size-4" aria-hidden />
              ) : (
                <ChevronDown className="size-4" aria-hidden />
              )}
              高级参数
            </button>
            <p className="text-mcs-xs text-mcs-text-muted">
              不动这里也能正常用；要换 Java、加自定义参数或核对实际启动命令时再展开。
            </p>
          </div>

          {showAdvanced && (
            <div className="flex flex-col gap-4">
              {/* 实际启动命令：只在展开高级参数时出现，回答「我到底会用什么命令启动它」 */}
              <div className="flex flex-col gap-1.5">
                <span className="text-mcs-xs font-semibold text-mcs-text-muted">实际启动命令</span>
                <pre className="w-full overflow-x-auto whitespace-pre-wrap break-all rounded-mcs-sm border border-mcs-border-muted bg-mcs-bg-inset p-3 font-mono text-mcs-xs text-mcs-accent-fg">
                  {startCommandPreview}
                </pre>
                <p className="text-mcs-xs text-mcs-text-muted">
                  内存上限与上面的参数会自动拼进来，无需手工维护这份命令。
                </p>
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-mcs-xs font-medium text-mcs-text-muted">
                  Java 路径（可选）
                </span>
                <Input
                  value={javaPath}
                  onChange={(e) => setJavaPath(e.target.value)}
                  aria-label="Java 路径（可选）"
                  placeholder="java"
                  className={accentFocus}
                />
                <p className="text-mcs-xs text-mcs-text-muted">
                  留空或填 java 使用系统默认；指定路径时，请使用面板可识别的 Java 安装（如 JAVA_HOME
                  下的启动器）。
                </p>
              </div>

              {/* JVM 参数多行输入（服务端 start() 白名单：仅 -X/-D 前缀、-jar 与 nogui） */}
              <div className="flex flex-col gap-1.5">
                <span className="text-mcs-xs font-medium text-mcs-text-muted">
                  JVM 参数（每行一个）
                </span>
                <Textarea
                  value={jvmArgsText}
                  onChange={(e) => setJvmArgsText(e.target.value)}
                  aria-label="JVM 参数（每行一个）"
                  rows={5}
                  placeholder={'每行一个 JVM 参数，例如：\n-Xmx4G\n-XX:+UseG1GC'}
                  className={cn(accentFocus, 'min-h-24 resize-y font-mono')}
                />
                <p className="text-mcs-xs text-mcs-text-muted">
                  仅支持 -X/-D 前缀参数、-jar 与 nogui；-jar 路径需位于服务器目录内
                </p>
              </div>

              {/* 参数说明（逐行展示实际提交的参数） */}
              <NoticeBanner variant="info" form="card">
                <p className="flex items-center gap-1.5 text-mcs-xs font-semibold">
                  <Info className="size-3.5" aria-hidden />
                  参数说明
                </p>
                <p className="mt-1 text-mcs-xs text-mcs-text-muted">
                  只看结论就够：不动这些参数，服务器也能正常启动
                </p>
                <dl className="mt-1.5 flex flex-col gap-1">
                  {(
                    [
                      [`-Xms${formatMemoryForJvm(startMem)}`, '初始堆内存（自动设为最大值的一半）'],
                      [
                        `-Xmx${formatMemoryForJvm(allocatedMemory)}`,
                        '最大堆内存（根据滑块值决定）',
                      ],
                      ['-jar server.jar', '指定服务器 JAR 文件'],
                      ['nogui', '禁用图形界面'],
                      ...jvmArgsLines.map((arg) => [arg, '自定义 JVM 参数'] as [string, string]),
                    ] as [string, string][]
                  ).map(([arg, desc]) => (
                    <div key={arg} className="flex items-baseline gap-2">
                      <dt
                        className="w-30 shrink-0 truncate font-mono text-mcs-xs text-mcs-accent-fg"
                        title={arg}
                      >
                        {arg}
                      </dt>
                      <dd className="min-w-0 flex-1 text-mcs-xs text-mcs-text-muted">{desc}</dd>
                    </div>
                  ))}
                </dl>
              </NoticeBanner>
            </div>
          )}
        </div>

        {/* ── 底部操作：取消 / 保存配置 ── */}
        <div className="flex gap-3">
          <Button
            variant="outline"
            className="flex-1"
            disabled={isSaving}
            onClick={() => {
              if (dirty) {
                setCloseConfirmOpen(true)
              } else {
                onOpenChange(false)
              }
            }}
          >
            取消
          </Button>
          {/* detail 未就绪时禁用保存：弹窗预填的是默认值，保存会静默覆盖真实持久化配置 */}
          <Button
            className="flex-1"
            disabled={isSaving || detail === undefined}
            onClick={() => void handleSave()}
            title={detail === undefined ? '服务器详情加载中，暂不可保存' : undefined}
          >
            {isSaving ? <Loader2 className="animate-spin" aria-hidden /> : <Save aria-hidden />}
            {isSaving ? '保存中...' : '保存配置'}
          </Button>
        </div>
      </DialogContent>

      {/* ── 脏状态关闭确认 ──
          弹窗里每一个可编辑项都参与这条判据，不为任何一项写豁免说明——
          需要一句话解释的交互，用户就无法从界面本身推断行为 */}
      <ConfirmDialog
        open={closeConfirmOpen}
        onOpenChange={(open) => !open && setCloseConfirmOpen(false)}
        title="未保存的更改"
        description="上面有未保存的更改，关闭后这些改动将丢失。"
        confirmText="不保存"
        cancelText="继续编辑"
        onConfirm={() => {
          setCloseConfirmOpen(false)
          onOpenChange(false)
        }}
      />
    </Dialog>
  )
}
