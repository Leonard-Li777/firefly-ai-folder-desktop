import * as os from 'node:os'
import { logger, LogCategory } from '@firefly/shared'
import { LeaseRegistry } from '../lease-registry'
import { computeHibernationMemoryThreshold, MemoryProbe, memoryProbe } from '../memory-probe'
import { IModuleRuntimeStore, moduleRuntimeStore } from '../module-runtime-store'
import { projectMemoryGauges } from '../memory-gauges'
import {
  AdmissionToken,
  ANALYSIS_SUITE_IDLE_TIMEOUT_MS,
  AsyncMutex,
  CANCEL_AWAIT_STOP_TIMEOUT_MS,
  CANCEL_INTENT_HARD_TTL_MS,
  CANCEL_INTENT_MIN_TTL_MS,
  CancelSwapResult,
  COLD_START_DEFAULT_TIMEOUT_MS,
  COLD_START_MIN_TIMEOUT_MS,
  CRASH_BREAKER_THRESHOLD,
  CRASH_WINDOW_MS,
  DRAIN_CANCELABLE_WINDOW_MS,
  DrainTransactionContext,
  GateQueueWaiter,
  GateRequest,
  HIBERNATABLE_TARGET_CATALOG,
  HibernationColdStartError,
  HibernationGateAbortedError,
  HibernationLeaseHandle,
  HibernationSnapshot,
  IEngineBridgeService,
  IN_FLIGHT_OP_NO_PROGRESS_HARD_TIMEOUT_MS,
  IN_FLIGHT_OP_STALL_TIMEOUT_MS,
  InFlightPhysicalOp,
  InflightLoad,
  IPowerMonitorService,
  LEASE_SWAP_DRAIN_TIMEOUT_MS,
  LIFECYCLE_OWNER_MAX_TTL_MS,
  LifecycleOperation,
  LifecycleToken,
  MAX_GRACE_PERIOD_MS,
  ModuleRuntimeMetric,
  ModuleRuntimeState,
  ProcessTreeIdentity,
  STABLE_RESIDENT_RESET_MS,
  STOP_COMPLETION_HARD_TIMEOUT_MS,
  STOP_SERVICE_HARD_TIMEOUT_MS,
  StoppingTaskEntry,
  StopServiceResult,
  SuppressedStoppingIdentityEntry,
  SwapCancelContext,
  SwapRollbackSnapshot,
  TargetCancelIntentEntry,
  TTS_IDLE_TIMEOUT_MS
} from '../types'
import type { ModuleHibernationCoordinatorOptions, OmniLifecycleProvider } from './types'
import { AdapterLoadOutcome, resolveHibernationTargetAdapter } from '../target-adapter'

import { CoordinatorProcessOpsMixin } from './coordinator-process-ops'

export abstract class CoordinatorSwapAndGateMixin extends CoordinatorProcessOpsMixin {
  // ==========================================
  // 大模型热切换事务与取消协作上下文 (Ticket 08)
  // ==========================================

  /**
   * 前置收敛目标模块所有在途物理操作 (15s 上限)
   */
  async awaitAllInFlightOpsSettled(
    targetId: string,
    cancelCtx: SwapCancelContext,
    timeoutMs = 15_000
  ): Promise<void> {
    const ops = Array.from(this.activeInFlightOps.values()).filter(o => o.targetId === targetId)
    for (const op of ops) {
      cancelCtx.inFlightOps.set(op.opId, op)
    }

    const settleResults = await Promise.allSettled(
      ops.map(async op => {
        if (op.status === 'settled') return 'settled'
        if (op.status === 'failed_unknown') return 'failed_unknown'

        op.abortController?.abort()
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined
        try {
          const timeoutP = new Promise<'timeout'>(r => {
            timeoutTimer = setTimeout(() => r('timeout'), timeoutMs)
          })
          const raceRes = await Promise.race([
            op.completionPromise?.then(() =>
              (op.status as string) === 'failed_unknown'
                ? ('failed_unknown' as const)
                : ('settled' as const)
            ) ?? Promise.resolve('settled' as const),
            timeoutP
          ])
          if (raceRes === 'timeout' || (op.status as string) === 'failed_unknown') {
            this.finalizeOpAsFailedUnknown(op)
            return 'failed_unknown'
          } else {
            this.finalizeOpAsSettled(op)
            return 'settled'
          }
        } catch {
          this.finalizeOpAsFailedUnknown(op)
          return 'failed_unknown'
        } finally {
          if (timeoutTimer) clearTimeout(timeoutTimer)
        }
      })
    )

    const hasUnsettled = settleResults.some(
      res =>
        res.status === 'rejected' || (res.status === 'fulfilled' && res.value === 'failed_unknown')
    )
    if (hasUnsettled) {
      throw new HibernationGateAbortedError(
        targetId,
        'UNLOAD_ESCALATED',
        '模块部分在途进程释放超时，已启动安全保护'
      )
    }
  }

  /**
   * 中止目标引擎所有在途业务租约
   */
  cancelInFlightEngineLeases(targetId: string, reason: string): void {
    if (!this.leaseRegistryInstance) return
    if (typeof (this.leaseRegistryInstance as any).cancelAllByTarget === 'function') {
      try {
        ;(this.leaseRegistryInstance as any).cancelAllByTarget(targetId, reason)
      } catch {}
    }
    const leases = (this.leaseRegistryInstance as any).leases
    if (leases instanceof Map) {
      for (const lease of leases.values()) {
        if (lease.targetId === targetId && !lease.released) {
          try {
            lease.abortController.abort(reason)
          } catch {}
        }
      }
    }
  }

  /**
   * 等待业务租约排空（带超时上界）
   */
  async waitForLeasesDrained(targetId: string, timeoutMs: number): Promise<boolean> {
    if (!this.leaseRegistryInstance) return true
    if (this.leaseRegistryInstance.countActiveByTarget(targetId) === 0) return true

    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      if (this.leaseRegistryInstance.countActiveByTarget(targetId) === 0) {
        return true
      }
      await new Promise(r => setTimeout(r, 100))
    }
    return this.leaseRegistryInstance.countActiveByTarget(targetId) === 0
  }

  /**
   * 本地大模型热切换事务 (beginModelSwap)
   * 遵循 L3 规格书 §2.1 契约：
   * 1. 最高调度优先级，由 engineLifecycleMutex 全局互斥锁守护；
   * 2. 进入临界区前同步执行 holdSwap(targetId)，阻止新请求并清算分桶；
   * 3. 推进代次 bumpEpoch 作废在途操作，中止旧在途租约并受 10s 硬上界约束；
   * 4. 构建 SwapCancelContext 协作取消上下文，支持极速协作取消；
   * 5. 严格前置确认旧进程退出（stopped_confirmed），失败坚决阻断新模型启动；
   * 6. 新模型加载成功后原子释放换型锁，向 UI 广播换型完成。
   */
  async beginModelSwap(
    targetId: string,
    nextModelId: string
  ): Promise<{ status: 'swapped'; generation: number }> {
    this.holdSwap(targetId)

    const cancelAbortCtrl = new AbortController()
    const currentRt = this.runtimeStore.get(targetId)
    if (!currentRt) {
      this.releaseSwapHold(targetId)
      throw new Error(`Target not found in runtimeStore: ${targetId}`)
    }

    const cancelCtx: SwapCancelContext = {
      targetId,
      swapTokenId: 'pending_lock',
      abortController: cancelAbortCtrl,
      cancelRequested: false,
      inFlightOps: new Map<string, InFlightPhysicalOp>(),
      inFlightStoppingState: 'none',
      rollbackSnapshot: {
        generation: currentRt.modelGeneration,
        residentBytes: currentRt.residentBytes,
        residentSample: currentRt.residentSample ? { ...currentRt.residentSample } : undefined,
        lastReleased: currentRt.lastReleased ? { ...currentRt.lastReleased } : undefined
      }
    }
    this.swapCancelContexts.set(targetId, cancelCtx)

    let finalGeneration = currentRt.modelGeneration

    try {
      await this.engineLifecycleMutex.runExclusive(async () => {
        if (cancelCtx.cancelRequested) {
          cancelCtx.rollbackHandledByCancel = true
          throw new HibernationGateAbortedError(targetId, 'MODEL_SWAPPED', '本地大模型切换已被取消')
        }

        const rtBefore = this.runtimeStore.get(targetId) ?? currentRt
        const previousGeneration = rtBefore.modelGeneration
        const nextGeneration = this.bumpModelGeneration(targetId)
        finalGeneration = nextGeneration

        let swapToken: LifecycleToken | undefined
        try {
          try {
            swapToken = this.beginLifecycleOperation(targetId, 'model_swap')
          } catch (err) {
            logger.error(
              LogCategory.SYSTEM,
              `[Coordinator] failed_to_begin_lifecycle_operation_model_swap: targetId=${targetId}`,
              err
            )
          }

          if (!swapToken) {
            const stubToken: LifecycleToken = {
              targetId,
              operation: 'model_swap',
              tokenId: 'rollback_stub',
              epoch: this.currentEpoch(targetId),
              modelGeneration: nextGeneration,
              grantedAt: Date.now()
            }
            this.restoreModelGeneration(targetId, stubToken, nextGeneration, previousGeneration)
            throw new HibernationGateAbortedError(
              targetId,
              'OPERATION_LOCKED',
              '无法获取模型换型生命周期属主令牌'
            )
          }

          cancelCtx.swapTokenId = swapToken.tokenId

          const assertSwapActive = () => {
            const ctx = this.swapCancelContexts.get(targetId)
            if (
              ctx?.cancelRequested ||
              !this.isSwapInProgress(targetId) ||
              this.activeLifecycleOwner.get(targetId)?.tokenId !== swapToken!.tokenId
            ) {
              if (ctx?.cancelRequested) {
                ctx.rollbackHandledByCancel = true
              }
              throw new HibernationGateAbortedError(
                targetId,
                'MODEL_SWAPPED',
                '本地大模型切换已被取消或已被其他操作接管'
              )
            }
          }

          const raceCancel = <T>(p: Promise<T>): Promise<T> => {
            p.catch(err => {
              logger.debug(
                LogCategory.SYSTEM,
                `[Coordinator] raceCancel consumed late rejection: targetId=${targetId}`,
                err
              )
            })
            if (cancelAbortCtrl.signal.aborted) {
              assertSwapActive()
            }
            let onAbort: (() => void) | undefined
            const cancelP = new Promise<T>((_, reject) => {
              onAbort = () => {
                try {
                  assertSwapActive()
                } catch (e) {
                  reject(e)
                }
              }
              cancelAbortCtrl.signal.addEventListener('abort', onAbort, { once: true })
            })
            return Promise.race([p, cancelP]).finally(() => {
              if (onAbort) {
                cancelAbortCtrl.signal.removeEventListener('abort', onAbort)
              }
            })
          }

          // 进入换型临界区同步跃迁为 draining 状态
          this.commitRuntimeSnapshot(swapToken, d => {
            d.state = 'draining'
            d.modelGeneration = nextGeneration
            d.lastReleased = undefined
            d.residentSample = undefined
          })

          const residentBytesAtEntry = currentRt.residentBytes
          this.invalidateInflight(targetId, 'MODEL_SWAPPED')

          // 统一收敛目标模块所有在途操作 (15s 上限)
          await raceCancel(this.awaitAllInFlightOpsSettled(targetId, cancelCtx))
          assertSwapActive()

          // 中止在途租约并有界等待排空
          this.cancelInFlightEngineLeases(targetId, 'MODEL_SWAPPED')
          assertSwapActive()

          this.setPendingSwapDraining(targetId, true)
          let drained = false
          try {
            drained = await raceCancel(
              this.waitForLeasesDrained(targetId, LEASE_SWAP_DRAIN_TIMEOUT_MS)
            )
          } finally {
            this.setPendingSwapDraining(targetId, false)
          }
          assertSwapActive()

          // 物理副作用收敛：若旧身份已在途停机，直接复用其停机任务并 await 结果 (P1-03)
          const oldStoppingKey = this.targetStoppingIdentity.get(targetId)
          if (oldStoppingKey) {
            const oldStoppingEntry = this.activeStoppingTasksByIdentity.get(oldStoppingKey)
            if (oldStoppingEntry && oldStoppingEntry.status !== 'stopped_confirmed') {
              logger.info(
                LogCategory.SYSTEM,
                `[Coordinator] 换型前置等待已在途停机任务: targetId=${targetId}, oldStoppingKey=${oldStoppingKey}`
              )
              cancelCtx.inFlightStoppingIdentity = oldStoppingEntry.identity
              cancelCtx.inFlightStoppingState = 'in_flight'
              const prevRes = await raceCancel(oldStoppingEntry.resultPromise)
              cancelCtx.inFlightStoppingState = 'settled'
              cancelCtx.inFlightStoppingResult = prevRes
              assertSwapActive()
              if (prevRes.status !== 'stopped_confirmed') {
                if (
                  this.engineBridgeServiceInstance?.isProcessTreeExited(oldStoppingEntry.identity)
                ) {
                  this.activeStoppingTasksByIdentity.delete(oldStoppingKey)
                  if (this.targetStoppingIdentity.get(targetId) === oldStoppingKey) {
                    this.targetStoppingIdentity.delete(targetId)
                  }
                } else {
                  this.commitRuntimeSnapshot(swapToken, d => {
                    d.state = 'error'
                    d.lastFailureKind = 'unload'
                    d.modelGeneration = previousGeneration
                    d.unloadFailStreak += 1
                  })
                  throw new HibernationGateAbortedError(
                    targetId,
                    'UNLOAD_ESCALATED',
                    '本地大模型切换失败，旧模型进程退出失败，请重启应用'
                  )
                }
              }
            }
          }

          // 采样当前旧进程物理身份
          const oldIdentity = this.engineBridgeServiceInstance?.currentIdentity
            ? this.engineBridgeServiceInstance.currentIdentity(targetId)
            : undefined

          let isRunning = false
          try {
            isRunning =
              oldIdentity !== undefined &&
              (this.engineBridgeServiceInstance?.isServiceRunning
                ? this.engineBridgeServiceInstance.isServiceRunning(targetId)
                : false)
          } catch {
            isRunning = true
          }

          const mustStop = !drained || isRunning || oldIdentity !== undefined

          if (mustStop && oldIdentity !== undefined) {
            let stopped = false
            try {
              cancelCtx.inFlightStoppingIdentity = oldIdentity
              cancelCtx.inFlightStoppingState = 'in_flight'
              const stopResult = await raceCancel(this.stopServiceBounded(targetId, oldIdentity))
              cancelCtx.inFlightStoppingState = 'settled'
              cancelCtx.inFlightStoppingResult = stopResult
              stopped = stopResult.status === 'stopped_confirmed'
            } catch (err) {
              logger.error(
                LogCategory.SYSTEM,
                `[Coordinator] engine_stop_escalate_unexpected: targetId=${targetId}`,
                err
              )
              stopped = false
            }
            assertSwapActive()

            // 无论停机成败，强制收敛租约
            this.leaseRegistryInstance?.forceReleaseByTarget(targetId)
            assertSwapActive()

            if (!stopped) {
              logger.error(
                LogCategory.SYSTEM,
                `[Coordinator] 旧模型停机未确证退出，阻断新模型启动: targetId=${targetId}`
              )
              this.commitRuntimeSnapshot(swapToken, d => {
                d.state = 'error'
                d.lastFailureKind = 'unload'
                d.modelGeneration = previousGeneration
                d.unloadFailStreak += 1
              })
              const clusterId = HIBERNATABLE_TARGET_CATALOG[targetId]?.clusterId
              if (clusterId) {
                this.onClusterActivityChanged(clusterId)
              }
              throw new HibernationGateAbortedError(
                targetId,
                'UNLOAD_ESCALATED',
                '本地大模型切换失败，旧模型进程无法退出，请重启应用'
              )
            }

            // 旧进程确证退出，原子归位 hibernated
            this.commitRuntimeSnapshot(swapToken, d => {
              d.state = 'hibernated'
              d.unloadFailStreak = 0
              if (residentBytesAtEntry > 0) {
                const kind = currentRt.effectiveMemoryKind ?? 'ram'
                d.lastReleasedBytes = residentBytesAtEntry
                d.lastReleased = {
                  bytes: residentBytesAtEntry,
                  releasedAt: Date.now(),
                  modelGeneration: d.modelGeneration,
                  kind,
                  state: 'available'
                }
              }
            })
            const clusterId = HIBERNATABLE_TARGET_CATALOG[targetId]?.clusterId
            if (clusterId) {
              this.onClusterActivityChanged(clusterId)
            }
          } else {
            this.leaseRegistryInstance?.forceReleaseByTarget(targetId)
            assertSwapActive()
            this.commitRuntimeSnapshot(swapToken, d => {
              d.state = 'hibernated'
              d.unloadFailStreak = 0
              if (residentBytesAtEntry > 0) {
                const kind = currentRt.effectiveMemoryKind ?? 'ram'
                d.lastReleasedBytes = residentBytesAtEntry
                d.lastReleased = {
                  bytes: residentBytesAtEntry,
                  releasedAt: Date.now(),
                  modelGeneration: d.modelGeneration,
                  kind,
                  state: 'available'
                }
              }
            })
            const clusterId = HIBERNATABLE_TARGET_CATALOG[targetId]?.clusterId
            if (clusterId) {
              this.onClusterActivityChanged(clusterId)
            }
          }

          assertSwapActive()

          // 携带换型 Token 进入单飞冷启动新模型
          const loadPromise = this.startSingleFlightLoadWithToken(swapToken, nextModelId)
          const loadOp = Array.from(this.activeInFlightOps.values()).find(
            op => op.targetId === targetId && op.type === 'load'
          )
          if (loadOp) {
            cancelCtx.inFlightLoadOpId = loadOp.opId
          }
          await raceCancel(loadPromise)
          cancelCtx.committed = true
        } finally {
          // 仅当未发生协作取消交接时，换型协程才主动终结属主 (P1-01)
          if (
            swapToken &&
            !cancelCtx.rollbackHandledByCancel &&
            this.activeLifecycleOwner.get(targetId)?.tokenId === swapToken.tokenId
          ) {
            this.endLifecycleOperation(swapToken)
          }
        }
      })
      return { status: 'swapped', generation: finalGeneration }
    } finally {
      // 仅当未发生协作取消交接时，换型协程才清理上下文与换型持有 (P1-01)
      if (!cancelCtx.rollbackHandledByCancel) {
        this.swapCancelContexts.delete(targetId)
        this.releaseSwapHold(targetId)
      }
    }
  }

  /**
   * 取消大模型热切换 (cancelModelSwap)
   */
  async cancelModelSwap(targetId: string): Promise<CancelSwapResult> {
    const cancelCtx = this.swapCancelContexts.get(targetId)
    if (!cancelCtx || !this.isSwapInProgress(targetId) || cancelCtx.committed) {
      return { status: cancelCtx?.committed ? 'already_committed' : 'no_swap_in_progress' }
    }

    // 锁外同步设置取消意图与持久标记
    this.registerCancelIntent(targetId)
    cancelCtx.cancelRequested = true

    const stoppingKey = this.targetStoppingIdentity.get(targetId)
    if (stoppingKey) {
      const stoppingEntry = this.activeStoppingTasksByIdentity.get(stoppingKey)
      if (stoppingEntry) {
        this.globalSuppressedStoppingIdentities.set(stoppingKey, {
          targetId,
          identity: stoppingEntry.identity,
          suppressedAt: Date.now()
        })
      }
    }

    cancelCtx.abortController.abort()

    try {
      return await this.engineLifecycleMutex.runExclusive(async (): Promise<CancelSwapResult> => {
        if (cancelCtx.committed) {
          logger.info(
            LogCategory.SYSTEM,
            `[Coordinator] 取消换型到达时换型已完成提交: targetId=${targetId}`
          )
          return { status: 'already_committed' }
        }

        cancelCtx.rollbackHandledByCancel = true

        // 回收在途物理操作
        const allTargetOps = Array.from(this.activeInFlightOps.values()).filter(
          o => o.targetId === targetId
        )
        for (const op of allTargetOps) {
          if (op.status === 'running') {
            op.abortController?.abort()
            const timeoutP = new Promise<void>(r => setTimeout(r, 5_000))
            await Promise.race([op.completionPromise, timeoutP]).catch(() => {})
          }
        }

        // 接管在途停机任务并有界等待
        if (stoppingKey) {
          const stoppingEntry = this.activeStoppingTasksByIdentity.get(stoppingKey)
          if (stoppingEntry && stoppingEntry.status === 'running') {
            stoppingEntry.submissionSuppressed = true
            let cancelTimer: ReturnType<typeof setTimeout> | undefined
            const timeoutP = new Promise<void>(r => {
              cancelTimer = setTimeout(r, CANCEL_AWAIT_STOP_TIMEOUT_MS)
            })
            await Promise.race([stoppingEntry.resultPromise, timeoutP]).catch(() => {})
            if (cancelTimer) clearTimeout(cancelTimer)
          }
        }

        const rollback = cancelCtx.rollbackSnapshot
        const stoppingRes = cancelCtx.inFlightStoppingResult
        const confirmedStopped = stoppingRes?.status === 'stopped_confirmed'
        const stoppingFailed = stoppingRes?.status === 'failed_unknown'
        const stoppingInFlight =
          cancelCtx.inFlightStoppingState === 'in_flight' || stoppingKey !== undefined

        const oldId = this.engineBridgeServiceInstance?.currentIdentity
          ? this.engineBridgeServiceInstance.currentIdentity(targetId)
          : undefined
        const isRunning =
          oldId !== undefined &&
          (this.engineBridgeServiceInstance?.isServiceRunning
            ? this.engineBridgeServiceInstance.isServiceRunning(targetId)
            : false)

        const currentToken = this.activeLifecycleOwner.get(targetId)
        const applyRollback = (draft: ModuleRuntimeState) => {
          if (confirmedStopped) {
            draft.state = 'hibernated'
            draft.modelGeneration = rollback ? rollback.generation : draft.modelGeneration
            draft.residentBytes = 0
            draft.residentSample = undefined
            if (rollback?.lastReleased) {
              draft.lastReleased = { ...rollback.lastReleased, state: 'available' }
            }
          } else if (stoppingFailed || (stoppingInFlight && !confirmedStopped)) {
            draft.state = 'error'
            draft.lastFailureKind = 'unload'
            draft.modelGeneration = rollback ? rollback.generation : draft.modelGeneration
            draft.residentBytes = 0
            draft.residentSample = undefined
          } else if (isRunning) {
            draft.state = 'resident'
            draft.modelGeneration = rollback ? rollback.generation : draft.modelGeneration
            draft.residentSince = Date.now()
            draft.crashStreak = 0
            draft.lastCrashGeneration = undefined
            draft.lastFailureKind = undefined
            draft.errorPhase = undefined
            draft.errorMessage = undefined
            draft.lastErrorI18nKey = undefined
            draft.residentBytes = rollback ? rollback.residentBytes : draft.residentBytes
            draft.residentSample = rollback ? rollback.residentSample : undefined
            draft.lastReleased = undefined
          } else {
            draft.state = 'hibernated'
            draft.modelGeneration = rollback ? rollback.generation : draft.modelGeneration
            draft.residentBytes = 0
            draft.residentSample = undefined
            if (rollback?.lastReleased) {
              draft.lastReleased = { ...rollback.lastReleased, state: 'available' }
            }
          }
        }

        if (currentToken && currentToken.operation === 'model_swap') {
          this.commitRuntimeSnapshot(currentToken, applyRollback)
          this.endLifecycleOperation(currentToken)
        } else {
          this.runtimeStore.update(targetId, applyRollback)
        }

        const clusterId = HIBERNATABLE_TARGET_CATALOG[targetId]?.clusterId
        if (clusterId) {
          this.onClusterActivityChanged(clusterId)
        }
        return { status: 'cancelled' }
      })
    } finally {
      const currentToken = this.activeLifecycleOwner.get(targetId)
      if (!currentToken || currentToken.operation !== 'model_swap') {
        this.swapCancelContexts.delete(targetId)
        this.targetCancelIntent.delete(targetId)
      }
      this.releaseSwapHold(targetId)
    }
  }

  // ==========================================
  // 槽位兼容与通知方法
  // ==========================================

  /** 准入槽位兼容方法 */
  tryAcquireAdmissionSlot(
    targetId: string,
    _epoch?: number,
    operation: LifecycleOperation = 'unload_retry'
  ): AdmissionToken | undefined {
    return this.beginLifecycleOperation(targetId, operation)
  }

  releaseAdmissionSlot(token?: AdmissionToken): void {
    this.endLifecycleOperation(token)
  }

  /**
   * 群组是否安全可排空 (Ticket 09)
   * 仅当群组无活跃业务租约时允许优雅排空
   */
  isClusterDrainSafe(clusterId: 'analysis_suite' | 'tts_media'): boolean {
    if (!this.leaseRegistryInstance) return true
    return this.leaseRegistryInstance.countActive(clusterId) === 0
  }

  // ==========================================
  // Gate 分桶等待队列原语 (Ticket 09)
  // ==========================================

  /**
   * 挂起等待者入目标分桶队列
   */
  enqueueForTarget(req: GateRequest): Promise<HibernationLeaseHandle> {
    let resolveFn!: (h: HibernationLeaseHandle) => void
    let rejectFn!: (err: Error) => void
    const p = new Promise<HibernationLeaseHandle>((resolve, reject) => {
      resolveFn = resolve
      rejectFn = reject
    })
    const waiter: GateQueueWaiter = {
      req,
      resolve: resolveFn,
      reject: rejectFn
    }
    const bucket = this.gateWaiters.get(req.targetId) ?? []
    bucket.push(waiter)
    this.gateWaiters.set(req.targetId, bucket)
    return p
  }

  /**
   * 分桶唤醒等待者并链入单飞加载或直接授予
   */
  dispatchWaitingForTarget(targetId: string, error?: Error): void {
    const bucket = this.gateWaiters.get(targetId)
    if (!bucket || bucket.length === 0) return
    this.gateWaiters.delete(targetId)

    if (error) {
      for (const waiter of bucket) {
        try {
          waiter.reject(error)
        } catch {}
      }
      return
    }

    ;(async () => {
      try {
        const rt = this.runtimeStore.get(targetId)
        if (rt?.state === 'hibernated') {
          await this.startSingleFlightLoad(targetId)
        }
        for (const waiter of bucket) {
          try {
            const handle = this.acquireLeaseForRequest(waiter.req)
            waiter.resolve(handle)
          } catch (e) {
            waiter.reject(e as Error)
          }
        }
      } catch (err) {
        for (const waiter of bucket) {
          try {
            waiter.reject(err as Error)
          } catch {}
        }
      }
    })()
  }

  /**
   * 分桶全量拒绝清算
   */
  rejectAllForTarget(targetId: string, error: HibernationGateAbortedError): number {
    const bucket = this.gateWaiters.get(targetId)
    if (!bucket || bucket.length === 0) return 0
    this.gateWaiters.delete(targetId)
    for (const waiter of bucket) {
      try {
        waiter.reject(error)
      } catch {}
    }
    return bucket.length
  }

  // ==========================================
  // 两阶段排空流水线 (Ticket 09)
  // ==========================================

  /**
   * 清除在途排空事务
   */
  clearDrain(targetId: string, ctx?: DrainTransactionContext): void {
    const cur = this.activeDrain.get(targetId)
    if (!ctx || cur === ctx) {
      if (cur?.cancelWindowTimer) {
        clearTimeout(cur.cancelWindowTimer)
        cur.cancelWindowTimer = undefined
      }
      this.activeDrain.delete(targetId)
    }
  }

  /**
   * 阶段 2 不可逆临界点守卫
   */
  guardBeforeIrreversibleDrain(ctx: DrainTransactionContext): boolean {
    if (ctx.cancelRequested || ctx.irreversible) return false
    if (this.isSwapInProgress(ctx.targetId) || this.currentEpoch(ctx.targetId) !== ctx.epoch) {
      logger.info(
        LogCategory.SYSTEM,
        `[Coordinator] drain_yielded_to_swap: targetId=${ctx.targetId}`
      )
      return false
    }
    ctx.irreversible = true
    if (ctx.cancelWindowTimer) {
      clearTimeout(ctx.cancelWindowTimer)
      ctx.cancelWindowTimer = undefined
    }
    return true
  }

  /**
   * 模块两阶段排空核心原语 (drainModuleTwoStage)
   * 阶段 1: 500ms 可撤销窗口 (新任务入场即时恢复 resident)
   * 阶段 2: 不可逆卸载 (新任务入分桶等待冷启动)
   */
  async drainModuleTwoStage(targetId: string): Promise<boolean> {
    if (this.isSwapInProgress(targetId)) return false

    const meta = HIBERNATABLE_TARGET_CATALOG[targetId]
    const clusterId = meta?.clusterId ?? 'analysis_suite'
    if (!this.isClusterDrainSafe(clusterId)) return false

    const rt = this.runtimeStore.get(targetId)
    if (rt?.state !== 'resident') return false

    let drainToken: LifecycleToken | undefined
    try {
      drainToken = this.beginLifecycleOperation(targetId, 'idle_hibernation')
    } catch (err) {
      logger.warn(
        LogCategory.SYSTEM,
        `[Coordinator] beginLifecycleOperation idle_hibernation 失败: targetId=${targetId}`,
        err
      )
      return false
    }
    if (!drainToken) return false

    const epoch = this.currentEpoch(targetId)
    const residentBytesAtEntry = rt.residentBytes

    this.commitRuntimeSnapshot(drainToken, d => {
      d.state = 'draining'
    })

    let cancelNotifyFn!: () => void
    const cancelPromise = new Promise<void>(resolve => {
      cancelNotifyFn = resolve
    })

    const ctx: DrainTransactionContext = {
      targetId,
      epoch,
      residentBytesAtEntry,
      cancelRequested: false,
      irreversible: false,
      cancelNotify: cancelNotifyFn
    }
    this.activeDrain.set(targetId, ctx)

    try {
      // 阶段 1: 500ms 可撤销窗口挂起
      let windowTimer: ReturnType<typeof setTimeout> | undefined
      const windowPromise = new Promise<void>(resolve => {
        windowTimer = setTimeout(resolve, DRAIN_CANCELABLE_WINDOW_MS)
      })
      ctx.cancelWindowTimer = windowTimer

      await Promise.race([windowPromise, cancelPromise])

      // 阶段 2: 临界点校验
      if (!this.guardBeforeIrreversibleDrain(ctx)) {
        logger.info(
          LogCategory.SYSTEM,
          `[Coordinator] 两阶段排空在不可逆点前被中止/让权: targetId=${targetId}`
        )
        return false
      }

      // 执行不可逆卸载（通过适配器隔离 OS 进程树与 Omni HTTP 会话）
      const drainAdapter = resolveHibernationTargetAdapter(targetId)
      let actualReleasedBytes = residentBytesAtEntry
      if (drainAdapter.targetType === 'engine_service') {
        const oldId = this.engineBridgeServiceInstance?.currentIdentity?.(targetId)
        if (oldId) {
          const stopRes = await this.stopServiceBounded(targetId, oldId)
          if (stopRes.status !== 'stopped_confirmed') {
            logger.error(
              LogCategory.SYSTEM,
              `[Coordinator] 两阶段排空停机未确证退出: targetId=${targetId}`
            )
            this.commitRuntimeSnapshot(drainToken, d => {
              d.state = 'error'
              d.lastFailureKind = 'unload'
              d.unloadFailStreak += 1
            })
            this.dispatchWaitingForTarget(
              targetId,
              new HibernationGateAbortedError(targetId, 'UNLOAD_ESCALATED', '卸载停机失败')
            )
            return false
          }
        }
      } else if (drainAdapter.drainHttp) {
        const httpDrain = await drainAdapter.drainHttp({
          targetId,
          residentBytesAtEntry,
          bridge: this.engineBridgeServiceInstance
        })
        actualReleasedBytes = httpDrain.releasedBytes
      }

      // 卸载成功，原子归位 hibernated（同步清零 loadedGeneration）
      this.commitRuntimeSnapshot(drainToken, d => {
        d.state = 'hibernated'
        d.residentBytes = 0
        d.residentSample = undefined
        d.loadedGeneration = undefined
        d.unloadFailStreak = 0
        if (actualReleasedBytes > 0) {
          d.lastReleasedBytes = actualReleasedBytes
          d.lastReleased = {
            bytes: actualReleasedBytes,
            releasedAt: Date.now(),
            modelGeneration: d.modelGeneration,
            kind: d.effectiveMemoryKind ?? 'ram',
            state: 'available'
          }
        }
      })

      // 属主优先归位释放，杜绝分桶等待者唤醒链入冷启动时发生属主冲突 (OPERATION_LOCKED)
      if (drainToken && this.activeLifecycleOwner.get(targetId)?.tokenId === drainToken.tokenId) {
        this.endLifecycleOperation(drainToken)
        drainToken = undefined
      }

      this.onClusterActivityChanged(clusterId)
      // 唤醒分桶等待者（属主已释放，等待者可顺畅申领 single_flight_load 令牌）
      this.dispatchWaitingForTarget(targetId)
      return true
    } finally {
      this.clearDrain(targetId, ctx)
      if (drainToken && this.activeLifecycleOwner.get(targetId)?.tokenId === drainToken.tokenId) {
        this.endLifecycleOperation(drainToken)
      }
    }
  }

  // ==========================================
  // 业务入场防护门闩 (withHibernationGate)
  // ==========================================

  /**
   * 门闩前置校验、Omni 代际强一致对齐与租约签发（供 withHibernationGate 与 acquireStreamLease 共用）
   */
  protected async ensureOmniGenerationAlignedAndGrant(
    req: GateRequest
  ): Promise<HibernationLeaseHandle> {
    const targetId = req.targetId
    const meta = HIBERNATABLE_TARGET_CATALOG[targetId]

    // 1. 持久门闩阻断前置检查（仅 engine_service；omni_module 绝不受 OS 句柄门闩锁定）
    const rt = this.runtimeStore.get(targetId)
    if (
      meta?.type !== 'omni_module' &&
      rt &&
      (rt.blockedUnloadNoHandle === 1 || rt.blockedUnloadIdentity !== null)
    ) {
      throw new HibernationGateAbortedError(
        targetId,
        'UNLOAD_ESCALATED',
        '模块由于进程无法正常终止已进入持久阻断门闩，请重启应用'
      )
    }

    // 2. omni_module 闸门前强制确认 Omni 在线并按代际强一致对齐，防止陈旧 resident 击穿 503
    if (meta?.type === 'omni_module' && this.omniLifecycleProvider) {
      await this.omniLifecycleProvider.ensureRunning()
      const currentGen = this.omniLifecycleProvider.getGeneration()
      const currentRt = this.runtimeStore.get(targetId)
      if (currentRt?.state === 'resident' && currentRt.loadedGeneration !== currentGen) {
        logger.info(
          LogCategory.SYSTEM,
          `[Coordinator] 检测到 Omni 代际漂移，即时复位陈旧 resident 并触发按需加载: targetId=${targetId}, loadedGen=${currentRt.loadedGeneration}, currentGen=${currentGen}`
        )
        this.forceResetExternalHibernated(targetId, currentGen)
      }
    }

    return await this.enqueueOrGrant(req)
  }

  /**
   * 流式长会话租约申领入口（专供 TtsStreamSession 使用，调用方持有并经由 lease.release() 释放）
   */
  async acquireStreamLease(
    req: GateRequest
  ): Promise<{ lease: HibernationLeaseHandle; signal: AbortSignal }> {
    const lease = await this.ensureOmniGenerationAlignedAndGrant(req)
    return {
      lease,
      signal: lease.abortController?.signal as AbortSignal
    }
  }

  /**
   * 业务调用层入场防护门闩 (withHibernationGate)
   * 1. 权威持久门闩拦截
   * 2. Omni 代际强一致对齐与状态机分派单飞冷启动/排队
   * 3. 租约自动生命周期与 release 兜底
   */
  async withHibernationGate<T>(
    req: GateRequest,
    fn: (lease: HibernationLeaseHandle, signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    const lease = await this.ensureOmniGenerationAlignedAndGrant(req)

    try {
      return await fn(lease, lease.abortController?.signal as AbortSignal)
    } finally {
      lease.release()
    }
  }

  /**
   * 准入分派核心原语 (enqueueOrGrant)
   */
  protected async enqueueOrGrant(req: GateRequest): Promise<HibernationLeaseHandle> {
    const targetId = req.targetId

    if (this.isSwapInProgress(targetId)) {
      throw new HibernationGateAbortedError(
        targetId,
        'MODEL_SWAPPED',
        '本地大模型正在换型中，请稍后重试'
      )
    }

    const rt = this.runtimeStore.get(targetId)
    const state = rt?.state ?? 'hibernated'

    // 1. resident 状态：直接获取租约
    if (state === 'resident') {
      return this.acquireLeaseForRequest(req)
    }

    // 2. loading 状态：链入既有单飞等待
    if (state === 'loading') {
      const inflight = this.inflightLoads.get(targetId)
      if (inflight) {
        await inflight.promise
      }
      return this.acquireLeaseForRequest(req)
    }

    // 3. hibernated 状态：触发单飞冷启动加载
    if (state === 'hibernated') {
      await this.startSingleFlightLoad(targetId)
      return this.acquireLeaseForRequest(req)
    }

    // 4 & 5. draining 状态：区分阶段 1 (可撤销) 与 阶段 2 (不可逆)
    if (state === 'draining') {
      const drainCtx = this.activeDrain.get(targetId)
      if (drainCtx && !drainCtx.irreversible) {
        // 阶段 1 可撤销窗口：同步中止排空并恢复 resident
        drainCtx.cancelRequested = true
        if (drainCtx.cancelWindowTimer) {
          clearTimeout(drainCtx.cancelWindowTimer)
          drainCtx.cancelWindowTimer = undefined
        }
        drainCtx.cancelNotify?.()
        this.clearDrain(targetId, drainCtx)

        const owner = this.activeLifecycleOwner.get(targetId)
        if (owner && owner.operation === 'idle_hibernation') {
          this.commitRuntimeSnapshot(owner, d => {
            d.state = 'resident'
          })
          this.endLifecycleOperation(owner)
        } else {
          this.runtimeStore.update(targetId, d => {
            d.state = 'resident'
          })
        }
        return this.acquireLeaseForRequest(req)
      } else {
        // 阶段 2 不可逆排空：挂入分桶等待队列
        return this.enqueueForTarget(req)
      }
    }

    // 6. error 状态
    if (state === 'error') {
      if (rt?.lastFailureKind === 'unload') {
        throw new HibernationGateAbortedError(
          targetId,
          'UNLOAD_ESCALATED',
          '模块卸载失败处于错误状态，请重启应用'
        )
      }
      if ((rt?.crashStreak ?? 0) >= CRASH_BREAKER_THRESHOLD) {
        throw new HibernationColdStartError(
          targetId,
          'CRASH_LOOP',
          '模块连续崩溃达到熔断上限，已暂停冷启动'
        )
      }
      this.runtimeStore.update(targetId, d => {
        d.lastFailureKind = undefined
        d.errorPhase = undefined
        d.errorMessage = undefined
      })
      await this.startSingleFlightLoad(targetId)
      return this.acquireLeaseForRequest(req)
    }

    return this.acquireLeaseForRequest(req)
  }

  protected acquireLeaseForRequest(req: GateRequest): HibernationLeaseHandle {
    if (!this.leaseRegistryInstance) {
      const abortCtrl = new AbortController()
      return {
        leaseId: `stub_lease_${Date.now()}`,
        targetId: req.targetId,
        clusterId: req.clusterId ?? 'analysis_suite',
        abortController: abortCtrl,
        release: () => {}
      } as any
    }
    return this.leaseRegistryInstance.acquireLease({
      targetId: req.targetId,
      clusterId: req.clusterId,
      livenessSourceKey: req.livenessSourceKey
    })
  }
}
