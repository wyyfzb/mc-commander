import {
  AlertCircle,
  Archive,
  Clock,
  Hourglass,
  Play,
  Power,
  RefreshCw,
  Square,
  Terminal,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'
import { InfoHint } from '@/components/mcs/info-hint'
import { StatusPill } from '@/components/mcs/status-pill'
import { toneClasses } from '@/components/mcs/tone'
import { EmptyState } from '@/components/mcs/empty-state'
import { Card } from '@/components/mcs/card'
import {
  TASK_TYPE_LABELS,
  TASK_TYPE_TONES,
  formatNextRunCountdown,
  formatTaskDate,
} from '@/lib/mc-deploy'
import { useNow } from '@/hooks/use-now'
import { cronDescription } from '@/lib/mc-cron'
import type { ScheduledTask } from '@/api/types'

export interface TaskListProps {
  tasks: ScheduledTask[]
  isLoading: boolean
  runningTaskId: number | null
  onToggle: (task: ScheduledTask, enabled: boolean) => void
  onRunNow: (task: ScheduledTask) => void
  onEdit: (task: ScheduledTask) => void
  onDelete: (task: ScheduledTask) => void
  onNewTask: () => void
}

const TASK_ICONS = {
  restart: RefreshCw,
  backup: Archive,
  command: Terminal,
  start: Power,
  stop: Square,
} satisfies Record<ScheduledTask['type'], typeof Clock>

// 舍入和过期判定由公共倒计时决定，列表只展开单位。
function countdown(iso: string | null, now: number) {
  return formatNextRunCountdown(iso, now)
    ?.replace(/ 0[hm]/, '')
    .replace('d', '天')
    .replace('h', '小时')
    .replace('m', '分钟')
    .replaceAll(' ', '')
}

const LAST_RUN_STATUS: Record<
  ScheduledTask['lastRunStatus'],
  { text: string; label: string } | null
> = {
  success: { text: 'text-mcs-success-fg', label: '成功' },
  failed: { text: 'text-mcs-error-fg', label: '失败' },
  skipped: { text: 'text-mcs-warning-fg', label: '跳过' },
  never: null,
}

/** 按时间挑一条任务：下次执行取最早、最近执行取最晚，方向不能共用 */
function pickTask(
  tasks: ScheduledTask[],
  pick: (task: ScheduledTask) => string | null,
  mode: 'earliest' | 'latest',
  after = Number.NEGATIVE_INFINITY,
): ScheduledTask | null {
  let best: ScheduledTask | null = null
  let bestAt = mode === 'earliest' ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY
  for (const task of tasks) {
    const iso = pick(task)
    if (iso === null) continue
    const at = Date.parse(iso)
    if (Number.isNaN(at) || at <= after) continue
    if (mode === 'earliest' ? at >= bestAt : at <= bestAt) continue
    best = task
    bestAt = at
  }
  return best
}

export function TaskList({
  tasks,
  isLoading,
  runningTaskId,
  onToggle,
  onRunNow,
  onEdit,
  onDelete,
  onNewTask,
}: TaskListProps) {
  // 列表共用一个分钟时钟，避免各行倒计时跨分钟错位。
  const now = useNow()
  const enabledTasks = tasks.filter((task) => task.isEnabled)
  const enabledCount = enabledTasks.length
  const nextTask = pickTask(enabledTasks, (task) => task.nextRunAt, 'earliest', now)
  const lastTask = pickTask(tasks, (task) => task.lastRunAt, 'latest')
  const hasExpiredSchedule =
    !nextTask &&
    enabledTasks.some((task) => task.nextRunAt !== null && Date.parse(task.nextRunAt) <= now)
  const nextRunLabel = nextTask
    ? countdown(nextTask.nextRunAt, now)
    : hasExpiredSchedule
      ? '已过期'
      : enabledCount > 0
        ? '未排期'
        : '无启用任务'
  const lastRunMeta = lastTask ? LAST_RUN_STATUS[lastTask.lastRunStatus] : null
  return (
    <Card as="div" size="flush" className="@container overflow-hidden">
      {isLoading ? (
        <div data-testid="task-skeletons" className="space-y-1 p-4" aria-label="加载任务中">
          {Array.from({ length: 4 }, (_, i) => (
            <div key={i} className="flex items-center gap-3 py-2">
              <Skeleton className="size-9 shrink-0" />
              <div className="min-w-0 flex-1 space-y-1.5">
                <Skeleton className="h-4 w-1/3" />
                <Skeleton className="h-3 w-2/3" />
              </div>
            </div>
          ))}
        </div>
      ) : tasks.length === 0 ? (
        <EmptyState
          icon={Clock}
          title="暂无定时任务"
          hint="创建定时任务以自动执行重启、备份等操作"
          action={{ label: '新建任务', onClick: onNewTask }}
          actionVariant="greenFilled"
        />
      ) : (
        <>
          <dl
            data-testid="task-summary"
            className="grid grid-cols-[auto_auto_auto] items-start justify-between gap-3 border-b border-mcs-border-muted px-4 py-3 text-mcs-xs text-mcs-text-muted @4xl:flex @4xl:justify-start @4xl:gap-8"
          >
            <div className="flex flex-col gap-1 @4xl:flex-row @4xl:items-baseline @4xl:gap-2">
              <dt>启用中</dt>
              <dd className="mcs-num text-mcs-md text-mcs-text-default">
                {enabledCount}/{tasks.length}
              </dd>
            </div>
            <div className="flex flex-col gap-1 @4xl:flex-row @4xl:items-baseline @4xl:gap-2">
              <dt>下次执行</dt>
              <dd className="text-mcs-md font-semibold text-mcs-text-default">{nextRunLabel}</dd>
              {nextTask && <dd className="wrap-anywhere">{nextTask.name}</dd>}
            </div>
            <div className="flex flex-col gap-1 @4xl:flex-row @4xl:items-baseline @4xl:gap-2">
              <dt>最近执行</dt>
              <dd className="flex flex-wrap items-baseline gap-1.5">
                <span className="mcs-num text-mcs-sm text-mcs-text-default">
                  {lastTask ? formatTaskDate(lastTask.lastRunAt) : '从未'}
                </span>
                {lastRunMeta && <span className={lastRunMeta.text}>{lastRunMeta.label}</span>}
              </dd>
              {lastTask && <dd className="wrap-anywhere">{lastTask.name}</dd>}
            </div>
          </dl>
          <div className="divide-y divide-mcs-border-muted">
            {tasks.map((task) => (
              <TaskRow
                key={task.id}
                task={task}
                now={now}
                running={runningTaskId === task.id}
                onToggle={onToggle}
                onRunNow={onRunNow}
                onEdit={onEdit}
                onDelete={onDelete}
              />
            ))}
          </div>
        </>
      )}
    </Card>
  )
}

function TaskRow({
  task,
  now,
  running,
  onToggle,
  onRunNow,
  onEdit,
  onDelete,
}: Pick<TaskListProps, 'onToggle' | 'onRunNow' | 'onEdit' | 'onDelete'> & {
  task: ScheduledTask
  now: number
  running: boolean
}) {
  const tone = TASK_TYPE_TONES[task.type]
  const Icon = TASK_ICONS[task.type]
  const schedule = cronDescription(task.cronExpression)
  const lastRunMeta = LAST_RUN_STATUS[task.lastRunStatus]
  const next = task.isEnabled ? countdown(task.nextRunAt, now) : null

  return (
    <article
      aria-label={task.name}
      className="grid min-w-0 grid-cols-1 gap-2.5 px-4 py-4 @4xl:grid-cols-[minmax(0,1fr)_15rem_auto] @4xl:items-center @4xl:gap-4"
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <span
          className={cn(
            'flex size-9 shrink-0 items-center justify-center rounded-mcs-sm',
            toneClasses(tone),
          )}
        >
          <Icon className="size-4.5" aria-hidden />
        </span>
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="wrap-anywhere text-mcs-md font-semibold text-mcs-text-default">
              {task.name}
            </span>
            <StatusPill tone={tone}>{TASK_TYPE_LABELS[task.type]}</StatusPill>
          </div>
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 wrap-anywhere text-mcs-xs text-mcs-text-muted">
            {schedule && <span className="text-mcs-sm text-mcs-text-default">{schedule}</span>}
            <code>{task.cronExpression}</code>
          </div>
          {task.command && (
            <code className="block whitespace-pre-wrap wrap-anywhere text-mcs-xs text-mcs-text-default">
              {task.command}
            </code>
          )}
        </div>
      </div>

      <div className="space-y-1 text-mcs-xs text-mcs-text-muted">
        <div className="flex flex-wrap items-baseline gap-x-2">
          下次运行
          <span className="text-mcs-text-default">
            {next ? (
              <span className="mcs-num">{formatTaskDate(task.nextRunAt)}</span>
            ) : task.isEnabled ? (
              '未排期'
            ) : (
              '已停用'
            )}
          </span>
          {next && (
            <span className={next === '已过期' ? 'text-mcs-warning-fg' : undefined}>{next}</span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-2">
          上次运行
          <span className={task.lastRunAt ? 'mcs-num' : undefined}>
            {formatTaskDate(task.lastRunAt)}
          </span>
          {lastRunMeta && <span className={lastRunMeta.text}>{lastRunMeta.label}</span>}
          {task.lastRunStatus === 'failed' && task.lastRunError && (
            <InfoHint
              variant="inline"
              label="失败原因"
              term={
                <span className="flex min-h-6 items-center gap-1 text-left text-mcs-error-fg">
                  <AlertCircle aria-hidden className="size-3.5 shrink-0" />
                  <span className="line-clamp-2 wrap-anywhere">{task.lastRunError}</span>
                </span>
              }
            >
              <p className="text-mcs-xs font-medium text-mcs-error-fg">失败原因</p>
              <p className="mt-1 break-all text-mcs-xs text-mcs-text-default">
                {task.lastRunError}
              </p>
            </InfoHint>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 @4xl:gap-4">
        <label className="flex min-h-7 cursor-pointer items-center gap-1.5 text-mcs-xs text-mcs-text-muted">
          <Switch
            checked={task.isEnabled}
            onCheckedChange={(checked) => onToggle(task, checked)}
            aria-label={`${task.name} 启用开关`}
          />
          定时执行
        </label>
        <div className="ml-auto flex items-center gap-1.5">
          <Button
            size="sm"
            variant="outline"
            disabled={running}
            aria-label={`${task.name} 立即执行`}
            onClick={() => onRunNow(task)}
          >
            {running ? <Hourglass aria-hidden /> : <Play aria-hidden />}
            立即执行
          </Button>
          <Button
            size="sm"
            variant="ghost"
            aria-label={`${task.name} 编辑`}
            onClick={() => onEdit(task)}
          >
            编辑
          </Button>
          <Button
            size="sm"
            variant="destructive-outline"
            aria-label={`${task.name} 删除`}
            onClick={() => onDelete(task)}
          >
            删除
          </Button>
        </div>
      </div>
    </article>
  )
}
