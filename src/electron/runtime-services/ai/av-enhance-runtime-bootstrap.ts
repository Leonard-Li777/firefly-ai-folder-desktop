/**
 * WeMM 影音深度增强运行时装配引导层 (Spec v1.10.0 / v1.11.1)
 *
 * 职责：
 * - 在主进程数据库就绪后装配 `VideoAvEnhancementDao`、`WeMMEngineClient` 与 `WeMMWaveOrchestrator`，
 *   并注入 `setAvEnhanceIpcRuntime(...)`，消除渲染层触发「开始深度增强」时 `ERR_NOT_INITIALIZED`；
 * - 严格按依赖注入解耦，提供纯工厂 `createAvEnhanceIpcRuntime(db, deps)` 便于单测无副作用验证；
 * - 幂等绑定当前活跃 `better-sqlite3` 数据库实例（切语种/重建 DB 时自动切换至新实例）。
 */

import { execFile } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import type { Database } from 'better-sqlite3'
import {
  isPathEqual,
  isSubPath,
  logger,
  LogCategory,
  normalizeWeMMQuotaPolicy,
  ResourceLocator
} from '@firefly/shared'
import { resourceArbiter, type ResourceLease } from '../resource-arbiter'
import {
  DEFAULT_WEMM_QUOTA_POLICY,
  UserTier,
  type AvEnhanceItem,
  type WeMMCapabilitySlot,
  type WeMMQuotaPolicy,
  type WeMMUserTier
} from '@firefly/types'
import {
  VideoAvEnhancementDao,
  type AccountBindingResolver
} from '@firefly/core-engine/av-enhance/video-av-enhancement-dao'
import {
  WeMMEngineClient,
  type WeMMLeaseSeq,
  type WeMMServerStatus,
  type WeMMServiceLifecycleAdapter
} from '@firefly/core-engine/av-enhance/wemm-engine-client'
import {
  WeMMWaveOrchestrator,
  type WeMMMainQueueAdapter,
  type WeMMOrchestratorCallbacks,
  type WeMMVectorStoreAdapter,
  type WeMMVramArbiterAdapter,
  type WeMMWaveOrchestratorOptions
} from '@firefly/core-engine/av-enhance/wemm-wave-orchestrator'
import { persistStage3ControlledEgress } from './av-enhance-stage3-persistence'
import { getDecisionRuntimeSingleton } from './decision-runtime-singleton'
import { UniversalDecisionRouter, type UniversalDecisionTask } from './universal-decision-router'
import type { DecisionQuestion, DecisionRuntimePort } from './decision-runtime-port'
import type { CanonicalFileCard } from './canonical-file-card'
import { renderAvPreGateInstruction } from '@firefly/i18n-content/decision-card-templates'
import {
  tagVideoTextSegmentsWithDecision,
  type VideoDecisionCandidateTag
} from '../video/video-decision-text-tagger'
import { decompressText } from '../../utils/text-compressor'
import {
  broadcastAvEnhanceConfigChanged,
  broadcastAvEnhanceStage3Updated,
  broadcastAvEnhanceVramRecovered,
  getAvEnhanceIpcRuntime,
  setAvEnhanceIpcRuntime,
  type AvEnhanceIpcRuntime
} from '../../main/ipc-handlers/av-enhance-ipc'
import { setRegisteredWeMMPolicyReader } from './av-enhance-runtime-registry'
import { subscribeRuntimeContextChange } from '../system/workspace-runtime-context-bus'
import { idleBackfillCoordinator } from '../system/idle-backfill-coordinator'

export type WeMMEntitlementDecisionStatus = 'UNINITIALIZED' | 'FREE' | 'PRO'

export interface WeMMEntitlementResolution {
  status: WeMMEntitlementDecisionStatus
  tier: WeMMUserTier
  authSessionEpoch: number
}

export interface WeMMPolicyProvider {
  getQuotaPolicy: () => WeMMQuotaPolicy
  getCanonicalPolicyHash: (policy?: WeMMQuotaPolicy) => string
  resolveEffectiveWeMMTier: () => WeMMEntitlementResolution
  getAuthSessionEpoch: () => number
  resolveCurrentAccountId: () => string | null
}

/**
 * 权威解析当前设备级 account_id（machineId）。
 * 异常/未就绪时读路径 Fail-Closed 为 null（-> free），写路径判定为 UNINITIALIZED 跳过落库。
 */
export function resolveCurrentAccountId(): string | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { SystemIdentityService } = require('../system/system-identity-service') as {
      SystemIdentityService: { getInstance: () => { getMachineId: () => string } }
    }
    const id = SystemIdentityService.getInstance().getMachineId()
    return typeof id === 'string' && id.trim().length > 0 ? id.trim() : null
  } catch {
    return null
  }
}

export function computeCanonicalPolicyHash(policy: WeMMQuotaPolicy): string {
  return `${policy.freeCapRatio}:${policy.freeMaxCapSec}:${policy.shortVideoExemptSec}`
}

let hydratingStartedAt: number | null = null
let hydratingWarned = false
let weMMNormalizationReady = false
const HYDRATING_WARN_THRESHOLD_MS = 10_000

export function createDefaultWeMMPolicyProvider(): WeMMPolicyProvider {
  const getQuotaPolicy = (): WeMMQuotaPolicy => {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { ConfigOrchestrator } = require('../../config/config-orchestrator') as {
        ConfigOrchestrator: {
          getInstance: () => {
            getTierConstants: () => { tierLimits?: { free?: Record<string, unknown> } } | undefined
          }
        }
      }
      const freeLimits = ConfigOrchestrator.getInstance().getTierConstants()?.tierLimits?.free
      return normalizeWeMMQuotaPolicy(freeLimits)
    } catch {
      return { ...DEFAULT_WEMM_QUOTA_POLICY }
    }
  }

  const getAuthSessionEpoch = (): number => {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { DeviceBindService } = require('../system/device-bind-service') as {
        DeviceBindService: { getInstance: () => { getAuthSessionEpoch: () => number } }
      }
      return DeviceBindService.getInstance().getAuthSessionEpoch()
    } catch {
      return 0
    }
  }

  const resolveEffectiveWeMMTier = (): WeMMEntitlementResolution => {
    const authSessionEpoch = getAuthSessionEpoch()
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { UserTierService } = require('../user-tier/user-tier-service') as {
        UserTierService: {
          getInstance: () => {
            getVerifiedOfflineLicense: () => { valid: boolean; tier?: UserTier } | null
            getOfflineLicenseState: () => 'LOADING' | 'SETTLED'
            getRawCloudTier: () => UserTier | null
            getCachedData: () => { tier?: UserTier } | null
          }
        }
      }
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { DeviceBindService } = require('../system/device-bind-service') as {
        DeviceBindService: {
          getInstance: () => {
            getCredentialState: () => 'HYDRATING' | 'CONFIRMED_ABSENT' | 'PRESENT'
          }
        }
      }

      const tierService = UserTierService.getInstance()
      // Priority 1: 有效未过期设备级离线证书直接放行 PRO
      const offlineLic = tierService.getVerifiedOfflineLicense()
      if (offlineLic && offlineLic.valid && offlineLic.tier && offlineLic.tier !== UserTier.FREE) {
        hydratingStartedAt = null
        hydratingWarned = false
        return { status: 'PRO', tier: 'pro', authSessionEpoch }
      }

      // Priority 2: 组合水合门禁（离线证书未定态 OR 凭据水合中 -> UNINITIALIZED，严禁假降级）
      const offlineState = tierService.getOfflineLicenseState()
      const credState = DeviceBindService.getInstance().getCredentialState()
      if (offlineState === 'LOADING' || credState === 'HYDRATING') {
        const now = Date.now()
        if (hydratingStartedAt === null) {
          hydratingStartedAt = now
        } else if (!hydratingWarned && now - hydratingStartedAt >= HYDRATING_WARN_THRESHOLD_MS) {
          hydratingWarned = true
          logger.warn(
            LogCategory.AI_SERVICE,
            `[WeMMPolicyProvider] 权益水合超过 10s 仍处于等待态 (offlineState=${offlineState}, credState=${credState})`
          )
        }
        return { status: 'UNINITIALIZED', tier: 'free', authSessionEpoch }
      }

      hydratingStartedAt = null
      hydratingWarned = false

      // Priority 3: 已确认无本地凭据 -> 明确 FREE
      if (credState === 'CONFIRMED_ABSENT') {
        return { status: 'FREE', tier: 'free', authSessionEpoch }
      }

      // Priority 4: 凭据存在 -> 检查未烘焙云端缓存是否已水合
      const rawCloudTier =
        tierService.getRawCloudTier() ?? tierService.getCachedData()?.tier ?? null
      if (!rawCloudTier) {
        return { status: 'UNINITIALIZED', tier: 'free', authSessionEpoch }
      }
      if (rawCloudTier !== UserTier.FREE) {
        return { status: 'PRO', tier: 'pro', authSessionEpoch }
      }
      return { status: 'FREE', tier: 'free', authSessionEpoch }
    } catch {
      return { status: 'UNINITIALIZED', tier: 'free', authSessionEpoch }
    }
  }

  return {
    getQuotaPolicy,
    getCanonicalPolicyHash: (policy?: WeMMQuotaPolicy) =>
      computeCanonicalPolicyHash(policy ?? getQuotaPolicy()),
    resolveEffectiveWeMMTier,
    getAuthSessionEpoch,
    resolveCurrentAccountId
  }
}

let activePolicyProvider: WeMMPolicyProvider = createDefaultWeMMPolicyProvider()
setRegisteredWeMMPolicyReader(activePolicyProvider)

export function getActiveWeMMPolicyProvider(): WeMMPolicyProvider {
  return activePolicyProvider
}

export function setActiveWeMMPolicyProviderForTest(provider: WeMMPolicyProvider | null): void {
  activePolicyProvider = provider ?? createDefaultWeMMPolicyProvider()
  setRegisteredWeMMPolicyReader(activePolicyProvider)
}

export interface AvEnhanceEntitlementActorOptions {
  dao: VideoAvEnhancementDao
  orchestrator: WeMMWaveOrchestrator
  policyProvider: WeMMPolicyProvider
  batchSize?: number
  backoffMs?: readonly number[]
  upgradeLowFreqRetryMs?: number
  onConfigBroadcast?: (workspaceId: string) => Promise<void> | void
}

const DEFAULT_POISON_BACKOFF_MS = [5_000, 15_000, 45_000] as const
const DEFAULT_UPGRADE_LOW_FREQ_RETRY_MS = 5 * 60 * 1000

/**
 * 单 Actor 两级优先切片收敛器（Spec v1.6.3 §2.2 / §2.3 / AC-3b / AC-3e）：
 * - P0 降级止血可抢占 P1 升级/配额重排，被打断工作区自动回写 dirtyScope；
 * - Mutex 仅锁单批 <=200 行 SQLite 事务，不阻塞主进程事件循环；
 * - workspaceAppliedConvergenceMap 键 `${accountId}:${revision}:${tier==='pro'?'PRO':policyHash}`：
 *   写入前删键、游标扫完且 epoch 未变才置已收敛；
 * - 毒丸退避：5s -> 15s -> 45s；降级 3 次熔断，升级转 5 分钟低频重试；
 * - dispose 拒绝新入队并 await 当前单批排空。
 */
export class AvEnhanceEntitlementActor {
  private readonly dao: VideoAvEnhancementDao
  private readonly orchestrator: WeMMWaveOrchestrator
  private readonly policyProvider: WeMMPolicyProvider
  private readonly batchSize: number
  private readonly backoffMs: readonly number[]
  private readonly upgradeLowFreqRetryMs: number
  private readonly onConfigBroadcast?: (workspaceId: string) => Promise<void> | void

  private readonly workspaceAppliedConvergenceMap = new Map<string, string>()
  private readonly dirtyScope = new Set<string>()
  private readonly retryCounts = new Map<string, number>()
  private readonly retryTimers = new Map<string, NodeJS.Timeout>()

  private p0DowngradePending = false
  private disposed = false
  private activeDrainPromise: Promise<void> | null = null
  private lastSnapshotTier: WeMMUserTier | null = null

  constructor(options: AvEnhanceEntitlementActorOptions) {
    this.dao = options.dao
    this.orchestrator = options.orchestrator
    this.policyProvider = options.policyProvider
    this.batchSize = Math.max(1, options.batchSize ?? 200)
    this.backoffMs = options.backoffMs ?? DEFAULT_POISON_BACKOFF_MS
    this.upgradeLowFreqRetryMs = options.upgradeLowFreqRetryMs ?? DEFAULT_UPGRADE_LOW_FREQ_RETRY_MS
    this.onConfigBroadcast = options.onConfigBroadcast
  }

  /**
   * 同步 O(1) 单行快照对齐（供 IPC 与事件入口调用，严禁在此执行大工作区批量改写 SQL）
   */
  syncSnapshotO1(): {
    accountId: string | null
    status: WeMMEntitlementDecisionStatus
    tier: WeMMUserTier
    revision: number
    changed: boolean
    authSessionEpoch: number
  } {
    const accountId = this.policyProvider.resolveCurrentAccountId()
    const decision = this.policyProvider.resolveEffectiveWeMMTier()
    if (!accountId || decision.status === 'UNINITIALIZED') {
      return {
        accountId,
        status: 'UNINITIALIZED',
        tier: 'free',
        revision: 0,
        changed: false,
        authSessionEpoch: decision.authSessionEpoch
      }
    }

    const existing = this.dao.getAccountEntitlement(accountId)
    if (existing.revision > 0 && existing.tier === decision.tier) {
      this.lastSnapshotTier = existing.tier
      return {
        accountId,
        status: decision.status,
        tier: existing.tier,
        revision: existing.revision,
        changed: false,
        authSessionEpoch: decision.authSessionEpoch
      }
    }

    const nextRev = existing.revision + 1
    const res = this.dao.upsertAccountEntitlement(accountId, decision.tier, nextRev)
    const changed = res.applied && this.lastSnapshotTier !== decision.tier
    this.lastSnapshotTier = res.current.tier
    return {
      accountId,
      status: decision.status,
      tier: res.current.tier,
      revision: res.current.revision,
      changed,
      authSessionEpoch: decision.authSessionEpoch
    }
  }

  /**
   * 投递异步收敛请求（非阻塞；若判定为降级自动升级为 P0 抢占优先）
   */
  enqueueConvergence(options: {
    reason: string
    workspaceIds?: readonly string[]
    forceP0?: boolean
  }): Promise<void> {
    if (this.disposed) {
      return Promise.resolve()
    }

    const prevTier = this.lastSnapshotTier
    const snap = this.syncSnapshotO1()
    if (snap.status === 'UNINITIALIZED' || !snap.accountId) {
      return Promise.resolve()
    }

    if (options.workspaceIds) {
      for (const wsId of options.workspaceIds) {
        if (wsId) this.dirtyScope.add(String(wsId))
      }
    }

    const isDowngrade = Boolean(options.forceP0) || (prevTier === 'pro' && snap.tier === 'free')
    if (isDowngrade) {
      this.p0DowngradePending = true
    }

    if (!this.activeDrainPromise) {
      this.activeDrainPromise = this.drainLoop().finally(() => {
        this.activeDrainPromise = null
        if (!this.disposed && (this.p0DowngradePending || this.dirtyScope.size > 0)) {
          void this.enqueueConvergence({ reason: 'trailing_dirty_scope' })
        }
      })
    }
    return this.activeDrainPromise
  }

  /** 暴露已收敛映射只读视图（用于单测断言） */
  getAppliedConvergenceKey(workspaceId: string): string | undefined {
    return this.workspaceAppliedConvergenceMap.get(String(workspaceId))
  }

  private schedulePoisonRetry(wsId: string, isDowngrade: boolean): void {
    if (this.disposed) return
    const key = `${isDowngrade ? 'P0' : 'P1'}:${wsId}`
    const attempts = (this.retryCounts.get(key) ?? 0) + 1
    this.retryCounts.set(key, attempts)

    if (attempts > this.backoffMs.length) {
      if (isDowngrade) {
        logger.error(
          LogCategory.AI_SERVICE,
          `[AvEnhanceEntitlementActor] P0 降级止血连续失败 ${attempts} 次，触发毒丸熔断 (workspace=${wsId})`
        )
        return
      }
      // 升级/配额重排超过 3 次后转 5 分钟低频重试
      const existing = this.retryTimers.get(key)
      if (existing) clearTimeout(existing)
      const timer = setTimeout(() => {
        this.retryTimers.delete(key)
        if (!this.disposed) {
          void this.enqueueConvergence({ reason: 'upgrade_low_freq_retry', workspaceIds: [wsId] })
        }
      }, this.upgradeLowFreqRetryMs)
      this.retryTimers.set(key, timer)
      return
    }

    const delayMs = this.backoffMs[attempts - 1]
    const existing = this.retryTimers.get(key)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.retryTimers.delete(key)
      if (!this.disposed) {
        void this.enqueueConvergence({
          reason: isDowngrade ? 'p0_poison_retry' : 'p1_poison_retry',
          workspaceIds: [wsId],
          forceP0: isDowngrade
        })
      }
    }, delayMs)
    this.retryTimers.set(key, timer)
  }

  private async drainLoop(): Promise<void> {
    while (!this.disposed) {
      // P0 降级止血绝对抢占优先
      if (this.p0DowngradePending) {
        this.p0DowngradePending = false
        await this.runP0DowngradePass()
        continue
      }

      const nextWs = this.dirtyScope.values().next().value as string | undefined
      if (!nextWs) {
        break
      }
      this.dirtyScope.delete(nextWs)
      await this.runP1WorkspacePass(nextWs)
    }
  }

  private async runP0DowngradePass(): Promise<void> {
    const snap = this.syncSnapshotO1()
    if (snap.status !== 'FREE' || !snap.accountId) return

    const policy = this.policyProvider.getQuotaPolicy()
    const targetWorkspaces = new Set<string>([
      ...this.orchestrator.getActiveJobWorkspaceIds(),
      ...this.dao.listWorkspacesWithActiveJobs(),
      ...this.dirtyScope
    ])

    for (const wsId of targetWorkspaces) {
      if (this.disposed) return
      try {
        const res = this.dao.downgradeWorkspaceToFree(wsId, {
          expectedEpoch: snap.authSessionEpoch,
          verifyEpoch: expected => this.policyProvider.getAuthSessionEpoch() === expected,
          enforceExpectedTier: true,
          policy
        })
        if (res.cancelledJobIds.length > 0) {
          await this.orchestrator.abortJobs(wsId, res.cancelledJobIds, 'entitlement_downgraded')
        }
        this.retryCounts.delete(`P0:${wsId}`)
        await this.onConfigBroadcast?.(wsId)
      } catch (err) {
        logger.warn(
          LogCategory.AI_SERVICE,
          `[AvEnhanceEntitlementActor] P0 降级止血异常 (workspace=${wsId}): ${
            err instanceof Error ? err.message : String(err)
          }`
        )
        this.schedulePoisonRetry(wsId, true)
      }
    }
  }

  private async runP1WorkspacePass(wsId: string): Promise<void> {
    const snap = this.syncSnapshotO1()
    if (snap.status === 'UNINITIALIZED' || !snap.accountId) return

    const policy = this.policyProvider.getQuotaPolicy()
    const targetKey = `${snap.accountId}:${snap.revision}:${
      snap.tier === 'pro' ? 'PRO' : this.policyProvider.getCanonicalPolicyHash(policy)
    }`

    if (this.workspaceAppliedConvergenceMap.get(wsId) === targetKey) {
      return
    }

    // 写入前必须先清除已收敛标记，防止中途翻转或中断造成误短路
    this.workspaceAppliedConvergenceMap.delete(wsId)

    let cursor: string | null = null
    let finishedCleanly = false

    try {
      while (!this.disposed) {
        if (this.p0DowngradePending) {
          // 被 P0 抢占：将当前工作区回写 dirtyScope 以便后续续跑
          this.dirtyScope.add(wsId)
          return
        }

        if (snap.tier === 'pro') {
          const batch = this.dao.upgradeWorkspaceToProBatch(wsId, {
            batchSize: this.batchSize,
            cursorAfterFileFingerprint: cursor,
            expectedEpoch: snap.authSessionEpoch,
            verifyEpoch: expected => this.policyProvider.getAuthSessionEpoch() === expected,
            enforceExpectedTier: true
          })
          if (batch.abortedByStaleState) {
            return
          }
          if (batch.cancelledJobIds.length > 0) {
            await this.orchestrator.abortJobs(wsId, batch.cancelledJobIds, 'entitlement_upgraded')
          }
          if (batch.done) {
            finishedCleanly = true
            break
          }
          cursor = batch.nextCursor
        } else {
          const batch = this.dao.reconcileFreeSegmentsForPolicyChange(wsId, policy, {
            batchSize: this.batchSize,
            cursorAfterFileFingerprint: cursor,
            expectedEpoch: snap.authSessionEpoch,
            verifyEpoch: expected => this.policyProvider.getAuthSessionEpoch() === expected,
            enforceExpectedTier: true
          })
          if (batch.abortedByStaleState) {
            return
          }
          if (batch.cancelledJobIds.length > 0) {
            await this.orchestrator.abortJobs(wsId, batch.cancelledJobIds, 'policy_reconciled')
          }
          if (batch.done) {
            finishedCleanly = true
            break
          }
          cursor = batch.nextCursor
        }

        // 让出事件循环，允许 P0 降级或其他高优 IPC 穿插
        await new Promise<void>(resolve => setImmediate(resolve))
      }

      if (
        finishedCleanly &&
        !this.disposed &&
        this.policyProvider.getAuthSessionEpoch() === snap.authSessionEpoch
      ) {
        this.workspaceAppliedConvergenceMap.set(wsId, targetKey)
        this.retryCounts.delete(`P1:${wsId}`)
        await this.onConfigBroadcast?.(wsId)
      }
    } catch (err) {
      logger.warn(
        LogCategory.AI_SERVICE,
        `[AvEnhanceEntitlementActor] P1 收敛异常 (workspace=${wsId}): ${
          err instanceof Error ? err.message : String(err)
        }`
      )
      this.schedulePoisonRetry(wsId, false)
    }
  }

  /** 拒绝新入队、清理定时器并等待当前单批事务排空 */
  async dispose(): Promise<void> {
    this.disposed = true
    for (const timer of this.retryTimers.values()) {
      clearTimeout(timer)
    }
    this.retryTimers.clear()
    this.dirtyScope.clear()
    if (this.activeDrainPromise) {
      try {
        await this.activeDrainPromise
      } catch {
        // ignore
      }
    }
  }
}

export interface AvEnhanceRuntimeBootstrapDeps {
  getBaseUrl?: () => string
  getAuthToken?: () => string | null | undefined
  fetchImpl?: typeof fetch
  serviceLifecycle?: WeMMServiceLifecycleAdapter
  isWeMMWarmResident?: () => boolean
  onStage3EgressCompleted?: WeMMOrchestratorCallbacks['onStage3EgressCompleted']
  vramArbiter?: WeMMVramArbiterAdapter
  mainQueue?: WeMMMainQueueAdapter
  vectorStore?: WeMMVectorStoreAdapter
  /** 可注入的用户当前界面语言读取器（单测可覆写，默认读取 ConfigOrchestrator DEFAULT_LANGUAGE） */
  getUserLocale?: () => string | null | undefined
  resolveSpeechTranscript?: WeMMWaveOrchestratorOptions['resolveSpeechTranscript']
  /** 可注入的时间窗音频切片器（单测可覆写，默认使用 FFmpeg 提取 16kHz 单声道 WAV 临时文件） */
  sliceAudioWindow?: (params: {
    mediaPath: string
    startSec: number
    endSec: number
    signal?: AbortSignal
  }) => Promise<string | null>
  /** 可注入的 CPU SenseVoice 转写函数（单测可覆写，默认委托 VoiceSeamDispatcher.getInstance().transcribe） */
  transcribeAudioFile?: (
    audioPath: string,
    options?: { signal?: AbortSignal }
  ) => Promise<{
    text?: string
    language?: string
    hasPreciseTimestamps?: boolean
    decodeFailed?: boolean
    segments?: Array<{ startMs: number; endMs: number; text: string }>
  } | null>
  resolveBoundAccountId?: AccountBindingResolver
  policyProvider?: WeMMPolicyProvider
  onConfigChanged?: (
    workspaceId: string,
    config: Parameters<typeof broadcastAvEnhanceConfigChanged>[0]['config']
  ) => void
  onVramRecovered?: (
    workspaceId: string,
    config: Parameters<typeof broadcastAvEnhanceVramRecovered>[0]['config']
  ) => void
}

interface ActiveVramLease {
  workspaceId: string
  jobId: string
  leaseId?: string
  leaseSeq?: WeMMLeaseSeq
  expiresAt: number
}

function getEngineBridgeLazy() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return (
    require('../engine-bridge') as {
      engineBridgeService: {
        getBaseUrl: () => string
        getEngineAuthHeaders: () => Record<string, string>
        getSnapshot: () => { available?: boolean; status?: string }
        ensureManagedTokenHost: (options: {
          explicit: boolean
          forceTakeover?: boolean
          offlinePollTimeoutMs?: number
          offlinePollIntervalMs?: number
        }) => Promise<{ ok: boolean; code?: string; error?: string }>
      }
    }
  ).engineBridgeService
}

function getAnalysisQueueLazy() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return (
    require('../analysis-queue-service') as {
      analysisQueueService: {
        pause: (workspaceId?: number) => Promise<void>
      }
    }
  ).analysisQueueService
}

function getOmniClientLazy() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return (
    require('../../services/omni-client') as {
      omniClient: {
        upsertVector: (
          fileFingerprint: string,
          vector: number[],
          encoderId: number
        ) => Promise<unknown>
        deleteVectors: (fileFingerprints: string[]) => Promise<{ deleted?: number } | null>
      }
    }
  ).omniClient
}

function getDatabaseLazy(): Database | null {
  try {
    // 直接指向 database-service 而非 barrel ../database：
    // electron.vite.config.mts 的 ff-rewrite-relative-require 会把相对 require 改写为
    // `import * as __ffReqN`，Rollup 对 barrel 重导出（database/index.ts）会生成同步求值的
    // Object.freeze({ DatabaseService, ... })，在循环依赖下触发 DatabaseService TDZ 崩溃；
    // 指向 database-service 时 Rollup 会生成惰性 getter，避免启动期 TDZ。
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { databaseService } = require('../database/database-service') as {
      databaseService?: { db?: Database | null }
    }
    return databaseService?.db ?? null
  } catch {
    return null
  }
}

function normalizeServerStatus(
  available: boolean | undefined,
  status: string | undefined
): WeMMServerStatus {
  if (!available) return 'stopped'
  if (
    status === 'ready' ||
    status === 'processing' ||
    status === 'starting' ||
    status === 'stopped' ||
    status === 'error'
  ) {
    return status
  }
  return 'stopped'
}

function createDynamicOriginFetch(getBaseUrl: () => string, baseFetch: typeof fetch): typeof fetch {
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (typeof input === 'string') {
      try {
        const parsed = new URL(input)
        const liveOrigin = new URL(getBaseUrl()).origin
        if (parsed.origin !== liveOrigin) {
          return baseFetch(`${liveOrigin}${parsed.pathname}${parsed.search}`, init)
        }
      } catch {
        // 保持原始 URL
      }
    }
    return baseFetch(input, init)
  }) as typeof fetch
}

function createDefaultServiceLifecycle(): WeMMServiceLifecycleAdapter {
  return {
    getStatus: () => {
      try {
        const snap = getEngineBridgeLazy().getSnapshot()
        return normalizeServerStatus(snap.available, snap.status)
      } catch {
        return 'stopped'
      }
    },
    hasInstalledEngine: (slot: WeMMCapabilitySlot) => {
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { AvEnhanceSetupService } = require('./av-enhance-setup-service') as {
          AvEnhanceSetupService: {
            getInstance: () => {
              getSetupState: (moduleId: WeMMCapabilitySlot) => { status?: string }
            }
          }
        }
        return AvEnhanceSetupService.getInstance().getSetupState(slot).status === 'ready'
      } catch {
        return false
      }
    },
    startService: async () => {
      await getEngineBridgeLazy().ensureManagedTokenHost({
        explicit: true
      })
    }
  }
}

function parseEngineLeasePayload(raw: unknown): { leaseId: string; leaseSeq: WeMMLeaseSeq } | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  const leaseId =
    typeof rec.lease_id === 'string'
      ? rec.lease_id
      : typeof rec.leaseId === 'string'
        ? rec.leaseId
        : null
  const rawSeq = (rec.lease_seq ?? rec.leaseSeq) as Record<string, unknown> | undefined
  if (!leaseId || !rawSeq || typeof rawSeq !== 'object') return null
  const bootId =
    typeof rawSeq.bootId === 'string'
      ? rawSeq.bootId
      : typeof rawSeq.boot_id === 'string'
        ? rawSeq.boot_id
        : null
  const seq = typeof rawSeq.seq === 'number' && Number.isFinite(rawSeq.seq) ? rawSeq.seq : null
  if (!bootId || seq === null) return null
  return { leaseId, leaseSeq: { bootId, seq } }
}

function extractEngineErrorReason(raw: unknown, fallback: string): string {
  if (!raw || typeof raw !== 'object') return fallback
  const rec = raw as Record<string, unknown>
  if (rec.error && typeof rec.error === 'object') {
    const errObj = rec.error as Record<string, unknown>
    if (typeof errObj.code === 'string' && errObj.code.length > 0) {
      if (errObj.code === 'ERR_ENGINE_BUSY' && typeof errObj.message === 'string') {
        const holderMatch = /\(holder=([^)\s]+)\)/.exec(errObj.message)
        if (holderMatch?.[1]) {
          return `${errObj.code}:${holderMatch[1]}`
        }
      }
      return errObj.code
    }
    if (typeof errObj.message === 'string' && errObj.message.length > 0) return errObj.message
  }
  if (typeof rec.error === 'string' && rec.error.length > 0) return rec.error
  return fallback
}

function createDefaultVramArbiter(
  getBaseUrl: () => string,
  getAuthToken: () => string | null | undefined,
  fetchImpl: typeof fetch
): WeMMVramArbiterAdapter {
  let activeLease: ActiveVramLease | null = null
  let opChain: Promise<void> = Promise.resolve()
  let mutatingLease = false
  let renewInFlight = false

  const enqueueOp = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = opChain.then(fn, fn)
    opChain = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  const buildHeaders = (requestId?: string): Record<string, string> => {
    const token = getAuthToken()
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (requestId) {
      headers['X-Request-Id'] = requestId
    }
    if (token) {
      headers['X-Firefly-Engine-Token'] = token
    }
    return headers
  }

  const postFocusRelease = async (
    timeoutMs: number,
    lease?: { leaseId?: string; leaseSeq?: WeMMLeaseSeq; requestId?: string }
  ): Promise<{ ok: boolean; status: number }> => {
    try {
      const hasBody = Boolean(lease?.leaseId && lease?.leaseSeq)
      const res = await fetchImpl(`${getBaseUrl()}/api/wemm/focus/release`, {
        method: 'POST',
        headers: buildHeaders(lease?.requestId),
        body: hasBody
          ? JSON.stringify({
              request_id: lease?.requestId,
              lease_id: lease?.leaseId,
              lease_seq: lease?.leaseSeq
            })
          : undefined,
        signal: AbortSignal.timeout(Math.max(timeoutMs, 5_000))
      })
      return { ok: res.ok, status: res.status }
    } catch {
      return { ok: false, status: 0 }
    }
  }

  let activeArbiterLease: ResourceLease | null = null

  return {
    acquireLease: (workspaceId, jobId, ttlSec) =>
      enqueueOp(async () => {
        mutatingLease = true
        let acquiredArbiterLeaseThisCall = false
        try {
          const now = Date.now()
          if (activeLease && activeLease.expiresAt <= now) {
            activeLease = null
          }
          if (activeLease && activeLease.jobId !== jobId) {
            return {
              granted: false,
              holdingWorkspaceId: activeLease.workspaceId,
              reason: 'lease_held'
            }
          }
          if (!activeArbiterLease) {
            const admission = await resourceArbiter.admit({
              callerId: `wemm_gpu:${jobId}`,
              priority: 'P1',
              targets: ['ai_engine_wemm'],
              targetModes: { ai_engine_wemm: 'gpu_heavy' },
              targetDemands: { ai_engine_wemm: { ramMb: 512, vramMb: 2560 } },
              executionProvider: 'cuda',
              cancelable: true
            })
            if (!admission.admitted) {
              return { granted: false, reason: admission.reason }
            }
            activeArbiterLease = admission.lease
            acquiredArbiterLeaseThisCall = true
          }
          const reqId = `${jobId}-acquire`
          try {
            // /api/wemm/focus/acquire 可能包含停服 llama-server、显存零占用回收以及常驻服务冷启动加载权重，
            // 10s 极易在模型冷启动期客户端提前超时并在引擎侧遗留孤儿 Held 租约，导致后续误报 ERR_ENGINE_BUSY。
            const res = await fetchImpl(`${getBaseUrl()}/api/wemm/focus/acquire`, {
              method: 'POST',
              headers: buildHeaders(reqId),
              body: JSON.stringify({
                request_id: reqId,
                workspace_id: workspaceId,
                wave_idx: 0
              }),
              signal: AbortSignal.timeout(60_000)
            })
            const data = await res.json().catch(() => null)
            if (!res.ok) {
              const holdingWorkspaceId =
                typeof data?.error?.holding_workspace_id === 'string'
                  ? data.error.holding_workspace_id
                  : typeof data?.error?.holdingWorkspaceId === 'string'
                    ? data.error.holdingWorkspaceId
                    : undefined
              return {
                granted: false,
                ...(holdingWorkspaceId ? { holdingWorkspaceId } : {}),
                reason: extractEngineErrorReason(data, `http_${res.status}`)
              }
            }
            const parsed = parseEngineLeasePayload(data)
            if (!parsed) {
              return { granted: false, reason: 'invalid_lease_payload' }
            }
            activeLease = {
              workspaceId,
              jobId,
              leaseId: parsed.leaseId,
              leaseSeq: parsed.leaseSeq,
              expiresAt: Date.now() + Math.max(10, ttlSec) * 1000
            }
            activeArbiterLease?.markReady('ai_engine_wemm')
            return {
              granted: true,
              leaseId: parsed.leaseId,
              leaseSeq: parsed.leaseSeq
            }
          } catch (err) {
            const errName = err instanceof Error ? err.name : ''
            const errMsg = err instanceof Error ? err.message : 'acquire_failed'
            const isTimeoutOrAbort = errName === 'TimeoutError' || errName === 'AbortError'
            // 客户端超时中止时，引擎侧可能恰好完成冷启动并进入 Held 态；
            // 在 enqueueOp 内同步 await 补偿空体 focus/release 清理潜在孤儿租约，
            // 防止后续 acquireLease 超车并被误杀。
            if (isTimeoutOrAbort && !activeLease) {
              try {
                await fetchImpl(`${getBaseUrl()}/api/wemm/focus/release`, {
                  method: 'POST',
                  headers: buildHeaders(`${reqId}-timeout-cleanup`),
                  signal: AbortSignal.timeout(5_000)
                })
              } catch {
                // best-effort cleanup
              }
            }
            return {
              granted: false,
              reason: errMsg
            }
          }
        } finally {
          // 防泄漏：本次新获取的 arbiter 租约若因 !res.ok / !parsed / catch 未建立 activeLease，必须立即归还
          if (acquiredArbiterLeaseThisCall && !activeLease && activeArbiterLease) {
            const toRelease = activeArbiterLease
            activeArbiterLease = null
            void toRelease.release().catch(() => {})
          }
          mutatingLease = false
        }
      }),
    renewLease: async (jobId, ttlSec) => {
      if (mutatingLease || renewInFlight) return true
      const current = activeLease
      if (!current || current.jobId !== jobId) return false
      const sentLeaseId = current.leaseId
      const sentLeaseSeq = current.leaseSeq
      renewInFlight = true
      try {
        if (sentLeaseId && sentLeaseSeq) {
          const reqId = `${jobId}-hb`
          const res = await fetchImpl(`${getBaseUrl()}/api/wemm/focus/heartbeat`, {
            method: 'POST',
            headers: buildHeaders(reqId),
            body: JSON.stringify({
              request_id: reqId,
              lease_id: sentLeaseId,
              lease_seq: sentLeaseSeq
            }),
            signal: AbortSignal.timeout(5_000)
          })
          if (!res.ok) {
            if (
              res.status === 409 &&
              (mutatingLease ||
                (activeLease?.jobId === jobId &&
                  (activeLease.leaseId !== sentLeaseId ||
                    activeLease.leaseSeq?.bootId !== sentLeaseSeq?.bootId ||
                    activeLease.leaseSeq?.seq !== sentLeaseSeq?.seq)))
            ) {
              return true
            }
            return false
          }
        }
        if (
          activeLease &&
          activeLease.jobId === jobId &&
          activeLease.leaseId === sentLeaseId &&
          activeLease.leaseSeq?.bootId === sentLeaseSeq?.bootId &&
          activeLease.leaseSeq?.seq === sentLeaseSeq?.seq
        ) {
          activeLease.expiresAt = Date.now() + Math.max(10, ttlSec) * 1000
          return true
        }
        return false
      } catch {
        return false
      } finally {
        renewInFlight = false
      }
    },
    swapWave: (workspaceId, jobId, toWaveIdx, barrierMs, options) =>
      enqueueOp(async () => {
        mutatingLease = true
        try {
          const current = activeLease
          if (!current || current.jobId !== jobId || !current.leaseId || !current.leaseSeq) {
            return { reclaimed: false, reason: 'stale_lease' }
          }
          const prevLeaseId = current.leaseId
          const reqId = `${jobId}-swap-${toWaveIdx}`
          try {
            const res = await fetchImpl(`${getBaseUrl()}/api/wemm/focus/swap`, {
              method: 'POST',
              headers: buildHeaders(reqId),
              body: JSON.stringify({
                request_id: reqId,
                workspace_id: workspaceId,
                lease_id: current.leaseId,
                lease_seq: current.leaseSeq,
                to_wave_idx: toWaveIdx,
                visual_only: Boolean(options?.visualOnly)
              }),
              signal: AbortSignal.timeout(Math.max(barrierMs + 30_000, 60_000))
            })
            const data = await res.json().catch(() => null)
            if (!res.ok) {
              return {
                reclaimed: false,
                reason: extractEngineErrorReason(data, `http_${res.status}`)
              }
            }
            const parsed = parseEngineLeasePayload(data)
            if (!parsed) {
              return { reclaimed: false, reason: 'invalid_lease_payload' }
            }
            if (activeLease && activeLease.jobId === jobId && activeLease.leaseId === prevLeaseId) {
              activeLease.leaseId = parsed.leaseId
              activeLease.leaseSeq = parsed.leaseSeq
            }
            return {
              reclaimed: true,
              leaseId: parsed.leaseId,
              leaseSeq: parsed.leaseSeq
            }
          } catch (err) {
            return {
              reclaimed: false,
              reason: err instanceof Error ? err.message : 'swap_failed'
            }
          }
        } finally {
          mutatingLease = false
        }
      }),
    releaseLease: jobId =>
      enqueueOp(async () => {
        mutatingLease = true
        try {
          const current = activeLease
          if (!current || current.jobId !== jobId) {
            return
          }
          try {
            await postFocusRelease(8_000, {
              requestId: `${jobId}-release`,
              leaseId: current.leaseId,
              leaseSeq: current.leaseSeq
            })
          } finally {
            if (activeLease && activeLease.jobId === jobId) {
              activeLease = null
            }
            if (activeArbiterLease) {
              const toRelease = activeArbiterLease
              activeArbiterLease = null
              await toRelease.release().catch(() => {})
            }
          }
          void import('../hibernation/module-hibernation-coordinator')
            .then(({ moduleHibernationCoordinator }) => {
              moduleHibernationCoordinator.scheduleIdleHibernation('analysis_suite')
            })
            .catch(() => {
              // isolated test environment
            })
        } finally {
          mutatingLease = false
        }
      }),
    evictAndAwaitReclaim: async (_slot, barrierMs) => {
      const res = await postFocusRelease(barrierMs)
      return res.ok ? { reclaimed: true } : { reclaimed: false, reason: `http_${res.status}` }
    },
    killAndRebuildSlot: async () => {
      await postFocusRelease(8_000)
    },
    stopSlotAndWaitExit: async () => {
      await postFocusRelease(8_000)
    },
    releaseGeneralEngineVram: async () => {
      try {
        await fetchImpl(`${getBaseUrl()}/api/engine/stop`, {
          method: 'POST',
          headers: buildHeaders(`wemm-reclaim-engine-${Date.now()}`),
          signal: AbortSignal.timeout(10_000)
        })
      } catch (err) {
        logger.warn(
          LogCategory.AI_SERVICE,
          `[AvEnhanceRuntime] 释放通用引擎显存 (/api/engine/stop) 失败（已忽略继续重测）: ${
            err instanceof Error ? err.message : String(err)
          }`
        )
      }
    }
  }
}

function createDefaultMainQueueAdapter(): WeMMMainQueueAdapter {
  let paused = false
  return {
    setEnginePaused: async nextPaused => {
      paused = nextPaused
      if (nextPaused) {
        try {
          await getAnalysisQueueLazy().pause()
        } catch (err) {
          logger.warn(
            LogCategory.AI_SERVICE,
            `[AvEnhanceRuntime] 暂停主分析队列失败（已降级继续）: ${
              err instanceof Error ? err.message : String(err)
            }`
          )
        }
      }
    },
    isEnginePaused: () => paused
  }
}

function createDefaultVectorStoreAdapter(): WeMMVectorStoreAdapter {
  return {
    upsertVector: async ({ vectorKey, embedding, encoderId }) => {
      const res = await getOmniClientLazy().upsertVector(vectorKey, embedding, encoderId)
      if (!res) {
        throw new Error(`OmniClient upsertVector returned empty result for ${vectorKey}`)
      }
    },
    deleteVectors: async vectorKeys => {
      if (vectorKeys.length === 0) return { deletedCount: 0 }
      const res = await getOmniClientLazy().deleteVectors(vectorKeys)
      return { deletedCount: res?.deleted ?? vectorKeys.length }
    }
  }
}

function toWorkspaceNumericOrText(workspaceId: string): number | string {
  const num = Number(workspaceId)
  return Number.isInteger(num) && String(num) === workspaceId ? num : workspaceId
}

const FALLBACK_ENGINE_BASE_URL = 'http://127.0.0.1:18765'

function tryGetEngineBaseUrl(): string {
  try {
    return getEngineBridgeLazy().getBaseUrl()
  } catch {
    return FALLBACK_ENGINE_BASE_URL
  }
}

function tryGetEngineAuthToken(): string | undefined {
  try {
    return getEngineBridgeLazy().getEngineAuthHeaders()['X-Firefly-Engine-Token']
  } catch {
    return undefined
  }
}

async function defaultSliceAudioWindowToTempWav(params: {
  mediaPath: string
  startSec: number
  endSec: number
  signal?: AbortSignal
}): Promise<string | null> {
  const { mediaPath, startSec, endSec, signal } = params
  if (signal?.aborted) return null
  const durationSec = Math.max(0.1, endSec - startSec)

  let ffmpegPath: string | null = null
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { ffmpegService } = require('../system/ffmpeg-service') as {
      ffmpegService: { getFfmpegPath: () => string | null }
    }
    ffmpegPath = ffmpegService.getFfmpegPath()
  } catch {
    return null
  }
  if (!ffmpegPath) return null

  const tmpWav = path.join(
    os.tmpdir(),
    `ff_wemm_asr_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.wav`
  )
  const args = [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-ss',
    startSec.toFixed(3),
    '-t',
    durationSec.toFixed(3),
    '-i',
    mediaPath,
    '-vn',
    '-ar',
    '16000',
    '-ac',
    '1',
    '-c:a',
    'pcm_s16le',
    '-y',
    tmpWav
  ]

  return new Promise<string | null>(resolve => {
    const cwd = ResourceLocator.resolveSafeMediaCwd(ffmpegPath!, [mediaPath, tmpWav])
    const child = execFile(
      ffmpegPath!,
      args,
      { windowsHide: true, cwd, timeout: 60_000 },
      error => {
        if (error || signal?.aborted) {
          void fs.promises.unlink(tmpWav).catch(() => {})
          resolve(null)
          return
        }
        resolve(tmpWav)
      }
    )
    if (signal) {
      const onAbort = () => {
        try {
          child.kill()
        } catch {}
      }
      signal.addEventListener('abort', onAbort, { once: true })
      child.once('exit', () => signal.removeEventListener('abort', onAbort))
    }
  })
}

async function repairCorruptVideoWindowWithFfmpeg(params: {
  mediaPath: string
  startSec: number
  endSec: number
  signal?: AbortSignal
}): Promise<{
  repairedPath: string
  allowedRoot: string
  cleanup: () => Promise<void>
} | null> {
  const { mediaPath, startSec, endSec, signal } = params
  if (signal?.aborted) return null
  if (
    !Number.isFinite(startSec) ||
    !Number.isFinite(endSec) ||
    startSec < 0 ||
    endSec <= startSec
  ) {
    return null
  }

  let ffmpegPath: string | null = null
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { ffmpegService } = require('../system/ffmpeg-service') as {
      ffmpegService: { getFfmpegPath: () => string | null }
    }
    ffmpegPath = ffmpegService.getFfmpegPath()
  } catch {
    return null
  }
  if (!ffmpegPath) return null

  const durationSec = Math.max(0.1, endSec - startSec)
  const preSeek = Math.max(0, startSec - 5)
  const postSeek = startSec - preSeek
  const tmpMp4 = path.join(
    os.tmpdir(),
    `ff_wemm_repair_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.mp4`
  )
  const args: string[] = [
    '-y',
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-fflags',
    '+discardcorrupt',
    '-err_detect',
    'ignore_err'
  ]
  if (preSeek > 0) {
    args.push('-ss', preSeek.toFixed(3))
  }
  args.push(
    '-i',
    mediaPath,
    '-ss',
    postSeek.toFixed(3),
    '-t',
    durationSec.toFixed(3),
    '-map',
    '0:v:0',
    '-map',
    '0:a?',
    '-vf',
    "scale='if(gte(iw,ih),max(2,trunc(min(960,iw)/2)*2),-2)':'if(gte(iw,ih),-2,max(2,trunc(min(960,iw)/2)*2))'",
    '-fps_mode',
    'cfr',
    '-r',
    '10',
    '-pix_fmt',
    'yuv420p',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-c:a',
    'aac',
    '-movflags',
    '+faststart',
    '-avoid_negative_ts',
    'make_zero',
    tmpMp4
  )

  const ok = await new Promise<boolean>(resolve => {
    try {
      const cwd = ResourceLocator.resolveSafeMediaCwd(ffmpegPath!, [mediaPath, tmpMp4])
      const child = execFile(
        ffmpegPath!,
        args,
        { windowsHide: true, cwd, timeout: 120_000 },
        error => {
          if (error || signal?.aborted) {
            resolve(false)
            return
          }
          resolve(true)
        }
      )
      if (signal) {
        const onAbort = () => {
          try {
            child.kill()
          } catch {}
        }
        signal.addEventListener('abort', onAbort, { once: true })
        child.once('exit', () => signal.removeEventListener('abort', onAbort))
        if (signal.aborted) onAbort()
      }
    } catch {
      resolve(false)
    }
  })

  if (!ok) {
    await fs.promises.unlink(tmpMp4).catch(() => {})
    return null
  }
  try {
    const stat = await fs.promises.stat(tmpMp4)
    if (!stat.isFile() || stat.size <= 0) {
      await fs.promises.unlink(tmpMp4).catch(() => {})
      return null
    }
  } catch {
    await fs.promises.unlink(tmpMp4).catch(() => {})
    return null
  }

  return {
    repairedPath: tmpMp4,
    allowedRoot: tmpMp4,
    cleanup: async () => {
      await fs.promises.unlink(tmpMp4).catch(() => {})
    }
  }
}

export function createAvEnhanceIpcRuntime(
  db: Database,
  deps: AvEnhanceRuntimeBootstrapDeps = {}
): AvEnhanceIpcRuntime {
  const getBaseUrl = deps.getBaseUrl ?? tryGetEngineBaseUrl
  const getAuthToken = deps.getAuthToken ?? tryGetEngineAuthToken
  const rawFetch = deps.fetchImpl ?? globalThis.fetch
  const dynamicFetch = deps.fetchImpl
    ? deps.fetchImpl
    : createDynamicOriginFetch(getBaseUrl, rawFetch)

  const policyProvider = deps.policyProvider ?? activePolicyProvider
  const dao = new VideoAvEnhancementDao(db, {
    resolveBoundAccountId:
      deps.resolveBoundAccountId ?? (() => policyProvider.resolveCurrentAccountId()),
    getQuotaPolicy: () => policyProvider.getQuotaPolicy()
  })

  const serviceLifecycle = deps.serviceLifecycle ?? createDefaultServiceLifecycle()
  const isWeMMWarmResident =
    deps.isWeMMWarmResident ??
    (() => {
      try {
        const status = serviceLifecycle.getStatus()
        return status === 'ready' || status === 'processing'
      } catch {
        return false
      }
    })

  const engineClient = new WeMMEngineClient({
    baseUrl: getBaseUrl(),
    getAuthToken,
    fetchImpl: dynamicFetch,
    serviceLifecycle
  })

  const vramArbiter =
    deps.vramArbiter ?? createDefaultVramArbiter(getBaseUrl, getAuthToken, dynamicFetch)
  const mainQueue = deps.mainQueue ?? createDefaultMainQueueAdapter()
  const vectorStore = deps.vectorStore ?? createDefaultVectorStoreAdapter()

  const resolveUserLocale = (): string => {
    try {
      const injected = deps.getUserLocale?.()
      if (typeof injected === 'string' && injected.trim().length > 0) {
        return injected.trim()
      }
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { ConfigOrchestrator } = require('../../config/config-orchestrator') as {
        ConfigOrchestrator: {
          getInstance: () => { getValue: <T>(key: string) => T | undefined }
        }
      }
      const configured = ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE')
      if (typeof configured === 'string' && configured.trim().length > 0) {
        return configured.trim()
      }
    } catch {
      // 配置服务尚未就绪或测试环境未初始化时回退默认中文
    }
    return 'zh-CN'
  }

  const resolveMediaFile = async (workspaceId: string, fileFingerprint: string) => {
    try {
      const wsParam = toWorkspaceNumericOrText(workspaceId)
      const row = db
        .prepare(
          `SELECT wf.path AS mediaPath, w.path AS rootPath
           FROM workspace_files wf
           JOIN workspaces w ON w.workspace_id = wf.workspace_id
           WHERE wf.workspace_id = ? AND wf.file_fingerprint = ?
           LIMIT 1`
        )
        .get(wsParam, fileFingerprint) as { mediaPath: string; rootPath: string } | undefined
      if (!row || !row.mediaPath || !row.rootPath) {
        return null
      }
      return {
        mediaPath: row.mediaPath,
        allowedRoots: [row.rootPath],
        // 统一采用用户当前应用语言，绝不沿用视频文件原生语言 (files.language)
        locale: resolveUserLocale()
      }
    } catch (err) {
      logger.warn(
        LogCategory.AI_SERVICE,
        `[AvEnhanceRuntime] resolveMediaFile 查询失败 (workspace=${workspaceId}): ${
          err instanceof Error ? err.message : String(err)
        }`
      )
      return null
    }
  }

  const filterItemsByDirectoryPrefix = (
    workspaceId: string,
    items: AvEnhanceItem[],
    directoryPrefix: string
  ): AvEnhanceItem[] => {
    const trimmedPrefix = directoryPrefix.trim()
    if (!trimmedPrefix || items.length === 0) return items
    try {
      const wsParam = toWorkspaceNumericOrText(workspaceId)
      const stmt = db.prepare(
        'SELECT path FROM workspace_files WHERE workspace_id = ? AND file_fingerprint = ?'
      )
      return items.filter(item => {
        const rows = stmt.all(wsParam, item.fileFingerprint) as Array<{ path?: string }>
        return rows.some(
          row =>
            Boolean(row?.path) &&
            (isPathEqual(row.path!, trimmedPrefix) || isSubPath(trimmedPrefix, row.path!))
        )
      })
    } catch {
      return items
    }
  }

  const sliceAudioWindow = deps.sliceAudioWindow ?? defaultSliceAudioWindowToTempWav
  const transcribeAudioFile =
    deps.transcribeAudioFile ??
    (async (audioPath: string, options?: { signal?: AbortSignal }) => {
      const { VoiceSeamDispatcher } = (await import('./voice-seam-dispatcher')) as {
        VoiceSeamDispatcher: {
          getInstance: () => {
            transcribe: (
              audio: string,
              opts?: { signal?: AbortSignal }
            ) => Promise<{
              text?: string
              language?: string
              hasPreciseTimestamps?: boolean
              decodeFailed?: boolean
              segments?: Array<{ startMs: number; endMs: number; text: string }>
            } | null>
          }
        }
      }
      return VoiceSeamDispatcher.getInstance().transcribe(audioPath, options)
    })

  const resolveSpeechTranscript: NonNullable<
    WeMMWaveOrchestratorOptions['resolveSpeechTranscript']
  > =
    deps.resolveSpeechTranscript ??
    (async ({ workspaceId, fileFingerprint, mediaPath, startSec, endSec, signal }) => {
      // 查询该视频总时长，判断本次是否为整片单窗（仅整片单窗允许在切片转写失败时回退复用 file_contents.asr，
      // 多窗切片场景严禁把整条视频的 ASR 重复贴进每个 1 分钟窗口）
      let videoDurationSec = 0
      try {
        const durRow = db
          .prepare(
            `SELECT video_duration_sec FROM video_av_enhancements
             WHERE workspace_id = ? AND file_fingerprint = ? AND seg_index = 0
             LIMIT 1`
          )
          .get(String(workspaceId), fileFingerprint) as { video_duration_sec?: number } | undefined
        if (
          typeof durRow?.video_duration_sec === 'number' &&
          Number.isFinite(durRow.video_duration_sec)
        ) {
          videoDurationSec = durRow.video_duration_sec
        }
      } catch {
        // 忽略查询异常
      }

      const isFullVideoWindow =
        startSec <= 0.5 && (videoDurationSec <= 0 || endSec >= videoDurationSec - 1.0)

      const fallbackCachedFullAsr = (): string | null => {
        if (!isFullVideoWindow) return null
        try {
          const row = db
            .prepare('SELECT asr FROM file_contents WHERE file_fingerprint = ? LIMIT 1')
            .get(fileFingerprint) as { asr?: Buffer | string | null } | undefined
          if (row?.asr) {
            const text = decompressText(row.asr as Buffer | string).trim()
            if (text.length > 0) {
              return text
            }
          }
        } catch {
          // 忽略表不存在或解压异常
        }
        return null
      }

      if (signal?.aborted) {
        return null
      }

      // 1. 按当前时间窗 [startSec, endSec] 切出 16kHz 单声道 WAV，交由 CPU SenseVoice (0 显存占用) 转写，
      //    获取 Silero VAD 逐句精确时间戳 cues 以驱动实时字幕。
      let tempWavPath: string | null = null
      try {
        tempWavPath = await sliceAudioWindow({
          mediaPath,
          startSec,
          endSec,
          signal
        })
        if (signal?.aborted) {
          return null
        }

        // 若 FFmpeg 不可用：仅整片单窗允许回退直接转写原文件；切片窗口宁可返回 null 也不贴错段对白
        const targetAudioPath = tempWavPath ?? (isFullVideoWindow ? mediaPath : null)
        if (!targetAudioPath) {
          return fallbackCachedFullAsr()
        }

        const result = await transcribeAudioFile(targetAudioPath, { signal })
        if (signal?.aborted) {
          return null
        }
        const text = typeof result?.text === 'string' ? result.text.trim() : ''
        const detectedLanguage =
          typeof result?.language === 'string' && result.language.trim().length > 0
            ? result.language.trim().toLowerCase()
            : undefined
        const offsetSec = tempWavPath ? startSec : 0
        const hasPreciseCues =
          Array.isArray(result?.segments) &&
          (result.hasPreciseTimestamps === true ||
            (result.hasPreciseTimestamps !== false && result.segments.length > 1))
        const cues = hasPreciseCues
          ? result!
              .segments!.map(seg => {
                const cueText = typeof seg?.text === 'string' ? seg.text.trim() : ''
                if (!cueText || !Number.isFinite(seg?.startMs) || !Number.isFinite(seg?.endMs)) {
                  return null
                }
                const cueStart =
                  Math.round((offsetSec + Math.max(0, seg.startMs) / 1000) * 100) / 100
                const cueEnd =
                  Math.round((offsetSec + Math.max(seg.startMs, seg.endMs) / 1000) * 100) / 100
                return {
                  startSec: cueStart,
                  endSec: Math.max(cueStart, cueEnd),
                  text: cueText,
                  ...(detectedLanguage ? { sourceLanguage: detectedLanguage } : {})
                }
              })
              .filter(
                (
                  item
                ): item is {
                  startSec: number
                  endSec: number
                  text: string
                  sourceLanguage?: string
                } => item !== null
              )
          : []

        if (cues.length > 0) {
          return {
            text: text || cues.map(c => c.text).join(' '),
            ...(detectedLanguage ? { language: detectedLanguage } : {}),
            cues
          }
        }
        if (text.length > 0) {
          return text
        }
        // CPU SenseVoice + Silero VAD 正常完成（非 decodeFailed）且确认无对话时，直接返回显式空结构 { text: '', cues: [] }，
        // 以便编排器与 ASR 失败/跳过/解码失败返回的 null 区分并清空 WeMM-Video 幻觉 speechText，同时避免旧缓存覆盖真静音判定。
        if (result !== null && result !== undefined && result.decodeFailed !== true) {
          return { text: '', cues: [] }
        }
        return fallbackCachedFullAsr()
      } catch (err) {
        if (signal?.aborted) {
          return null
        }
        logger.debug(
          LogCategory.AI_SERVICE,
          `[AvEnhanceRuntime] CPU SenseVoice 窗口转写降级跳过 (${fileFingerprint}, ${startSec}-${endSec}s): ${
            err instanceof Error ? err.message : String(err)
          }`
        )
        return fallbackCachedFullAsr()
      } finally {
        if (tempWavPath) {
          void fs.promises.unlink(tempWavPath).catch(() => {})
        }
      }
    })

  const orchestrator = new WeMMWaveOrchestrator({
    dao,
    engineClient,
    vramArbiter,
    mainQueue,
    vectorStore,
    resolveMediaFile,
    resolveSpeechTranscript,
    repairCorruptVideoWindow: repairCorruptVideoWindowWithFfmpeg,
    isGloballyUserPaused: () => Boolean((idleBackfillCoordinator as any)?.isGloballyUserPaused?.()),
    callbacks: {
      onConfigChanged: (workspaceId, config) => {
        if (deps.onConfigChanged) {
          deps.onConfigChanged(workspaceId, config)
        } else {
          broadcastAvEnhanceConfigChanged({ workspaceId, config })
        }
      },
      onVramRecovered: (workspaceId, config) => {
        if (deps.onVramRecovered) {
          deps.onVramRecovered(workspaceId, config)
        } else {
          broadcastAvEnhanceVramRecovered({ workspaceId, config })
        }
      },
      onWaveStateChanged: (active, workspaceId) => {
        const numericWsId = Number(workspaceId)
        idleBackfillCoordinator.onWeMMWaveStateChanged(
          active,
          Number.isFinite(numericWsId) ? numericWsId : undefined
        )
      },
      onStage3Checkpoint: payload => {
        broadcastAvEnhanceStage3Updated({
          workspaceId: payload.workspaceId,
          fileFingerprint: payload.fileFingerprint,
          status: 'stage3_checkpoint'
        })
      },
      onStage3EgressCompleted: async payload => {
        if (deps.onStage3EgressCompleted) {
          await deps.onStage3EgressCompleted(payload)
          return
        }
        persistStage3ControlledEgress({
          db,
          workspaceId: payload.workspaceId,
          fileFingerprint: payload.fileFingerprint,
          segIndex: payload.segIndex,
          egress: payload.egress
        })
        try {
          const decisionRuntime = getDecisionRuntimeSingleton()
          if (decisionRuntime.isReady()) {
            const seenTagCodes = new Set<string>()
            const candidateTags: VideoDecisionCandidateTag[] = []
            for (const tag of payload.egress.tags ?? []) {
              const rawTagCode = (tag as { tagCode?: string }).tagCode
              if (typeof rawTagCode !== 'string' || !rawTagCode.trim()) continue
              const normalized = rawTagCode.trim().toLowerCase()
              if (seenTagCodes.has(normalized)) continue
              seenTagCodes.add(normalized)
              const desc =
                (tag as { tagValue?: string; tagName?: string }).tagValue ||
                (tag as { tagName?: string }).tagName ||
                normalized
              candidateTags.push({
                tagCode: normalized,
                description: desc,
                viaParentCode: (tag as { viaParentCode?: string | null }).viaParentCode ?? null
              })
            }
            if (candidateTags.length > 0) {
              const startedAt = Date.now()
              const tagRes = await tagVideoTextSegmentsWithDecision({
                db,
                fileFingerprint: payload.fileFingerprint,
                workspaceId: payload.workspaceId,
                port: decisionRuntime.cachingPort,
                candidateTags
              })
              logger.info(
                LogCategory.AI_SERVICE,
                `[DecisionVideoTagger] fp=${payload.fileFingerprint} segmentSource=${tagRes.segmentSource} segmentsProcessed=${tagRes.segmentsProcessed} tagsWritten=${tagRes.tagsWritten} latencyMs=${Date.now() - startedAt}`
              )
            }
          }
        } catch (decisionErr) {
          logger.warn(
            LogCategory.AI_SERVICE,
            `[DecisionVideoTagger] 视频切片决策打标降级跳过 (fp=${payload.fileFingerprint}): ${
              decisionErr instanceof Error ? decisionErr.message : String(decisionErr)
            }`
          )
        }
        broadcastAvEnhanceStage3Updated({
          workspaceId: payload.workspaceId,
          fileFingerprint: payload.fileFingerprint,
          status: 'stage3_done'
        })
      }
    }
  })

  const entitlementActor = new AvEnhanceEntitlementActor({
    dao,
    orchestrator,
    policyProvider,
    onConfigBroadcast: async workspaceId => {
      try {
        const { config } = await orchestrator.resolveConfigForWorkspace(workspaceId)
        if (deps.onConfigChanged) {
          deps.onConfigChanged(workspaceId, config)
        } else {
          broadcastAvEnhanceConfigChanged({ workspaceId, config })
        }
      } catch {
        // 引擎离线或尚未探测时忽略广播异常
      }
    }
  })

  return {
    db,
    dao,
    orchestrator,
    engineClient,
    isWeMMWarmResident,
    policyProvider,
    entitlementActor,
    ensureEntitlementSynced: (workspaceId?: string) => {
      void entitlementActor.enqueueConvergence({
        reason: 'ipc_lazy_align',
        workspaceIds: workspaceId ? [workspaceId] : undefined
      })
    },
    filterItemsByDirectoryPrefix
  }
}

let initializedDb: Database | null = null
let activeSubscriptionCleanups: Array<() => void> = []
let activeEntitlementActor: AvEnhanceEntitlementActor | null = null

/**
 * 释放运行时权益与配置订阅并排空单批收敛任务
 */
export async function disposeAvEnhanceRuntimeSubscriptions(): Promise<void> {
  for (const cleanup of activeSubscriptionCleanups) {
    try {
      cleanup()
    } catch {
      // ignore
    }
  }
  activeSubscriptionCleanups = []
  if (activeEntitlementActor) {
    const actor = activeEntitlementActor
    activeEntitlementActor = null
    await actor.dispose()
  }
}

/**
 * 幂等初始化主进程 AvEnhance IPC 运行时。
 * 若传入或全局 `databaseService.db` 尚未就绪则返回 `null`（绝不抛异常阻断启动）。
 */
export function initializeAvEnhanceRuntime(db?: Database | null): AvEnhanceIpcRuntime | null {
  const targetDb = db ?? getDatabaseLazy()
  if (!targetDb) {
    return null
  }
  const existing = getAvEnhanceIpcRuntime()
  if (existing && initializedDb === targetDb) {
    return existing
  }
  void disposeAvEnhanceRuntimeSubscriptions()
  const runtime = createAvEnhanceIpcRuntime(targetDb)
  try {
    const recovered = runtime.dao.rollbackAvEnhancementProcessing()
    if (recovered.rolledBackStage2 > 0 || recovered.rolledBackStage3 > 0) {
      logger.warn(
        LogCategory.AI_SERVICE,
        `[AvEnhanceRuntime] 启动自愈已回滚遗留 processing 任务 (stage2=${recovered.rolledBackStage2}, stage3=${recovered.rolledBackStage3})`
      )
    }
  } catch (err) {
    logger.warn(
      LogCategory.AI_SERVICE,
      `[AvEnhanceRuntime] 启动回滚遗留 processing 任务失败: ${
        err instanceof Error ? err.message : String(err)
      }`
    )
  }
  setAvEnhanceIpcRuntime(runtime)
  initializedDb = targetDb
  activeEntitlementActor = runtime.entitlementActor ?? null

  // 订阅 user_tier_changed 与 TIER_CONSTANTS 变更，驱动单 Actor 自动收敛
  const unsubContext = subscribeRuntimeContextChange(reason => {
    if (reason === 'user_tier_changed' && runtime.entitlementActor) {
      void runtime.entitlementActor.enqueueConvergence({ reason })
    }
  })
  activeSubscriptionCleanups.push(unsubContext)

  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { ConfigOrchestrator } = require('../../config/config-orchestrator') as {
      ConfigOrchestrator: {
        getInstance: () => {
          onConfigChange?: (cb: (changes: Record<string, unknown>) => void) => () => void
        }
      }
    }
    const orchestratorCfg = ConfigOrchestrator.getInstance()
    if (typeof orchestratorCfg.onConfigChange === 'function') {
      const unsubConfig = orchestratorCfg.onConfigChange(changes => {
        if ('TIER_CONSTANTS' in changes && runtime.entitlementActor) {
          void runtime.entitlementActor.enqueueConvergence({ reason: 'tier_constants_changed' })
        }
      })
      activeSubscriptionCleanups.push(unsubConfig)
    }
  } catch {
    // isolated unit test environment
  }

  // 接入统一空闲级联调度器 P4（WeMM 影音深度增强空闲自动触发 + 显存互斥）
  // @pitfall: video-av-enhancement-dao 的 ZERO_TRUST_CLAIM_BASE_WHERE 含 AND c.user_paused = 0；冷启动/DB 重绑必须在注册 P4 门禁前归一化历史 user_paused=1，否则纯空闲流 P4 永久跳过；失败时置 weMMNormalizationReady=false 阻断全部 P4 自动入口。
  weMMNormalizationReady = false
  try {
    targetDb.prepare('UPDATE workspace_av_control SET user_paused = 0 WHERE user_paused = 1').run()
    weMMNormalizationReady = true
  } catch (err) {
    logger.warn(
      LogCategory.AI_SERVICE,
      '[AvEnhanceRuntime] 历史 user_paused 归一化失败，已阻断 P4 自动入口:',
      err
    )
  }
  const WEMM_AUTO_IDLE_NO_PROGRESS_COOLDOWN_MS = 5 * 60 * 1000
  const lastAutoIdleAttemptByWs = new Map<string, { attemptedAt: number; pendingKey: string }>()
  idleBackfillCoordinator.updateDeps({
    isWeMMWaveActive: () => runtime.orchestrator.isWaveActive(),
    pauseWeMMActiveWave: () => runtime.orchestrator.cancelActiveJob('global_user_paused'),
    tryStartWeMMAutoIdle: async (workspaceId: number) => {
      const wsKey = String(workspaceId)
      if (!weMMNormalizationReady || runtime.orchestrator.isWaveActive()) return false
      const ctrl = runtime.dao.getWorkspaceControl(wsKey)
      if (ctrl?.user_paused === 1) return false

      const pendingItems = runtime.dao.listPendingVideos(wsKey, { maxDurationSec: 600 })
      const stage2Pending = pendingItems.filter(it => it.stage2Status === 'pending')
      const stage3Pending = pendingItems.filter(
        it => it.stage2Status === 'done' && it.stage3Status === 'pending'
      )
      if (stage2Pending.length === 0 && stage3Pending.length === 0) {
        return false
      }

      // 若仅剩 Stage 3 待补项，先核验当前配置是否允许 Stage 3 换入，避免无效空转
      if (stage2Pending.length === 0 && stage3Pending.length > 0) {
        try {
          const { config } = await runtime.orchestrator.resolveConfigForWorkspace(wsKey)
          if (
            config.executionMode !== 'wave_batched_swap' ||
            !config.stage3.enabled ||
            config.stage3.qualityPreset === 'disabled'
          ) {
            return false
          }
        } catch {
          return false
        }
      }

      const pendingKey = `${stage2Pending.length}:${stage3Pending.length}`
      const nowTs = Date.now()
      const prevAttempt = lastAutoIdleAttemptByWs.get(wsKey)
      if (
        prevAttempt &&
        prevAttempt.pendingKey === pendingKey &&
        nowTs - prevAttempt.attemptedAt < WEMM_AUTO_IDLE_NO_PROGRESS_COOLDOWN_MS
      ) {
        return false
      }
      lastAutoIdleAttemptByWs.set(wsKey, { attemptedAt: nowTs, pendingKey })

      try {
        const res = await runtime.orchestrator.startWorkspaceWave(wsKey)
        if (res.ok) {
          logger.info(
            LogCategory.ANALYSIS_QUEUE,
            `[IdleBackfill] 工作区 ${workspaceId} 已自动触发 WeMM 影音深度增强波次 (P4, stage2=${stage2Pending.length}, stage3=${stage3Pending.length})`
          )
          return true
        }
      } catch (err) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[IdleBackfill] 工作区 ${workspaceId} 自动触发 WeMM 波次异常，已跳过本轮:`,
          err
        )
      }
      return false
    }
  })
  activeSubscriptionCleanups.push(() => {
    lastAutoIdleAttemptByWs.clear()
    weMMNormalizationReady = false
    idleBackfillCoordinator.updateDeps({
      isWeMMWaveActive: undefined,
      pauseWeMMActiveWave: undefined,
      tryStartWeMMAutoIdle: undefined
    })
  })

  logger.info(LogCategory.AI_SERVICE, '[AvEnhanceRuntime] 已完成 WeMM 影音深度增强主进程运行时装配')
  return runtime
}

export function resetAvEnhanceRuntimeForTest(): void {
  void disposeAvEnhanceRuntimeSubscriptions()
  weMMNormalizationReady = false
  initializedDb = null
  setAvEnhanceIpcRuntime(null)
  activePolicyProvider = createDefaultWeMMPolicyProvider()
}

// ============================================================================
// T9: <500ms Pre-VLM / Pre-ASR 前置门禁（仅 priority === 0 触发 + 乐观锁回写）
// ============================================================================

export const AV_PRE_GATE_TIMEOUT_MS = 500 as const
export const AV_PRE_GATE_MIN_SKIP_CONFIDENCE = 0.85 as const

export interface EvaluateAvPreGateInput {
  dao: VideoAvEnhancementDao
  workspaceId: string | number
  fileFingerprint: string
  fileName: string
  /** 任务优先级：仅 `priority === 0` 允许触发前置门禁，`priority > 0`（用户点击/高优）必须零阻断放行 */
  priority: number
  expectedVersion: number
  /** `active_job_id IS ?` 绑定值（缺省或 null 均严格转为 SQL null，绝不传 undefined） */
  expectedActiveJobId?: string | null
  mode: 'vlm' | 'asr'
  summarySnippet?: string
  port?: DecisionRuntimePort
  isReady?: () => boolean
  timeoutMs?: number
  minSkipConfidence?: number
  signal?: AbortSignal
}

export type EvaluateAvPreGateOutcome =
  | { action: 'skipped'; version: number; confidence: number }
  | { action: 'stale_aborted'; stale: true; code: 'ERR_STALE_VERSION' }
  | {
      action: 'conservative_pass'
      reason:
        | 'user_priority_bypass'
        | 'not_ready'
        | 'aborted'
        | 'tier3_fallback'
        | 'not_auto_high_conf'
        | 'timeout_or_error'
    }

/**
 * T9: <500ms Pre-VLM / Pre-ASR 前置门禁：
 * - 仅在 `priority === 0` 时经 `UniversalDecisionRouter` 执行轻量 `Noul` 判定；
 * - 仅当返回 `route === 'auto'` 且 `noulProbability >= minSkipConfidence` 时调用
 *   `dao.skipSegmentZeroWithOptimisticLock`（仅改 `seg_index = 0`，绝不触碰 `seg_index = 1`）；
 * - 任何降级 / 超时 / `review` / 截断一律返回 `conservative_pass`（保守放行，零漏检）。
 */
export async function evaluateAvPreGateWithDecision(
  input: EvaluateAvPreGateInput
): Promise<EvaluateAvPreGateOutcome> {
  if (input.priority > 0) {
    return { action: 'conservative_pass', reason: 'user_priority_bypass' }
  }
  if (input.signal?.aborted) {
    return { action: 'conservative_pass', reason: 'aborted' }
  }

  let port: DecisionRuntimePort | undefined = input.port
  let ready = input.isReady ? input.isReady() : port !== undefined
  if (!port) {
    try {
      const singleton = getDecisionRuntimeSingleton()
      ready = input.isReady ? input.isReady() : singleton.isReady()
      port = singleton.cachingPort
    } catch {
      return { action: 'conservative_pass', reason: 'not_ready' }
    }
  }
  if (!ready || !port) {
    return { action: 'conservative_pass', reason: 'not_ready' }
  }

  const effectiveTimeoutMs = Math.max(
    1,
    Math.min(AV_PRE_GATE_TIMEOUT_MS, input.timeoutMs ?? AV_PRE_GATE_TIMEOUT_MS)
  )
  const minSkipConfidence = input.minSkipConfidence ?? AV_PRE_GATE_MIN_SKIP_CONFIDENCE
  const controller = new AbortController()
  const onCallerAbort = () => controller.abort(input.signal?.reason ?? 'aborted')
  input.signal?.addEventListener('abort', onCallerAbort, { once: true })

  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort('av_pre_gate_timeout')
        reject(new Error(`av_pre_gate_timeout_${effectiveTimeoutMs}ms`))
      }, effectiveTimeoutMs)
      timer.unref?.()
    })

    const numericFileId = 1
    const qId = `av_pregate_${input.mode}_${input.fileFingerprint}`
    const dotIdx = input.fileName.lastIndexOf('.')
    const ext =
      dotIdx > 0 && dotIdx < input.fileName.length - 1
        ? input.fileName.slice(dotIdx + 1).toLowerCase()
        : 'mp4'

    const fileCard: CanonicalFileCard = {
      fileId: numericFileId,
      fileFingerprint: input.fileFingerprint,
      rawName: input.fileName,
      ext,
      fileGroup: 'video',
      fileCategory: 'video',
      parentDir: '/',
      tags: [],
      ancestorTagNames: [],
      tagCodes: [],
      codePaths: [],
      canonicalTextHash: '__NULL__',
      canonicalTextHashIsNull: true,
      summarySnippet: input.summarySnippet,
      isV15CardReady: false
    }
    const question: DecisionQuestion = {
      id: qId,
      type: 'noul',
      instructions: renderAvPreGateInstruction(input.fileName, input.mode),
      targetText: input.mode === 'asr' ? 'silent_or_no_speech_video' : 'metadata_only_video'
    }
    const task: UniversalDecisionTask = {
      taskId: qId,
      fileId: numericFileId,
      scenario: 'taxonomy_classification',
      fileCard,
      questions: [question]
    }

    const router = new UniversalDecisionRouter({ port })
    const routedItems = await Promise.race([
      router.evaluateBatch('taxonomy_classification', [task], { signal: controller.signal }),
      timeoutPromise
    ])

    if (controller.signal.aborted) {
      return { action: 'conservative_pass', reason: 'timeout_or_error' }
    }
    const itemResult = routedItems[0]
    if (!itemResult || itemResult.tier === 'tier3_deterministic_fallback') {
      return { action: 'conservative_pass', reason: 'tier3_fallback' }
    }

    const guarded = itemResult.guardedAnswers[qId]
    const prob = guarded && Number.isFinite(guarded.baseProbability) ? guarded.baseProbability : 0

    if (!guarded || guarded.route !== 'auto' || prob < minSkipConfidence) {
      return { action: 'conservative_pass', reason: 'not_auto_high_conf' }
    }

    const skipRes = input.dao.skipSegmentZeroWithOptimisticLock(
      input.workspaceId,
      input.fileFingerprint,
      input.expectedVersion,
      input.expectedActiveJobId ?? null
    )
    if (!skipRes.ok) {
      return { action: 'stale_aborted', stale: true, code: skipRes.code }
    }
    return { action: 'skipped', version: skipRes.version, confidence: prob }
  } catch {
    return { action: 'conservative_pass', reason: 'timeout_or_error' }
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
    input.signal?.removeEventListener('abort', onCallerAbort)
  }
}
