import { useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { ConfirmDialog } from '@/components/mcs/confirm-dialog'
import { NoticeBanner } from '@/components/mcs/notice-banner'
import { Card } from '@/components/mcs/card'
import { StatusPill } from '@/components/mcs/status-pill'
import { formatBanRemaining } from '@/lib/mc-ban'
import { formatRelativeTime } from '@/lib/format'
import type { QueryPhase } from '@/lib/query-phase'
import { StaleQueryNotice } from '@/components/mcs/data-states'
import type { BanRecord, Player } from '@/api/types'
import type { PlayerActionRequest } from '../mutations'
import { ActionForms } from './action-forms'
import { formatEffectDuration, formatPlayTime, toRomanLabel } from './detail-overview-format'
import { InfoCell, PlayerSituation, Section, StatCell } from './overview-cells'
import { OverviewActions, useSinglePlayerActions, type PlayerWriteGate } from './overview-actions'

export interface OverviewTabProps {
  instanceId: string
  instanceName?: string
  player: Player
  isRconConnected: boolean
  bans: BanRecord[]
  bansPhase: QueryPhase
  bansError: unknown
  onRetryBans: () => void
  onAction: (req: PlayerActionRequest) => Promise<void>
  listWriteDisabledReason: PlayerWriteGate['listWriteDisabledReason']
  commandWriteDisabledReason: PlayerWriteGate['commandWriteDisabledReason']
  onOpenBanDialog: (player: Player) => void
  onOpenActions?: () => void
  mode?: 'overview' | 'actions'
  staleReason?: string
}

function mergeReason(...reasons: Array<string | undefined>) {
  return reasons.filter(Boolean).join('；') || undefined
}

function BanSummary({ player, relatedBans }: { player: Player; relatedBans: BanRecord[] }) {
  const active = relatedBans.filter((ban) => ban.isActive)
  const ipActive = active.some((ban) => ban.targetType === 'ip')
  if (ipActive || player.isIpBanned) return <StatusPill tone="error">IP 封禁中</StatusPill>
  if (active.length || player.isBanned) return <StatusPill tone="error">封禁中</StatusPill>
  return null
}

function BanRecords({
  player,
  relatedBans,
  bansPhase,
  bansError,
  onRetryBans,
  requestAction,
  running,
}: {
  player: Player
  relatedBans: BanRecord[]
  bansPhase: QueryPhase
  bansError: unknown
  onRetryBans: () => void
  requestAction: ReturnType<typeof useSinglePlayerActions>['requestAction']
  running: boolean
}) {
  // eslint-disable-next-line react/purity
  const nowMs = Date.now()
  return (
    <details className="rounded-mcs-sm border border-mcs-border-muted bg-mcs-bg-muted px-3 py-1.5">
      <summary className="flex cursor-pointer list-none items-center gap-2 text-mcs-sm text-mcs-text-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-mcs-focus-ring">
        <span className="flex-1">更多资料与封禁记录</span>
        {bansPhase === 'loading' && <span>封禁记录加载中</span>}
        {bansPhase === 'stale' && <span className="text-mcs-warning-fg">封禁记录更新失败</span>}
        {bansPhase === 'failed' && <span className="text-mcs-error-fg">封禁记录加载失败</span>}
        {bansPhase === 'ready' && <span>{relatedBans.length} 条</span>}
      </summary>
      <div className="flex flex-col gap-4 border-t border-mcs-border-muted py-3">
        <Section title="封禁记录">
          {bansPhase === 'stale' && <StaleQueryNotice error={bansError} onRetry={onRetryBans} />}
          {bansPhase === 'failed' && (
            <NoticeBanner variant="error" role="alert">
              <span className="flex flex-wrap items-center justify-between gap-2">
                暂时无法判断该玩家的封禁情况。{' '}
                <Button size="xs" variant="outline" onClick={onRetryBans}>
                  重试
                </Button>
              </span>
            </NoticeBanner>
          )}
          {bansPhase !== 'loading' &&
            bansPhase !== 'failed' &&
            bansPhase !== 'stale' &&
            relatedBans.length === 0 && (
              <p className="text-mcs-xs text-mcs-text-muted">无封禁记录</p>
            )}
          {relatedBans.length > 0 && (
            <div className="flex flex-col gap-2">
              {relatedBans.map((ban, i) => (
                <div
                  key={`${ban.targetType}-${ban.target}-${i}`}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-mcs-sm border border-mcs-border-muted px-2.5 py-2"
                >
                  <div className="min-w-0">
                    <p className="wrap-anywhere text-mcs-xs">
                      <span className={ban.isActive ? 'text-mcs-error-fg' : 'text-mcs-text-muted'}>
                        {ban.isActive ? '生效中' : '已解除'}
                      </span>
                      <span className="text-mcs-text-muted">
                        {' '}
                        · {ban.targetType === 'ip' ? 'IP 封禁' : '玩家封禁'} ·{' '}
                        {ban.reason || '无理由'}
                      </span>
                    </p>
                    <p className="wrap-anywhere text-mcs-2xs text-mcs-text-muted">
                      {ban.isPermanent
                        ? '永久'
                        : ban.isActive && ban.expiresAt
                          ? (formatBanRemaining(ban.expiresAt, nowMs) ?? '即将解封')
                          : ban.expired
                            ? '已到期'
                            : '已解除'}
                      {ban.createdAt && ` · ${formatRelativeTime(ban.createdAt)}`}
                      {ban.source && ` · 来源 ${ban.source}`}
                    </p>
                  </div>
                  {ban.isActive && (
                    <Button
                      variant="outline"
                      size="xs"
                      disabled={running || bansPhase !== 'ready'}
                      onClick={(event) =>
                        requestAction(
                          {
                            label: '解封',
                            request: {
                              kind: 'pardonTarget',
                              targetType: ban.targetType,
                              playerName: ban.target,
                            },
                            successText: `已解除${ban.targetType === 'ip' ? ' IP' : '玩家'} ${ban.target} 的封禁`,
                            confirmation: {
                              description:
                                ban.targetType === 'ip'
                                  ? `将解除 IP ${ban.target} 的封禁，影响使用该地址的所有玩家，不只 ${player.name}。`
                                  : `将解除 ${ban.target} 的玩家封禁。其他限制（如 IP 封禁或白名单）仍然有效。`,
                              warning: '如需再次限制登录，须重新封禁。',
                            },
                          },
                          event.currentTarget,
                        )
                      }
                    >
                      解封
                    </Button>
                  )}
                </div>
              ))}
            </div>
          )}
        </Section>
        <Section title="连接资料">
          <div className="grid grid-cols-2 gap-x-4 gap-y-3 @md:grid-cols-3">
            <InfoCell label="IP 地址" value={player.ip || '未采集'} mono />
            {!player.isOnline && (
              <InfoCell
                label="上次记录的生命"
                value={(player.health ?? '—') + ' / ' + (player.maxHealth ?? '—')}
              />
            )}
            <InfoCell label="最近离线" value={formatRelativeTime(player.lastSeen)} />
          </div>
        </Section>
      </div>
    </details>
  )
}

export function OverviewTab({
  instanceId,
  instanceName,
  player,
  isRconConnected,
  bans,
  bansPhase,
  bansError,
  onRetryBans,
  onAction,
  listWriteDisabledReason,
  commandWriteDisabledReason,
  onOpenBanDialog,
  onOpenActions = () => {},
  mode = 'overview',
  staleReason,
}: OverviewTabProps) {
  const gate = {
    listWriteDisabledReason: mergeReason(listWriteDisabledReason, staleReason),
    commandWriteDisabledReason: mergeReason(commandWriteDisabledReason, staleReason),
    instanceName,
    player,
    pardonDisabledReason: mergeReason(
      listWriteDisabledReason,
      staleReason,
      bansPhase === 'ready' ? undefined : '请先更新封禁记录',
    ),
  }
  const { requestAction, run, running, confirmation } = useSinglePlayerActions(onAction, gate)
  const messageReturnFocus = useRef<HTMLButtonElement | null>(null)
  const [messageText, setMessageText] = useState('')
  const [messageOpen, setMessageOpen] = useState(false)
  const playerBans = bans.filter((b) => b.targetType === 'player' && b.target === player.name)
  const ipBans = player.ip
    ? bans.filter((b) => b.targetType === 'ip' && b.target === player.ip)
    : []
  const relatedBans = [...playerBans, ...ipBans]
  const actionControls = (
    <OverviewActions
      mode={mode}
      player={player}
      running={running}
      requestAction={requestAction}
      listWriteDisabledReason={gate.listWriteDisabledReason}
      commandWriteDisabledReason={gate.commandWriteDisabledReason}
      onSendMessage={(trigger) => {
        messageReturnFocus.current = trigger
        setMessageOpen(true)
      }}
      onOpenBanDialog={onOpenBanDialog}
      onManage={onOpenActions}
    />
  )

  const messageDialog = (
    <ConfirmDialog
      open={messageOpen}
      onOpenChange={(open) => {
        if (!open) setMessageOpen(false)
      }}
      title={`发送消息给 ${player.name}`}
      description="对方将在游戏内收到这条私信。"
      onCloseAutoFocus={(event) => {
        event.preventDefault()
        messageReturnFocus.current?.focus({ preventScroll: true })
        messageReturnFocus.current = null
      }}
      confirmText="发送"
      loading={running}
      confirmDisabled={!player.isOnline || !!gate.commandWriteDisabledReason || !messageText.trim()}
      onConfirm={async () => {
        const sent = await run({
          label: '发送消息',
          request: { kind: 'command', command: `tell ${player.name} ${messageText.trim()}` },
          successText: `已向 ${player.name} 发送消息`,
        })
        if (sent) {
          setMessageText('')
          setMessageOpen(false)
        }
      }}
    >
      <Textarea
        aria-label="私信内容"
        disabled={running}
        value={messageText}
        onChange={(e) => setMessageText(e.target.value)}
        placeholder="输入消息内容…"
        rows={3}
        maxLength={200}
        className="resize-none"
      />
    </ConfirmDialog>
  )
  if (mode === 'actions') {
    return (
      <div className="flex flex-col gap-5">
        {actionControls}
        <ActionForms
          player={player}
          batchTargets={[player]}
          isBatchMode={false}
          instanceId={instanceId}
          isRconConnected={isRconConnected && !gate.commandWriteDisabledReason}
          onAction={onAction}
        />
        {confirmation}
        {messageDialog}
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-5 [@media(max-height:500px)]:gap-3">
      <PlayerSituation
        player={player}
        bans={
          player.isBanned || player.isIpBanned || relatedBans.some((b) => b.isActive) ? (
            <BanSummary player={player} relatedBans={relatedBans} />
          ) : null
        }
      />
      {actionControls}
      <Section title="玩家档案">
        <Card
          surface="plain"
          size="flush"
          className="grid grid-cols-2 gap-x-4 gap-y-4 @md:grid-cols-3"
        >
          <InfoCell label="总游戏时长" value={formatPlayTime(player.totalPlayTime)} />
          <InfoCell
            label="本次在线"
            value={player.isOnline ? formatPlayTime(player.onlineTime) : '—'}
          />
          <InfoCell
            label="复活点"
            value={
              player.respawnPoint
                ? `${Math.round(player.respawnPoint.x)}, ${Math.round(player.respawnPoint.y)}, ${Math.round(player.respawnPoint.z)}`
                : player.spawnPoint
                  ? `${Math.round(player.spawnPoint.x)}, ${Math.round(player.spawnPoint.y)}, ${Math.round(player.spawnPoint.z)}`
                  : '未设置'
            }
            mono
          />
        </Card>
      </Section>
      {player.isOnline && (player.potionEffects?.length ?? 0) > 0 && (
        <Section title="药水效果">
          <div className="flex flex-wrap gap-1.5">
            {player.potionEffects?.map((effect, i) => (
              <StatusPill
                key={`${effect.id}-${i}`}
                tone={effect.isBeneficial ? 'success' : 'warning'}
              >
                {effect.name}
                {effect.level > 1 && toRomanLabel(effect.level)}
                {effect.durationSeconds >= 0 &&
                  ` · ${formatEffectDuration(effect.durationSeconds)}`}
              </StatusPill>
            ))}
          </div>
        </Section>
      )}
      {player.stats && (
        <Section title="统计数据">
          <dl className="grid grid-cols-2 gap-4 @md:grid-cols-4">
            <StatCell label="死亡次数" value={player.stats.deathCount} unit="次" />
            <StatCell label="成就达成" value={player.stats.achievementCount} unit="项" />
            <StatCell label="入睡次数" value={player.stats.sleepCount} unit="次" />
            <StatCell label="累计登录" value={player.stats.loginCount} unit="次" />
          </dl>
        </Section>
      )}
      <BanRecords
        player={player}
        relatedBans={relatedBans}
        bansPhase={bansPhase}
        bansError={bansError}
        onRetryBans={onRetryBans}
        requestAction={requestAction}
        running={running || !!gate.pardonDisabledReason}
      />
      {(player.ipHistory?.length ?? 0) > 0 && (
        <Section title="IP 登录历史">
          <div className="flex flex-col gap-1.5">
            {player.ipHistory?.map((entry, i) => (
              <div
                key={`${entry.ip}-${i}`}
                className="flex flex-wrap justify-between gap-2 text-mcs-xs"
              >
                <span className="font-mono text-mcs-text-muted">{entry.ip}</span>
                <span className="text-mcs-text-muted">
                  {entry.lastSeen} · {entry.count} 次
                </span>
              </div>
            ))}
          </div>
        </Section>
      )}
      {confirmation}
      {messageDialog}
    </div>
  )
}
