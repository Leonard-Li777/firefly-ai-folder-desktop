import React from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { VirtualDirectoryNode } from '@firefly/types'
import { resolveWorkspaceSwapFileNameDisplay } from '@firefly/shared'
import { MaterialIcon, cn } from '../../../../../lib/utils'
import { Button } from '../../../../ui/button'
import { Badge } from '../../../../ui/badge'
import { PersistentTooltip } from '../../../../common/PersistentTooltip'
import { SplitPane } from '../../../../common/SplitPane'
import { extractFileExtension } from '../../../../common/FileTypeIcon'
import { FileRowThumbnail } from '../../../FileList/components/FileRowThumbnail'
import { ONBOARDING_BADGES } from '../../../../../constants/onboarding-badges'
import { useVirtualDirectoryStore } from '../../../../../stores/virtual-directory-store'
import { useOrganizeStore } from '../../../../../stores/organize-store'
import { useDragAutoScroll } from '../../hooks/useDragAutoScroll'
import { isUnclassifiedNodeName } from '../../utils/helpers'
import { extractCleanUnclassifiedFiles } from '../../utils/rescue-helpers'
import { isSameOrganizeFile } from '../OrganizeInlinePreviewPane'
import { VDirTree } from '../VDirTree'
import { OrganizeComputeYieldHint } from '../OrganizeComputeYieldHint'
import { t } from '@app/languages'

export type SmartClusteringFailureReason =
  | 'jit_partial_timeout'
  | 'client_timeout'
  | 'insufficient_files'
  | 'engine_error'

export type SmartClusteringProgressPhase = 'prepare' | 'prewarm' | 'clustering' | 'refining'

export interface SmartClusteringLiveProgress {
  phase: SmartClusteringProgressPhase
  completed: number
  total: number
}

export interface SmartClusteringJitProgress {
  completed: number
  total: number
  remaining: number
}

function computeSmartClusteringPercent(progress?: SmartClusteringLiveProgress | null): number {
  if (!progress) return 6
  const safeTotal =
    typeof progress.total === 'number' && Number.isFinite(progress.total) && progress.total > 0
      ? progress.total
      : 0
  const safeCompleted =
    typeof progress.completed === 'number' && Number.isFinite(progress.completed)
      ? Math.max(0, progress.completed)
      : 0
  const ratio = safeTotal > 0 ? Math.max(0, Math.min(1, safeCompleted / safeTotal)) : 0
  switch (progress.phase) {
    case 'prepare':
      return Math.round(4 + ratio * 8) // 4% -> 12%
    case 'prewarm':
      return Math.round(12 + ratio * 64) // 12% -> 76%（真实分批向量化主耗时区间）
    case 'clustering':
      return safeTotal > 0 && safeCompleted > 0
        ? Math.round(76 + ratio * 12) // 76% -> 88%
        : 78
    case 'refining':
      return Math.round(88 + ratio * 10) // 88% -> 98%
    default:
      return 8
  }
}

function resolveSmartClusteringPhaseLabel(progress?: SmartClusteringLiveProgress | null): string {
  if (!progress) return t('正在智能整理目录...')
  switch (progress.phase) {
    case 'prepare':
      return progress.total > 0
        ? t('正在准备文件语义特征 ({completed}/{total})...', {
            completed: progress.completed,
            total: progress.total
          })
        : t('正在准备文件语义特征...')
    case 'prewarm':
      return t('正在分批预热文件向量 ({completed}/{total})...', {
        completed: progress.completed,
        total: progress.total
      })
    case 'clustering':
      return progress.total > 0 && progress.completed > 0
        ? t('正在计算语义聚类结构 ({completed}/{total})...', {
            completed: progress.completed,
            total: progress.total
          })
        : t('正在计算语义聚类结构...')
    case 'refining':
      return progress.total > 0
        ? t('正在智能校准目录边界 ({completed}/{total})...', {
            completed: progress.completed,
            total: progress.total
          })
        : t('正在智能校准目录边界...')
    default:
      return t('正在智能整理目录...')
  }
}

export interface SmartClusteringTreePanelProps {
  tree: VirtualDirectoryNode[]
  summary: string
  durationMs: number
  isGenerating: boolean
  /** 实时阶段进度（由主进程 smart-cluster-progress 推送） */
  clusterProgress?: SmartClusteringLiveProgress | null
  /** 取消当前聚类计算 */
  onCancelClustering?: () => void
  isPolishing: boolean
  isLlmReady: boolean
  hasPinnedFiles: boolean
  canUndoPolish: boolean
  errorMsg: string
  /** 结构化失败原因（用于驱动零黑话分级空态卡片，Spec §3.5.2） */
  failureReason?: SmartClusteringFailureReason
  /** 是否支持断点续算（命中服务端软预算或客户端超时） */
  resumable?: boolean
  /** 服务端断点续算文档级进度 */
  jitProgress?: SmartClusteringJitProgress
  qualityGuidanceHint: string
  /** 当前选中待预览的文件对象（兼容目录树节点与左侧待整理文件列表项） */
  previewFile?: any | null
  onSelectPreviewFile?: (file: any) => void
  onReclusterWithPreferences: () => void
  onUndoPolish: () => void
  onPolishDirectoryNames: () => void
  onRetryClustering: () => void
  onRenameNode: (nodeKey: string, newName: string) => void
  onDeleteNode: (nodeKey: string) => void
  onAddSubdir: (parentKey: string, subdirName: string) => void
  onMoveNodeOrFile: (source: any, targetNodeKey: string) => void
  onUnpinFile: (file: any) => void
}

/**
 * 智能聚类右栏结果面板：顶部工具栏（偏好重排 / AI 润色 / 撤销）与即时聚类目录树展示
 */
export const SmartClusteringTreePanel: React.FC<SmartClusteringTreePanelProps> = ({
  tree,
  summary,
  durationMs,
  isGenerating,
  clusterProgress = null,
  onCancelClustering,
  isPolishing,
  isLlmReady,
  hasPinnedFiles,
  canUndoPolish,
  errorMsg,
  failureReason,
  resumable,
  jitProgress,
  qualityGuidanceHint,
  previewFile = null,
  onSelectPreviewFile,
  onReclusterWithPreferences,
  onUndoPolish,
  onPolishDirectoryNames,
  onRetryClustering,
  onRenameNode,
  onDeleteNode,
  onAddSubdir,
  onMoveNodeOrFile,
  onUnpinFile
}) => {
  const [elapsedSec, setElapsedSec] = React.useState(0)
  React.useEffect(() => {
    if (!isGenerating) {
      setElapsedSec(0)
      return
    }
    const startedAt = Date.now()
    const timer = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - startedAt) / 1000))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [isGenerating])

  const progressPercent = computeSmartClusteringPercent(clusterProgress)
  const progressLabel = resolveSmartClusteringPhaseLabel(clusterProgress)

  const currentWorkspaceConfig = useVirtualDirectoryStore(
    s => s.currentWorkspaceDirectory?.workspace_config
  )
  const currentWorkspaceDirectoryPath = useVirtualDirectoryStore(
    s => s.currentWorkspaceDirectory?.path
  )
  const swapFileNameDisplay = resolveWorkspaceSwapFileNameDisplay(currentWorkspaceConfig)
  const filesMap = useOrganizeStore(s => s.filesMap)

  const classifiedTree = React.useMemo(() => {
    const filterUnclassified = (nodes: VirtualDirectoryNode[]): VirtualDirectoryNode[] =>
      (nodes || [])
        .filter(n => !Boolean((n as any).isUnclassified) && !isUnclassifiedNodeName(n.name))
        .map(n => {
          const subs = filterUnclassified(n.subdirectories || [])
          const cleanFiles = (n.files || []).filter(
            (f: any) =>
              !(f.name && isUnclassifiedNodeName(f.name)) &&
              !(f.smartName && isUnclassifiedNodeName(f.smartName)) &&
              !f.isUnclassified &&
              !f.unclassified
          )
          return {
            ...n,
            files: cleanFiles,
            subdirectories: subs
          }
        })
    return filterUnclassified(tree)
  }, [tree])

  const unclassifiedFiles = React.useMemo(() => extractCleanUnclassifiedFiles(tree), [tree])
  const showUnclassified = unclassifiedFiles.length > 0

  const unclassifiedScrollRef = React.useRef<HTMLDivElement | null>(null)
  const { handleDragOver: handleUnclassifiedDragOver, stopAutoScroll: stopUnclassifiedAutoScroll } =
    useDragAutoScroll(unclassifiedScrollRef)

  const unclassifiedVirtualizer = useVirtualizer({
    count: unclassifiedFiles.length,
    getScrollElement: () => unclassifiedScrollRef.current,
    estimateSize: () => 26,
    overscan: 12,
    initialRect: { width: 360, height: 600 },
    observeElementRect: (instance, cb) => {
      const el = instance.scrollElement
      if (!el) return
      const update = () => {
        const rect = el.getBoundingClientRect()
        cb({
          width: rect.width > 0 ? rect.width : 360,
          height: rect.height > 0 ? rect.height : 600
        })
      }
      update()
      if (typeof ResizeObserver === 'undefined') return
      const ro = new ResizeObserver(update)
      ro.observe(el)
      return () => ro.disconnect()
    },
    getItemKey: idx => {
      const f = unclassifiedFiles[idx]
      return `smart-cluster-unclassified-${f?.fileId ?? f?.id ?? idx}`
    }
  })

  const renderClassifiedTreePane = () => (
    <div className="h-full w-full overflow-y-auto p-4 md:p-6 relative custom-scrollbar">
      <div className="w-full space-y-4">
        {isPolishing && <OrganizeComputeYieldHint />}
        {qualityGuidanceHint && (
          <div className="flex items-center gap-2 rounded-lg border border-border/60 bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            <MaterialIcon icon="lightbulb" className="text-sm text-primary shrink-0" />
            <span>{qualityGuidanceHint}</span>
          </div>
        )}
        <VDirTree
          nodes={classifiedTree}
          allowEdit={true}
          selectedFile={previewFile}
          onSelectFile={onSelectPreviewFile}
          onRenameNode={onRenameNode}
          onDeleteNode={onDeleteNode}
          onAddSubdir={onAddSubdir}
          onMoveNodeOrFile={onMoveNodeOrFile}
          onUnpinFile={onUnpinFile}
        />
      </div>
    </div>
  )

  const shouldSplitUnclassified =
    !isGenerating && !errorMsg && !failureReason && tree.length > 0 && showUnclassified

  const classifiedTreeColumn = (
    <div
      data-testid="smart-clustering-classified-panel"
      className="h-full w-full flex flex-col overflow-hidden bg-card/40"
    >
      {/* 顶部工具栏与统计 */}
      <div className="h-14 px-4 md:px-6 border-b border-border/60 flex items-center justify-between gap-2 shrink-0 bg-background/80 backdrop-blur-xs">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-sm font-bold text-foreground truncate">{t('生成结果目录树')}</span>
          {summary && (
            <Badge variant="secondary" className="text-[11px] font-normal truncate max-w-md">
              {summary}
            </Badge>
          )}
          {durationMs > 0 && (
            <span className="text-[11px] text-muted-foreground shrink-0">({durationMs}ms)</span>
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {hasPinnedFiles && (
            <Button
              variant="secondary"
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={onReclusterWithPreferences}
              disabled={isGenerating || isPolishing}
            >
              <MaterialIcon icon="tune" className="text-sm mr-1" />
              {t('按偏好重排')}
            </Button>
          )}
          {canUndoPolish && (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={onUndoPolish}
              disabled={isGenerating || isPolishing}
            >
              <MaterialIcon icon="undo" className="text-sm mr-1" />
              {t('撤销优化')}
            </Button>
          )}
          <PersistentTooltip
            mode="badge"
            id={ONBOARDING_BADGES.SMART_CLUSTER_POLISH_NAMES.id}
            step={ONBOARDING_BADGES.SMART_CLUSTER_POLISH_NAMES.step}
            position={ONBOARDING_BADGES.SMART_CLUSTER_POLISH_NAMES.position}
            triggerClassName="shrink-0"
            visible={!isGenerating && !isPolishing && tree.length > 0 && isLlmReady}
          >
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={onPolishDirectoryNames}
              disabled={isGenerating || isPolishing || tree.length === 0 || !isLlmReady}
              title={
                !isLlmReady
                  ? t('请先在设置中启用 AI 文本模型后再优化目录名')
                  : t('使用 AI 优化目录名称，不改变文件归属')
              }
            >
              <MaterialIcon
                icon={isPolishing ? 'sync' : 'auto_fix_high'}
                className={`text-sm mr-1 ${isPolishing ? 'animate-spin' : ''}`}
              />
              {isPolishing ? t('正在优化...') : t('优化目录名')}
            </Button>
          </PersistentTooltip>
        </div>
      </div>

      {/* 目录树展示与内联微调区 */}
      <div className="h-full w-full flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden relative">
        {isGenerating ? (
          <div className="h-full w-full overflow-y-auto p-4 md:p-6">
            <div className="h-full flex flex-col items-center justify-center space-y-4 py-20 text-muted-foreground">
              <MaterialIcon icon="sync" className="text-3xl animate-spin text-primary" />
              <div className="w-full max-w-sm space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-foreground truncate pr-2" title={progressLabel}>
                    {progressLabel}
                  </span>
                  <span className="tabular-nums text-muted-foreground shrink-0 whitespace-nowrap">
                    {progressPercent}%{elapsedSec > 0 ? ` · ${elapsedSec}s` : ''}
                  </span>
                </div>
                <div
                  className="h-2 w-full rounded-full bg-muted overflow-hidden"
                  role="progressbar"
                  aria-valuenow={progressPercent}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className="h-full rounded-full bg-primary transition-all duration-300 ease-out"
                    style={{ width: `${progressPercent}%` }}
                  />
                </div>
              </div>
              <OrganizeComputeYieldHint className="max-w-lg text-center" />
              {onCancelClustering && (
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 px-3 text-xs shrink-0 whitespace-nowrap"
                  onClick={onCancelClustering}
                >
                  <MaterialIcon icon="close" className="text-sm mr-1" />
                  {t('取消计算')}
                </Button>
              )}
            </div>
          </div>
        ) : errorMsg || failureReason ? (
          (() => {
            const isPartialResumable = resumable === true && Boolean(jitProgress)
            const isClientTimeout = !isPartialResumable && failureReason === 'client_timeout'
            const isResumableCard = isPartialResumable || isClientTimeout
            const cardTitle = isPartialResumable
              ? t('本批文件较多，尚未全部整理完')
              : isClientTimeout
                ? t('本次整理耗时较长，已暂停等待')
                : t('未能生成整理方案')
            const cardBody =
              isPartialResumable && jitProgress
                ? t(
                    '已完成前 {completed}/{total} 个文件的准备工作，点击下方按钮将接着剩余 {remaining} 个文件继续整理，无需从头等待。',
                    jitProgress
                  )
                : isClientTimeout
                  ? t('已完成的部分准备工作已临时保留，点击「继续生成」可接着上批进度继续。')
                  : failureReason === 'insufficient_files'
                    ? t(
                        '当前已分析的文件数量不足，暂无法自动分组，请先等待文件分析完成或增加勾选文件后再试。'
                      )
                    : t('智能整理服务暂时忙碌，请稍后点击重新生成。')
            const actionLabel = isResumableCard ? t('继续生成') : t('重新生成')

            return (
              <div className="h-full w-full overflow-y-auto p-4 md:p-6">
                <div className="h-full flex flex-col items-center justify-center space-y-3 py-20 text-center max-w-sm mx-auto">
                  <div
                    className={`w-12 h-12 rounded-full flex items-center justify-center ${
                      isResumableCard
                        ? 'bg-primary/10 text-primary'
                        : 'bg-destructive/10 text-destructive'
                    }`}
                  >
                    <MaterialIcon
                      icon={isResumableCard ? 'schedule' : 'error_outline'}
                      className="text-2xl"
                    />
                  </div>
                  <p className="text-sm font-semibold text-foreground">{cardTitle}</p>
                  <p className="text-xs text-muted-foreground leading-relaxed">{cardBody}</p>
                  <Button
                    variant={isResumableCard ? 'default' : 'outline'}
                    size="sm"
                    onClick={onRetryClustering}
                    className="mt-2 text-xs"
                  >
                    {actionLabel}
                  </Button>
                </div>
              </div>
            )
          })()
        ) : tree.length > 0 ? (
          renderClassifiedTreePane()
        ) : (
          <div className="h-full w-full overflow-y-auto p-4 md:p-6">
            <div className="h-full flex flex-col items-center justify-center space-y-3 py-20 text-muted-foreground text-center">
              <MaterialIcon icon="folder_open" className="text-4xl opacity-50" />
              <p className="text-sm">{t('暂无目录数据，请点击左侧重新生成聚类')}</p>
            </div>
          </div>
        )}
      </div>
    </div>
  )

  if (!shouldSplitUnclassified) {
    return (
      <div className="flex-1 min-w-0 h-full flex flex-col overflow-hidden">
        {classifiedTreeColumn}
      </div>
    )
  }

  return (
    <SplitPane
      direction="horizontal"
      storageKey="organize-smart-clustering-50-50-trees"
      className="flex-1 min-w-0 h-full"
      sections={[
        {
          id: 'classified-tree',
          type: 'flex' as const,
          defaultSize: 1,
          minSize: 280,
          content: classifiedTreeColumn
        },
        {
          id: 'unclassified-list',
          type: 'flex' as const,
          defaultSize: 1,
          minSize: 240,
          content: (
            <div
              data-testid="smart-clustering-unclassified-panel"
              className="h-full w-full flex flex-col overflow-hidden bg-muted/10"
            >
              <div className="h-14 px-4 border-b border-border/60 flex items-center justify-between gap-2 shrink-0 bg-background/80 backdrop-blur-xs">
                <div className="text-sm font-bold text-foreground flex items-center gap-1.5 min-w-0">
                  <MaterialIcon
                    icon="help_outline"
                    className="text-base text-yellow-500 shrink-0"
                  />
                  <span className="truncate">
                    {t('未归类文件 ({count})', { count: unclassifiedFiles.length })}
                  </span>
                </div>
              </div>

              <div
                ref={unclassifiedScrollRef}
                onDragOver={handleUnclassifiedDragOver}
                onDrop={stopUnclassifiedAutoScroll}
                className="flex-1 overflow-y-auto relative custom-scrollbar px-3 py-2"
              >
                <div
                  style={{
                    height: `${unclassifiedVirtualizer.getTotalSize()}px`,
                    width: '100%',
                    position: 'relative'
                  }}
                >
                  {unclassifiedVirtualizer.getVirtualItems().map(vItem => {
                    const file = unclassifiedFiles[vItem.index]
                    if (!file) return null
                    const isSelected = isSameOrganizeFile(file, previewFile)
                    const fileIdKey = file.fileId ?? file.id
                    const rawPathCandidate = file.originalPath || file.path || file.filePath || ''
                    const meta = (fileIdKey != null ? filesMap?.[fileIdKey] : undefined) || null
                    const resolvedPath =
                      rawPathCandidate || meta?.originalPath || meta?.path || meta?.filePath || ''
                    const resolvedName =
                      file.name || file.smartName || meta?.name || meta?.smartName || ''
                    const resolvedExt =
                      file.extension ||
                      meta?.extension ||
                      extractFileExtension(resolvedPath || resolvedName)
                    const resolvedThumb =
                      file.thumbnailPath ||
                      file.thumbnail_path ||
                      meta?.thumbnailPath ||
                      meta?.thumbnail_path
                    const rowFileItem = {
                      ...meta,
                      ...file,
                      name: resolvedName,
                      path: resolvedPath,
                      extension: resolvedExt,
                      thumbnailPath: resolvedThumb
                    }
                    const displayName = swapFileNameDisplay
                      ? file.name || file.smartName || ''
                      : file.smartName || file.name || ''
                    return (
                      <div
                        key={vItem.key}
                        data-index={vItem.index}
                        draggable
                        onClick={() => onSelectPreviewFile?.(file)}
                        onDragStart={e => {
                          e.stopPropagation()
                          const data = { type: 'file', file }
                          e.dataTransfer.setData('application/json', JSON.stringify(data))
                          e.dataTransfer.effectAllowed = 'move'
                        }}
                        onDragEnd={stopUnclassifiedAutoScroll}
                        style={{
                          position: 'absolute',
                          top: 0,
                          left: 0,
                          width: '100%',
                          height: '24px',
                          transform: `translateY(${vItem.start}px)`
                        }}
                        className={cn(
                          'flex items-center px-2 text-[11px] leading-tight text-muted-foreground hover:bg-accent/50 rounded group cursor-grab active:cursor-grabbing select-none transition-colors overflow-hidden',
                          isSelected && 'bg-accent text-accent-foreground font-medium'
                        )}
                      >
                        <FileRowThumbnail
                          fileItem={rowFileItem}
                          workspaceDirectoryPath={currentWorkspaceDirectoryPath}
                          className="w-4 h-4 mr-1.5"
                        />
                        <span
                          className="truncate flex-1 whitespace-nowrap"
                          title={displayName + ' · ' + t('点击预览，或拖动到左侧目录完成归类')}
                        >
                          {displayName}
                        </span>
                      </div>
                    )
                  })}
                </div>
              </div>

              <div className="px-4 py-2.5 border-t border-border/60 flex items-center justify-between text-xs text-muted-foreground select-none shrink-0 bg-muted/20">
                <span className="flex items-center gap-1.5 text-foreground/80 font-medium">
                  <MaterialIcon icon="drag_indicator" className="text-base text-primary shrink-0" />
                  <span>{t('提示：可直接拖动文件到左侧目录或同级文件旁边完成归类')}</span>
                </span>
              </div>
            </div>
          )
        }
      ]}
    />
  )
}
