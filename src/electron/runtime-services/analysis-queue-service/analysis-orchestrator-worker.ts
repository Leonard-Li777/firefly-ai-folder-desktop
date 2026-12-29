/**
 * 分析队列流水线调度 Worker：承载并行 CPU/GPU 双通道与串行单项分发。
 *
 * @doc-anchor: docs/specs/ai-inference-proactive-readiness-gating-spec.md#35-analysisorchestratorworker-统一收口-runaiphasewithfallback
 *
 * 通过 Getter 延迟读取 QueueManager，避免服务构造阶段未 initialize 导致绑定 `undefined`。
 */

import path from 'node:path'
import { AnalysisQueueItem } from '@firefly/types'
import { FileCategory, LogCategory, getFileCategory, logger } from '@firefly/shared'
import { StageNotifier, Stage2TimeoutError } from './stage-notifier'
import { AIServiceManager, type Stage3CapabilityLease } from './ai-service-manager'
import { QueueManager } from './queue-manager'
import { DirectoryProcessor } from './directory-processor'
import {
  FileProcessor,
  getFileStageFromDB,
  getFileAnalysisStateFromDB,
  checkBasicDataCompleteness,
  type CpuPhaseOutcome
} from './file-processor'
import { databaseService } from '../database/database-service'
import { resolveWorkspaceEffectiveConfig } from '../system/workspace-analysis-context'
import { ConfigOrchestrator } from '../../config/config-orchestrator'
import { t } from '@app/languages'
import { resolveEffectiveAnalysisMode, type AnalysisMode } from '../../config/analysis-mode'
import { getEditionPolicy } from '../../../shared/edition'
import { engineBridgeService } from '../engine-bridge'
import { runWithEngineGateContext } from '../engine-bridge/engine-swapping-coordinator'
import {
  isEngineServiceStoppedError,
  isTimeoutError,
  isTransientInfraError
} from './file-processor/analysis-error-classifier'
import { cloudSyncWorker } from '../ai/cloud-sync-worker'
import { moduleHibernationCoordinator } from '../hibernation/module-hibernation-coordinator'
import { queueFtsSync } from './fts-sync-hooks'
import type { OmniHttpAdapter } from './omni-http-adapter'
import type { AnalysisItemStatusExtra } from './analysis-write-dispatcher'
import { BoundedHandoverSemaphore } from './bounded-handover-semaphore'
import { resourceArbiter } from '../resource-arbiter'

/** Ticket 03 (Spec §2.4.1): 目录项在 BoundedReadyQueue 中的最大待消费上限 */
export const MAX_PENDING_DIRS = 256
const DEFAULT_DIR_PUSH_TIMEOUT_MS = 5_000
const DEFAULT_PRODUCER_SHUTDOWN_TIMEOUT_MS = 5_000

const SLOW_DOC_EXTS = new Set(['.pdf', '.doc', '.docx', '.ppt', '.pptx', '.xls', '.xlsx'])

/** 判定队列项是否归属慢车道（音视频与重文档 OCR；目录项恒归快车道） */
export function isSlowLaneItem(item: AnalysisQueueItem): boolean {
  if (item.itemType === 'directory') return false
  const filePath = (item as any).file_path || item.path || item.name || ''
  const cat = getFileCategory(filePath)
  if (cat === FileCategory.VIDEO || cat === FileCategory.AUDIO) return true
  const ext = path.extname(filePath).toLowerCase()
  return SLOW_DOC_EXTS.has(ext)
}

/**
 * 独立快慢车道配额切分（Spec §2.4.1）：
 * - 强制 `fastCap + slowCap <= totalBudget` 防止 8GB 机型峰值翻倍；
 * - 当 `totalBudget < 2` 时自动退回单车道，杜绝任一车道配额为 0 引发挂死。
 */
export function splitDualLaneBudget(totalBudget: number): {
  dualLane: boolean
  fastCap: number
  slowCap: number
} {
  const safeTotal = Math.max(1, Math.floor(totalBudget))
  if (safeTotal < 2) {
    return { dualLane: false, fastCap: safeTotal, slowCap: 0 }
  }
  const slowCap = 1
  const fastCap = Math.max(1, safeTotal - slowCap)
  return { dualLane: true, fastCap, slowCap }
}

/** 轻量可取消定容信号量（供双车道 fastSemaphore / slowSemaphore 独立配额隔离） */
export class LanePermitSemaphore {
  private capacity: number
  private inFlight = 0
  private readonly waiters: Array<{
    resolve: () => void
    reject: (err: Error) => void
    cleanup: () => void
  }> = []

  constructor(capacity: number) {
    this.capacity = Math.max(0, Math.floor(capacity))
  }

  getCapacity(): number {
    return this.capacity
  }

  setCapacity(nextCapacity: number): void {
    const normalized = Math.max(0, Math.floor(nextCapacity))
    if (normalized === this.capacity) return
    this.capacity = normalized
    while (this.inFlight < this.capacity && this.waiters.length > 0) {
      const next = this.waiters.shift()!
      this.inFlight += 1
      next.resolve()
    }
  }

  getInFlight(): number {
    return this.inFlight
  }

  acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      const err = new Error('Aborted')
      err.name = 'AbortError'
      return Promise.reject(err)
    }
    if (this.inFlight < this.capacity) {
      this.inFlight += 1
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const idx = this.waiters.indexOf(waiter)
        if (idx >= 0) this.waiters.splice(idx, 1)
        waiter.cleanup()
        const err = new Error('Aborted')
        err.name = 'AbortError'
        reject(err)
      }
      const waiter = {
        resolve: () => {
          waiter.cleanup()
          resolve()
        },
        reject: (err: Error) => {
          waiter.cleanup()
          reject(err)
        },
        cleanup: () => {
          signal?.removeEventListener('abort', onAbort)
        }
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiters.push(waiter)
    })
  }

  release(): void {
    if (this.inFlight > 0) {
      this.inFlight -= 1
    }
    while (this.inFlight < this.capacity && this.waiters.length > 0) {
      const next = this.waiters.shift()!
      this.inFlight += 1
      next.resolve()
    }
  }
}

export type ReadyQueueEntry =
  | { kind: 'directory'; item: AnalysisQueueItem }
  | {
      kind: 'file'
      item: AnalysisQueueItem
      cpuOutcome: CpuPhaseOutcome
      lane: 'fast' | 'slow' | 'single'
    }

/**
 * 零死锁有界就绪队列（Spec §2.4.1）：
 * - 目录项免占文件 handover permit，但受 `MAX_PENDING_DIRS = 256` 有界上限约束，
 *   满队列等待严格绑定 `producerSignal` 与有界超时；
 * - 支持 `stopAccepting()` 与 `close()` 两阶段关闭，以及 `drainRemaining()` 供批次收口回滚。
 */
export class BoundedReadyQueue {
  private readonly items: ReadyQueueEntry[] = []
  private pendingDirs = 0
  private accepting = true
  private closed = false
  private readonly popWaiters: Array<{
    resolve: (res: ReadyQueueEntry | { kind: 'eof' }) => void
    reject: (err: Error) => void
    cleanup: () => void
  }> = []
  private readonly dirSpaceWaiters: Array<{
    resolve: () => void
    reject: (err: Error) => void
    cleanup: () => void
  }> = []

  constructor(private readonly maxPendingDirs: number = MAX_PENDING_DIRS) {}

  isAccepting(): boolean {
    return this.accepting
  }

  getPendingDirCount(): number {
    return this.pendingDirs
  }

  getLength(): number {
    return this.items.length
  }

  /** 停止接收新元素并立即唤醒阻塞的目录推送等待者（消费者早退先置 queueAccepting = false） */
  stopAccepting(): void {
    if (!this.accepting) return
    this.accepting = false
    const err = new Error('Queue stopped accepting')
    err.name = 'AbortError'
    while (this.dirSpaceWaiters.length > 0) {
      const w = this.dirSpaceWaiters.shift()!
      w.reject(err)
    }
  }

  /** 关闭队列：向所有等待消费者投递 EOF */
  close(): void {
    this.stopAccepting()
    if (this.closed) return
    this.closed = true
    while (this.popWaiters.length > 0) {
      const w = this.popWaiters.shift()!
      w.resolve({ kind: 'eof' })
    }
  }

  /** 推送普通文件就绪项；队列不再接收时同步返回 false 供调用方就地释放 permit */
  pushFile(entry: Extract<ReadyQueueEntry, { kind: 'file' }>): boolean {
    if (!this.accepting || this.closed) return false
    if (this.popWaiters.length > 0) {
      const w = this.popWaiters.shift()!
      w.resolve(entry)
      return true
    }
    this.items.push(entry)
    return true
  }

  /**
   * 推送目录项（受 MAX_PENDING_DIRS 约束）；满载时等待绑定 producerSignal 与有界超时，
   * 消费者早退或中止可立即唤醒，杜绝互等死锁。
   */
  async pushDirectory(
    item: AnalysisQueueItem,
    producerSignal: AbortSignal,
    timeoutMs: number = DEFAULT_DIR_PUSH_TIMEOUT_MS
  ): Promise<boolean> {
    while (this.pendingDirs >= this.maxPendingDirs) {
      if (!this.accepting || this.closed || producerSignal.aborted) {
        return false
      }
      await new Promise<void>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | null = null
        const onAbort = () => {
          const idx = this.dirSpaceWaiters.indexOf(waiter)
          if (idx >= 0) this.dirSpaceWaiters.splice(idx, 1)
          waiter.cleanup()
          const err = new Error('Aborted')
          err.name = 'AbortError'
          reject(err)
        }
        const waiter = {
          resolve: () => {
            waiter.cleanup()
            resolve()
          },
          reject: (err: Error) => {
            waiter.cleanup()
            reject(err)
          },
          cleanup: () => {
            if (timer) clearTimeout(timer)
            producerSignal.removeEventListener('abort', onAbort)
          }
        }
        timer = setTimeout(() => {
          const idx = this.dirSpaceWaiters.indexOf(waiter)
          if (idx >= 0) this.dirSpaceWaiters.splice(idx, 1)
          waiter.cleanup()
          reject(new Error(`MAX_PENDING_DIRS_WAIT_TIMEOUT(${timeoutMs}ms)`))
        }, timeoutMs)
        timer.unref?.()
        producerSignal.addEventListener('abort', onAbort, { once: true })
        this.dirSpaceWaiters.push(waiter)
      })
    }

    if (!this.accepting || this.closed || producerSignal.aborted) {
      return false
    }
    const entry: ReadyQueueEntry = { kind: 'directory', item }
    if (this.popWaiters.length > 0) {
      const w = this.popWaiters.shift()!
      w.resolve(entry)
      return true
    }
    this.pendingDirs += 1
    this.items.push(entry)
    return true
  }

  /** 消费者拉取下一项或读取 EOF */
  pop(signal: AbortSignal): Promise<ReadyQueueEntry | { kind: 'eof' }> {
    if (this.items.length > 0) {
      const next = this.items.shift()!
      if (next.kind === 'directory') {
        this.pendingDirs = Math.max(0, this.pendingDirs - 1)
        this.wakeOneDirWaiter()
      }
      return Promise.resolve(next)
    }
    if (this.closed) {
      return Promise.resolve({ kind: 'eof' })
    }
    if (signal.aborted) {
      const err = new Error('Aborted')
      err.name = 'AbortError'
      return Promise.reject(err)
    }
    return new Promise<ReadyQueueEntry | { kind: 'eof' }>((resolve, reject) => {
      const onAbort = () => {
        const idx = this.popWaiters.indexOf(waiter)
        if (idx >= 0) this.popWaiters.splice(idx, 1)
        waiter.cleanup()
        const err = new Error('Aborted')
        err.name = 'AbortError'
        reject(err)
      }
      const waiter = {
        resolve: (res: ReadyQueueEntry | { kind: 'eof' }) => {
          waiter.cleanup()
          resolve(res)
        },
        reject: (err: Error) => {
          waiter.cleanup()
          reject(err)
        },
        cleanup: () => {
          signal.removeEventListener('abort', onAbort)
        }
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.popWaiters.push(waiter)
    })
  }

  /** 排空全部尚未被消费者取走的残留项（含普通文件与未认领目录项） */
  drainRemaining(): ReadyQueueEntry[] {
    const drained = this.items.splice(0, this.items.length)
    this.pendingDirs = 0
    return drained
  }

  private wakeOneDirWaiter(): void {
    if (this.pendingDirs < this.maxPendingDirs && this.dirSpaceWaiters.length > 0) {
      const w = this.dirSpaceWaiters.shift()!
      w.resolve()
    }
  }
}

export interface RunParallelOptions {
  /** 可选覆盖 MAX_PENDING_DIRS（供测试边界验证） */
  maxPendingDirs?: number
  /** 可选覆盖目录推送满载超时（ms） */
  dirPushTimeoutMs?: number
  /** 可选覆盖消费者早退后等待生产者落定的超时（ms） */
  producerShutdownTimeoutMs?: number
  /** 可选消费侧波次驱逐回调（AC-4 低内存机型） */
  onItemConsumed?: (item: AnalysisQueueItem) => Promise<void> | void
}

/** 判定异常或信号是否为中止取消（兼容跨包鸭子类型） */
function isAbortErrorLike(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  if (!err || typeof err !== 'object') return false
  const e = err as { name?: string; message?: string }
  return e.name === 'AbortError' || e.message === 'Aborted'
}

/** 单一事实源：同步核验 hasInstalledEngines 与 setupState（needs_binary/needs_backend/needs_model），杜绝冷启 offline 误降 simple */
function resolveHasInstalledAiEngine(): boolean {
  const aiServiceMode =
    ConfigOrchestrator.getInstance().getValue<string>('AI_SERVICE_MODE') ?? 'local'
  if (aiServiceMode !== 'local') return true
  if (engineBridgeService?.hasInstalledEngines === false) return false
  const setupState = engineBridgeService?.getSnapshot?.()?.setupState
  if (
    setupState === 'needs_binary' ||
    setupState === 'needs_backend' ||
    setupState === 'needs_model'
  ) {
    return false
  }
  return true
}

export interface AnalysisOrchestratorGpuYieldHooks {
  /** 若当前持有 GPU 让路租约，则挂起等待直至释放；若 signal 中止则抛出 AbortError */
  waitForGpuYieldRelease: (signal: AbortSignal) => Promise<void>
  /** 通知进入单次 GPU 阶段推理执行（供 GPU 让路申请方排空在途推理） */
  onGpuExecutionStart?: () => void
  /** 通知离开单次 GPU 阶段推理执行 */
  onGpuExecutionEnd?: () => void
}

export class AnalysisOrchestratorWorker {
  /** 并行模式双通道正在处理的队列项引用计数（防 OrphanWatchdog 误杀长耗时在跑项） */
  private activeItemCounts = new Map<number, number>()
  /** CPU 提取开始至 GPU 消费者完结（含交接排队窗口）的受保护队列 ID（防 10m+ 长队列交接期误杀） */
  private handoverPendingIds = new Set<number>()
  /** 当前并行批次项的路径索引（供 abortAndDeleteItemsByDirectory 精确匹配目录） */
  private parallelItemPaths = new Map<number, string>()
  /** 当前并行批次所属工作空间 ID 集合（供 pause() 精确中止跨工作区并行双通道） */
  private activeParallelWorkspaceIds = new Set<number>()
  /** Deep Module 3: CPU→GPU 交接背压信号量（可由测试注入以覆盖分档与压力收缩） */
  private handoverSemaphore: BoundedHandoverSemaphore | null = null
  /** 外部资源压力标志（由 ResourceArbiter / QueueYieldPort 触发收缩至 1） */
  private handoverUnderPressure = false

  /** 注入或覆写交接背压信号量（单测及运行时定制入口） */
  setHandoverSemaphore(semaphore: BoundedHandoverSemaphore | null): void {
    this.handoverSemaphore = semaphore
  }

  /** 动态更新交接背压压力态（压力激活时有效上限立即收缩至 1） */
  setHandoverPressure(active: boolean): void {
    this.handoverUnderPressure = active
    this.handoverSemaphore?.setUnderPressure(active)
  }

  constructor(
    private getQueueManager: () => QueueManager | undefined,
    private aiServiceManager: AIServiceManager,
    private directoryProcessor: DirectoryProcessor,
    private fileProcessor: FileProcessor,
    private updateItemStatus: (
      itemId: number,
      status: 'pending' | 'analyzing' | 'completed' | 'failed',
      progress: number,
      error?: string,
      extra?: AnalysisItemStatusExtra
    ) => void,
    private gpuYieldHooks?: AnalysisOrchestratorGpuYieldHooks
  ) {}

  /** 判断指定队列项是否处于并行双通道执行中或 CPU→GPU 交接等待窗口 */
  isItemActive(itemId: number): boolean {
    return (this.activeItemCounts.get(itemId) ?? 0) > 0 || this.handoverPendingIds.has(itemId)
  }

  /** 判断并行双通道活跃/交接项中是否存在路径匹配谓词的任务 */
  hasActiveItemMatching(predicate: (filePath: string) => boolean): boolean {
    for (const itemId of this.activeItemCounts.keys()) {
      const p = this.parallelItemPaths.get(itemId)
      if (p && predicate(p)) return true
    }
    for (const itemId of this.handoverPendingIds) {
      const p = this.parallelItemPaths.get(itemId)
      if (p && predicate(p)) return true
    }
    return false
  }

  /** 判断并行双通道是否有活跃任务（可选按 workspaceId 过滤） */
  hasActiveItems(workspaceId?: number): boolean {
    if (this.activeItemCounts.size === 0 && this.handoverPendingIds.size === 0) return false
    if (workspaceId === undefined) return true
    return this.activeParallelWorkspaceIds.has(workspaceId)
  }

  private markActive(itemId: number): void {
    this.activeItemCounts.set(itemId, (this.activeItemCounts.get(itemId) ?? 0) + 1)
  }

  private unmarkActive(itemId: number): void {
    const next = (this.activeItemCounts.get(itemId) ?? 0) - 1
    if (next <= 0) {
      this.activeItemCounts.delete(itemId)
    } else {
      this.activeItemCounts.set(itemId, next)
    }
  }

  /**
   * 统一包装助手：首次 GPU 推理与 Catch 瞬态重试共用，
   * 确保所有批处理 GPU 推理 100% 运行在 `intent: 'batch'` ALS 门控上下文中。
   */
  private async executeGpuPhaseInBatchContext(
    item: AnalysisQueueItem,
    signal: AbortSignal,
    cpuSkipped: boolean
  ): Promise<void> {
    // 二次屏障：防止 acquireStage3Capability 异步空窗期间前台刚获取 gpu-only 租约导致 TOCTOU 穿透
    if (this.gpuYieldHooks) {
      await this.gpuYieldHooks.waitForGpuYieldRelease(signal)
    }
    this.gpuYieldHooks?.onGpuExecutionStart?.()
    try {
      await runWithEngineGateContext({ intent: 'batch', signal }, () =>
        this.fileProcessor.processFile(item, signal, 'gpu', cpuSkipped)
      )
    } finally {
      this.gpuYieldHooks?.onGpuExecutionEnd?.()
    }
  }

  /**
   * 统一执行单文件的 Stage 3~4 能力租约获取、GPU 推理与优雅降级。
   * 并行通道（runGPUConsumer）、串行通道（runSerialItem）与瞬态 Catch 全通道复用。
   *
   * @returns 'done'（继续处理下一文件）| 'aborted'（安全退出循环，已回滚 pending）
   */
  private async runAiPhaseWithFallback(
    item: AnalysisQueueItem,
    signal: AbortSignal,
    ctx: { effectiveMode: AnalysisMode; cpuSkipped: boolean; fingerprint?: string }
  ): Promise<'done' | 'aborted'> {
    if (signal.aborted) {
      this.updateItemStatus(item.id, 'pending', 0)
      return 'aborted'
    }

    // 等待期 UI 进度活跃提示（注：OrphanWatchdog 阈值为 10 分钟且过滤 !isItemActive(id)，
    // 本项受 markActive 保护不会被看门狗误回收；写入 50% 可防前端进度条停滞）
    this.updateItemStatus(item.id, 'analyzing', 50, undefined, { analysisStage: 2 })

    // 若前台任务（如实时字幕/文本翻译）持有 GPU 让路租约，则在此挂起等待释放，不降级为 CPU-only
    if (this.gpuYieldHooks) {
      try {
        await this.gpuYieldHooks.waitForGpuYieldRelease(signal)
      } catch (err) {
        if (isAbortErrorLike(err, signal)) {
          this.updateItemStatus(item.id, 'pending', 0)
          return 'aborted'
        }
        throw err
      }
    }

    let lease: Stage3CapabilityLease
    try {
      lease = await this.aiServiceManager.acquireStage3Capability(ctx.effectiveMode, signal)
    } catch (err) {
      if (isAbortErrorLike(err, signal)) {
        this.updateItemStatus(item.id, 'pending', 0)
        return 'aborted'
      }
      throw err
    }

    if (!lease.granted) {
      const res = await this.fileProcessor.completeAsCpuOnly(
        item,
        lease.reason,
        lease.terminalKind,
        signal,
        ctx.fingerprint
      )
      return res === 'aborted' ? 'aborted' : 'done'
    }

    // CAS 非终态守卫：仅当前项仍为非终态时才置 Stage 3，防止覆盖 cache_hit/failed 终态
    if (item.status === 'completed' || item.status === 'failed') {
      return 'done'
    }

    // 能力已授出：置 Stage 3 并经 ALS 显式标记 batch 意图后执行 GPU 推理
    // （注：FileProcessor Stage 3~4 写库均为 ON CONFLICT upsert 幂等，瞬态 503 在 HTTP 阶段即中断尚未落库）
    this.updateItemStatus(item.id, 'analyzing', 51, undefined, { analysisStage: 3 })
    try {
      await this.executeGpuPhaseInBatchContext(item, signal, ctx.cpuSkipped)
      this.aiServiceManager.reportLocalInferenceSuccess?.()
      // 收口 FTS 同步至防抖 Hook，避免绕过窗口聚合高频写盘
      const fp = ctx.fingerprint || databaseService.getFileFingerprintByPath(item.path)
      if (fp) queueFtsSync(fp)
      cloudSyncWorker.triggerSync(2000)
      return 'done'
    } catch (err: unknown) {
      const staleAction = (err as any)?.staleWriteResolution?.action
      if (staleAction === 'aborted_db_closed') {
        return 'aborted'
      }
      if (staleAction === 'requeued') {
        this.updateItemStatus(item.id, 'pending', 0)
        return 'done'
      }
      if (isAbortErrorLike(err, signal)) {
        this.updateItemStatus(item.id, 'pending', 0)
        return 'aborted'
      }
      if (isTransientInfraError(err)) {
        const isStoppedError = isEngineServiceStoppedError(err)
        // 严禁先置 pending(0) 防止与调度主循环竞态双跑：保持 analyzing 原地重仲裁
        if (this.gpuYieldHooks) {
          try {
            await this.gpuYieldHooks.waitForGpuYieldRelease(signal)
          } catch (abortErr) {
            if (isAbortErrorLike(abortErr, signal)) {
              this.updateItemStatus(item.id, 'pending', 0)
              return 'aborted'
            }
            throw abortErr
          }
        }
        let retryLease: Stage3CapabilityLease
        try {
          retryLease = isStoppedError
            ? await this.aiServiceManager.acquireStage3Capability(ctx.effectiveMode, signal, {
                revalidateOnStaleReady: true
              })
            : await this.aiServiceManager.acquireStage3Capability(ctx.effectiveMode, signal)
        } catch (abortErr) {
          if (isAbortErrorLike(abortErr, signal)) {
            this.updateItemStatus(item.id, 'pending', 0)
            return 'aborted'
          }
          throw abortErr
        }
        if (!retryLease.granted) {
          const res = await this.fileProcessor.completeAsCpuOnly(
            item,
            retryLease.reason,
            retryLease.terminalKind,
            signal,
            ctx.fingerprint
          )
          return res === 'aborted' ? 'aborted' : 'done'
        }
        if (signal.aborted) {
          this.updateItemStatus(item.id, 'pending', 0)
          return 'aborted'
        }
        const retrySnapInstanceId = engineBridgeService?.getSnapshot?.()?.raw?.instance_id
        const attemptInstanceId =
          typeof retrySnapInstanceId === 'string' && retrySnapInstanceId.length > 0
            ? retrySnapInstanceId
            : undefined
        try {
          this.updateItemStatus(item.id, 'analyzing', 51, undefined, { analysisStage: 3 })
          await this.executeGpuPhaseInBatchContext(item, signal, ctx.cpuSkipped)
          this.aiServiceManager.reportLocalInferenceSuccess?.()
          const fp = ctx.fingerprint || databaseService.getFileFingerprintByPath(item.path)
          if (fp) queueFtsSync(fp)
          cloudSyncWorker.triggerSync(2000)
        } catch (retryErr: unknown) {
          const retryStaleAction = (retryErr as any)?.staleWriteResolution?.action
          if (retryStaleAction === 'aborted_db_closed') {
            return 'aborted'
          }
          if (retryStaleAction === 'requeued') {
            this.updateItemStatus(item.id, 'pending', 0)
            return 'done'
          }
          if (isAbortErrorLike(retryErr, signal)) {
            this.updateItemStatus(item.id, 'pending', 0)
            return 'aborted'
          }
          if (isEngineServiceStoppedError(retryErr)) {
            this.aiServiceManager.reportLocalProxyDesyncFailure?.(attemptInstanceId)
          }
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            `[分析队列] 瞬态重试失败，降级 CPU 完工: ${item.name}`,
            retryErr
          )
          const res = await this.fileProcessor.completeAsCpuOnly(
            item,
            'retry_inference_failed',
            'tier1_fallback',
            signal,
            ctx.fingerprint
          )
          return res === 'aborted' ? 'aborted' : 'done'
        }
        return 'done'
      }
      throw err
    }
  }

  async runSerialItem(
    next: AnalysisQueueItem,
    signal: AbortSignal,
    _aiStageEnabled?: boolean,
    _omniAdapter?: OmniHttpAdapter,
    _logWarning?: (message: string, error?: unknown) => void
  ): Promise<void> {
    this.updateItemStatus(next.id, 'analyzing', 0)

    if (next.itemType === 'directory') {
      await this.directoryProcessor.processDirectory(next)
      return
    }

    try {
      const cpuRes = await this.fileProcessor.processFile(next, signal, 'cpu')
      if (cpuRes.outcome === 'terminal') {
        if (cpuRes.terminalKind !== 'failed' && cpuRes.terminalKind !== 'skipped') {
          cloudSyncWorker.triggerSync(2000)
        }
        return
      }

      let effectiveMode: AnalysisMode
      try {
        const wsConfig = await resolveWorkspaceEffectiveConfig(
          next.workspaceId ?? null,
          resolveHasInstalledAiEngine()
        )
        effectiveMode = wsConfig.effectiveParams.analysisMode
      } catch (cfgErr) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[串行队列] 解析工作区有效模式失败，回退全局有效模式: ${next.name}`,
          cfgErr
        )
        effectiveMode = resolveEffectiveAnalysisMode(resolveHasInstalledAiEngine())
      }

      await this.runAiPhaseWithFallback(next, signal, {
        effectiveMode,
        cpuSkipped: cpuRes.cpuSkipped,
        fingerprint: cpuRes.fingerprint
      })
    } catch (err: unknown) {
      const staleAction = (err as any)?.staleWriteResolution?.action
      if (staleAction === 'aborted_db_closed') {
        return
      }
      if (staleAction === 'requeued') {
        this.updateItemStatus(next.id, 'pending', 0)
        return
      }
      if (isAbortErrorLike(err, signal)) {
        this.updateItemStatus(next.id, 'pending', 0)
        return
      }
      if (isTransientInfraError(err)) {
        const nextRetries = databaseService.incrementQueueRetryCount(next.id)
        ;(next as any).retryCount = nextRetries
        if (nextRetries <= 3) {
          await new Promise(resolve => setTimeout(resolve, Math.min(5000, 1000 * nextRetries)))
          this.updateItemStatus(next.id, 'pending', 0)
          return
        }
        this.updateItemStatus(next.id, 'failed', 100, t('AI 服务暂时繁忙，请稍后重试'), {
          isTimeout: isTimeoutError(err)
        })
        return
      }
      this.updateItemStatus(
        next.id,
        'failed',
        100,
        err instanceof Error ? err.message : String(err),
        { isTimeout: isTimeoutError(err) }
      )
    }
  }

  async runParallel(
    pendingItems: AnalysisQueueItem[],
    signal: AbortSignal,
    stage2WaitTimeoutMs: number,
    precomputedDecisions?: ReadonlyMap<number, import('@firefly/types').StageReuseDecision>,
    options?: RunParallelOptions
  ) {
    // 保留 StageNotifier 类型引用兼容性（双车道路径改走 BoundedReadyQueue 零队头阻塞交接）
    void stage2WaitTimeoutMs
    void StageNotifier
    // 记录已被 GPU 消费者跳过/超时/完结的项，防止滞后 CPU 再次将其加入 handoverPendingIds
    const gpuSkippedOrDoneIds = new Set<number>()
    const semaphore =
      this.handoverSemaphore ??
      new BoundedHandoverSemaphore({ underPressure: this.handoverUnderPressure })

    // 计算快慢独立配额（强制 fastCap + slowCap <= 原总预算；总预算 < 2 自动退回单车道）
    const totalBudget = semaphore.getEffectiveCapacity()
    const laneBudget = splitDualLaneBudget(totalBudget)
    const fastSemaphore = laneBudget.dualLane ? new LanePermitSemaphore(laneBudget.fastCap) : null
    const slowSemaphore = laneBudget.dualLane ? new LanePermitSemaphore(laneBudget.slowCap) : null

    // 幂等 permit 释放闸：记录 itemId -> 归属信号量，严格以 heldHandoverIds.delete(id) === true 控制
    const heldHandoverIds = new Map<number, 'fast' | 'slow' | 'single'>()
    const releaseHandoverPermit = (itemId: number): void => {
      const owner = heldHandoverIds.get(itemId)
      if (!owner || !heldHandoverIds.delete(itemId)) return
      if (owner === 'fast') {
        fastSemaphore?.release()
      } else if (owner === 'slow') {
        slowSemaphore?.release()
      } else {
        semaphore.release()
      }
    }

    const syncHandoverPressure = (): void => {
      let arbiterUnderPressure = false
      try {
        const snap = resourceArbiter.snapshot()
        arbiterUnderPressure = Boolean(
          snap.activeLeases.some(l => l.priority === 'P0' && l.state !== 'released')
        )
      } catch {
        // 测试或未初始化场景忽略
      }
      const underPressure = this.handoverUnderPressure || arbiterUnderPressure
      semaphore.setUnderPressure(underPressure)
      if (laneBudget.dualLane && fastSemaphore && slowSemaphore) {
        if (underPressure) {
          fastSemaphore.setCapacity(1)
          slowSemaphore.setCapacity(0)
        } else {
          fastSemaphore.setCapacity(laneBudget.fastCap)
          slowSemaphore.setCapacity(laneBudget.slowCap)
        }
      }
    }

    const readyQueue = new BoundedReadyQueue(options?.maxPendingDirs ?? MAX_PENDING_DIRS)
    const dirPushTimeoutMs = options?.dirPushTimeoutMs ?? DEFAULT_DIR_PUSH_TIMEOUT_MS
    const producerShutdownTimeoutMs =
      options?.producerShutdownTimeoutMs ?? DEFAULT_PRODUCER_SHUTDOWN_TIMEOUT_MS

    // @pitfall: 必须绑定 consumerExitController 联动取消，消费者遇 aborted_db_closed 单侧 break 时
    // 外部 signal 未中止，若不主动 abort producerSignal 唤醒信号量/目录队列等待，Promise.all 将永久死锁。
    const consumerExitController = new AbortController()
    const laneErrorController = new AbortController()
    const producerSignal = AbortSignal.any([
      signal,
      consumerExitController.signal,
      laneErrorController.signal
    ])

    let abortedDbClosed = false
    let unconfirmedProducerShutdown = false
    const inFlightProducedItemIds = new Set<number>()

    // 按 (batchId, workspaceId) 批次局部缓存 resolveWorkspaceEffectiveConfig，避免逐文件重复读库
    const hasInstalledAiEngine = resolveHasInstalledAiEngine()
    const workspaceConfigCache = new Map<
      number | null,
      ReturnType<typeof resolveWorkspaceEffectiveConfig>
    >()
    const getCachedWorkspaceConfig = (workspaceId?: number | null) => {
      const key = workspaceId ?? null
      let cached = workspaceConfigCache.get(key)
      if (!cached) {
        cached = resolveWorkspaceEffectiveConfig(key, hasInstalledAiEngine)
        workspaceConfigCache.set(key, cached)
      }
      return cached
    }

    this.parallelItemPaths.clear()
    for (const item of pendingItems) {
      if (item.path) this.parallelItemPaths.set(item.id, item.path)
    }

    const isAlreadyStage2 = (item: AnalysisQueueItem): boolean => {
      const db = databaseService.db
      if (!db || !item.workspaceId) return false
      const stage = getFileStageFromDB(db, item.workspaceId, item.path)
      return stage >= 2
    }

    const runLane = async (
      laneItems: AnalysisQueueItem[],
      laneKind: 'fast' | 'slow' | 'single'
    ): Promise<void> => {
      for (const item of laneItems) {
        if (producerSignal.aborted || !readyQueue.isAccepting()) break

        const qm = this.getQueueManager()
        const liveStatus =
          qm?.getItemStatus?.(item.id) ??
          qm?.getSnapshot?.()?.items?.find(i => i.id === item.id)?.status ??
          item.status
        if (!qm?.hasItem(item.id) || liveStatus !== 'pending') {
          continue
        }

        // @pitfall: 目录项免占文件 handover permit，必须直推 BoundedReadyQueue（受 MAX_PENDING_DIRS 约束）
        if (item.itemType === 'directory') {
          try {
            const pushed = await readyQueue.pushDirectory(item, producerSignal, dirPushTimeoutMs)
            if (!pushed) break
          } catch (dirErr) {
            if (isAbortErrorLike(dirErr, producerSignal)) break
            throw dirErr
          }
          continue
        }

        let shouldSkipCpu = false
        let skippedFingerprint = ''
        const preplanned = precomputedDecisions?.get(item.id)
        try {
          if (preplanned) {
            shouldSkipCpu = preplanned.skipCpu
            skippedFingerprint = preplanned.fingerprint ?? ''
          } else {
            const workspaceEffectiveConfig = await getCachedWorkspaceConfig(
              item.workspaceId ?? null
            )
            const reuseBasicAnalysisData =
              workspaceEffectiveConfig.effectiveParams.reuseBasicAnalysisData

            if (isAlreadyStage2(item)) {
              const dbAnalyzedState = getFileAnalysisStateFromDB(
                databaseService.db!,
                item.workspaceId!,
                item.path
              )
              if (item.forceReanalyze === true || dbAnalyzedState.isAnalyzed) {
                shouldSkipCpu = false
              } else if (!reuseBasicAnalysisData) {
                shouldSkipCpu = true
                skippedFingerprint = databaseService.getFileFingerprintByPath(item.path) ?? ''
              } else {
                const fileFingerprint =
                  databaseService.getFileFingerprintByPath(item.path) ?? undefined
                const completeness = await checkBasicDataCompleteness(
                  databaseService.db!,
                  item.workspaceId!,
                  item.path,
                  workspaceEffectiveConfig,
                  fileFingerprint
                )
                if (completeness.isComplete) {
                  shouldSkipCpu = true
                  skippedFingerprint = fileFingerprint ?? ''
                }
              }
            }
          }
        } catch (preErr) {
          logger.error(
            LogCategory.ANALYSIS_QUEUE,
            `[并行队列:CPU通道] 阶段判定异常: ${item.name}`,
            preErr
          )
        }

        if (shouldSkipCpu) {
          if (producerSignal.aborted || !readyQueue.isAccepting()) break
          const skipOutcome: CpuPhaseOutcome = {
            outcome: 'proceed',
            fingerprint: skippedFingerprint,
            cpuSkipped: true
          }
          this.updateItemStatus(item.id, 'pending', 50, undefined, { analysisStage: 2 })
          if (
            !readyQueue.pushFile({ kind: 'file', item, cpuOutcome: skipOutcome, lane: laneKind })
          ) {
            break
          }
          continue
        }

        if (
          producerSignal.aborted ||
          !readyQueue.isAccepting() ||
          !this.getQueueManager()?.hasItem(item.id) ||
          gpuSkippedOrDoneIds.has(item.id)
        ) {
          continue
        }

        syncHandoverPressure()
        try {
          if (laneKind === 'fast' && fastSemaphore) {
            await fastSemaphore.acquire(producerSignal)
          } else if (laneKind === 'slow' && slowSemaphore) {
            await slowSemaphore.acquire(producerSignal)
          } else {
            await semaphore.acquire(producerSignal)
          }
        } catch (acquireErr) {
          if (isAbortErrorLike(acquireErr, producerSignal)) {
            break
          }
          throw acquireErr
        }
        heldHandoverIds.set(item.id, laneKind)

        if (producerSignal.aborted || !readyQueue.isAccepting()) {
          releaseHandoverPermit(item.id)
          break
        }

        this.markActive(item.id)
        this.handoverPendingIds.add(item.id)
        inFlightProducedItemIds.add(item.id)
        try {
          this.updateItemStatus(item.id, 'analyzing', 10, undefined, { analysisStage: 2 })
          const cpuOutcome = await this.fileProcessor.processFile(item, producerSignal, 'cpu')
          if (cpuOutcome.outcome === 'terminal') {
            this.handoverPendingIds.delete(item.id)
            inFlightProducedItemIds.delete(item.id)
            releaseHandoverPermit(item.id)
          } else {
            const pushed = readyQueue.pushFile({
              kind: 'file',
              item,
              cpuOutcome,
              lane: laneKind
            })
            if (!pushed) {
              this.handoverPendingIds.delete(item.id)
              releaseHandoverPermit(item.id)
              break
            }
          }
        } catch (err: unknown) {
          this.handoverPendingIds.delete(item.id)
          releaseHandoverPermit(item.id)
          const staleAction = (err as any)?.staleWriteResolution?.action
          if (staleAction === 'aborted_db_closed') {
            abortedDbClosed = true
            inFlightProducedItemIds.delete(item.id)
            laneErrorController.abort()
            break
          }
          if (staleAction === 'requeued') {
            inFlightProducedItemIds.delete(item.id)
            this.updateItemStatus(item.id, 'pending', 0)
            continue
          }
          if ((err as any)?.fatalLaneError) {
            // 不可恢复的致命车道异常：必须在 isAbortErrorLike 之前判别，避免兄弟车道先 abort 导致双车道错误被吞
            laneErrorController.abort()
            throw err
          }
          if (isAbortErrorLike(err, producerSignal)) {
            if (!abortedDbClosed) {
              this.updateItemStatus(item.id, 'pending', 0)
            }
            inFlightProducedItemIds.delete(item.id)
            break
          }
          if (isTransientInfraError(err)) {
            const nextRetries = databaseService.incrementQueueRetryCount(item.id)
            ;(item as any).retryCount = nextRetries
            inFlightProducedItemIds.delete(item.id)
            if (nextRetries <= 3) {
              await new Promise(resolve => setTimeout(resolve, Math.min(5000, 1000 * nextRetries)))
              this.updateItemStatus(item.id, 'pending', 0)
            } else {
              this.updateItemStatus(item.id, 'failed', 100, t('AI 服务暂时繁忙，请稍后重试'), {
                isTimeout: isTimeoutError(err)
              })
            }
          } else {
            inFlightProducedItemIds.delete(item.id)
            this.updateItemStatus(
              item.id,
              'failed',
              100,
              err instanceof Error ? err.message : String(err),
              { isTimeout: isTimeoutError(err) }
            )
          }
        } finally {
          this.unmarkActive(item.id)
        }
      }
    }

    // 启动双车道或单车道生产者，并在全部落定后关闭队列（正常 EOF 路径）
    let lanePromises: Promise<void>[]
    if (laneBudget.dualLane) {
      const fastItems: AnalysisQueueItem[] = []
      const slowItems: AnalysisQueueItem[] = []
      for (const item of pendingItems) {
        if (isSlowLaneItem(item)) {
          slowItems.push(item)
        } else {
          fastItems.push(item)
        }
      }
      lanePromises = [runLane(fastItems, 'fast'), runLane(slowItems, 'slow')]
    } else {
      lanePromises = [runLane(pendingItems, 'single')]
    }

    const producersSettledPromise = Promise.allSettled(lanePromises).then(results => {
      // 正常完成路径：双车道全部落定后置 queueAccepting = false 并 close() 投递 EOF
      readyQueue.close()
      return results
    })

    const runGPUConsumer = async (): Promise<void> => {
      let earlyExited = false
      try {
        while (true) {
          if (signal.aborted) {
            earlyExited = true
            break
          }
          let entry: ReadyQueueEntry | { kind: 'eof' }
          try {
            entry = await readyQueue.pop(signal)
          } catch (popErr) {
            if (isAbortErrorLike(popErr, signal)) {
              earlyExited = true
              break
            }
            throw popErr
          }
          if (entry.kind === 'eof') break

          const item = entry.item
          if (!this.getQueueManager()?.hasItem(item.id)) {
            gpuSkippedOrDoneIds.add(item.id)
            this.handoverPendingIds.delete(item.id)
            inFlightProducedItemIds.delete(item.id)
            releaseHandoverPermit(item.id)
            continue
          }

          if (entry.kind === 'directory') {
            this.markActive(item.id)
            try {
              this.updateItemStatus(item.id, 'analyzing', 0)
              await this.directoryProcessor.processDirectory(item)
            } catch (dirErr: unknown) {
              const staleAction = (dirErr as any)?.staleWriteResolution?.action
              if (staleAction === 'aborted_db_closed') {
                abortedDbClosed = true
                earlyExited = true
                break
              }
              if (isAbortErrorLike(dirErr, signal)) {
                if (!abortedDbClosed) this.updateItemStatus(item.id, 'pending', 0)
                earlyExited = true
                break
              }
              this.updateItemStatus(
                item.id,
                'failed',
                100,
                dirErr instanceof Error ? dirErr.message : String(dirErr)
              )
            } finally {
              gpuSkippedOrDoneIds.add(item.id)
              this.unmarkActive(item.id)
            }
            continue
          }

          this.markActive(item.id)
          let shouldBreak = false
          try {
            const cpuOutcome = entry.cpuOutcome
            if (!this.getQueueManager()?.hasItem(item.id)) continue
            if (cpuOutcome.outcome === 'terminal') continue
            if (item.status === 'failed' || item.status === 'completed') continue

            let effectiveMode: AnalysisMode
            try {
              const wsConfig = await getCachedWorkspaceConfig(item.workspaceId ?? null)
              effectiveMode = wsConfig.effectiveParams.analysisMode
            } catch (cfgErr) {
              logger.warn(
                LogCategory.ANALYSIS_QUEUE,
                `[并行队列:GPU通道] 解析工作区有效模式失败，回退全局有效模式: ${item.name}`,
                cfgErr
              )
              effectiveMode = resolveEffectiveAnalysisMode(hasInstalledAiEngine)
            }

            const aiResult = await this.runAiPhaseWithFallback(item, signal, {
              effectiveMode,
              cpuSkipped: cpuOutcome.cpuSkipped,
              fingerprint: cpuOutcome.fingerprint
            })
            if (aiResult === 'aborted') {
              if (!signal.aborted) {
                abortedDbClosed = true
              }
              shouldBreak = true
            }
          } catch (err: unknown) {
            const errObj = err as { name?: string; message?: string } | null
            const staleAction = (err as any)?.staleWriteResolution?.action
            const isAbort = isAbortErrorLike(err, signal)
            const isStage2Timeout =
              err instanceof Stage2TimeoutError || errObj?.name === 'Stage2TimeoutError'

            if (staleAction === 'aborted_db_closed') {
              abortedDbClosed = true
              shouldBreak = true
            } else if (staleAction === 'requeued') {
              this.updateItemStatus(item.id, 'pending', 0)
            } else if (isAbort) {
              this.updateItemStatus(item.id, 'pending', 0)
              shouldBreak = true
            } else if (isStage2Timeout) {
              this.updateItemStatus(item.id, 'pending', 0)
            } else {
              this.updateItemStatus(
                item.id,
                'failed',
                100,
                err instanceof Error ? err.message : String(err),
                { isTimeout: isTimeoutError(err) }
              )
            }
          } finally {
            gpuSkippedOrDoneIds.add(item.id)
            inFlightProducedItemIds.delete(item.id)
            this.unmarkActive(item.id)
            this.handoverPendingIds.delete(item.id)
            releaseHandoverPermit(item.id)
          }

          if (options?.onItemConsumed) {
            try {
              await options.onItemConsumed(item)
            } catch {
              // 消费侧 best-effort 波次驱逐失败绝不阻断下一文件
            }
          }

          if (shouldBreak) {
            earlyExited = true
            break
          }
        }
      } catch (consumerErr) {
        earlyExited = true
        throw consumerErr
      } finally {
        if (earlyExited || signal.aborted || abortedDbClosed) {
          // 消费者早退路径：先置 queueAccepting = false + consumerExitController.abort()，
          // 语义分离 abort 与 producersSettled 确认（超时记为 unconfirmedProducerShutdown 不伪造已终止）
          readyQueue.stopAccepting()
          consumerExitController.abort()
          let shutdownTimer: ReturnType<typeof setTimeout> | null = null
          const settledOrTimeout = await Promise.race([
            producersSettledPromise.then(() => 'settled' as const),
            new Promise<'timeout'>(resolve => {
              shutdownTimer = setTimeout(() => resolve('timeout'), producerShutdownTimeoutMs)
              shutdownTimer.unref?.()
            })
          ])
          if (shutdownTimer) clearTimeout(shutdownTimer)
          if (settledOrTimeout === 'timeout') {
            unconfirmedProducerShutdown = true
            logger.warn(
              LogCategory.ANALYSIS_QUEUE,
              `[并行队列] 生产者退出确认超时 (${producerShutdownTimeoutMs}ms)，已转入强杀清理态`
            )
          }
          readyQueue.close()
        }
      }
    }

    if (
      getEditionPolicy().hasCapability('smart_hibernation_runtime') &&
      getEditionPolicy().hasCapability('generative_llm')
    ) {
      moduleHibernationCoordinator.notifyModuleResident('firefly-ai-engine')
    }
    this.activeParallelWorkspaceIds.clear()
    for (const item of pendingItems) {
      if (item.workspaceId != null) {
        this.activeParallelWorkspaceIds.add(item.workspaceId)
      }
    }

    let primaryError: unknown = null
    try {
      let consumerError: unknown = null
      try {
        await runGPUConsumer()
      } catch (err) {
        consumerError = err
      }

      let laneResults: PromiseSettledResult<void>[] = []
      if (!unconfirmedProducerShutdown) {
        laneResults = await producersSettledPromise
      }
      const laneErrors = laneResults
        .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
        .map(r => r.reason)

      if (laneErrors.length >= 2) {
        primaryError = new AggregateError(laneErrors, 'Dual-lane CPU producer failed in both lanes')
      } else if (laneErrors.length === 1) {
        primaryError = laneErrors[0]
      } else if (consumerError) {
        primaryError = consumerError
      }
    } finally {
      // 批次级 finally：严格按「独立 try/catch 回滚未完成残留项 -> close -> 幂等释放 permit」顺序收尾，
      // 回滚异常绝不掩盖 primaryError
      const drained = readyQueue.drainRemaining()
      if (!abortedDbClosed) {
        try {
          const rollbackIds = new Set<number>()
          for (const entry of drained) {
            rollbackIds.add(entry.item.id)
          }
          if (signal.aborted || primaryError !== null || unconfirmedProducerShutdown) {
            for (const item of pendingItems) {
              if (!gpuSkippedOrDoneIds.has(item.id)) {
                rollbackIds.add(item.id)
              }
            }
          }
          for (const id of inFlightProducedItemIds) {
            if (!gpuSkippedOrDoneIds.has(id)) {
              rollbackIds.add(id)
            }
          }
          for (const item of pendingItems) {
            if (!rollbackIds.has(item.id)) continue
            if (!this.getQueueManager()?.hasItem(item.id)) continue
            if (item.status !== 'completed' && item.status !== 'failed') {
              this.updateItemStatus(item.id, 'pending', 0)
            }
          }
        } catch (rollbackErr) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            '[并行队列] 批次收口回滚未完成项异常（不掩盖主错误）:',
            rollbackErr
          )
        }
      }

      readyQueue.close()

      for (const id of Array.from(heldHandoverIds.keys())) {
        releaseHandoverPermit(id)
      }
      this.activeParallelWorkspaceIds.clear()
      this.handoverPendingIds.clear()
      this.parallelItemPaths.clear()
    }

    if (primaryError !== null) {
      throw primaryError
    }
  }
}
