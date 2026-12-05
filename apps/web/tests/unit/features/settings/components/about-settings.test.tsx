/**
 * AboutSettings 组合测试：关于页必须同时承载静态介绍与版本/运行环境。
 *
 * 「更新与运行环境住关于页」是这次信息架构调整的核心，故用组合测试锁住；
 * 单个区块的细节由 about-panel / update-check-section / runtime 各自用例覆盖。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { setupServer } from 'msw/node'
import { handlers } from '@tests/support/handlers'
import { AboutSettings } from '@/features/settings/components/about-settings'
import { useConnectionStore } from '@/stores/connection'

const server = setupServer(...handlers)
beforeAll(() => server.listen({ onUnhandledFrame: 'error' }))
afterAll(() => server.close())

beforeEach(() => {
  useConnectionStore.setState({
    baseUrl: 'https://192.168.1.100:25566',
    apiKey: 'demo-key-123',
    status: 'ready',
  })
  sessionStorage.clear()
})

function renderSettings() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <AboutSettings />
    </QueryClientProvider>,
  )
}

describe('AboutSettings', () => {
  it('同一页里同时有应用信息、更新检查与运行环境', async () => {
    renderSettings()
    // 静态介绍
    expect(screen.getByRole('heading', { name: 'MC Commander', level: 3 })).toBeInTheDocument()
    expect(screen.getByText('GitHub 仓库')).toBeInTheDocument()
    // 版本查询离线不能判定为已是最新。
    expect(await screen.findByText('没查到最新版本')).toBeInTheDocument()
    // 运行环境（默认 MSW：健康态）
    expect(await screen.findByText('运行环境正常')).toBeInTheDocument()
  })
})
