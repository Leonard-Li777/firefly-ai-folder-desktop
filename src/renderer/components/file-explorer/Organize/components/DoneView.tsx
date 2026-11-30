import React from 'react'
import { VirtualDirectoryNode } from '@firefly/types'
import { OrganizeMode, OrganizeOptions } from '../types'
import { SplitPane } from '../../../common/SplitPane'
import { MaterialIcon } from '../../../../lib/utils'
import { FileTypeIcon, extractFileExtension } from '../../../common/FileTypeIcon'
import i18nScope, { t } from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { Checkbox } from '../../../ui/checkbox'
import { Button } from '../../../ui/button'
import { VDirTree } from './VDirTree'
import {
  sanitizeDirectoryName,
  countRealFiles,
  recalculateNodeFileCounts,
  getAllFileKeys,
  isUnclassifiedNodeName,
  filterEmptyDirectoryNodes,
  flattenDirectoriesToRoot
} from '../utils/helpers'
import { useSettingsStore } from '../../../../stores/settings-store'
import { useOrganizeStore } from '../../../../stores/organize-store'
import { reshapeDirectoryTree } from '../utils/reshape-directory-tree'
import { SENTINEL_NAMES, logger, LogCategory } from '@firefly/shared'

const UNCLASSIFIED_NAME = SENTINEL_NAMES.UNCLASSIFIED

export function DoneView({
  tree,
  organizeMode,
  onReorganize,
  onRescue,
  isRescuing = false,
  isAutoRescuing = false,
  onAutoRescue,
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
  highFrequencyTags
}: {
  tree: VirtualDirectoryNode[]
  organizeMode: OrganizeMode
  onReorganize: () => void
  onRescue: (force?: boolean) => void
  isRescuing?: boolean
  isAutoRescuing?: boolean
  onAutoRescue?: () => void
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
}) {
  const { t, activeLanguage } = useVoerkaI18n(i18nScope)
  const [showPreviousClassified, setShowPreviousClassified] = React.useState(false)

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

  // 订阅式读取：改用 getState() 快照会导致「列表设置」改动后本视图不重渲染
  const swapFileNameDisplay =
    useSettingsStore(s => s.getConfigValue<boolean>('SWAP_FILE_NAME_DISPLAY')) ?? false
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

        const files = (node.files || []).filter(f => {
          if (toOrganizeSet.size === 0) return true
          const fid = String(
            (f as any).fileId ??
              (f as any).id ??
              (f as any).fileFingerprint ??
              (f as any).path ??
              (f as any).name
          )
          return toOrganizeSet.has(fid)
        })

        return {
          ...node,
          files,
          subdirectories: subs,
          fileCount: files.length + subs.reduce((sum, s) => sum + (s.fileCount || 0), 0)
        }
      }

      return nodes.map(processNode)
    },
    [toOrganizeSet]
  )

  const rawClassifiedTree = filterUnclassified(tree)
  const fullClassifiedTree = recalculateNodeFileCounts(rawClassifiedTree)

  const isIncremental = Boolean(organizeMode === 'incremental-organize')

  const classifiedTree = isIncremental
    ? showPreviousClassified || toOrganizeSet.size === 0
      ? fullClassifiedTree
      : recalculateNodeFileCounts(filterPendingFilesOnly(fullClassifiedTree))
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
  const currentBatchClassifiedCount = countRealFiles(
    recalculateNodeFileCounts(filterPendingFilesOnly(fullClassifiedTree))
  )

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

  // 严格二次校验：若文件在实体分类目录中已归类，100% 从未归类面板中剔除，同时全维度防重！
  const unclassifiedFiles = React.useMemo(() => {
    const seenKeys = new Set<string>()
    return rawUnclassifiedFiles.filter((f: any) => {
      if (!f) return false
      const fKeys = getAllFileKeys(f)
      if (fKeys.length === 0) return false
      if (fKeys.some(k => allClassifiedKeys.has(k))) return false

      const isSeen = fKeys.some(k => seenKeys.has(k))
      if (isSeen) return false

      fKeys.forEach(k => seenKeys.add(k))
      return true
    })
  }, [rawUnclassifiedFiles, allClassifiedKeys])

  const unmatchedCount = unclassifiedFiles.length

  const showUnclassified = unclassifiedFiles.length > 0

  // ─── 身份蓝图 Stage 4 Done 双滑块与重塑状态接入 ───────────────────────────
  const thresholdScore = useOrganizeStore(s => s.thresholdScore)
  const setThresholdScore = useOrganizeStore(s => s.setThresholdScore)
  const maxCandidatesPerFile = useOrganizeStore(s => s.maxCandidatesPerFile)
  const setMaxCandidatesPerFile = useOrganizeStore(s => s.setMaxCandidatesPerFile)
  const rawMatches = useOrganizeStore(s => s.rawMatches)
  const filesMap = useOrganizeStore(s => s.filesMap)
  const draftTree = useOrganizeStore(s => s.draftTree)
  const userPinnedFileMap = useOrganizeStore(s => s.userPinnedFileMap)
  const setFinalTree = useOrganizeStore(s => s.setFinalTree)
  const setUnmatchedCount = useOrganizeStore(s => s.setUnmatchedCount)
  const setUserPinnedFileMap = useOrganizeStore(s => s.setUserPinnedFileMap)

  // 纯前端内存重塑处理函数
  const handleReshape = React.useCallback(
    (newY: number, newN: number) => {
      if (!rawMatches || Object.keys(rawMatches).length === 0) return

      const res = reshapeDirectoryTree({
        baseTreeOutline: draftTree && draftTree.length > 0 ? draftTree : tree,
        rawMatches,
        filesMap,
        y: newY,
        n: newN,
        userPinnedFileMap
      })

      setFinalTree(res.tree)
      setUnmatchedCount(res.unclassifiedCount)

      if (currentVDir?.id && res.tree.length > 0) {
        // 单一事实源原子落库：由 syncIncrementalDirectoryTree 统一提取全量文件与空目录 .keep 占位，严格遵守 options.skipEmptyDirs
        const treeToSync = options?.skipEmptyDirs ? filterEmptyDirectoryNodes(res.tree) : res.tree
        window.electronAPI?.virtualDirectory
          .syncIncrementalDirectoryTree(currentVDir.id, treeToSync)
          .then(() => {
            window.dispatchEvent(
              new CustomEvent('vdir:updated', { detail: { vdirId: currentVDir.id } })
            )
            window.dispatchEvent(
              new CustomEvent('vdir:incremental-updated', { detail: { vdirId: currentVDir.id } })
            )
          })
          .catch(err => {
            logger.warn(LogCategory.FILE_ORGANIZATION, '滑块重塑同步树失败:', err)
          })
      }
    },
    [
      draftTree,
      tree,
      rawMatches,
      filesMap,
      userPinnedFileMap,
      setFinalTree,
      setUnmatchedCount,
      currentVDir?.id,
      options?.skipEmptyDirs
    ]
  )

  // 拦截文件微调事件，记录用户手动固定的路径映射 (Pinned 保护)
  const handleMoveNodeOrFile = React.useCallback(
    (draggedData: any, targetNodeKey: string) => {
      const fileId = draggedData?.file?.id ?? draggedData?.file?.fileId
      if (fileId != null) {
        setUserPinnedFileMap(prev => {
          const next = new Map(prev)
          next.set(fileId, [targetNodeKey])
          return next
        })
      }
      if (onMoveNodeOrFile) {
        onMoveNodeOrFile(draggedData, targetNodeKey)
      }
    },
    [onMoveNodeOrFile, setUserPinnedFileMap]
  )

  const renderRules = () => {
    // 双滑块自定义样式：appearance-none 移除原生外观后必须显式定义 thumb 与轨道，
    // 否则亮色模式下浅色面板上仅剩 bg-muted 浅轨，滑块圆点与滑轨均不可辨
    // （复用全局搜索「匹配度」滑块的成熟 thumb 方案；轨道进度填充走语义 CSS 变量以适配明暗两态）
    const sliderBaseClass =
      'w-full h-1.5 rounded-full appearance-none cursor-pointer focus:outline-none'
    const sliderThumbClass =
      '[&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:w-3.5 [&::-webkit-slider-thumb]:h-3.5 [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-white [&::-webkit-slider-thumb]:shadow-sm [&::-webkit-slider-thumb]:transition-transform [&::-webkit-slider-thumb]:hover:scale-110 [&::-moz-range-thumb]:w-3.5 [&::-moz-range-thumb]:h-3.5 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:bg-white [&::-moz-range-thumb]:shadow-sm'
    // 焦点环挂在 thumb 伪元素上：input 自身的 inline boxShadow（轨道内描边）优先级
    // 高于类级 ring，聚焦光环必须落在 thumb 载体才能真实渲染
    const thumbBorderPrimary =
      '[&::-webkit-slider-thumb]:border-2 [&::-webkit-slider-thumb]:border-primary [&::-moz-range-thumb]:border-2 [&::-moz-range-thumb]:border-primary [&:focus-visible::-webkit-slider-thumb]:ring-2 [&:focus-visible::-webkit-slider-thumb]:ring-primary/40 [&:focus-visible::-moz-range-thumb]:ring-2 [&:focus-visible::-moz-range-thumb]:ring-primary/40'
    const thumbBorderAmber =
      '[&::-webkit-slider-thumb]:border-2 [&::-webkit-slider-thumb]:border-amber-500 [&::-moz-range-thumb]:border-2 [&::-moz-range-thumb]:border-amber-500 [&:focus-visible::-webkit-slider-thumb]:ring-2 [&:focus-visible::-webkit-slider-thumb]:ring-amber-500/40 [&:focus-visible::-moz-range-thumb]:ring-2 [&:focus-visible::-moz-range-thumb]:ring-amber-500/40'
    // 轨道进度填充：已滑过段着主题色，未滑过段用 --border 语义色并附加内描边，
    // 保证亮/暗两态下滑轨边界始终可见
    const sliderTrackStyle = (pct: number, fill: string): React.CSSProperties => ({
      background: `linear-gradient(to right, ${fill} 0%, ${fill} ${pct}%, var(--border) ${pct}%, var(--border) 100%)`,
      boxShadow: 'inset 0 0 0 1px var(--border)'
    })
    const thresholdPct = (((thresholdScore ?? 0.4) - 0.05) / (0.9 - 0.05)) * 100
    const limitPct = (((maxCandidatesPerFile || 1) - 1) / (5 - 1)) * 100

    return (
      <div className="border-t border-border/80 bg-muted/5 p-4 space-y-4 shrink-0 mt-3 rounded-xl">
        {/* 双滑块控制面板：及格线阈值 y 与多目录归属上限 n；flex-wrap 使空间不足时自动换行（不依赖视口断点） */}
        <div className="flex flex-wrap gap-4 pb-3 border-b border-border/60">
          {/* 及格线阈值滑块 y */}
          <div className="space-y-1.5 flex-1 min-w-[240px]">
            <div className="flex items-center justify-between text-xs font-semibold text-foreground/90">
              <span className="flex items-center gap-1.5">
                <MaterialIcon icon="tune" className="text-sm text-primary" />
                <span>{t('及格线阈值')}</span>
              </span>
              <span className="text-xs font-bold text-primary font-mono bg-primary/10 px-2 py-0.5 rounded-full border border-primary/20">
                {Math.round((thresholdScore ?? 0.4) * 100)}%
              </span>
            </div>
            <input
              type="range"
              min={0.05}
              max={0.9}
              step={0.05}
              value={thresholdScore ?? 0.4}
              onChange={e => {
                const val = parseFloat(e.target.value)
                setThresholdScore(val)
                handleReshape(val, maxCandidatesPerFile || 1)
              }}
              className={`${sliderBaseClass} ${sliderThumbClass} ${thumbBorderPrimary}`}
              style={sliderTrackStyle(thresholdPct, 'var(--primary)')}
            />
            <p className="text-[10px] text-muted-foreground leading-tight">
              {t('低于目录准入及格线的文件将实时移入【未归类】')}
            </p>
          </div>

          {/* 多目录归属上限滑块 n */}
          <div className="space-y-1.5 flex-1 min-w-[240px]">
            <div className="flex items-center justify-between text-xs font-semibold text-foreground/90">
              <span className="flex items-center gap-1.5">
                <MaterialIcon icon="layers" className="text-sm text-amber-500" />
                <span>{t('多目录归属上限')}</span>
              </span>
              <span className="text-xs font-bold text-amber-600 dark:text-amber-400 font-mono bg-amber-500/10 px-2 py-0.5 rounded-full border border-amber-500/20">
                {maxCandidatesPerFile || 1} {t('个目录')}
              </span>
            </div>
            <input
              type="range"
              min={1}
              max={5}
              step={1}
              value={maxCandidatesPerFile || 1}
              onChange={e => {
                const val = parseInt(e.target.value, 10)
                setMaxCandidatesPerFile(val)
                handleReshape(thresholdScore ?? 0.4, val)
              }}
              className={`${sliderBaseClass} ${sliderThumbClass} ${thumbBorderAmber}`}
              style={sliderTrackStyle(limitPct, '#f59e0b')}
            />
            <p className="text-[10px] text-muted-foreground leading-tight">
              {t('同一文件语义同时契合多目录时允许展示的最大目录数量')}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-6 flex-wrap">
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

  return (
    <div className="h-full flex flex-col overflow-hidden">
      <div className="px-4 py-2 border-b bg-emerald-50/30 dark:bg-emerald-900/5 flex-shrink-0">
        <div className="flex items-center gap-4 flex-wrap">
          <div className="flex items-center gap-2 text-xs font-medium text-emerald-700 dark:text-emerald-400">
            <MaterialIcon icon="check_circle" className="text-emerald-500 text-sm" />
            <span>
              {isIncremental
                ? showPreviousClassified
                  ? t('整理完成，全量共 {count} 个文件已归类', {
                      count: totalClassifiedCount
                    })
                  : t('整理完成，新增 {current} 个，共计 {total} 个文件已归类', {
                      total: totalClassifiedCount,
                      current: currentBatchClassifiedCount
                    })
                : t('整理完成，共 {count} 个文件已归类', { count: classifiedCount })}
            </span>
            {unmatchedCount > 0 && (
              <span className="text-muted-foreground ml-2 border-l pl-2 border-muted-foreground/20">
                {t('其中 {unmatched} 个文件未归类', { unmatched: unmatchedCount })}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={onReorganize}
              className="h-8 text-xs gap-1"
            >
              <MaterialIcon icon="refresh" className="text-sm" />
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
                content: (
                  <div className="h-full flex flex-col overflow-hidden p-4">
                    <div className="flex-1 overflow-auto">
                      <VDirTree
                        nodes={renderedClassifiedTree}
                        onDeleteNode={onDeleteNode}
                        onRenameNode={onRenameNode}
                        onAddSubdir={onAddSubdir}
                        onMoveNodeOrFile={handleMoveNodeOrFile}
                        highFrequencyTags={highFrequencyTags}
                        currentVDirId={currentVDir?.id}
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

                      {/* 并列双找补按钮 */}
                      <div className="flex items-center gap-2 shrink-0">
                        <Button
                          variant="default"
                          size="sm"
                          onClick={() => onRescue(true)}
                          disabled={isRescuing || isAutoRescuing}
                          className="h-7 px-3 text-xs gap-1 font-semibold whitespace-nowrap shrink-0 shadow-sm"
                        >
                          <MaterialIcon
                            icon={isRescuing && !isAutoRescuing ? 'sync' : 'auto_fix_high'}
                            className={`text-sm ${isRescuing && !isAutoRescuing ? 'animate-spin' : ''}`}
                          />
                          <span>
                            {isRescuing && !isAutoRescuing
                              ? t('找补中...')
                              : unclassifiedFiles.length > 200
                                ? t('AI 优先找补前 200 个 (共 {count} 个)', {
                                    count: unclassifiedFiles.length
                                  })
                                : t('生成式 AI 深度找补 ({count} 个)', {
                                    count: unclassifiedFiles.length
                                  })}
                          </span>
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={onAutoRescue}
                          disabled={isRescuing || isAutoRescuing}
                          className="h-7 px-3 text-xs gap-1 font-semibold whitespace-nowrap shrink-0 border-primary/30 text-primary hover:bg-primary/5"
                        >
                          <MaterialIcon
                            icon={isAutoRescuing ? 'sync' : 'autorenew'}
                            className={`text-sm ${isAutoRescuing ? 'animate-spin' : ''}`}
                          />
                          <span>{isAutoRescuing ? t('自动找补中...') : t('自动找补')}</span>
                        </Button>
                      </div>
                    </div>

                    {/* 找补批次进度条 Banner */}
                    {(isRescuing || isAutoRescuing) && (
                      <div className="bg-primary/10 border border-primary/20 px-3 py-2 space-y-1.5 animate-in fade-in duration-200 mb-3 rounded-lg">
                        <div className="flex items-center justify-between text-xs font-semibold text-foreground">
                          <span className="flex items-center gap-1.5">
                            <MaterialIcon
                              icon="sync"
                              className="text-primary text-sm animate-spin shrink-0"
                            />
                            <span>{progressInfo?.message || t('正在执行 AI 找补归类...')}</span>
                          </span>
                          <span className="tabular-nums text-primary font-bold text-xs">
                            {t('第 {current} / {total} 批次', {
                              current: progressInfo?.current || 1,
                              total: progressInfo?.total || 1
                            })}
                          </span>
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
                      </div>
                    )}

                    <div className="flex-1 overflow-y-auto space-y-1">
                      {unclassifiedFiles.map((file, idx) => (
                        <div
                          key={`unclassified-${file.fileId || file.id || idx}`}
                          draggable
                          onDragStart={e => {
                            e.stopPropagation()
                            const data = { type: 'file', file }
                            e.dataTransfer.setData('application/json', JSON.stringify(data))
                            e.dataTransfer.effectAllowed = 'move'
                          }}
                          className="flex items-center py-1.5 px-2 text-sm text-muted-foreground hover:bg-accent/50 rounded group cursor-grab active:cursor-grabbing select-none"
                        >
                          <FileTypeIcon
                            path={file.originalPath}
                            extension={extractFileExtension(file.originalPath || file.name)}
                            className="w-4 h-4 object-contain mr-2 shrink-0"
                            fallbackClassName="text-sm text-muted-foreground/60"
                          />
                          <span
                            className="truncate flex-1"
                            title={
                              (swapFileNameDisplay
                                ? file.name || file.smartName || ''
                                : file.smartName || file.name) +
                              ' · ' +
                              t('可拖动到左侧目录或同级文件旁边完成归类')
                            }
                          >
                            {swapFileNameDisplay
                              ? file.name || file.smartName || ''
                              : file.smartName || file.name}
                          </span>
                        </div>
                      ))}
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
          <div className="h-full flex flex-col overflow-hidden p-4">
            <div className="flex-1 overflow-auto">
              <VDirTree
                nodes={renderedClassifiedTree}
                onDeleteNode={onDeleteNode}
                onRenameNode={onRenameNode}
                onAddSubdir={onAddSubdir}
                onMoveNodeOrFile={handleMoveNodeOrFile}
                highFrequencyTags={highFrequencyTags}
                currentVDirId={currentVDir?.id}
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
        )}
      </div>
    </div>
  )
}
