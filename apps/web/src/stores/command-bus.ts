import { create } from 'zustand'

/**
 * 命令总线 —— Cmd+K 命令面板（全局）与命令执行器之间的桥
 * 双槽设计：
 * - baseRunner：AppShell 全局执行器（命令面板全站可用）
 * - overlayRunner：仪表盘挂载时的终端回显执行器（高优先级，卸载自动回退）
 * 面板消费 runner = overlayRunner ?? baseRunner
 */
type CommandRunner = (command: string) => void

interface CommandBusState {
  /** 全局执行器（CommandBridge 注册；快捷命令需确认时在此拦截） */
  baseRunner: CommandRunner | null
  /** 快捷执行器（CommandBridge 注册；不复用专家输入通道） */
  shortcutRunner: CommandRunner | null
  /** 终端专家输入执行器（仪表盘 CommandInput 注册，不弹命令确认） */
  overlayRunner: CommandRunner | null
  setBaseRunner: (runner: CommandRunner | null) => void
  setShortcutRunner: (runner: CommandRunner | null) => void
  setOverlayRunner: (runner: CommandRunner | null) => void
}

export const useCommandBus = create<CommandBusState>()((set) => ({
  baseRunner: null,
  shortcutRunner: null,
  overlayRunner: null,
  setBaseRunner: (runner) => set({ baseRunner: runner }),
  setShortcutRunner: (runner) => set({ shortcutRunner: runner }),
  setOverlayRunner: (runner) => set({ overlayRunner: runner }),
}))
