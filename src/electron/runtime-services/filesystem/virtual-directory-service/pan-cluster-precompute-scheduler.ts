import type { GetDimensionGroupsOptions } from '@firefly/types'
import { LogCategory, logger } from '@firefly/shared'
import { recordMainThreadOpDuration } from '@pro/perf/event-loop-monitor'
import { yieldToEventLoop } from '../../../utils/yield-to-event-loop'
import { databaseService } from '../../database/database-service'
import { omniService } from '../../system/omni-service'
import {
  buildDimensionTreeScopeKey,
  getCurrentDimensionTreeRev,
  readDimensionTreeSnapshot,
  resolveShowMissingFiles
} from './dimension-tree-snapshot-helper'

export interface PanClusterPrecomputeRequest {
  db: any
  workspaceId: number
  workspacePath?: string
  language?: string
  reason: string
  debounceMs?: number
  shouldYield?: () => boolean
  /** 预计算自然结束（含 up_to_date / precomputed / skipped / error）后回调，用于错峰唤醒视频后台回填器 */
  onSettled?: (outcome: PanClusterPrecomputeOutcome) => void
}

export interface PanClusterPrecomputeOutcome {
  status:
    | 'precomputed'
    | 'up_to_date'
    | 'skipped_omni_not_ready'
    | 'yielded'
    | 'in_flight'
    | 'error'
  workspaceId: number
  reason: string
  durationMs: number
}

export interface PanClusterPrecomputeSchedulerDeps {
  isOmniReady?: () => boolean
  executePrecompute?: (db: any, opts: GetDimensionGroupsOptions) => Promise<unknown>
  getDbEpoch?: () => number
  yieldFn?: () => Promise<void>
}

export const DEFAULT_PRECOMPUTE_DEBOUNCE_MS = 5000

interface QueuedPrecomputeEntry {
  scheduler: PanClusterPrecomputeScheduler
  req: PanClusterPrecomputeRequest
  resolve: (outcome: PanClusterPrecomputeOutcome) => void
}

/** 模块级跨工作区全局串行门控（并发上限 = 1） */
let globalPrecomputeActive = false
/** 模块级按 workspaceId 合并的待执行队列（保留每工作区最新请求，防覆盖丢失） */
const pendingByWorkspace = new Map<number, QueuedPrecomputeEntry>()

function makeYieldedOutcome(
  workspaceId: number,
  reason: string,
  start: number
): PanClusterPrecomputeOutcome {
  return {
    status: 'yielded',
    workspaceId,
    reason,
    durationMs: Math.round(performance.now() - start)
  }
}

/**
 * 泛维度标签聚类后台空闲预计算调度器 (#62)
 *
 * 在分析队列自然排空或批量入库完成后的空闲窗口，将受控维度树与泛维度聚类
 * （`pan_cluster_snapshots` + `dimension_tree_snapshots`）异步物化至 SQLite，
 * 消除海量标签工作区首次打开分类维度树时的读取热路径 JIT 聚类开销。
 *
 * 核心不变量：
 * 1. 严禁冷启动 Omni：仅当 `omniService.isReady() === true` 时运行，未就绪直接让出；
 * 2. 零无效重算：先以 O(1) SQL 校验 `dimension_tree_snapshots.tree_rev === currentRev`
 *    且 `sourceQuality === 'omni_full'`，已最新则直接短路；
 * 3. 前台优先让路：支持 `shouldYield()` 与 `cancelAll()`，新分析入队或暂停时立即取消待跑任务；
 * 4. 同工作区防抖单飞：高频触发自动合并为单次预计算，且同工作区同时最多 1 个在途任务。
 */
export class PanClusterPrecomputeScheduler {
  private readonly pendingTimers = new Map<number, ReturnType<typeof setTimeout>>()
  private readonly inFlightWorkspaces = new Set<number>()
  private readonly workspaceCancelEpochs = new Map<number, number>()
  private readonly deps: PanClusterPrecomputeSchedulerDeps
  private cancelEpoch = 0

  constructor(deps: PanClusterPrecomputeSchedulerDeps = {}) {
    this.deps = deps
  }

  private isOmniReady(): boolean {
    if (this.deps.isOmniReady) return this.deps.isOmniReady()
    return typeof omniService?.isReady === 'function' && Boolean(omniService.isReady())
  }

  private getDbEpoch(): number {
    if (this.deps.getDbEpoch) return this.deps.getDbEpoch()
    return typeof databaseService?.getDbEpoch === 'function' ? databaseService.getDbEpoch() : 0
  }

  private async yieldOnce(): Promise<void> {
    if (this.deps.yieldFn) {
      await this.deps.yieldFn()
      return
    }
    await yieldToEventLoop()
  }

  private async runPrecompute(db: any, opts: GetDimensionGroupsOptions): Promise<unknown> {
    if (this.deps.executePrecompute) {
      return this.deps.executePrecompute(db, opts)
    }
    const { TagTreeQuery } = await import('./TagTreeQuery')
    const query = new TagTreeQuery(db)
    try {
      return await query.getDimensionGroups(opts)
    } finally {
      query.dispose()
    }
  }

  private drainGlobalQueue(): void {
    if (globalPrecomputeActive) return
    const nextIter = pendingByWorkspace.entries().next()
    if (nextIter.done) return
    const [wsId, entry] = nextIter.value
    pendingByWorkspace.delete(wsId)
    void entry.scheduler
      .runSerializedWorkspacePrecompute(entry.req)
      .then(entry.resolve)
      .catch(() => {
        entry.resolve({
          status: 'error',
          workspaceId: entry.req.workspaceId,
          reason: entry.req.reason,
          durationMs: 0
        })
      })
  }

  /**
   * 立即执行单工作区泛维度聚类与维度树快照预计算（经模块级跨工作区全局串行门控）
   */
  async executeWorkspacePrecomputeNow(
    req: PanClusterPrecomputeRequest
  ): Promise<PanClusterPrecomputeOutcome> {
    const start = performance.now()
    const { db, workspaceId, reason } = req

    if (!db || typeof db.prepare !== 'function' || !Number.isFinite(workspaceId)) {
      return {
        status: 'error',
        workspaceId,
        reason,
        durationMs: 0
      }
    }

    if (this.inFlightWorkspaces.has(workspaceId)) {
      return {
        status: 'in_flight',
        workspaceId,
        reason,
        durationMs: Math.round(performance.now() - start)
      }
    }

    if (globalPrecomputeActive) {
      return new Promise<PanClusterPrecomputeOutcome>(resolve => {
        const prev = pendingByWorkspace.get(workspaceId)
        if (prev) {
          prev.resolve(makeYieldedOutcome(workspaceId, prev.req.reason, start))
        }
        pendingByWorkspace.set(workspaceId, { scheduler: this, req, resolve })
      })
    }

    return this.runSerializedWorkspacePrecompute(req)
  }

  private async runSerializedWorkspacePrecompute(
    req: PanClusterPrecomputeRequest
  ): Promise<PanClusterPrecomputeOutcome> {
    const start = performance.now()
    const { db, workspaceId, workspacePath, language = 'zh-CN', reason, shouldYield } = req
    const startDbEpoch = this.getDbEpoch()
    const startCancelEpoch = this.cancelEpoch
    const startWsCancelEpoch = this.workspaceCancelEpochs.get(workspaceId)

    const isCanceledOrDbStale = (): boolean =>
      this.cancelEpoch !== startCancelEpoch ||
      this.workspaceCancelEpochs.get(workspaceId) !== startWsCancelEpoch ||
      this.getDbEpoch() !== startDbEpoch ||
      db.open === false

    const isStaleOrYielded = (): boolean => Boolean(shouldYield?.()) || isCanceledOrDbStale()

    globalPrecomputeActive = true
    this.inFlightWorkspaces.add(workspaceId)
    try {
      // 1. 入口让路 + shouldYield / dbEpoch / cancelAll 复检
      await this.yieldOnce()
      if (isStaleOrYielded()) {
        return makeYieldedOutcome(workspaceId, reason, start)
      }

      if (!this.isOmniReady()) {
        return {
          status: 'skipped_omni_not_ready',
          workspaceId,
          reason,
          durationMs: Math.round(performance.now() - start)
        }
      }

      // 2. buildDimensionTreeScopeKey 前让路与复检
      await this.yieldOnce()
      if (isStaleOrYielded()) {
        return makeYieldedOutcome(workspaceId, reason, start)
      }

      const showMissing = resolveShowMissingFiles()
      const opts: GetDimensionGroupsOptions = {
        workspaceId,
        workspaceDirectoryPath: workspacePath,
        language,
        deferPanClustering: false,
        allowStaleSnapshot: false,
        forceRefresh: true,
        _isIdleWarmup: true
      } as GetDimensionGroupsOptions

      const scopeStart = performance.now()
      const { scopeKey } = buildDimensionTreeScopeKey(db, opts, showMissing, language)
      const currentRev = getCurrentDimensionTreeRev(db)
      recordMainThreadOpDuration(
        'pan_cluster.precompute_scope_check',
        performance.now() - scopeStart
      )

      const existing = await readDimensionTreeSnapshot(db, scopeKey)
      // 异步段恢复后复检
      if (isStaleOrYielded()) {
        return makeYieldedOutcome(workspaceId, reason, start)
      }
      if (existing && existing.treeRev === currentRev && existing.sourceQuality === 'omni_full') {
        return {
          status: 'up_to_date',
          workspaceId,
          reason,
          durationMs: Math.round(performance.now() - start)
        }
      }

      // 3. runPrecompute 前让路与复检
      await this.yieldOnce()
      if (isStaleOrYielded()) {
        return makeYieldedOutcome(workspaceId, reason, start)
      }

      await this.runPrecompute(db, opts)
      // 异步段完成后复检：若期间发生切区（dbEpoch 变化）、DB 关闭或 cancelAll/cancelWorkspace，丢弃旧段结果
      if (isCanceledOrDbStale()) {
        return makeYieldedOutcome(workspaceId, reason, start)
      }

      const durationMs = Math.round(performance.now() - start)
      logger.info(
        LogCategory.VIRTUAL_DIRECTORY,
        `[泛维度后台预计算] 工作区 ${workspaceId} 物化完成 (reason=${reason}, ${durationMs}ms)`
      )
      return {
        status: 'precomputed',
        workspaceId,
        reason,
        durationMs
      }
    } catch (err) {
      if (isCanceledOrDbStale()) {
        return makeYieldedOutcome(workspaceId, reason, start)
      }
      logger.warn(
        LogCategory.VIRTUAL_DIRECTORY,
        `[泛维度后台预计算] 工作区 ${workspaceId} 预计算降级失败 (reason=${reason}):`,
        err
      )
      return {
        status: 'error',
        workspaceId,
        reason,
        durationMs: Math.round(performance.now() - start)
      }
    } finally {
      this.inFlightWorkspaces.delete(workspaceId)
      globalPrecomputeActive = false
      this.drainGlobalQueue()
    }
  }

  /**
   * 登记防抖异步预计算任务（同 workspaceId 合并防抖，不阻塞主队列或调用方）
   */
  scheduleWorkspacePrecompute(req: PanClusterPrecomputeRequest): void {
    const { workspaceId, debounceMs = DEFAULT_PRECOMPUTE_DEBOUNCE_MS } = req
    if (!Number.isFinite(workspaceId)) return

    const existingTimer = this.pendingTimers.get(workspaceId)
    if (existingTimer) {
      clearTimeout(existingTimer)
    }

    const timer = setTimeout(
      () => {
        this.pendingTimers.delete(workspaceId)
        void this.executeWorkspacePrecomputeNow(req).then(outcome => {
          if (outcome.status !== 'yielded') {
            try {
              req.onSettled?.(outcome)
            } catch {
              // ignore callback error
            }
          }
        })
      },
      Math.max(0, debounceMs)
    )

    if (typeof (timer as any).unref === 'function') {
      ;(timer as any).unref()
    }
    this.pendingTimers.set(workspaceId, timer)
  }

  cancelWorkspace(workspaceId: number): void {
    this.workspaceCancelEpochs.set(
      workspaceId,
      (this.workspaceCancelEpochs.get(workspaceId) ?? 0) + 1
    )
    const timer = this.pendingTimers.get(workspaceId)
    if (timer) {
      clearTimeout(timer)
      this.pendingTimers.delete(workspaceId)
    }
    const queued = pendingByWorkspace.get(workspaceId)
    if (queued && queued.scheduler === this) {
      pendingByWorkspace.delete(workspaceId)
      queued.resolve(makeYieldedOutcome(workspaceId, queued.req.reason, performance.now()))
    }
  }

  cancelAll(): void {
    this.cancelEpoch += 1
    for (const timer of this.pendingTimers.values()) {
      clearTimeout(timer)
    }
    this.pendingTimers.clear()
    for (const [wsId, queued] of pendingByWorkspace.entries()) {
      if (queued.scheduler === this) {
        pendingByWorkspace.delete(wsId)
        queued.resolve(makeYieldedOutcome(wsId, queued.req.reason, performance.now()))
      }
    }
  }

  getPendingCount(): number {
    let queuedCount = 0
    for (const entry of pendingByWorkspace.values()) {
      if (entry.scheduler === this) queuedCount += 1
    }
    return this.pendingTimers.size + queuedCount
  }

  isInFlight(workspaceId: number): boolean {
    return this.inFlightWorkspaces.has(workspaceId)
  }
}

export const panClusterPrecomputeScheduler = new PanClusterPrecomputeScheduler()
