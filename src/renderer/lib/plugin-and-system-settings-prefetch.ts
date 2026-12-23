import type React from 'react'

type PluginCenterModule = { default: React.ComponentType }
type SystemSettingsModule = { default: React.ComponentType }

let pluginCenterInflightOrResolved: Promise<PluginCenterModule> | null = null
let systemSettingsInflightOrResolved: Promise<SystemSettingsModule> | null = null

/**
 * 插件中心全屏浮层异步加载器（模块级稳定引用，供 App.tsx LazyMount 与预取器共用同一 Promise）。
 * 失败时自动清空缓存引用并上报警告，避免空闲/悬停预取阶段的瞬时失败污染后续首次打开。
 */
export const loadPluginCenterOverlay = (): Promise<PluginCenterModule> => {
  if (!pluginCenterInflightOrResolved) {
    pluginCenterInflightOrResolved = import('../components/plugin-center/PluginCenterOverlay')
      .then(m => ({ default: m.PluginCenterOverlay }))
      .catch(err => {
        pluginCenterInflightOrResolved = null
        console.warn('[PluginAndSystemSettingsPrefetch] 预取/加载插件中心失败:', err)
        throw err
      })
  }
  return pluginCenterInflightOrResolved
}

/**
 * 幂等预取插件中心主壳（用于主界面就绪空闲预取与高频入口悬停/聚焦预热）。
 */
export function prefetchPluginCenterOverlay(): void {
  void loadPluginCenterOverlay().catch(() => {
    // 警告已在 loadPluginCenterOverlay 内统一上报，此处避免未捕获 Promise rejection
  })
}

/**
 * 系统设置弹窗异步加载器（模块级稳定引用，供 App.tsx LazyMount 与预取器共用同一 Promise）。
 * 失败时自动清空缓存引用并上报警告，避免空闲/悬停预取阶段的瞬时失败污染后续首次打开。
 */
export const loadSystemSettingsDialog = (): Promise<SystemSettingsModule> => {
  if (!systemSettingsInflightOrResolved) {
    systemSettingsInflightOrResolved = import('../components/settings/SystemSettingsDialog')
      .then(m => ({ default: m.SystemSettingsDialog }))
      .catch(err => {
        systemSettingsInflightOrResolved = null
        console.warn('[PluginAndSystemSettingsPrefetch] 预取/加载系统设置弹窗失败:', err)
        throw err
      })
  }
  return systemSettingsInflightOrResolved
}

/**
 * 幂等预取系统设置弹窗主壳（用于主界面就绪空闲预取与高频入口悬停/聚焦预热）。
 */
export function prefetchSystemSettingsDialog(): void {
  void loadSystemSettingsDialog().catch(() => {
    // 警告已在 loadSystemSettingsDialog 内统一上报，此处避免未捕获 Promise rejection
  })
}

/** 仅用于单测隔离，不参与生产逻辑 */
export function resetPluginAndSystemSettingsPrefetchForTest(): void {
  pluginCenterInflightOrResolved = null
  systemSettingsInflightOrResolved = null
}
