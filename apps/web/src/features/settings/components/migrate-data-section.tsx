import { useState } from 'react'
import { HardDriveDownload } from 'lucide-react'
import { apiMigrateData, type PanelDataItem } from '@/api/panel'
import { useConnectionStore } from '@/stores/connection'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Card, CardBody, CardHeader, CardTitle } from '@/components/mcs/card'
import { NoticeBanner } from '@/components/mcs/notice-banner'
import { InfoHint } from '@/components/mcs/info-hint'
import type { PanelCheck } from './data-panel'

export function MigrateDataSection({
  inventory,
}: {
  inventory: PanelCheck<{ items: PanelDataItem[] }>
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-1.5">
          迁移数据到其他磁盘
          <InfoHint label="为什么需要迁移">
            存储空间不足时，可以把服务器存档、数据库或备份移到已挂载的数据盘。
          </InfoHint>
        </CardTitle>
      </CardHeader>
      <CardBody className="mt-3 flex flex-col gap-3">
        {inventory.data ? <MigrationForm items={inventory.data.items} /> : inventory.notice}
      </CardBody>
    </Card>
  )
}

// 清单失效时卸载表单，重新清点后必须重新选择来源。
function MigrationForm({ items }: { items: PanelDataItem[] }) {
  const config = useConnectionStore()
  const [key, setKey] = useState('')
  const [target, setTarget] = useState('')
  const [busy, setBusy] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const [error, setError] = useState('')
  const current = items.find((item) => item.key === key)
  const trimmed = target.trim()
  const invalidPath = trimmed && (!trimmed.startsWith('/') || trimmed.length > 500)
  const samePath = current && trimmed.replace(/\/+$/, '') === current.path.replace(/\/+$/, '')
  const pathError = invalidPath
    ? '请填写以 / 开头、最多 500 个字符的完整路径。'
    : samePath
      ? '目标目录不能与当前位置相同。'
      : ''
  const canSubmit = current && trimmed && !pathError && !busy && !submitted

  const submit = async () => {
    if (!current || !canSubmit) return
    setError('')
    setBusy(true)
    try {
      await apiMigrateData(config, { key: current.key, target: trimmed })
      setSubmitted(true)
    } catch (e) {
      setError(e instanceof Error ? e.message : '迁移没能开始，请检查目标目录后重试。')
    } finally {
      setBusy(false)
    }
  }

  if (submitted) {
    return (
      <NoticeBanner variant="neutral" form="card">
        迁移请求已提交。面板重新连接后，请刷新页面，在「数据存放位置」核对目标目录
        <code className="break-all font-mono">{trimmed}</code>，确认数据完整后再清理原目录。
      </NoticeBanner>
    )
  }

  return (
    <>
      <NoticeBanner variant="warning" icon={HardDriveDownload}>
        迁移会暂停面板和运行中的服务器。请先备份重要数据，并通知在线玩家。
      </NoticeBanner>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="migrate-key">要迁移哪一类</Label>
        <Select
          value={key}
          onValueChange={(value) => {
            setKey(value)
            setError('')
            setTarget('')
          }}
          disabled={busy}
        >
          <SelectTrigger id="migrate-key" aria-label="要迁移哪一类" className="w-full">
            <SelectValue placeholder="请选择数据类别" />
          </SelectTrigger>
          <SelectContent>
            {items.map((item) => (
              <SelectItem key={item.key} value={item.key}>
                {item.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {current && (
          <p className="text-mcs-xs text-mcs-text-muted">
            当前位置：<code className="break-all font-mono">{current.path}</code>
          </p>
        )}
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="migrate-target">搬到哪个目录</Label>
        <Input
          id="migrate-target"
          value={target}
          onChange={(e) => {
            setTarget(e.target.value)
            setError('')
          }}
          placeholder="/mnt/data/mc-files"
          disabled={busy || !current}
          aria-describedby="migrate-path-hint"
          aria-invalid={Boolean(pathError)}
        />
        <p id="migrate-path-hint" className="text-mcs-xs text-mcs-text-muted">
          {pathError || '填写数据盘上的完整路径。父目录必须存在，目标目录应为空或尚未创建。'}
        </p>
      </div>
      {error && (
        <NoticeBanner variant="error" role="alert" className="break-all">
          {error}
        </NoticeBanner>
      )}
      <div>
        <Button onClick={() => void submit()} disabled={!canSubmit}>
          {busy ? '正在提交…' : '开始迁移'}
        </Button>
      </div>
    </>
  )
}
