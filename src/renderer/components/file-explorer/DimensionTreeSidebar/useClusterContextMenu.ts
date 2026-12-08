/**
 * 自动分组右键微调菜单状态与交互 Hook
 * 大文件模块化拆分：从 DimensionTreeSidebar.tsx 原样迁出
 */

import { useCallback,useEffect,useMemo,useState } from 'react'
import type { DimensionGroup } from '@firefly/types'
import type { ClusterContextMenuState } from './types'

export function useClusterContextMenu(params: {
  dimensionGroups: DimensionGroup[]
  workspaceId?: string | number
  workspacePath?: string
  onClusterOverrideApplied?: () => void
}) {
  const { dimensionGroups, workspaceId, workspacePath, onClusterOverrideApplied } = params

  const [clusterContextMenu, setClusterContextMenu] = useState<ClusterContextMenuState | null>(null)
  const [isRenamingCluster, setIsRenamingCluster] = useState(false)
  const [renameClusterInput, setRenameClusterInput] = useState('')

  // 关闭自动分组右键菜单（点击外部或按下 Esc）
  useEffect(() => {
    if (!clusterContextMenu) return
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setClusterContextMenu(null)
        setIsRenamingCluster(false)
      }
    }
    const handlePointerDown = (ev: MouseEvent) => {
      const target = ev.target as HTMLElement | null
      if (target?.closest('[data-testid="pan-cluster-context-menu"]')) return
      setClusterContextMenu(null)
      setIsRenamingCluster(false)
    }
    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('mousedown', handlePointerDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('mousedown', handlePointerDown)
    }
  }, [clusterContextMenu])

  const handleOpenClusterContextMenu = useCallback((state: ClusterContextMenuState) => {
    setIsRenamingCluster(false)
    setRenameClusterInput(state.displayName)
    setClusterContextMenu(state)
  }, [])

  const applyClusterOverrideAction = useCallback(
    async (
      overrideType: 'rename' | 'pin' | 'split' | 'move_member',
      payload: Record<string, any>
    ) => {
      if (!clusterContextMenu) return
      const api = (window as any)?.electronAPI?.analyzedDirectory?.applyPanClusterOverride
      if (typeof api !== 'function') {
        setClusterContextMenu(null)
        setIsRenamingCluster(false)
        return
      }
      const effectiveWsId =
        workspaceId !== undefined && workspaceId !== null
          ? String(workspaceId)
          : workspacePath || 'default'
      try {
        await api({
          workspaceId: effectiveWsId,
          rootGroupCode: clusterContextMenu.rootGroupCode,
          overrideType,
          targetClusterId: clusterContextMenu.targetClusterId,
          payload
        })
        onClusterOverrideApplied?.()
      } catch (err) {
        console.warn('[DimensionTreeSidebar] 应用分组微调操作失败:', err)
      } finally {
        setClusterContextMenu(null)
        setIsRenamingCluster(false)
      }
    },
    [clusterContextMenu, workspaceId, workspacePath, onClusterOverrideApplied]
  )

  // 计算当前右键所在维度组的全部自动分组列表及其成员键（用于固定与移动标签）
  const clusterGroupsInActiveRoot = useMemo(() => {
    if (!clusterContextMenu) return []
    const group = dimensionGroups.find(g => (g.code || '') === clusterContextMenu.rootGroupCode)
    if (!group || !Array.isArray(group.tags)) return []
    const clusters: Array<{
      clusterId: string
      code: string
      displayName: string
      memberKeys: string[]
    }> = []
    for (const tag of group.tags) {
      if (
        (tag.meta?.isClusterNode === true || tag.code?.includes('.cluster_')) &&
        tag.meta?.clusterRole !== 'group'
      ) {
        const cCode = tag.code || ''
        const memberKeys = group.tags
          .filter(
            m =>
              m.viaParentCode === cCode &&
              !(m.meta?.isClusterNode === true || m.code?.includes('.cluster_'))
          )
          .map(m => m.code || m.tagValue)
          .filter(Boolean)
        clusters.push({
          clusterId: (tag.meta?.clusterId as string) || tag.tagValue,
          code: cCode,
          displayName: tag.tagValue,
          memberKeys
        })
      }
    }
    return clusters
  }, [clusterContextMenu, dimensionGroups])

  return {
    clusterContextMenu,
    setClusterContextMenu,
    isRenamingCluster,
    setIsRenamingCluster,
    renameClusterInput,
    setRenameClusterInput,
    handleOpenClusterContextMenu,
    applyClusterOverrideAction,
    clusterGroupsInActiveRoot
  }
}
