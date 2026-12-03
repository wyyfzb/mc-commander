/**
 * PropertiesPanel —— server.properties 属性表单
 * - 只读态/编辑态：快照 → 编辑（NoticeBanner + 取消/保存）→ PUT → 需重启项 Dialog 清单 + 可选一键重启
 * - 三分类 FilterChip + 搜索；未知属性自动追加展示（只读，服务端白名单外不可写）
 * - 敏感 9 键锁定（锁图标 + 占位符，tooltip 说明）
 * - 生效方式：常态（可写但非热改 ⇒ 改后需重启）由面板头部信息入口承担，只给热改例外逐项挂
 *   「即时生效」标；入口只读态与编辑态都在，故不必等保存后的 Dialog 才知道要不要重启。
 *   例外标在 xs 以下收起——窄屏逐项挂标会把键名压到 2 字可见，宽度还给键名更重要
 * - 编辑值在组件 state，与 30s 轮询 query data 隔离，无需暂停轮询
 */
import { useMemo, useRef, useState } from 'react'
import { Copy, Check, Lock, Loader2, Pencil, RefreshCw, Save, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Chip } from '@/components/mcs/chip'
import { SearchInput } from '@/components/mcs/search-input'
import { copyText } from '@/lib/clipboard'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { NoticeBanner } from '@/components/mcs/notice-banner'
import { ConfirmDialog } from '@/components/mcs/confirm-dialog'
import { InfoHint } from '@/components/mcs/info-hint'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { toast } from 'sonner'
import { getFriendlyErrorText } from '@/api/errors'
import { INSTANCE_RESTART_SPAWNED } from '@/api/instances'
import {
  buildPropertiesPayload,
  buildUnknownPropertyDef,
  HOT_RELOAD_KEYS,
  SERVER_PROPERTY_DEF_MAP,
  SENSITIVE_PROPERTY_KEYS,
  SENSITIVE_PROPERTY_PLACEHOLDER,
  type PropertyDef,
} from '@/lib/mc-properties'
import { isVersionAtLeast } from '@/lib/mc-version'
import { pickGameruleSet } from '@/lib/mc-gamerules'

/**
 * 服务端已不再读取的 server.properties 键：`since` 起该键失效，`to` 是接管它的游戏规则（null＝无接替项）。
 *
 * 依据（实测，不是抄文档）：同一份含这些键的 server.properties 分别在 1.21.8 与 26.3 上启动，
 * 前四键在 26.3 自己生成的默认键集里已消失、后两键在 1.21.8 就已消失；`pvp` 另有一条直接观测
 * ——properties 写 false 而 26.3 报 `pvp is currently set to true`，即该值已被忽略。26.3 的规则名
 * 取自该版本 `/gamerule` 的实际返回。
 * 不标出来的代价是静默失效：用户改完不生效，面板还说「重启后生效」，比不给改更糟。
 */
const RETIRED_PROPERTY_KEYS: ReadonlyMap<
  string,
  { since: string; to: string | null; toLegacy?: string }
> = new Map([
  // pvp 两代同名；其余三条在 1.21.11 的命名体系换代时改过名（不只是大小写：
  // 旧的「命令方块可用」规则叫 commandBlocksEnabled，新的是 command_blocks_work）
  ['pvp', { since: '1.21.9', to: 'pvp' }],
  [
    'allow-nether',
    {
      since: '1.21.9',
      to: 'allow_entering_nether_using_portals',
      toLegacy: 'allowEnteringNetherUsingPortals',
    },
  ],
  [
    'enable-command-block',
    { since: '1.21.9', to: 'command_blocks_work', toLegacy: 'commandBlocksEnabled' },
  ],
  ['spawn-monsters', { since: '1.21.9', to: 'spawn_monsters', toLegacy: 'spawnMonsters' }],
  ['spawn-animals', { since: '1.21.2', to: null }],
  ['spawn-npcs', { since: '1.21.2', to: null }],
])

/** 该键被服务端弃用后由谁接管（名字已按服务器版本解析） */
interface RetiredProperty {
  since: string
  /** 有接替项、且能在该版本的规则表里查到名字时给出名字 */
  toName: string | null
  /** 是否存在接替项（决定文案走「改由某规则控制」还是「已移除且无替代」） */
  hasSuccessor: boolean
}

/**
 * 接替规则的**真实名字**：候选名逐个到该版本的规则表里查，查到才用。
 *
 * 不能写死名字：这几个键**首次**被弃用的版本是 1.21.9，而那时规则名还是 camelCase
 * （1.21.11 才换成 snake_case）——写死新名会对 1.21.9/1.21.10 点名一条不存在的规则，
 * 比不点名更糟。名字与「游戏规则」标签页取同一来源，两处口径不会互相矛盾。
 */
function successorRuleName(
  info: { to: string | null; toLegacy?: string },
  mcVersion: string | undefined,
): string | null {
  const names = pickGameruleSet(mcVersion ?? '').map((d) => d.name)
  return [info.to, info.toLegacy].find((n): n is string => !!n && names.includes(n)) ?? null
}

/**
 * 该键在当前服务器版本下是否已被服务端弃用。**版本未知时不下结论**（宁可不说，不瞎说）——
 * 与顶栏刷新语义同一取舍：详情未到时只说连接档位，不替服务器断言。
 */
function retiredPropertyOf(name: string, mcVersion: string | undefined): RetiredProperty | null {
  const info = RETIRED_PROPERTY_KEYS.get(name)
  if (!info) return null
  if (!isVersionAtLeast(mcVersion ?? '', info.since, false)) return null
  return {
    since: info.since,
    toName: info.to ? successorRuleName(info, mcVersion) : null,
    hasSuccessor: info.to !== null,
  }
}

const CATEGORY_LABELS: Array<{ value: string; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'gameplay', label: '游戏玩法' },
  { value: 'worldGen', label: '世界生成' },
  { value: 'serverSettings', label: '服务器设置' },
]

/** 保存后需重启项清单行 */
interface RestartItem {
  key: string
  label: string
  oldValue: string
  newValue: string
}

interface PropertiesPanelProps {
  /** 服务端当前属性值（GET /properties，敏感键已掩码） */
  properties: Record<string, string> | undefined
  isLoading: boolean
  /** 保存回调：PUT /properties；返回 restartRequired 键数组（由调用方 mutation 返回） */
  onSave: (payload: Record<string, string>) => Promise<string[]>
  /** 编辑态变化回调（页面级未保存守卫用） */
  onEditingChange?: (editing: boolean) => void
  /** 服务器是否运行中（决定 Dialog 是否展示重启入口） */
  isRunning?: boolean
  /** 重启回调（Dialog 内「立即重启」按钮触发；由页面层注入重启 mutation） */
  onRestart?: () => Promise<void>
  /** 服务器的 MC 版本：判定哪些属性键已被该版本的服务端弃用；未取到时不作版本断言 */
  mcVersion?: string
}

export function PropertiesPanel({
  properties,
  isLoading,
  onSave,
  onEditingChange,
  isRunning = false,
  onRestart,
  mcVersion,
}: PropertiesPanelProps) {
  const [isEditing, setIsEditingState] = useState(false)

  /** 编辑态统一入口（state + 通知页面守卫） */
  const setEditing = (editing: boolean) => {
    setIsEditingState(editing)
    onEditingChange?.(editing)
  }
  const [saving, setSaving] = useState(false)
  /** 编辑态值（键→值；初始=快照） */
  const [edited, setEdited] = useState<Record<string, string>>({})
  /* 与 edited 同值的 ref：保存的 await 返回后要读「此刻」的编辑值，闭包里的 edited 停在发起保存那一帧 */
  const editedRef = useRef<Record<string, string>>({})
  const [snapshot, setSnapshot] = useState<Record<string, string>>({})
  const [category, setCategory] = useState('all')
  const [search, setSearch] = useState('')
  /** 保存后需重启项清单（Dialog 展示用） */
  const [restartItems, setRestartItems] = useState<RestartItem[]>([])
  const [restartDialogOpen, setRestartDialogOpen] = useState(false)
  /** Dialog 内重启确认态 */
  const [confirmRestartOpen, setConfirmRestartOpen] = useState(false)
  const [restarting, setRestarting] = useState(false)
  /** 复制按钮反馈态 */
  const [copied, setCopied] = useState(false)

  /** 完整规则行：已知 66 + 未知追加 */
  const rows = useMemo(() => {
    if (!properties) return []
    const defs: PropertyDef[] = []
    const seen = new Set<string>()
    for (const [key, value] of Object.entries(properties)) {
      if (key === '') continue
      const def = SERVER_PROPERTY_DEF_MAP.get(key) ?? buildUnknownPropertyDef(key, value)
      defs.push(def)
      seen.add(key)
    }
    return defs
  }, [properties])

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase()
    return rows.filter((def) => {
      if (category !== 'all' && def.category !== category) return false
      if (q.length === 0) return true
      return (
        def.name.toLowerCase().includes(q) ||
        def.label.toLowerCase().includes(q) ||
        def.desc.toLowerCase().includes(q)
      )
    })
  }, [rows, category, search])

  /** 编辑值唯一写入口：state 与 ref 必须同值，否则保存往返的判断会读到旧编辑 */
  const applyEdited = (next: Record<string, string>) => {
    editedRef.current = next
    setEdited(next)
  }

  const startEditing = () => {
    if (!properties) return
    setSnapshot({ ...properties })
    applyEdited({ ...properties })
    setEditing(true)
  }

  const cancelEditing = () => {
    applyEdited({})
    setSnapshot({})
    setEditing(false)
  }

  /** 复制需重启项清单为纯文本 */
  const handleCopy = async () => {
    const text = restartItems
      .map((item) => `${item.label}（${item.key}）：${item.oldValue} → ${item.newValue}`)
      .join('\n')
    // copyText 内部降级 execCommand（HTTP 非安全上下文可用）且绝不抛异常
    const ok = await copyText(text)
    if (ok) {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } else {
      toast.error('复制失败，请手动复制')
    }
  }

  /** Dialog 内触发重启（二次确认后执行） */
  const handleRestart = async () => {
    setConfirmRestartOpen(false)
    if (!onRestart) return
    setRestarting(true)
    try {
      await onRestart()
      toast.success(INSTANCE_RESTART_SPAWNED)
      setRestartDialogOpen(false)
    } catch (e) {
      toast.error(`重启失败：${getFriendlyErrorText(e)}`)
    } finally {
      setRestarting(false)
    }
  }

  const save = async () => {
    setSaving(true)
    /* 提交瞬间的编辑值：await 返回后 editedRef 已是「此刻」，两者相比才判得出往返期间的新编辑 */
    const submitted = editedRef.current
    try {
      const payload = buildPropertiesPayload(submitted, snapshot)
      // 已迁出的键服务端不再读取：服务器状态还没返回、行尚未被锁的窗口期里用户可能改过它们，
      // 下发只会拿到 200 却什么也没发生——按「不生效的键不下发」滤掉
      for (const key of Object.keys(payload)) {
        if (retiredPropertyOf(key, mcVersion)) delete payload[key]
      }
      const restartRequired = await onSave(payload)
      // 往返期间又改了值：此时退出编辑会把界面连同这些改动一起丢掉，故留在编辑态提示再次保存。
      // 比对「提交瞬间 vs 此刻」而不是与快照比——改了又改回提交值的那一刻等于没改
      const changedDuringSave = Object.keys({ ...submitted, ...editedRef.current }).some(
        (key) => editedRef.current[key] !== submitted[key],
      )
      if (changedDuringSave) {
        toast.warning('保存成功，但期间有新的修改，请再次保存')
        return
      }
      setEditing(false)
      if (restartRequired.length === 0) {
        toast.success('规则已保存到服务器')
      } else {
        // 构建需重启项清单（快照旧值 → 编辑新值）
        const items: RestartItem[] = restartRequired.map((k) => ({
          key: k,
          label: SERVER_PROPERTY_DEF_MAP.get(k)?.label ?? k,
          oldValue: snapshot[k] ?? '',
          newValue: submitted[k] ?? payload[k] ?? '',
        }))
        setRestartItems(items)
        setRestartDialogOpen(true)
        toast.success(`已保存，${restartRequired.length} 项需重启，查看详情`)
      }
    } catch (e) {
      toast.error(`保存失败：${getFriendlyErrorText(e)}`)
    } finally {
      setSaving(false)
    }
  }

  /** 当前显示值：编辑态取 edited，否则取服务端值 */
  const displayValue = (def: PropertyDef): string =>
    isEditing ? (edited[def.name] ?? snapshot[def.name] ?? '') : (properties?.[def.name] ?? '')

  const setEditValue = (key: string, value: string) => {
    applyEdited({ ...editedRef.current, [key]: value })
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {/* ── 头部：标题 + 编辑/取消/保存 ── */}
      <div className="flex items-center gap-2">
        <span className="text-mcs-sm font-semibold text-mcs-text-default">服务器属性</span>
        <span className="text-mcs-2xs text-mcs-text-muted">server.properties</span>
        <InfoHint label="生效方式说明">
          除标记「即时生效」的属性外，其余可写属性改动后需重启服务器生效
        </InfoHint>
        {!isEditing ? (
          <Button
            variant="outline"
            size="sm"
            className="ml-auto"
            onClick={startEditing}
            disabled={isLoading || !properties}
          >
            <Pencil aria-hidden />
            编辑
          </Button>
        ) : (
          <div className="ml-auto flex items-center gap-1.5">
            <Button variant="ghost" size="sm" onClick={cancelEditing} disabled={saving}>
              <X aria-hidden />
              取消
            </Button>
            <Button size="sm" onClick={() => void save()} disabled={saving}>
              <Save aria-hidden />
              {saving ? '保存中…' : '保存'}
            </Button>
          </div>
        )}
      </div>

      {/* ── 编辑态提示条 ── */}
      {isEditing && (
        <NoticeBanner variant="info">
          编辑模式已开启 — 你可以修改服务器属性，完成后点击「保存」或「取消」
        </NoticeBanner>
      )}

      {/* ── 搜索 + 分类 FilterChip ── */}
      <div className="flex flex-wrap items-center gap-1.5">
        <SearchInput
          value={search}
          onValueChange={setSearch}
          placeholder="搜索属性…"
          aria-label="搜索属性"
          size="sm"
          className="w-56"
        />
        {CATEGORY_LABELS.map((c) => (
          <Chip key={c.value} onClick={() => setCategory(c.value)} selected={category === c.value}>
            {c.label}
          </Chip>
        ))}
      </div>

      {/* ── 需重启项清单 Dialog ── */}
      <Dialog open={restartDialogOpen} onOpenChange={setRestartDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>以下属性需重启后生效</DialogTitle>
            <DialogDescription>
              {isRunning
                ? '这些属性已写入文件，重启服务器后将立即生效'
                : '这些属性已写入文件，将在下次启动服务器时生效'}
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-60 overflow-y-auto">
            {restartItems.map((item) => (
              <div
                key={item.key}
                className="flex items-baseline gap-2 border-b border-mcs-border-subtle px-1 py-1.5 last:border-b-0"
              >
                <span className="shrink-0 text-mcs-xs font-medium text-mcs-text-default">
                  {item.label}
                </span>
                <span className="min-w-0 flex-1 truncate font-mono text-mcs-2xs text-mcs-text-muted">
                  {item.oldValue} <span className="text-mcs-text-default">→</span> {item.newValue}
                </span>
              </div>
            ))}
          </div>
          <DialogFooter className="flex-col gap-2 sm:flex-col">
            <div className="flex w-full items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                className="ml-auto"
                onClick={() => void handleCopy()}
              >
                {copied ? (
                  <Check className="size-3.5" aria-hidden />
                ) : (
                  <Copy className="size-3.5" aria-hidden />
                )}
                {copied ? '已复制' : '复制清单'}
              </Button>
              {isRunning && onRestart && (
                <Button size="sm" disabled={restarting} onClick={() => setConfirmRestartOpen(true)}>
                  {restarting ? (
                    <Loader2 className="size-3.5 animate-spin" aria-hidden />
                  ) : (
                    <RefreshCw className="size-3.5" aria-hidden />
                  )}
                  {restarting ? '重启中…' : '立即重启'}
                </Button>
              )}
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── 重启二次确认 ── */}
      <ConfirmDialog
        open={confirmRestartOpen}
        onOpenChange={setConfirmRestartOpen}
        title="重启服务器"
        description="确定要重启服务器吗？重启期间玩家将断开连接。"
        confirmText="确定重启"
        loading={restarting}
        onConfirm={() => void handleRestart()}
      />

      {/* ── 属性列表 ── */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {isLoading ? (
          <div className="flex flex-col gap-1.5">
            {Array.from({ length: 8 }, (_, i) => (
              <div key={i} className="h-9 rounded-mcs-xs bg-mcs-bg-muted" aria-hidden />
            ))}
          </div>
        ) : filteredRows.length === 0 ? (
          <p className="py-8 text-center text-mcs-xs text-mcs-text-muted">无匹配属性</p>
        ) : (
          <div className="flex flex-col">
            {filteredRows.map((def) => (
              <PropertyRow
                key={def.name}
                def={def}
                value={displayValue(def)}
                isEditing={isEditing}
                onChange={(v) => setEditValue(def.name, v)}
                retired={retiredPropertyOf(def.name, mcVersion)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

/** 单行：键名 + 描述 + 右对齐控件（敏感键锁定/已弃用键锁定/switch/input/dropdown） */
function PropertyRow({
  def,
  value,
  isEditing,
  onChange,
  retired,
}: {
  def: PropertyDef
  value: string
  isEditing: boolean
  onChange: (v: string) => void
  /** 非空＝该键在当前服务端版本已失效（服务端不读它），控件须锁死并给出解释 */
  retired: RetiredProperty | null
}) {
  const isSensitive = SENSITIVE_PROPERTY_KEYS.has(def.name)
  const isHotReload = HOT_RELOAD_KEYS.has(def.name)
  // 可写与可改是两件事：isWritable 问「服务端收不收」，retired 问「服务端现在还读不读」
  const locked = !def.isWritable || !!retired

  return (
    <div
      data-prop={def.name}
      // xs 以下键名与值上下堆叠：行内固定值列 + 长键名（enable-command-network-threshold
      // 这类）会把键名裁到 2-3 字可见——按 scrollWidth-clientWidth 口径实测 320px 26/28 行、
      // 375px 8/28 行被裁。
      // xs 及以上保持行内：该档（480-639px）实测 0 行被裁，而按原计划收窄值列到 112px 反而有害——
      // 160px 的输入/下拉会被压进 112px 列（level-type 下拉 min-content 140px 直接左溢出压进键名区），
      // 收益为 0，故只做堆叠不动列宽
      className="flex flex-col items-stretch gap-1 border-b border-mcs-border-subtle px-2 py-1.5 last:border-b-0 xs:flex-row xs:items-center xs:gap-3"
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span
            data-prop-name
            className="truncate font-mono text-mcs-xs text-mcs-text-default"
            title={def.name}
          >
            {def.name}
          </span>
          {isSensitive && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Lock className="size-3 shrink-0 text-mcs-text-muted" aria-label="敏感属性" />
              </TooltipTrigger>
              <TooltipContent>
                安全敏感项不可通过面板修改，请在服务器上直接编辑 server.properties
              </TooltipContent>
            </Tooltip>
          )}
          {retired && (
            // 解释语句进浮层（成句不得用 2xs，可见行只留这枚入口）——与页头「生效方式说明」同载体
            <InfoHint label="本版本服务端已不再读取此项">
              {!retired.hasSuccessor
                ? `${retired.since} 起服务端已移除这一项，且没有接替它的游戏规则`
                : retired.toName
                  ? `${retired.since} 起服务端不再读取 server.properties 里的这一项，改由游戏规则 ${retired.toName} 控制（见「游戏规则」标签页）`
                  : `${retired.since} 起服务端不再读取 server.properties 里的这一项，改由「游戏规则」标签页里接替它的那条规则控制`}
            </InfoHint>
          )}
          {isHotReload && (
            // 例外才配标识（常态由下方那行说明承担）：320px 下逐项挂标会把键名压到 2 字可见，
            // 故 xs 以下收起标识、把宽度还给键名——窄屏仍需知道规则时看那一行说明
            <span className="hidden shrink-0 rounded-mcs-xs bg-mcs-success-bg-subtle px-1 text-mcs-2xs text-mcs-success-fg xs:inline">
              即时生效
            </span>
          )}
        </div>
        <div className="truncate text-mcs-2xs text-mcs-text-muted" title={def.desc}>
          {def.label} · {def.desc}
        </div>
      </div>

      <div className="flex w-full shrink-0 justify-start xs:w-44 xs:justify-end">
        {isSensitive ? (
          // 敏感键：只读占位符（编辑态也锁定）
          <span className="inline-flex items-center gap-1 rounded-mcs-xs bg-mcs-bg-muted px-2 py-1 font-mono text-mcs-xs text-mcs-text-muted">
            <Lock className="size-3" aria-hidden />
            {SENSITIVE_PROPERTY_PLACEHOLDER}
          </span>
        ) : def.type === 'checkbox' ? (
          <Switch
            checked={value === 'true'}
            disabled={!isEditing || locked}
            onCheckedChange={(checked) => onChange(checked ? 'true' : 'false')}
            aria-label={`${def.label} 开关`}
          />
        ) : def.type === 'dropdown' ? (
          <Select
            value={value || (def.options?.[0] ?? '')}
            onValueChange={onChange}
            disabled={!isEditing || locked}
          >
            <SelectTrigger size="sm" className="w-40 text-mcs-xs" aria-label={`${def.label} 选项`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(def.options ?? []).map((opt) => (
                <SelectItem key={opt} value={opt}>
                  {opt}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <Input
            value={value}
            onChange={(e) => onChange(e.target.value)}
            disabled={!isEditing || locked}
            className="h-7 w-40 font-mono"
            aria-label={`${def.label} 输入`}
          />
        )}
      </div>
    </div>
  )
}
