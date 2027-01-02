import React, { useCallback, useEffect, useMemo, useRef } from 'react'
import i18nScope from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { MaterialIcon } from '../../../../lib/utils'
import { PAGE_IDS } from '../../../../constants/page-ids'
import { FileExplorerLayout } from '../../FileExplorerLayout'
import { MiniViewDisplaySettingsPopover } from '../../../common/MiniViewDisplaySettingsPopover'
import { ONBOARDING_BADGES } from '../../../../constants/onboarding-badges'
import { SplitPane } from '../../../common/SplitPane'
import { OrganizeInlinePreviewPane, isSameOrganizeFile } from './OrganizeInlinePreviewPane'

export interface OrganizeLeftFilePaneProps {
  files: any[]
  inspectedFile: any | null
  onInspectedFileChange: React.Dispatch<React.SetStateAction<any | null>>
  viewMode: 'list' | 'grid' | 'waterfall'
  onViewModeChange: (mode: 'list' | 'grid' | 'waterfall') => void
  showFilteredBadge: boolean
  enableFirstFileGuideBadge?: boolean
  /** 独立阶段（如批量去重/批量重命名）隐藏外层主分栏时挂起内嵌预览，避免后台音视频继续播放 */
  isPreviewSuspended?: boolean
}

/**
 * 文件整理页左侧「待整理文件」面板（React.memo 隔离）：
 * 在 root-mode-select / batch-tag / mode-select 等右侧阶段切换时，
 * 避免父组件 Organize 重渲染连带触发左侧大文件列表重渲染；
 * 内部订阅 useVoerkaI18n 保证切换语言时工具栏与底栏文案实时刷新。
 */
export const OrganizeLeftFilePane: React.FC<OrganizeLeftFilePaneProps> = React.memo(
  ({
    files,
    inspectedFile,
    onInspectedFileChange,
    viewMode,
    onViewModeChange,
    showFilteredBadge,
    enableFirstFileGuideBadge = false,
    isPreviewSuspended = false
  }) => {
    const { t, activeLanguage } = useVoerkaI18n(i18nScope)

    const handleClosePreview = useCallback(() => {
      onInspectedFileChange(null)
    }, [onInspectedFileChange])

    const showPreview = Boolean(inspectedFile) && !isPreviewSuspended

    // 始终持有最新 inspectedFile 的引用，用于“点击已选中文件则取消选中”的可靠判断，
    // 避免依赖 FileExplorerLayout 受控 selectedIds 同步的竞态延迟
    const inspectedFileRef = useRef<any | null>(inspectedFile)
    useEffect(() => {
      inspectedFileRef.current = inspectedFile
    }, [inspectedFile])

    const selectedFileIds = useMemo(() => {
      if (!inspectedFile) return []
      // 优先从左侧列表自身条目中按统一身份匹配，确保选中键与 FileExplorerLayout 列表行主键 100% 一致
      const matched = files.find(f => isSameOrganizeFile(f, inspectedFile))
      if (matched) {
        return [matched.path || matched.id]
      }
      const fallbackKey =
        inspectedFile.path || inspectedFile.originalPath || inspectedFile.id || inspectedFile.fileId
      return fallbackKey != null ? [fallbackKey] : []
    }, [files, inspectedFile])

    const handleFileSelect = useCallback(
      (item: any) => {
        const single = Array.isArray(item) ? item[0] : item
        const cur = Array.isArray(inspectedFileRef.current)
          ? inspectedFileRef.current[0]
          : inspectedFileRef.current
        if (cur && single && isSameOrganizeFile(cur, single)) {
          onInspectedFileChange(null)
        } else {
          onInspectedFileChange(single ?? null)
        }
      },
      [onInspectedFileChange]
    )

    const handleSelectionChange = useCallback(
      (items: any) => {
        const single = Array.isArray(items) && items.length > 0 ? items[0] : null
        onInspectedFileChange((prev: any) => {
          if (prev && single && isSameOrganizeFile(prev, single)) return prev
          return single ? (single as any) : null
        })
      },
      [onInspectedFileChange]
    )

    const handleViewModeChange = useCallback(
      (m: any) => {
        onViewModeChange(m as 'list' | 'grid' | 'waterfall')
      },
      [onViewModeChange]
    )

    const renderToolbar = useCallback(
      (ctx: any) => (
        <div className="p-3 border-b flex flex-col gap-2 bg-[var(--surface-toolbar)] dark:bg-muted/10 surface-elev-1 dark:shadow-none overflow-hidden">
          <div className="flex items-center justify-between gap-2 flex-nowrap min-w-0 overflow-hidden">
            <div className="flex items-center gap-1.5 min-w-0 flex-1 overflow-hidden">
              <span
                className="font-bold text-sm text-foreground shrink-0 truncate"
                title={t('待整理文件')}
              >
                {t('待整理文件')}
              </span>
              {showFilteredBadge && (
                <span
                  className="text-amber-600 dark:text-amber-400 flex items-center gap-1 text-xs font-medium shrink min-w-0 truncate"
                  title={t('已过滤前次已整理文件')}
                >
                  <MaterialIcon icon="filter_alt" className="text-sm shrink-0" />
                  <span className="truncate">{t('已过滤前次已整理文件')}</span>
                </span>
              )}
            </div>
            {/* 视图模式快捷设置 */}
            <div className="shrink-0 flex items-center gap-1.5">
              <MiniViewDisplaySettingsPopover
                viewMode={ctx.viewMode}
                onViewModeChange={ctx.setViewMode}
                gridCardWidth={ctx.gridCardWidth}
                onGridCardWidthChange={ctx.setGridCardWidth}
              />
            </div>
          </div>
        </div>
      ),
      [showFilteredBadge, activeLanguage, t]
    )

    const renderFooter = useCallback(
      () => (
        <div className="px-3 py-1 flex items-center justify-between flex-nowrap min-w-0 overflow-hidden gap-2">
          <span
            className="text-xs text-muted-foreground truncate shrink min-w-0"
            title={t('待整理文件')}
          >
            {t('待整理文件')}
          </span>
          <span className="text-xs font-medium tabular-nums shrink-0">
            {t('{count} 个文件', { count: files.length })}
          </span>
        </div>
      ),
      [files.length, activeLanguage, t]
    )

    return (
      <SplitPane
        direction="vertical"
        storageKey="organize-left-file-preview"
        className="h-full flex-1 min-h-0"
        sections={[
          {
            id: 'pending-files-top',
            type: 'flex' as const,
            defaultSize: 1.35,
            minSize: 160,
            content: (
              <div className="h-full w-full flex-1 min-w-0 flex flex-col overflow-hidden">
                <FileExplorerLayout
                  pageId={PAGE_IDS.ORGANIZE}
                  files={files}
                  selectionEnabled={false}
                  activeItem={inspectedFile}
                  selectedFileIds={selectedFileIds}
                  onFileSelect={handleFileSelect}
                  onSelectionChange={handleSelectionChange}
                  showDetailsPanel={false}
                  showPreviewPanel={false}
                  viewMode={viewMode}
                  showsmartName={true}
                  onViewModeChange={handleViewModeChange}
                  firstItemGuideBadge={
                    enableFirstFileGuideBadge && files.length > 0
                      ? ONBOARDING_BADGES.BATCH_TAG_FIRST_FILE
                      : undefined
                  }
                  renderToolbar={renderToolbar}
                  renderFooter={renderFooter}
                />
              </div>
            )
          },
          {
            id: 'organize-file-preview',
            type: 'flex' as const,
            defaultSize: 1,
            minSize: 140,
            collapsed: !showPreview,
            collapsedSize: 0,
            content: showPreview ? (
              <OrganizeInlinePreviewPane
                file={inspectedFile}
                fallbackFiles={files}
                onClose={handleClosePreview}
              />
            ) : null
          }
        ]}
      />
    )
  }
)

OrganizeLeftFilePane.displayName = 'OrganizeLeftFilePane'
