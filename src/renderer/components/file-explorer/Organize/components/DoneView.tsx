import React from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { RescueSuggestedDirectory, SettingsCategory, VirtualDirectoryNode } from '@firefly/types'
import { OrganizeMode, OrganizeOptions } from '../types'
import { SplitPane } from '../../../common/SplitPane'
import { MaterialIcon, cn } from '../../../../lib/utils'
import { FileTypeIcon, extractFileExtension } from '../../../common/FileTypeIcon'
import i18nScope, { t } from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { Checkbox } from '../../../ui/checkbox'
import { Button } from '../../../ui/button'
import { Slider } from '../../../ui/slider'
import { PersistentTooltip } from '../../../common/PersistentTooltip'
import { ONBOARDING_BADGES } from '../../../../constants/onboarding-badges'
import { VDirTree } from './VDirTree'
import { useDragAutoScroll } from '../hooks/useDragAutoScroll'
import { OrganizeInlinePreviewPane, isSameOrganizeFile } from './OrganizeInlinePreviewPane'
import { OrganizeComputeYieldHint } from './OrganizeComputeYieldHint'
import {
  sanitizeDirectoryName,
  countRealFiles,
  recalculateNodeFileCounts,
  getAllFileKeys,
  isUnclassifiedNodeName,
  filterEmptyDirectoryNodes,
  flattenDirectoriesToRoot
} from '../utils/helpers'
import { useVirtualDirectoryStore } from '../../../../stores/virtual-directory-store'
import { useOrganizeStore } from '../../../../stores/organize-store'
import { useSettingsStore } from '../../../../stores/settings-store'
import {
  computeReshapeDirectoryCounts,
  normalizePathKey,
  reshapeDirectoryTree
} from '../utils/reshape-directory-tree'
import { extractCleanUnclassifiedFiles } from '../utils/rescue-helpers'
import {
  SENTINEL_NAMES,
  logger,
  LogCategory,
  resolveWorkspaceSwapFileNameDisplay
} from '@firefly/shared'

const UNCLASSIFIED_NAME = SENTINEL_NAMES.UNCLASSIFIED
/** 大规模工作区滑块拖动两阶段重塑阈值（> 3,000 文件拖动期仅算计数，松手提交才全量重塑与写盘） */
const LARGE_RESHAPE_FILE_THRESHOLD = 3000

function buildVirtualDirectoryDeltaFromTree(
  nodes: VirtualDirectoryNode[],
  filesMap: Record<number | string, any>
): {
  files: Array<{ fileId: number; relativePath: string }>
  replaceFileIds: number[]
} {
  const files: Array<{ fileId: number; relativePath: string }> = []

  const walk = (list: VirtualDirectoryNode[], parentPath = '') => {
    for (const node of list || []) {
      if (!node || isUnclassifiedNodeName(node.name)) continue
      const currentPath = parentPath ? `${parentPath}/${node.name}` : node.name
      const normPath = normalizePathKey(currentPath)
      const nodeFiles = Array.isArray(node.files) ? node.files : []
      const subs = Array.isArray(node.subdirectories) ? node.subdirectories : []
      if (nodeFiles.length > 0 && normPath) {
        for (const f of nodeFiles) {
          const rawId = Number(f?.fileId ?? f?.id)
          if (Number.isFinite(rawId) && rawId > 0) {
            files.push({ fileId: rawId, relativePath: normPath })
          }
        }
      }
      if (subs.length > 0) {
        walk(subs, currentPath)
      }
    }
  }
  walk(nodes)

  const replaceFileIds: number[] = []
  for (const key of Object.keys(filesMap || {})) {
    const num = Number(key)
    if (Number.isFinite(num) && num > 0) {
      replaceFileIds.push(num)
    }
  }

  return { files, replaceFileIds }
}

export function DoneView({
  tree,
  organizeMode,
  onReorganize,
  onRescue,
  isRescuing = false,
  isAutoRescuing = false,
  onAutoRescue,
  onStopRescue,
  onUndoLastRescue,
  onApplySuggestedDir,
  onGoToSettings,
  hasRescueFailed,
  progressInfo,
  draft,
  candidate,
  options,
  setOptions,
  onDeleteNode,
  onRenameNode,
  onAddSubdir,
  onMoveNodeOrFile,
  toOrganizeFiles = [],
  currentVDir,
  highFrequencyTags,
  inspectedFile,
  onInspectedFileChange
}: {
  tree: VirtualDirectoryNode[]
  organizeMode: OrganizeMode
  onReorganize: () => void
  onRescue: (force?: boolean) => void
  isRescuing?: boolean
  isAutoRescuing?: boolean
  onAutoRescue?: () => void
  onStopRescue?: () => void
  onUndoLastRescue?: () => void
  onApplySuggestedDir?: (dir: RescueSuggestedDirectory) => void
  onGoToSettings?: () => void
  hasRescueFailed: boolean
  progressInfo?: { current: number; total: number; message?: string }
  draft: { name: string; strategy: string; source: any } | null
  candidate: any
  options: OrganizeOptions
  setOptions: (options: OrganizeOptions | ((prev: OrganizeOptions) => OrganizeOptions)) => void
  onDeleteNode?: (nodeKey: string) => void
  onRenameNode?: (nodeKey: string, newName: string) => void
  onAddSubdir?: (parentKey: string, subdirName: string) => void
  onMoveNodeOrFile?: (draggedData: any, targetNodeKey: string) => void
  toOrganizeFiles?: any[]
  currentVDir?: any
  highFrequencyTags?: Set<string>
  /** 当前全局选中的预览文件（与左侧待整理文件列表共享状态） */
  inspectedFile?: any | null
  /** 更新当前选中的预览文件 */
  onInspectedFileChange?: React.Dispatch<React.SetStateAction<any | null>>
}) {
  const { t, activeLanguage } = useVoerkaI18n(i18nScope)
  const [showPreviousClassified, setShowPreviousClassified] = React.useState(false)
  const [localPreviewFile, setLocalPreviewFile] = React.useState<any | null>(null)
  const isPreviewControlled = onInspectedFileChange !== undefined
  const activePreviewFile = isPreviewControlled ? (inspectedFile ?? null) : localPreviewFile

  const handleSelectPreviewFile = React.useCallback(
    (file: any | null) => {
      if (isPreviewControlled) {
        onInspectedFileChange?.(file)
      } else {
        setLocalPreviewFile(file)
      }
    },
    [isPreviewControlled, onInspectedFileChange]
  )

  const handleClearPreviewFile = React.useCallback(() => {
    handleSelectPreviewFile(null)
  }, [handleSelectPreviewFile])
  const aiServiceMode =
    useSettingsStore(s => s.getConfigValue?.<string>('AI_SERVICE_MODE')) ?? 'local'
  const isGenerativeDisabled = aiServiceMode === 'disabled'
  const isCpuMode = aiServiceMode === 'cpu'
  const isGenerativeBlocked = isGenerativeDisabled || isCpuMode
  const rescuePinnedFileMap = useOrganizeStore(s => s.rescuePinnedFileMap)
  const setRescuePinnedFileMap = useOrganizeStore(s => s.setRescuePinnedFileMap)
  const rescueReasonMap = useOrganizeStore(s => s.rescueReasonMap)
  const lastRescueUndoSnapshot = useOrganizeStore(s => s.lastRescueUndoSnapshot)
  const rescueSuggestedDirs = useOrganizeStore(s => s.rescueSuggestedDirs)
  const rescueMissingFeatureCount = useOrganizeStore(s => s.rescueMissingFeatureCount)

  const toOrganizeSet = React.useMemo(() => {
    const set = new Set<string>()
    if (Array.isArray(toOrganizeFiles)) {
      for (const f of toOrganizeFiles) {
        if (!f) continue
        if (f.id != null) set.add(String(f.id))
        if (f.fileId != null) set.add(String(f.fileId))
        if (f.fileFingerprint) set.add(String(f.fileFingerprint))
        if (f.path) set.add(String(f.path))
        if (f.name) set.add(String(f.name))
      }
    }
    return set
  }, [toOrganizeFiles])

  // 订阅式读取当前工作区文件名主次配置
  const currentWorkspaceConfig = useVirtualDirectoryStore(
    s => s.currentWorkspaceDirectory?.workspace_config
  )
  const swapFileNameDisplay = resolveWorkspaceSwapFileNameDisplay(currentWorkspaceConfig)
  const unclassifiedNode = tree.find(n => isUnclassifiedNodeName(n.name))

  const isUnclassifiedName = (name: string) => isUnclassifiedNodeName(name)
  const filterUnclassified = (nodes: VirtualDirectoryNode[]): VirtualDirectoryNode[] =>
    nodes
      .filter(n => !isUnclassifiedName(n.name))
      .map(n => {
        const subs = filterUnclassified(n.subdirectories || [])
        const cleanFiles = (n.files || []).filter(
          f =>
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
      .filter(n => {
        // 若启用 options.skipEmptyDirs（不生成空目录），仅保留包含文件或子目录的有效节点
        if (options?.skipEmptyDirs) {
          const hasFiles = (n.files || []).length > 0
          const hasSubs = (n.subdirectories || []).length > 0
          return hasFiles || hasSubs
        }
        return true
      })

  const filterPendingFilesOnly = React.useCallback(
    (nodes: VirtualDirectoryNode[]): VirtualDirectoryNode[] => {
      if (!Array.isArray(nodes)) return []

      const processNode = (node: VirtualDirectoryNode): VirtualDirectoryNode => {
        const subs = (node.subdirectories || []).map(processNode)

        const allDirectFiles = Array.isArray(node.files) ? node.files : []
        const files = allDirectFiles.filter(f => {
          if (toOrganizeSet.size === 0) return true
          const fid = String(
            (f as any).fileId ??
              (f as any).id ??
              (f as any).fileFingerprint ??
              (f as any).path ??
              (f as any).name
          )
          return toOrganizeSet.has(fid) || rescuePinnedFileMap.has(fid)
        })

        // 增量整理隐藏前批次已归类文件时，仍保留各目录的全量已归类文件计数，并额外透传本批新增数
        const directTotalCount = allDirectFiles.length
        const totalFileCount =
          directTotalCount + subs.reduce((sum, s) => sum + (s.fileCount || 0), 0)
        const batchNewCount =
          files.length + subs.reduce((sum, s) => sum + ((s as any).batchNewCount || 0), 0)

        return {
          ...node,
          files,
          subdirectories: subs,
          fileCount: totalFileCount,
          directFileCount: directTotalCount,
          batchNewCount
        } as VirtualDirectoryNode
      }

      return nodes.map(processNode)
    },
    [toOrganizeSet, rescuePinnedFileMap]
  )

  const rawClassifiedTree = filterUnclassified(tree)
  const fullClassifiedTree = recalculateNodeFileCounts(rawClassifiedTree)

  const isIncremental = Boolean(organizeMode === 'incremental-organize')
  const pendingFilteredTree = React.useMemo(
    () => (isIncremental ? filterPendingFilesOnly(fullClassifiedTree) : fullClassifiedTree),
    [isIncremental, filterPendingFilesOnly, fullClassifiedTree]
  )

  const classifiedTree = isIncremental
    ? showPreviousClassified || toOrganizeSet.size === 0
      ? fullClassifiedTree
      : pendingFilteredTree
    : fullClassifiedTree

  // 勾选「平铺到根目录」时，取消目录嵌套层级，将所有子目录提升到根目录并列展示
  const renderedClassifiedTree = React.useMemo(
    () =>
      options?.flattenToRoot
        ? flattenDirectoriesToRoot(classifiedTree, Boolean(options?.skipEmptyDirs))
        : classifiedTree,
    [options?.flattenToRoot, options?.skipEmptyDirs, classifiedTree]
  )

  const classifiedCount = countRealFiles(classifiedTree)
  const totalClassifiedCount = countRealFiles(fullClassifiedTree)
  const currentBatchClassifiedCount = countRealFiles(pendingFilteredTree)

  const rawUnclassifiedFiles = unclassifiedNode ? unclassifiedNode.files || [] : []

  // 深度收集全量实体分类树 (fullClassifiedTree) 中所有已归类文件的全特征 Key
  const allClassifiedKeys = React.useMemo(() => {
    const keys = new Set<string>()
    const collect = (nodes: VirtualDirectoryNode[]) => {
      for (const n of nodes) {
        if (isUnclassifiedNodeName(n.name)) continue
        if (Array.isArray(n.files)) {
          for (const f of n.files) {
            for (const k of getAllFileKeys(f)) {
              keys.add(k)
            }
          }
        }
        if (Array.isArray(n.subdirectories)) {
          collect(n.subdirectories)
        }
      }
    }
    collect(fullClassifiedTree)
    return keys
  }, [fullClassifiedTree, activeLanguage])

  // 严格二次校验：复用共享 extractCleanUnclassifiedFiles，保证与找补 Hook 口径 100% 一致
  const unclassifiedFiles = React.useMemo(
    () => extractCleanUnclassifiedFiles(tree),
    [tree, activeLanguage]
  )

  const unclassifiedScrollRef = React.useRef<HTMLDivElement | null>(null)
  const { handleDragOver: handleUnclassifiedDragOver, stopAutoScroll: stopUnclassifiedAutoScroll } =
    useDragAutoScroll(unclassifiedScrollRef)

  const unclassifiedVirtualizer = useVirtualizer({
    count: unclassifiedFiles.length,
    getScrollElement: () => unclassifiedScrollRef.current,
    estimateSize: () => 34,
    overscan: 12,
    initialRect: { width: 400, height: 600 },
    observeElementRect: (instance, cb) => {
      const el = instance.scrollElement
      if (!el) return
      const update = () => {
        const rect = el.getBoundingClientRect()
        cb({
          width: rect.width > 0 ? rect.width : 400,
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
      return `unclassified-${f?.fileId ?? f?.id ?? idx}`
    }
  })

  const unmatchedCount = unclassifiedFiles.length

  const showUnclassified = unclassifiedFiles.length > 0

  // ─── 身份蓝图 Stage 4 Done 双滑块与重塑状态接入 ───────────────────────────
  const thresholdScore = useOrganizeStore(s => s.thresholdScore)
  const setThresholdScore = useOrganizeStore(s => s.setThresholdScore)
  const maxCandidatesPerFile = useOrganizeStore(s => s.maxCandidatesPerFile)
  const setMaxCandidatesPerFile = useOrganizeStore(s => s.setMaxCandidatesPerFile)
  const rawMatches = useOrganizeStore(s => s.rawMatches)
  const filesMap = useOrganizeStore(s => s.filesMap)
  const preservedExistingFilesByPath = useOrganizeStore(s => s.preservedExistingFilesByPath)
  const setPreservedExistingFilesByPath = useOrganizeStore(s => s.setPreservedExistingFilesByPath)
  const draftTree = useOrganizeStore(s => s.draftTree)
  const userPinnedFileMap = useOrganizeStore(s => s.userPinnedFileMap)
  const setFinalTree = useOrganizeStore(s => s.setFinalTree)
  const setUnmatchedCount = useOrganizeStore(s => s.setUnmatchedCount)
  const setUserPinnedFileMap = useOrganizeStore(s => s.setUserPinnedFileMap)

  // 组件卸载时无条件 flush 挂起的滑块落盘（含前端旧兜底与主进程差量队列）
  const currentVDirIdRef = React.useRef<number | undefined>(currentVDir?.id)
  currentVDirIdRef.current = currentVDir?.id
  React.useEffect(() => {
    return () => {
      useOrganizeStore.getState().flushPendingReshapeSync()
      const vdirId = currentVDirIdRef.current
      if (vdirId && window.electronAPI?.virtualDirectory?.flushVirtualDirectory) {
        void window.electronAPI.virtualDirectory.flushVirtualDirectory(vdirId).catch(err => {
          logger.warn(LogCategory.FILE_ORGANIZATION, '卸载刷盘挂起差量失败:', err)
        })
      }
    }
  }, [])

  const isLargeWorkspaceReshape = React.useMemo(
    () => Object.keys(filesMap || {}).length > LARGE_RESHAPE_FILE_THRESHOLD,
    [filesMap]
  )

  const dispatchReshapePersist = React.useCallback(
    (reshapedTree: VirtualDirectoryNode[]) => {
      if (!currentVDir?.id || reshapedTree.length === 0) return
      const targetVDirId = currentVDir.id
      const skipEmpty = Boolean(options?.skipEmptyDirs)
      const treeToSync = skipEmpty ? filterEmptyDirectoryNodes(reshapedTree) : reshapedTree

      // 优先走主进程差量 300ms 尾沿合并队列（零全树序列化）；若老环境未注入则回退旧防抖写盘
      if (window.electronAPI?.virtualDirectory?.commitVirtualDirectoryDelta) {
        const delta = buildVirtualDirectoryDeltaFromTree(treeToSync, filesMap)
        window.electronAPI.virtualDirectory
          .commitVirtualDirectoryDelta({
            virtualDirectoryId: targetVDirId,
            files: delta.files,
            replaceFileIds: delta.replaceFileIds
          })
          .then(() => {
            window.dispatchEvent(
              new CustomEvent('vdir:updated', { detail: { vdirId: targetVDirId } })
            )
            window.dispatchEvent(
              new CustomEvent('vdir:incremental-updated', { detail: { vdirId: targetVDirId } })
            )
          })
          .catch(err => {
            logger.warn(LogCategory.FILE_ORGANIZATION, '滑块重塑差量提交失败:', err)
          })
        return
      }

      useOrganizeStore.getState().scheduleReshapeSync(() => {
        window.electronAPI?.virtualDirectory
          .syncIncrementalDirectoryTree(targetVDirId, treeToSync)
          .then(() => {
            window.dispatchEvent(
              new CustomEvent('vdir:updated', { detail: { vdirId: targetVDirId } })
            )
            window.dispatchEvent(
              new CustomEvent('vdir:incremental-updated', { detail: { vdirId: targetVDirId } })
            )
          })
          .catch(err => {
            logger.warn(LogCategory.FILE_ORGANIZATION, '滑块重塑同步树失败:', err)
          })
      }, 300)
    },
    [currentVDir?.id, filesMap, options?.skipEmptyDirs]
  )

  // 完整重塑并派发主进程差量落库（<=3,000 文件即时调用；>3,000 文件在滑块松手 onValueCommit 调用）
  const handleReshapeCommit = React.useCallback(
    (newY: number, newN: number) => {
      if (!rawMatches || Object.keys(rawMatches).length === 0) return

      const res = reshapeDirectoryTree({
        baseTreeOutline: draftTree && draftTree.length > 0 ? draftTree : tree,
        rawMatches,
        filesMap,
        y: newY,
        n: newN,
        userPinnedFileMap,
        rescuePinnedFileMap,
        preservedExistingFilesByPath
      })

      setFinalTree(res.tree)
      setUnmatchedCount(res.unclassifiedCount)
      dispatchReshapePersist(res.tree)
    },
    [
      draftTree,
      tree,
      rawMatches,
      filesMap,
      userPinnedFileMap,
      rescuePinnedFileMap,
      preservedExistingFilesByPath,
      setFinalTree,
      setUnmatchedCount,
      dispatchReshapePersist
    ]
  )

  // 滑块拖动实时响应：>3,000 文件仅调用轻量纯计数函数 computeReshapeDirectoryCounts（零树拷贝、零 IPC）；<=3,000 直接完整重塑
  const handleReshape = React.useCallback(
    (newY: number, newN: number) => {
      if (!rawMatches || Object.keys(rawMatches).length === 0) return

      if (isLargeWorkspaceReshape) {
        const counts = computeReshapeDirectoryCounts({
          baseTreeOutline: draftTree && draftTree.length > 0 ? draftTree : tree,
          rawMatches,
          filesMap,
          y: newY,
          n: newN,
          userPinnedFileMap,
          rescuePinnedFileMap,
          preservedExistingFilesByPath
        })
        setUnmatchedCount(counts.unclassifiedCount)
        return
      }

      handleReshapeCommit(newY, newN)
    },
    [
      isLargeWorkspaceReshape,
      draftTree,
      tree,
      rawMatches,
      filesMap,
      userPinnedFileMap,
      rescuePinnedFileMap,
      preservedExistingFilesByPath,
      setUnmatchedCount,
      handleReshapeCommit
    ]
  )

  // 拦截文件微调事件，记录用户手动固定的路径映射 (Pinned 保护，并移出 AI 找补保护层)
  const handleMoveNodeOrFile = React.useCallback(
    (draggedData: any, targetNodeKey: string) => {
      const rawId = draggedData?.file?.fileId ?? draggedData?.file?.id
      if (rawId != null) {
        const fileKey = String(rawId)
        setUserPinnedFileMap(prev => {
          const next = new Map(prev)
          next.set(fileKey, [targetNodeKey])
          return next
        })
        setRescuePinnedFileMap(prev => {
          if (!prev.has(fileKey)) return prev
          const next = new Map(prev)
          next.delete(fileKey)
          return next
        })
        useOrganizeStore.getState().setRescueReasonMap(prev => {
          if (!(fileKey in prev)) return prev
          const next = { ...prev }
          delete next[fileKey]
          return next
        })
        // 若被拖拽的文件位于增量整理历史快照中，同步迁移至目标路径防止下次滑块重塑在原目录复活
        const currentPreserved = useOrganizeStore.getState().preservedExistingFilesByPath
        if (currentPreserved && Object.keys(currentPreserved).length > 0) {
          const targetNorm = normalizePathKey(targetNodeKey)
          let movedFile: any = null
          let changed = false
          const nextPreserved: Record<string, any[]> = {}
          for (const [dirPath, files] of Object.entries(currentPreserved)) {
            if (!Array.isArray(files)) continue
            const kept: any[] = []
            for (const f of files) {
              const fid = f?.fileId ?? f?.id
              if (fid != null && String(fid) === fileKey) {
                movedFile = f
                changed = true
              } else {
                kept.push(f)
              }
            }
            if (kept.length > 0) {
              nextPreserved[dirPath] = kept
            }
          }
          if (changed && movedFile) {
            if (targetNorm && !isUnclassifiedNodeName(targetNorm)) {
              const destList = nextPreserved[targetNorm] ? [...nextPreserved[targetNorm]] : []
              destList.push(movedFile)
              nextPreserved[targetNorm] = destList
            } else {
              // 拖入「未归类」时同步补入 filesMap，使后续滑块重塑时由 userPinnedFileMap 稳定承接在未归类而非蒸发
              const currentFilesMap = useOrganizeStore.getState().filesMap || {}
              if (!currentFilesMap[fileKey] && !currentFilesMap[Number(fileKey)]) {
                useOrganizeStore.getState().setFilesMap({
                  ...currentFilesMap,
                  [fileKey]: movedFile
                })
              }
            }
            setPreservedExistingFilesByPath(nextPreserved)
          }
        }
      }
      if (onMoveNodeOrFile) {
        onMoveNodeOrFile(draggedData, targetNodeKey)
      }
    },
    [
      onMoveNodeOrFile,
      setUserPinnedFileMap,
      setRescuePinnedFileMap,
      setPreservedExistingFilesByPath
    ]
  )

  const hasRawMatches = Boolean(rawMatches && Object.keys(rawMatches).length > 0)

  const renderRules = () => {
    // 双滑块样式已收敛至项目级 Slider 原语（ui/slider.tsx 单一事实源）：
    // thumb 显式定义 + 语义变量进度填充轨道 + 焦点环挂 thumb 伪元素
    return (
      <div className="border-t border-border/80 bg-muted/5 p-3 space-y-2.5 shrink-0 mt-2 rounded-xl max-h-[42%] overflow-y-auto">
        {!hasRawMatches && (
          <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground bg-muted/40 border border-border/60 rounded-lg px-2.5 py-1.5">
            <MaterialIcon icon="info" className="text-xs text-muted-foreground shrink-0" />
            <span>
              {t('当前为已保存草稿，如需按及格线重新筛选归类，请点击右上角「重新整理」重新计算匹配度')}
            </span>
          </div>
        )}
        {/* 双滑块控制面板：及格线阈值 y 与多目录归属上限 n；flex-wrap 使空间不足时自动换行（不依赖视口断点） */}
        <div
          className={cn(
            'flex flex-wrap gap-3 pb-2.5 border-b border-border/60',
            !hasRawMatches && 'opacity-60'
          )}
        >
          {/* 及格线阈值滑块 y */}
          <div className="space-y-1 flex-1 min-w-[180px]">
            <div className="flex items-center justify-between gap-2 text-xs font-semibold text-foreground/90">
              <span className="flex items-center gap-1.5 min-w-0" title={t('及格线阈值')}>
                <MaterialIcon icon="tune" className="text-sm text-primary shrink-0" />
                <span className="truncate i18n-truncate">{t('及格线阈值')}</span>
              </span>
              <span className="text-xs font-bold text-primary font-mono bg-primary/10 px-2 py-0.5 rounded-full border border-primary/20 i18n-expand-fit">
                {Math.round((thresholdScore ?? 0.4) * 100)}%
              </span>
            </div>
            <PersistentTooltip
              mode="badge"
              id={ONBOARDING_BADGES.ORGANIZE_DONE_THRESHOLD.id}
              step={ONBOARDING_BADGES.ORGANIZE_DONE_THRESHOLD.step}
              position={ONBOARDING_BADGES.ORGANIZE_DONE_THRESHOLD.position}
              triggerClassName="w-full"
            >
              <Slider
                min={0.05}
                max={0.9}
                step={0.05}
                value={thresholdScore ?? 0.4}
                disabled={!hasRawMatches}
                onChange={val => {
                  if (!hasRawMatches) return
                  setThresholdScore(val)
                  handleReshape(val, maxCandidatesPerFile || 1)
                }}
                onValueCommit={val => {
                  if (!hasRawMatches) return
                  if (isLargeWorkspaceReshape) {
                    handleReshapeCommit(val, maxCandidatesPerFile || 1)
                  }
                }}
                trackFill={{ type: 'progress', color: 'var(--primary)' }}
                accent="primary"
              />
            </PersistentTooltip>
            <p
              className="text-[10px] text-muted-foreground leading-tight truncate"
              title={t('低于目录准入及格线的文件将实时移入【未归类】')}
            >
              {t('低于目录准入及格线的文件将实时移入【未归类】')}
            </p>
          </div>

          {/* 多目录归属上限滑块 n */}
          <div className="space-y-1 flex-1 min-w-[180px]">
            <div className="flex items-center justify-between gap-2 text-xs font-semibold text-foreground/90">
              <span className="flex items-center gap-1.5 min-w-0" title={t('多目录归属上限')}>
                <MaterialIcon icon="layers" className="text-sm text-amber-500 shrink-0" />
                <span className="truncate i18n-truncate">{t('多目录归属上限')}</span>
              </span>
              <span className="text-xs font-bold text-amber-600 dark:text-amber-400 font-mono bg-amber-500/10 px-2 py-0.5 rounded-full border border-amber-500/20 i18n-expand-fit">
                {maxCandidatesPerFile || 1} {t('个目录')}
              </span>
            </div>
            <Slider
              min={1}
              max={5}
              step={1}
              value={maxCandidatesPerFile || 1}
              disabled={!hasRawMatches}
              onChange={val => {
                if (!hasRawMatches) return
                setMaxCandidatesPerFile(val)
                handleReshape(thresholdScore ?? 0.4, val)
              }}
              onValueCommit={val => {
                if (!hasRawMatches) return
                if (isLargeWorkspaceReshape) {
                  handleReshapeCommit(thresholdScore ?? 0.4, val)
                }
              }}
              trackFill={{ type: 'progress', color: '#f59e0b' }}
              accent="amber"
            />
            <p
              className="text-[10px] text-muted-foreground leading-tight truncate"
              title={t('同一文件语义同时契合多目录时允许展示的最大目录数量')}
            >
              {t('同一文件语义同时契合多目录时允许展示的最大目录数量')}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-x-4 gap-y-1.5 flex-wrap">
          <label className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground cursor-pointer transition-colors select-none">
            <Checkbox
              checked={options.flattenToRoot}
              onCheckedChange={checked =>
                setOptions(prev => ({ ...prev, flattenToRoot: !!checked }))
              }
            />
            <span>{t('平铺到根目录')}</span>
          </label>
          <label className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground cursor-pointer transition-colors select-none">
            <Checkbox
              checked={options.skipEmptyDirs}
              onCheckedChange={checked => {
                const nextVal = !!checked
                // 切换空目录门禁前取消挂起的滑块防抖写盘，防止旧选项覆写 .keep 占位
                useOrganizeStore.getState().cancelPendingReshapeSync()
                setOptions(prev => ({ ...prev, skipEmptyDirs: nextVal }))
                if (currentVDir?.id && tree.length > 0) {
                  const treeToSync = nextVal ? filterEmptyDirectoryNodes(tree) : tree
                  window.electronAPI?.virtualDirectory
                    .syncIncrementalDirectoryTree(currentVDir.id, treeToSync)
                    .then(() => {
                      window.dispatchEvent(
                        new CustomEvent('vdir:updated', { detail: { vdirId: currentVDir.id } })
                      )
                    })
                    .catch(err => {
                      logger.warn(LogCategory.FILE_ORGANIZATION, '同步空目录开关状态失败:', err)
                    })
                }
              }}
            />
            <span>{t('不生成空目录')}</span>
          </label>
        </div>
      </div>
    )
  }

  const classifiedSummaryText = isIncremental
    ? showPreviousClassified
      ? t('整理完成，全量共 {count} 个文件已归类', {
          count: totalClassifiedCount
        })
      : t('整理完成，新增 {current} 个，共计 {total} 个文件已归类', {
          total: totalClassifiedCount,
          current: currentBatchClassifiedCount
        })
    : t('整理完成，共 {count} 个文件已归类', { count: classifiedCount })

  const unmatchedSummaryText =
    unmatchedCount > 0 ? t('其中 {unmatched} 个文件未归类', { unmatched: unmatchedCount }) : ''

  const renderClassifiedTreeWithPreview = () => (
    <SplitPane
      direction="vertical"
      storageKey="organize-done-tree-preview"
      className="h-full flex-1 min-h-0"
      sections={[
        {
          id: 'classified-tree-top',
          type: 'flex' as const,
          defaultSize: 1.35,
          minSize: 160,
          content: (
            <div className="h-full w-full flex-1 min-w-0 flex flex-col overflow-hidden p-4">
              <div className="flex-1 min-h-[120px] overflow-auto">
                <VDirTree
                  nodes={renderedClassifiedTree}
                  onDeleteNode={onDeleteNode}
                  onRenameNode={onRenameNode}
                  onAddSubdir={onAddSubdir}
                  onMoveNodeOrFile={handleMoveNodeOrFile}
                  selectedFile={activePreviewFile}
                  onSelectFile={handleSelectPreviewFile}
                  highFrequencyTags={highFrequencyTags}
                  currentVDirId={currentVDir?.id}
                  rescueReasonMap={rescueReasonMap}
                  rescuePinnedFileMap={rescuePinnedFileMap}
                  extraHeaderAction={
                    isIncremental ? (
                      <label className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground cursor-pointer transition-colors select-none">
                        <Checkbox
                          checked={showPreviousClassified}
                          onCheckedChange={checked => setShowPreviousClassified(!!checked)}
                        />
                        <span>{t('显示前次已归类文件')}</span>
                      </label>
                    ) : undefined
                  }
                />
              </div>
              {renderRules()}
            </div>
          )
        },
        {
          id: 'done-file-preview',
          type: 'flex' as const,
          defaultSize: 1,
          minSize: 140,
          collapsed: !activePreviewFile,
          collapsedSize: 0,
          content: activePreviewFile ? (
            <OrganizeInlinePreviewPane
              file={activePreviewFile}
              fallbackFiles={toOrganizeFiles}
              onClose={handleClearPreviewFile}
            />
          ) : null
        }
      ]}
    />
  )

  return (
    <div className="h-full flex flex-col overflow-hidden">
      <div className="px-4 py-2 border-b bg-emerald-50/30 dark:bg-emerald-900/5 flex-shrink-0">
        <div className="flex items-center justify-between gap-3 flex-nowrap min-w-0 overflow-hidden">
          <div className="flex items-center gap-2 text-xs font-medium text-emerald-700 dark:text-emerald-400 min-w-0 flex-1 overflow-hidden">
            <MaterialIcon icon="check_circle" className="text-emerald-500 text-sm shrink-0" />
            <span className="truncate min-w-0 i18n-truncate" title={classifiedSummaryText}>
              {classifiedSummaryText}
            </span>
            {unmatchedCount > 0 && (
              <span
                className="text-muted-foreground ml-1 border-l pl-2 border-muted-foreground/20 truncate min-w-0 i18n-truncate"
                title={unmatchedSummaryText}
              >
                {unmatchedSummaryText}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {lastRescueUndoSnapshot && onUndoLastRescue && (
              <Button
                variant="outline"
                size="sm"
                onClick={onUndoLastRescue}
                disabled={isRescuing || isAutoRescuing}
                className="h-8 text-xs gap-1 whitespace-nowrap i18n-expand-fit border-amber-500/40 text-amber-700 dark:text-amber-400 hover:bg-amber-500/10"
              >
                <MaterialIcon icon="undo" className="text-sm shrink-0" />
                {t('撤销本次找补')}
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              onClick={onReorganize}
              className="h-8 text-xs gap-1 whitespace-nowrap i18n-expand-fit"
            >
              <MaterialIcon icon="refresh" className="text-sm shrink-0" />
              {t('重新整理')}
            </Button>
          </div>
        </div>
      </div>

      <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
        {showUnclassified ? (
          <SplitPane
            direction="horizontal"
            storageKey="organize-done-50-50-trees"
            className="flex-1"
            sections={[
              {
                id: 'classified-tree',
                type: 'flex' as const,
                defaultSize: 1,
                minSize: 300,
                content: renderClassifiedTreeWithPreview()
              },
              {
                id: 'unclassified-list',
                type: 'flex' as const,
                defaultSize: 1,
                minSize: 300,
                content: (
                  <div className="h-full flex flex-col overflow-hidden p-4 border-l border-border bg-muted/10">
                    <div className="mb-3 flex items-center justify-between flex-wrap gap-2.5 pb-2.5 border-b border-border/60">
                      <div className="flex items-center gap-2 flex-wrap">
                        <div className="text-xs font-semibold text-foreground flex items-center gap-1.5 shrink-0 whitespace-nowrap">
                          <MaterialIcon icon="help_outline" className="text-sm text-yellow-500" />
                          <span>
                            {t('未归类文件 ({count})', { count: unclassifiedFiles.length })}
                          </span>
                          {hasRescueFailed && (
                            <span className="text-[10px] text-amber-600 dark:text-amber-400 flex items-center gap-0.5 select-none bg-amber-500/10 px-1.5 py-0.5 rounded border border-amber-500/20 whitespace-nowrap shrink-0">
                              <MaterialIcon icon="info" className="text-[12px]" />
                              {t('已尝试找补')}
                            </span>
                          )}
                        </div>

                        {/* 允许 AI 新增目录 复选框（大白话） */}
                        <label
                          className="flex items-center gap-1.5 text-xs text-foreground cursor-pointer select-none font-medium pl-3 border-l border-border/60"
                          title={t('预置目录不合适时，由 AI 自动创建新分类目录收纳文件')}
                        >
                          <Checkbox
                            checked={options.allowCreateNew}
                            onCheckedChange={checked =>
                              setOptions(prev => ({ ...prev, allowCreateNew: !!checked }))
                            }
                            disabled={isRescuing || isAutoRescuing}
                            className="w-3.5 h-3.5 rounded shrink-0"
                          />
                          <span className="shrink-0">{t('允许 AI 新增目录')}</span>
                          <span className="text-[11px] text-muted-foreground hidden xl:inline">
                            ({t('预置目录不合适时自动新建')})
                          </span>
                        </label>
                      </div>

                      {/* 找补操作区：智能服务未开启/轻量模式时展示大白话引导条，否则展示双找补按钮 */}
                      {isGenerativeBlocked ? (
                        <div className="flex items-center gap-2 text-xs bg-amber-500/10 border border-amber-500/25 text-amber-700 dark:text-amber-300 px-2.5 py-1 rounded-md">
                          <MaterialIcon icon="info" className="text-sm shrink-0" />
                          <span>
                            {isCpuMode
                              ? t(
                                  '当前为轻量快速模式，暂不支持深度找补，切换为标准智能模式或云端智能后可用'
                                )
                              : t('开启生成式AI引擎后，可自动将未归类文件归入合适目录')}
                          </span>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => {
                              if (onGoToSettings) {
                                onGoToSettings()
                              } else {
                                useSettingsStore
                                  .getState()
                                  .openSettings(SettingsCategory.AI_ENGINE_CONFIG)
                              }
                            }}
                            className="h-6 px-2 text-[11px] shrink-0"
                          >
                            {t('去开启')}
                          </Button>
                        </div>
                      ) : (
                        <div className="flex items-center gap-2 min-w-0 max-w-full">
                          <PersistentTooltip
                            mode="badge"
                            id={ONBOARDING_BADGES.ORGANIZE_DONE_DEEP_RESCUE.id}
                            step={ONBOARDING_BADGES.ORGANIZE_DONE_DEEP_RESCUE.step}
                            position={ONBOARDING_BADGES.ORGANIZE_DONE_DEEP_RESCUE.position}
                            triggerClassName="shrink-0"
                            visible={!isRescuing && !isAutoRescuing}
                          >
                            <Button
                              variant="default"
                              size="sm"
                              onClick={() => onRescue(true)}
                              disabled={isRescuing || isAutoRescuing}
                              title={
                                isRescuing && !isAutoRescuing
                                  ? t('找补中...')
                                  : unclassifiedFiles.length > 1000
                                    ? t('AI 优先找补前 1000 个 (共 {count} 个)', {
                                        count: unclassifiedFiles.length
                                      })
                                    : t('高级 AI 深度找补 ({count} 个)', {
                                        count: unclassifiedFiles.length
                                      })
                              }
                              className="h-7 px-3 text-xs gap-1 font-semibold min-w-0 overflow-hidden shadow-sm"
                            >
                              <MaterialIcon
                                icon={isRescuing && !isAutoRescuing ? 'sync' : 'auto_fix_high'}
                                className={`text-sm shrink-0 ${isRescuing && !isAutoRescuing ? 'animate-spin' : ''}`}
                              />
                              <span className="truncate i18n-truncate">
                                {isRescuing && !isAutoRescuing
                                  ? t('找补中...')
                                  : unclassifiedFiles.length > 1000
                                    ? t('AI 优先找补前 1000 个 (共 {count} 个)', {
                                        count: unclassifiedFiles.length
                                      })
                                    : t('高级 AI 深度找补 ({count} 个)', {
                                        count: unclassifiedFiles.length
                                      })}
                              </span>
                            </Button>
                          </PersistentTooltip>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={onAutoRescue}
                            disabled={isRescuing || isAutoRescuing}
                            title={isAutoRescuing ? t('自动找补中...') : t('自动找补')}
                            className="h-7 px-3 text-xs gap-1 font-semibold min-w-0 overflow-hidden border-primary/30 text-primary hover:bg-primary/5"
                          >
                            <MaterialIcon
                              icon={isAutoRescuing ? 'sync' : 'autorenew'}
                              className={`text-sm shrink-0 ${isAutoRescuing ? 'animate-spin' : ''}`}
                            />
                            <span className="truncate i18n-truncate">
                              {isAutoRescuing ? t('自动找补中...') : t('自动找补')}
                            </span>
                          </Button>
                        </div>
                      )}
                    </div>

                    {/* 找补批次进度条 Banner（含实时停止按钮） */}
                    {(isRescuing || isAutoRescuing) && (
                      <div className="bg-primary/10 border border-primary/20 px-3 py-2 space-y-1.5 animate-in fade-in duration-200 mb-3 rounded-lg">
                        <div className="flex items-center justify-between gap-2 text-xs font-semibold text-foreground">
                          <span className="flex items-center gap-1.5 min-w-0">
                            <MaterialIcon
                              icon="sync"
                              className="text-primary text-sm animate-spin shrink-0"
                            />
                            <span className="truncate">
                              {progressInfo?.message || t('正在执行 AI 找补归类...')}
                            </span>
                          </span>
                          <div className="flex items-center gap-2 shrink-0">
                            <span className="tabular-nums text-primary font-bold text-xs">
                              {t('第 {current} / {total} 批次', {
                                current: progressInfo?.current || 1,
                                total: progressInfo?.total || 1
                              })}
                            </span>
                            {onStopRescue && (
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={onStopRescue}
                                className="h-6 px-2 text-[11px] border-destructive/40 text-destructive hover:bg-destructive/10"
                              >
                                {t('停止找补')}
                              </Button>
                            )}
                          </div>
                        </div>
                        <div className="w-full h-1.5 bg-primary/20 rounded-full overflow-hidden">
                          <div
                            className="h-full bg-primary rounded-full transition-all duration-300 ease-out"
                            style={{
                              width: `${Math.min(
                                100,
                                Math.max(
                                  10,
                                  ((progressInfo?.current || 1) / (progressInfo?.total || 1)) * 100
                                )
                              )}%`
                            }}
                          />
                        </div>
                        <OrganizeComputeYieldHint className="justify-start" />
                      </div>
                    )}

                    {/* 特征缺失体检温和提示 */}
                    {rescueMissingFeatureCount > 0 && (
                      <div className="mb-2.5 px-2.5 py-1.5 rounded-md bg-muted/50 border border-border/60 text-xs text-muted-foreground flex items-center gap-1.5">
                        <MaterialIcon
                          icon="tips_and_updates"
                          className="text-sm text-amber-500 shrink-0"
                        />
                        <span>
                          {t('其中 {count} 个文件缺少内容摘要，补充深度分析后归类更准', {
                            count: rescueMissingFeatureCount
                          })}
                        </span>
                      </div>
                    )}

                    {/* AI 建议新增目录胶囊（allowCreateNew=false 且存在顽固文件建议时展示） */}
                    {!options.allowCreateNew &&
                      rescueSuggestedDirs.length > 0 &&
                      onApplySuggestedDir && (
                        <div className="mb-2.5 p-2 rounded-md bg-primary/5 border border-primary/20 space-y-1.5">
                          <div className="text-[11px] font-medium text-foreground/80">
                            {t('AI 建议新增以下目录收纳顽固文件（点击一键创建）：')}
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            {rescueSuggestedDirs.map(dir => (
                              <Button
                                key={`${dir.parentPath || ''}::${dir.name}`}
                                variant="outline"
                                size="sm"
                                onClick={() => onApplySuggestedDir(dir)}
                                title={dir.reason}
                                className="h-6 px-2 text-[11px] gap-1 border-primary/30 text-primary hover:bg-primary/10"
                              >
                                <MaterialIcon icon="create_new_folder" className="text-xs" />
                                <span>
                                  {dir.parentPath ? `${dir.parentPath}/${dir.name}` : dir.name} (
                                  {dir.matchedFileIds.length})
                                </span>
                              </Button>
                            ))}
                          </div>
                        </div>
                      )}

                    <div
                      ref={unclassifiedScrollRef}
                      onDragOver={handleUnclassifiedDragOver}
                      onDrop={stopUnclassifiedAutoScroll}
                      className="flex-1 overflow-y-auto relative custom-scrollbar"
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
                          const isSelected = isSameOrganizeFile(file, activePreviewFile)
                          return (
                            <div
                              key={vItem.key}
                              data-index={vItem.index}
                              draggable
                              onClick={() => handleSelectPreviewFile(file)}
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
                                height: '32px',
                                transform: `translateY(${vItem.start}px)`
                              }}
                              className={cn(
                                'flex items-center px-2 text-sm text-muted-foreground hover:bg-accent/50 rounded group cursor-grab active:cursor-grabbing select-none transition-colors overflow-hidden',
                                isSelected && 'bg-accent text-accent-foreground font-medium'
                              )}
                            >
                              <FileTypeIcon
                                path={file.originalPath}
                                extension={extractFileExtension(file.originalPath || file.name)}
                                className="w-4 h-4 object-contain mr-2 shrink-0"
                                fallbackClassName="text-sm text-muted-foreground/60"
                              />
                              <span
                                className="truncate flex-1 whitespace-nowrap"
                                title={
                                  (swapFileNameDisplay
                                    ? file.name || file.smartName || ''
                                    : file.smartName || file.name) +
                                  ' · ' +
                                  t('点击预览，或拖动到左侧目录完成归类')
                                }
                              >
                                {swapFileNameDisplay
                                  ? file.name || file.smartName || ''
                                  : file.smartName || file.name}
                              </span>
                            </div>
                          )
                        })}
                      </div>
                    </div>

                    {/* 底部拖拽操作提示：告知用户可直接拖动待归类文件到左侧目录或同级文件旁边 */}
                    <div className="pt-2.5 mt-2 border-t border-border/60 flex items-center justify-between text-xs text-muted-foreground select-none shrink-0 bg-muted/20 -mx-4 -mb-4 px-4 py-2.5 rounded-b-xl">
                      <span className="flex items-center gap-1.5 text-foreground/80 font-medium">
                        <MaterialIcon
                          icon="drag_indicator"
                          className="text-base text-primary shrink-0"
                        />
                        <span>{t('提示：可直接拖动文件到左侧目录或同级文件旁边完成归类')}</span>
                      </span>
                    </div>
                  </div>
                )
              }
            ]}
          />
        ) : (
          renderClassifiedTreeWithPreview()
        )}
      </div>
    </div>
  )
}
