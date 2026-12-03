import type React from 'react'

type WorkspaceSettingsModule = { default: React.ComponentType }

let inflightOrResolved: Promise<WorkspaceSettingsModule> | null = null

/**
 * 工作目录设置弹窗异步加载器（模块级稳定引用，供 App.tsx LazyMount 与预取器共用同一 Promise）。
 * 失败时自动清空缓存引用并上报警告，避免空闲/悬停预取阶段的瞬时失败污染后续首次打开。
 */
export const loadWorkspaceSettingsDialog = (): Promise<WorkspaceSettingsModule> => {
  if (!inflightOrResolved) {
    inflightOrResolved = import('../components/settings/WorkspaceSettingsDialog')
      .then(m => ({ default: m.WorkspaceSettingsDialog }))
      .catch(err => {
        inflightOrResolved = null
        console.warn('[WorkspaceSettingsPrefetch] 预取/加载工作目录设置弹窗失败:', err)
        throw err
      })
  }
  return inflightOrResolved
}

/**
 * 幂等预取工作目录设置弹窗壳（用于主界面就绪空闲预取与高频入口悬停/聚焦预热）。
 */
export function prefetchWorkspaceSettingsDialog(): void {
  void loadWorkspaceSettingsDialog().catch(() => {
    // 警告已在 loadWorkspaceSettingsDialog 内统一上报，此处避免未捕获 Promise rejection
  })
}

/** 仅用于单测隔离，不参与生产逻辑 */
export function resetWorkspaceSettingsPrefetchForTest(): void {
  inflightOrResolved = null
}
