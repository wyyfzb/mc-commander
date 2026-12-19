import { useEffect, useState } from 'react'
import {
  Download,
  Eraser,
  ListChecks,
  Loader2,
  Power,
  RotateCcw,
  TriangleAlert,
} from 'lucide-react'
import type { PanelDataItem, RemovalPreview, RemovalRequest } from '@/api/panel'
import type { PanelCheck } from './data-panel'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardBody, CardHeader, CardTitle } from '@/components/mcs/card'
import { NoticeBanner } from '@/components/mcs/notice-banner'
import { CommandPreview } from '@/components/mcs/command-preview'
import { InfoHint } from '@/components/mcs/info-hint'
import { NoTranslate } from '@/components/mcs/no-translate'
import { formatBackupSize } from '@/lib/mc-backup'
import { GAME_PORT_END, GAME_PORT_START, PANEL_PORT, RCON_PORT_START } from '@mc-commander/schemas'

function formatBytes(bytes: number): string {
  return formatBackupSize(bytes) || '0 B'
}

function isWithinDirectory(parent: string, child: string): boolean {
  const root = parent.replace(/\/+$/, '') || '/'
  const target = child.replace(/\/+$/, '') || '/'
  return target === root || (root === '/' ? target.startsWith('/') : target.startsWith(`${root}/`))
}

/**
 * 本项目写在浏览器里的键。
 * 面板删除后地址已经打不开，清这些只能就地做——任何一次 API 请求都必然失败。
 */
const BROWSER_STORAGE_KEYS = [
  'mcs-session',
  'mcs-connection',
  'mcs-ui-preferences',
  'mcs-players-ui',
  'mcs-notifications',
  'mcs-notification-preferences',
  'mcs-restart-pending',
  'mcs-command-history',
  'mcs-command-history-status',
  'mcs-command-presets',
  'mcs-announcement-presets',
  'mcs-server',
  'mcs-ws-last-event',
  'mc_commander_kits',
  'mc_commander_quick_teleports',
  'mcs-theme',
  'mcs-terminal-autoscroll',
  'mcs-confirm-commands',
  'mcs-deploy-mock',
]

/** 断线补齐游标按服务器分键（`mcs-ws-last-event-<服务器 id>`），裸键本身从不写入 */
const WS_CURSOR_KEY_PREFIX = 'mcs-ws-last-event-'

/** 面板碰不到的三件事：云控制台的端口、设备里的证书、别的浏览器里的登录凭据。删除前后共用一份，否则两处措辞必然分叉 */
const OUT_OF_REACH_ITEMS = [
  <>
    到云服务器控制台关掉端口：这台机器 → 网络与安全 → 防火墙规则（有的厂商叫「安全组」） →
    删掉入方向里 {PANEL_PORT}、{GAME_PORT_START} 到 {GAME_PORT_END}、{RCON_PORT_START}{' '}
    这几段的放行。端口在云厂商那边，删面板不会自动关。
  </>,
  <>
    在每台导入过根证书的设备上删掉那张证书，名字是「MC Commander 面板本地 CA」：Windows 按{' '}
    <code className="font-mono">Win+R</code> 输入 <code className="font-mono">certlm.msc</code> →
    受信任的根证书颁发机构 → 证书；macOS 打开「钥匙串访问」→ 系统 →
    证书。证书删不删都不影响别的网站。
  </>,
  <>
    别的浏览器或手机上登录过这个面板的，那些地方的登录凭据要各自清一次；本浏览器的登录凭据与使用记录还在，删除面板之后可以一键清掉。
  </>,
]

/** 清掉本项目在本浏览器留下的全部键，返回实际清掉的条数 */
function clearBrowserData(): number {
  let removed = 0
  try {
    // 用 length/key(i) 而非 Object.keys：Storage 的具名属性在部分实现里不可枚举，
    // 枚举为空时按钮会「点了没反应」却如实报告「已经没有数据了」
    const doomed: string[] = []
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)
      if (key === null) continue
      if (BROWSER_STORAGE_KEYS.includes(key) || key.startsWith(WS_CURSOR_KEY_PREFIX)) {
        doomed.push(key)
      }
    }
    for (const key of doomed) {
      localStorage.removeItem(key)
      removed += 1
    }
  } catch {
    // 浏览器禁用存储（隐私模式/企业策略）时没有可清的东西，不因此打断收尾
  }
  return removed
}

export interface DangerZonePanelProps {
  inventory: PanelCheck<{ items: PanelDataItem[] }>
  preview: PanelCheck<RemovalPreview>
  exporting: boolean
  stopping: boolean
  onExport: () => void
  onStop: () => void
  onRemove: (payload: RemovalRequest) => void
  removing?: boolean
  removeError?: string
  /**
   * 上一次提交时勾选的「保留存档」。
   * 重试时若重置为未勾选，用户重新输入密码再点一次就会把本该保留的存档删掉。
   */
  initialKeepData?: boolean
}

export function DangerZonePanel({
  inventory,
  preview,
  exporting,
  stopping,
  onExport,
  onStop,
  initialKeepData = false,
  ...removal
}: DangerZonePanelProps) {
  const [keepData, setKeepData] = useState(initialKeepData)
  const items = inventory.data?.items
  const canExport = items?.some((item) => item.key !== 'data' && item.entries > 0)
  const checked = inventory.data && preview.data

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <CardTitle>导出存档</CardTitle>
        </CardHeader>
        <CardBody className="mt-3 flex flex-col gap-3">
          <p className="text-mcs-sm text-mcs-text-default">
            下载服务器实例、存档和备份快照的压缩包，不含面板数据库。导出不会删除原文件。
          </p>
          {inventory.notice}
          <div>
            <Button variant="outline" onClick={onExport} disabled={exporting || !canExport}>
              {exporting ? (
                <Loader2 className="size-4 animate-spin" aria-hidden />
              ) : (
                <Download className="size-4" aria-hidden />
              )}
              下载完整备份
            </Button>
          </div>
          {items && !canExport && (
            <p className="text-mcs-xs text-mcs-text-muted">
              本次未查到可导出的服务器或备份文件。如果你预期有存档，请核对下方目录和读取权限。
            </p>
          )}
        </CardBody>
      </Card>

      {/* 数据放在哪、那个盘还剩多少：这是用户判断「要不要清理、要不要换盘」的唯一依据。
          只报占用不报余量，等于让他自己去想办法。 */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-1.5">
            数据存放位置
            <InfoHint label="关于数据位置">
              面板把服务器、数据库与备份分别放在三个目录里。系统盘快满时可以把它们搬到更大的数据盘。
            </InfoHint>
          </CardTitle>
        </CardHeader>
        <CardBody className="mt-3 flex flex-col gap-3">
          {!items ? (
            <p className="text-mcs-sm text-mcs-text-muted">
              目录和磁盘用量待核实，请先在上方读取数据清单。
            </p>
          ) : (
            <ul className="flex flex-col gap-2">
              {items.map((item) => (
                <li key={item.key} className="flex flex-col gap-1">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                    <span className="text-mcs-sm text-mcs-text-default">{item.label}所在目录</span>
                    <span className="mcs-num text-mcs-xs text-mcs-text-muted">
                      {formatBytes(item.bytes)}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <code className="break-all font-mono text-mcs-xs text-mcs-text-muted">
                      {item.path}
                    </code>
                    <span className="text-mcs-xs text-mcs-text-muted">
                      所在磁盘剩余{' '}
                      {item.freeBytes != null && item.freeBytes >= 0
                        ? formatBytes(item.freeBytes)
                        : '未知'}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          )}
          <p className="text-mcs-xs text-mcs-text-muted">
            清点可能不完整。无权读取的文件可能未计入，迁移或删除前请核对实际目录。
          </p>
        </CardBody>
      </Card>

      <Card className="mt-2">
        <CardHeader>
          <CardTitle>停用面板</CardTitle>
        </CardHeader>
        <CardBody className="mt-3 flex flex-col gap-3">
          <p className="text-mcs-sm text-mcs-text-default">
            停止面板服务。服务器、存档、备份、配置
            <strong className="font-semibold">全部保留</strong>，随时可以重新启动。
          </p>
          <p className="text-mcs-xs text-mcs-text-muted">
            停用后本页面会断开连接，需要到服务器上执行{' '}
            <code className="font-mono">sudo systemctl start mc-commander</code> 才能重新打开。
          </p>
          <div>
            <Button variant="outline" onClick={onStop} disabled={stopping}>
              {stopping ? (
                <Loader2 className="size-4 animate-spin" aria-hidden />
              ) : (
                <Power className="size-4" aria-hidden />
              )}
              停用面板
            </Button>
          </div>
        </CardBody>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-1.5">
            彻底删除面板
            <InfoHint label="彻底删除的后果">
              默认删除整个安装目录。勾选保留存档与备份可只删除程序，操作前仍建议另存一份备份。
            </InfoHint>
          </CardTitle>
        </CardHeader>
        <CardBody className="mt-3 flex flex-col gap-3">
          {!checked ? (
            (inventory.notice ?? preview.notice)
          ) : (
            <NoticeBanner variant="warning" icon={TriangleAlert}>
              <span className="text-mcs-sm">
                {keepData
                  ? '将删除面板程序并保留数据目录。'
                  : '将删除安装目录及其中的存档和备份，无法撤销；安装目录外的数据路径不会随之删除。'}
                重要存档请先导出并核对下载文件。
              </span>
            </NoticeBanner>
          )}

          {/* 面板只能删掉服务器上的东西：云控制台的端口、设备里的证书、别的浏览器里的
              登录凭据都在它够不着的地方。删完才看到这些，等于没有预警 */}
          <div className="flex flex-col gap-2 rounded-mcs-sm border border-mcs-border-muted p-3">
            <p className="flex items-center gap-1.5 text-mcs-sm font-medium text-mcs-text-default">
              <ListChecks className="size-4 shrink-0" aria-hidden />
              删除后你需要自己做
            </p>
            <ul className="flex list-disc flex-col gap-1.5 pl-5 text-mcs-xs text-mcs-text-muted">
              {OUT_OF_REACH_ITEMS.map((item, i) => (
                <li key={i}>{item}</li>
              ))}
            </ul>
          </div>

          {checked && (
            <RemovalForm
              {...removal}
              preview={checked}
              keepData={keepData}
              onKeepDataChange={setKeepData}
            />
          )}
        </CardBody>
      </Card>
    </div>
  )
}

// 预览失效时丢弃确认输入，但保留存档的选择不能被清空。
function RemovalForm({
  preview,
  keepData,
  onKeepDataChange,
  removing,
  removeError,
  onRemove,
}: Pick<DangerZonePanelProps, 'onRemove' | 'removing' | 'removeError'> & {
  preview: RemovalPreview
  keepData: boolean
  onKeepDataChange: (value: boolean) => void
}) {
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [confirmText, setConfirmText] = useState('')
  const totpEnabled = preview.totpEnabled
  return (
    <>
      <div className="flex flex-col gap-1.5 text-mcs-sm text-mcs-text-default">
        <p>
          安装目录：<code className="break-all font-mono">{preview.installDir}</code>
        </p>
        <p className="text-mcs-xs font-medium">数据目录清点</p>
        <ul className="flex flex-col gap-2">
          {preview.items.map((item) => (
            <li key={item.key} className="flex min-w-0 flex-col gap-0.5 text-mcs-xs">
              <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                <span>{item.label}</span>
                <span className="text-mcs-text-muted">
                  {item.entries} 个文件 · {formatBytes(item.bytes)}
                </span>
              </div>
              <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-2">
                <code className="break-all font-mono text-mcs-text-muted">{item.path}</code>
                <span className="text-mcs-text-muted">
                  {keepData
                    ? '保留'
                    : isWithinDirectory(preview.installDir, item.path)
                      ? '随安装目录删除'
                      : '安装目录外，不会由本操作删除'}
                </span>
              </div>
            </li>
          ))}
        </ul>
        <p className="text-mcs-xs text-mcs-text-muted">
          本次清点未查到文件的目录仍会按所选方式处理。清点可能不完整；请核对实际目录，尤其是迁移过的存档和备份。无法确认时请勿删除。
        </p>
      </div>
      <div className="flex flex-col gap-2 border-t border-mcs-border-muted pt-3">
        <Label htmlFor="removal-password">管理员密码</Label>
        <Input
          id="removal-password"
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete="current-password"
        />

        {totpEnabled && (
          <>
            <Label htmlFor="removal-code">两步验证码</Label>
            <Input
              id="removal-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              inputMode="numeric"
              placeholder="6 位动态口令或恢复码"
            />
          </>
        )}

        <NoTranslate className="flex flex-col gap-2">
          <Label htmlFor="removal-confirm">输入「彻底删除」以确认</Label>
          <Input
            id="removal-confirm"
            value={confirmText}
            onChange={(e) => setConfirmText(e.target.value)}
            placeholder="彻底删除"
          />
        </NoTranslate>

        <label className="flex cursor-pointer items-center gap-2 text-mcs-xs text-mcs-text-default">
          <Checkbox
            checked={keepData}
            disabled={removing}
            onCheckedChange={(v) => onKeepDataChange(v === true)}
          />
          保留存档与备份（只删面板程序，保留数据目录）
        </label>

        {removeError && (
          <p role="alert" className="text-mcs-xs text-mcs-error-fg">
            {removeError}
          </p>
        )}

        <div>
          <Button
            variant="destructive"
            disabled={
              removing ||
              password === '' ||
              (totpEnabled && code.trim() === '') ||
              confirmText !== '彻底删除'
            }
            onClick={() => onRemove({ password, code, confirmText, keepData })}
          >
            {removing ? (
              <Loader2 className="size-4 animate-spin" aria-hidden />
            ) : (
              <TriangleAlert className="size-4" aria-hidden />
            )}
            {keepData ? '只删除面板程序' : '彻底删除面板和数据'}
          </Button>
        </div>
        <p className="text-mcs-xs text-mcs-text-muted">
          删除时本页面会断开。断开后请到服务器上核对清理结果。
        </p>
      </div>
    </>
  )
}

/** 探测节奏：3 秒一次，与用户对「马上有反应」的预期匹配 */
const PROBE_INTERVAL_MS = 3000
// /health 只能证明能否访问。连续失败用于过滤瞬时断网，不是删除回执。
const UNREACHABLE_AFTER_FAILURES = 2
const STUCK_AFTER_MS = 90_000

export function RemovalProgress({
  baseUrl,
  keepData = false,
  onRetry,
}: {
  baseUrl: string
  /** 决定手动命令指向哪个单元：保留存档与连数据一起删是两个不同的 systemd 单元 */
  keepData?: boolean
  /** 面板还在运行时回到确认表单，让用户重新发起一次 */
  onRetry?: () => void
}) {
  const [phase, setPhase] = useState<'waiting' | 'unreachable' | 'delayed'>('waiting')
  const [cleared, setCleared] = useState<number | null>(null)

  useEffect(() => {
    let cancelled = false
    let failures = 0
    const startedAt = Date.now()
    const probe = async () => {
      try {
        const response = await fetch(baseUrl + '/health', {
          cache: 'no-store',
          signal: AbortSignal.timeout(PROBE_INTERVAL_MS),
        })
        failures = response.ok ? 0 : failures + 1
      } catch {
        failures += 1
      }
      if (cancelled) return
      if (failures >= UNREACHABLE_AFTER_FAILURES) setPhase('unreachable')
      else if (!failures) setPhase(Date.now() - startedAt >= STUCK_AFTER_MS ? 'delayed' : 'waiting')
      timer = setTimeout(probe, PROBE_INTERVAL_MS)
    }
    let timer = setTimeout(probe, PROBE_INTERVAL_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [baseUrl])

  if (phase === 'delayed') {
    const unit = keepData ? 'mc-commander-removal-keep.service' : 'mc-commander-removal.service'
    return (
      <div className="flex flex-col gap-3">
        <NoticeBanner variant="error" form="card" icon={TriangleAlert} role="alert">
          <p className="font-medium">尚未确认删除完成</p>
          <p className="mt-1 text-mcs-sm">
            面板地址仍有响应。请先在服务器上核对安装目录和数据目录，确认清理任务已经停止，再决定是否重新发起。
          </p>
        </NoticeBanner>

        <div className="flex flex-wrap items-center gap-2">
          {onRetry && (
            <Button variant="outline" size="sm" onClick={onRetry}>
              <RotateCcw className="size-4" aria-hidden />
              重新发起删除
            </Button>
          )}
        </div>

        <div className="flex flex-col gap-1.5">
          <p className="text-mcs-xs text-mcs-text-muted">
            若确认需手动删除，以下命令会直接
            {keepData ? '删除程序并保留数据目录' : '删除安装目录及其中的存档和备份'}，无法撤销：
          </p>
          <CommandPreview command={`sudo systemctl start ${unit}`} />
        </div>
      </div>
    )
  }

  if (phase === 'unreachable') {
    return (
      <div className="flex flex-col gap-3">
        <NoticeBanner variant="warning" form="card" role="alert">
          <p className="font-medium">面板连接已断开，无法确认删除结果。</p>
          <p className="mt-1">
            请检查网络，并在服务器上核对安装目录{keepData ? '及需要保留的存档与备份' : '和数据目录'}
            。确认删除后再做以下清理。
          </p>
        </NoticeBanner>

        <div className="flex flex-col gap-3 rounded-mcs-sm border border-mcs-border-muted p-3">
          <p className="flex items-center gap-1.5 text-mcs-sm font-medium text-mcs-text-default">
            <ListChecks className="size-4 shrink-0" aria-hidden />
            还有三件事要你自己做
          </p>
          <ul className="flex list-disc flex-col gap-1.5 pl-5 text-mcs-xs text-mcs-text-muted">
            {OUT_OF_REACH_ITEMS.map((item, i) => (
              <li key={i}>{item}</li>
            ))}
          </ul>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => setCleared(clearBrowserData())}>
              <Eraser className="size-4" aria-hidden />
              清除本浏览器数据
            </Button>
            {cleared !== null && (
              <span role="status" className="text-mcs-xs text-mcs-text-muted">
                {cleared > 0
                  ? `已清理 ${cleared} 项浏览器数据`
                  : '这个浏览器里已经没有本面板的数据了'}
              </span>
            )}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-2">
      <p className="flex items-center gap-2 text-mcs-sm text-mcs-text-default">
        <Loader2 className="size-4 animate-spin" aria-hidden />
        正在删除面板…
      </p>
      <p className="text-mcs-xs text-mcs-text-muted">
        正在检查面板是否仍可访问。90 秒后仍有响应时，可以重新核对并发起删除。
      </p>
    </div>
  )
}
