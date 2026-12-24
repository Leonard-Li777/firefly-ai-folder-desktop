import { useCallback, useRef, useState } from 'react'
import {
  SettingsCategory,
  type RescueAssignmentDelta,
  type RescueFileCandidateHint,
  type RescueSuggestedDirectory,
  type VirtualDirectory
} from '@firefly/types'
import { LogCategory, logger } from '@firefly/shared'
import i18nScope from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { toast } from '../../../../common/Toast'
import { useAnalyzedDirectoryStore } from '../../../../../stores/analyzed-directory-store'
import { useOrganizeStore } from '../../../../../stores/organize-store'
import { useConfigValue, useSettingsStore } from '../../../../../stores/settings-store'
import { useEngineStore } from '../../../../../stores/engine-store'
import {
  convertTreeForBackend,
  countUnclassified,
  filterEmptyDirectoryNodes,
  mergeRescueResult,
  sanitizeTree
} from '../../utils/helpers'
import {
  applyRescueDelta,
  extractCleanUnclassifiedFiles,
  getDirectoryStructureFingerprint,
  mergeNewDirOutlinesToDraft,
  normalizeAndValidateDirPath,
  RESCUE_MAX_BUSINESS_DIRS,
  RESCUE_MAX_DIR_DEPTH
} from '../../utils/rescue-helpers'

interface UseOrganizeRescueParams {
  currentVDir: VirtualDirectory | null
  incrementalVdId: number | null
}

interface SingleRescueOutcome {
  rescuedCount: number
  remainingCount: number
  eligibleRemainingCount: number
  attemptsIncrementedCount: number
  aborted: boolean
  failed: boolean
  systemFailed: boolean
}

interface ExecuteRescueRoundOptions {
  mode: 'manual-single' | 'auto-loop'
  roundIndex?: number
  force?: boolean
}

const SINGLE_MODE_CAP = 200
const CLUSTER_MODE_THRESHOLD = 30
const CLUSTER_MODE_CAP = 1000
/** 自动找补单文件最大连续尝试轮次：超过 3 轮仍无法归类则排除并保留在「未归类」中，杜绝死循环 */
const MAX_AUTO_RESCUE_FILE_ATTEMPTS = 3
/** 自动找补连续请求错误或严格零进展（既无新增归类成功且 attemptsMap 无递增）熔断阈值 */
const MAX_CONSECUTIVE_ZERO_PROGRESS_OR_ERROR_ROUNDS = 3
/** 自动找补重试池（retryPool）降维精排批次大小 */
const AUTO_RESCUE_ESCALATED_BATCH_SIZE = 2
/** 自动拉起萤核AI引擎时的持久化 loading toast ID，启动完成或失败时统一关闭 */
const ENGINE_STARTING_TOAST_ID = 'rescue-engine-starting'

/**
 * 找补（Rescue）域：
 * - 单事实源落库（syncIncrementalDirectoryTree + skipEmptyDirs，禁裸调 replaceFiles）；
 * - Delta-First 并发安全合入 + 三层滑块保护（rescuePinnedFileMap）；
 * - 互斥锁 + getState() 防陈旧闭包显式自动找补循环 + AbortSignal 实时中断；
 * - 顽固文件冷却池 + rawMatches 高潜排序 + Top-5 候选重排 + 微簇上限 1,000；
 * - 一键撤销本次找补 + 建议新目录胶囊 + 特征缺失体检。
 */
export function useOrganizeRescue({ currentVDir, incrementalVdId }: UseOrganizeRescueParams) {
  const { t } = useVoerkaI18n(i18nScope)

  const currentWorkspaceDirectory = useAnalyzedDirectoryStore(
    (s: any) => s.currentWorkspaceDirectory
  )
  // R-20 双层 getter 硬规则：找补批次大小经 useConfigValue 取活值
  const queueBatchSize = useConfigValue<number>('QUEUE_BATCH_SIZE') ?? 50

  const [isAutoRescuing, setIsAutoRescuing] = useState(false)
  const [isRescuing, setIsRescuing] = useState(false)

  const isRescuingRef = useRef(false)
  const abortAutoRescueRef = useRef(false)
  /** 自动找补每文件失败计数（fileId -> 连续未能归类轮次，达到 3 轮即排除保留在未归类） */
  const autoRescueAttemptCountsRef = useRef<Map<string, number>>(new Map())
  const cooldownVersionKeyRef = useRef<string>('')

  const syncTreeToDb = useCallback(
    async (vdirId: number, tree: any[], skipEmptyDirs: boolean) => {
      if (!vdirId) return
      // 找补落库前取消挂起的滑块防抖写盘，避免旧树在 300ms 后覆盖找补结果
      useOrganizeStore.getState().cancelPendingReshapeSync()
      const treeToSync = skipEmptyDirs ? filterEmptyDirectoryNodes(tree) : tree
      try {
        await window.electronAPI!.virtualDirectory.syncIncrementalDirectoryTree(vdirId, treeToSync)
        window.dispatchEvent(new CustomEvent('vdir:updated', { detail: { vdirId } }))
        window.dispatchEvent(new CustomEvent('vdir:incremental-updated', { detail: { vdirId } }))
      } catch (e) {
        logger.warn(LogCategory.FILE_ORGANIZATION, '同步增量找补数据库失败:', e)
        toast.warning(t('目录已更新，但自动保存失败，请点击保存重试'))
      }
    },
    [t]
  )

  // ─── 单轮找补执行引擎（manual-single 全量单轮；auto-loop 支持 3 轮计数 + 区分 NONE 拒答 + 逐轮降维） ──
  const executeRescueRound = useCallback(
    async ({
      mode,
      roundIndex = 1,
      force = false
    }: ExecuteRescueRoundOptions): Promise<SingleRescueOutcome> => {
      if (isRescuingRef.current) {
        return {
          rescuedCount: 0,
          remainingCount: 0,
          eligibleRemainingCount: 0,
          attemptsIncrementedCount: 0,
          aborted: false,
          failed: false,
          systemFailed: false
        }
      }

      const store = useOrganizeStore.getState()
      const targetVDirId = currentVDir?.id || incrementalVdId || 0
      const latestFinalTree = store.finalTree
      const latestDraftTree = store.draftTree
      const latestOptions = store.options
      const latestMode = store.organizeMode
      const latestDraft = store.draft
      const latestRawMatches = store.rawMatches || {}

      const allUnclassified = extractCleanUnclassifiedFiles(latestFinalTree)
      if (allUnclassified.length === 0) {
        store.setStage('done')
        return {
          rescuedCount: 0,
          remainingCount: 0,
          eligibleRemainingCount: 0,
          attemptsIncrementedCount: 0,
          aborted: false,
          failed: false,
          systemFailed: false
        }
      }

      // 本地引擎未就绪时，不直接拦截，交由主进程自动拉起萤核AI引擎并启动服务，同时展示温和启动提示
      const aiServiceMode =
        useSettingsStore.getState().getConfigValue?.<string>('AI_SERVICE_MODE') ?? 'local'
      const engineSnap = useEngineStore.getState().snapshot
      const currentLoadedModel = String(
        engineSnap?.raw?.current_model || engineSnap?.raw?.model || engineSnap?.model || ''
      ).toLowerCase()
      const isCurrentlyEmbeddingModel =
        currentLoadedModel.includes('wemm') || currentLoadedModel.includes('embedding')
      const needsLocalEngineAutoStart =
        aiServiceMode === 'local' &&
        engineSnap !== null &&
        !(
          engineSnap.connected &&
          engineSnap.setupState === 'ready' &&
          (engineSnap.raw?.status === 'ready' || engineSnap.raw?.status === 'processing') &&
          !isCurrentlyEmbeddingModel
        )

      // 冷却池版本键：树结构或 allowCreateNew 变更时自动清空自动找补失败计数
      const fingerprint = getDirectoryStructureFingerprint(latestFinalTree, {
        excludeUnclassified: true
      })
      const versionKey = `${fingerprint}::${Boolean(latestOptions.allowCreateNew)}`
      if (cooldownVersionKeyRef.current !== versionKey) {
        cooldownVersionKeyRef.current = versionKey
        autoRescueAttemptCountsRef.current.clear()
      }

      if (force) {
        store.setHasRescueFailed(false)
      }

      // 区分两种入口：
      // - manual-single（高级 AI 引擎找补）：对全部当前未归类文件执行 1 轮，不跳过历史失败文件；
      // - auto-loop（自动找补）：每轮从当前未归类集实时派生 firstPassPool（attempts===0）与 retryPool（0 < attempts < 3）。
      // @pitfall 禁止按全局 `roundIndex >= 2` 提前降维关闭微簇：当未归类文件 > 1,000 时，第 2 轮起仍有大量首轮未尝文件，
      //   若按全局轮次降维会导致吞吐从 1,000/轮 断崖跌至 200/轮（且 batchSize<=2）；必须优先消费 firstPassPool（>30 全程微簇 1,000/轮），
      //   待首轮池清空后再进入 retryPool 降维单文件精排。
      let isRetryPoolRound = false
      let eligibleFiles: any[]
      if (mode === 'manual-single') {
        eligibleFiles = allUnclassified
      } else {
        const firstPassPool: any[] = []
        const retryPool: any[] = []
        for (const f of allUnclassified) {
          const attempts = autoRescueAttemptCountsRef.current.get(String(f.fileId ?? f.id)) || 0
          if (attempts === 0) {
            firstPassPool.push(f)
          } else if (attempts < MAX_AUTO_RESCUE_FILE_ATTEMPTS) {
            retryPool.push(f)
          }
        }
        if (firstPassPool.length > 0) {
          eligibleFiles = firstPassPool
          isRetryPoolRound = false
        } else {
          eligibleFiles = retryPool
          isRetryPoolRound = true
        }
      }

      if (eligibleFiles.length === 0) {
        store.setHasRescueFailed(true)
        return {
          rescuedCount: 0,
          remainingCount: allUnclassified.length,
          eligibleRemainingCount: 0,
          attemptsIncrementedCount: 0,
          aborted: false,
          failed: true,
          systemFailed: false
        }
      }

      // 若存在 rawMatches，按最高余弦得分降序排列（真正高潜优先）
      const hasRawMatches = Object.keys(latestRawMatches).length > 0
      if (hasRawMatches) {
        eligibleFiles = eligibleFiles.slice().sort((a, b) => {
          const aid = String(a.fileId ?? a.id)
          const bid = String(b.fileId ?? b.id)
          const sa = latestRawMatches[aid]?.[0]?.score ?? 0
          const sb = latestRawMatches[bid]?.[0]?.score ?? 0
          return sb - sa
        })
      }

      // 分池降维（Plan B）：仅在消耗 retryPool 时关闭微簇、强制单文件精排并收紧批大小至 <= 2；
      // 消耗 firstPassPool 期间 > 30 始终维持微簇 1,000/轮高吞吐。
      const isEscalatedAutoRound = mode === 'auto-loop' && isRetryPoolRound
      const enableClusterRescue =
        !isEscalatedAutoRound && eligibleFiles.length > CLUSTER_MODE_THRESHOLD
      const effectiveBatchSize = isEscalatedAutoRound
        ? Math.min(queueBatchSize, AUTO_RESCUE_ESCALATED_BATCH_SIZE)
        : queueBatchSize
      const cap = enableClusterRescue ? CLUSTER_MODE_CAP : SINGLE_MODE_CAP
      const filesToRescue = eligibleFiles.slice(0, cap)
      if (eligibleFiles.length > cap) {
        toast.info(
          t('未归类文件较多（{total} 个），AI 将优先靶向找补前 {limit} 个高潜文件', {
            total: eligibleFiles.length,
            limit: cap
          })
        )
      }

      const normalizedFiles = filesToRescue
        .map(f => ({
          id: Number(f.fileId ?? f.id),
          name: String(f.smartName || f.name || '')
        }))
        .filter(f => Number.isFinite(f.id) && f.id > 0 && f.name.length > 0)

      if (normalizedFiles.length === 0) {
        return {
          rescuedCount: 0,
          remainingCount: allUnclassified.length,
          eligibleRemainingCount: 0,
          attemptsIncrementedCount: 0,
          aborted: false,
          failed: false,
          systemFailed: false
        }
      }

      // 组装 Top-5 候选路径提示
      const rescueCandidateHints: Record<string, RescueFileCandidateHint> = {}
      if (hasRawMatches) {
        for (const nf of normalizedFiles) {
          const fid = String(nf.id)
          const matches = latestRawMatches[fid] || latestRawMatches[nf.id]
          if (Array.isArray(matches) && matches.length > 0) {
            rescueCandidateHints[fid] = {
              fileId: fid,
              topCandidates: matches.slice(0, 5).map(m => ({ path: m.path, score: m.score }))
            }
          }
        }
      }

      // 记录本轮找补前撤销快照（含 draftTree）
      const undoSnapshot = {
        finalTree: JSON.parse(JSON.stringify(latestFinalTree)),
        draftTree: JSON.parse(JSON.stringify(latestDraftTree)),
        rescuePinnedFileMap: new Map(store.rescuePinnedFileMap),
        rescueReasonMap: { ...store.rescueReasonMap }
      }

      isRescuingRef.current = true
      setIsRescuing(true)

      const roundAppliedFiles = new Map<string, string>()
      const roundCreatedDirs = new Set<string>()
      const roundReasons: Record<string, string> = {}
      const streamProcessedIds = new Set<string>()

      const applyBatchDeltas = (deltas: RescueAssignmentDelta[], isFinalReplay = false) => {
        if (!Array.isArray(deltas) || deltas.length === 0) return
        // 终态回放时跳过已在流式批次中处理过的文件，防止找补期间被用户删目录退回未归类的文件被强行重迁
        const effectiveDeltas = isFinalReplay
          ? deltas.filter(d => !streamProcessedIds.has(String(d.fileId)))
          : deltas
        if (effectiveDeltas.length === 0) return

        const currentStore = useOrganizeStore.getState()
        const {
          tree: nextTree,
          appliedFileMap,
          createdDirPaths
        } = applyRescueDelta(currentStore.finalTree, effectiveDeltas, {
          maxDirs: RESCUE_MAX_BUSINESS_DIRS,
          maxDepth: RESCUE_MAX_DIR_DEPTH
        })
        if (appliedFileMap.size > 0) {
          currentStore.setFinalTree(nextTree)
          currentStore.setUnmatchedCount(countUnclassified(nextTree))
          const batchReasons: Record<string, string> = {}
          for (const [fid, dirPath] of appliedFileMap.entries()) {
            roundAppliedFiles.set(fid, dirPath)
            streamProcessedIds.add(fid)
          }
          for (const dp of createdDirPaths) {
            roundCreatedDirs.add(dp)
          }
          for (const d of effectiveDeltas) {
            const fid = String(d.fileId)
            const trimmedReason = typeof d.reason === 'string' ? d.reason.trim() : ''
            if (appliedFileMap.has(fid) && trimmedReason) {
              roundReasons[fid] = trimmedReason
              batchReasons[fid] = trimmedReason
            }
          }
          // 实时写入保护层，确保分批流式渲染期间即可展示「AI 找补」徽标（即使模型返回空 reason）
          currentStore.setRescuePinnedFileMap(prev => {
            const next = new Map(prev)
            for (const [fid, dirPath] of appliedFileMap.entries()) {
              next.set(fid, [dirPath])
            }
            return next
          })
          if (Object.keys(batchReasons).length > 0) {
            currentStore.setRescueReasonMap(prev => ({ ...prev, ...batchReasons }))
          }
        }
      }

      let engineStartingToastShown = false
      const showEngineStartingToast = () => {
        if (engineStartingToastShown) return
        engineStartingToastShown = true
        toast.loading?.(t('正在启动：萤核AI引擎'), 0, ENGINE_STARTING_TOAST_ID)
      }
      const dismissEngineStartingToast = () => {
        if (!engineStartingToastShown) return
        engineStartingToastShown = false
        toast.dismiss?.(ENGINE_STARTING_TOAST_ID)
      }

      if (needsLocalEngineAutoStart) {
        showEngineStartingToast()
      }

      const unsubProgress = window.electronAPI!.virtualDirectory.onReorganizeProgress(
        (progress: any) => {
          if (progress?.phase === 'engine_starting') {
            showEngineStartingToast()
          } else {
            dismissEngineStartingToast()
          }
          useOrganizeStore.getState().setProgressInfo({
            current: progress.currentStep || 0,
            total: progress.totalSteps || 1,
            message: progress.message || ''
          })

          // Delta-First 优先：按增量指令合入最新 finalTree，保护用户并发手动编辑
          if (Array.isArray(progress?.rescueDelta) && progress.rescueDelta.length > 0) {
            applyBatchDeltas(progress.rescueDelta)
          } else if (progress?.currentTreePreview) {
            // 兼容旧版整树预览回调
            const currentStore = useOrganizeStore.getState()
            const mergedPreview = mergeRescueResult(
              currentStore.finalTree,
              sanitizeTree(progress.currentTreePreview)
            )
            currentStore.setFinalTree(mergedPreview)
            currentStore.setUnmatchedCount(countUnclassified(mergedPreview))
          }
        }
      )

      // 辅助检查最新树中是否仍存在指定路径（防止找补期间用户已删除的目录在收尾时复活）
      const collectLiveTreePaths = (nodes: any[], parent = ''): Set<string> => {
        const set = new Set<string>()
        const walk = (list: any[], p: string) => {
          for (const n of list || []) {
            if (!n || !n.name) continue
            const cur = p ? `${p}/${n.name}` : n.name
            set.add(cur.toLowerCase())
            if (Array.isArray(n.subdirectories) && n.subdirectories.length > 0) {
              walk(n.subdirectories, cur)
            }
          }
        }
        walk(nodes, parent)
        return set
      }

      // 统一将本轮已应用到内存树的找补批次写入保护层并单事实源落库（含中途停止/失败场景，防重入）
      let roundCommitted = false
      const commitAppliedRound = async () => {
        if (roundCommitted || roundAppliedFiles.size === 0) return
        roundCommitted = true
        const s = useOrganizeStore.getState()
        const liveTreePaths = collectLiveTreePaths(s.finalTree)
        s.setLastRescueUndoSnapshot(undoSnapshot)
        // 仅补写尚未写入保护层（如旧版 result.tree 回落）且未被用户手动接管、且目标目录仍在最新树中的条目，
        // 绝不覆写找补期间用户并发重命名/拖拽/删目录的最新状态
        s.setRescuePinnedFileMap(prev => {
          const next = new Map(prev)
          for (const [fid, dirPath] of roundAppliedFiles.entries()) {
            if (streamProcessedIds.has(fid)) continue
            if (s.userPinnedFileMap.has(fid)) continue
            if (!liveTreePaths.has(dirPath.toLowerCase())) continue
            if (!next.has(fid)) {
              next.set(fid, [dirPath])
            }
          }
          return next
        })
        if (Object.keys(roundReasons).length > 0) {
          s.setRescueReasonMap(prev => {
            const next = { ...prev }
            for (const [fid, reason] of Object.entries(roundReasons)) {
              if (s.userPinnedFileMap.has(fid)) continue
              if (s.rescuePinnedFileMap.has(fid) || !streamProcessedIds.has(fid)) {
                next[fid] = reason
              }
            }
            return next
          })
        }
        const liveCreatedDirs = Array.from(roundCreatedDirs).filter(dp =>
          liveTreePaths.has(dp.toLowerCase())
        )
        if (liveCreatedDirs.length > 0) {
          s.setDraftTree(prev => mergeNewDirOutlinesToDraft(prev, liveCreatedDirs))
        }
        await syncTreeToDb(
          targetVDirId,
          useOrganizeStore.getState().finalTree,
          Boolean(s.options.skipEmptyDirs)
        )
      }

      try {
        const activeTagsTree = latestFinalTree.length > 0 ? latestFinalTree : latestDraftTree
        const result = await window.electronAPI!.virtualDirectory.reorganize(targetVDirId, {
          workspaceDirectoryPath: currentWorkspaceDirectory?.path,
          mode: latestMode || 'fine-organize',
          selectedTagsTree: convertTreeForBackend(activeTagsTree),
          files: normalizedFiles,
          userInstruction: latestDraft?.strategy,
          allowCreateNew: latestOptions.allowCreateNew,
          batchSize: effectiveBatchSize,
          isRescue: true,
          enableClusterRescue,
          rescueCandidateHints:
            Object.keys(rescueCandidateHints).length > 0 ? rescueCandidateHints : undefined
        })

        unsubProgress()
        dismissEngineStartingToast()

        if (result?.success === false) {
          if (result.status === 'GENERATIVE_ENGINE_UNAVAILABLE') {
            const reasonCode = (result as any).reasonCode as string | undefined
            const openSettingsAction = () => {
              useSettingsStore.getState().openSettings(SettingsCategory.AI_ENGINE_CONFIG)
            }
            const openEngineUiAction = (panel?: 'error' | 'models' | 'default') => {
              void window.electronAPI?.engineBridge
                ?.openUI?.(panel ? { panel } : undefined)
                ?.catch(err => {
                  logger.warn(LogCategory.FILE_ORGANIZATION, '打开萤核AI引擎界面失败:', err)
                })
            }

            if (reasonCode === 'no_model_installed') {
              toast.warning(
                t('萤核AI引擎暂未安装语言模型，请先下载模型，或在设置中切换为云端智能'),
                8000,
                'rescue-engine-unavailable',
                {
                  label: t('打开萤核AI引擎'),
                  onClick: () => openEngineUiAction('models'),
                  secondaryLabel: t('前往设置'),
                  onSecondaryClick: openSettingsAction
                }
              )
            } else if (reasonCode === 'no_engine_installed') {
              toast.warning(
                t('萤核AI引擎缺少运行组件，请打开引擎完成安装，或在设置中切换为云端智能'),
                8000,
                'rescue-engine-unavailable',
                {
                  label: t('打开萤核AI引擎'),
                  onClick: () => openEngineUiAction('default'),
                  secondaryLabel: t('前往设置'),
                  onSecondaryClick: openSettingsAction
                }
              )
            } else if (reasonCode === 'caller_timeout' || reasonCode === 'timeout') {
              toast.warning(
                t('萤核AI引擎启动超时，请手动启动引擎后重试，或在设置中切换为云端智能'),
                8000,
                'rescue-engine-unavailable',
                {
                  label: t('打开萤核AI引擎'),
                  onClick: () => openEngineUiAction('default'),
                  secondaryLabel: t('前往设置'),
                  onSecondaryClick: openSettingsAction
                }
              )
            } else {
              toast.warning(
                t('萤核AI引擎启动失败，请手动启动或检查引擎状态，也可在设置中切换为云端智能'),
                8000,
                'rescue-engine-unavailable',
                {
                  label: t('前往设置'),
                  onClick: openSettingsAction,
                  ...(reasonCode !== 'host_start_failed'
                    ? {
                        secondaryLabel: t('打开萤核AI引擎'),
                        onSecondaryClick: () => openEngineUiAction('error')
                      }
                    : {})
                }
              )
            }
            return {
              rescuedCount: 0,
              remainingCount: allUnclassified.length,
              eligibleRemainingCount: allUnclassified.length,
              attemptsIncrementedCount: 0,
              aborted: true,
              failed: false,
              systemFailed: false
            }
          }
          if (
            result.status === 'GENERATIVE_DISABLED' ||
            result.status === 'GENERATIVE_CPU_UNSUPPORTED'
          ) {
            // 不弹红错、不置 hasRescueFailed，静态大白话引导
            toast.info(
              result.status === 'GENERATIVE_CPU_UNSUPPORTED'
                ? t(
                    '当前为轻量快速模式，暂不支持深度找补，请在设置中切换为标准智能模式或云端智能后重试'
                  )
                : t('请先在设置中开启智能整理服务，再使用深度找补功能')
            )
            return {
              rescuedCount: 0,
              remainingCount: allUnclassified.length,
              eligibleRemainingCount: allUnclassified.length,
              attemptsIncrementedCount: 0,
              aborted: true,
              failed: false,
              systemFailed: false
            }
          }
          await commitAppliedRound()
          if (result.status === 'ABORTED' || abortAutoRescueRef.current) {
            if (roundAppliedFiles.size > 0) {
              toast.info(
                t('已停止找补，已保留前序归类的 {count} 个文件', {
                  count: roundAppliedFiles.size
                })
              )
            }
            const remLen = extractCleanUnclassifiedFiles(
              useOrganizeStore.getState().finalTree
            ).length
            return {
              rescuedCount: roundAppliedFiles.size,
              remainingCount: remLen,
              eligibleRemainingCount: remLen,
              attemptsIncrementedCount: 0,
              aborted: true,
              failed: false,
              systemFailed: false
            }
          }
          logger.warn(LogCategory.FILE_ORGANIZATION, '补救整理被拒绝:', result)
          toast.error(t('智能找补失败，请稍后重试'))
          useOrganizeStore.getState().setHasRescueFailed(true)
          return {
            rescuedCount: roundAppliedFiles.size,
            remainingCount: extractCleanUnclassifiedFiles(useOrganizeStore.getState().finalTree)
              .length,
            eligibleRemainingCount: 0,
            attemptsIncrementedCount: 0,
            aborted: false,
            failed: true,
            systemFailed: true
          }
        }

        // 终态合入（Delta-First 优先，兼容旧版 result.tree；传入 isFinalReplay=true 跳过已流式处理过的文件）
        if (Array.isArray(result?.rescueDelta)) {
          applyBatchDeltas(result.rescueDelta, true)
        } else if (Array.isArray(result?.tree) && result.tree.length > 0) {
          const currentStore = useOrganizeStore.getState()
          const beforeIds = new Set(
            extractCleanUnclassifiedFiles(currentStore.finalTree).map(f => String(f.fileId ?? f.id))
          )
          const merged = mergeRescueResult(currentStore.finalTree, sanitizeTree(result.tree))
          currentStore.setFinalTree(merged)
          currentStore.setUnmatchedCount(countUnclassified(merged))
          const afterIds = new Set(
            extractCleanUnclassifiedFiles(merged).map(f => String(f.fileId ?? f.id))
          )
          // 反推本轮迁出文件写入 roundAppliedFiles
          const walkMoved = (nodes: any[], parent = '') => {
            for (const n of nodes || []) {
              const p = parent ? `${parent}/${n.name}` : n.name
              for (const f of n.files || []) {
                const fid = String(f.fileId ?? f.id ?? '')
                if (fid && beforeIds.has(fid) && !afterIds.has(fid)) {
                  roundAppliedFiles.set(fid, p)
                }
              }
              if (n.subdirectories) walkMoved(n.subdirectories, p)
            }
          }
          walkMoved(merged)
        }

        const postStore = useOrganizeStore.getState()
        if (result?.rescueReasons && typeof result.rescueReasons === 'object') {
          Object.assign(roundReasons, result.rescueReasons)
        }
        if (typeof result?.missingFeatureCount === 'number') {
          postStore.setRescueMissingFeatureCount(result.missingFeatureCount)
        }
        if (Array.isArray(result?.suggestedNewDirs)) {
          postStore.setRescueSuggestedDirs(result.suggestedNewDirs)
        }

        // 将本轮成功迁出的文件写入 rescuePinnedFileMap 与 rescueReasonMap，仅把新目录空骨架合入 draftTree 并单事实源落库
        if (roundAppliedFiles.size > 0) {
          await commitAppliedRound()

          // 汇总 Top-3 迁入目录，便于用户立刻感知去向
          const dirCounts = new Map<string, number>()
          for (const dp of roundAppliedFiles.values()) {
            dirCounts.set(dp, (dirCounts.get(dp) || 0) + 1)
          }
          const topDirs = Array.from(dirCounts.entries())
            .sort((a, b) => b[1] - a[1])
            .slice(0, 3)
            .map(([dp]) => dp)
            .join('、')
          toast.success(
            t('已智能找补 {count} 个文件，主要归入：{dirs}', {
              count: roundAppliedFiles.size,
              dirs: topDirs
            })
          )
        }

        // 自动找补每文件失败计数更新（区分主动 NONE 拒答与偶发漏单；用户中途停止不计数）
        const treeChanged = roundAppliedFiles.size > 0 || roundCreatedDirs.size > 0
        const declinedSet = new Set(
          Array.isArray(result?.explicitlyDeclinedIds)
            ? result.explicitlyDeclinedIds.map((id: any) => String(id))
            : []
        )
        let attemptsIncrementedCount = 0
        if (mode === 'auto-loop' && !abortAutoRescueRef.current) {
          for (const fid of roundAppliedFiles.keys()) {
            autoRescueAttemptCountsRef.current.delete(fid)
          }
          for (const nf of normalizedFiles) {
            const fid = String(nf.id)
            if (roundAppliedFiles.has(fid)) continue
            const prevCount = autoRescueAttemptCountsRef.current.get(fid) || 0
            // 若本轮目录树零变化且模型显式返回 dirId="NONE"，提前收敛排除避免空转；否则计数 +1（满 3 轮排除）
            const nextCount =
              !treeChanged && declinedSet.has(fid) ? MAX_AUTO_RESCUE_FILE_ATTEMPTS : prevCount + 1
            if (nextCount > prevCount) {
              attemptsIncrementedCount++
            }
            autoRescueAttemptCountsRef.current.set(fid, nextCount)
          }
        }

        const remaining = extractCleanUnclassifiedFiles(useOrganizeStore.getState().finalTree)
        postStore.setUnmatchedCount(remaining.length)

        const eligibleRemainingCount =
          mode === 'auto-loop'
            ? remaining.filter(
                f =>
                  (autoRescueAttemptCountsRef.current.get(String(f.fileId ?? f.id)) || 0) <
                  MAX_AUTO_RESCUE_FILE_ATTEMPTS
              ).length
            : remaining.length

        if (mode === 'manual-single' && roundAppliedFiles.size === 0) {
          postStore.setHasRescueFailed(true)
          toast.info(t('AI 无法将剩余的顽固文件分配到现有目录，请创建匹配的目录'))
        }

        postStore.setStage('done')
        return {
          rescuedCount: roundAppliedFiles.size,
          remainingCount: remaining.length,
          eligibleRemainingCount,
          attemptsIncrementedCount,
          aborted: abortAutoRescueRef.current,
          failed: roundAppliedFiles.size === 0,
          systemFailed: false
        }
      } catch (e) {
        unsubProgress()
        dismissEngineStartingToast()
        logger.error(LogCategory.FILE_ORGANIZATION, '补救整理失败:', e)
        await commitAppliedRound()
        if (abortAutoRescueRef.current) {
          if (roundAppliedFiles.size > 0) {
            toast.info(
              t('已停止找补，已保留前序归类的 {count} 个文件', {
                count: roundAppliedFiles.size
              })
            )
          }
        } else {
          useOrganizeStore.getState().setHasRescueFailed(true)
          toast.error(t('智能找补意外中断，请稍后重试'))
        }
        useOrganizeStore.getState().setStage('done')
        const remLen = extractCleanUnclassifiedFiles(useOrganizeStore.getState().finalTree).length
        return {
          rescuedCount: roundAppliedFiles.size,
          remainingCount: remLen,
          eligibleRemainingCount: 0,
          attemptsIncrementedCount: 0,
          aborted: abortAutoRescueRef.current,
          failed: !abortAutoRescueRef.current,
          systemFailed: !abortAutoRescueRef.current
        }
      } finally {
        isRescuingRef.current = false
        setIsRescuing(false)
      }
    },
    [
      currentVDir?.id,
      incrementalVdId,
      currentWorkspaceDirectory?.path,
      queueBatchSize,
      syncTreeToDb,
      t
    ]
  )

  // ─── 高级 AI 引擎找补：对全部当前未归类文件执行单轮找补 ─────────────────────
  const handleRescue = useCallback(
    async (force = false): Promise<SingleRescueOutcome> => {
      return executeRescueRound({ mode: 'manual-single', roundIndex: 1, force })
    },
    [executeRescueRound]
  )

  // ─── 自动找补：按文件尝试次数分池（firstPassPool -> retryPool）+ 动态 maxRounds + 连续 3 轮错误/严格零进展熔断 ──
  const handleAutoRescue = useCallback(async () => {
    if (isRescuingRef.current) return
    abortAutoRescueRef.current = false
    autoRescueAttemptCountsRef.current.clear()
    setIsAutoRescuing(true)
    try {
      const initialUnclassifiedCount = extractCleanUnclassifiedFiles(
        useOrganizeStore.getState().finalTree
      ).length
      // 动态轮次上限：去除固定 20/100 硬顶，按首轮微簇 1,000/轮 + 重试池 200/轮动态估算安全上界
      const firstPassRounds = Math.ceil(Math.max(initialUnclassifiedCount, 1) / CLUSTER_MODE_CAP)
      const retryPassRounds =
        Math.ceil(Math.max(initialUnclassifiedCount, 1) / SINGLE_MODE_CAP) *
        (MAX_AUTO_RESCUE_FILE_ATTEMPTS - 1)
      const dynamicMaxRounds = Math.max(20, firstPassRounds + retryPassRounds + 10)

      let consecutiveErrorRounds = 0
      let consecutiveStrictZeroProgressRounds = 0
      let hitDynamicCapWithRemaining = false

      for (let round = 1; round <= dynamicMaxRounds && !abortAutoRescueRef.current; round++) {
        const outcome = await executeRescueRound({
          mode: 'auto-loop',
          roundIndex: round,
          force: round === 1
        })
        if (outcome.aborted) break

        if (outcome.systemFailed) {
          consecutiveErrorRounds++
          if (consecutiveErrorRounds >= MAX_CONSECUTIVE_ZERO_PROGRESS_OR_ERROR_ROUNDS) {
            toast.info(t('部分文件未能自动归类，可手动调整'))
            break
          }
          continue
        }
        consecutiveErrorRounds = 0

        if (outcome.remainingCount === 0) {
          toast.success(t('自动找补完成，所有文件均已归类！'))
          break
        }
        if (outcome.eligibleRemainingCount === 0) {
          useOrganizeStore.getState().setHasRescueFailed(true)
          toast.info(t('AI 无法将剩余的顽固文件分配到现有目录，请创建匹配的目录'))
          break
        }

        // 严格零进展判定：既无新增归类成功，且 attemptsMap 也无任何递增（防止异常返回导致死循环）
        if (outcome.rescuedCount === 0 && outcome.attemptsIncrementedCount === 0) {
          consecutiveStrictZeroProgressRounds++
          if (
            consecutiveStrictZeroProgressRounds >= MAX_CONSECUTIVE_ZERO_PROGRESS_OR_ERROR_ROUNDS
          ) {
            useOrganizeStore.getState().setHasRescueFailed(true)
            toast.info(t('部分文件未能自动归类，可手动调整'))
            break
          }
        } else {
          consecutiveStrictZeroProgressRounds = 0
        }

        if (round === dynamicMaxRounds && outcome.remainingCount > 0) {
          hitDynamicCapWithRemaining = true
        }
      }

      if (hitDynamicCapWithRemaining && !abortAutoRescueRef.current) {
        useOrganizeStore.getState().setHasRescueFailed(true)
        toast.info(t('部分文件未能自动归类，可手动调整'))
      }
    } finally {
      setIsAutoRescuing(false)
    }
  }, [executeRescueRound, t])

  // ─── 实时停止找补（触发主进程 AbortController.abort） ──────────────────────
  const handleStopRescue = useCallback(async () => {
    abortAutoRescueRef.current = true
    setIsAutoRescuing(false)
    const targetVDirId = currentVDir?.id || incrementalVdId || 0
    try {
      await window.electronAPI!.virtualDirectory.endReorganize(targetVDirId)
    } catch (e) {
      logger.warn(LogCategory.FILE_ORGANIZATION, '发送停止找补指令失败:', e)
    }
  }, [currentVDir?.id, incrementalVdId])

  // ─── 一键撤销本次找补（原子恢复 finalTree / draftTree / pinned / reasons） ─
  const handleUndoLastRescue = useCallback(async () => {
    const store = useOrganizeStore.getState()
    const snap = store.lastRescueUndoSnapshot
    if (!snap) return

    store.setFinalTree(snap.finalTree)
    store.setDraftTree(snap.draftTree)
    store.setRescuePinnedFileMap(new Map(snap.rescuePinnedFileMap))
    store.setRescueReasonMap({ ...snap.rescueReasonMap })
    store.setUnmatchedCount(countUnclassified(snap.finalTree))
    store.setLastRescueUndoSnapshot(null)

    const targetVDirId = currentVDir?.id || incrementalVdId || 0
    await syncTreeToDb(targetVDirId, snap.finalTree, Boolean(store.options.skipEmptyDirs))
    toast.success(t('已撤销本次找补结果'))
  }, [currentVDir?.id, incrementalVdId, syncTreeToDb, t])

  // ─── 采纳 AI 建议新目录胶囊（带 100 目录 / 10 层门禁 + 单次落库） ─────────
  const handleApplySuggestedDir = useCallback(
    async (suggestion: RescueSuggestedDirectory) => {
      const store = useOrganizeStore.getState()
      const rawPath = suggestion.parentPath
        ? `${suggestion.parentPath}/${suggestion.name}`
        : suggestion.name
      const segments = normalizeAndValidateDirPath(rawPath, RESCUE_MAX_DIR_DEPTH)
      if (!segments) {
        toast.warning(t('建议目录名称或层级不合法，无法创建'))
        return
      }
      const canonicalPath = segments.join('/')
      const deltas: RescueAssignmentDelta[] = (suggestion.matchedFileIds || []).map(fid => ({
        fileId: String(fid),
        dirPath: canonicalPath,
        isNew: true,
        reason: suggestion.reason || t('按建议新目录归类')
      }))

      const {
        tree: nextTree,
        appliedFileMap,
        createdDirPaths
      } = applyRescueDelta(store.finalTree, deltas, {
        maxDirs: RESCUE_MAX_BUSINESS_DIRS,
        maxDepth: RESCUE_MAX_DIR_DEPTH
      })

      if (appliedFileMap.size === 0) {
        toast.info(t('目录数量已达上限或对应文件已归类'))
        return
      }

      store.setFinalTree(nextTree)
      store.setUnmatchedCount(countUnclassified(nextTree))
      if (createdDirPaths.length > 0) {
        store.setDraftTree(prev => mergeNewDirOutlinesToDraft(prev, createdDirPaths))
      }
      store.setRescuePinnedFileMap(prev => {
        const next = new Map(prev)
        for (const [fid, dp] of appliedFileMap.entries()) {
          next.set(fid, [dp])
        }
        return next
      })
      store.setRescueReasonMap(prev => {
        const next = { ...prev }
        for (const fid of appliedFileMap.keys()) {
          next[fid] = suggestion.reason || t('按建议新目录归类')
        }
        return next
      })
      store.setRescueSuggestedDirs(
        store.rescueSuggestedDirs.filter(
          s => !(s.name === suggestion.name && s.parentPath === suggestion.parentPath)
        )
      )

      const targetVDirId = currentVDir?.id || incrementalVdId || 0
      await syncTreeToDb(targetVDirId, nextTree, Boolean(store.options.skipEmptyDirs))
      toast.success(
        t('已创建目录「{name}」并归入 {count} 个文件', {
          name: canonicalPath,
          count: appliedFileMap.size
        })
      )
    },
    [currentVDir?.id, incrementalVdId, syncTreeToDb, t]
  )

  return {
    isAutoRescuing,
    isRescuing,
    handleRescue,
    handleAutoRescue,
    handleStopRescue,
    handleUndoLastRescue,
    handleApplySuggestedDir
  }
}
