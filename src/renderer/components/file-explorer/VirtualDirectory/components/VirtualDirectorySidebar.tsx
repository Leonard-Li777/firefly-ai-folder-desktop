import React from 'react'
import { t } from '@app/languages'
import { getFileNameFromPath, resolveWorkspaceSwapFileNameDisplay } from '@firefly/shared'
import { TreeView } from '../../../../components/common/TreeView'
import { MaterialIcon, cn } from '../../../../lib/utils'
import { FileTypeIcon, extractFileExtension } from '../../../../components/common/FileTypeIcon'
import {
  VirtualDirectory as VirtualDirectoryType,
  VirtualDirectoryNode,
  WorkspaceDirectory,
  DimensionGroup,
  SelectedTag,
  UnionMode
} from '@firefly/types'
import { DimensionTreeSidebar } from '../../DimensionTreeSidebar'
import { useKeyboardNavigation, findParentDirectoryForFile } from '../hooks/useKeyboardNavigation'
import { PersistentTooltip } from '../../../common/PersistentTooltip'
import { ONBOARDING_BADGES } from '../../../../constants/onboarding-badges'

export interface VirtualDirectorySidebarProps {
  virtualDirectories: VirtualDirectoryType[]
  selectedId: number | null
  setSelectedId: (id: number | null) => void
  currentVD: VirtualDirectoryType | undefined
  isExportMode: boolean
  currentWorkspaceDirectory: WorkspaceDirectory | null
  dimensionGroups: DimensionGroup[]
  pathCountMap?: Record<string, number>
  isDimensionLoading: boolean
  /** 分类维度标签筛选是否正在加载（驱动当前点击标签行 0ms 小转圈） */
  isTagFiltering?: boolean
  unionMode: UnionMode
  onSelectionChange: (
    tagsSet: Set<string>,
    reason: 'toggle' | 'selectAll' | 'invert' | 'clear',
    updatedParentTagMap: Map<string, string[]>
  ) => void
  onModeChange: (mode: UnionMode) => void
  onTagClick: (tag: SelectedTag) => void
  treeData: VirtualDirectoryNode[]
  rootNode: VirtualDirectoryNode | null
  selectedNode: VirtualDirectoryNode | null
  activeItem: any | null
  onSelectVirtualFile: (fileNode: any, parentNode?: VirtualDirectoryNode | null | 'ROOT') => void
  onSelectVirtualDirectory: (dirNode: VirtualDirectoryNode) => void
  onClearVirtualSelection: (nextActiveItem?: any | null) => void
  fileListFiles: any[]
  sidebarCollapsed: boolean
  setSidebarCollapsed: (collapsed: boolean) => void
  entitlements: any[] | undefined
  vdirSlotLimit: number
  computed_limits: any
  setRenamingId: (id: number | null) => void
  handleRegenerate: (vd: VirtualDirectoryType) => Promise<void>
  handleDelete: (id: number) => void
  vdirMultiSelectMode: boolean
  setVdirMultiSelectMode: (mode: boolean) => void
  vdirSidebarTab: 'directory' | 'dimensions'
  setVdirSidebarTab: (tab: 'directory' | 'dimensions') => void
  expandedKeys: Set<string>
  setExpandedKeys: React.Dispatch<React.SetStateAction<Set<string>>>
}

export const VirtualDirectorySidebar: React.FC<VirtualDirectorySidebarProps> = React.memo(
  ({
    virtualDirectories,
    selectedId,
    setSelectedId,
    currentVD,
    isExportMode,
    currentWorkspaceDirectory,
    dimensionGroups,
    pathCountMap,
    isDimensionLoading,
    isTagFiltering = false,
    unionMode,
    onSelectionChange,
    onModeChange,
    onTagClick,
    treeData,
    rootNode,
    selectedNode,
    activeItem,
    onSelectVirtualFile,
    onSelectVirtualDirectory,
    onClearVirtualSelection,
    fileListFiles,
    sidebarCollapsed,
    setSidebarCollapsed,
    entitlements,
    vdirSlotLimit,
    computed_limits,
    setRenamingId,
    handleRegenerate,
    handleDelete,
    vdirMultiSelectMode,
    setVdirMultiSelectMode,
    vdirSidebarTab,
    setVdirSidebarTab,
    expandedKeys,
    setExpandedKeys
  }) => {
    const swapFileNameDisplay = resolveWorkspaceSwapFileNameDisplay(
      currentWorkspaceDirectory?.workspace_config
    )

    const { handleTreeKeyDown } = useKeyboardNavigation({
      treeData,
      rootNode,
      expandedKeys,
      activeItem,
      onSelectVirtualFile,
      onSelectVirtualDirectory,
      fileListFiles
    })

    const childrenCacheRef = React.useRef(
      new WeakMap<VirtualDirectoryNode, VirtualDirectoryNode[]>()
    )

    const getTreeChildren = React.useCallback((n: VirtualDirectoryNode) => {
      let cached = childrenCacheRef.current.get(n)
      if (cached) return cached

      const subdirs = n.subdirectories || []
      const files = (n.files || []).map((f: any) => ({
        ...f,
        isFile: true,
        _rawName: f.name,
        _rawSmartName: f.smartName,
        name: f.smartName || f.name || getFileNameFromPath(f.originalPath) || 'unknown',
        parent: n.name,
        subdirectories: [],
        files: [],
        fileCount: 0,
        totalSize: 0
      }))
      cached = [...subdirs, ...files] as VirtualDirectoryNode[]
      childrenCacheRef.current.set(n, cached)
      return cached
    }, [])

    const dimensionTabBadge = isExportMode
      ? ONBOARDING_BADGES.EXPORT_DIMENSION_TAB
      : ONBOARDING_BADGES.VDIR_DIMENSION_TAB

    return (
      <div className="flex flex-col h-full border-r border-[var(--surface-band-border)] bg-[var(--surface-sidebar)]">
        {/* Tab 选项卡 */}
        <div className="flex border-b border-[var(--surface-band-border)] bg-[var(--surface-panel-header)] px-2 flex-shrink-0 h-[44px]">
          <button
            data-testid="vdir-tab-directory"
            title={t('文件目录')}
            onClick={() => {
              setVdirSidebarTab('directory')
              onClearVirtualSelection(selectedNode)
            }}
            className={cn(
              'flex-1 min-w-0 text-xs px-2 font-medium transition-colors text-center cursor-pointer relative block h-full leading-[44px] truncate i18n-truncate',
              vdirSidebarTab === 'directory'
                ? 'text-primary font-semibold border-b-2 border-primary -mb-px'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            {t('文件目录')}
          </button>
          <PersistentTooltip
            key={dimensionTabBadge.id}
            mode="badge"
            id={dimensionTabBadge.id}
            step={dimensionTabBadge.step}
            badgeText={dimensionTabBadge.badgeText}
            position={dimensionTabBadge.position}
            triggerClassName="flex-1 min-w-0 h-full"
            visible={true}
          >
            <button
              data-testid="vdir-tab-dimensions"
              title={t('分类维度')}
              onClick={() => {
                setVdirSidebarTab('dimensions')
                onClearVirtualSelection(null)
              }}
              className={cn(
                'w-full min-w-0 text-xs px-2 font-medium transition-colors text-center cursor-pointer relative block h-full leading-[44px] truncate i18n-truncate',
                vdirSidebarTab === 'dimensions'
                  ? 'text-primary font-semibold border-b-2 border-primary -mb-px'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {t('分类维度')}
            </button>
          </PersistentTooltip>
        </div>

        {vdirSidebarTab === 'dimensions' && !isExportMode && (
          <div className="px-3 py-2 border-b border-border/80 flex items-center justify-between flex-shrink-0 bg-muted/5">
            <span className="text-[11px] font-medium text-muted-foreground flex items-center gap-1">
              <MaterialIcon icon="tune" className="text-[12px]" />
              {t('筛选模式')}
            </span>
            <div className="flex items-center space-x-2">
              <span className="text-[11px] text-muted-foreground">{t('多选')}</span>
              <button
                data-testid="vdir-multiselect-toggle"
                role="switch"
                aria-checked={vdirMultiSelectMode}
                onClick={() => {
                  setVdirMultiSelectMode(!vdirMultiSelectMode)
                }}
                className={cn(
                  'relative inline-flex h-4.5 w-8 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none',
                  vdirMultiSelectMode ? 'bg-primary' : 'bg-muted-foreground/30'
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    'pointer-events-none inline-block h-3.5 w-3.5 transform rounded-full bg-background shadow ring-0 transition duration-200 ease-in-out',
                    vdirMultiSelectMode ? 'translate-x-3.5' : 'translate-x-0'
                  )}
                />
              </button>
            </div>
          </div>
        )}

        <div
          className={cn(
            'flex-1 min-h-0',
            vdirSidebarTab === 'directory'
              ? 'overflow-y-auto overflow-x-hidden p-2'
              : 'flex flex-col overflow-hidden'
          )}
          tabIndex={0}
          onKeyDown={vdirSidebarTab === 'directory' ? handleTreeKeyDown : undefined}
        >
          {vdirSidebarTab === 'directory' ? (
            treeData.length > 0 && (
              <TreeView
                nodes={treeData}
                expandedKeys={expandedKeys}
                onExpandedChange={(keys: Set<string>) => setExpandedKeys(keys)}
                expandMode="expand-first"
                getChildren={getTreeChildren}
                getKey={(n: VirtualDirectoryNode) =>
                  (n as any).isFile
                    ? `file-${(n as any).fileId || (n as any).file_id || (n as any).id}-${(n as any).originalPath}`
                    : `dir-${n.name}`
                }
                getLabel={(n: VirtualDirectoryNode) => {
                  const node = n as any
                  let displayName = node.name
                  if (node.isFile) {
                    displayName = swapFileNameDisplay
                      ? node._rawName || node._rawSmartName || displayName
                      : node._rawSmartName || node._rawName || displayName
                  }
                  return (
                    <div className="flex items-center text-xs min-w-0">
                      <span className="i18n-truncate">{displayName}</span>
                      {!node.isFile && node.fileCount > 0 && (
                        <span className="ml-2 text-xs text-muted-foreground bg-muted px-1.5 py-0.5 rounded-full shrink-0">
                          {node.fileCount}
                        </span>
                      )}
                    </div>
                  )
                }}
                renderNodeIcon={(n: VirtualDirectoryNode) => {
                  const node = n as any
                  if (node.isFile) {
                    return (
                      <FileTypeIcon
                        path={node.originalPath || node.path}
                        extension={extractFileExtension(
                          node.originalPath || node.path || node._rawName || node.name || ''
                        )}
                        className="w-4 h-4 object-contain"
                        fallbackClassName="text-sm text-muted-foreground"
                      />
                    )
                  }
                  return <MaterialIcon icon="folder" className="text-sm text-primary" />
                }}
                onSelect={(_: any, node: VirtualDirectoryNode) => {
                  if ((node as any).isFile) {
                    const parentNode = findParentDirectoryForFile(treeData, rootNode, node)
                    // 原子更新选区与 activeItem；分栏预览同步由 FileExplorerLayout 单一驱动源负责，
                    // 彻底避免侧边栏对不可预览文件（如 .lnk）先 openPreview 再被布局层 clearPreview 引发抖动。
                    onSelectVirtualFile(node, parentNode)
                  } else {
                    onSelectVirtualDirectory(node)

                    // 点击目录节点时，自动展开/折叠
                    setExpandedKeys(prev => {
                      const next = new Set(prev)
                      const dirKey = `dir-${node.name}`
                      if (next.has(dirKey)) {
                        next.delete(dirKey)
                      } else {
                        next.add(dirKey)
                      }
                      return next
                    })
                  }
                }}
                selectedKeys={
                  (activeItem as any)?.isFile
                    ? new Set([
                        `file-${(activeItem as any).fileId || (activeItem as any).file_id || (activeItem as any).id}-${(activeItem as any).originalPath}`
                      ])
                    : selectedNode
                      ? new Set([`dir-${selectedNode.name}`])
                      : new Set()
                }
              />
            )
          ) : (
            <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
              {isDimensionLoading && dimensionGroups.length === 0 ? (
                <div className="text-center py-8">
                  <div className="inline-block animate-spin rounded-full h-8 w-8 border-t-2 border-primary mb-2"></div>
                  <p className="text-xs text-muted-foreground">{t('加载中...')}</p>
                </div>
              ) : dimensionGroups.length === 0 ? (
                <div className="text-center py-8 text-xs text-muted-foreground">
                  {t('暂无维度数据')}
                </div>
              ) : (
                <DimensionTreeSidebar
                  key={`vdir-dim-${selectedId ?? 'ws'}`}
                  dimensionGroups={dimensionGroups}
                  pathCountMap={pathCountMap}
                  showEmptyTags={false}
                  isExportMode={isExportMode || vdirMultiSelectMode}
                  showSelectAll={isExportMode || vdirMultiSelectMode}
                  storageKey={
                    selectedId
                      ? `${isExportMode ? 'vdir_export' : 'vdir'}_vd_${selectedId}`
                      : isExportMode
                        ? 'vdir_export'
                        : 'vdir'
                  }
                  workspacePath={currentWorkspaceDirectory?.path}
                  workspaceId={
                    (currentWorkspaceDirectory as any)?.workspace_id ??
                    currentWorkspaceDirectory?.id
                  }
                  onSelectionChange={onSelectionChange}
                  onModeChange={onModeChange}
                  onTagClick={onTagClick}
                  initialUnionMode={unionMode}
                  isFiltering={isTagFiltering}
                />
              )}
            </div>
          )}
        </div>
        {/* 左侧目录树底部状态栏 */}
        {currentVD && (
          <div className="px-4 py-1.5 border-t bg-muted/5 flex items-center text-xs text-muted-foreground">
            <MaterialIcon
              icon={vdirSidebarTab === 'directory' ? 'folder' : 'category'}
              className="mr-1.5 text-sm text-primary"
            />
            {vdirSidebarTab === 'directory'
              ? t('{count} 个子目录', { count: treeData.length })
              : t('{count} 个维度组', { count: dimensionGroups.length })}
          </div>
        )}
      </div>
    )
  }
)
