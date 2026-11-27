/**
 * AboutSettings —— 「关于」子页正文：静态介绍 + 版本更新 + 运行环境。
 *
 * 单独成 chunk 按需加载：更新检查（1h 查询）与运行环境（上游清单）只服务低频的
 * 关于页，静态并进入口会让所有路由为一个可能一年才打开一次的页面付首访体积。
 * 组合顺序即页面顺序：先身份与静态信息，再是版本/环境这类可操作状态。
 */
import { AboutPanel } from './about-panel'
import { UpdateCheckSection } from './update-check-section'
import { RuntimeStatusSection } from './runtime-status-section'

export function AboutSettings() {
  return (
    <div className="flex flex-col gap-4">
      <AboutPanel />
      <UpdateCheckSection />
      <RuntimeStatusSection />
    </div>
  )
}
