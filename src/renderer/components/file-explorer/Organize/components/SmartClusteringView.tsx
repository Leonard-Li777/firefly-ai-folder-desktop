import React, { useState, useEffect, useCallback, useImperativeHandle, useMemo } from 'react'
import { VirtualDirectoryNode } from '@firefly/types'
import { t } from '@app/languages'
import { toast } from '../../../common/Toast'
import { isUnclassifiedNodeName } from '../utils/helpers'
import { reconcileClusteringWithUserEdits } from '../utils/reconcile-clustering'
import { useOrganizeStore } from '../../../../stores/organize-store'
import {
  ClusteringMode,
  applyDirectoryNameLookup,
  buildPreferenceConstraints,
  collectPolishDirectorySkeleton,
  computeAdaptiveClusteringParams,
  computeQualityGuidanceHint,
  pickDefaultVirtualDirectoryName
} from './smart-clustering-view/smart-clustering-helpers'
import { useSmartClusteringTreeEdits } from './smart-clustering-view/useSmartClusteringTreeEdits'
import { SmartClusteringControlPanel } from './smart-clustering-view/SmartClusteringControlPanel'
import {
  SmartClusteringTreePanel,
  type SmartClusteringFailureReason,
  type SmartClusteringJitProgress,
  type SmartClusteringLiveProgress
} from './smart-clustering-view/SmartClusteringTreePanel'

export type { ClusteringMode }
export { computeAdaptiveClusteringParams }

/**
 * 智能聚类视图命令式句柄。
 * 「保存为虚拟目录」主操作按钮已统一迁至面包屑栏右侧，保存动作经此句柄触发，
 * 完整沿用视图内部命名规则（提示词优先、默认名兜底）与防重复保存逻辑。
 */
export interface SmartClusteringViewHandle {
  save: () => void | Promise<void>
}

export interface SmartClusteringViewProps {
  workspaceId?: number
  workspaceDirectoryPath: string
  fileIds?: number[]
  onSaveVirtualDirectory: (
    name: string,
    tree: VirtualDirectoryNode[],
    options?: { autoRouteEnabled?: boolean; intentConfig?: Record<string, unknown> | null }
  ) => Promise<void>
  /** 保存按钮可用态/保存中态变更上报，供面包屑栏右侧按钮同步禁用与「正在保存...」文案 */
  onSaveStateChange?: (state: { canSave: boolean; isSaving: boolean }) => void
  /** 当前全局选中的预览文件（与左侧待整理文件列表共享状态） */
  inspectedFile?: any | null
  /** 更新当前选中的预览文件 */
  onInspectedFileChange?: React.Dispatch<React.SetStateAction<any | null>>
  /** 兜底文件列表，用于树节点缺失物理路径时按 fileId 补全 */
  fallbackFiles?: any[]
  onBack?: () => void
}

const SmartClusteringViewInner = (
  {
    workspaceId,
    workspaceDirectoryPath,
    fileIds,
    onSaveVirtualDirectory,
    onSaveStateChange,
    inspectedFile,
    onInspectedFileChange,
    fallbackFiles
  }: SmartClusteringViewProps,
  ref: React.Ref<SmartClusteringViewHandle>
) => {
  const initialCount = fileIds?.length || 0
  const initialAdaptive =
    initialCount > 0
      ? computeAdaptiveClusteringParams(initialCount)
      : { maxDepth: 3, maxRootDirectories: 5, maxSubdirectories: 5 }

  const [prompt, setPrompt] = useState<string>('')
  const [maxDepth, setMaxDepth] = useState<number>(initialAdaptive.maxDepth)
  const [maxRootDirectories, setMaxRootDirectories] = useState<number>(
    initialAdaptive.maxRootDirectories
  )
  const [maxSubdirectories, setMaxSubdirectories] = useState<number>(
    initialAdaptive.maxSubdirectories
  )
  const [similarityThreshold, setSimilarityThreshold] = useState<number>(60)
  const [clusteringMode, setClusteringMode] = useState<ClusteringMode>('balanced')
  const hasUserModifiedSlidersRef = React.useRef<boolean>(false)

  const [tree, setTree] = useState<VirtualDirectoryNode[]>([])
  const [isGenerating, setIsGenerating] = useState<boolean>(false)
  const [clusterProgress, setClusterProgress] = useState<SmartClusteringLiveProgress | null>(null)
  const activeTaskIdRef = React.useRef<string | null>(null)
  const lastBatchSeqRef = React.useRef<number>(-1)
  const [isTreeDirty, setIsTreeDirty] = useState<boolean>(false)
  const [summary, setSummary] = useState<string>('')
  const [durationMs, setDurationMs] = useState<number>(0)
  const [errorMsg, setErrorMsg] = useState<string>('')
  const [failureReason, setFailureReason] = useState<SmartClusteringFailureReason | undefined>(
    undefined
  )
  const [resumable, setResumable] = useState<boolean>(false)
  const [jitProgress, setJitProgress] = useState<SmartClusteringJitProgress | undefined>(undefined)
  const [isSaving, setIsSaving] = useState<boolean>(false)
  const [autoRouteNewFiles, setAutoRouteNewFiles] = useState<boolean>(false)
  const [intentConfig, setIntentConfig] = useState<Record<string, unknown> | null>(null)
  const [isPolishing, setIsPolishing] = useState<boolean>(false)
  const [prePolishNames, setPrePolishNames] = useState<Map<string, string> | null>(null)
  const [isLlmReady, setIsLlmReady] = useState<boolean>(true)
  const [localPreviewFile, setLocalPreviewFile] = useState<any | null>(null)
  const isPreviewControlled = onInspectedFileChange !== undefined
  const activePreviewFile = isPreviewControlled ? (inspectedFile ?? null) : localPreviewFile

  const handleSelectPreviewFile = useCallback(
    (file: any | null) => {
      if (isPreviewControlled) {
        onInspectedFileChange?.(file)
      } else {
        setLocalPreviewFile(file)
      }
    },
    [isPreviewControlled, onInspectedFileChange]
  )

  const handleClearPreviewFile = useCallback(() => {
    handleSelectPreviewFile(null)
  }, [handleSelectPreviewFile])

  // V3 §4.2 (T5)：订阅 LLM 网关就绪态，禁用态下置灰「优化目录名」按钮
  useEffect(() => {
    const gateway = (window as any).electronAPI?.llmGateway
    if (!gateway) return
    let mounted = true
    if (typeof gateway.getSnapshot === 'function') {
      gateway
        .getSnapshot()
        .then((snap: any) => {
          if (mounted && snap && typeof snap.effectiveMode === 'string') {
            setIsLlmReady(snap.effectiveMode !== 'disabled')
          }
        })
        .catch((err: unknown) => {
          console.warn('[SmartClusteringView] 获取 LLM 网关快照失败:', err)
        })
    }
    const unsub =
      typeof gateway.onSnapshotChanged === 'function'
        ? gateway.onSnapshotChanged((snap: any) => {
            if (snap && typeof snap.effectiveMode === 'string') {
              setIsLlmReady(snap.effectiveMode !== 'disabled')
            }
          })
        : undefined
    return () => {
      mounted = false
      if (typeof unsub === 'function') unsub()
    }
  }, [])

  const isFirstMount = React.useRef(true)
  const currentRequestIdRef = React.useRef<number>(0)

  // 记录最近一次已提交并在跑或跑完的有效参数
  const lastCommittedParamsRef = React.useRef({
    prompt: '',
    maxDepth: initialAdaptive.maxDepth,
    maxRootDirectories: initialAdaptive.maxRootDirectories,
    maxSubdirectories: initialAdaptive.maxSubdirectories,
    similarityThreshold: 60,
    clusteringMode: 'balanced' as ClusteringMode
  })

  // 引用最新参数，供 executeClustering 使用
  const maxDepthRef = React.useRef(maxDepth)
  maxDepthRef.current = maxDepth
  const maxRootDirectoriesRef = React.useRef(maxRootDirectories)
  maxRootDirectoriesRef.current = maxRootDirectories
  const maxSubdirectoriesRef = React.useRef(maxSubdirectories)
  maxSubdirectoriesRef.current = maxSubdirectories
  const similarityThresholdRef = React.useRef(similarityThreshold)
  similarityThresholdRef.current = similarityThreshold
  const clusteringModeRef = React.useRef(clusteringMode)
  clusteringModeRef.current = clusteringMode

  // 始终持有最新 props 引用，确保 executeClustering 句柄永久稳定，杜绝父组件渲染导致死循环重聚类
  const paramsRef = React.useRef({ workspaceId, workspaceDirectoryPath, fileIds })
  paramsRef.current = { workspaceId, workspaceDirectoryPath, fileIds }

  const {
    userAddedDirsRef,
    userDeletedDirsRef,
    userRenamedDirsRef,
    userMovedFilesRef,
    userMovedSourceRef,
    hasEditCustomizations,
    clearEditLedger,
    handleRenameNode,
    handleDeleteNode,
    handleAddSubdir,
    handleMoveNodeOrFile,
    handleUnpinFile
  } = useSmartClusteringTreeEdits({
    tree,
    setTree,
    setIsTreeDirty,
    maxDepthRef,
    maxRootDirectoriesRef,
    maxSubdirectoriesRef,
    lastCommittedParamsRef,
    setMaxDepth,
    setMaxRootDirectories,
    setMaxSubdirectories
  })

  const clearFailureState = useCallback(() => {
    setErrorMsg('')
    setFailureReason(undefined)
    setResumable(false)
    setJitProgress(undefined)
  }, [])

  // 订阅主进程智能聚类实时阶段进度，卸载时清理并中止进行中的任务
  useEffect(() => {
    const organizeApi = window.electronAPI?.organizeRealDirectory
    const unsub =
      typeof organizeApi?.onSmartClusterProgress === 'function'
        ? organizeApi.onSmartClusterProgress(progress => {
            if (
              !progress ||
              !activeTaskIdRef.current ||
              progress.taskId !== activeTaskIdRef.current
            ) {
              return
            }
            const seq =
              typeof progress.batchSeq === 'number' && Number.isFinite(progress.batchSeq)
                ? progress.batchSeq
                : -1
            if (seq >= 0 && seq <= lastBatchSeqRef.current) {
              return
            }
            if (seq >= 0) {
              lastBatchSeqRef.current = seq
            }
            setClusterProgress({
              phase: progress.phase,
              completed: progress.completed,
              total: progress.total
            })
          })
        : undefined
    return () => {
      if (typeof unsub === 'function') unsub()
      const pendingTaskId = activeTaskIdRef.current
      if (pendingTaskId && typeof organizeApi?.cancelSmartCluster === 'function') {
        void Promise.resolve(organizeApi.cancelSmartCluster(pendingTaskId)).catch(() => {})
      }
      activeTaskIdRef.current = null
      lastBatchSeqRef.current = -1
    }
  }, [])

  const handleCancelClustering = useCallback(() => {
    const taskId = activeTaskIdRef.current
    activeTaskIdRef.current = null
    lastBatchSeqRef.current = -1
    currentRequestIdRef.current += 1
    setIsGenerating(false)
    setClusterProgress(null)
    if (
      taskId &&
      typeof window.electronAPI?.organizeRealDirectory?.cancelSmartCluster === 'function'
    ) {
      void Promise.resolve(
        window.electronAPI.organizeRealDirectory.cancelSmartCluster(taskId)
      ).catch(() => {})
    }
  }, [])

  // 执行聚类请求核心函数
  const executeClustering = useCallback(
    async (
      userPrompt: string,
      customOptions?: {
        maxDepth?: number
        maxRootDirectories?: number
        maxSubdirectories?: number
        similarityThreshold?: number
        clusteringMode?: ClusteringMode
        constraints?: {
          mustLink: Array<[string, string]>
          cannotLink: Array<[string, string]>
        }
      }
    ) => {
      const prevTaskId = activeTaskIdRef.current
      if (
        prevTaskId &&
        typeof window.electronAPI?.organizeRealDirectory?.cancelSmartCluster === 'function'
      ) {
        void Promise.resolve(
          window.electronAPI.organizeRealDirectory.cancelSmartCluster(prevTaskId)
        ).catch(() => {})
      }
      const requestId = ++currentRequestIdRef.current
      const taskId = `smart-cluster-${Date.now()}-${requestId}`
      activeTaskIdRef.current = taskId
      lastBatchSeqRef.current = -1
      setIsGenerating(true)
      setClusterProgress({
        phase: 'prepare',
        completed: 0,
        total: Array.isArray(paramsRef.current.fileIds) ? paramsRef.current.fileIds.length : 0
      })
      clearFailureState()
      try {
        const {
          workspaceId: wsId,
          workspaceDirectoryPath: wsPath,
          fileIds: fIds
        } = paramsRef.current
        const effectiveDepth = customOptions?.maxDepth ?? maxDepthRef.current
        const effectiveRoots = customOptions?.maxRootDirectories ?? maxRootDirectoriesRef.current
        const effectiveSubdirs = customOptions?.maxSubdirectories ?? maxSubdirectoriesRef.current
        const effectiveSim =
          customOptions?.similarityThreshold ?? similarityThresholdRef.current / 100
        const effectiveMode = customOptions?.clusteringMode ?? clusteringModeRef.current

        const res = await window.electronAPI.organizeRealDirectory.smartClusterHac({
          taskId,
          workspaceId: wsId,
          workspaceDirectoryPath: wsPath,
          fileIds: fIds,
          prompt: userPrompt.trim(),
          maxDepth: effectiveDepth,
          maxRootDirectories: effectiveRoots,
          maxSubdirectories: effectiveSubdirs,
          similarityThreshold: effectiveSim,
          clusteringMode: effectiveMode,
          constraints: customOptions?.constraints,
          force: useOrganizeStore.getState().bypassCapacityLimit
        })

        // 若请求已过时（用户后续输入已触发新请求），丢弃该次响应
        if (requestId !== currentRequestIdRef.current) {
          return
        }

        if (res && !res.success && res.failureReason === 'cancelled') {
          return
        }

        if (!res || !res.success) {
          const nextReason: SmartClusteringFailureReason = res?.failureReason ?? 'engine_error'
          setFailureReason(nextReason)
          setResumable(Boolean(res?.resumable))
          setJitProgress(res?.jitProgress)
          setErrorMsg(res?.summary || t('智能整理服务暂时忙碌，请稍后点击重新生成。'))
          setTree([])
          setSummary('')
          setDurationMs(0)
          setIntentConfig(null)
        } else {
          const rawDirs = res.directories || []
          const mergedTree = reconcileClusteringWithUserEdits(rawDirs, {
            addedNodes: userAddedDirsRef.current,
            deletedNodeKeys: userDeletedDirsRef.current,
            renamedNodes: userRenamedDirsRef.current,
            pinnedFiles: userMovedFilesRef.current
          })

          // 后置滑块同步：若因自定义节点或子目录提升为根导致实际数量超出滑块设定，静默向上对齐
          const businessRoots = mergedTree.filter(
            n => !(n as any).isUnclassified && !isUnclassifiedNodeName(n.name)
          ).length
          if (businessRoots > maxRootDirectoriesRef.current) {
            const clamped = Math.min(100, businessRoots)
            setMaxRootDirectories(clamped)
            maxRootDirectoriesRef.current = clamped
            lastCommittedParamsRef.current.maxRootDirectories = clamped
          }

          let maxSub = 0
          let maxD = 1
          const checkTreeBounds = (nodes: VirtualDirectoryNode[], depth = 1) => {
            if (depth > maxD) maxD = depth
            for (const n of nodes) {
              const subs = (n.subdirectories || []).filter(
                s => !(s as any).isUnclassified && !isUnclassifiedNodeName(s.name)
              )
              if (subs.length > maxSub) maxSub = subs.length
              if (subs.length > 0) checkTreeBounds(subs, depth + 1)
            }
          }
          checkTreeBounds(mergedTree, 1)

          if (maxSub > maxSubdirectoriesRef.current) {
            const clamped = Math.min(100, maxSub)
            setMaxSubdirectories(clamped)
            maxSubdirectoriesRef.current = clamped
            lastCommittedParamsRef.current.maxSubdirectories = clamped
          }
          if (maxD > maxDepthRef.current) {
            const clamped = Math.min(10, maxD)
            setMaxDepth(clamped)
            maxDepthRef.current = clamped
            lastCommittedParamsRef.current.maxDepth = clamped
          }

          clearFailureState()
          setTree(mergedTree)
          setSummary(res.summary || '')
          setDurationMs(res.durationMs || 0)
          setIntentConfig(((res as any).intentConfig as Record<string, unknown> | null) ?? null)
          setIsTreeDirty(hasEditCustomizations())
        }
      } catch (err: any) {
        if (requestId === currentRequestIdRef.current) {
          console.warn('[SmartClusteringView] 智能整理调用异常:', err)
          setFailureReason('engine_error')
          setResumable(false)
          setJitProgress(undefined)
          setErrorMsg(t('智能整理服务暂时忙碌，请稍后点击重新生成。'))
        }
      } finally {
        if (requestId === currentRequestIdRef.current) {
          activeTaskIdRef.current = null
          setIsGenerating(false)
          setClusterProgress(null)
        }
      }
    },
    [
      clearFailureState,
      hasEditCustomizations,
      userAddedDirsRef,
      userDeletedDirsRef,
      userRenamedDirsRef,
      userMovedFilesRef
    ]
  )

  // 首启自动生成基准聚类（仅按工作区维度守卫；后台分析队列逐个完成文件导致的 fileIds 增量变化不自动触发整树重聚类）
  const workspaceKey = `${workspaceId ?? ''}::${workspaceDirectoryPath ?? ''}`
  const fileIdsResetKey = Array.isArray(fileIds) ? fileIds.join(',') : ''
  const lastInitializedKeyRef = React.useRef<string | null>(null)
  const lastFileIdsResetKeyRef = React.useRef<string>(fileIdsResetKey)
  const hadFilesOnInitRef = React.useRef<boolean>(false)
  const hasFileIds = !Array.isArray(fileIds) || fileIds.length > 0

  useEffect(() => {
    if (lastFileIdsResetKeyRef.current !== fileIdsResetKey) {
      lastFileIdsResetKeyRef.current = fileIdsResetKey
      clearFailureState()
    }
  }, [fileIdsResetKey, clearFailureState])

  useEffect(() => {
    const isWorkspaceChanged = lastInitializedKeyRef.current !== workspaceKey
    const isFirstFilesArrival = !isWorkspaceChanged && !hadFilesOnInitRef.current && hasFileIds

    if (isWorkspaceChanged || isFirstFilesArrival) {
      clearFailureState()
      lastInitializedKeyRef.current = workspaceKey
      hadFilesOnInitRef.current = hasFileIds
      const initCount = paramsRef.current.fileIds?.length || 0
      const adaptive =
        !hasUserModifiedSlidersRef.current && initCount > 0
          ? computeAdaptiveClusteringParams(initCount)
          : {
              maxDepth: maxDepthRef.current,
              maxRootDirectories: maxRootDirectoriesRef.current,
              maxSubdirectories: maxSubdirectoriesRef.current
            }

      if (!hasUserModifiedSlidersRef.current && initCount > 0) {
        setMaxDepth(adaptive.maxDepth)
        setMaxRootDirectories(adaptive.maxRootDirectories)
        setMaxSubdirectories(adaptive.maxSubdirectories)
      }

      lastCommittedParamsRef.current = {
        prompt: '',
        maxDepth: adaptive.maxDepth,
        maxRootDirectories: adaptive.maxRootDirectories,
        maxSubdirectories: adaptive.maxSubdirectories,
        similarityThreshold: 60,
        clusteringMode: 'balanced'
      }
      executeClustering('', {
        maxDepth: adaptive.maxDepth,
        maxRootDirectories: adaptive.maxRootDirectories,
        maxSubdirectories: adaptive.maxSubdirectories,
        similarityThreshold: 0.6,
        clusteringMode: 'balanced'
      })
    }
  }, [workspaceKey, hasFileIds, executeClustering, clearFailureState])

  // 聚类参数防抖联动 (400ms)（全自动静默融合模式：无需拦截 isTreeDirty）
  useEffect(() => {
    if (isFirstMount.current) {
      isFirstMount.current = false
      return
    }
    const timer = setTimeout(() => {
      const last = lastCommittedParamsRef.current
      if (
        prompt.trim() !== last.prompt ||
        maxDepth !== last.maxDepth ||
        maxRootDirectories !== last.maxRootDirectories ||
        maxSubdirectories !== last.maxSubdirectories ||
        similarityThreshold !== last.similarityThreshold ||
        clusteringMode !== last.clusteringMode
      ) {
        lastCommittedParamsRef.current = {
          prompt: prompt.trim(),
          maxDepth,
          maxRootDirectories,
          maxSubdirectories,
          similarityThreshold,
          clusteringMode
        }
        executeClustering(prompt, {
          maxDepth,
          maxRootDirectories,
          maxSubdirectories,
          similarityThreshold: similarityThreshold / 100,
          clusteringMode
        })
      }
    }, 400)
    return () => clearTimeout(timer)
  }, [
    prompt,
    maxDepth,
    maxRootDirectories,
    maxSubdirectories,
    similarityThreshold,
    clusteringMode,
    executeClustering
  ])

  const handleRequestClustering = (targetPrompt: string) => {
    setPrompt(targetPrompt)
    lastCommittedParamsRef.current.prompt = targetPrompt.trim()
    executeClustering(targetPrompt)
  }

  const handleSliderChange = (setter: (val: number) => void, val: number) => {
    hasUserModifiedSlidersRef.current = true
    setter(val)
  }

  const handleModeChange = (mode: ClusteringMode) => {
    if (mode === clusteringMode) return
    setClusteringMode(mode)
    lastCommittedParamsRef.current.clusteringMode = mode
    executeClustering(prompt, { clusteringMode: mode })
  }

  const handleClearCustomizations = useCallback(() => {
    clearEditLedger()
    executeClustering(prompt)
    toast.info(t('已清空手动微调'))
  }, [clearEditLedger, executeClustering, prompt])

  // V3 §4.2：一键 AI 润色目录名（纯重命名，跳过用户手动重命名目录与未归类，支持一键撤销）
  const handlePolishDirectoryNames = useCallback(async () => {
    if (isPolishing || isGenerating || tree.length === 0) return
    const api = (window as any).electronAPI?.organizeRealDirectory
    if (!api?.polishClusterNames) return

    const { skeleton, originalNames } = collectPolishDirectorySkeleton(tree)
    const excludedDirIds = Array.from(userRenamedDirsRef.current.keys())
    setIsPolishing(true)
    try {
      const res = await api.polishClusterNames({
        directories: skeleton,
        prompt: prompt.trim() || undefined,
        excludedDirIds
      })
      if (!res?.success) {
        toast.error(res?.error || t('目录名优化失败，已保留原目录名'))
        return
      }
      const renames: Record<string, string> = res.renames || {}
      const renameCount = Object.keys(renames).length
      if (renameCount === 0) {
        toast.info(t('当前目录名称已足够清晰，无需调整'))
        return
      }

      setPrePolishNames(originalNames)
      setTree(prev => applyDirectoryNameLookup(prev, key => renames[key]))
      toast.success(t('已优化 {count} 个目录名称', { count: renameCount }))
    } catch (err: any) {
      toast.error(err?.message || t('目录名优化失败，已保留原目录名'))
    } finally {
      setIsPolishing(false)
    }
  }, [isPolishing, isGenerating, tree, prompt, userRenamedDirsRef])

  const handleUndoPolish = useCallback(() => {
    if (!prePolishNames) return
    setTree(prev => applyDirectoryNameLookup(prev, key => prePolishNames.get(key)))
    setPrePolishNames(null)
    toast.success(t('已还原优化前的目录名称'))
  }, [prePolishNames])

  // 保存为虚拟目录
  const handleSave = async () => {
    if (tree.length === 0 || isSaving) return
    setIsSaving(true)
    try {
      const vdirName = pickDefaultVirtualDirectoryName(prompt, tree)
      await onSaveVirtualDirectory(vdirName, tree, {
        autoRouteEnabled: autoRouteNewFiles,
        intentConfig
      })
    } finally {
      setIsSaving(false)
    }
  }

  // 暴露保存动作给面包屑栏右侧按钮（命令式触发，逻辑仍收敛在本视图内）
  useImperativeHandle(ref, () => ({ save: handleSave }), [handleSave])

  // 保存按钮可用态/保存中态上报，驱动面包屑栏按钮的禁用与「正在保存...」文案
  const lastReportedStateRef = React.useRef<{ canSave: boolean; isSaving: boolean }>({
    canSave: false,
    isSaving: false
  })
  useEffect(() => {
    const nextCanSave = tree.length > 0 && !isGenerating && !isSaving
    if (
      lastReportedStateRef.current.canSave !== nextCanSave ||
      lastReportedStateRef.current.isSaving !== isSaving
    ) {
      lastReportedStateRef.current = { canSave: nextCanSave, isSaving }
      onSaveStateChange?.({ canSave: nextCanSave, isSaving })
    }
  }, [tree.length, isGenerating, isSaving, onSaveStateChange])

  // V3 §5.2：按用户拖拽偏好回传半监督约束重排
  const handleReclusterWithPreferences = useCallback(() => {
    const constraints = buildPreferenceConstraints(
      tree,
      userMovedFilesRef.current,
      userMovedSourceRef.current
    )
    if (constraints.mustLink.length > 0 || constraints.cannotLink.length > 0) {
      executeClustering(prompt, { constraints })
    }
  }, [executeClustering, prompt, tree, userMovedFilesRef, userMovedSourceRef])

  const qualityGuidanceHint = useMemo(() => computeQualityGuidanceHint(tree), [tree])

  return (
    <div className="flex-1 flex flex-col md:flex-row h-full w-full overflow-hidden bg-background">
      <SmartClusteringControlPanel
        prompt={prompt}
        onPromptChange={setPrompt}
        onRequestClustering={handleRequestClustering}
        isGenerating={isGenerating}
        clusteringMode={clusteringMode}
        onModeChange={handleModeChange}
        similarityThreshold={similarityThreshold}
        onSimilarityChange={value => handleSliderChange(setSimilarityThreshold, value)}
        maxDepth={maxDepth}
        onMaxDepthChange={value => handleSliderChange(setMaxDepth, value)}
        maxRootDirectories={maxRootDirectories}
        onMaxRootDirectoriesChange={value => handleSliderChange(setMaxRootDirectories, value)}
        maxSubdirectories={maxSubdirectories}
        onMaxSubdirectoriesChange={value => handleSliderChange(setMaxSubdirectories, value)}
        autoRouteNewFiles={autoRouteNewFiles}
        onAutoRouteNewFilesChange={setAutoRouteNewFiles}
        isTreeDirty={isTreeDirty}
        onClearCustomizations={handleClearCustomizations}
      />
      <SmartClusteringTreePanel
        tree={tree}
        summary={summary}
        durationMs={durationMs}
        isGenerating={isGenerating}
        clusterProgress={clusterProgress}
        onCancelClustering={handleCancelClustering}
        isPolishing={isPolishing}
        isLlmReady={isLlmReady}
        hasPinnedFiles={userMovedFilesRef.current.size > 0}
        canUndoPolish={Boolean(prePolishNames)}
        errorMsg={errorMsg}
        failureReason={failureReason}
        resumable={resumable}
        jitProgress={jitProgress}
        qualityGuidanceHint={qualityGuidanceHint}
        previewFile={activePreviewFile}
        fallbackFiles={fallbackFiles}
        onSelectPreviewFile={handleSelectPreviewFile}
        onClearPreviewFile={handleClearPreviewFile}
        onReclusterWithPreferences={handleReclusterWithPreferences}
        onUndoPolish={handleUndoPolish}
        onPolishDirectoryNames={handlePolishDirectoryNames}
        onRetryClustering={() => executeClustering(prompt)}
        onRenameNode={handleRenameNode}
        onDeleteNode={handleDeleteNode}
        onAddSubdir={handleAddSubdir}
        onMoveNodeOrFile={handleMoveNodeOrFile}
        onUnpinFile={handleUnpinFile}
      />
    </div>
  )
}

/**
 * 智能聚类视图。保存主操作按钮由面包屑栏右侧统一承载，
 * 故以 forwardRef 暴露 save 句柄并上报按钮可用态。
 */
export const SmartClusteringView = React.forwardRef<
  SmartClusteringViewHandle,
  SmartClusteringViewProps
>(SmartClusteringViewInner)
