/**
 * DeployDialog 三步表单面板
 * - 步骤① 服务端类型 5 卡单选 + 版本 Select + fabric/forge loader Select
 * - 步骤② 服务器名称 Input + 内存 Slider（上限为可用量）
 * - 步骤③ 确认摘要 + EULA 同意勾选
 * 纯展示组件：表单状态与派生逻辑留在编排层（deploy-dialog.tsx），经 props 回调上行
 */
import { AlertTriangle, Check, Info } from 'lucide-react'
import { NoticeBanner } from '@/components/mcs/notice-banner'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Slider } from '@/components/ui/slider'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { cn } from '@/lib/utils'
import { formatMemoryForJvm, parseMemoryGB } from '@/lib/instance-memory'
import { TONE_SELECTED_SURFACE_CLASSES } from '@/components/mcs/tone'
import {
  SERVER_TYPES,
  SERVER_TYPE_LABELS,
  recommendedJavaVersion,
  type ServerType,
} from '@/lib/mc-deploy'
import { hasRoomForInstance, type MemoryBudget } from '@/lib/instance-memory'
import { SERVER_TYPE_DESCRIPTIONS, SERVER_TYPE_ICONS } from './constants'
import type { DeployForm } from './types'

interface DeployStepServerProps {
  form: DeployForm
  versions: string[]
  versionsLoading: boolean
  versionsError: boolean
  loaders: string[]
  onTypeChange: (type: ServerType) => void
  onVersionChange: (version: string) => void
  onLoaderChange: (loader: string) => void
}

/** 步骤① 服务端类型 + 版本 + 加载器 */
export function DeployStepServer({
  form,
  versions,
  versionsLoading,
  versionsError,
  loaders,
  onTypeChange,
  onVersionChange,
  onLoaderChange,
}: DeployStepServerProps) {
  return (
    <div className="flex flex-col gap-3">
      {/* 服务端类型 5 卡单选 */}
      <div className="flex flex-col gap-2">
        <Label>服务端类型</Label>
        <RadioGroup
          value={form.type}
          onValueChange={(v) => onTypeChange(v as ServerType)}
          className="grid grid-cols-2 gap-2 sm:grid-cols-3"
        >
          {SERVER_TYPES.map((type) => {
            const selected = form.type === type
            const Icon = SERVER_TYPE_ICONS[type]
            return (
              <label
                key={type}
                className={cn(
                  'relative flex cursor-pointer flex-col gap-0.5 rounded-mcs-sm border px-2.5 py-2 transition-colors',
                  selected
                    ? `${TONE_SELECTED_SURFACE_CLASSES} text-mcs-text-default`
                    : 'border-mcs-border-default text-mcs-text-muted hover:bg-mcs-state-hover',
                )}
              >
                {/* sr-only 让 RadioGroupItem 的文本不可见，但它仍是读屏与键盘的唯一落点：
                    不显式给 aria-label 时可访问名只取自 label 里的文本节点，
                    而本结构把文本放在兄弟 span 里，读屏会读出一个没有名字的单选钮 */}
                <RadioGroupItem
                  value={type}
                  aria-label={`${SERVER_TYPE_LABELS[type]}：${SERVER_TYPE_DESCRIPTIONS[type]}`}
                  className="sr-only"
                />
                {/* 选中态不能只靠描边色差：色弱用户与「悬停高亮」都难以区分，
                    故补一个显式的对勾标记，让「当前选的是哪个」可以被扫读到 */}
                {selected && (
                  <Check
                    className="absolute top-1.5 right-1.5 size-3.5 text-mcs-accent-fg"
                    aria-hidden
                  />
                )}
                <span className="flex items-center gap-1.5 text-mcs-sm">
                  <Icon
                    className={cn(
                      'size-3.5 shrink-0',
                      selected ? 'text-mcs-accent-fg' : 'text-mcs-text-muted',
                    )}
                    aria-hidden
                  />
                  {SERVER_TYPE_LABELS[type]}
                </span>
                <span className="text-mcs-xs text-mcs-text-muted">
                  {SERVER_TYPE_DESCRIPTIONS[type]}
                </span>
              </label>
            )
          })}
        </RadioGroup>
      </div>

      {/* 版本下拉（版本列表就绪后自动回填首个） */}
      <div className="flex flex-col gap-2">
        <Label>Minecraft 版本</Label>
        <Select
          value={form.version}
          onValueChange={onVersionChange}
          disabled={versions.length === 0}
        >
          <SelectTrigger className="w-full" aria-label="选择 Minecraft 版本">
            <SelectValue
              placeholder={
                versionsLoading
                  ? '版本列表加载中…'
                  : versions.length === 0
                    ? '未获取到版本列表'
                    : '请选择版本'
              }
            />
          </SelectTrigger>
          <SelectContent>
            {versions.map((v) => (
              <SelectItem key={v} value={v}>
                {v}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {versionsError && (
          <p className="text-mcs-xs text-mcs-warning-fg">无法获取远程版本列表，使用本地缓存</p>
        )}
        {form.version !== '' && (
          <NoticeBanner variant="info" icon={Info}>
            推荐 Java 版本：{recommendedJavaVersion(form.version)}（服务端会自动检测并使用合适的
            Java 版本）
          </NoticeBanner>
        )}
      </div>

      {/* fabric/forge 加载器下拉（versions 响应带 loaders 时显示） */}
      {loaders.length > 0 && (form.type === 'fabric' || form.type === 'forge') && (
        <div className="flex flex-col gap-2">
          <Label>加载器版本</Label>
          <Select value={form.loader} onValueChange={onLoaderChange}>
            <SelectTrigger className="w-full" aria-label="选择加载器版本">
              <SelectValue placeholder="请选择加载器版本" />
            </SelectTrigger>
            <SelectContent>
              {loaders.map((l) => (
                <SelectItem key={l} value={l}>
                  {l}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}
    </div>
  )
}

interface DeployStepConfigProps {
  form: DeployForm
  budget: MemoryBudget
  /** 推荐值（GB） */
  recommendGB: number
  nameError: string
  onNameChange: (name: string) => void
  onMemoryChange: (memory: string) => void
}

/** 步骤② 服务器名称 + 内存分配 */
export function DeployStepConfig({
  form,
  budget,
  recommendGB,
  nameError,
  onNameChange,
  onMemoryChange,
}: DeployStepConfigProps) {
  const fits = hasRoomForInstance(budget.availableGB)
  /* 只在有别的服务器时渲染，交代余量被谁占走。
     说「分配了」不说「占了」：这是 -Xmx 之和，实测 -Xmx4G 空转服务器 RSS 只有几十 MB */
  const allocatedText =
    budget.otherCount > 0 ? `已有 ${budget.otherCount} 个服务器分配了 ${budget.othersGB} GB` : null
  /* 表单里 memory 是 '2G'/'2560M' 这种 JVM 串；滑块要 GB 数值，解析失败时回落到推荐值。
     上限与推荐都由预算派生，两者同源 */
  const memoryGB = parseMemoryGB(form.memory) ?? recommendGB
  /* max 不低于 min：可用量为 0（内存已分完）时 max<min 会让滑块失效。
     该情形由下方「内存已分完」提示交代 */
  const sliderMax = Math.max(1, Math.floor(budget.availableGB * 2) / 2)
  return (
    <div className="flex flex-col gap-3">
      {/* 服务器名称 */}
      <div className="flex flex-col gap-2">
        <Label htmlFor="deploy-instance-name">服务器名称</Label>
        <Input
          id="deploy-instance-name"
          value={form.name}
          onChange={(e) => onNameChange(e.target.value)}
          placeholder="例如: 我的生存服"
          maxLength={50}
          aria-invalid={nameError !== ''}
          aria-describedby={nameError !== '' ? 'deploy-instance-name-error' : undefined}
        />
        {nameError !== '' && (
          <p id="deploy-instance-name-error" role="alert" className="text-mcs-xs text-mcs-error-fg">
            {nameError}
          </p>
        )}
      </div>

      {/* 分母取本机「还能分配的量」而非整机内存：整机数字对多服务器场景是假的可行空间，
          用户会据此配出一个装不下的量 */}
      <div className="flex flex-col gap-2">
        <Label>内存分配</Label>
        <div className="flex items-baseline gap-2">
          <span className="font-mono text-mcs-xl font-semibold text-mcs-accent-fg">
            {memoryGB} GB
          </span>
          <span className="text-mcs-sm text-mcs-text-muted">
            / 还能分配 {budget.availableGB.toFixed(1)} GB
          </span>
        </div>
        {/* 上限为可用量：拖不到的地方就是不存在的余量。0.5 GB 步进够用户表达「比推荐值省一点」 */}
        <Slider
          aria-label="内存分配"
          min={1}
          max={sliderMax}
          step={0.5}
          value={[memoryGB]}
          onValueChange={([v]) => onMemoryChange(formatMemoryForJvm(v ?? memoryGB))}
        />
        {allocatedText !== null && (
          <p className="text-mcs-xs text-mcs-text-muted">{allocatedText}</p>
        )}
        {fits ? (
          <p className="flex items-center gap-1.5 text-mcs-xs text-mcs-warning-fg">
            <Info className="size-3.5 shrink-0" aria-hidden />
            {/* 只给「该选多少」的判据，不解释推荐值怎么算出来的：8G 已经预填在下拉框里，
                用户看得见这个数，他缺的是「什么时候该改小」——而那正是这半句 */}
            推荐 {recommendGB} GB；这台机器还要再开别的服，就选小一点
          </p>
        ) : (
          <NoticeBanner variant="warning" icon={AlertTriangle}>
            {`内存已分完：整机 ${budget.totalGB.toFixed(1)} GB，${budget.otherCount} 个服务器已分配 ${budget.othersGB} GB，还要留 ${budget.reserveGB} GB 给面板与系统。再开一台会和已有服务器抢内存，轻则卡顿、重则被系统杀掉——建议先卸载不用的服务器，或把某个服务器的内存调小。`}
          </NoticeBanner>
        )}
      </div>
    </div>
  )
}

interface DeployStepConfirmProps {
  form: DeployForm
  loaders: string[]
  eulaAgreed: boolean
  onEulaAgreedChange: (agreed: boolean) => void
}

/** 步骤③ 确认摘要 + EULA 同意（首启闭环：同意后部署完成自动启动；默认不勾） */
export function DeployStepConfirm({
  form,
  loaders,
  eulaAgreed,
  onEulaAgreedChange,
}: DeployStepConfirmProps) {
  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-col gap-2 rounded-mcs-md border border-mcs-border-muted bg-mcs-bg-muted py-1">
        {(
          [
            ['服务端类型', SERVER_TYPE_LABELS[form.type]],
            ['版本', form.version],
            ...(loaders.length > 0 &&
            (form.type === 'fabric' || form.type === 'forge') &&
            form.loader !== ''
              ? [['加载器', form.loader] as const]
              : []),
            ['服务器名称', form.name.trim()],
            ['内存', form.memory],
            ['推荐 Java', recommendedJavaVersion(form.version)],
          ] as const
        ).map(([label, value]) => (
          <div
            key={label}
            className="flex items-center justify-between gap-3 px-3 py-1.5 text-mcs-sm"
          >
            <span className="shrink-0 text-mcs-text-muted">{label}</span>
            <span className="min-w-0 truncate font-mono text-mcs-text-default">{value}</span>
          </div>
        ))}
      </div>

      <div className="flex flex-col gap-1.5">
        <label
          htmlFor="deploy-eula-agree"
          className="flex cursor-pointer items-start gap-2 text-mcs-sm text-mcs-text-default"
        >
          <Checkbox
            id="deploy-eula-agree"
            checked={eulaAgreed}
            onCheckedChange={(v) => onEulaAgreedChange(v === true)}
            className="mt-0.5"
          />
          <span>我已阅读并同意 Minecraft EULA（Mojang 最终用户许可协议）</span>
        </label>
        {/* 未同意时**先说后果**再给出路：EULA 是运行服务器的前置条件，不是可选模式。
            把「你仍可部署」放在「服务器起不来」之前，读起来像一个平级选项，
            用户容易以为只是少个自动启动。 */}
        <p className="pl-6 text-mcs-xs text-mcs-text-muted">
          {eulaAgreed
            ? '同意后写入 eula.txt（eula=true），部署完成后自动启动服务器。'
            : '未同意：服务器无法启动（Mojang 要求）。仍可先部署，稍后在服务器页点「启动」按提示同意即可运行。'}
        </p>
      </div>
    </div>
  )
}
