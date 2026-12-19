/**
 * WorldPage —— 世界页
 * - 左栏（320px）：世界信息卡（9 行只读 + 存档进度条）+ 维度卡（3 张）
 * - 右栏：Tabs（服务器属性 / 游戏规则 / 数据包）——属性走 PUT /properties 热改通道，
 *   游戏规则走类型化写入（MSMP 优先、RCON 兜底），互不干扰
 * - 数据流：useWorldInfo / useServerProperties 30s 轮询；useInstanceStatus 提供
 *   mcVersion（gamerule 双版本选集）与 RCON/MSMP 可用性
 * - URL 深链接：?tab=properties|gamerule（可分享、可刷新保持）
 * - 服务器切换：query key 含 instanceId，自动切换；无服务器显示空态
 */
import { useState } from 'react'
import { Archive, ChevronDown, Globe, RefreshCw } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useSearchParams } from 'react-router'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/mcs/confirm-dialog'
import { apiRestartInstance } from '@/api/instances'
import { apiSendCommand } from '@/api/players'
import { useInstanceStatus, queryKeys } from '@/api/queries'
import { useUnsavedGuard } from '@/hooks/use-unsaved-guard'
import { useConnectionStore } from '@/stores/connection'
import { useServerStore } from '@/stores/server'
import { WorldInfoCard } from './components/world-info-card'
import { DimensionCards } from './components/dimension-cards'
import { PropertiesPanel } from './components/properties-panel'
import { GamerulePanel } from './components/gamerule-panel'
import { DatapackPanel } from './components/datapack-panel'
import { useServerProperties, useUpdateProperties, useWorldInfo } from './queries'
import { InstanceRequiredState } from '@/features/instances/components/instance-required-state'
import { NoticeBanner } from '@/components/mcs/notice-banner'
import { Card } from '@/components/mcs/card'
import { PageHeader } from '@/components/mcs/page-header'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router'

type WorldTab = 'properties' | 'gamerule' | 'datapack'

export function WorldPage() {
  const instanceId = useServerStore((s) => s.instanceId)
  if (!instanceId) return <InstanceRequiredState />
  return <InstanceWorld key={instanceId} instanceId={instanceId} />
}

function InstanceWorld({ instanceId }: { instanceId: string }) {
  const [searchParams, setSearchParams] = useSearchParams()
  const [showOverview, setShowOverview] = useState(false)
  const [propertiesEditing, setPropertiesEditing] = useState(false)
  const guard = useUnsavedGuard(propertiesEditing)
  const config = useConnectionStore()
  const worldQuery = useWorldInfo(instanceId)
  const propertiesQuery = useServerProperties(instanceId)
  const statusQuery = useInstanceStatus(instanceId)
  const updateProperties = useUpdateProperties(instanceId)
  const queryClient = useQueryClient()
  const navigate = useNavigate()

  const isRconConnected = !statusQuery.isError && !!statusQuery.data?.capabilities.rcon
  const msmpAvailable = !statusQuery.isError && !!statusQuery.data?.capabilities.msmp
  const mcVersion = statusQuery.data?.mcVersion ?? ''

  /** 当前 Tab（URL 深链接初始化；非法值回退 properties） */
  const tabParam = searchParams.get('tab')
  const activeTab: WorldTab =
    tabParam === 'gamerule' || tabParam === 'datapack' ? tabParam : 'properties'
  const setActiveTab = (tab: WorldTab) => {
    const next = new URLSearchParams(searchParams)
    if (tab === 'properties') next.delete('tab')
    else next.set('tab', tab)
    setSearchParams(next, { replace: true })
  }

  const handleSendCommand = (command: string) =>
    apiSendCommand(config, instanceId, command, undefined, { requireResponse: true })

  /** 保存属性（PUT /properties）；返回 restartRequired 键数组 */
  const handleSaveProperties = async (payload: Record<string, string>): Promise<string[]> => {
    const res = await updateProperties.mutateAsync(payload)
    return res.restartRequired ?? []
  }

  const handleRestart = async () => {
    await apiRestartInstance(config, instanceId)
    void queryClient.invalidateQueries({ queryKey: queryKeys.instance(instanceId) })
  }

  const isRunning = statusQuery.isError ? undefined : statusQuery.data?.isRunning

  return (
    /* @container：主从分栏按「可用内容宽」切档而非视口宽——侧栏可折叠（56px ↔ 208px），
       同视口下内容宽差 152px：1023 视口展开侧栏内容已有 784px（恰容 320+16+448），
       视口差 1px 未达 lg 仍上下堆叠；折叠侧栏 936px 也早该分栏 */
    <div className="@container flex h-full min-h-0 flex-col gap-4 p-4">
      <PageHeader
        title="世界"
        description={<span className="hidden @3xl:inline">服务器属性 · 游戏规则 · 数据包</span>}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              className="@3xl:hidden"
              aria-controls="world-overview"
              aria-expanded={showOverview}
              onClick={() => setShowOverview((open) => !open)}
            >
              <Globe aria-hidden />
              世界概览
              <ChevronDown className={showOverview ? 'rotate-180' : undefined} aria-hidden />
            </Button>
            <Button variant="outline" size="sm" onClick={() => navigate('/backups')}>
              <Archive aria-hidden />
              备份管理
            </Button>
          </div>
        }
      />

      {/* ── 数据错误横幅（查询失败明确报错，避免左栏/属性面板把错误呈现为空态） ── */}
      {(worldQuery.isError || propertiesQuery.isError || statusQuery.isError) && (
        <NoticeBanner variant="error" role="alert">
          <span className="flex items-center justify-between gap-2">
            <span>
              {[
                worldQuery.isError
                  ? worldQuery.data
                    ? '世界信息可能已过期'
                    : '世界信息读取失败'
                  : null,
                propertiesQuery.isError
                  ? propertiesQuery.data
                    ? '属性可能已过期'
                    : '服务器属性读取失败'
                  : null,
                statusQuery.isError ? '无法确认服务器版本与命令通道' : null,
              ]
                .filter(Boolean)
                .join('、')}
            </span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                if (statusQuery.isError) void statusQuery.refetch()
                if (worldQuery.isError) void worldQuery.refetch()
                if (propertiesQuery.isError) void propertiesQuery.refetch()
              }}
            >
              <RefreshCw className="size-3" aria-hidden />
              重试
            </Button>
          </span>
        </NoticeBanner>
      )}

      {/* ── 主体：左栏信息卡 + 右栏 Tabs ──
          分栏阈值为容器档 @3xl=768px：左栏固定 320px + 列距 16px + 右栏最小 432px。
          低于此宽右栏 Tabs 会被压到读不了几行，改为上下堆叠（左栏限高内滚） */}
      <div className="flex min-h-0 flex-1 flex-col gap-4 @3xl:flex-row">
        <section
          id="world-overview"
          aria-label="世界概览"
          className={cn(
            'min-h-0 max-h-[45%] w-full shrink-0 flex-col gap-4 overflow-y-auto @3xl:flex @3xl:max-h-none @3xl:w-80',
            showOverview ? 'flex' : 'hidden',
          )}
        >
          <WorldInfoCard
            world={worldQuery.data ?? null}
            isLoading={worldQuery.isLoading}
            onRefresh={() => void worldQuery.refetch()}
            className="animate-mcs-fade-up mcs-delay-1"
          />
          <DimensionCards
            dimensions={worldQuery.data?.dimensions}
            className="animate-mcs-fade-up mcs-delay-2"
          />
        </section>

        {/* ── 右栏：属性 / 游戏规则 Tabs ── */}
        {/* flush：内距由标签条自己给（它的下边框要通到卡片边） */}
        <Card as="div" size="flush" className="flex min-h-0 min-w-0 flex-1 flex-col">
          <Tabs
            value={activeTab}
            onValueChange={(v) => setActiveTab(v as WorldTab)}
            className="flex h-full min-h-0 flex-col"
          >
            <TabsList
              variant="line"
              className="h-10 shrink-0 justify-start gap-0 border-b border-mcs-border-muted px-2 py-0"
            >
              <TabsTrigger value="properties" className="h-10 px-3 text-mcs-sm after:bg-mcs-accent">
                服务器属性
              </TabsTrigger>
              <TabsTrigger value="gamerule" className="h-10 px-3 text-mcs-sm after:bg-mcs-accent">
                游戏规则
              </TabsTrigger>
              <TabsTrigger value="datapack" className="h-10 px-3 text-mcs-sm after:bg-mcs-accent">
                数据包
              </TabsTrigger>
            </TabsList>
            <TabsContent
              value="properties"
              className="flex min-h-0 flex-1 flex-col overflow-y-auto p-4"
            >
              <PropertiesPanel
                properties={propertiesQuery.data}
                isLoading={propertiesQuery.isLoading}
                onSave={handleSaveProperties}
                onEditingChange={setPropertiesEditing}
                isRunning={isRunning}
                onRestart={() => handleRestart()}
                mcVersion={mcVersion}
              />
            </TabsContent>
            <TabsContent
              value="gamerule"
              className="flex min-h-0 flex-1 flex-col overflow-y-auto p-4"
            >
              <GamerulePanel
                instanceId={instanceId}
                mcVersion={mcVersion}
                isRconConnected={isRconConnected}
                msmpAvailable={msmpAvailable}
              />
            </TabsContent>
            <TabsContent
              value="datapack"
              className="flex min-h-0 flex-1 flex-col overflow-y-auto p-4"
            >
              <DatapackPanel
                instanceId={instanceId}
                isRconConnected={isRconConnected}
                mcVersion={mcVersion}
                mcVersionPending={statusQuery.isPending}
                onSendCommand={handleSendCommand}
              />
            </TabsContent>
          </Tabs>
        </Card>
      </div>

      {/* ── 属性编辑未保存守卫确认 ── */}
      <ConfirmDialog
        open={guard.isBlocked}
        onOpenChange={(open) => !open && guard.cancel()}
        title="属性编辑尚未保存"
        description="离开页面将丢失未保存的属性修改，确定离开吗？"
        cancelText="留下"
        confirmText="放弃修改并离开"
        danger
        onConfirm={() => {
          setPropertiesEditing(false)
          guard.proceed()
        }}
      />
    </div>
  )
}
