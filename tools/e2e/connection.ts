import { test, type Page } from '@playwright/test'

/** 仅用于本地 mock，取值与 mock-server.mjs 的会话校验一致。 */
export const MOCK_SESSION_TOKEN = 'e2e-mock-session-token-0000000001'

/** 普通已连接场景使用管理员会话；直连场景由表单输入，不通过存储注入 Key。 */
export async function setupConnection(page: Page) {
  const origin = new URL(test.info().project.use.baseURL!).origin
  await page.addInitScript(
    ({ origin, token }) => {
      if (
        window !== window.top ||
        window.location.origin !== origin ||
        localStorage.getItem('mcs-session')
      )
        return
      localStorage.setItem(
        'mcs-session',
        JSON.stringify({
          token,
          sessionId: 'sess-mock-1',
          expiresAt: new Date(Date.now() + 6 * 86_400_000).toISOString(),
          issuedFor: origin,
        }),
      )
    },
    { origin, token: MOCK_SESSION_TOKEN },
  )
}
