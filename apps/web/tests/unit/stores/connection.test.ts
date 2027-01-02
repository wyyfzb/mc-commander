/**
 * connection store：凭据就绪口径（安全主线）
 * 就绪 = 本面板可用的凭据存在——API Key，或**属于本面板**的登录会话。
 * 会话属于别的面板时不算就绪，否则会出现「进得去面板、所有查询都被禁用」的死角。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useAuthStore } from '@/stores/auth'
import { hasUsableCredentials, useConnectionStore } from '@/stores/connection'

const PANEL_A = 'https://panel-a.example.com'
const PANEL_B = 'https://panel-b.example.com'
const future = () => new Date(Date.now() + 60_000).toISOString()
const bindSession = (issuedFor?: string) =>
  useAuthStore
    .getState()
    .setSession({ token: 'tok-1', sessionId: 'sess-1', expiresAt: future(), issuedFor })

describe('连接就绪判定（凭据 × 面板）', () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    useAuthStore.getState().clearSession()
    useConnectionStore.setState({ baseUrl: '', apiKey: '', status: 'unconfigured' })
  })

  it('只有 API Key → 就绪（自动化通道）', () => {
    useConnectionStore.setState({ apiKey: 'key-1' })
    useConnectionStore.getState().refreshStatus()
    expect(useConnectionStore.getState().status).toBe('ready')
  })

  it('直连只写面板地址，刷新不再具备直连凭据', async () => {
    const writes = vi.spyOn(Storage.prototype, 'setItem')
    try {
      useConnectionStore.getState().setConfig({ baseUrl: PANEL_A, apiKey: 'demo' }, 'required')
      expect(useConnectionStore.getState()).toMatchObject({ apiKey: 'demo', status: 'ready' })
      expect(writes.mock.calls).toEqual([['mcs-connection', JSON.stringify({ baseUrl: PANEL_A })]])
      expect(sessionStorage.length).toBe(0)
    } finally {
      writes.mockRestore()
    }
    vi.resetModules()
    const refreshed = await import('@/stores/connection')
    expect(refreshed.useConnectionStore.getState()).toMatchObject({
      baseUrl: PANEL_A,
      apiKey: '',
      status: 'unconfigured',
    })
    expect(refreshed.hasUsableCredentials()).toBe(false)
  })

  it('启动清除连接记录中的多余字段，不恢复直连 Key，不影响同面板管理员登录', async () => {
    bindSession(PANEL_A)
    localStorage.setItem('mcs-connection', JSON.stringify({ baseUrl: PANEL_A, apiKey: 'demo' }))
    vi.resetModules()
    const refreshed = await import('@/stores/connection')
    expect(JSON.parse(localStorage.getItem('mcs-connection')!)).toEqual({ baseUrl: PANEL_A })
    expect(refreshed.useConnectionStore.getState()).toMatchObject({
      baseUrl: PANEL_A,
      apiKey: '',
      status: 'ready',
    })
    expect(refreshed.hasUsableCredentials()).toBe(true)
  })

  it('启动清理时无法改写就移除记录，内存保留地址但不能直连', async () => {
    localStorage.setItem('mcs-connection', JSON.stringify({ baseUrl: PANEL_A, apiKey: 'demo' }))
    const writes = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('浏览器存储不可写')
    })
    try {
      vi.resetModules()
      const refreshed = await import('@/stores/connection')
      expect(refreshed.useConnectionStore.getState()).toMatchObject({
        baseUrl: PANEL_A,
        apiKey: '',
        status: 'unconfigured',
      })
      expect(localStorage.getItem('mcs-connection')).toBeNull()
    } finally {
      writes.mockRestore()
    }
  })

  it('只改地址时等价地址保留 Key，切换面板不沿用，切回也不恢复', () => {
    const { setConfig } = useConnectionStore.getState()
    setConfig({ baseUrl: PANEL_A, apiKey: 'demo' })
    setConfig({ baseUrl: PANEL_A + '/' })
    expect(useConnectionStore.getState().apiKey).toBe('demo')
    setConfig({ baseUrl: PANEL_A + '/other' })
    expect(useConnectionStore.getState()).toMatchObject({ apiKey: '', status: 'unconfigured' })
    setConfig({ baseUrl: PANEL_A })
    expect(hasUsableCredentials()).toBe(false)
  })

  it('只有属于本面板的会话 → 就绪', () => {
    useConnectionStore.setState({ baseUrl: PANEL_B })
    bindSession(PANEL_B)
    useConnectionStore.getState().refreshStatus()
    expect(useConnectionStore.getState().status).toBe('ready')
  })

  it('会话属于别的面板且无 Key → 不就绪（不留「查询全被禁用」的死角）', () => {
    useConnectionStore.setState({ baseUrl: PANEL_B })
    bindSession(PANEL_A)
    useConnectionStore.getState().refreshStatus()
    expect(useConnectionStore.getState().status).toBe('unconfigured')
    expect(hasUsableCredentials()).toBe(false)
  })

  it('setConfig 换地址即时重算：换到会话所属面板即就绪', () => {
    bindSession(PANEL_A)
    useConnectionStore.getState().setConfig({ baseUrl: PANEL_B })
    expect(useConnectionStore.getState().status).toBe('unconfigured')
    useConnectionStore.getState().setConfig({ baseUrl: PANEL_A })
    expect(useConnectionStore.getState().status).toBe('ready')
  })

  it('要求持久化时写入失败不切换连接；登录切地址和退出清 Key 仍即时生效', () => {
    const { setConfig } = useConnectionStore.getState()
    expect(setConfig({ baseUrl: PANEL_A, apiKey: 'demo' })).toBe(true)
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('浏览器存储不可用')
    })
    try {
      expect(setConfig({ baseUrl: PANEL_B, apiKey: '' }, 'required')).toBe(false)
      expect(useConnectionStore.getState()).toMatchObject({
        baseUrl: PANEL_A,
        apiKey: 'demo',
        status: 'ready',
      })
      expect(setConfig({ baseUrl: PANEL_B })).toBe(false)
      expect(useConnectionStore.getState()).toMatchObject({
        baseUrl: PANEL_B,
        apiKey: '',
        status: 'unconfigured',
      })
      expect(setConfig({ apiKey: 'demo' })).toBe(false)
      expect(useConnectionStore.getState().status).toBe('ready')
      expect(setConfig({ apiKey: '' })).toBe(false)
      expect(useConnectionStore.getState()).toMatchObject({
        baseUrl: PANEL_B,
        apiKey: '',
        status: 'unconfigured',
      })
    } finally {
      spy.mockRestore()
    }
  })

  it('旧会话（无签发面板信息）→ 按适用处理，保持既有行为', () => {
    useConnectionStore.setState({ baseUrl: PANEL_B })
    bindSession()
    useConnectionStore.getState().refreshStatus()
    expect(useConnectionStore.getState().status).toBe('ready')
  })

  it('异面板会话 + 该面板的 Key → 就绪（Key 通道可用）', () => {
    useConnectionStore.setState({ baseUrl: PANEL_B, apiKey: 'key-b' })
    bindSession(PANEL_A)
    useConnectionStore.getState().refreshStatus()
    expect(useConnectionStore.getState().status).toBe('ready')
    expect(hasUsableCredentials()).toBe(true)
  })
})
