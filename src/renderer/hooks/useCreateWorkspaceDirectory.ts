import { useCallback } from 'react'
import { WorkspaceDirectory } from '@firefly/types'
import { logger, LogCategory } from '@firefly/shared'
import { t } from '@app/languages'
import { toast } from '../components/common/Toast'
import { useVirtualDirectoryStore } from '../stores/virtual-directory-store'
import { useAnalyzedDirectoryStore } from '../stores/analyzed-directory-store'
import { useFileExplorerStore } from '../stores/app-store'
import { useSettingsStore } from '../stores/settings-store'
import { useTierStore } from '../stores/tier-store'
import { getAuthGateRuntime } from '../lib/region-startup-gate'
import { getEditionPolicy } from '../../shared/edition'

export type WorkspaceDirType = 'SPEEDY' | 'PRIVATE'

export interface CreateWorkspaceOptions {
  /** 可选：创建并选中工作目录后的自定义处理（例如 RealDirectory 直接复用当前视图选中逻辑） */
  onWorkspaceSelected?: (directory: WorkspaceDirectory) => Promise<void> | void
  /** 可选：列表刷新后附加回调 */
  onDirectoriesLoaded?: (directories: WorkspaceDirectory[]) => Promise<void> | void
  /** 可选：非 RealDirectory 视图创建完成后跳转到 `/real-directory` */
  navigate?: (path: string) => void
}

/**
 * 模块级全局防重入锁（Spec v1.8 §2.3 / Ticket 04）：
 * 覆盖跨多视图并发点击及「登录成功 → 弹出系统目录选择器 → 落库完成」整段续接窗口。
 */
let createWorkspaceInFlight = false

export function isCreateWorkspaceInFlight(): boolean {
  return createWorkspaceInFlight
}

export function resetCreateWorkspaceInFlightForTest(): void {
  createWorkspaceInFlight = false
}

function isAuthRequiredError(errOrRes: unknown): boolean {
  if (!errOrRes || typeof errOrRes !== 'object') return false
  const record = errOrRes as { ok?: unknown; code?: unknown; message?: unknown }
  if (record.ok === false && record.code === 'ERR_AUTH_REQUIRED') return true
  if (record.code === 'ERR_AUTH_REQUIRED') return true
  if (typeof record.message === 'string' && record.message.includes('ERR_AUTH_REQUIRED')) {
    return true
  }
  return false
}

async function runFolderPickerAndPersist(
  dirType: WorkspaceDirType,
  options?: CreateWorkspaceOptions
): Promise<boolean> {
  const api = window.electronAPI
  if (!api?.utils?.showOpenDialog || !api?.addWorkspaceDirectory) {
    return false
  }

  try {
    const result = await api.utils.showOpenDialog({
      properties: ['openDirectory']
    })

    if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
      return false
    }

    const directoryPath = result.filePaths[0]
    const directoryName = directoryPath.split(/[\\/]/).pop() || directoryPath

    const newDirectory: WorkspaceDirectory = {
      path: directoryPath,
      name: directoryName,
      type: dirType,
      recursive: true,
      isActive: true,
      lastScanAt: null,
      createdAt: new Date(),
      updatedAt: new Date()
    }

    const addRes: unknown = await api.addWorkspaceDirectory(newDirectory)
    if (addRes && typeof addRes === 'object' && (addRes as { ok?: unknown }).ok === false) {
      if (isAuthRequiredError(addRes)) {
        getAuthGateRuntime().dispatch({
          type: 'PREEMPT_MANDATORY',
          reason: 'has_ever_logged_in',
          view: 'online',
          pendingIntent: { kind: 'create_workspace', dirType }
        })
        return false
      }
      const errMsg =
        typeof (addRes as { message?: unknown }).message === 'string' &&
        (addRes as { message?: string }).message
          ? (addRes as { message: string }).message
          : t('添加工作目录失败')
      toast.error(errMsg, 5000)
      return false
    }

    const allDirectories = (await api.getAllWorkspaceDirectories?.()) || []
    useVirtualDirectoryStore.getState().setWorkspaceDirectories(allDirectories)
    useAnalyzedDirectoryStore.getState().setWorkspaceDirectories(allDirectories)
    await options?.onDirectoriesLoaded?.(allDirectories)

    const isPathEqual =
      api.utils?.isPathEqual ?? ((a: string, b: string) => a.toLowerCase() === b.toLowerCase())
    const officialDirectory = allDirectories.find(d => isPathEqual(d.path, directoryPath))
    const targetDir = officialDirectory || newDirectory

    if (options?.onWorkspaceSelected) {
      await options.onWorkspaceSelected(targetDir)
    } else {
      await api.setCurrentWorkspaceDirectory?.(targetDir.path)
      useVirtualDirectoryStore.getState().setCurrentWorkspaceDirectory(targetDir)
      useAnalyzedDirectoryStore.getState().setCurrentWorkspaceDirectory(targetDir)
      const explorerStore = useFileExplorerStore.getState()
      explorerStore.setFiles([])
      explorerStore.setDirectories([])
      explorerStore.setSelectedFiles([])
      options?.navigate?.('/real-directory')
    }

    if (targetDir?.id && getEditionPolicy().hasCapability('workflow_engine')) {
      useSettingsStore.getState().openWorkspaceSettings({
        workspaceId: targetDir.id,
        targetTab: 'wizard'
      })
    }
    return true
  } catch (error: unknown) {
    if (isAuthRequiredError(error)) {
      getAuthGateRuntime().dispatch({
        type: 'PREEMPT_MANDATORY',
        reason: 'has_ever_logged_in',
        view: 'online',
        pendingIntent: { kind: 'create_workspace', dirType }
      })
      return false
    }
    logger.error(LogCategory.RENDERER, '添加工作目录失败:', error)
    const msg = error instanceof Error ? error.message : t('添加工作目录失败')
    toast.error(msg.replace(/^Error invoking remote method.*?: Error: /, ''), 5000)
    return false
  }
}

/**
 * 认证成功后的无缝建目录续接执行器（由 App.tsx 在 AUTH_COMPLETED / GATE_RECONCILED 消费 `create_workspace` 意图时调用）：
 * - 续接入口即刻加锁 `createWorkspaceInFlight` 直至目录选择与落库结束；
 * - `license.getStatus()` 异常不阻断续接，`syncFromCloud()` 仅后台 fire-and-forget，绝不同步阻塞目录选择器弹出。
 */
export async function continueCreateWorkspaceAfterAuth(
  dirType: WorkspaceDirType,
  options?: CreateWorkspaceOptions
): Promise<boolean> {
  if (createWorkspaceInFlight) {
    return false
  }
  createWorkspaceInFlight = true
  try {
    // 刷新本地授权快照（异常仅记录 warn 绝不阻断目录选择续接），syncFromCloud 后台 fire-and-forget
    try {
      await window.electronAPI?.license?.getStatus?.()
    } catch (err) {
      logger.warn(LogCategory.RENDERER, '[useCreateWorkspaceDirectory] 续接刷新授权状态失败:', err)
    }
    void useTierStore
      .getState()
      .syncFromCloud()
      .catch(err => {
        logger.warn(
          LogCategory.RENDERER,
          '[useCreateWorkspaceDirectory] 续接后台同步权益失败:',
          err
        )
      })
    return await runFolderPickerAndPersist(dirType, options)
  } finally {
    createWorkspaceInFlight = false
  }
}

/**
 * 统一创建工作目录 Hook（收敛 RealDirectory / AnalyzedDirectory×2 / VirtualDirectory / Organize 全部 5 处入口）
 */
export function useCreateWorkspaceDirectory(options?: CreateWorkspaceOptions) {
  const onWorkspaceSelected = options?.onWorkspaceSelected
  const onDirectoriesLoaded = options?.onDirectoriesLoaded
  const navigate = options?.navigate

  const createWorkspaceDirectory = useCallback(
    async (dirType: WorkspaceDirType = 'SPEEDY'): Promise<void> => {
      if (createWorkspaceInFlight) {
        return
      }

      // 萤核千寻（search_free）无账号/授权门禁，直接弹出系统目录选择器
      if (getEditionPolicy().hasCapability('cloud_account')) {
        const runtime = getAuthGateRuntime()
        if (runtime.hydrationFailed || !runtime.startupGateHydrated) {
          return
        }
        if (runtime.session.mode !== 'idle') {
          return
        }

        // 探索态或未进入正式授权态：立即以缓存视图或 online 弹可关闭登录窗
        if (runtime.isGuestPreviewAllowed || !runtime.isAuthorizedFormalState) {
          runtime.openOptionalAuth(
            { kind: 'create_workspace', dirType },
            runtime.cachedProbeView ?? 'online'
          )
          return
        }
      }

      createWorkspaceInFlight = true
      try {
        await runFolderPickerAndPersist(dirType, {
          onWorkspaceSelected,
          onDirectoriesLoaded,
          navigate
        })
      } finally {
        createWorkspaceInFlight = false
      }
    },
    [navigate, onDirectoriesLoaded, onWorkspaceSelected]
  )

  return { createWorkspaceDirectory }
}
