import { BrowserWindow } from 'electron'
import { LogCategory, logger } from '@firefly/shared'
import type {
  AnalysisQueueItem,
  AnalysisQueueSnapshot,
  AnalysisStats,
  QueueLifecyclePhase,
  VideoBackfillSnapshot,
  WarmupHintCode
} from '@firefly/types'
import { t } from '@app/languages'
import {
  broadcastToRenderers,
  createBroadcastCoalescer,
  DEFAULT_BROADCAST_WINDOW_MS,
  GLOBAL_BROADCAST_BUCKET,
  type BroadcastCoalescer
} from '@pro/perf/broadcast'
import { databaseService } from '../database/database-service'
import { QueueManager, type QueueUpdateHint } from './queue-manager'

export const ANALYSIS_QUEUE_CHANNEL = 'analysis-queue-updated'
export const ANALYSIS_QUEUE_BUCKET_KIND = 'analysis-queue'
export const MAX_TERMINAL_DELTAS_PER_BUCKET = 500
export const MAX_DELTA_ITEMS_PER_BUCKET = 500
const OVERFLOW_WARN_THROTTLE_MS = 5000

export interface QueueMetaPatch {
  running: boolean
  status?: string
  activeRunningWorkspaceId: number | null
  runningWorkspaceStack: number[]
  /** 显式 null 表示清空已有值（防止 JSON 丢弃 undefined 导致前端残留旧态） */
  currentItemId?: number | null
  currentAnalyzingItem?: AnalysisQueueItem | null
  lifecyclePhase?: QueueLifecyclePhase
  warmupHintCode?: WarmupHintCode | null
  videoBackfill?: VideoBackfillSnapshot
}

export interface AnalysisItemDelta {
  id: number
  workspaceId?: number | string | null
  status: 'pending' | 'analyzing' | 'completed' | 'failed'
  progress: number
  stage?: number
  analysisStage?: number
  analysisStats?: AnalysisStats
  /** 显式 null 表示清除历史降级/错误状态（如失败项重试回 pending） */
  analysisStatus?: 'analysis_degraded' | null
  degradedMetadata?: Record<string, unknown> | null
  error?: string | null
  fromCache?: boolean
  updatedAt: number
}

export interface AnalysisTerminalDelta {
  id: number
  path: string
  workspaceId?: number | string | null
  status: 'completed' | 'failed'
  error?: string
  updatedAt: number
  isDirectory?: boolean
  itemType?: 'file' | 'directory'
}

export type AnalysisQueueUpdatePayload =
  | {
      channel: typeof ANALYSIS_QUEUE_CHANNEL
      frameType: 'full'
      wsId: string
      seq: number
      snapshotSeq: number
      resyncRequired?: boolean
      snapshot: AnalysisQueueSnapshot
      terminalDeltas: AnalysisTerminalDelta[]
    }
  | {
      channel: typeof ANALYSIS_QUEUE_CHANNEL
      frameType: 'delta'
      wsId: string
      seq: number
      snapshotSeq: number
      resyncRequired?: boolean
      metaPatch: QueueMetaPatch
      addedItems?: AnalysisQueueItem[]
      removedIds?: number[]
      itemDeltas: AnalysisItemDelta[]
      terminalDeltas: AnalysisTerminalDelta[]
    }

interface BucketDeltaBuffer {
  /** 同窗口 full 优先覆盖 delta（不变量 #1） */
  forceFull: boolean
  /** 本窗口显式触发过 delta（含纯控制面 metaPatch 更新），防止无 itemDeltas 时误降级为 full */
  hasExplicitDelta: boolean
  pendingItemDeltas: Map<number, AnalysisItemDelta>
  pendingAddedItems: Map<number, AnalysisQueueItem>
  pendingRemovedIds: Set<number>
  pendingTerminalDeltas: AnalysisTerminalDelta[]
  resyncRequired: boolean
  lastWarnAt: number
}

export type FrontendNotifyType = 'info' | 'success' | 'warning' | 'error'

export interface AnalysisItemStatusExtra {
  analysisStats?: AnalysisStats
  fromCache?: boolean
  analysisStage?: number
  /** 结构化超时标记（由 classifyAnalysisError / isTimeoutError 产生，严禁中文文案匹配） */
  isTimeout?: boolean
  /** 视频视觉分析预算降级标记与诊断元数据（Spec v1.7.3 §2.4.2，严禁写入 completed） */
  analysisStatus?: 'analysis_degraded'
  degradedMetadata?: {
    perceive_timeout_sec: number | null
    asr_est_sec: number
    degraded_reason: 'pre_elapsed' | 'budget_structural'
  }
}

export type FrontendNotifyFn = (
  type: FrontendNotifyType,
  message: string,
  sticky?: boolean,
  id?: string,
  autoClose?: number,
  action?: any
) => void | Promise<void>

/**
 * 分析队列状态写回与渲染进程通知分发器。
 *
 * 通过惰性 Getter 读取 QueueManager 与完整 Snapshot，避免构造函数执行期
 * `queueManager` 尚未初始化导致的 `undefined` 绑定漏洞。
 *
 * 双轨协议（B1 / J-01）：
 * - 快照轨（snapshot）：保留全量运行期队列项（严禁自动剔除终态项）兜底展示；
 * - 增量轨（terminalDeltas）：按 (wsId, kind) 分桶缓冲终态事件，随合帧广播向全部
 *   活跃窗口发送完成后按帧一次性清空；崩溃/重载兜底依赖 queue-manager 持久化状态或上层幂等/重试。
 */
export class AnalysisWriteDispatcher {
  private coalescer: BroadcastCoalescer
  private bucketBuffers = new Map<string, BucketDeltaBuffer>()
  private seqByBucket = new Map<string, number>()
  private globalSnapshotSeq = 0

  constructor(
    private getQueueManager: () => QueueManager | undefined,
    private getSnapshot: () => AnalysisQueueSnapshot,
    private customNotifyFrontend?: FrontendNotifyFn,
    windowMs: number = DEFAULT_BROADCAST_WINDOW_MS,
    private canAcceptAnalyzingUpdate?: (workspaceId?: number) => boolean,
    private getMetaSnapshot?: () => QueueMetaPatch
  ) {
    this.coalescer = createBroadcastCoalescer({
      windowMs,
      logger: {
        warn: (message, error) => logger.warn(LogCategory.MAIN, message, error)
      },
      send: (_channel, rawPayload) => {
        const payload = rawPayload as AnalysisQueueUpdatePayload
        this.sendAndConsumeBucket(payload.wsId, payload)
      }
    })
  }

  private nextBucketSeq(wsKey: string): number {
    const next = (this.seqByBucket.get(wsKey) ?? 0) + 1
    this.seqByBucket.set(wsKey, next)
    return next
  }

  private buildMetaPatch(snapshot: AnalysisQueueSnapshot): QueueMetaPatch {
    const snapAny = snapshot as any
    return {
      running: Boolean(snapshot.running),
      ...(snapAny.status !== undefined ? { status: snapAny.status } : {}),
      activeRunningWorkspaceId: snapshot.activeRunningWorkspaceId ?? null,
      runningWorkspaceStack: Array.isArray(snapshot.runningWorkspaceStack)
        ? snapshot.runningWorkspaceStack.slice()
        : [],
      currentItemId: snapAny.currentItemId ?? snapshot.currentAnalyzingItem?.id ?? null,
      currentAnalyzingItem: snapshot.currentAnalyzingItem ?? null,
      ...(snapshot.lifecyclePhase !== undefined ? { lifecyclePhase: snapshot.lifecyclePhase } : {}),
      warmupHintCode: snapshot.warmupHintCode ?? null,
      ...(snapshot.videoBackfill !== undefined ? { videoBackfill: snapshot.videoBackfill } : {})
    }
  }

  private buildPayloadForBucket(wsKey: string, seq?: number): AnalysisQueueUpdatePayload {
    const buf = this.getOrCreateBucketBuffer(wsKey)
    const bucketSeq = seq ?? this.nextBucketSeq(wsKey)
    this.globalSnapshotSeq += 1

    const hasIncremental =
      buf.pendingItemDeltas.size > 0 ||
      buf.pendingAddedItems.size > 0 ||
      buf.pendingRemovedIds.size > 0

    // 不变量 #1：同窗口 full 优先覆盖 delta；无任何增量或显式 delta 时默认下发 full
    if (buf.forceFull || (!hasIncremental && !buf.hasExplicitDelta)) {
      const snapshot = this.getSnapshot()
      return {
        channel: ANALYSIS_QUEUE_CHANNEL,
        frameType: 'full',
        wsId: wsKey,
        seq: bucketSeq,
        snapshotSeq: this.globalSnapshotSeq,
        ...(buf.resyncRequired ? { resyncRequired: true } : {}),
        snapshot,
        terminalDeltas: buf.pendingTerminalDeltas.slice()
      }
    }

    // 仅在 full 帧调用完整 getSnapshot()；delta 帧优先走轻量 getMetaSnapshot() 避免 O(N) 拷贝
    const metaPatch = this.getMetaSnapshot
      ? this.getMetaSnapshot()
      : this.buildMetaPatch(this.getSnapshot())
    const addedItems = Array.from(buf.pendingAddedItems.values())
    const removedIds = Array.from(buf.pendingRemovedIds.values())
    const itemDeltas = Array.from(buf.pendingItemDeltas.values())
    return {
      channel: ANALYSIS_QUEUE_CHANNEL,
      frameType: 'delta',
      wsId: wsKey,
      seq: bucketSeq,
      snapshotSeq: this.globalSnapshotSeq,
      ...(buf.resyncRequired ? { resyncRequired: true } : {}),
      metaPatch,
      ...(addedItems.length > 0 ? { addedItems } : {}),
      ...(removedIds.length > 0 ? { removedIds } : {}),
      itemDeltas,
      terminalDeltas: buf.pendingTerminalDeltas.slice()
    }
  }

  private getBucketKey(wsId?: string | number | null): string {
    return wsId !== undefined && wsId !== null && wsId !== ''
      ? String(wsId)
      : GLOBAL_BROADCAST_BUCKET
  }

  private getOrCreateBucketBuffer(wsKey: string): BucketDeltaBuffer {
    let buf = this.bucketBuffers.get(wsKey)
    if (!buf) {
      buf = {
        forceFull: false,
        hasExplicitDelta: false,
        pendingItemDeltas: new Map(),
        pendingAddedItems: new Map(),
        pendingRemovedIds: new Set(),
        pendingTerminalDeltas: [],
        resyncRequired: false,
        lastWarnAt: 0
      }
      this.bucketBuffers.set(wsKey, buf)
    }
    return buf
  }

  private upgradeBucketToFull(buf: BucketDeltaBuffer, markResyncIfNoWindow: boolean): void {
    buf.forceFull = true
    buf.hasExplicitDelta = false
    buf.pendingItemDeltas.clear()
    buf.pendingAddedItems.clear()
    buf.pendingRemovedIds.clear()
    if (markResyncIfNoWindow && this.getAliveWindows().length === 0) {
      buf.resyncRequired = true
    }
  }

  private recordIncrementalHint(wsKey: string, hint: QueueUpdateHint): void {
    const buf = this.getOrCreateBucketBuffer(wsKey)
    const hasIncremental = Boolean(
      hint.itemDelta ||
      (hint.addedItems && hint.addedItems.length > 0) ||
      (hint.removedIds && hint.removedIds.length > 0)
    )

    if (hint.frameType === 'full' || (!hasIncremental && hint.frameType !== 'delta')) {
      // 不变量 #1：full 优先覆盖 delta，清空待发增量
      this.upgradeBucketToFull(buf, false)
      return
    }

    // 已经升级为 full 的桶不再累积冗余增量项
    if (buf.forceFull) return
    if (hint.frameType === 'delta') {
      buf.hasExplicitDelta = true
    }

    if (hint.addedItems) {
      for (const added of hint.addedItems) {
        if (added && added.id != null) {
          buf.pendingRemovedIds.delete(added.id)
          buf.pendingAddedItems.set(added.id, added)
        }
      }
    }
    if (hint.removedIds) {
      for (const removedId of hint.removedIds) {
        buf.pendingAddedItems.delete(removedId)
        buf.pendingItemDeltas.delete(removedId)
        buf.pendingRemovedIds.add(removedId)
      }
    }
    if (hint.itemDelta) {
      buf.pendingItemDeltas.set(hint.itemDelta.id, hint.itemDelta as AnalysisItemDelta)
    }

    // 不变量 #2：itemDeltas + addedItems + removedIds > 500 时清空增量并自动升级为 full（无存活窗口同时置 resyncRequired）
    const totalDeltaCount =
      buf.pendingItemDeltas.size + buf.pendingAddedItems.size + buf.pendingRemovedIds.size
    if (totalDeltaCount > MAX_DELTA_ITEMS_PER_BUCKET) {
      this.upgradeBucketToFull(buf, true)
      const now = Date.now()
      if (now - buf.lastWarnAt >= OVERFLOW_WARN_THROTTLE_MS) {
        buf.lastWarnAt = now
        logger.warn(
          LogCategory.MAIN,
          `[AnalysisQueue] 桶 ${wsKey} 增量条目数 (${totalDeltaCount}) 超过上限 ${MAX_DELTA_ITEMS_PER_BUCKET}，已自动升级为 full 快照`
        )
      }
    }
  }

  private getAliveWindows(): BrowserWindow[] {
    const windows = BrowserWindow.getAllWindows()
    if (!windows || windows.length === 0) return []
    return windows.filter(win => !win.isDestroyed() && !win.webContents.isDestroyed())
  }

  private recordTerminalDelta(wsKey: string, delta: AnalysisTerminalDelta): void {
    const buf = this.getOrCreateBucketBuffer(wsKey)
    const hasAliveWindow = this.getAliveWindows().length > 0

    // 有存活窗口且缓冲区已达硬上限时，提前同步 flush 当前桶，保证单帧有界且 0 丢弃
    if (hasAliveWindow && buf.pendingTerminalDeltas.length >= MAX_TERMINAL_DELTAS_PER_BUCKET) {
      if (process.env.FF_PUSH_COALESCE !== '0') {
        this.coalescer.flush({ wsId: wsKey, kind: ANALYSIS_QUEUE_BUCKET_KIND })
      }
      // 若无窗口期曾导致 coalescer.dirty === false 而 flush 空转，则直接同步发送一次清空缓冲
      if (buf.pendingTerminalDeltas.length >= MAX_TERMINAL_DELTAS_PER_BUCKET) {
        this.sendAndConsumeBucket(wsKey, this.buildPayloadForBucket(wsKey))
      }
    }

    buf.pendingTerminalDeltas.push(delta)

    if (buf.pendingTerminalDeltas.length > MAX_TERMINAL_DELTAS_PER_BUCKET) {
      while (buf.pendingTerminalDeltas.length > MAX_TERMINAL_DELTAS_PER_BUCKET) {
        buf.pendingTerminalDeltas.shift()
      }
      buf.resyncRequired = true
      const now = Date.now()
      if (now - buf.lastWarnAt >= OVERFLOW_WARN_THROTTLE_MS) {
        buf.lastWarnAt = now
        logger.warn(
          LogCategory.MAIN,
          `[AnalysisQueue] 桶 ${wsKey} terminalDeltas 超过上限 ${MAX_TERMINAL_DELTAS_PER_BUCKET}（aliveWindows=${hasAliveWindow}），已丢弃最老增量并标记 resyncRequired`
        )
      }
    }
  }

  private sendAndConsumeBucket(wsKey: string, payload: AnalysisQueueUpdatePayload): void {
    const windows = this.getAliveWindows()
    if (windows.length === 0) {
      // 无存活窗口时不清空缓冲，留待窗口恢复或超上限触发 resyncRequired
      return
    }
    const sent = broadcastToRenderers(windows, ANALYSIS_QUEUE_CHANNEL, payload)
    const buf = this.bucketBuffers.get(wsKey)
    if (!buf) return
    if (sent === windows.length) {
      // 不变量 #3：必须全部存活窗口都发送成功后才按帧一次性消费清空缓冲
      buf.forceFull = false
      buf.hasExplicitDelta = false
      buf.pendingItemDeltas.clear()
      buf.pendingAddedItems.clear()
      buf.pendingRemovedIds.clear()
      buf.pendingTerminalDeltas.length = 0
      buf.resyncRequired = false
    } else {
      // 部分窗口发送异常：保留缓冲并标记 resyncRequired，防止该窗口永久漏状态
      buf.resyncRequired = true
    }
  }

  updateItemStatus(
    itemId: number,
    status: 'pending' | 'analyzing' | 'completed' | 'failed',
    progress: number,
    error?: string,
    extra?: AnalysisItemStatusExtra
  ): void {
    const queueManager = this.getQueueManager()
    if (!queueManager) return
    const item =
      queueManager.getItemById?.(itemId) ?? queueManager.getQueue().find(i => i.id === itemId)
    if (!item) return

    // 队列或对应工作区已暂停时，拦截在途异步回调将状态重新翻回 analyzing，防止暂停后仍产生伪 analyzing 项
    if (
      status === 'analyzing' &&
      this.canAcceptAnalyzingUpdate &&
      !this.canAcceptAnalyzingUpdate(item.workspaceId)
    ) {
      return
    }

    if (status === 'failed' && extra?.analysisStatus === 'analysis_degraded' && error) {
      void this.notifyFrontend(
        'warning',
        `${item.name}：${error}`,
        false,
        `degraded-${itemId}`,
        6000,
        { label: t('前往设置'), category: 'AI_ENGINE_CONFIG' }
      )
    } else if (status === 'failed' && extra?.isTimeout === true) {
      void this.notifyFrontend(
        'warning',
        `${t('分析时间太长')}: ${item.name}。${t('建议在设置里换一个更轻巧的识别方案')}`,
        false,
        `timeout-${itemId}`,
        5000,
        // PRD-0044：模型管理 tab 已合并，通知跳链改指「高级AI引擎配置」
        { label: t('前往设置'), category: 'AI_ENGINE_CONFIG' }
      )
    }

    const prevStatus = item.status
    const prevStage = item.analysisStage
    const prevError = item.error

    item.status = status
    item.progress = progress
    item.updatedAt = Date.now()
    const clearingError = error === undefined && (status === 'pending' || status === 'analyzing')
    if (error !== undefined) {
      item.error = error
    } else if (clearingError) {
      item.error = undefined
    }
    if (extra?.analysisStats) item.analysisStats = extra.analysisStats
    if (extra?.fromCache !== undefined) item.fromCache = extra.fromCache
    if (extra?.analysisStatus) {
      ;(item as any).analysisStatus = extra.analysisStatus
    } else if (clearingError) {
      ;(item as any).analysisStatus = undefined
    }
    if (extra?.degradedMetadata) {
      ;(item as any).degradedMetadata = extra.degradedMetadata
    } else if (clearingError) {
      ;(item as any).degradedMetadata = undefined
    }

    const currentStage =
      extra?.analysisStage ??
      (extra?.analysisStats ? Number(extra.analysisStats.analysis_stage) : undefined)

    if (currentStage !== undefined) {
      item.analysisStage = currentStage
      item.stage = currentStage as any
    } else if (status === 'completed') {
      const statsStage = item.analysisStats ? Number(item.analysisStats.analysis_stage) : undefined
      const finalStage = item.analysisStage ?? statsStage ?? 4
      item.analysisStage = finalStage
      item.stage = finalStage as any
    }

    // Wave 2 写盘降载：同状态（analyzing）且同阶段（analysisStage 未变）且无错误变更的纯进度推进，
    // 仅更新内存与节流 IPC；状态跃迁、阶段跃迁（1→2→3→4）或错误变更仍落盘 analysis_queue。
    // OrphanWatchdog 判活基于内存活跃集合（isItemActive/getInflightQueueIds），长视频不被误杀。
    const errorChanged = error !== undefined && error !== prevError
    const stageChanged = item.analysisStage !== prevStage
    const isPureAnalyzingProgress =
      prevStatus === 'analyzing' && status === 'analyzing' && !stageChanged && !errorChanged

    if (!isPureAnalyzingProgress) {
      try {
        databaseService.updateAnalysisQueue({ id: itemId, status, progress, error: error || null })
      } catch (e) {
        logger.warn(LogCategory.MAIN, '[AnalysisQueue] 更新分析队列状态到数据库失败:', e)
      }
    }

    const itemDelta: AnalysisItemDelta = {
      id: item.id,
      workspaceId: item.workspaceId ?? null,
      status,
      progress,
      ...(item.stage !== undefined ? { stage: Number(item.stage) } : {}),
      ...(item.analysisStage !== undefined ? { analysisStage: item.analysisStage } : {}),
      ...(item.analysisStats !== undefined ? { analysisStats: item.analysisStats } : {}),
      ...(extra?.analysisStatus
        ? { analysisStatus: extra.analysisStatus }
        : clearingError
          ? { analysisStatus: null }
          : {}),
      ...(extra?.degradedMetadata
        ? { degradedMetadata: extra.degradedMetadata }
        : clearingError
          ? { degradedMetadata: null }
          : {}),
      ...(error !== undefined ? { error } : clearingError ? { error: null } : {}),
      ...(item.fromCache !== undefined ? { fromCache: item.fromCache } : {}),
      updatedAt: item.updatedAt
    }

    if (status === 'completed' || status === 'failed') {
      const terminalDelta: AnalysisTerminalDelta = {
        id: item.id,
        path: item.path,
        workspaceId: item.workspaceId ?? null,
        status,
        ...(error !== undefined ? { error } : {}),
        updatedAt: item.updatedAt,
        isDirectory: item.itemType === 'directory',
        itemType: item.itemType
      }
      this.emitUpdate({
        wsId: item.workspaceId ?? null,
        frameType: 'delta',
        itemDelta,
        terminalDelta
      })

      try {
        const windows = BrowserWindow.getAllWindows()
        if (windows && windows.length > 0) {
          broadcastToRenderers(windows, 'file-analysis-updated', {
            filePath: item.path,
            fileFingerprint: (item as any).fileFingerprint,
            status,
            ...(extra?.analysisStatus ? { analysisStatus: extra.analysisStatus } : {}),
            ...(extra?.degradedMetadata ? { degradedMetadata: extra.degradedMetadata } : {}),
            source: 'queue'
          })
        }
      } catch (e) {
        logger.warn(LogCategory.MAIN, '[AnalysisQueue] 发送文件分析更新通知失败:', e)
      }
    } else {
      this.emitUpdate({
        wsId: item.workspaceId ?? null,
        frameType: 'delta',
        itemDelta
      })
    }
  }

  notifyLatchBrake(workspaceId: number): void {
    const windows = BrowserWindow.getAllWindows()
    if (windows && windows.length > 0) {
      windows.forEach(win => {
        if (!win.webContents.isDestroyed()) {
          try {
            win.webContents.send('analysis-queue/latch-brake', { workspaceId })
          } catch (e) {
            logger.warn(LogCategory.MAIN, '[AnalysisQueue] 发送动态刹车通知失败:', e)
          }
        }
      })
    }
  }

  emitUpdate(hint?: QueueUpdateHint): void {
    const wsKey = this.getBucketKey(
      hint?.wsId ?? hint?.itemDelta?.workspaceId ?? hint?.terminalDelta?.workspaceId
    )
    this.recordIncrementalHint(wsKey, hint ?? { frameType: 'full' })
    if (hint?.terminalDelta) {
      this.recordTerminalDelta(wsKey, hint.terminalDelta as AnalysisTerminalDelta)
    }

    // 回退开关（治理计划 §8.3）：FF_PUSH_COALESCE=0 退回逐次立即发送
    if (process.env.FF_PUSH_COALESCE === '0') {
      this.sendAndConsumeBucket(wsKey, this.buildPayloadForBucket(wsKey))
      return
    }

    this.coalescer.schedule(
      { wsId: wsKey, kind: ANALYSIS_QUEUE_BUCKET_KIND },
      ANALYSIS_QUEUE_CHANNEL,
      () => this.buildPayloadForBucket(wsKey)
    )
  }

  flush(wsId?: string | number | null): void {
    const wsKey = this.getBucketKey(wsId)
    this.coalescer.flush({ wsId: wsKey, kind: ANALYSIS_QUEUE_BUCKET_KIND })
  }

  flushAll(): void {
    this.coalescer.flushAll()
  }

  dispose(): void {
    this.coalescer.dispose()
    this.bucketBuffers.clear()
    this.seqByBucket.clear()
    this.globalSnapshotSeq = 0
  }

  async notifyFrontend(
    type: FrontendNotifyType,
    message: string,
    sticky = false,
    id?: string,
    autoClose?: number,
    action?: any
  ): Promise<void> {
    if (this.customNotifyFrontend) {
      await this.customNotifyFrontend(type, message, sticky, id, autoClose, action)
      return
    }
    try {
      const windows = BrowserWindow.getAllWindows()
      if (windows && windows.length > 0) {
        windows.forEach(win => {
          if (!win.webContents.isDestroyed()) {
            win.webContents.send('system:notification', {
              type,
              message,
              sticky,
              id,
              autoClose,
              action
            })
          }
        })
      }
    } catch (e) {
      logger.warn(LogCategory.MAIN, '[AnalysisQueue] notifyFrontend 发送通知失败:', e)
    }
  }
}
