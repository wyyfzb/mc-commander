import { ChevronRight, RotateCw } from 'lucide-react'
import { StatusPill } from '@/components/mcs/status-pill'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { formatDurationMs, formatFullDateTime } from '@/lib/format'
import type { AuditLogItem, CommandHistoryItem } from '@/api/types'
import { getActionLabel } from './action-labels'
import {
  formatTime,
  auditSummary,
  commandReplyEvidence,
  formatCommandResult,
  formatSource,
  formatTarget,
} from './audit-format'

export const AUDIT_COLUMNS = 4
export const CMD_COLUMNS = 6

// 窄屏只重排同一批单元格，保留列标题的读屏关联与行内焦点。
export const RECORD_TABLE =
  'table-fixed @max-3xl:block @max-3xl:[&>tbody]:block @max-3xl:[&>tbody>tr]:grid'
const HEADER = '@max-3xl:sr-only @3xl:sticky top-0 z-(--mcs-z-local) bg-mcs-bg-muted'
const HEADER_ROW =
  'border-b border-mcs-border-muted text-left text-mcs-text-muted [&>th]:px-3 [&>th]:py-2 [&>th]:font-medium'
const ROW =
  'items-center gap-x-2 gap-y-1.5 border-b border-mcs-border-muted px-3 py-3 last:border-b-0 wrap-anywhere @3xl:[&>td]:px-3 @3xl:[&>td]:py-2'
const TIME = 'mcs-num text-mcs-xs text-mcs-text-muted @max-3xl:justify-self-end'

type ServerNames = { serverNames?: ReadonlyMap<string, string> }

function RecordDetails({
  record,
  serverNames,
}: { record: AuditLogItem | CommandHistoryItem } & ServerNames) {
  const audit = 'action' in record
  const title = audit ? getActionLabel(record.action) : '命令详情'
  const target = audit ? formatTarget(record) : record.command
  const server = record.instanceId && (serverNames?.get(record.instanceId) ?? record.instanceId)
  const source = formatSource(record.source)
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button size="sm" variant="ghost" aria-label={`查看详情 ${title} ${target}`}>
          详情
          <ChevronRight aria-hidden />
        </Button>
      </DialogTrigger>
      <DialogContent className="min-w-0 grid-cols-1 wrap-anywhere sm:max-w-lg">
        <DialogHeader className="pr-6">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {formatFullDateTime(record.createdAt, record.createdAt)} · 来源：{source}
          </DialogDescription>
        </DialogHeader>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-3 text-mcs-sm [&>dt]:text-mcs-text-muted">
          {server && (
            <>
              <dt>服务器</dt>
              <dd>{server}</dd>
            </>
          )}
          {audit ? (
            <>
              <dt>操作对象</dt>
              <dd>{target}</dd>
              <dt>详情</dt>
              <dd className="whitespace-pre-wrap">{auditSummary(record)}</dd>
            </>
          ) : (
            <>
              <dt>命令</dt>
              <dd className="font-mono whitespace-pre-wrap">{record.command}</dd>
              <dt>结果</dt>
              <dd>{formatCommandResult(record.success, record.response)}</dd>
              <dt>耗时</dt>
              <dd>{formatDurationMs(record.durationMs)}</dd>
              {(!record.success || record.response !== null) && (
                <>
                  <dt>{record.success ? '游戏回复' : '失败信息'}</dt>
                  <dd className="whitespace-pre-wrap">
                    {record.response?.trim()
                      ? record.response
                      : commandReplyEvidence(record.response)}
                  </dd>
                </>
              )}
            </>
          )}
        </dl>
        {audit && record.detail !== null && typeof record.detail === 'object' && (
          <details className="border-t border-mcs-border-muted pt-3 text-mcs-xs text-mcs-text-muted">
            <summary className="w-fit cursor-pointer py-1">原始数据</summary>
            <pre className="mt-2 whitespace-pre-wrap">{JSON.stringify(record.detail, null, 2)}</pre>
          </details>
        )}
      </DialogContent>
    </Dialog>
  )
}

export function AuditHeader() {
  return (
    <thead className={HEADER}>
      <tr className={HEADER_ROW}>
        <th scope="col" className="w-36">
          时间
        </th>
        <th scope="col" className="w-36">
          操作
        </th>
        <th scope="col" className="w-[28%]">
          目标
        </th>
        <th scope="col">详情</th>
      </tr>
    </thead>
  )
}

export function AuditBody({ logs, serverNames }: { logs: AuditLogItem[] } & ServerNames) {
  return (
    <tbody>
      {logs.map((log) => (
        <tr key={log.id} className={`${ROW} grid-cols-[minmax(0,1fr)_auto]`}>
          <td className={`${TIME} col-start-2 row-start-1`}>
            <span className="mr-1 text-mcs-xs @3xl:hidden">时间</span>
            {formatTime(log.createdAt)}
          </td>
          <td className="col-start-1 row-start-1 text-mcs-md font-semibold text-mcs-text-default">
            <span className="mr-1 text-mcs-xs font-normal text-mcs-text-muted @3xl:hidden">
              操作
            </span>
            {getActionLabel(log.action)}
          </td>
          <td className="col-span-full text-mcs-text-default">
            <span className="mr-1 text-mcs-xs text-mcs-text-muted @3xl:hidden">对象</span>
            <span>{formatTarget(log)}</span>
            {log.instanceId && (
              <span className="block text-mcs-xs text-mcs-text-muted">
                <span className="mr-1 @3xl:hidden">服务器</span>
                {serverNames?.get(log.instanceId) ?? log.instanceId}
              </span>
            )}
          </td>
          <td className="col-span-full">
            <div className="flex items-center justify-between gap-2 text-mcs-text-muted">
              <div className="flex min-w-0 items-start gap-1 text-mcs-xs">
                <span className="shrink-0 font-medium text-mcs-text-muted @3xl:hidden">详情</span>
                <span className="line-clamp-2">{auditSummary(log)}</span>
              </div>
              <RecordDetails record={log} serverNames={serverNames} />
            </div>
          </td>
        </tr>
      ))}
    </tbody>
  )
}

export function CmdHeader() {
  return (
    <thead className={HEADER}>
      <tr className={HEADER_ROW}>
        <th scope="col" className="w-36">
          时间
        </th>
        <th scope="col">命令</th>
        <th scope="col" className="w-44">
          结果
        </th>
        <th scope="col" className="w-22">
          来源
        </th>
        <th scope="col" className="w-20">
          耗时
        </th>
        <th scope="col" className="w-40 text-right">
          操作
        </th>
      </tr>
    </thead>
  )
}

export function CmdBody({
  cmds,
  serverNames,
  onReplay,
  replayingId,
}: {
  cmds: CommandHistoryItem[]
  onReplay?: (cmd: CommandHistoryItem) => void
  replayingId?: number | null
} & ServerNames) {
  return (
    <tbody>
      {cmds.map((cmd) => (
        <tr key={cmd.id} className={`${ROW} @max-3xl:grid-cols-[minmax(0,1fr)_auto]`}>
          <td className={`${TIME} col-span-full row-start-2 @max-3xl:justify-self-start`}>
            <span className="mr-1 text-mcs-xs @3xl:hidden">时间</span>
            {formatTime(cmd.createdAt)}
          </td>
          <td className="col-span-full row-start-1">
            <code className="line-clamp-2 whitespace-pre-wrap text-mcs-text-default">
              {cmd.command}
            </code>
            <span className="text-mcs-xs text-mcs-text-muted">
              <span className="mr-1 @3xl:hidden">服务器</span>
              {cmd.instanceId
                ? (serverNames?.get(cmd.instanceId) ?? cmd.instanceId)
                : '未记录服务器'}
            </span>
          </td>
          <td className="col-span-full row-start-3">
            <span className="mr-1 text-mcs-xs text-mcs-text-muted @3xl:hidden">结果</span>
            <StatusPill
              className="h-auto min-h-5 whitespace-normal"
              tone={cmd.success ? (cmd.response === null ? 'muted' : 'success') : 'error'}
            >
              {formatCommandResult(cmd.success, cmd.response)}
            </StatusPill>
            {!cmd.success && (
              <span className="mt-1 line-clamp-2 text-mcs-xs text-mcs-error-fg">
                {commandReplyEvidence(cmd.response)}
              </span>
            )}
          </td>
          <td className="col-start-1 row-start-4 text-mcs-xs text-mcs-text-muted">
            <span className="mr-1 @3xl:hidden">来源</span>
            {formatSource(cmd.source)}
          </td>
          <td className="col-start-2 row-start-4 mcs-num text-mcs-xs text-mcs-text-muted">
            <span className="mr-1 font-sans @3xl:hidden">耗时</span>
            {formatDurationMs(cmd.durationMs)}
          </td>
          <td className="col-span-full row-start-5">
            <div className="flex items-center justify-end gap-1">
              <RecordDetails record={cmd} serverNames={serverNames} />
              <Button
                variant="outline"
                size="sm"
                disabled={!cmd.instanceId || replayingId === cmd.id}
                onClick={() => onReplay?.(cmd)}
                aria-label={`重发命令 ${cmd.command}`}
              >
                <RotateCw
                  aria-hidden
                  className={replayingId === cmd.id ? 'animate-spin' : undefined}
                />
                重发
              </Button>
            </div>
          </td>
        </tr>
      ))}
    </tbody>
  )
}
