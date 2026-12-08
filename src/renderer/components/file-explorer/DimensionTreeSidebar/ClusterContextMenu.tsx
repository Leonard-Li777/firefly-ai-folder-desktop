/**
 * 自动分组与成员标签右键微调菜单（重命名 / 固定 / 拆分 / 移动标签）
 * 大文件模块化拆分：从 DimensionTreeSidebar.tsx 原样迁出
 */

import React from 'react'
import { MaterialIcon } from '../../../lib/utils'
import { t } from '@app/languages'
import type { ClusterContextMenuState } from './types'

export interface ClusterGroupSummary {
  clusterId: string
  code: string
  displayName: string
  memberKeys: string[]
}

export interface ClusterContextMenuProps {
  clusterContextMenu: ClusterContextMenuState | null
  isRenamingCluster: boolean
  renameClusterInput: string
  clusterGroupsInActiveRoot: ClusterGroupSummary[]
  setRenameClusterInput: (value: string) => void
  setIsRenamingCluster: (value: boolean) => void
  setClusterContextMenu: (value: ClusterContextMenuState | null) => void
  applyClusterOverrideAction: (
    action: 'rename' | 'pin' | 'split' | 'move_member',
    payload: Record<string, any>
  ) => Promise<void>
}

export const ClusterContextMenu: React.FC<ClusterContextMenuProps> = ({
  clusterContextMenu,
  isRenamingCluster,
  renameClusterInput,
  clusterGroupsInActiveRoot,
  setRenameClusterInput,
  setIsRenamingCluster,
  setClusterContextMenu,
  applyClusterOverrideAction
}) => {
  if (!clusterContextMenu) return null
  return (
    <>
      {clusterContextMenu && (
        <div
          data-testid="pan-cluster-context-menu"
          className="fixed z-50 min-w-[180px] rounded-md border border-border bg-popover p-1.5 text-xs text-popover-foreground shadow-lg"
          style={{
            left: Math.min(clusterContextMenu.x, Math.max(8, window.innerWidth - 220)),
            top: Math.min(clusterContextMenu.y, Math.max(8, window.innerHeight - 220))
          }}
        >
          {clusterContextMenu.kind === 'cluster' ? (
            isRenamingCluster ? (
              <form
                className="flex flex-col gap-1.5 p-1"
                onSubmit={e => {
                  e.preventDefault()
                  const trimmed = renameClusterInput.trim()
                  if (!trimmed) return
                  void applyClusterOverrideAction('rename', { newName: trimmed })
                }}
              >
                <input
                  data-testid="pan-cluster-rename-input"
                  type="text"
                  autoFocus
                  value={renameClusterInput}
                  onChange={e => setRenameClusterInput(e.target.value)}
                  placeholder={t('输入新分组名称')}
                  className="w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground outline-none focus:border-primary"
                />
                <div className="flex items-center justify-end gap-1">
                  <button
                    type="button"
                    onClick={() => {
                      setIsRenamingCluster(false)
                      setClusterContextMenu(null)
                    }}
                    className="rounded px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-muted"
                  >
                    {t('取消')}
                  </button>
                  <button
                    type="submit"
                    data-testid="pan-cluster-rename-confirm"
                    className="rounded bg-primary px-2 py-0.5 text-[11px] text-primary-foreground hover:bg-primary/90"
                  >
                    {t('确定')}
                  </button>
                </div>
              </form>
            ) : (
              <div className="flex flex-col gap-0.5">
                <button
                  type="button"
                  data-testid="pan-cluster-action-rename"
                  onClick={() => {
                    setRenameClusterInput(clusterContextMenu.displayName)
                    setIsRenamingCluster(true)
                  }}
                  className="flex w-full items-center gap-1.5 rounded px-2 py-1.5 text-left hover:bg-accent"
                >
                  <MaterialIcon icon="edit" className="text-sm text-muted-foreground" />
                  <span>{t('重命名分组')}</span>
                </button>
                <button
                  type="button"
                  data-testid="pan-cluster-action-pin"
                  onClick={() => {
                    const matched = clusterGroupsInActiveRoot.find(
                      c =>
                        c.code === clusterContextMenu.clusterCode ||
                        c.clusterId === clusterContextMenu.targetClusterId
                    )
                    void applyClusterOverrideAction('pin', {
                      pinnedMemberKeys: matched?.memberKeys || [],
                      pinnedDisplayName: clusterContextMenu.displayName,
                      pinnedMediaDomain: clusterContextMenu.mediaDomain
                    })
                  }}
                  className="flex w-full items-center gap-1.5 rounded px-2 py-1.5 text-left hover:bg-accent"
                >
                  <MaterialIcon icon="push_pin" className="text-sm text-muted-foreground" />
                  <span>{t('固定此分组')}</span>
                </button>
                <button
                  type="button"
                  data-testid="pan-cluster-action-split"
                  onClick={() => {
                    const matched = clusterGroupsInActiveRoot.find(
                      c =>
                        c.code === clusterContextMenu.targetClusterId ||
                        c.clusterId === clusterContextMenu.targetClusterId
                    )
                    void applyClusterOverrideAction('split', {
                      releasedMemberKeys: matched?.memberKeys || []
                    })
                  }}
                  className="flex w-full items-center gap-1.5 rounded px-2 py-1.5 text-left text-destructive hover:bg-accent"
                >
                  <MaterialIcon icon="call_split" className="text-sm" />
                  <span>{t('拆分此分组')}</span>
                </button>
              </div>
            )
          ) : (
            <div className="flex flex-col gap-0.5">
              <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
                {t('移动到分组')}
              </div>
              {clusterGroupsInActiveRoot
                .filter(c => c.code !== clusterContextMenu.targetClusterId)
                .map(dest => (
                  <button
                    key={dest.clusterId}
                    type="button"
                    data-testid="pan-cluster-action-move"
                    onClick={() => {
                      void applyClusterOverrideAction('move_member', {
                        memberKey: clusterContextMenu.memberKey,
                        destinationClusterId: dest.clusterId,
                        destinationDisplayName: dest.displayName
                      })
                    }}
                    className="flex w-full items-center gap-1.5 rounded px-2 py-1.5 text-left hover:bg-accent"
                  >
                    <MaterialIcon
                      icon="drive_file_move"
                      className="text-sm text-muted-foreground"
                    />
                    <span className="truncate">{dest.displayName}</span>
                  </button>
                ))}
              {clusterGroupsInActiveRoot.filter(c => c.code !== clusterContextMenu.targetClusterId)
                .length === 0 && (
                <div className="px-2 py-1 text-[11px] text-muted-foreground/70">
                  {t('暂无其他可移入分组')}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </>
  )
}
