import { Button } from '@/components/ui/button'
import { FilterSelect } from '@/components/mcs/filter-select'
import { useRadioGroup } from '@/hooks/use-radio-group'
import type { QuickRange } from './time-range'
import { actionFilterOptions } from './action-labels'
import { ExportAction, TimeFilter } from './cmd-filter-bar'

interface AuditFilterBarProps {
  auditAction: string
  setAuditAction: (v: string) => void
  setAuditPage: (n: number) => void
  activeQuick: QuickRange | undefined
  applyQuick: (q: QuickRange) => void
  auditStart: string
  auditEnd: string
  changeDate: (which: 'start' | 'end', v: string) => void
  clearTimeRange: () => void
  auditOrder: 'asc' | 'desc'
  setAuditOrder: (v: 'asc' | 'desc') => void
  exporting: boolean
  handleExport: () => Promise<void>
}

export function AuditFilterBar({
  auditAction,
  setAuditAction,
  setAuditPage,
  activeQuick,
  applyQuick,
  auditStart,
  auditEnd,
  changeDate,
  clearTimeRange,
  auditOrder,
  setAuditOrder,
  exporting,
  handleExport,
}: AuditFilterBarProps) {
  const orderGroup = useRadioGroup<'asc' | 'desc'>({
    label: '时间排序',
    value: auditOrder,
    values: ['desc', 'asc'],
    onChange: setAuditOrder,
  })

  return (
    <div className="flex flex-wrap items-center gap-2">
      <FilterSelect
        label="操作类型"
        value={auditAction}
        options={actionFilterOptions()}
        onChange={(v) => {
          setAuditAction(v)
          setAuditPage(1)
        }}
        className="w-full @3xl:w-56"
      />
      <TimeFilter
        activeQuick={activeQuick}
        applyQuick={applyQuick}
        start={auditStart}
        end={auditEnd}
        changeDate={changeDate}
        clearTimeRange={clearTimeRange}
      />
      <div className="flex items-center gap-1" {...orderGroup.groupProps}>
        <Button
          variant={auditOrder === 'desc' ? 'selected' : 'outline'}
          {...orderGroup.itemProps(0)}
          onClick={() => setAuditOrder('desc')}
        >
          最新优先
        </Button>
        <Button
          variant={auditOrder === 'asc' ? 'selected' : 'outline'}
          {...orderGroup.itemProps(1)}
          onClick={() => setAuditOrder('asc')}
        >
          最早优先
        </Button>
      </div>
      <ExportAction tab="audit" exporting={exporting} handleExport={handleExport} />
    </div>
  )
}
