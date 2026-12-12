import React, { useRef, useState } from 'react'
import { getFileNameFromPath } from '@firefly/shared'
import { useVirtualDirectory } from './hooks/useVirtualDirectory'
import { DimensionTreeSidebar } from '../DimensionTreeSidebar'
import { VirtualDirectorySidebar } from './components/VirtualDirectorySidebar'
import { DirectoryHeader } from '../DirectoryHeader'
import { SplitPane } from '../../common/SplitPane'
import { EmptyState } from '../../common/EmptyState'
import { Button } from '../../ui/button'
import { MaterialIcon } from '../../../lib/utils'
import { VirtualDirectoryTabs } from './components/VirtualDirectoryTabs'
import { ExportPreviewPanel } from './components/ExportPreviewPanel'
import {
  DirectoryManagementModals,
  DirectoryManagementModalsRef
} from './components/DirectoryManagementModals'
import { OrganizeModals, OrganizeModalsRef } from './components/OrganizeModals'
import { ExportSelector } from './components/ExportSelector'
import { VirtualDirectoryFileList } from './components/VirtualDirectoryFileList'
import { DimensionFileListPanel } from '../DimensionFileListPanel'
import { RestrictedFeatureOverlay } from '../../common/RestrictedFeatureOverlay'
import { PAGE_IDS } from '../../../constants/page-ids'
import i18nScope, { t } from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { toast } from '../../common/Toast'
import { useTierStore } from '../../../stores/tier-store'
import { useSettingsStore } from '../../../stores/settings-store'
import { useFileExplorerStore } from '../../../stores/app-store'
import { WorkspaceDirectory } from '@firefly/types'

export const VirtualDirectory: React.FC = () => {
  useVoerkaI18n(i18nScope)

  const {
    virtualDirectories,
    selectedId,
    setSelectedId,
    activeItem,
    setActiveItem,
    selectedFileListFiles,
    setSelectedFileListFiles,
    lastSelectedFileRef,
    viewMode,
    setViewMode,
    vdirSidebarTab,
    setVdirSidebarTab,
    dimensionGroups,
    pathCountMap,
    selectedTags,
    setSelectedTags,
    isDimensionLoading,
    filteredFilesByTags,
    vdirMultiSelectMode,
    setVdirMultiSelectMode,
    unionMode,
    expandedKeys,
    setExpandedKeys,
    handleSelectionChange,
    handleModeChange,
    handleTagClick,
    navigate,
    location,
    isExportMode,
    currentWorkspaceDirectory,
    setCurrentWorkspaceDirectory,
    virtualDirectoryKeyword,
    setVirtualDirectoryKeyword,
    setAnalyzedDirectoryKeyword,
    computed_limits,
    entitlements,
    vdirSlotLimit,
    treeData,
    selectedNode,
    rootNode,
    sidebarCollapsed,
    setSidebarCollapsed,
    workspaceDirectories,
    showDirectoryDropdown,
    setShowDirectoryDropdown,
    dropdownRef,
    loadWorkspaceDirectories,
    loadVDirs,
    loadTree,
    handleRename,
    executeDelete,
    handleRegenerate,
    currentVD,
    isVdirActive,
    totalFiles,
    fileListFiles,
    exportPreviewOptions,
    updateOption,
    previewTree,
    totalFileCount,
    isTooManyTags,
    showExportTooltip,
    setShowExportTooltip,
    handleVirtualNavigate,
    virtualCurrentPath,
    currentHistoryIndex,
    handleBack,
    handleForward,
    handleUp,
    navigationHistory,
    navigationTrigger,
    fileListDirectories,
    handleFileListFileSelect,
    handleFileListDirectoryChange,
    selectVirtualFile,
    selectVirtualDirectory,
    clearVirtualSelection,
    isSplitView,
    currentWorkspaceDirectoryPath,
    virtualBasePath,
    isFlatMode,
    setIsFlatMode
  } = useVirtualDirectory()

  const dirModalsRef = useRef<DirectoryManagementModalsRef>(null)
  const organizeModalsRef = useRef<OrganizeModalsRef>(null)
  const [tagFilterLoading, setTagFilterLoading] = useState({
    isPending: false,
    isDelayedLoading: false
  })

  return (
    <div className="flex-1 flex flex-col overflow-hidden bg-background">
      <DirectoryHeader
        currentWorkspaceDirectory={currentWorkspaceDirectory}
        workspaceDirectories={workspaceDirectories}
        showDirectoryDropdown={showDirectoryDropdown}
        isRealDirectory={false}
        exportTooltipVisible={showExportTooltip}
        onToggleDirectoryDropdown={forceState =>
          setShowDirectoryDropdown(forceState !== undefined ? forceState : !showDirectoryDropdown)
        }
        onSelectWorkspaceDirectory={async d => {
          await window.electronAPI!.setCurrentWorkspaceDirectory(d.path)
          setCurrentWorkspaceDirectory(d)
          setShowDirectoryDropdown(false)
        }}
        onAddWorkspaceDirectory={async type => {
          const res = await window.electronAPI!.utils.showOpenDialog({
            properties: ['openDirectory']
          })
          if (!res.canceled && res.filePaths.length > 0) {
            const p = res.filePaths[0]
            const n = getFileNameFromPath(p) || p
            const newDir: WorkspaceDirectory = {
              path: p,
              name: n,
              type,
              recursive: true,
              isActive: true,
              createdAt: new Date(),
              updatedAt: new Date()
            }
            try {
              await window.electronAPI!.addWorkspaceDirectory(newDir)
              await loadWorkspaceDirectories()
              const { isPathEqual } = window.electronAPI!.utils
              const allDirs = await window.electronAPI!.getAllWorkspaceDirectories()
              const official = allDirs.find(d => isPathEqual(d.path, p))
              const target = official || newDir
              await window.electronAPI!.setCurrentWorkspaceDirectory(target.path)
              setCurrentWorkspaceDirectory(target)
              useFileExplorerStore.getState().setFiles([])
              useFileExplorerStore.getState().setDirectories([])
              useFileExplorerStore.getState().setSelectedFiles([])
              navigate('/real-directory')
              if (target?.id) {
                useSettingsStore.getState().openWorkspaceSettings({
                  workspaceId: target.id,
                  targetTab: 'wizard'
                })
              }
            } catch (e: any) {
              toast.error(e?.message || t('添加工作目录失败'))
            }
          }
        }}
        dropdownRef={dropdownRef}
        isLoading={
          isDimensionLoading ||
          (vdirSidebarTab === 'dimensions' && tagFilterLoading.isDelayedLoading)
        }
        onSearch={kw => {
          setVirtualDirectoryKeyword(kw)
        }}
        layoutPageId={isExportMode ? undefined : PAGE_IDS.VIRTUAL_DIRECTORY}
      />

      <DirectoryManagementModals
        ref={dirModalsRef}
        virtualDirectories={virtualDirectories}
        handleRename={handleRename}
        executeDelete={executeDelete}
      />

      {virtualDirectories.length === 0 && !isExportMode ? (
        <EmptyState
          icon="folder_off"
          title={t('暂无已保存的虚拟目录')}
          description={t('请前往已分析页面勾选文件后点击立即整理')}
        >
          <Button
            variant="outline"
            className="rounded-xl mt-2 font-bold shadow-xs"
            onClick={() => {
              navigate('/analyzed-directory', { state: { startInOrganizeMode: true } })
            }}
          >
            <MaterialIcon icon="add" className="mr-2 text-sm" />
            {t('创建虚拟目录')}
          </Button>
        </EmptyState>
      ) : (
        <SplitPane
          direction="horizontal"
          storageKey="virtual-directory"
          className="flex-1"
          sections={[
            {
              id: 'vdir-list',
              type: 'pixel' as const,
              defaultSize: 200,
              minSize: 100,
              collapsed: sidebarCollapsed,
              collapsedSize: 50,
              content: (
                <VirtualDirectoryTabs
                  virtualDirectories={virtualDirectories}
                  selectedId={selectedId}
                  setSelectedId={setSelectedId}
                  sidebarCollapsed={sidebarCollapsed}
                  setSidebarCollapsed={setSidebarCollapsed}
                  entitlements={entitlements}
                  vdirSlotLimit={vdirSlotLimit}
                  computed_limits={computed_limits}
                  setRenamingId={id => id && dirModalsRef.current?.rename(id)}
                  handleRegenerate={handleRegenerate}
                  handleDelete={id => dirModalsRef.current?.confirmDelete(id)}
                />
              )
            },

            {
              id: 'tree',
              type: 'pixel' as const,
              defaultSize: 288,
              minSize: 180,
              content: (
                <VirtualDirectorySidebar
                  virtualDirectories={virtualDirectories}
                  selectedId={selectedId}
                  setSelectedId={setSelectedId}
                  currentVD={currentVD}
                  isExportMode={isExportMode}
                  currentWorkspaceDirectory={currentWorkspaceDirectory}
                  dimensionGroups={dimensionGroups}
                  pathCountMap={pathCountMap}
                  isDimensionLoading={isDimensionLoading}
                  isTagFiltering={vdirSidebarTab === 'dimensions' && tagFilterLoading.isPending}
                  unionMode={unionMode}
                  onSelectionChange={handleSelectionChange}
                  onModeChange={handleModeChange}
                  onTagClick={handleTagClick}
                  treeData={treeData}
                  rootNode={rootNode}
                  selectedNode={selectedNode}
                  activeItem={activeItem}
                  onSelectVirtualFile={selectVirtualFile}
                  onSelectVirtualDirectory={selectVirtualDirectory}
                  onClearVirtualSelection={clearVirtualSelection}
                  fileListFiles={fileListFiles}
                  sidebarCollapsed={sidebarCollapsed}
                  setSidebarCollapsed={setSidebarCollapsed}
                  entitlements={entitlements}
                  vdirSlotLimit={vdirSlotLimit}
                  computed_limits={computed_limits}
                  setRenamingId={id => id && dirModalsRef.current?.rename(id)}
                  handleRegenerate={handleRegenerate}
                  handleDelete={id => dirModalsRef.current?.confirmDelete(id)}
                  vdirMultiSelectMode={vdirMultiSelectMode}
                  setVdirMultiSelectMode={setVdirMultiSelectMode}
                  vdirSidebarTab={vdirSidebarTab}
                  setVdirSidebarTab={setVdirSidebarTab}
                  expandedKeys={expandedKeys}
                  setExpandedKeys={setExpandedKeys}
                />
              )
            },

            ...(isExportMode && vdirSidebarTab === 'dimensions'
              ? [
                  {
                    id: 'export-preview',
                    type: 'pixel' as const,
                    defaultSize: 250,
                    minSize: 150,
                    content: (
                      <ExportPreviewPanel
                        options={exportPreviewOptions}
                        updateOption={updateOption}
                        previewTree={previewTree}
                        totalFileCount={totalFileCount}
                        isTooManyTags={isTooManyTags}
                        hasSelectedTags={selectedTags.length > 0}
                      />
                    )
                  }
                ]
              : []),

            {
              id: 'file-list',
              type: 'flex' as const,
              defaultSize: 1,
              minSize: 300,
              content: (
                <div className="flex-1 h-full relative overflow-hidden flex bg-background">
                  {isExportMode ? (
                    <ExportSelector
                      currentWorkspaceDirectoryPath={currentWorkspaceDirectoryPath}
                      isVdirActive={isVdirActive}
                      computed_limits={computed_limits}
                      handleExportVdir={() => organizeModalsRef.current?.triggerExportVdir()}
                      handleExportReal={() => organizeModalsRef.current?.triggerExportReal()}
                    />
                  ) : (
                    <SplitPane
                      direction="horizontal"
                      storageKey="virtual-directory-inner"
                      className="flex-1"
                      sections={[
                        {
                          id: 'inner-file-list',
                          type: 'flex' as const,
                          defaultSize: 1,
                          minSize: 300,
                          content:
                            vdirSidebarTab === 'dimensions' ? (
                              <DimensionFileListPanel
                                workspaceId={
                                  (currentWorkspaceDirectory as any)?.workspace_id ??
                                  currentWorkspaceDirectory?.id
                                }
                                workspaceDirectoryPath={currentWorkspaceDirectory?.path}
                                virtualDirectoryId={selectedId || undefined}
                                selectedTags={selectedTags}
                                isMultiSelectMode={vdirMultiSelectMode}
                                onLoadingStateChange={setTagFilterLoading}
                                removeSelectedTag={(dimId, tagValue, parentTagValue, codePath) => {
                                  if (tagValue) {
                                    setSelectedTags(prev =>
                                      prev.filter(
                                        t =>
                                          !(
                                            t.dimensionId === dimId &&
                                            t.tagValue === tagValue &&
                                            t.parentTagValue === parentTagValue &&
                                            // 多父维度（语言细分等）同名叶子跨分支按 codePath 消歧，
                                            // 未携带 codePath 时维持旧三字段口径（向后兼容）
                                            (!codePath || !t.codePath || t.codePath === codePath)
                                          )
                                      )
                                    )
                                  } else {
                                    setSelectedTags(prev =>
                                      prev.filter(t => t.dimensionId !== dimId)
                                    )
                                  }
                                }}
                                toggleTagSelection={(dimId, val, parentVal, codePath) => {
                                  setSelectedTags(prev => {
                                    const exists = prev.some(
                                      t =>
                                        t.dimensionId === dimId &&
                                        t.tagValue === val &&
                                        t.parentTagValue === parentVal &&
                                        (!codePath || !t.codePath || t.codePath === codePath)
                                    )
                                    if (exists) {
                                      return prev.filter(
                                        t =>
                                          !(
                                            t.dimensionId === dimId &&
                                            t.tagValue === val &&
                                            t.parentTagValue === parentVal &&
                                            (!codePath || !t.codePath || t.codePath === codePath)
                                          )
                                      )
                                    } else {
                                      const group = dimensionGroups.find(g => g.id === dimId)
                                      // 多父同名叶子：优先按 codePath 精确定位分支实例，避免取到兄弟分支的 level
                                      const tagDef = group?.tags.find(
                                        t =>
                                          t.tagValue === val &&
                                          (!codePath || !t.codePath || t.codePath === codePath)
                                      )
                                      return [
                                        ...prev,
                                        {
                                          dimensionId: dimId,
                                          dimensionName: group?.name || '',
                                          tagValue: val,
                                          level: tagDef?.level ?? 0,
                                          ...(codePath ? { codePath } : {}),
                                          ...(parentVal ? { parentTagValue: parentVal } : {})
                                        }
                                      ]
                                    }
                                  })
                                }}
                                clearSelectedTags={() => {
                                  setSelectedTags([])
                                }}
                                activeItem={activeItem}
                                setActiveItem={setActiveItem}
                                selectedFiles={selectedFileListFiles}
                                setSelectedFiles={setSelectedFileListFiles}
                                // 多选模式下开启复选框列，使标签多选与文件勾选能力保持一致
                                isOrganizeMode={vdirMultiSelectMode}
                                onOrganizeSelected={() => {
                                  if (selectedFileListFiles.length === 0) {
                                    toast.warning(t('至少勾选一个文件'))
                                    return
                                  }
                                  // 同时携带 id 与 path：整理页优先按 id 匹配，缺失时回退 path 匹配
                                  navigate('/organize', {
                                    state: {
                                      selectedFileIds: selectedFileListFiles.map(f => f.id),
                                      selectedFilePaths: selectedFileListFiles.map(f => f.path),
                                      initialStage: 'root-mode-select'
                                    }
                                  })
                                }}
                                showOrganizeButton={false}
                                unionMode={unionMode}
                                isDetailsUnavailable={!currentWorkspaceDirectory}
                                showPreviewPanel={isSplitView}
                                pageId={PAGE_IDS.VIRTUAL_DIRECTORY}
                                currentPath={location.pathname}
                              />
                            ) : (
                              <VirtualDirectoryFileList
                                fileListFiles={fileListFiles}
                                isFlatMode={isFlatMode}
                                setIsFlatMode={setIsFlatMode}
                                fileListDirectories={fileListDirectories}
                                selectedFileListFiles={selectedFileListFiles}
                                activeItem={activeItem}
                                handleFileListFileSelect={handleFileListFileSelect}
                                handleFileListDirectoryChange={handleFileListDirectoryChange}
                                viewMode={viewMode}
                                setViewMode={setViewMode}
                                currentWorkspaceDirectory={currentWorkspaceDirectory}
                                isSplitView={isSplitView}
                                loadTree={loadTree}
                                handleBack={handleBack}
                                handleForward={handleForward}
                                handleUp={handleUp}
                                navigationTrigger={navigationTrigger}
                                currentHistoryIndex={currentHistoryIndex}
                                navigationHistory={navigationHistory}
                                virtualCurrentPath={virtualCurrentPath}
                                virtualBasePath={virtualBasePath}
                                handleVirtualNavigate={handleVirtualNavigate}
                                setVirtualDirectoryKeyword={setVirtualDirectoryKeyword}
                                showExportTooltip={showExportTooltip}
                                setShowExportTooltip={setShowExportTooltip}
                                totalFiles={totalFiles}
                                filteredFilesByTags={filteredFilesByTags}
                                vdirSidebarTab={vdirSidebarTab}
                                selectedNode={selectedNode}
                                rootNode={rootNode}
                                currentVD={currentVD}
                              />
                            )
                        }
                      ]}
                    />
                  )}
                  {!isVdirActive && selectedId && !isExportMode && (
                    <RestrictedFeatureOverlay
                      type="VDIR"
                      targetName={currentVD?.name || ''}
                      targetId={selectedId}
                      workspaceId={currentWorkspaceDirectory?.id}
                      onSuccess={() => {
                        useTierStore.getState().fetchProfile()
                        window.dispatchEvent(new CustomEvent('workspace-directories-updated'))
                        loadVDirs()
                      }}
                    />
                  )}
                </div>
              )
            }
          ]}
        />
      )}

      <OrganizeModals
        ref={organizeModalsRef}
        selectedId={selectedId}
        isVdirActive={isVdirActive}
        currentWorkspaceDirectory={currentWorkspaceDirectory}
        currentVD={currentVD}
        loadVDirs={loadVDirs}
        loadTree={loadTree}
        computed_limits={computed_limits}
        vdirSidebarTab={vdirSidebarTab}
        selectedTags={selectedTags}
        previewTree={previewTree}
        exportPreviewOptions={exportPreviewOptions}
      />
    </div>
  )
}

export default VirtualDirectory
export {
  DimensionTreeSidebar,
  DirectoryManagementModals,
  OrganizeModals,
  ExportSelector,
  VirtualDirectoryFileList
}
