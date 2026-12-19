import { Download, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DateTextInput } from '@/components/mcs/date-text-input'
import { useRadioGroup } from '@/hooks/use-radio-group'
import { QUICK_RANGES, type QuickRange } from './time-range'
import { AUDIT_EXPORT_MAX_ROWS } from './audit-export'

interface TimeFilterProps {
  activeQuick: QuickRange | undefined
  applyQuick: (q: QuickRange) => void
  start: string
  end: string
  changeDate: (which: 'start' | 'end', v: string) => void
  clearTimeRange: () => void
}

export function TimeFilter({
  activeQuick,
  applyQuick,
  start,
  end,
  changeDate,
  clearTimeRange,
}: TimeFilterProps) {
  const quickGroup = useRadioGroup<string>({
    label: '快捷时间范围',
    value: activeQuick?.key ?? null,
    values: QUICK_RANGES.map((q) => q.key),
    onChange: (key) => {
      const q = QUICK_RANGES.find((r) => r.key === key)
      if (q) applyQuick(q)
    },
  })
  return (
    <>
      <div
        className="flex items-center gap-1 @max-3xl:w-full @max-3xl:[&>button]:flex-1"
        {...quickGroup.groupProps}
      >
        {QUICK_RANGES.map((q, index) => (
          <Button
            key={q.key}
            variant={activeQuick?.key === q.key ? 'selected' : 'outline'}
            {...quickGroup.itemProps(index)}
            onClick={() => applyQuick(q)}
          >
            {q.label}
          </Button>
        ))}
      </div>
      <div className="flex items-center gap-1.5 @max-3xl:w-full @max-3xl:[&>div]:min-w-0 @max-3xl:[&>div]:flex-1">
        <DateTextInput
          value={start}
          onChange={(v) => changeDate('start', v)}
          max={end}
          placeholder="开始日期"
          formatHint="yyyy-MM-dd，可直接键入数字（20260901 自动补成 2026-09-01）"
          ariaLabel="开始日期"
          className="@max-3xl:w-full @max-3xl:pl-1.5"
        />
        <span className="text-mcs-xs text-mcs-text-muted">至</span>
        <DateTextInput
          value={end}
          onChange={(v) => changeDate('end', v)}
          min={start}
          placeholder="结束日期"
          formatHint="yyyy-MM-dd，可直接键入数字（20260901 自动补成 2026-09-01）"
          ariaLabel="结束日期"
          className="@max-3xl:w-full @max-3xl:pl-1.5"
        />
      </div>
      {(start || end) && (
        <Button size="sm" variant="ghost" onClick={clearTimeRange}>
          <X aria-hidden />
          清空时间
        </Button>
      )}
    </>
  )
}

export function ExportAction({
  tab,
  exporting,
  handleExport,
}: {
  tab: 'audit' | 'cmd'
  exporting: boolean
  handleExport: () => Promise<void>
}) {
  return (
    <div className="ml-auto flex items-center gap-2 @max-3xl:contents">
      <Button
        className="@max-3xl:ml-auto"
        variant="outline"
        onClick={() => void handleExport()}
        disabled={exporting}
        data-testid={`${tab}-export`}
      >
        <Download aria-hidden />
        {exporting ? '导出中' : '导出'}
      </Button>
      <span className="text-mcs-xs text-mcs-text-muted @max-3xl:w-full @max-3xl:text-right">
        最多导出 {AUDIT_EXPORT_MAX_ROWS} 条，最新优先
      </span>
    </div>
  )
}

export function CmdFilterBar({
  exporting,
  handleExport,
  ...time
}: TimeFilterProps & { exporting: boolean; handleExport: () => Promise<void> }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <TimeFilter {...time} />
      <ExportAction tab="cmd" exporting={exporting} handleExport={handleExport} />
    </div>
  )
}
