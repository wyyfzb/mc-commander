/**
 * InstanceRequiredState —— 「本页所需的服务器当前不可用」的统一门（7 处页面/面板共用）
 *
 * 各页不得各自 gate 在 `!instanceId` 上、一律渲染「暂无服务器 + 去部署向导」：
 * `instanceId` 初值为 null、app-shell 只在**列表就绪后**才自动选第一个服务器，
 * 于是列表还在路上（刷新首帧）或请求失败时会持续显示「你没有服务器」，把用户推向一件
 * 当下没有意义的动作（正确动作是等/重试）。判据收敛到服务器列表本身，四态各自诚实：
 * 加载中 → 过渡占位；失败 → 报错可重试；确实为空 → 建服务器；有服务器待选中 → 过渡占位。
 */
import { Loader2, ServerOff } from 'lucide-react'
import { useNavigate } from 'react-router'
import { EmptyState } from '@/components/mcs/empty-state'
import { useInstances } from '@/api/queries'

/** 过渡态：列表未到，或有服务器但 app-shell 尚未完成自动选中（同一帧语义） */
function InstancePendingState() {
  return (
    <div
      className="flex h-full flex-col items-center justify-center gap-2 px-6 py-10 text-center"
      role="status"
      aria-live="polite"
    >
      <Loader2 className="size-6 animate-spin text-mcs-text-muted" aria-hidden />
      <p className="text-mcs-sm text-mcs-text-muted">正在载入服务器…</p>
    </div>
  )
}

export function InstanceRequiredState() {
  const navigate = useNavigate()
  const instancesQuery = useInstances()

  if (instancesQuery.isPending) return <InstancePendingState />
  if (instancesQuery.isError) {
    return (
      <EmptyState
        icon={ServerOff}
        title="服务器列表加载失败"
        hint="无法获取服务器列表，请检查面板连接后重试"
        action={{ label: '重试', onClick: () => void instancesQuery.refetch() }}
      />
    )
  }
  if ((instancesQuery.data?.length ?? 0) > 0) return <InstancePendingState />
  return (
    <EmptyState
      icon={ServerOff}
      title="暂无服务器"
      hint="使用部署向导创建第一个服务器"
      action={{ label: '部署新服务器', onClick: () => navigate('/instances?tab=deploy') }}
    />
  )
}
