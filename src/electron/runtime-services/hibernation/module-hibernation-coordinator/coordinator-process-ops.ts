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

import { ModuleHibernationCoordinatorBase } from './coordinator-base'

export abstract class CoordinatorProcessOpsMixin extends ModuleHibernationCoordinatorBase {
  // ==========================================
  // 看门狗活性收割 (reapStaleLifecycleOwners)
  // ==========================================

  /**
   * 协调器多维生命体征看门狗
   * 区分“进度停滞(60s)”与“无进度硬超时(120s+60s缓冲，总上限180s)”，实施 180s 异步有界收敛与双轨决议
   */
  reapStaleLifecycleOwners(): Promise<void[]> {
    const now = Date.now()
    const convergencePromises: Promise<void>[] = []

    // 步骤 1：扫描并收割挂起停滞无进展或超硬超时的在途 op（ISS-01 / ISS-02 / ISS-03 / ISS-04 / ISS-05 / ISS-10）
    for (const [opId, op] of Array.from(this.activeInFlightOps.entries())) {
      if (op.status === 'running' || op.spawnState === 'spawning') {
        const isProgressSupported = op.supportsProgress
        const stallElapsed = now - (op.lastProgressAt ?? op.createdAt)
        const totalElapsed = now - op.createdAt
        const isStalled = isProgressSupported && stallElapsed >= IN_FLIGHT_OP_STALL_TIMEOUT_MS

        // ISS-03: 无进度算子硬超时缓冲机制（基础 120s，低配/超大模型允许 1 次 60s 缓冲延展，总上界 180s）
        const maxHardTimeout = op.extendedTimeoutGranted
          ? 180_000
          : IN_FLIGHT_OP_NO_PROGRESS_HARD_TIMEOUT_MS
        const isHardTimeout = !isProgressSupported && totalElapsed >= maxHardTimeout

        if (
          !isProgressSupported &&
          totalElapsed >= IN_FLIGHT_OP_NO_PROGRESS_HARD_TIMEOUT_MS &&
          !op.extendedTimeoutGranted
        ) {
          // 达到 120s 时不盲杀，派发加载缓慢提示并自动延展一次 60s 缓冲
          op.extendedTimeoutGranted = true
          logger.warn(
            LogCategory.SYSTEM,
            `[Coordinator] 在途操作缓慢，授予 60s 延展宽限: targetId=${op.targetId}, opId=${opId}, totalElapsed=${totalElapsed}`
          )
          continue
        }

        if (isStalled || isHardTimeout) {
          logger.error(
            LogCategory.SYSTEM,
            `[Coordinator] 在途物理操作超时触发看门狗强杀: targetId=${op.targetId}, opId=${opId}, gen=${op.generation}, isHardTimeout=${isHardTimeout}, totalElapsed=${totalElapsed}`
          )

          op.abortController?.abort()
          // 立即同步置位标记为收割中，消除重入竞态并不再阻碍步骤 2 孤儿属主回收
          op.status = 'failed_unknown'
          const convergenceTask = (async () => {
            let isConfirmedExited = false
            const adapter = resolveHibernationTargetAdapter(op.targetId)
            try {
              if (adapter.targetType === 'omni_module') {
                // omni_module 为进程内 HTTP 会话：严禁调 forceKillOldGeneration / stopProcessTree / blockedUnloadNoHandle
                isConfirmedExited = true
              } else if (this.engineBridgeServiceInstance) {
                const killRes = await this.engineBridgeServiceInstance.forceKillOldGeneration(
                  op.targetId,
                  op.generation,
                  op.jobHandle
                )
                if (killRes === 'killed') {
                  isConfirmedExited = true
                } else if (killRes === 'no_handle') {
                  await this.persistBlockedUnloadGate(op.targetId, 1, op.identity ?? null)
                  this.updateBlockedUnloadCache(op.targetId, true)
                  this.dispatchRuntimeError(
                    op.targetId,
                    'unload',
                    '180s 硬超时句柄丢失，已启用持久安全保护'
                  )
                } else if (op.identity) {
                  const exitRes = await this.engineBridgeServiceInstance
                    .awaitProcessTreeExit(op.identity, 3_000)
                    .catch(() => 'unknown' as const)
                  if (exitRes === 'exited') {
                    isConfirmedExited = true
                  } else {
                    await this.persistBlockedUnloadGate(op.targetId, 1, op.identity)
                    this.updateBlockedUnloadCache(op.targetId, true)
                    this.dispatchRuntimeError(
                      op.targetId,
                      'unload',
                      '180s 硬超时强杀后 3 秒内未确认退出，已升级为持久门闩保护'
                    )
                  }
                } else {
                  isConfirmedExited = true
                }
              } else {
                isConfirmedExited = true
              }
            } catch {
              if (adapter.targetType !== 'omni_module') {
                try {
                  await this.persistBlockedUnloadGate(op.targetId, 1, op.identity ?? null)
                  this.updateBlockedUnloadCache(op.targetId, true)
                } catch {}
              } else {
                isConfirmedExited = true
              }
            } finally {
              if (isConfirmedExited) {
                const token = this.beginLifecycleOperation(op.targetId, 'crash_recovery')
                if (token) {
                  try {
                    this.commitRuntimeSnapshot(token, draft => {
                      draft.state = 'hibernated'
                      draft.residentBytes = 0
                      draft.residentSample = undefined
                      draft.errorPhase = undefined
                      draft.errorMessage = undefined
                    })
                  } finally {
                    this.endLifecycleOperation(token)
                  }
                }
                this.finalizeOpAsSettled(op)
              } else {
                this.finalizeOpAsFailedUnknown(op)
              }
            }
          })()
          convergencePromises.push(convergenceTask)
        }
      }
    }

    // 步骤 2：扫描并回收超时孤儿属主（ISS-03 破除死锁）
    for (const [targetId, owner] of Array.from(this.activeLifecycleOwner.entries())) {
      const elapsed = now - owner.grantedAt
      if (elapsed < LIFECYCLE_OWNER_MAX_TTL_MS) continue

      const hasActiveInFlightOps = Array.from(this.activeInFlightOps.values()).some(
        op => op.targetId === targetId && (op.status === 'running' || op.spawnState === 'spawning')
      )
      const hasCancelCtx = this.swapCancelContexts.has(targetId)
      const hasStopping = this.targetStoppingIdentity.has(targetId)
      const isPendingSwap = this.pendingSwapDraining.has(targetId)

      if (!hasActiveInFlightOps && !hasCancelCtx && !hasStopping && !isPendingSwap) {
        logger.error(
          LogCategory.SYSTEM,
          `[Coordinator] 超时孤儿属主已被看门狗收割: targetId=${targetId}, tokenId=${owner.tokenId}, elapsed=${elapsed}`
        )
        this.activeLifecycleOwner.delete(targetId)
        this.bumpEpoch(targetId)
      }
    }

    return Promise.all(convergencePromises)
  }

  // ==========================================
  // 抑制条目物理对账器 (reconcileSuppressedIdentities)
  // ==========================================

  /**
   * 抑制条目物理对账器 (对称闭环与 SQLite 先行 SSOT)
   */
  async reconcileSuppressedIdentities(): Promise<void> {
    const now = Date.now()
    for (const [key, entry] of Array.from(this.globalSuppressedStoppingIdentities.entries())) {
      try {
        const isExited = this.engineBridgeServiceInstance
          ? this.engineBridgeServiceInstance.isProcessTreeExited(entry.identity)
          : true

        if (isExited === true) {
          // ISS-02 (v6.10): 严格 SQLite 先行 SSOT 闭环：必须先 SQLite 清除持久门闩成功，再清除内存缓存与抑制条目！
          try {
            await this.persistBlockedUnloadGate(entry.targetId, 0, null)
            // SQLite 成功，同步微任务清除内存缓存与抑制条目
            this.updateBlockedUnloadCache(entry.targetId, false)
            this.globalSuppressedStoppingIdentities.delete(key)

            // 恢复 hibernated 状态
            const token = this.beginLifecycleOperation(entry.targetId, 'crash_recovery')
            if (token) {
              try {
                this.commitRuntimeSnapshot(token, draft => {
                  if (draft.state === 'error' && draft.errorPhase === 'unload') {
                    draft.state = 'hibernated'
                    draft.residentBytes = 0
                    draft.residentSample = undefined
                    draft.errorPhase = undefined
                    draft.errorMessage = undefined
                  }
                })
              } finally {
                this.endLifecycleOperation(token)
              }
            }
          } catch (err) {
            // 若 SQLite 清除持久标记失败（磁盘满/事务锁冲突）：
            // 坚决不得清除内存缓存！保留抑制条目，门闩保持阻断，记录警告等待下次对账重试！
            logger.error(
              LogCategory.SYSTEM,
              `[Coordinator] 清除持久门闩失败，保留抑制条目等待下次对账: targetId=${entry.targetId}, key=${key}`,
              err
            )
          }
        } else {
          // 进程仍存活或探针返回 unknown
          entry.unknownRetryCount = (entry.unknownRetryCount ?? 0) + 1
          entry.lastRetryAt = now
          const totalElapsed = now - entry.suppressedAt

          // ISS-03 (v6.10): 10 次 / 30s 升阶状态机落地（必须先 SQLite 成功，再同步内存缓存，ISS-02）
          if (
            (entry.unknownRetryCount >= 10 || totalElapsed >= 30_000) &&
            !entry.escalatedToPersistentLock
          ) {
            entry.escalatedToPersistentLock = true
            logger.warn(
              LogCategory.SYSTEM,
              `[Coordinator] 抑制条目多次重试未退出，升级为持久安全保护: targetId=${entry.targetId}, retries=${entry.unknownRetryCount}`
            )
            try {
              await this.persistBlockedUnloadGate(entry.targetId, 1, entry.identity)
              this.updateBlockedUnloadCache(entry.targetId, true)
              this.dispatchRuntimeError(
                entry.targetId,
                'unload',
                '底层进程在多次重试后仍未确认退出，已升级为持久安全保护，请尝试强制重置或重启电脑'
              )
            } catch {
              this.dispatchRuntimeError(
                entry.targetId,
                'unload',
                '状态持久化异常，已启用保守门闩保护'
              )
            }
          }

          // 后台主动重试终止旧进程
          if (this.engineBridgeServiceInstance) {
            this.engineBridgeServiceInstance.stopProcessTree(entry.identity).catch(() => {})
            this.engineBridgeServiceInstance
              .forceKillOldGeneration(
                entry.targetId,
                entry.identity.generation,
                entry.identity.treeHandle
              )
              .catch(() => {})
          }
        }
      } catch {
        // 探测异常或权限受限时坚决保留抑制条目，宁可多抑制绝不漏抑制 (ISS-10)
      }
    }

    // 兜底清理持久取消意图 (ISS-04)
    for (const [targetId, entry] of Array.from(this.targetCancelIntent.entries())) {
      const elapsed = now - entry.registeredAt
      const owner = this.activeLifecycleOwner.get(targetId)
      const isModelSwapOwner = owner?.operation === 'model_swap'
      const isOwnerStale = !owner || this.isOwnerStale(targetId)
      const hasContext = this.swapCancelContexts.has(targetId)
      const hasStopping = this.targetStoppingIdentity.has(targetId)
      const normalCleanable =
        elapsed >= CANCEL_INTENT_MIN_TTL_MS && !isModelSwapOwner && !hasContext && !hasStopping
      const hardTimeoutCleanable =
        elapsed >= CANCEL_INTENT_HARD_TTL_MS && isOwnerStale && !hasContext && !hasStopping
      if (normalCleanable || hardTimeoutCleanable) {
        this.targetCancelIntent.delete(targetId)
      }
    }
  }

  // ==========================================
  // 有界停机原语与取消加载 (Ticket 06)
  // ==========================================

  /** 获取指定目标的停机串行排队互斥锁 */
  getTargetStoppingMutex(targetId: string): AsyncMutex {
    let mutex = this.targetStoppingMutex.get(targetId)
    if (!mutex) {
      mutex = new AsyncMutex()
      this.targetStoppingMutex.set(targetId, mutex)
    }
    return mutex
  }

  /** 获取进程树唯一身份标识符键名 */
  getIdentityKey(identity: ProcessTreeIdentity): string {
    return `${identity.pid}_${identity.startTimeMs}`
  }

  /**
   * 有界停机原语 (stopServiceBounded)
   * 遵循 L3 规格书 §2.1 / §2.2
   * 1. per-target 串行化排队；
   * 2. 旧 identity 串行等待与 failed_unknown 阻断；
   * 3. 取消意图与取消上下文自动继承全局抑制；
   * 4. 同 identity 重试执行同步物理探针即刻自愈；
   * 5. 唯一维护与决议 resultPromise；
   * 6. 15s 硬超时立即 resolve(failed_unknown) 并移出互斥锁，启动后台轻量对账。
   */
  async stopServiceBounded(
    targetId: string,
    expectedIdentity: ProcessTreeIdentity
  ): Promise<StopServiceResult> {
    const identityKey = this.getIdentityKey(expectedIdentity)

    // P3-6: 在获取互斥锁之前，若已有同 identity 且处于 running 的在途停机，直接复用其 Promise
    const runningEntry = this.activeStoppingTasksByIdentity.get(identityKey)
    if (runningEntry && runningEntry.status === 'running') {
      logger.info(
        LogCategory.SYSTEM,
        `[Coordinator] 并发复用在途停机任务 Promise: targetId=${targetId}, key=${identityKey}`
      )
      return runningEntry.resultPromise
    }

    const mutex = this.getTargetStoppingMutex(targetId)
    return mutex.runExclusive(async () => {
      // ISS-06: 严格检查并等待旧 identity 退出，若旧任务处于 failed_unknown 坚决阻断新停机
      const oldIdentityKey = this.targetStoppingIdentity.get(targetId)
      if (oldIdentityKey && oldIdentityKey !== identityKey) {
        const oldEntry = this.activeStoppingTasksByIdentity.get(oldIdentityKey)
        if (oldEntry && oldEntry.status !== 'stopped_confirmed') {
          logger.warn(
            LogCategory.SYSTEM,
            `[Coordinator] 检测到旧代次进程正在停机，串行等待退出: targetId=${targetId}, oldKey=${oldIdentityKey}, newKey=${identityKey}`
          )
          const prevRes = await oldEntry.resultPromise
          if (prevRes.status !== 'stopped_confirmed') {
            return {
              status: 'failed_unknown',
              reason: 'previous_identity_failed_to_exit'
            }
          }
        }
      }

      // ISS-04 / ISS-05: 若当前 target 处于持久取消意图集合或活跃取消上下文，新建停机任务自动继承全局抑制
      if (this.targetCancelIntent.has(targetId) || this.swapCancelContexts.has(targetId)) {
        this.globalSuppressedStoppingIdentities.set(identityKey, {
          targetId,
          identity: expectedIdentity,
          suppressedAt: Date.now()
        })
      }

      // ISS-08 (P1-2): 检查当前同 identity 任务；若处于 failed_unknown，先执行同步探针自愈！
      const existing = this.activeStoppingTasksByIdentity.get(identityKey)
      if (existing) {
        if (existing.status === 'failed_unknown') {
          const isExited = this.engineBridgeServiceInstance
            ? this.engineBridgeServiceInstance.isProcessTreeExited(expectedIdentity)
            : true
          if (isExited === true) {
            logger.info(
              LogCategory.SYSTEM,
              `[Coordinator] 同 identity 重试探针确证已退出，即刻自愈: targetId=${targetId}, key=${identityKey}`
            )
            existing.status = 'stopped_confirmed'
            this.activeStoppingTasksByIdentity.delete(identityKey)
            if (this.targetStoppingIdentity.get(targetId) === identityKey) {
              this.targetStoppingIdentity.delete(targetId)
            }
            return { status: 'stopped_confirmed' }
          }
          // P1-2: 探针未确证退出（进程仍存活），坚决不可返回陈旧的 failed_unknown Promise！
          // 移除旧条目，允许重新发起下层停机指令与超时监控
          logger.warn(
            LogCategory.SYSTEM,
            `[Coordinator] 同 identity 重试时探针显示仍未退出，重置旧状态并重新发起停机: targetId=${targetId}, key=${identityKey}`
          )
          this.activeStoppingTasksByIdentity.delete(identityKey)
        } else if (existing.status === 'running') {
          return existing.resultPromise
        }
      }

      let resolveResultFn!: (res: StopServiceResult) => void
      const resultPromise = new Promise<StopServiceResult>(resolve => {
        resolveResultFn = resolve
      })

      let isResolved = false
      let pollTimer: ReturnType<typeof setInterval> | undefined
      let hardTimeoutTimer: ReturnType<typeof setTimeout> | undefined
      let unsubscribeExit: (() => void) | undefined
      let backgroundReconcileTimer: ReturnType<typeof setInterval> | undefined

      const cleanupTimersAndListeners = () => {
        this.stoppingCleanups.delete(cleanupTimersAndListeners)
        if (unsubscribeExit) {
          unsubscribeExit()
          unsubscribeExit = undefined
        }
        if (pollTimer) {
          clearInterval(pollTimer)
          pollTimer = undefined
        }
        if (hardTimeoutTimer) {
          clearTimeout(hardTimeoutTimer)
          hardTimeoutTimer = undefined
        }
        if (backgroundReconcileTimer) {
          clearInterval(backgroundReconcileTimer)
          backgroundReconcileTimer = undefined
        }
      }
      this.stoppingCleanups.add(cleanupTimersAndListeners)

      const onExitConfirmed = () => {
        const isSuppressed =
          this.globalSuppressedStoppingIdentities.has(identityKey) ||
          this.targetCancelIntent.has(targetId) ||
          this.swapCancelContexts.get(targetId)?.cancelRequested === true ||
          this.activeStoppingTasksByIdentity.get(identityKey)?.submissionSuppressed === true

        // ISS-01 / ISS-03 / ISS-09: 退出回调分级处理机制：处于抑制集合的条目严格零写 Store
        if (isSuppressed) {
          logger.info(
            LogCategory.SYSTEM,
            `[Coordinator] 停机确证退出命中全局抑制，零写 Store 并清理内部条目: targetId=${targetId}, key=${identityKey}`
          )
          cleanupTimersAndListeners()
          this.activeStoppingTasksByIdentity.delete(identityKey)
          if (this.targetStoppingIdentity.get(targetId) === identityKey) {
            this.targetStoppingIdentity.delete(targetId)
          }
          this.globalSuppressedStoppingIdentities.delete(identityKey)
          if (!isResolved) {
            isResolved = true
            resolveResultFn({ status: 'stopped_confirmed' })
          }
          return
        }

        const entry = this.activeStoppingTasksByIdentity.get(identityKey)
        if (!entry) {
          cleanupTimersAndListeners()
          // P1-1: 必须决议 Promise 防止 Mutex 死锁
          if (!isResolved) {
            isResolved = true
            resolveResultFn({ status: 'stopped_confirmed' })
          }
          return
        }

        // 状态提交前校验 target 当前在册 owner；非当前在册属主严禁写 Store
        const currentOwner = this.activeLifecycleOwner.get(targetId)
        if (entry.associatedTokenId && currentOwner?.tokenId !== entry.associatedTokenId) {
          logger.warn(
            LogCategory.SYSTEM,
            `[Coordinator] 退出回调属主不匹配，阻止非法提交: targetId=${targetId}, expected=${entry.associatedTokenId}, current=${currentOwner?.tokenId}`
          )
          cleanupTimersAndListeners()
          this.activeStoppingTasksByIdentity.delete(identityKey)
          if (this.targetStoppingIdentity.get(targetId) === identityKey) {
            this.targetStoppingIdentity.delete(targetId)
          }
          // P1-1: 必须明确决议 resultPromise，确保释放排队锁
          if (!isResolved) {
            isResolved = true
            resolveResultFn({
              status: 'failed_unknown',
              reason: 'owner_token_mismatch'
            })
          }
          return
        }

        if (isResolved) {
          // 若已硬超时决议为 failed_unknown，由后台对账收敛清理
          entry.status = 'stopped_confirmed'
          this.activeStoppingTasksByIdentity.delete(identityKey)
          if (this.targetStoppingIdentity.get(targetId) === identityKey) {
            this.targetStoppingIdentity.delete(targetId)
          }
          cleanupTimersAndListeners()
          logger.info(
            LogCategory.SYSTEM,
            `[Coordinator] 硬超时后后台对账确认退出收敛: targetId=${targetId}, key=${identityKey}`
          )
          return
        }

        isResolved = true
        cleanupTimersAndListeners()
        entry.status = 'stopped_confirmed'
        this.activeStoppingTasksByIdentity.delete(identityKey)
        if (this.targetStoppingIdentity.get(targetId) === identityKey) {
          this.targetStoppingIdentity.delete(targetId)
        }
        resolveResultFn({ status: 'stopped_confirmed' })
      }

      const entry: StoppingTaskEntry = {
        identity: expectedIdentity,
        status: 'running',
        resultPromise,
        resolveResult: resolveResultFn
      }
      this.activeStoppingTasksByIdentity.set(identityKey, entry)
      this.targetStoppingIdentity.set(targetId, identityKey)

      // P2-4: 若未注入 engineBridgeServiceInstance，视为无可观测物理进程树，快速决议
      if (!this.engineBridgeServiceInstance) {
        onExitConfirmed()
        return resultPromise
      }

      // 挂接退出事件监听与轮询保底
      if (typeof this.engineBridgeServiceInstance.onProcessTreeExit === 'function') {
        unsubscribeExit = this.engineBridgeServiceInstance.onProcessTreeExit(
          expectedIdentity,
          onExitConfirmed
        )
      }
      if (this.engineBridgeServiceInstance.isProcessTreeExited(expectedIdentity) === true) {
        onExitConfirmed()
        return resultPromise
      }

      pollTimer = setInterval(() => {
        if (this.engineBridgeServiceInstance?.isProcessTreeExited(expectedIdentity) === true) {
          onExitConfirmed()
        }
      }, 500)
      if (pollTimer && typeof pollTimer.unref === 'function') {
        pollTimer.unref()
      }

      // 15s 硬超时处理：唯一 resolveResult(failed_unknown)，释放 mutex，启动后台轻量对账
      hardTimeoutTimer = setTimeout(() => {
        if (!isResolved) {
          isResolved = true
          cleanupTimersAndListeners()
          const ent = this.activeStoppingTasksByIdentity.get(identityKey)
          if (ent) ent.status = 'failed_unknown'
          logger.error(
            LogCategory.SYSTEM,
            `[Coordinator] 停机流程达到 15s 硬超时上限，标记 failed_unknown 并释放排队锁: targetId=${targetId}, key=${identityKey}`
          )
          resolveResultFn({
            status: 'failed_unknown',
            reason: 'process_tree_stuck_timeout'
          })

          // 后台轻量对账轮询 (每 3s 一次，最多 5 次)
          let reconcileCount = 0
          backgroundReconcileTimer = setInterval(() => {
            reconcileCount++
            if (this.engineBridgeServiceInstance?.isProcessTreeExited(expectedIdentity) === true) {
              onExitConfirmed()
            } else if (reconcileCount >= 5) {
              if (backgroundReconcileTimer) clearInterval(backgroundReconcileTimer)
              backgroundReconcileTimer = undefined
              logger.warn(
                LogCategory.SYSTEM,
                `[Coordinator] 后台轻量对账轮询结束仍未退出: targetId=${targetId}, key=${identityKey}`
              )
            }
          }, 3000)
          if (backgroundReconcileTimer && typeof backgroundReconcileTimer.unref === 'function') {
            backgroundReconcileTimer.unref()
          }
        }
      }, STOP_COMPLETION_HARD_TIMEOUT_MS)
      if (hardTimeoutTimer && typeof hardTimeoutTimer.unref === 'function') {
        hardTimeoutTimer.unref()
      }

      // 执行底层停机指令
      ;(async () => {
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined
        try {
          if (this.engineBridgeServiceInstance) {
            await Promise.race([
              this.engineBridgeServiceInstance.stopProcessTree(expectedIdentity).catch(err => {
                logger.warn(
                  LogCategory.SYSTEM,
                  `[Coordinator] 底层 stopProcessTree 异常，继续探针等待: pid=${expectedIdentity.pid}`,
                  err
                )
              }),
              new Promise<void>(resolve => {
                timeoutTimer = setTimeout(resolve, STOP_SERVICE_HARD_TIMEOUT_MS)
                if (timeoutTimer && typeof timeoutTimer.unref === 'function') {
                  timeoutTimer.unref()
                }
              })
            ])
            if (this.engineBridgeServiceInstance.isProcessTreeExited(expectedIdentity) === true) {
              onExitConfirmed()
            }
          }
        } finally {
          if (timeoutTimer) clearTimeout(timeoutTimer)
        }
      })()

      return resultPromise
    })
  }

  /**
   * 取消加载缓慢在途操作 (cancelSlowLoading)
   * 支持三分支收敛：确证消亡 -> hibernated；未确证有 identity -> 抑制登记等待对账；句柄丢失 -> 升级持久门闩
   */
  async cancelSlowLoading(targetId: string): Promise<void> {
    const ops = Array.from(this.activeInFlightOps.values()).filter(
      op => op.targetId === targetId && (op.status === 'running' || op.spawnState === 'spawning')
    )
    if (ops.length === 0) {
      return
    }

    this.registerCancelIntent(targetId)

    const adapter = resolveHibernationTargetAdapter(targetId)
    for (const op of ops) {
      op.abortController?.abort()
      op.status = 'failed_unknown'

      if (adapter.targetType === 'omni_module') {
        const token = this.beginLifecycleOperation(targetId, 'crash_recovery')
        if (token) {
          try {
            this.commitRuntimeSnapshot(token, draft => {
              draft.state = 'hibernated'
              draft.residentBytes = 0
              draft.residentSample = undefined
              draft.loadedGeneration = undefined
              draft.errorPhase = undefined
              draft.errorMessage = undefined
            })
          } finally {
            this.endLifecycleOperation(token)
          }
        }
        this.finalizeOpAsSettled(op)
        continue
      }

      let isConfirmedExited = false
      let killRes: 'killed' | 'no_handle' | 'unknown' = 'unknown'
      const treeHandle = op.jobHandle ?? op.identity?.treeHandle

      try {
        if (this.engineBridgeServiceInstance) {
          killRes = await this.engineBridgeServiceInstance.forceKillOldGeneration(
            op.targetId,
            op.generation,
            treeHandle
          )
          if (killRes === 'killed') {
            isConfirmedExited = true
          } else if (killRes === 'no_handle') {
            isConfirmedExited = false
          } else if (op.identity) {
            const exitRes = await this.engineBridgeServiceInstance
              .awaitProcessTreeExit(op.identity, 3_000)
              .catch(() => 'unknown' as const)
            if (exitRes === 'exited') {
              isConfirmedExited = true
            }
          }
        } else {
          isConfirmedExited = true
        }
      } catch {
        isConfirmedExited = false
      }

      if (isConfirmedExited) {
        // 分支 1：确证消亡，归位 hibernated 并 settled
        const token = this.beginLifecycleOperation(targetId, 'crash_recovery')
        if (token) {
          try {
            this.commitRuntimeSnapshot(token, draft => {
              draft.state = 'hibernated'
              draft.residentBytes = 0
              draft.residentSample = undefined
              draft.errorPhase = undefined
              draft.errorMessage = undefined
            })
          } finally {
            this.endLifecycleOperation(token)
          }
        }
        this.finalizeOpAsSettled(op)
      } else if (killRes === 'no_handle' || !op.identity) {
        // 分支 3：句柄丢失或 identity 缺失 (no_handle)，立即写入持久门闩并锁定（P2-3 / P3-7）
        await this.persistBlockedUnloadGate(targetId, 1, op.identity ?? null)
        this.updateBlockedUnloadCache(targetId, true)
        this.dispatchRuntimeError(targetId, 'unload', '取消加载后句柄丢失，已启用持久安全保护')
        this.finalizeOpAsFailedUnknown(op)
      } else {
        // 分支 2：未能确证但持有正常 identity，登记全局抑制，压入后台对账循环重试（≤30s 等待，>30s 自动升阶）
        this.suppressStoppingIdentity({
          targetId,
          identity: op.identity,
          suppressedAt: Date.now(),
          unknownRetryCount: 1
        })
        this.dispatchRuntimeError(targetId, 'unload', '用户取消加载，底层进程正在确认退出')
        this.finalizeOpAsFailedUnknown(op)
      }
    }
  }

  // ==========================================
  // 单飞冷启动加载协程与四态屏障 (Ticket 07)
  // ==========================================

  /**
   * 动态读取冷启动超时时长（支持配置化注入与下限 1000ms 钳制，默认 60s）
   */
  coldStartTimeoutMs(targetId?: string): number {
    const configured = this.coldStartTimeoutMsProvider
      ? this.coldStartTimeoutMsProvider(targetId)
      : COLD_START_DEFAULT_TIMEOUT_MS
    return Math.max(COLD_START_MIN_TIMEOUT_MS, configured)
  }

  /**
   * 获取当前目标的在途单飞加载信息
   */
  getInflightLoad(targetId: string): InflightLoad | undefined {
    return this.inflightLoads.get(targetId)
  }

  /**
   * 作废在途单飞加载屏障 (P2-4: 供模型换型与超时协作)
   */
  invalidateInflight(
    targetId: string,
    reason: 'MODEL_SWAPPED' | 'LOAD_TIMEOUT' | 'PREEMPTED' = 'PREEMPTED'
  ): void {
    const inflight = this.inflightLoads.get(targetId)
    if (!inflight) return
    if (inflight.watchdogTimer) {
      clearTimeout(inflight.watchdogTimer)
      inflight.watchdogTimer = undefined
    }
    inflight.abort.abort(reason)
    inflight.rejectWaiters(
      new HibernationGateAbortedError(targetId, reason, `加载已被中断: ${reason}`)
    )
    this.inflightLoads.delete(targetId)
  }

  /**
   * 携带生命周期令牌进入单飞冷启动装载 (startSingleFlightLoadWithToken)
   * 遵循 L3 规格书 §2.1 契约：
   * 1. 令牌交接 handoverLifecycleOwner，代次校验与防抢占；
   * 2. 快照预占 loading 与 reserved；
   * 3. 严格落实 spawnState 四态流转 (not_started -> spawning -> spawned -> failed)；
   * 4. 动态看门狗超时监控与主动 Abort；
   * 5. 跨代隔离原子提交终态 (resident / error)；
   * 6. 双重屏障孤儿进程树安全拔除。
   */
  async startSingleFlightLoadWithToken(
    parentToken: LifecycleToken,
    modelId?: string
  ): Promise<void> {
    const targetId = parentToken.targetId

    // ISS-01 / ISS-04: 单飞子协程经 handoverLifecycleOwner 交接所有权与校验 generation
    const loadToken = this.handoverLifecycleOwner(parentToken, 'single_flight_load')
    if (!loadToken) {
      logger.warn(
        LogCategory.SYSTEM,
        `[Coordinator] startSingleFlightLoadWithToken: 父 Token 已失效，静默让权: targetId=${targetId}, parentTokenId=${parentToken.tokenId}`
      )
      return
    }

    // 同步置 loading 并将快照状态标记为 reserved
    this.commitRuntimeSnapshot(loadToken, d => {
      d.state = 'loading'
      if (d.lastReleased) {
        d.lastReleased = { ...d.lastReleased, state: 'reserved' }
      }
    })

    const attemptId = ++this.nextAttemptId
    const abortCtrl = new AbortController()
    let rejectWaitersFn!: (err: Error) => void
    let resolveWaitersFn!: () => void
    const loadPromise = new Promise<void>((resolve, reject) => {
      resolveWaitersFn = resolve
      rejectWaitersFn = reject
    })
    // 挂载空捕获防无外部等待者时的 Unhandled Rejection
    loadPromise.catch(() => {})

    let resolveCompletionFn!: () => void
    const completionPromise = new Promise<void>(resolve => {
      resolveCompletionFn = resolve
    })

    let adapterOutcome: AdapterLoadOutcome | undefined
    const adapter = resolveHibernationTargetAdapter(targetId)

    // 注册物理在途加载操作（初始化 spawnState: 'not_started'）
    const now = Date.now()
    const opId = `load_${attemptId}_${now}`
    const inFlightOp: InFlightPhysicalOp = {
      opId,
      type: 'load',
      targetId,
      generation: loadToken.modelGeneration,
      jobHandle: undefined,
      abortController: abortCtrl,
      completionPromise,
      status: 'running',
      spawnState: 'not_started',
      createdAt: now,
      lastProgressAt: now,
      supportsProgress: true,
      resolveCompletionFn
    }
    this.registerInFlightOp(inFlightOp)

    const timeoutMs = this.coldStartTimeoutMs(targetId)
    const inflightLoad: InflightLoad = {
      attemptId,
      modelId,
      promise: loadPromise,
      abort: abortCtrl,
      rejectWaiters: rejectWaitersFn,
      watchdogTimer: setTimeout(() => {
        // P2-7: 严格核验在途 attemptId，防止失效定时器注入脏信号
        if (this.inflightLoads.get(targetId)?.attemptId !== attemptId) return
        logger.error(
          LogCategory.SYSTEM,
          `[Coordinator] 冷启动加载硬超时 (${timeoutMs}ms)，触发主动 Abort 熔断: targetId=${targetId}, attemptId=${attemptId}`
        )
        abortCtrl.abort('LOAD_TIMEOUT')
      }, timeoutMs)
    }
    if (inflightLoad.watchdogTimer && typeof inflightLoad.watchdogTimer.unref === 'function') {
      inflightLoad.watchdogTimer.unref()
    }
    this.inflightLoads.set(targetId, inflightLoad)

    try {
      // 步骤 1：进入实际加载前显式置为 spawning，并同步刷新活性时基
      inFlightOp.spawnState = 'spawning'
      inFlightOp.lastProgressAt = Date.now()

      const bridge = this.engineBridgeServiceInstance
      if (!bridge) {
        throw new Error(`EngineBridgeService 未初始化: targetId=${targetId}`)
      }

      const createAbortError = () => {
        const reason = (abortCtrl.signal.reason as string) || 'LOAD_ABORTED'
        const message =
          reason === 'LOAD_TIMEOUT'
            ? '加载超时'
            : reason === 'MODEL_SWAPPED'
              ? '加载已被中断: MODEL_SWAPPED'
              : '加载已被取消'
        return new HibernationGateAbortedError(targetId, reason, message)
      }

      const abortPromise = new Promise<never>((_, reject) => {
        if (abortCtrl.signal.aborted) {
          reject(createAbortError())
          return
        }
        abortCtrl.signal.addEventListener(
          'abort',
          () => {
            reject(createAbortError())
          },
          { once: true }
        )
      })

      // 策略适配器分发：engine_service 走 OS 进程树，omni_module 走 HTTP 会话（零 identity/pid 解引用）
      const rawLoadPromise = adapter.load({
        targetId,
        modelId,
        signal: abortCtrl.signal,
        onProgress: () => {
          inFlightOp.lastProgressAt = Date.now()
        },
        bridge,
        onCapturedGeneration: gen => {
          if (this.inflightLoads.get(targetId)?.attemptId === attemptId) {
            this.inflightCapturedGenerations.set(targetId, gen)
          }
        },
        getOmniGeneration: () => this.omniLifecycleProvider?.getGeneration?.()
      })

      rawLoadPromise
        .then(res => {
          if (
            res.kind === 'process' &&
            (abortCtrl.signal.aborted || this.inflightLoads.get(targetId)?.attemptId !== attemptId)
          ) {
            logger.warn(
              LogCategory.SYSTEM,
              `[Coordinator] 迟到返回的底层进程已被作废，立即拔除: targetId=${targetId}, pid=${res.identity.pid}`
            )
            this.engineBridgeServiceInstance?.stopProcessTree(res.identity).catch(() => {})
          }
        })
        .catch(() => {})

      // 步骤 2：与 abort 信号安全竞速
      const loadRes = await Promise.race([rawLoadPromise, abortPromise])

      // 步骤 3：记录负载成果与生命周期状态
      adapterOutcome = loadRes
      if (loadRes.kind === 'process') {
        inFlightOp.identity = loadRes.identity
        inFlightOp.jobHandle = loadRes.jobHandle
      }
      inFlightOp.spawnState = 'spawned'
      inFlightOp.lastProgressAt = Date.now()

      // 屏障一：加载返回瞬间核验 abort 状态
      if (abortCtrl.signal.aborted) {
        throw new HibernationGateAbortedError(targetId, 'LOAD_ABORTED', '加载已被取消')
      }

      // 屏障二：核验当前 Token 所有权是否已被换型抢占
      const currentOwner = this.activeLifecycleOwner.get(targetId)
      if (!currentOwner || currentOwner.tokenId !== loadToken.tokenId) {
        throw new HibernationGateAbortedError(
          targetId,
          'LOAD_PREEMPTED',
          '加载已被新生命周期操作接管'
        )
      }

      // 加载成功彻底消费快照，residentSince、loadedGeneration 与 crashStreak 跨代原子重置
      const resolvedBytes =
        loadRes.kind === 'http_module' && loadRes.residentBytes > 0
          ? loadRes.residentBytes
          : (HIBERNATABLE_TARGET_CATALOG[targetId]?.estimatedMemoryBytes ?? 0)
      const resolvedLoadedGen =
        loadRes.kind === 'http_module' ? loadRes.capturedGeneration : undefined

      const committed = this.commitRuntimeSnapshot(loadToken, d => {
        d.state = 'resident'
        d.modelGeneration = loadToken.modelGeneration
        if (loadRes.kind === 'http_module') {
          d.loadedGeneration = resolvedLoadedGen
        }
        d.residentSince = Date.now()
        d.crashStreak = 0
        d.unloadFailStreak = 0
        d.lastCrashGeneration = undefined
        d.lastFailureKind = undefined
        d.errorPhase = undefined
        d.errorMessage = undefined
        d.lastErrorI18nKey = undefined
        d.lastReleased = undefined
        d.residentBytes = resolvedBytes
        d.residentSample = undefined
      })

      if (!committed) {
        throw new HibernationGateAbortedError(targetId, 'LOAD_COMMIT_REJECTED', '加载结果提交被拒')
      }

      this.recordLoadSuccess(targetId)

      // P2-6: 加载成功后广播集群活动变化通知
      const clusterId = HIBERNATABLE_TARGET_CATALOG[targetId]?.clusterId
      if (clusterId) {
        this.onClusterActivityChanged(clusterId)
      }

      resolveWaitersFn()
    } catch (err: any) {
      // 若抛错且未生成负载结果，同步置 spawnState = 'failed'
      if (!adapterOutcome) {
        inFlightOp.spawnState = 'failed'
      }

      const isAbortedState = err?.code === 'LOAD_ABORTED'
      const isExemptFromCrashStreak =
        err?.code === 'SERVICE_UNAVAILABLE' ||
        err?.code === 'MODULE_NOT_INSTALLED' ||
        err?.code === 'LOAD_ABORTED' ||
        err?.code === 'LOAD_PREEMPTED' ||
        err?.code === 'MODEL_SWAPPED'

      // 异常时原子提交终态（LOAD_ABORTED 回归 hibernated 防误锁 error；可恢复故障豁免 crashStreak）
      this.commitRuntimeSnapshot(loadToken, d => {
        if (isAbortedState) {
          d.state = 'hibernated'
          d.residentBytes = 0
          d.loadedGeneration = undefined
          d.lastFailureKind = undefined
          d.errorPhase = undefined
          d.errorMessage = undefined
          d.lastErrorI18nKey = undefined
        } else {
          d.state = 'error'
          d.lastFailureKind = 'load'
          d.errorPhase = 'load'
          d.lastErrorI18nKey = err?.code ?? 'LOAD_FAILED'
          d.errorMessage = err?.message ?? '加载失败'
          if (!isExemptFromCrashStreak && d.modelGeneration === loadToken.modelGeneration) {
            d.crashStreak += 1
            d.lastCrashGeneration = loadToken.modelGeneration
          }
          if (d.lastReleased) {
            d.lastReleased = { ...d.lastReleased, state: 'available' }
          }
        }
      })

      rejectWaitersFn(err)
      throw err
    } finally {
      // P1-2: 屏障清理严格收敛至 finally 块，且加严 attemptId 校验
      if (this.inflightLoads.get(targetId)?.attemptId === attemptId) {
        if (inflightLoad.watchdogTimer) {
          clearTimeout(inflightLoad.watchdogTimer)
          inflightLoad.watchdogTimer = undefined
        }
        this.inflightLoads.delete(targetId)
        this.inflightCapturedGenerations.delete(targetId)
      }

      // 零间隙双重屏障兜底强回收（仅限 engine_service OS 进程树；omni_module 绝不误杀进程树）
      const currentOwner = this.activeLifecycleOwner.get(targetId)
      const ownerMismatched = !currentOwner || currentOwner.tokenId !== loadToken.tokenId
      if (
        adapterOutcome?.kind === 'process' &&
        (ownerMismatched || abortCtrl.signal.aborted || inFlightOp.spawnState !== 'spawned')
      ) {
        const spawnedIdentity = adapterOutcome.identity
        logger.warn(
          LogCategory.SYSTEM,
          `[Coordinator] 单飞加载未完成或被抢占，回收孤儿进程树: targetId=${targetId}, pid=${spawnedIdentity.pid}`
        )
        if (this.engineBridgeServiceInstance) {
          await this.engineBridgeServiceInstance.stopProcessTree(spawnedIdentity).catch(() => {})
          const exitStatus = await this.engineBridgeServiceInstance
            .awaitProcessTreeExit(spawnedIdentity, 5_000)
            .catch(() => 'unknown' as const)
          if (exitStatus !== 'exited') {
            logger.error(
              LogCategory.SYSTEM,
              `[Coordinator] 孤儿进程树 5s 未能确证退出，沉淀至全局抑制条目移交对账器: targetId=${targetId}, pid=${spawnedIdentity.pid}`
            )
            inFlightOp.status = 'failed_unknown'
            this.suppressStoppingIdentity({
              targetId,
              identity: spawnedIdentity,
              suppressedAt: Date.now(),
              unknownRetryCount: 1
            })
          } else {
            inFlightOp.status = 'stopped_confirmed'
          }
        } else {
          inFlightOp.status = 'stopped_confirmed'
        }
      } else {
        inFlightOp.status = 'settled'
      }

      resolveCompletionFn()
      this.activeInFlightOps.delete(opId)
      this.endLifecycleOperation(loadToken)
    }
  }

  /**
   * 按需单飞冷启动对外入口 (SingleFlightBarrier 统一屏障)
   * 同 target 的并发加载请求统一复用单一 Inflight Promise，杜绝重复调用底层引擎接口
   */
  async startSingleFlightLoad(targetId: string, modelId?: string): Promise<void> {
    // 1. 若当前目标已有在途单飞加载，直接复用其 Promise
    const existing = this.inflightLoads.get(targetId)
    if (existing) {
      logger.info(
        LogCategory.SYSTEM,
        `[Coordinator] 复用在途单飞加载 Promise: targetId=${targetId}, attemptId=${existing.attemptId}`
      )
      return existing.promise
    }

    // 2. 若模块已处于 resident，且未要求特定模型或模型一致，直接放行
    const rt = this.runtimeStore.get(targetId)
    if (rt?.state === 'resident') {
      return
    }

    // 3. 申领 single_flight_load 生命周期令牌
    const parentToken = this.beginLifecycleOperation(targetId, 'single_flight_load')
    if (!parentToken) {
      // 若已被并发任务申领，二次检查是否已在途
      const inflightAgain = this.inflightLoads.get(targetId)
      if (inflightAgain) {
        return inflightAgain.promise
      }
      throw new HibernationGateAbortedError(
        targetId,
        'OPERATION_LOCKED',
        '无法申领加载令牌，当前有其他生命周期操作在运行'
      )
    }

    // 4. 执行单飞加载
    return this.startSingleFlightLoadWithToken(parentToken, modelId)
  }
}
