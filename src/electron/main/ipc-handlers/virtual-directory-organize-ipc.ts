// @oss-thin-shell: Electron main IPC wiring shell delegating to Pro orchestrator, TipAdapterSidecarStore, and OSS RecentDecisionTraceVault
import { app, ipcMain, type WebContents } from 'electron'
import crypto from 'crypto'
import path from 'node:path'
import { ConfigOrchestrator } from '../../config/config-orchestrator'
import { DEFAULT_ORGANIZE_CAPACITY_LIMIT, logger, LogCategory } from '@firefly/shared'
import { userTierService } from '../../runtime-services/user-tier/user-tier-service'
import { databaseService } from '../../runtime-services/database/database-service'
import {
  upsertUserClusterOverride,
  type UserClusterOverrideType
} from '../../runtime-services/filesystem/virtual-directory-service/pan-cluster-persistence'
import { clearPanDimensionClusterCache } from '../../runtime-services/filesystem/virtual-directory-service/tag-tree-query-dimension-tree'
import { t } from '@app/languages'
import { virtualDirectoryService, organizeRealDirectoryService } from '../state'
import type { SelectedTag } from '@firefly/types'
import {
  IdentityMatchService,
  type MatchPerspectivesRequest,
  type CalculateFilePathsCosineRequest
} from '@firefly/core-engine'
import { organizeVectorMatchOrchestrator } from '../../runtime-services/filesystem/organize-vector-match-orchestrator'
import { analysisQueueService } from '../../runtime-services/analysis-queue-service'
import { omniService } from '../../runtime-services/system/omni-service'
import { getDecisionRuntimeSingleton } from '../../runtime-services/ai/decision-runtime-singleton'
import { arbitratePerspectiveBlueprintWithDecision } from '@pro/decision/decision-workflow-arbiter'
import {
  yieldToEventLoop,
  buildAggregateCanonicalVector,
  buildExtensionCounts
} from './virtual-directory-export-helpers'
import type {
  SmartClusteringFailureReason,
  SmartClusteringJitProgress
} from '@pro/smart-clustering/smart-clustering-orchestrator'
import type {
  UpsertDirectoryFileItem,
  UpsertDirectoryFilesBatchMode,
  UpsertDirectoryFilesBatchOptions
} from '../../runtime-services/filesystem/virtual-directory-service/VirtualDirectoryService'
import { UserFeedbackStore } from '../../runtime-services/ai/decision-trace-and-feedback'
import { TipAdapterSidecarStore } from '@pro/decision/decision-tip-adapter'
import {
  recentDecisionTraceVault,
  normalizeVaultFolderPath
} from '../../runtime-services/filesystem/virtual-directory-service/recent-decision-trace-vault'

/**
 * 统一整理任务控制表记录（覆盖自动分类流式余弦与智能聚类会话预热）
 */
export interface OrganizeTaskRecord {
  taskId: string
  ownerWebContentsId: number
  workspaceId?: number
  vdirId?: number
  sessionId?: string
  epoch: number
  status: 'running' | 'paused' | 'cancelled' | 'completed'
  abortController: AbortController
  resumeResolve: (() => void) | null
  onPause?: () => void
  onResume?: () => Promise<void> | void
  onCancel?: () => Promise<void> | void
}

let globalTaskEpochCounter = 0

/** 统一主进程整理任务控制表（key = taskId） */
export const organizeTaskRegistry = new Map<string, OrganizeTaskRecord>()

/**
 * 冻结释放签名：仅当 epoch 精确匹配时才从注册表删除，防止旧任务 finally 误删新任务。
 */
export function releaseTask(taskId: string, expectedEpoch: number): boolean {
  const rec = organizeTaskRegistry.get(taskId)
  if (!rec || rec.epoch !== expectedEpoch) return false
  organizeTaskRegistry.delete(taskId)
  return true
}

/** 唤醒处于 pause 挂起的任务 */
function wakePausedTask(rec: OrganizeTaskRecord): void {
  if (rec.resumeResolve) {
    const resolve = rec.resumeResolve
    rec.resumeResolve = null
    resolve()
  }
}

/** 取消单个任务（立即 abort + 唤醒挂起暂停门控 + 触发可选清理回调） */
export function cancelOrganizeTask(taskId: string): boolean {
  const rec = organizeTaskRegistry.get(taskId)
  if (!rec) return false
  rec.status = 'cancelled'
  rec.abortController.abort()
  wakePausedTask(rec)
  if (rec.onCancel) {
    void Promise.resolve(rec.onCancel()).catch(err => {
      logger.warn(
        LogCategory.FILE_ORGANIZATION,
        `[OrganizeTaskRegistry] 任务取消清理回调失败 (taskId=${taskId}):`,
        err
      )
    })
  }
  return true
}

/** 中止指定 WebContents 归属的全部在途计算/预热任务（严禁阻断已入队的 Done 最终 flush 短事务） */
export function abortOrganizeTasksForWebContents(webContentsId: number): number {
  let abortedCount = 0
  for (const [taskId, rec] of organizeTaskRegistry.entries()) {
    if (rec.ownerWebContentsId === webContentsId) {
      if (cancelOrganizeTask(taskId)) {
        abortedCount += 1
      }
    }
  }
  return abortedCount
}

const boundWebContentsIds = new Set<number>()

/**
 * 绑定窗口销毁、渲染进程崩溃与主框架非页内导航清理钩子（每个 webContents.id 仅绑定一次）
 */
function ensureWebContentsTaskCleanupBound(sender: WebContents | undefined): void {
  if (!sender || typeof sender.id !== 'number') return
  const wcId = sender.id
  if (boundWebContentsIds.has(wcId)) return
  boundWebContentsIds.add(wcId)

  const cleanup = () => {
    abortOrganizeTasksForWebContents(wcId)
  }
  sender.once?.('destroyed', () => {
    boundWebContentsIds.delete(wcId)
    cleanup()
  })
  sender.on?.('render-process-gone', cleanup)
  sender.on?.(
    'did-start-navigation',
    (_event: unknown, _url: string, isInPlace: boolean, isMainFrame: boolean) => {
      if (isMainFrame && !isInPlace) {
        cleanup()
      }
    }
  )
}

/** 安全推送进度事件：每次 sender.send 前强校验 !sender.isDestroyed() */
export function safeSendToWebContents(
  sender: WebContents | undefined,
  channel: string,
  payload: unknown
): void {
  if (!sender) return
  try {
    if (typeof sender.isDestroyed === 'function' && sender.isDestroyed()) return
    sender.send(channel, payload)
  } catch {
    /* webContents 可能在竞态瞬间销毁，安全忽略 */
  }
}

// ============================================================================
// Done 阶段虚拟目录差量落库：按 vdirId 300ms 尾沿合并防抖 + 显式 flush + before-quit 保护
// ============================================================================

export interface VirtualDirectoryDeltaCommitPayload {
  virtualDirectoryId: number
  files: UpsertDirectoryFileItem[]
  replaceFileIds?: number[]
  /** T13: 区分自动重跑保护（auto_rerun）与用户显式拖拽/移出（user_explicit_move） */
  mode?: UpsertDirectoryFilesBatchMode
  /** T13: 供纯移出持久化至 user-feedback.json 键控使用 */
  workspaceId?: number | string
}

interface PendingVirtualDirectoryDelta {
  /** 按 fileId 保留最新版映射（同一 fileId 可能含多路径） */
  filesByFileId: Map<number, UpsertDirectoryFileItem[]>
  replaceFileIds: Set<number>
  mode?: UpsertDirectoryFilesBatchMode
  workspaceId?: number | string
  timer: ReturnType<typeof setTimeout> | null
  waiters: Array<{ resolve: () => void; reject: (err: unknown) => void }>
}

let mainUserFeedbackStoreSingleton: UserFeedbackStore | null | undefined

/** 主进程单写者 UserFeedbackStore 惰性单例（落地于 {userData}/decision-sidecar/user-feedback.json） */
export function getMainUserFeedbackStore(): UserFeedbackStore | undefined {
  if (mainUserFeedbackStoreSingleton !== undefined) {
    return mainUserFeedbackStoreSingleton ?? undefined
  }
  try {
    const userDataDir = typeof app?.getPath === 'function' ? app.getPath('userData') : ''
    if (!userDataDir) {
      mainUserFeedbackStoreSingleton = null
      return undefined
    }
    mainUserFeedbackStoreSingleton = new UserFeedbackStore(
      path.join(userDataDir, 'decision-sidecar')
    )
    return mainUserFeedbackStoreSingleton
  } catch (err: any) {
    logger.warn(
      LogCategory.FILE_ORGANIZATION,
      `[VirtualDirectoryOrganizeIpc] 初始化 UserFeedbackStore 失败，降级禁用反馈存储: ${err?.message ?? err}`
    )
    mainUserFeedbackStoreSingleton = null
    return undefined
  }
}

let mainTipAdapterSidecarStoreSingleton: TipAdapterSidecarStore | null | undefined

/** 主进程 TipAdapterSidecarStore 惰性单例（落地于 {userData}/decision-sidecar/） */
export function getMainTipAdapterSidecarStore(): TipAdapterSidecarStore | undefined {
  if (mainTipAdapterSidecarStoreSingleton !== undefined) {
    return mainTipAdapterSidecarStoreSingleton ?? undefined
  }
  try {
    const userDataDir = typeof app?.getPath === 'function' ? app.getPath('userData') : ''
    if (!userDataDir) {
      mainTipAdapterSidecarStoreSingleton = null
      return undefined
    }
    mainTipAdapterSidecarStoreSingleton = new TipAdapterSidecarStore(
      path.join(userDataDir, 'decision-sidecar')
    )
    return mainTipAdapterSidecarStoreSingleton
  } catch (err: any) {
    logger.warn(
      LogCategory.FILE_ORGANIZATION,
      `[VirtualDirectoryOrganizeIpc] 初始化 TipAdapterSidecarStore 失败，降级禁用 sidecar: ${err?.message ?? err}`
    )
    mainTipAdapterSidecarStoreSingleton = null
    return undefined
  }
}

export interface ActiveOrganizePreviewGeneration {
  taskId: string
  runSeq: number
  workspaceId: number | string
  vdirId: number
  completed?: boolean
}

/** T09 (W2.4): 按 vdirId 维护活跃组织预览代次（仅组织提交路径解析 commitTaskId / commitRunSeq 合流） */
export const activeOrganizePreviewByVdir = new Map<number, ActiveOrganizePreviewGeneration>()

function extractTargetFolderFromRelativePath(relativePath: string): string {
  const normalized = (relativePath || '').replace(/\\/g, '/').replace(/^\/+/, '')
  const lastSlash = normalized.lastIndexOf('/')
  if (lastSlash <= 0) return ''
  return normalizeVaultFolderPath(normalized.slice(0, lastSlash))
}

const DELTA_DEBOUNCE_MS = 300
const pendingVdirDeltas = new Map<number, PendingVirtualDirectoryDelta>()
const inFlightVdirFlushes = new Map<number, Promise<void>>()

export function hasPendingVirtualDirectoryDeltas(): boolean {
  return pendingVdirDeltas.size > 0 || inFlightVdirFlushes.size > 0
}

/**
 * 立即将指定 vdirId 的待落盘差量刷入 SQLite（豁免于窗口销毁任务取消钩子）
 */
export async function flushVirtualDirectoryDelta(
  virtualDirectoryId: number,
  serviceOverride?: {
    upsertDirectoryFilesBatch: (
      vdirId: number,
      files: UpsertDirectoryFileItem[],
      options?: UpsertDirectoryFilesBatchOptions
    ) => Promise<unknown>
    mergeOrganizeDecisionTraces?: (params: {
      workspaceId: number | string
      virtualDirectoryId: number
      commitTaskId: string
      commitRunSeq: number
      rows: Array<{ fileId: number; relativePath: string; targetFolder: string }>
      onOverrideMismatch?: (info: {
        virtualDirectoryId: number
        fileId: number
        recommendedFolder: string
        finalFolder: string
        taskId: string
      }) => void
    }) => Promise<unknown>
  }
): Promise<void> {
  const existingInFlight = inFlightVdirFlushes.get(virtualDirectoryId)
  const pending = pendingVdirDeltas.get(virtualDirectoryId)
  if (!pending) {
    if (existingInFlight) await existingInFlight
    return
  }

  if (pending.timer) {
    clearTimeout(pending.timer)
    pending.timer = null
  }
  pendingVdirDeltas.delete(virtualDirectoryId)

  const filesToWrite: UpsertDirectoryFileItem[] = []
  for (const list of pending.filesByFileId.values()) {
    for (const item of list) {
      filesToWrite.push(item)
    }
  }
  const replaceIds = Array.from(pending.replaceFileIds)
  const targetService = serviceOverride ?? virtualDirectoryService

  const runFlush = async () => {
    if (existingInFlight) {
      await existingInFlight.catch(() => undefined)
    }
    if (!targetService) {
      throw new Error(t('虚拟目录服务未初始化'))
    }
    if (filesToWrite.length === 0 && replaceIds.length === 0) return
    const batchOptions: UpsertDirectoryFilesBatchOptions = {
      replaceFileIds: replaceIds
    }
    if (pending.mode) {
      batchOptions.mode = pending.mode
    }
    if (pending.workspaceId !== undefined) {
      batchOptions.workspaceId = pending.workspaceId
    }
    const feedbackStore = getMainUserFeedbackStore()
    if (feedbackStore && pending.mode === 'user_explicit_move') {
      batchOptions.userFeedbackStore = feedbackStore
    }
    const activeGen = activeOrganizePreviewByVdir.get(virtualDirectoryId)
    if (pending.mode === 'user_explicit_move') {
      // T09: 用户预览期手动拖改仅写 per-key 墓碑，严禁递增任务级 runSeq
      const tombstoneWsId = pending.workspaceId ?? activeGen?.workspaceId
      if (tombstoneWsId !== undefined) {
        const affectedFileIds = new Set<number>(replaceIds)
        for (const item of filesToWrite) {
          affectedFileIds.add(item.fileId)
        }
        const currentSeq = recentDecisionTraceVault.getCurrentRunSeq(
          tombstoneWsId,
          virtualDirectoryId
        )
        const tombstoneRunSeq = Math.max(activeGen?.runSeq ?? 0, currentSeq)
        for (const fid of affectedFileIds) {
          recentDecisionTraceVault.tombstoneFile(
            tombstoneWsId,
            fid,
            activeGen?.taskId,
            tombstoneRunSeq
          )
        }
      }
    }
    await targetService.upsertDirectoryFilesBatch(virtualDirectoryId, filesToWrite, batchOptions)

    // T09 (W2.4): 仅组织提交路径（非手动移出且存在活跃预览代次）消费 RecentDecisionTraceVault 合流 decisionTrace
    if (
      pending.mode !== 'user_explicit_move' &&
      activeGen &&
      filesToWrite.length > 0 &&
      (pending.workspaceId === undefined ||
        String(pending.workspaceId) === String(activeGen.workspaceId)) &&
      typeof targetService.mergeOrganizeDecisionTraces === 'function'
    ) {
      try {
        await targetService.mergeOrganizeDecisionTraces({
          workspaceId: activeGen.workspaceId,
          virtualDirectoryId,
          commitTaskId: activeGen.taskId,
          commitRunSeq: activeGen.runSeq,
          rows: filesToWrite.map(item => ({
            fileId: item.fileId,
            relativePath: item.relativePath,
            targetFolder: extractTargetFolderFromRelativePath(item.relativePath)
          })),
          onOverrideMismatch: info => {
            if (feedbackStore && info.recommendedFolder) {
              void feedbackStore
                .recordPureRemoval(activeGen.workspaceId, info.fileId, [info.recommendedFolder])
                .catch(err => {
                  logger.warn(
                    LogCategory.FILE_ORGANIZATION,
                    `[VirtualDirectoryDeltaFlush] 写入目录失配负反馈失败 (fileId=${info.fileId}):`,
                    err
                  )
                })
            }
          }
        })
      } catch (err) {
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          `[VirtualDirectoryDeltaFlush] 合流组织 DecisionTrace 失败（不阻断已提交差量, vdirId=${virtualDirectoryId}）:`,
          err
        )
      }
    }
  }

  const flushPromise = runFlush()
    .then(() => {
      for (const w of pending.waiters) w.resolve()
    })
    .catch(err => {
      for (const w of pending.waiters) w.reject(err)
      throw err
    })
    .finally(() => {
      if (inFlightVdirFlushes.get(virtualDirectoryId) === flushPromise) {
        inFlightVdirFlushes.delete(virtualDirectoryId)
      }
    })

  inFlightVdirFlushes.set(virtualDirectoryId, flushPromise)
  await flushPromise
}

/**
 * 刷盘全部待落库虚拟目录差量（支持超时保护，供 before-quit / 离页调用）
 */
export async function flushAllPendingVirtualDirectoryDeltas(
  timeoutMs = 3000,
  serviceOverride?: {
    upsertDirectoryFilesBatch: (
      vdirId: number,
      files: UpsertDirectoryFileItem[],
      options?: UpsertDirectoryFilesBatchOptions
    ) => Promise<unknown>
  }
): Promise<void> {
  const vdirIds = Array.from(new Set([...pendingVdirDeltas.keys(), ...inFlightVdirFlushes.keys()]))
  if (vdirIds.length === 0) return

  const flushAll = Promise.allSettled(
    vdirIds.map(id => flushVirtualDirectoryDelta(id, serviceOverride))
  ).then(() => undefined)

  if (timeoutMs <= 0) {
    await flushAll
    return
  }

  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    await Promise.race([
      flushAll,
      new Promise<void>(resolve => {
        timer = setTimeout(() => {
          logger.warn(
            LogCategory.FILE_ORGANIZATION,
            `[VirtualDirectoryDeltaFlush] 退出前刷盘超时 (${timeoutMs}ms)，放行退出`
          )
          resolve()
        }, timeoutMs)
        timer.unref?.()
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * 提交虚拟目录差量：主进程按 vdirId 300ms 尾沿合并（replaceFileIds 取并集、按 fileId 取最新版映射）
 */
export function enqueueVirtualDirectoryDelta(
  payload: VirtualDirectoryDeltaCommitPayload,
  debounceMs = DELTA_DEBOUNCE_MS,
  serviceOverride?: {
    upsertDirectoryFilesBatch: (
      vdirId: number,
      files: UpsertDirectoryFileItem[],
      options?: UpsertDirectoryFilesBatchOptions
    ) => Promise<unknown>
  }
): Promise<void> {
  const { virtualDirectoryId, files = [], replaceFileIds = [], mode, workspaceId } = payload
  let pending = pendingVdirDeltas.get(virtualDirectoryId)
  if (!pending) {
    pending = {
      filesByFileId: new Map(),
      replaceFileIds: new Set(),
      mode,
      workspaceId,
      timer: null,
      waiters: []
    }
    pendingVdirDeltas.set(virtualDirectoryId, pending)
  } else {
    // 窗口合并内若存在显式用户操作，优先保留 user_explicit_move 避免退化为 auto_rerun
    if (mode === 'user_explicit_move') {
      pending.mode = 'user_explicit_move'
    } else if (mode && pending.mode !== 'user_explicit_move') {
      pending.mode = mode
    }
    if (workspaceId !== undefined) {
      pending.workspaceId = workspaceId
    }
  }

  for (const id of replaceFileIds) {
    if (Number.isFinite(id)) pending.replaceFileIds.add(id)
  }

  // 本次提交中按 fileId 分组，覆盖同 fileId 的旧版映射
  const incomingByFileId = new Map<number, UpsertDirectoryFileItem[]>()
  for (const item of files) {
    if (!Number.isFinite(item.fileId)) continue
    pending.replaceFileIds.add(item.fileId)
    let list = incomingByFileId.get(item.fileId)
    if (!list) {
      list = []
      incomingByFileId.set(item.fileId, list)
    }
    list.push(item)
  }
  for (const [fileId, list] of incomingByFileId.entries()) {
    pending.filesByFileId.set(fileId, list)
  }
  // 对于仅在 replaceFileIds 中出现但不在本次 files 中的 fileId，清除其旧待写入映射（表示被移出）
  for (const id of replaceFileIds) {
    if (!incomingByFileId.has(id)) {
      pending.filesByFileId.delete(id)
    }
  }

  if (pending.timer) {
    clearTimeout(pending.timer)
  }

  return new Promise<void>((resolve, reject) => {
    pending!.waiters.push({ resolve, reject })
    pending!.timer = setTimeout(() => {
      void flushVirtualDirectoryDelta(virtualDirectoryId, serviceOverride).catch(err => {
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          `[VirtualDirectoryDeltaFlush] 尾沿自动刷盘失败 (vdirId=${virtualDirectoryId}):`,
          err
        )
      })
    }, debounceMs)
  })
}

let beforeQuitDeltaFlushRegistered = false

/**
 * 注册 Electron before-quit 异步刷盘钩子（event.preventDefault + isQuitting 防重入 + 3s 超时 + app.quit）
 */
export function registerBeforeQuitDeltaFlush(
  appInstance: Pick<Electron.App, 'on' | 'quit'> = app,
  timeoutMs = 3000,
  serviceOverride?: {
    upsertDirectoryFilesBatch: (
      vdirId: number,
      files: UpsertDirectoryFileItem[],
      options?: UpsertDirectoryFilesBatchOptions
    ) => Promise<unknown>
  }
): () => void {
  let isQuitting = false
  const handler = (event: { preventDefault: () => void }) => {
    if (isQuitting || !hasPendingVirtualDirectoryDeltas()) return
    isQuitting = true
    event.preventDefault()
    void flushAllPendingVirtualDirectoryDeltas(timeoutMs, serviceOverride)
      .catch(err => {
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          '[VirtualDirectoryDeltaFlush] before-quit 刷盘异常:',
          err
        )
      })
      .finally(() => {
        appInstance.quit()
      })
  }
  appInstance.on?.('before-quit', handler as any)
  return () => {
    isQuitting = true
  }
}

/**
 * 将智能聚类失败原因映射为面向终端用户的零黑话大白话摘要（Spec §3.5 / AGENTS.md §2.16）
 */
function resolveSmartClusterFailureSummary(
  failureReason: SmartClusteringFailureReason,
  jitProgress?: SmartClusteringJitProgress
): string {
  switch (failureReason) {
    case 'jit_partial_timeout':
      if (jitProgress) {
        return t(
          '已完成前 {completed}/{total} 个文件的准备工作，点击下方按钮将接着剩余 {remaining} 个文件继续整理，无需从头等待。',
          jitProgress
        )
      }
      return t('本批文件较多，尚未全部整理完，点击「继续生成」可接着上批进度继续。')
    case 'client_timeout':
      return t('已完成的部分准备工作已临时保留，点击「继续生成」可接着上批进度继续。')
    case 'insufficient_files':
      return t(
        '当前已分析的文件数量不足，暂无法自动分组，请先等待文件分析完成或增加勾选文件后再试。'
      )
    case 'session_capacity_exceeded':
      return t('本次待整理文件数量超出单次自动分组容量上限，建议分目录或分批整理。')
    case 'cancelled':
      return t('已停止本次整理。')
    case 'engine_error':
    default:
      return t('智能整理服务暂时忙碌，请稍后点击重新生成。')
  }
}

/**
 * 注册已分析目录（`analyzed-directory/*`）相关 IPC 处理器（萤核千寻 search_free 与完整版共用）。
 */
export function registerAnalyzedDirectoryIpc() {
  // 已分析目录相关 (原虚拟目录)
  ipcMain.handle(
    'analyzed-directory/get-dimension-groups',
    async (
      event,
      options?:
        | {
            workspaceDirectoryPath?: string
            workspaceId?: number | string
            language?: string
            excludeExtensionDimension?: boolean
            removeEmptyTags?: boolean
            virtualDirectoryId?: number
            selectedTags?: SelectedTag[]
            unionMode?: 'union' | 'intersection'
            includeAllPresetTags?: boolean
            forceRefresh?: boolean
            allowStaleSnapshot?: boolean
            deferPanClustering?: boolean
          }
        | string
    ) => {
      if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
      // 兼容旧的 string 参数
      const opts = typeof options === 'string' ? { workspaceDirectoryPath: options } : options || {}
      const currentLanguage =
        opts.language ||
        ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE') ||
        'zh-CN'
      return await virtualDirectoryService.getDimensionGroups({
        workspaceDirectoryPath: opts.workspaceDirectoryPath,
        workspaceId: opts.workspaceId,
        language: currentLanguage,
        excludeExtensionDimension: opts.excludeExtensionDimension,
        removeEmptyTags: opts.removeEmptyTags,
        virtualDirectoryId: opts.virtualDirectoryId,
        selectedTags: opts.selectedTags,
        unionMode: opts.unionMode,
        includeAllPresetTags: opts.includeAllPresetTags,
        forceRefresh: opts.forceRefresh,
        allowStaleSnapshot: opts.allowStaleSnapshot,
        deferPanClustering: opts.deferPanClustering
      })
    }
  )

  // Phase 3：泛维度聚类用户显式微调覆盖（重命名 / 固定 / 拆分 / 移动成员）
  ipcMain.handle(
    'analyzed-directory/apply-pan-cluster-override',
    async (
      _event,
      params: {
        workspaceId: string | number
        rootGroupCode: string
        overrideType: UserClusterOverrideType
        targetClusterId: string
        payload?: {
          newName?: string
          pinnedMemberKeys?: string[]
          pinnedDisplayName?: string
          pinnedMediaDomain?: string
          memberKey?: string
          destinationClusterId?: string
          destinationDisplayName?: string
        }
      }
    ) => {
      const db = (databaseService as any)?.getDb?.() ?? (databaseService as any)?.db
      if (!db || !params?.rootGroupCode || !params?.targetClusterId || !params?.overrideType) {
        return { success: false }
      }
      const wsKey = String(params.workspaceId ?? 'default')
      const overrideId = `${params.overrideType}::${params.targetClusterId}::${params.payload?.memberKey ?? 'group'}`
      const ok = upsertUserClusterOverride(db, {
        workspaceId: wsKey,
        rootGroupCode: params.rootGroupCode,
        overrideId,
        overrideType: params.overrideType,
        targetClusterId: params.targetClusterId,
        payload: params.payload || {}
      })
      if (ok) {
        clearPanDimensionClusterCache()
        ;(virtualDirectoryService as any)?.invalidateDimensionGroupsCache?.()
      }
      return { success: ok, overrideId }
    }
  )

  ipcMain.handle('analyzed-directory/get-filtered-files', async (event, params: any) => {
    if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
    return await virtualDirectoryService.getFilteredFiles(params)
  })

  ipcMain.handle('analyzed-directory/get-filtered-files-paged', async (event, params: any) => {
    if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
    return await virtualDirectoryService.getFilteredFilesPaged(params)
  })
  ipcMain.handle(
    'analyzed-directory/save-directory',
    async (event, directory: any, workspaceDirectoryPath?: string) => {
      if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
      return await virtualDirectoryService.saveDirectory(directory, workspaceDirectoryPath)
    }
  )
  ipcMain.handle(
    'analyzed-directory/batch-save-directories',
    async (event, directories: any[], workspaceDirectoryPath: string) => {
      if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
      return await virtualDirectoryService.batchSaveDirectories(directories, workspaceDirectoryPath)
    }
  )
  ipcMain.handle(
    'analyzed-directory/get-saved-directories',
    async (event, workspaceDirectoryPath?: string) => {
      if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
      return await virtualDirectoryService.getSavedDirectories(workspaceDirectoryPath || '')
    }
  )

  ipcMain.handle(
    'analyzed-directory/delete-directory',
    async (event, id: string, workspaceDirectoryPath?: string) => {
      if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
      return await virtualDirectoryService.deleteDirectory(id)
    }
  )
  ipcMain.handle(
    'analyzed-directory/rename-directory',
    async (event, id: string, newName: string) => {
      if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
      return await virtualDirectoryService.renameDirectory(id, newName)
    }
  )
  ipcMain.handle('analyzed-directory/is-first', async (event, workspaceDirectoryPath?: string) => {
    if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
    return await virtualDirectoryService.isFirstVirtualDirectory(workspaceDirectoryPath || '')
  })
  ipcMain.handle('analyzed-directory/cleanup', async (event, workspaceDirectoryPath: string) => {
    if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
    return await virtualDirectoryService.cleanupVirtualDirectory(workspaceDirectoryPath)
  })
  ipcMain.handle(
    'analyzed-directory/get-analyzed-files-count',
    async (event, workspaceDirectoryPath?: string) => {
      if (!databaseService.tryEnsureInitialized()) return 0
      if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
      return await virtualDirectoryService.getAnalyzedFilesCount(workspaceDirectoryPath)
    }
  )
  ipcMain.handle('analyzed-directory/get-private-analyzed-files-count', async () => {
    if (!databaseService.tryEnsureInitialized()) return 0
    if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
    return await virtualDirectoryService.getAnalyzedFilesCount()
  })
  ipcMain.handle('analyzed-directory/find-first-hardlink', async (event, filePath: string) => {
    if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))
    const workspaceDir = await databaseService.getCurrentWorkspaceDirectory()
    const workspacePath = workspaceDir?.path
    if (!workspacePath) throw new Error(t('未设置工作目录'))
    return await virtualDirectoryService.findFirstHardlink(filePath, workspacePath)
  })
}

/**
 * 注册已分析目录（`analyzed-directory/*`）与真实目录整理（`organize-real-directory/*`）相关 IPC 处理器。
 */
export function registerVirtualDirectoryOrganizeIpc() {
  registerAnalyzedDirectoryIpc()

  // 整理真实目录相关
  ipcMain.handle(
    'organize-real-directory/export-by-vd-id',
    async (
      event,
      params: {
        virtualDirectoryId: number
        workspaceDirectoryPath: string
        virtualDirectoryName: string
      }
    ) => {
      if (!organizeRealDirectoryService) throw new Error(t('整理真实目录服务未初始化'))

      const profile = await userTierService.getProfile()
      const exportCost = (profile.computed_limits?.export_rdir_cost as number) ?? 0
      if (exportCost > 0) {
        const spendResult = await userTierService.spendFirecores(exportCost, 'spend_export_rdir', {
          reference_type: 'virtual_directory',
          reference_id: String(params.virtualDirectoryId),
          virtualDirectoryName: params.virtualDirectoryName,
          virtualDirectoryId: params.virtualDirectoryId,
          workspaceDirectoryPath: params.workspaceDirectoryPath
        })
        if (!spendResult.success) {
          return { success: false, message: spendResult.message || t('萤火不足') }
        }
      }

      const exportResult = await organizeRealDirectoryService.exportVirtualDirectoryById(
        params.virtualDirectoryId,
        params.workspaceDirectoryPath
      )
      return { success: true, statistics: exportResult }
    }
  )
  ipcMain.handle(
    'organize-real-directory/by-virtual-directory',
    async (
      event,
      params: {
        workspaceDirectoryPath: string
        savedDirectories: Array<{ id: string; name: string; filter?: any }>
      }
    ) => {
      if (!organizeRealDirectoryService) throw new Error(t('整理真实目录服务未初始化'))

      const profile = await userTierService.getProfile()
      const unitCost = (profile.computed_limits?.export_rdir_cost as number) ?? 0
      if (unitCost > 0) {
        const count = params.savedDirectories?.length || 1
        const totalCost = unitCost * count
        const vdIds = (params.savedDirectories || []).map((d: any) => d.id).join(',')
        const vdName = params.savedDirectories?.[0]?.name || ''
        const spendResult = await userTierService.spendFirecores(totalCost, 'spend_export_rdir', {
          reference_type: 'virtual_directory',
          reference_id: vdIds,
          virtualDirectoryName: vdName,
          virtualDirectoryIds: vdIds,
          workspaceDirectoryPath: params.workspaceDirectoryPath
        })
        if (!spendResult.success) {
          return { success: false, message: spendResult.message || t('萤火不足') }
        }
      }

      return await organizeRealDirectoryService.organizeByVirtualDirectory(
        params.workspaceDirectoryPath,
        params.savedDirectories as any
      )
    }
  )
  ipcMain.handle('organize-real-directory/get-preview', async (event, params: any) => {
    if (!organizeRealDirectoryService) throw new Error(t('整理真实目录服务未初始化'))
    return await organizeRealDirectoryService.getOrganizePreview(
      params.workspaceDirectoryPath,
      params.savedDirectories
    )
  })
  ipcMain.handle('organize-real-directory/open-directory', async (event, directoryPath: string) => {
    if (!organizeRealDirectoryService) throw new Error(t('整理真实目录服务未初始化'))
    return await organizeRealDirectoryService.openOrganizedDirectory(directoryPath)
  })
  ipcMain.handle(
    'organize-real-directory/delete-all-virtual-directories',
    async (event, workspaceDirectoryPath: string) => {
      if (!organizeRealDirectoryService) throw new Error(t('整理真实目录服务未初始化'))
      return await organizeRealDirectoryService.deleteAllVirtualDirectories(workspaceDirectoryPath)
    }
  )
  ipcMain.handle(
    'organize-real-directory/get-saved-virtual-directories',
    async (event, workspaceDirectoryPath: string) => {
      if (!organizeRealDirectoryService) throw new Error(t('整理真实目录服务未初始化'))
      return await organizeRealDirectoryService.getSavedVirtualDirectories(workspaceDirectoryPath)
    }
  )
  ipcMain.handle(
    'organize-real-directory/get-analyzed-files',
    async (event, workspaceDirectoryPath: string, selectedFileIds?: number[]) => {
      if (!organizeRealDirectoryService) throw new Error(t('整理真实目录服务未初始化'))
      return await organizeRealDirectoryService.getLightweightWorkspaceFiles(
        workspaceDirectoryPath,
        selectedFileIds
      )
    }
  )

  ipcMain.handle(
    'organize-real-directory/get-lightweight-files',
    async (event, workspaceDirectoryPath: string, selectedFileIds?: number[], limit?: number) => {
      if (!organizeRealDirectoryService) throw new Error(t('整理真实目录服务未初始化'))
      return await organizeRealDirectoryService.getLightweightWorkspaceFiles(
        workspaceDirectoryPath,
        selectedFileIds,
        limit
      )
    }
  )

  ipcMain.handle(
    'organize-real-directory/get-analyzed-count',
    async (event, workspaceDirectoryPath: string) => {
      if (!organizeRealDirectoryService) throw new Error(t('整理真实目录服务未初始化'))
      return organizeRealDirectoryService.getWorkspaceAnalyzedFileCount(workspaceDirectoryPath)
    }
  )

  /** 整理会话文件特征池化缓存 (避免搜索交互时反复扫 SQLite 与重算语义向量，容量 10 条工作区记录) */
  const fileTagsSessionCache = new Map<
    string,
    Record<number, Array<{ code: string; weight: number }>>
  >()
  const fileVectorSessionCache = new Map<string, number[]>()
  const extensionCountsSessionCache = new Map<string, Record<string, number>>()

  ipcMain.handle(
    'organize-real-directory/match-perspectives-and-structures',
    async (event, request: MatchPerspectivesRequest) => {
      const rawProfile = ConfigOrchestrator.getInstance().getValue<string>('AI_EMBEDDING_PROFILE')
      const activeProfile: 'bekko_384' | 'gemma_512' =
        request.aiProfile || (rawProfile === 'gemma_unified' ? 'gemma_512' : 'bekko_384')

      let fileTags: Record<number, Array<{ code: string; weight: number }>> | undefined =
        request.injectedFileTags as
          | Record<number, Array<{ code: string; weight: number }>>
          | undefined
      // 缓存键必须覆盖全量 fileId：旧键只取「数量 + 首 + 尾」，用户在中段替换文件时
      // 键完全不变，会直接命中上一批的标签，表现为「推荐批次与当前待整理文件不匹配」。
      let fileIdFingerprint = ''
      if (request.fileIds && request.fileIds.length > 0) {
        let hash = 0x811c9dc5
        for (const id of request.fileIds) {
          hash ^= id & 0xffffffff
          hash = Math.imul(hash, 0x01000193) >>> 0
        }
        fileIdFingerprint = `${request.fileIds.length}:${hash.toString(16)}`
      }
      const cacheKey = fileIdFingerprint ? `${request.workspaceId || 0}:${fileIdFingerprint}` : ''

      if (!fileTags && cacheKey && fileTagsSessionCache.has(cacheKey)) {
        fileTags = fileTagsSessionCache.get(cacheKey)
      } else if (!fileTags && request.fileIds && request.fileIds.length > 0) {
        fileTags = {}
        try {
          const db = databaseService.db
          if (db) {
            const chunkSize = 500
            for (let i = 0; i < request.fileIds.length; i += chunkSize) {
              const chunk = request.fileIds.slice(i, i + chunkSize)
              const placeholders = chunk.map(() => '?').join(',')
              const rows = db
                .prepare(
                  `
                SELECT
                  wf.id AS file_id,
                  ftr.tag_code AS code,
                  ftr.confidence AS weight
                FROM file_tag_relations ftr
                INNER JOIN workspace_files wf ON ftr.file_fingerprint = wf.file_fingerprint
                WHERE wf.id IN (${placeholders})
              `
                )
                .all(...chunk) as Array<{
                file_id: number
                code: string
                weight: number | null
              }>

              for (const row of rows) {
                if (!fileTags[row.file_id]) {
                  fileTags[row.file_id] = []
                }
                fileTags[row.file_id].push({
                  code: row.code,
                  weight: typeof row.weight === 'number' ? row.weight : 1.0
                })
              }
              if (i + chunkSize < request.fileIds.length) {
                await yieldToEventLoop()
              }
            }
            if (cacheKey) {
              if (fileTagsSessionCache.size >= 10) {
                const firstKey = fileTagsSessionCache.keys().next().value
                if (firstKey) fileTagsSessionCache.delete(firstKey)
              }
              fileTagsSessionCache.set(cacheKey, fileTags)
            }
          }
        } catch (err) {
          logger.warn(LogCategory.FILE_ORGANIZATION, '[IPC] 获取文件受控标签失败，降级为空:', err)
        }
      }

      const matchService = IdentityMatchService.getInstance()
      // 文件语义向量通道：读 `files.canonical_text`（分析期已拼好的匹配串），
      // 经与烘焙脚本严格同算法的确定性语义投影生成聚合向量。
      // 维度跟当前 Profile 严格一致（classic_light/bekko -> 384，gemma_unified -> 512），
      // 两套引擎各有独立的烘焙向量矩阵，禁止跨维度复用。
      const vectorCacheKey = cacheKey ? `${cacheKey}:${activeProfile}` : ''
      let fileVector: number[] | undefined
      const cachedVector = vectorCacheKey ? fileVectorSessionCache.get(vectorCacheKey) : undefined
      if (cachedVector) {
        fileVector = cachedVector.slice()
      } else {
        fileVector = await buildAggregateCanonicalVector(
          request.fileIds,
          activeProfile === 'gemma_512' ? 512 : 384
        )
        if (vectorCacheKey && fileVector && fileVector.length > 0) {
          if (!fileVectorSessionCache.has(vectorCacheKey) && fileVectorSessionCache.size >= 10) {
            const firstKey = fileVectorSessionCache.keys().next().value
            if (firstKey !== undefined) fileVectorSessionCache.delete(firstKey)
          }
          fileVectorSessionCache.set(vectorCacheKey, fileVector.slice())
        }
      }

      let extensionCounts: Record<string, number> | undefined
      const cachedExtensionCounts = cacheKey ? extensionCountsSessionCache.get(cacheKey) : undefined
      if (cachedExtensionCounts) {
        extensionCounts = { ...cachedExtensionCounts }
      } else {
        extensionCounts = await buildExtensionCounts(request.fileIds)
        if (cacheKey && extensionCounts && Object.keys(extensionCounts).length > 0) {
          if (
            !extensionCountsSessionCache.has(cacheKey) &&
            extensionCountsSessionCache.size >= 10
          ) {
            const firstKey = extensionCountsSessionCache.keys().next().value
            if (firstKey !== undefined) extensionCountsSessionCache.delete(firstKey)
          }
          extensionCountsSessionCache.set(cacheKey, { ...extensionCounts })
        }
      }
      const matchResult = await matchService.matchPerspectivesAndStructures({
        ...request,
        aiProfile: activeProfile,
        injectedFileTags: fileTags,
        injectedFileVector: fileVector,
        injectedExtensionCounts: extensionCounts
      })

      // 决策模型灰区精排（身份蓝图匹配工作流目录）：仅在决策引擎就绪且存在候选灰区时触发，严格 Fail-Closed
      if (matchResult.recommendedStructures.length >= 2) {
        try {
          const decisionRuntime = getDecisionRuntimeSingleton()
          if (decisionRuntime.isReady()) {
            const tagCountMap = new Map<string, number>()
            for (const tags of Object.values(fileTags)) {
              for (const t of tags) {
                tagCountMap.set(t.code, (tagCountMap.get(t.code) ?? 0) + (t.weight || 1))
              }
            }
            const topFileTags = Array.from(tagCountMap.entries())
              .sort((a, b) => b[1] - a[1])
              .slice(0, 12)
              .map(([code]) => code)

            let sampledFileNames: string[] = []
            const db = databaseService.db
            if (db && Array.isArray(request.fileIds) && request.fileIds.length > 0) {
              const sampleIds = request.fileIds.slice(0, 10)
              const placeholders = sampleIds.map(() => '?').join(',')
              const nameRows = db
                .prepare(`SELECT name FROM workspace_files WHERE id IN (${placeholders})`)
                .all(...sampleIds) as Array<{ name: string | null }>
              sampledFileNames = nameRows
                .map(r => (typeof r.name === 'string' ? r.name.trim() : ''))
                .filter(Boolean)
            }

            const arb = await arbitratePerspectiveBlueprintWithDecision(
              decisionRuntime.cachingPort,
              {
                naturalLanguagePrompt: request.naturalLanguagePrompt,
                selectedIdentityIds: request.selectedIdentityIds,
                extensionCounts,
                topFileTags,
                sampledFileNames,
                candidates: matchResult.recommendedStructures.map(s => ({
                  templateId: s.templateId,
                  name: s.name,
                  templateType: s.templateType,
                  paths: s.paths,
                  score: s.score,
                  rationale: s.rationale,
                  targetIdentities: s.targetIdentities
                })),
                language: request.language
              },
              { timeoutMs: 800 }
            )

            if (arb.applied && Object.keys(arb.scoreOverrides).length > 0) {
              const updatedAll = matchResult.allStructures
                .map(item => {
                  const override = arb.scoreOverrides[item.templateId]
                  return override !== undefined ? { ...item, score: override } : item
                })
                .sort((a, b) => b.score - a.score)
              matchResult.allStructures = updatedAll
              matchResult.recommendedStructures = updatedAll.slice(0, 12)
              logger.info(
                LogCategory.FILE_ORGANIZATION,
                `[IPC][IdentityBlueprintDecision] 灰区精排生效 (${arb.elapsedMs}ms, candidates=${arb.candidateCount}, action=${arb.action ?? 'none'}, winner=${arb.winningTemplateId ?? 'none'}, conf=${(arb.confidence ?? 0).toFixed(3)})`
              )
            }
          }
        } catch (err) {
          logger.debug(
            LogCategory.FILE_ORGANIZATION,
            `[IPC][IdentityBlueprintDecision] 灰区精排跳过（保持原排序）: ${err instanceof Error ? err.message : String(err)}`
          )
        }
      }

      return matchResult
    }
  )

  ipcMain.handle(
    'organize-real-directory/calculate-file-paths-cosine',
    async (event, request: CalculateFilePathsCosineRequest & { force?: boolean }) => {
      // 整理容量：记录大文件数日志，遵从用户选择权继续执行余弦打分计算（不硬阻断用户）
      let candidateCount = request.fileIds?.length
      if (candidateCount === undefined && request.workspaceId && organizeRealDirectoryService) {
        candidateCount = organizeRealDirectoryService.getWorkspaceAnalyzedFileCount(
          request.workspaceId
        )
      }
      const capacityLimit =
        ConfigOrchestrator.getInstance().getValue<number>('ORGANIZE_CAPACITY_LIMIT') ??
        DEFAULT_ORGANIZE_CAPACITY_LIMIT
      if (candidateCount !== undefined && candidateCount > capacityLimit) {
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          '[IPC] calculate-file-paths-cosine: 待计算文件数超出推荐上限，遵从用户选择继续执行余弦打分',
          {
            candidateCount,
            limit: capacityLimit,
            force: request.force
          }
        )
      }

      const taskId =
        typeof request.taskId === 'string' && request.taskId.trim().length > 0
          ? request.taskId.trim()
          : crypto.randomUUID()
      const epoch = ++globalTaskEpochCounter
      const abortController = new AbortController()
      ensureWebContentsTaskCleanupBound(event.sender)

      // 算力租约运行态连续持有、进入 pause 显式释放、resume 重新获取（配 5 分钟无心跳 watchdog 强制释放）
      // @pitfall: 运行态连续持有算力租约，仅在进入 pause 时释放并在 resume 时重获（finally 必释放） | 禁改后果：暂停饥饿或逐片启停抖动 | 详见 docs/specs/organize-unbounded-batch-pipeline-and-virtualization-spec.md
      let releaseLease: (() => void) | null = null
      const LEASE_WATCHDOG_MS = 5 * 60 * 1000
      let leaseWatchdogTimer: ReturnType<typeof setTimeout> | null = null

      const clearLeaseWatchdog = () => {
        if (leaseWatchdogTimer) {
          clearTimeout(leaseWatchdogTimer)
          leaseWatchdogTimer = null
        }
      }

      const safeReleaseLease = () => {
        clearLeaseWatchdog()
        if (releaseLease) {
          const fn = releaseLease
          releaseLease = null
          try {
            fn()
          } catch {
            /* 忽略重复释放 */
          }
        }
      }

      const armLeaseWatchdog = () => {
        clearLeaseWatchdog()
        leaseWatchdogTimer = setTimeout(() => {
          logger.warn(
            LogCategory.FILE_ORGANIZATION,
            `[IPC] calculate-file-paths-cosine 连续 5 分钟无批次心跳，看门狗强制释放算力租约 (taskId=${taskId})`
          )
          safeReleaseLease()
        }, LEASE_WATCHDOG_MS)
        leaseWatchdogTimer.unref?.()
      }

      const acquireLeaseSafely = async (phase: 'start' | 'resume') => {
        if (releaseLease) return
        try {
          releaseLease = await analysisQueueService.acquireComputeYieldLease(
            `calculate-file-paths-cosine:${taskId}`
          )
          armLeaseWatchdog()
        } catch (err) {
          logger.warn(
            LogCategory.FILE_ORGANIZATION,
            `[IPC] calculate-file-paths-cosine ${phase} 获取算力租约失败，降级继续执行 (taskId=${taskId}):`,
            err
          )
        }
      }

      const taskRecord: OrganizeTaskRecord = {
        taskId,
        ownerWebContentsId: event.sender?.id ?? -1,
        workspaceId: request.workspaceId,
        vdirId: request.vdirId,
        epoch,
        status: 'running',
        abortController,
        resumeResolve: null,
        onPause: () => {
          safeReleaseLease()
        },
        onResume: async () => {
          await acquireLeaseSafely('resume')
        }
      }
      organizeTaskRegistry.set(taskId, taskRecord)

      const waitIfPaused = async () => {
        while (taskRecord.status === 'paused' && !abortController.signal.aborted) {
          await new Promise<void>(resolve => {
            taskRecord.resumeResolve = resolve
          })
        }
      }

      const hasVaultScope =
        request.workspaceId !== undefined &&
        typeof request.vdirId === 'number' &&
        Number.isFinite(request.vdirId)
      const prevActiveGen = hasVaultScope
        ? activeOrganizePreviewByVdir.get(request.vdirId!)
        : undefined
      const activeRunSeq = hasVaultScope
        ? recentDecisionTraceVault.bumpRunSeq(request.workspaceId!, request.vdirId!)
        : undefined
      if (hasVaultScope && activeRunSeq !== undefined) {
        recentDecisionTraceVault.pinTask(taskId)
        const currentGen: ActiveOrganizePreviewGeneration = {
          taskId,
          runSeq: activeRunSeq,
          workspaceId: request.workspaceId!,
          vdirId: request.vdirId!,
          completed: false
        }
        activeOrganizePreviewByVdir.set(request.vdirId!, currentGen)
      }

      let organizePreviewSucceeded = false
      await acquireLeaseSafely('start')
      try {
        const result = await organizeVectorMatchOrchestrator.execute(
          { ...request, taskId },
          (currentStep, totalSteps, message) => {
            safeSendToWebContents(event.sender, 'virtual-directory/reorganize-progress', {
              taskId,
              currentStep,
              totalSteps,
              message
            })
          },
          {
            taskId,
            signal: abortController.signal,
            waitIfPaused,
            tipAdapterStore: getMainTipAdapterSidecarStore(),
            userFeedbackStore: getMainUserFeedbackStore(),
            onDecisionTraces:
              hasVaultScope && activeRunSeq !== undefined
                ? entries => {
                    for (const entry of entries) {
                      recentDecisionTraceVault.put(
                        {
                          workspaceId: request.workspaceId!,
                          vdirId: request.vdirId!,
                          fileId: entry.fileId
                        },
                        {
                          taskId,
                          runSeq: activeRunSeq,
                          recommendedFolder: entry.recommendedFolder,
                          serializedTrace: entry.serializedTrace
                        }
                      )
                    }
                  }
                : undefined,
            onStreamProgress: progress => {
              if (releaseLease) armLeaseWatchdog()
              safeSendToWebContents(
                event.sender,
                'organize-real-directory/cosine-progress',
                progress
              )
            }
          }
        )
        if (taskRecord.status === 'running') {
          taskRecord.status = 'completed'
        }
        organizePreviewSucceeded = !abortController.signal.aborted
        if (hasVaultScope && organizePreviewSucceeded) {
          const activeNow = activeOrganizePreviewByVdir.get(request.vdirId!)
          if (activeNow?.taskId === taskId) {
            activeNow.completed = true
          }
        }
        return result
      } finally {
        if (hasVaultScope) {
          recentDecisionTraceVault.releaseTask(taskId)
          if (
            (!organizePreviewSucceeded || abortController.signal.aborted) &&
            activeOrganizePreviewByVdir.get(request.vdirId!)?.taskId === taskId
          ) {
            if (prevActiveGen?.completed) {
              activeOrganizePreviewByVdir.set(request.vdirId!, prevActiveGen)
            } else {
              activeOrganizePreviewByVdir.delete(request.vdirId!)
            }
          }
        }
        safeReleaseLease()
        wakePausedTask(taskRecord)
        releaseTask(taskId, epoch)
      }
    }
  )

  ipcMain.handle('organize-real-directory/pause-cosine', async (_event, taskId: string) => {
    const rec = organizeTaskRegistry.get(taskId)
    if (!rec || rec.status !== 'running') {
      return { success: false }
    }
    rec.status = 'paused'
    rec.onPause?.()
    return { success: true }
  })

  ipcMain.handle('organize-real-directory/resume-cosine', async (_event, taskId: string) => {
    const rec = organizeTaskRegistry.get(taskId)
    if (!rec || rec.status !== 'paused') {
      return { success: false }
    }
    rec.status = 'running'
    await rec.onResume?.()
    wakePausedTask(rec)
    return { success: true }
  })

  ipcMain.handle('organize-real-directory/cancel-cosine', async (_event, taskId: string) => {
    const ok = cancelOrganizeTask(taskId)
    return { success: ok }
  })

  ipcMain.handle('organize-real-directory/cancel-smart-cluster', async (_event, taskId: string) => {
    const ok = cancelOrganizeTask(taskId)
    return { success: ok }
  })

  ipcMain.handle(
    'virtual-directory/commit-delta',
    async (_event, payload: VirtualDirectoryDeltaCommitPayload) => {
      if (!payload || !Number.isFinite(payload.virtualDirectoryId)) {
        return { success: false }
      }
      void enqueueVirtualDirectoryDelta(payload).catch(err => {
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          `[IPC] virtual-directory/commit-delta 落库失败 (vdirId=${payload.virtualDirectoryId}):`,
          err
        )
      })
      return { success: true }
    }
  )

  ipcMain.handle('virtual-directory/flush', async (_event, virtualDirectoryId?: number) => {
    if (typeof virtualDirectoryId === 'number' && Number.isFinite(virtualDirectoryId)) {
      await flushVirtualDirectoryDelta(virtualDirectoryId)
    } else {
      await flushAllPendingVirtualDirectoryDeltas(3000)
    }
    return { success: true }
  })

  if (!beforeQuitDeltaFlushRegistered && typeof app?.on === 'function') {
    beforeQuitDeltaFlushRegistered = true
    registerBeforeQuitDeltaFlush(app, 3000)
  }

  ipcMain.handle(
    'organize-real-directory/smart-cluster-hac',
    async (
      event,
      params: {
        taskId?: string
        workspaceId?: number
        workspaceDirectoryPath?: string
        fileIds?: number[]
        prompt?: string
        distanceThreshold?: number
        maxLeafSize?: number
        maxDepth?: number
        maxRootDirectories?: number
        maxSubdirectories?: number
        similarityThreshold?: number
        clusteringMode?: 'precise' | 'balanced' | 'complete'
        constraints?: {
          mustLink: Array<[string, string]>
          cannotLink: Array<[string, string]>
        }
        force?: boolean
      }
    ) => {
      const startTime = Date.now()
      if (!virtualDirectoryService) throw new Error(t('虚拟目录服务未初始化'))

      let wsId = params.workspaceId
      if (!wsId && params.workspaceDirectoryPath) {
        const ws = await databaseService.findRootWorkspaceDirectory(params.workspaceDirectoryPath)
        if (ws) wsId = ws.id
      }

      if (!wsId) {
        return {
          success: false,
          summary: t('缺少工作区 ID'),
          directories: [],
          durationMs: 0
        }
      }

      // 整理容量：记录大文件数日志，遵从用户选择权继续执行智能聚类（不硬阻断用户）
      let fileCount = params.fileIds?.length
      if (fileCount === undefined && organizeRealDirectoryService) {
        fileCount = organizeRealDirectoryService.getWorkspaceAnalyzedFileCount(wsId)
      }
      const capacityLimit =
        ConfigOrchestrator.getInstance().getValue<number>('ORGANIZE_CAPACITY_LIMIT') ??
        DEFAULT_ORGANIZE_CAPACITY_LIMIT
      if (fileCount !== undefined && fileCount > capacityLimit) {
        logger.warn(
          LogCategory.FILE_ORGANIZATION,
          '[IPC] smart-cluster-hac: 待整理文件数超出推荐上限，遵从用户选择继续执行智能聚类',
          {
            wsId,
            fileCount,
            limit: capacityLimit,
            force: params.force
          }
        )
      }

      const taskId =
        params.taskId && params.taskId.trim().length > 0
          ? params.taskId.trim()
          : `smart-cluster-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`
      const epoch = ++globalTaskEpochCounter
      const abortController = new AbortController()
      const taskRec: OrganizeTaskRecord = {
        taskId,
        ownerWebContentsId: event?.sender?.id ?? -1,
        workspaceId: wsId,
        epoch,
        status: 'running',
        abortController,
        resumeResolve: null,
        onCancel: () => {
          if (taskRec.sessionId) {
            return omniService.deleteClusterSession(taskRec.sessionId).then(() => undefined)
          }
        }
      }
      if (organizeTaskRegistry.has(taskId)) {
        cancelOrganizeTask(taskId)
      }
      organizeTaskRegistry.set(taskId, taskRec)
      if (event?.sender) {
        ensureWebContentsTaskCleanupBound(event.sender)
      }

      let batchSeq = 0
      try {
        const outcome = await analysisQueueService.withComputeYieldLease('smart-cluster-hac', () =>
          virtualDirectoryService.generateHACClusterSchemeWithMeta(
            wsId,
            params.fileIds,
            params.prompt,
            {
              distanceThreshold: params.distanceThreshold,
              maxLeafSize: params.maxLeafSize,
              maxDepth: params.maxDepth,
              maxRootDirectories: params.maxRootDirectories,
              maxSubdirectories: params.maxSubdirectories,
              similarityThreshold: params.similarityThreshold,
              clusteringMode: params.clusteringMode,
              constraints: params.constraints,
              signal: abortController.signal,
              prewarmTriggerThreshold: 24,
              prewarmBatchSize: 0,
              onSessionCreated: sid => {
                taskRec.sessionId = sid
              },
              onProgress: progress => {
                batchSeq += 1
                if (event?.sender) {
                  safeSendToWebContents(
                    event.sender,
                    'organize-real-directory/smart-cluster-progress',
                    {
                      taskId,
                      batchSeq,
                      phase: progress.phase,
                      completed: progress.completed,
                      total: progress.total
                    }
                  )
                }
              }
            }
          )
        )

        if (!outcome || !outcome.ok) {
          const failureReason: SmartClusteringFailureReason =
            outcome && !outcome.ok ? outcome.failureReason : 'engine_error'
          const resumable = outcome && !outcome.ok ? Boolean(outcome.resumable) : false
          const jitProgress = outcome && !outcome.ok ? outcome.jitProgress : undefined
          return {
            success: false,
            summary: resolveSmartClusterFailureSummary(failureReason, jitProgress),
            failureReason,
            resumable,
            jitProgress,
            directories: [],
            durationMs: Date.now() - startTime
          }
        }

        const scheme = outcome.scheme
        taskRec.status = 'completed'
        return {
          success: true,
          summary: scheme.summary,
          directories: scheme.directories || [],
          intentConfig: (scheme as any).intentConfig ?? null,
          durationMs: Date.now() - startTime
        }
      } finally {
        releaseTask(taskId, epoch)
      }
    }
  )

  // V3 §4.2：两段式可选一键 AI 润色目录名（严格纯重命名，骨架 < 4KB，后置安全清洗）
  ipcMain.handle(
    'organize-real-directory/polish-cluster-names',
    async (
      _event,
      params: {
        directories: Array<{
          id: string
          parentId: string
          currentName: string
          fileCount: number
          topKeywords?: string[]
          sampleFileNames?: string[]
        }>
        prompt?: string
        excludedDirIds?: string[]
      }
    ) => {
      return analysisQueueService.withComputeYieldLease('polish-cluster-names', async () => {
        const { polishClusterDirectoryNames } =
          await import('@pro/smart-clustering/cluster-name-polisher')
        return polishClusterDirectoryNames({
          directories: params?.directories || [],
          prompt: params?.prompt,
          excludedDirIds: params?.excludedDirIds || []
        })
      })
    }
  )
}
