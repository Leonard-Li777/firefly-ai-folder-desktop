/**
 * 统一空闲后台补全级联调度器 (IdleBackfillCoordinator)
 *
 * 对应规格书：`docs/specs/unified-idle-backfill-cascade-scheduler-spec.md` (v1.5 FINAL LOCKED)
 *
 * 职责：
 * - 在主分析队列进入空闲态（queue_drained / main_queue_idle / renderer_thumb_drained / 暂停恢复）后，
 *   经 2500ms 防抖按 A/C 单来源轮换（≤ 30）→ B（长视频单切片）→ D3（WeMM 影音增强）顺序级联推进。
 * - 通过会话级复合键冷却表 (`workspaceId:fileId:sortedReasons`) + 独立固定窗口失效计数表
 *   `invalidationCapMap`（3 次上限，锚定 `firstInvalidatedAt + 30min`）+ 能力/源文件指纹懒失效，
 *   兼顾防死循环与能力升级自动重评。
 * - 严格维护三类正交否决门禁：`isUserPaused()`、`isSystemQuotaPaused()`、`isWeMMWaveActive()`，
 *   以及 `evalEpoch` 单飞防 TOCTOU 与 A↔B 双向 CPU 互斥。
 */

import { logger, LogCategory } from '@firefly/shared'
import type { RecoverableFileItem } from './workspace-recovery-queue-service'
import { enqueueRecovery } from './workspace-recovery-queue-service'
import { rendererThumbnailBackfillService } from '../filesystem/renderer-thumbnail-backfill-service'
import { getEditionPolicy } from '../../../shared/edition'
import {
  isVisualMediaExtensionOrPath,
  visualTaggerCoordinator
} from '../analysis-queue-service/visual-tagger-coordinator'
import { liveQueueYieldAdapter } from '../resource-arbiter'

export type IdleBackfillTriggerReason =
  | 'queue_drained'
  | 'main_queue_idle'
  | 'renderer_thumb_drained'
  | 'workspace_switched'
  | 'startup_idle'
  /** 历史兼容/诊断保留字段；DEC-9 已移除暂停绕过唤醒入口 */
  | 'main_queue_paused'
  | 'video_backfill_drained'
  | 'wemm_wave_finalized'
  | 'manual_recovery'
  | 'subtitle_p0_ended'
  | 'subtitle_slice_yielded'

export interface IdlePowerMonitorState {
  onBattery: boolean
  suspended: boolean
}

export interface IdlePowerMonitorAdapter {
  getState: () => IdlePowerMonitorState
}

export type IdleBackfillPhase =
  | 'inactive'
  | 'debouncing'
  | 'p1_renderer_thumbnail'
  | 'p2_env_recovery'
  | 'p3_video_backfill'
  | 'p4_wemm_enhance'

export interface CooldownEntry {
  attemptedAt: number
  capabilityFingerprint?: string
  sourceFileFingerprint?: string | null
}

export interface InvalidationCapEntry {
  count: number
  /** 固定 30 分钟窗口到期时间戳（锚定首次懒失效时刻 `firstInvalidatedAt + ttl`，不滑动续期） */
  expiresAt: number
  /** 冗余记录源文件指纹：即使 cooldownMap 条目先过期/删除，源文件替换仍能清零旧版本 cap */
  sourceFileFingerprint?: string | null
  capLogged?: boolean
}

export interface RuntimeResourceProfile {
  /** 运行时 DirectML 是否已降级禁用（与 ort_runtime.rs HardwareAllowlist -> EpKind::Cpu 同源） */
  directmlDisabled: boolean
  /** B 类长视频回填是否允许启动（B ⊥ D3 无条件保守互斥，不受 DML 开关放宽） */
  videoBackfillAllowed: boolean
  /** 视觉编码运行时路径可观测标签 */
  videoVisualBackend: 'dml' | 'cpu_fallback'
}

export interface ClearRecoveryCooldownOptions {
  /** 精确逗号拆段匹配的单个缺口原因（如 'missing_thumbnail'），禁止裸子串匹配 */
  reasonFilter?: string
}

export interface IdleBackfillCoordinatorSnapshot {
  phase: IdleBackfillPhase
  activeWorkspaceId: number | null
  cooldownEntryCount: number
  invalidationCapEntryCount: number
  rendererThumbQueued: number
  rendererThumbPausedByVram: boolean
  lastTriggerReason: IdleBackfillTriggerReason | null
  updatedAt: number
}

export interface IdleBackfillCoordinatorDeps {
  isMainQueueActive: () => boolean
  isUserPaused?: () => boolean
  isSystemQuotaPaused?: () => boolean
  isVideoBackfillRunning?: () => boolean
  startVideoBackfill: (reason: string) => boolean
  /** 协调器驱动的 C 类游标续跑入口，返回本轮实际入队条数（≤ maxBatch） */
  resumeCanonicalIfPending?: (workspaceId: number, maxBatch: number) => Promise<number>
  isWeMMWaveActive?: () => boolean
  tryStartWeMMAutoIdle?: (workspaceId: number) => Promise<boolean>
  /** 前台 P0 实时字幕会话活跃守卫（覆盖 p1–p4 空闲补全） */
  isSubtitleForegroundActive?: () => boolean
  /** 末尾复合轮转槽中的后台字幕 P2 切片执行入口（单轮预算 min(5min, remaining)） */
  tryRunSubtitleP2Slice?: (budgetMs: number, isPreempted: () => boolean) => Promise<boolean>
  /** 获取当前后台字幕任务剩余时长（ms），用于计算 min(5 分钟, 当前视频剩余时长) */
  getSubtitleRemainingDurationMs?: () => number | null
  /** 电源适配器（缺省 `{ onBattery: false, suspended: false }`，仅拦 P2 后台字幕） */
  powerMonitor?: IdlePowerMonitorAdapter
  /** 是否开启「仅插电时后台提取字幕」（默认 false，开启且 onBattery 时仅拦 P2） */
  isSubtitleOnlyOnAcPower?: () => boolean
  /** 复合轮转槽单轮上限（ms，默认 5 分钟） */
  subtitleSlotMaxBudgetMs?: number
  /** 返回所有待评估工作区 ID（用于当前激活工作区无待补项时跨工作区顺延兜底） */
  listAllWorkspaceIds?: () => Promise<number[]> | number[]
  /** 判断目标工作区是否允许空闲自动后台补全（默认 true） */
  isWorkspaceAutoIdleEnabled?: (workspaceId: number) => Promise<boolean> | boolean
  isDirectMLDisabled?: () => boolean
  enqueueAutoRecovery?: typeof enqueueRecovery
  setRendererThumbPausedByVram?: (paused: boolean) => void
  getRendererThumbPendingCount?: () => number
  /** 外部资源压力到达时通知视频单切片回填器执行 <1s 合作取消让路 */
  onYieldVideoBackfill?: (reason: string) => void
  /** 外部资源压力到达时通知决策空闲回填队列执行 300ms 合作取消让路 */
  onYieldDecisionBackfill?: (reason: string) => void
  now?: () => number
  debounceMs?: number
  cooldownMs?: number
  autoRecoveryBatchLimit?: number
}

const DEFAULT_DEBOUNCE_MS = 2_500
const DEFAULT_COOLDOWN_MS = 30 * 60 * 1000 // 30 分钟
const DEFAULT_AUTO_RECOVERY_BATCH_LIMIT = 30
const DEFAULT_SUBTITLE_SLOT_MAX_BUDGET_MS = 5 * 60 * 1000 // 5 分钟
const MAX_LAZY_INVALIDATION_ATTEMPTS = 3
const DEFAULT_POWER_MONITOR_STATE: IdlePowerMonitorState = {
  onBattery: false,
  suspended: false
}

export function buildCooldownKey(
  workspaceId: number,
  item: Pick<RecoverableFileItem, 'workspaceFileId' | 'missingReasons'>
): string {
  const reasons = [...item.missingReasons].sort().join(',')
  return `${workspaceId}:${item.workspaceFileId}:${reasons}`
}

/**
 * 运行时资源画像纯函数（Slice D / TC-14）：
 * 收敛为服务 B 类 `videoBackfillAllowed` 守卫与运行时 DML 降级可观测性；
 * 绝不降级主队列 Stage 3/4 外部生成式 LLM/VLM 的 `isParallel`。
 * `B ⊥ D3` 为无条件保守互斥：即使 `directmlDisabled` 下 B 退回纯 CPU，WeMM 独占波次期间仍禁止并发启动 B。
 */
export function resolveRuntimeResourceProfile(params: {
  directmlDisabled: boolean
  isWeMMWaveActive: boolean
}): RuntimeResourceProfile {
  return {
    directmlDisabled: params.directmlDisabled,
    videoBackfillAllowed: !params.isWeMMWaveActive,
    videoVisualBackend: params.directmlDisabled ? 'cpu_fallback' : 'dml'
  }
}

interface BatchInvalidationSummary {
  capabilityChangedCount: number
  sourceFileChangedCount: number
  capBlockedCount: number
  samplePrevFp?: string
  sampleNextFp?: string
}

export class IdleBackfillCoordinator {
  private deps: IdleBackfillCoordinatorDeps
  private phase: IdleBackfillPhase = 'inactive'
  private activeWorkspaceId: number | null = null
  private lastTriggerReason: IdleBackfillTriggerReason | null = null
  private updatedAt = Date.now()
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private cooldownMap = new Map<string, CooldownEntry>()
  private invalidationCapMap = new Map<string, InvalidationCapEntry>()
  private nextSourceByWorkspace = new Map<number, 'A' | 'C'>()
  /** 末尾复合轮转槽指针：在 WeMM 与 字幕 P2 之间交替，确保 2 轮内双方均至少获派发 1 次 */
  private nextCompositeSlot: 'wemm' | 'subtitle' = 'wemm'
  private evaluating = false
  private dispatching = false
  private evalEpoch = 0
  /** 上游 QueueYieldPort / ResourceArbiter 外部压力标记（同步置位 + 递增 evalEpoch 防 TOCTOU） */
  private externalPressureActive = false
  private pendingReevaluate = false
  private pendingReevaluateReason: IdleBackfillTriggerReason | null = null
  private pendingReevaluateSkipVideoStart = false
  /** 当前评估轮次内剩余的 C 类空闲配额（仅在协调器驱动的评估窗口内非 0） */
  private currentEvalCanonicalQuota = 0
  private inCanonicalEvalWindow = false
  private lastDmlLogged: boolean | null = null

  constructor(deps: IdleBackfillCoordinatorDeps) {
    this.deps = deps
  }

  public updateDeps(partial: Partial<IdleBackfillCoordinatorDeps>): void {
    this.deps = { ...this.deps, ...partial }
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  private getCooldownTtl(): number {
    return this.deps.cooldownMs ?? DEFAULT_COOLDOWN_MS
  }

  private setPhase(phase: IdleBackfillPhase): void {
    this.phase = phase
    this.updatedAt = this.now()
  }

  public getRuntimeResourceProfile(): RuntimeResourceProfile {
    const profile = resolveRuntimeResourceProfile({
      directmlDisabled: Boolean(this.deps.isDirectMLDisabled?.()),
      isWeMMWaveActive: Boolean(this.deps.isWeMMWaveActive?.())
    })
    if (this.lastDmlLogged !== profile.directmlDisabled) {
      this.lastDmlLogged = profile.directmlDisabled
      logger.info(
        LogCategory.ANALYSIS_QUEUE,
        `[IdleBackfill] 运行时资源画像更新: directmlDisabled=${profile.directmlDisabled}, videoVisualBackend=${profile.videoVisualBackend}, videoBackfillAllowed=${profile.videoBackfillAllowed}`
      )
    }
    return profile
  }

  public getSnapshot(): IdleBackfillCoordinatorSnapshot {
    return {
      phase: this.phase,
      activeWorkspaceId: this.activeWorkspaceId,
      cooldownEntryCount: this.cooldownMap.size,
      invalidationCapEntryCount: this.invalidationCapMap.size,
      rendererThumbQueued: this.deps.getRendererThumbPendingCount
        ? this.deps.getRendererThumbPendingCount()
        : rendererThumbnailBackfillService.getPendingCount(),
      rendererThumbPausedByVram: rendererThumbnailBackfillService.isPausedByVramLease(),
      lastTriggerReason: this.lastTriggerReason,
      updatedAt: this.updatedAt
    }
  }

  /**
   * 仅约束协调器驱动的 `resumeCanonicalIfPending` / 空闲评估路径；
   * 评估外 / 用户暂停 / 配额硬停 / B 在途时恒返回 0。
   */
  public acquireIdleReanalysisQuota(requested: number): number {
    if (
      !this.inCanonicalEvalWindow ||
      requested <= 0 ||
      this.deps.isUserPaused?.() ||
      this.deps.isSystemQuotaPaused?.() ||
      this.deps.isVideoBackfillRunning?.() ||
      this.deps.isMainQueueActive()
    ) {
      return 0
    }
    const granted = Math.min(Math.floor(requested), this.currentEvalCanonicalQuota)
    if (granted > 0) {
      this.currentEvalCanonicalQuota -= granted
    }
    return granted
  }

  /**
   * 主队列开始活跃时立即取消待触发防抖定时器并递增 `evalEpoch`，
   * 确保绝对优先权并拦截在途异步评估 TOCTOU。
   */
  public onMainQueueActivated(): void {
    this.evalEpoch++
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    if (this.phase !== 'p4_wemm_enhance' || !this.deps.isWeMMWaveActive?.()) {
      this.setPhase('inactive')
    }
  }

  /**
   * 暂停/恢复状态翻转事件回调（覆盖 `isUserPaused` 与 `isSystemQuotaPaused`）：
   * - `paused === true`：递增 `evalEpoch`、取消待触发防抖；
   * - `paused === false`：仅当两类暂停均已解除、主队列为空且非 WeMM 活跃时，补发一次空闲评估。
   */
  public onPauseStateChanged(paused: boolean, workspaceId?: number | null): void {
    if (paused) {
      this.evalEpoch++
      if (this.debounceTimer) {
        clearTimeout(this.debounceTimer)
        this.debounceTimer = null
      }
      if (this.phase === 'debouncing') {
        this.setPhase('inactive')
      }
      return
    }
    if (
      this.deps.isUserPaused?.() ||
      this.deps.isSystemQuotaPaused?.() ||
      this.deps.isMainQueueActive() ||
      this.deps.isWeMMWaveActive?.() ||
      this.deps.isSubtitleForegroundActive?.()
    ) {
      return
    }
    const targetWs = workspaceId ?? this.activeWorkspaceId
    if (targetWs != null && Number.isFinite(targetWs)) {
      this.scheduleOnMainQueueIdle(targetWs, 'main_queue_idle')
    }
  }

  public dispose(): void {
    this.evalEpoch++
    this.pendingReevaluate = false
    this.pendingReevaluateReason = null
    this.pendingReevaluateSkipVideoStart = false
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    this.setPhase('inactive')
  }

  /**
   * 主队列排空/空闲/D1 排空出口调用：防抖后按 A/C 单来源轮换 → B → D3 级联评估。
   */
  public scheduleOnMainQueueIdle(
    workspaceId: number | null,
    reason: IdleBackfillTriggerReason,
    options?: { skipVideoStart?: boolean }
  ): void {
    if (workspaceId !== null && Number.isFinite(workspaceId)) {
      this.activeWorkspaceId = workspaceId
    }
    this.lastTriggerReason = reason

    if (this.deps.isUserPaused?.() || this.deps.isSystemQuotaPaused?.()) {
      if (this.debounceTimer) {
        clearTimeout(this.debounceTimer)
        this.debounceTimer = null
      }
      return
    }

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }

    const delay = this.deps.debounceMs ?? DEFAULT_DEBOUNCE_MS
    const skipVideoStart = Boolean(options?.skipVideoStart)
    this.setPhase('debouncing')
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      void this.runCascadeEvaluation(reason, skipVideoStart)
    }, delay)
    const timerAny = this.debounceTimer as unknown as { unref?: () => void }
    timerAny.unref?.()
  }

  /**
   * WeMM 影音深度增强租约状态同步：拿锁时暂停 D1 新渲染窗口，释放后恢复。
   */
  public onWeMMWaveStateChanged(active: boolean, workspaceId?: number): void {
    const setPaused =
      this.deps.setRendererThumbPausedByVram ??
      ((p: boolean) => rendererThumbnailBackfillService.setPausedByVramLease(p))
    setPaused(active)
    if (active) {
      this.setPhase('p4_wemm_enhance')
    } else if (this.phase === 'p4_wemm_enhance') {
      this.setPhase('inactive')
      const resumeWsId = this.activeWorkspaceId ?? workspaceId
      if (resumeWsId != null && Number.isFinite(resumeWsId)) {
        this.scheduleOnMainQueueIdle(resumeWsId, 'wemm_wave_finalized')
      }
    }
  }

  /**
   * 构建去重后的候选工作区列表：当前活跃工作区优先，其余工作区按 listAllWorkspaceIds 顺延。
   */
  private async resolveCandidateWorkspaceIds(primaryWsId: number | null): Promise<number[]> {
    const candidateWorkspaceIds: number[] = []
    if (primaryWsId != null && Number.isFinite(primaryWsId)) {
      candidateWorkspaceIds.push(primaryWsId)
    }
    if (this.deps.listAllWorkspaceIds) {
      try {
        const extraIds = await this.deps.listAllWorkspaceIds()
        if (Array.isArray(extraIds)) {
          for (const id of extraIds) {
            if (
              typeof id === 'number' &&
              Number.isFinite(id) &&
              !candidateWorkspaceIds.includes(id)
            ) {
              candidateWorkspaceIds.push(id)
            }
          }
        }
      } catch (listErr) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          '[IdleBackfill] 获取全量工作区列表失败，仅评估当前激活工作区:',
          listErr
        )
      }
    }
    return candidateWorkspaceIds
  }

  /**
   * 长视频单切片回填器排空回调：
   * - `workDone === false`（空退出）0 次唤醒，防空转重启环；
   * - `workDone === true` 时带 `skipVideoStart = true` 推进后续评估或直接检查 D3 WeMM。
   */
  public async onVideoBackfillDrained(
    workspaceId?: number | null,
    options?: { workDone?: boolean }
  ): Promise<void> {
    if (
      this.deps.isMainQueueActive() ||
      this.deps.isUserPaused?.() ||
      this.deps.isSystemQuotaPaused?.()
    ) {
      if (this.phase === 'p3_video_backfill') {
        this.setPhase('inactive')
      }
      return
    }
    const targetWs = workspaceId ?? this.activeWorkspaceId
    if (this.deps.tryStartWeMMAutoIdle) {
      const candidateWorkspaceIds = await this.resolveCandidateWorkspaceIds(targetWs)
      for (const wsId of candidateWorkspaceIds) {
        if (
          this.deps.isMainQueueActive() ||
          this.deps.isUserPaused?.() ||
          this.deps.isSystemQuotaPaused?.()
        ) {
          this.setPhase('inactive')
          return
        }
        const autoIdleEnabled = this.deps.isWorkspaceAutoIdleEnabled
          ? await this.deps.isWorkspaceAutoIdleEnabled(wsId)
          : true
        if (!autoIdleEnabled) {
          continue
        }
        this.setPhase('p4_wemm_enhance')
        try {
          const started = await this.deps.tryStartWeMMAutoIdle(wsId)
          if (started) return
        } catch (err) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            `[IdleBackfill] onVideoBackfillDrained 尝试启动工作区 ${wsId} WeMM 失败:`,
            err
          )
        }
      }
    }
    if (targetWs != null && Number.isFinite(targetWs) && options?.workDone === true) {
      this.scheduleOnMainQueueIdle(targetWs, 'video_backfill_drained', {
        skipVideoStart: true
      })
      return
    }
    if (
      !this.debounceTimer &&
      (this.phase === 'p3_video_backfill' || this.phase === 'p4_wemm_enhance')
    ) {
      this.setPhase('inactive')
    }
  }

  /**
   * 清空指定工作区（或指定文件 / 全局）的自动恢复冷却记录与对应失效计数。
   * - 省略 `workspaceId` 且省略 `workspaceFileIds`：清空全部工作区并返回条数；
   * - 传入 `workspaceFileIds` 但省略 `workspaceId`：非法参数组合，返回 0 并 `logger.warn`；
   * - 传入 `options.reasonFilter`：按逗号精确拆段匹配（禁止裸 `.includes()`）——
   *   单缺口键同步删两表，多缺口键重建余下缺口键并同步迁移 `invalidationCapMap` 条目。
   */
  public clearRecoveryCooldown(
    workspaceId?: number,
    workspaceFileIds?: number[],
    options?: ClearRecoveryCooldownOptions
  ): number {
    if (workspaceId == null && workspaceFileIds && workspaceFileIds.length > 0) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        '[IdleBackfill] clearRecoveryCooldown 收到非法参数组合：省略 workspaceId 时禁止传 workspaceFileIds'
      )
      return 0
    }

    const reasonFilter = options?.reasonFilter?.trim() || undefined
    const idSet = workspaceFileIds && workspaceFileIds.length > 0 ? new Set(workspaceFileIds) : null
    const wsPrefix = workspaceId != null ? `${workspaceId}:` : null

    if (wsPrefix == null && !reasonFilter) {
      const removed = this.cooldownMap.size
      this.cooldownMap.clear()
      this.invalidationCapMap.clear()
      if (removed > 0) {
        logger.info(
          LogCategory.ANALYSIS_QUEUE,
          `[IdleBackfill] 已清空全部工作区恢复冷却记录: ${removed} 条`
        )
      }
      return removed
    }

    let affected = 0
    const allKeys = new Set<string>([...this.cooldownMap.keys(), ...this.invalidationCapMap.keys()])
    for (const key of allKeys) {
      if (wsPrefix != null && !key.startsWith(wsPrefix)) continue
      const firstColon = key.indexOf(':')
      const secondColon = firstColon >= 0 ? key.indexOf(':', firstColon + 1) : -1
      if (firstColon < 0 || secondColon < 0) continue

      const fileId = Number(key.slice(firstColon + 1, secondColon))
      if (idSet && !idSet.has(fileId)) continue

      if (!reasonFilter) {
        const hadCooldown = this.cooldownMap.delete(key)
        const hadCap = this.invalidationCapMap.delete(key)
        if (hadCooldown || hadCap) affected++
        continue
      }

      if (this.stripReasonAndMigrateKey(key, firstColon, secondColon, reasonFilter)) {
        affected++
      }
    }

    if (affected > 0) {
      logger.info(
        LogCategory.ANALYSIS_QUEUE,
        `[IdleBackfill] 已清理恢复冷却记录: workspaceId=${workspaceId ?? 'ALL'}, reasonFilter=${reasonFilter ?? 'ALL'}, 条数=${affected}`
      )
    }
    return affected
  }

  /**
   * 原子执行多缺口键剥离与 `invalidationCapMap` 同步迁键：
   * 单缺口直接删除两表条目；多缺口剔除命中片段重建剩余键并将两表条目合并迁移至新键（防目标键碰撞覆盖）。
   */
  private stripReasonAndMigrateKey(
    key: string,
    firstColon: number,
    secondColon: number,
    reasonFilter: string
  ): boolean {
    const reasonsStr = key.slice(secondColon + 1)
    const reasons = reasonsStr.split(',').filter(Boolean)
    if (!reasons.includes(reasonFilter)) return false

    const entry = this.cooldownMap.get(key)
    const capEntry = this.invalidationCapMap.get(key)
    this.cooldownMap.delete(key)
    this.invalidationCapMap.delete(key)

    const remaining = reasons.filter(r => r !== reasonFilter)
    if (remaining.length > 0) {
      const prefix = key.slice(0, secondColon + 1)
      const newKey = `${prefix}${remaining.join(',')}`
      if (entry) {
        const existing = this.cooldownMap.get(newKey)
        if (!existing || entry.attemptedAt >= existing.attemptedAt) {
          this.cooldownMap.set(newKey, entry)
        }
      }
      if (capEntry) {
        const existingCap = this.invalidationCapMap.get(newKey)
        if (existingCap) {
          this.invalidationCapMap.set(newKey, {
            count: Math.max(existingCap.count, capEntry.count),
            expiresAt: Math.max(existingCap.expiresAt, capEntry.expiresAt),
            sourceFileFingerprint:
              capEntry.sourceFileFingerprint ?? existingCap.sourceFileFingerprint,
            capLogged: existingCap.capLogged || capEntry.capLogged
          })
        } else {
          this.invalidationCapMap.set(newKey, capEntry)
        }
      }
    }
    return true
  }

  private sweepExpiredEntries(nowTs: number): void {
    const ttl = this.getCooldownTtl()
    for (const [key, entry] of this.cooldownMap.entries()) {
      if (nowTs - entry.attemptedAt >= ttl) {
        this.cooldownMap.delete(key)
      }
    }
    for (const [key, cap] of this.invalidationCapMap.entries()) {
      if (nowTs >= cap.expiresAt) {
        this.invalidationCapMap.delete(key)
      }
    }
  }

  private isInCooldown(
    workspaceId: number,
    item: RecoverableFileItem,
    currentCapabilityFingerprint?: string,
    summary?: BatchInvalidationSummary
  ): boolean {
    const key = buildCooldownKey(workspaceId, item)
    const entry = this.cooldownMap.get(key)
    const existingCap = this.invalidationCapMap.get(key)

    // D-7：源文件指纹变更（文件内容被替换）优先于 TTL 检查，即使 cooldownMap 先过期/被删也清零旧版本 cap
    const trackedFileFp = entry?.sourceFileFingerprint ?? existingCap?.sourceFileFingerprint
    if (trackedFileFp && item.fileFingerprint && trackedFileFp !== item.fileFingerprint) {
      this.cooldownMap.delete(key)
      this.invalidationCapMap.delete(key)
      if (summary) summary.sourceFileChangedCount++
      return false
    }

    if (!entry) return false

    const nowTs = this.now()
    const ttl = this.getCooldownTtl()
    if (nowTs - entry.attemptedAt >= ttl) {
      this.cooldownMap.delete(key)
      return false
    }

    // G-6：能力指纹懒失效
    if (currentCapabilityFingerprint !== undefined) {
      if (entry.capabilityFingerprint === undefined) {
        // adopt-on-read：补写当前指纹、保留原 attemptedAt 不清冷却
        entry.capabilityFingerprint = currentCapabilityFingerprint
        return true
      }

      if (entry.capabilityFingerprint !== currentCapabilityFingerprint) {
        let cap = this.invalidationCapMap.get(key)
        if (cap && nowTs >= cap.expiresAt) {
          this.invalidationCapMap.delete(key)
          cap = undefined
        }

        const currentCount = cap?.count ?? 0
        if (currentCount >= MAX_LAZY_INVALIDATION_ATTEMPTS) {
          if (cap && !cap.capLogged) {
            cap.capLogged = true
            logger.warn(
              LogCategory.ANALYSIS_QUEUE,
              `[IdleBackfill] attempt_cap_reached: 工作区 ${workspaceId} 键 ${key} 在固定 30 分钟窗口内能力指纹懒失效已达 ${MAX_LAZY_INVALIDATION_ATTEMPTS} 次上限，暂停自动失效`
            )
          }
          if (summary) summary.capBlockedCount++
          return true
        }

        // 命中懒失效：删除旧冷却条目，并在固定窗口（firstInvalidatedAt + ttl）内递增计数
        const prevFp = entry.capabilityFingerprint
        this.cooldownMap.delete(key)
        if (cap) {
          cap.count += 1
          if (item.fileFingerprint) cap.sourceFileFingerprint = item.fileFingerprint
        } else {
          this.invalidationCapMap.set(key, {
            count: 1,
            expiresAt: nowTs + ttl,
            sourceFileFingerprint: item.fileFingerprint ?? null
          })
        }
        if (summary) {
          summary.capabilityChangedCount++
          if (!summary.samplePrevFp) {
            summary.samplePrevFp = prevFp
            summary.sampleNextFp = currentCapabilityFingerprint
          }
        }
        return false
      }
    }

    return true
  }

  private markCooldown(
    workspaceId: number,
    items: RecoverableFileItem[],
    capabilityFingerprint?: string
  ): void {
    const nowTs = this.now()
    this.sweepExpiredEntries(nowTs)
    for (const item of items) {
      this.cooldownMap.set(buildCooldownKey(workspaceId, item), {
        attemptedAt: nowTs,
        capabilityFingerprint,
        sourceFileFingerprint: item.fileFingerprint ?? null
      })
    }
  }

  /**
   * 前台 P0 实时字幕会话状态变化通知：
   * - active === true：递增 evalEpoch，取消待触发防抖；
   * - active === false：若满足空闲条件，补发一次空闲评估。
   */
  public onSubtitleForegroundStateChanged(active: boolean, workspaceId?: number | null): void {
    if (active) {
      this.evalEpoch++
      if (this.debounceTimer) {
        clearTimeout(this.debounceTimer)
        this.debounceTimer = null
      }
      if (this.phase === 'debouncing') {
        this.setPhase('inactive')
      }
      return
    }
    if (
      this.deps.isUserPaused?.() ||
      this.deps.isSystemQuotaPaused?.() ||
      this.deps.isMainQueueActive() ||
      this.deps.isWeMMWaveActive?.()
    ) {
      return
    }
    const targetWs = workspaceId ?? this.activeWorkspaceId
    if (targetWs != null && Number.isFinite(targetWs)) {
      this.scheduleOnMainQueueIdle(targetWs, 'subtitle_p0_ended')
    }
  }

  /**
   * 仅检查后台自动提取 P2 的电源门禁（缺省 `{ onBattery: false, suspended: false }`）。
   * 绝不阻断前台 P0 与用户主动插队 P1。
   */
  public isPowerBlockedForBackgroundP2(): boolean {
    const state = this.deps.powerMonitor?.getState() ?? DEFAULT_POWER_MONITOR_STATE
    if (state.suspended) return true
    if (state.onBattery && this.deps.isSubtitleOnlyOnAcPower?.()) return true
    return false
  }

  /**
   * 用户暂停门禁拆分说明：
   * `isUserPaused()` 仅阻断后台空闲补全（含字幕 P2），绝不阻断前台 P0 与用户主动插队 P1。
   */
  public isUserPausedForBackground(): boolean {
    return Boolean(this.deps.isUserPaused?.())
  }

  /** 计算复合轮转槽中字幕 P2 单轮时间片上限：`min(5 分钟, 当前视频剩余时长)` */
  public computeSubtitleSlotBudgetMs(): number {
    const maxBudget = this.deps.subtitleSlotMaxBudgetMs ?? DEFAULT_SUBTITLE_SLOT_MAX_BUDGET_MS
    const remaining = this.deps.getSubtitleRemainingDurationMs?.()
    if (typeof remaining === 'number' && Number.isFinite(remaining) && remaining > 0) {
      return Math.min(maxBudget, remaining)
    }
    return maxBudget
  }

  public getEvalEpoch(): number {
    return this.evalEpoch
  }

  public isExternalPressureActive(): boolean {
    return this.externalPressureActive
  }

  /**
   * 接入上游 QueueYieldPort 压力信号：
   * 压力到达时同步置位 externalPressureActive 并同步递增 evalEpoch（防 TOCTOU），
   * 级联通知 B 类视频切片、决策回填与渲染器补图（仅置 pausedByVramLease，不销毁在途隐藏 BrowserWindow）。
   * 严格保留 B ⊥ D3 与 isUserPaused / isSystemQuotaPaused / isWeMMWaveActive 门禁。
   */
  public onExternalResourcePressure(active: boolean, reason = 'arbiter_pressure'): number {
    this.externalPressureActive = active
    if (active) {
      this.evalEpoch += 1
      if (this.debounceTimer) {
        clearTimeout(this.debounceTimer)
        this.debounceTimer = null
      }
      if (this.phase === 'debouncing' || this.phase === 'p2_env_recovery') {
        this.setPhase('inactive')
      }
      const setThumbPaused =
        this.deps.setRendererThumbPausedByVram ??
        ((paused: boolean) => rendererThumbnailBackfillService.setPausedByVramLease(paused))
      setThumbPaused(true)
      this.deps.onYieldVideoBackfill?.(reason)
      this.deps.onYieldDecisionBackfill?.(reason)
    } else {
      const setThumbPaused =
        this.deps.setRendererThumbPausedByVram ??
        ((paused: boolean) => rendererThumbnailBackfillService.setPausedByVramLease(paused))
      setThumbPaused(false)
    }
    return this.evalEpoch
  }

  /** 订阅 LiveQueueYieldAdapter 等 QueueYieldPort 压力广播（对称处理压力激活与解除） */
  public bindQueueYieldPort(port: {
    subscribe: (listener: (epoch: number, reason: string, active?: boolean) => void) => () => void
  }): () => void {
    return port.subscribe((_epoch, reason, active = true) => {
      this.onExternalResourcePressure(active, reason)
    })
  }

  private isStillEligible(expectedEpoch: number): boolean {
    return (
      expectedEpoch === this.evalEpoch &&
      !this.externalPressureActive &&
      !this.deps.isMainQueueActive() &&
      !this.deps.isUserPaused?.() &&
      !this.deps.isSystemQuotaPaused?.() &&
      !this.deps.isVideoBackfillRunning?.() &&
      !this.deps.isWeMMWaveActive?.() &&
      !this.deps.isSubtitleForegroundActive?.()
    )
  }

  private async runCascadeEvaluation(
    reason: IdleBackfillTriggerReason,
    skipVideoStart = false
  ): Promise<void> {
    if (this.evaluating) {
      this.pendingReevaluate = true
      this.pendingReevaluateReason = reason
      this.pendingReevaluateSkipVideoStart = this.pendingReevaluateSkipVideoStart || skipVideoStart
      return
    }
    if (
      this.externalPressureActive ||
      this.deps.isMainQueueActive() ||
      this.deps.isUserPaused?.() ||
      this.deps.isSystemQuotaPaused?.() ||
      this.deps.isVideoBackfillRunning?.() ||
      this.deps.isSubtitleForegroundActive?.()
    ) {
      this.setPhase('inactive')
      return
    }
    if (this.deps.isWeMMWaveActive?.()) {
      this.setPhase('p4_wemm_enhance')
      return
    }

    this.evaluating = true
    const myEpoch = ++this.evalEpoch
    let madeProgress = false

    try {
      const primaryWsId = this.activeWorkspaceId
      const rawCandidateWorkspaceIds = await this.resolveCandidateWorkspaceIds(primaryWsId)
      const candidateWorkspaceIds: number[] = []
      for (const wsId of rawCandidateWorkspaceIds) {
        const enabled = this.deps.isWorkspaceAutoIdleEnabled
          ? await this.deps.isWorkspaceAutoIdleEnabled(wsId)
          : true
        if (enabled) candidateWorkspaceIds.push(wsId)
      }

      const batchLimit = Math.max(
        1,
        this.deps.autoRecoveryBatchLimit ?? DEFAULT_AUTO_RECOVERY_BATCH_LIMIT
      )

      // A / C 单来源轮换（优先当前激活工作区；无待补项时顺延其余工作区，每轮至多派发一个推理来源 ≤ 30）
      if (candidateWorkspaceIds.length > 0 && reason !== 'main_queue_paused') {
        for (const wsId of candidateWorkspaceIds) {
          const primary: 'A' | 'C' = this.nextSourceByWorkspace.get(wsId) ?? 'A'
          const secondary: 'A' | 'C' = primary === 'A' ? 'C' : 'A'
          const order: Array<'A' | 'C'> = this.deps.resumeCanonicalIfPending
            ? [primary, secondary]
            : ['A']

          for (const source of order) {
            if (!this.isStillEligible(myEpoch)) {
              this.setPhase('inactive')
              return
            }

            if (source === 'A') {
              this.setPhase('p2_env_recovery')
              const summary: BatchInvalidationSummary = {
                capabilityChangedCount: 0,
                sourceFileChangedCount: 0,
                capBlockedCount: 0
              }
              const doEnqueue = this.deps.enqueueAutoRecovery ?? enqueueRecovery
              let res
              this.dispatching = true
              try {
                res = await doEnqueue(wsId, undefined, {
                  source: 'auto_idle',
                  batchLimit,
                  skipVideoBackfillStart: true,
                  isStillEligible: () => this.isStillEligible(myEpoch),
                  shouldSkipItem: (item, currentFp) =>
                    (visualTaggerCoordinator.isVisualBreakerTripped() &&
                      isVisualMediaExtensionOrPath(item.path)) ||
                    this.isInCooldown(wsId, item, currentFp, summary),
                  onAutoDispatched: (dispatched, currentFp) =>
                    this.markCooldown(wsId, dispatched, currentFp)
                })
              } finally {
                this.dispatching = false
              }

              if (summary.capabilityChangedCount > 0 || summary.sourceFileChangedCount > 0) {
                logger.info(
                  LogCategory.ANALYSIS_QUEUE,
                  `[IdleBackfill] 工作区 ${wsId} 冷却懒失效汇总: capability_fingerprint_changed=${summary.capabilityChangedCount}, source_file_changed=${summary.sourceFileChangedCount}, cap_blocked=${summary.capBlockedCount}` +
                    (summary.samplePrevFp
                      ? ` (${summary.samplePrevFp} -> ${summary.sampleNextFp})`
                      : '')
                )
              }

              if ((res.rendererThumbQueued ?? 0) > 0) {
                madeProgress = true
                logger.info(
                  LogCategory.ANALYSIS_QUEUE,
                  `[IdleBackfill] 工作区 ${wsId} 已自动派发 ${res.rendererThumbQueued} 个后台渲染补图任务 (D1)`
                )
              }

              if ((res.nonVideoQueued ?? 0) > 0) {
                madeProgress = true
                this.nextSourceByWorkspace.set(wsId, 'C')
                logger.info(
                  LogCategory.ANALYSIS_QUEUE,
                  `[IdleBackfill] 工作区 ${wsId} 已自动分批回流 ${res.nonVideoQueued} 个能力恢复任务至主队列 (A)`
                )
                this.setPhase('p2_env_recovery')
                return
              }
            } else if (source === 'C' && this.deps.resumeCanonicalIfPending) {
              this.setPhase('p2_env_recovery')
              this.inCanonicalEvalWindow = true
              this.currentEvalCanonicalQuota = batchLimit
              let canonicalQueued = 0
              this.dispatching = true
              try {
                canonicalQueued = await this.deps.resumeCanonicalIfPending(wsId, batchLimit)
              } finally {
                this.dispatching = false
                this.inCanonicalEvalWindow = false
                this.currentEvalCanonicalQuota = 0
              }

              if (canonicalQueued > 0) {
                madeProgress = true
                this.nextSourceByWorkspace.set(wsId, 'A')
                logger.info(
                  LogCategory.ANALYSIS_QUEUE,
                  `[IdleBackfill] 工作区 ${wsId} 已自动派发 ${canonicalQueued} 个语义索引维护任务至主队列 (C)`
                )
                this.setPhase('p2_env_recovery')
                return
              }
            }
          }
        }
      }

      // 再次检查抢占与门禁
      if (!this.isStillEligible(myEpoch)) {
        this.setPhase('inactive')
        return
      }

      // B：长视频单切片后台回填（受 runtimeResourceProfile.videoBackfillAllowed 与 skipVideoStart 守卫；search_free 禁跑）
      const resourceProfile = this.getRuntimeResourceProfile()
      if (
        getEditionPolicy().hasCapability('pending_backfill') &&
        !skipVideoStart &&
        resourceProfile.videoBackfillAllowed
      ) {
        this.setPhase('p3_video_backfill')
        const videoStarted = this.deps.startVideoBackfill(reason)
        if (videoStarted) {
          madeProgress = true
          return
        }
      }

      // D3 末尾复合轮转槽：WeMM 影音深度增强（search_free 禁跑）↔ 后台字幕 P2（基础 ASR 保留）交替轮换
      const slotOrder: Array<'wemm' | 'subtitle'> =
        this.nextCompositeSlot === 'wemm' ? ['wemm', 'subtitle'] : ['subtitle', 'wemm']

      for (const slot of slotOrder) {
        if (!this.isStillEligible(myEpoch)) {
          this.setPhase('inactive')
          return
        }

        if (
          slot === 'wemm' &&
          getEditionPolicy().hasCapability('pending_backfill') &&
          candidateWorkspaceIds.length > 0 &&
          this.deps.tryStartWeMMAutoIdle
        ) {
          for (const wsId of candidateWorkspaceIds) {
            if (!this.isStillEligible(myEpoch)) {
              this.setPhase('inactive')
              return
            }
            this.setPhase('p4_wemm_enhance')
            const wemmStarted = await this.deps.tryStartWeMMAutoIdle(wsId)
            if (wemmStarted) {
              this.nextCompositeSlot = 'subtitle'
              madeProgress = true
              return
            }
          }
        } else if (
          slot === 'subtitle' &&
          this.deps.tryRunSubtitleP2Slice &&
          !this.isPowerBlockedForBackgroundP2()
        ) {
          this.setPhase('p4_wemm_enhance')
          const budgetMs = this.computeSubtitleSlotBudgetMs()
          const subtitleRan = await this.deps.tryRunSubtitleP2Slice(
            budgetMs,
            () => !this.isStillEligible(myEpoch) || this.isPowerBlockedForBackgroundP2()
          )
          if (subtitleRan) {
            this.nextCompositeSlot = 'wemm'
            madeProgress = true
            return
          }
        }
      }

      if (!this.debounceTimer) {
        this.setPhase('inactive')
      }
    } catch (error) {
      logger.warn(LogCategory.ANALYSIS_QUEUE, '[IdleBackfill] 空闲级联调度评估异常:', error)
      if (!this.debounceTimer) {
        this.setPhase('inactive')
      }
    } finally {
      this.evaluating = false
      const shouldReplay = this.pendingReevaluate && (madeProgress || myEpoch !== this.evalEpoch)
      const replayReason = this.pendingReevaluateReason
      const replaySkipVideo = this.pendingReevaluateSkipVideoStart
      this.pendingReevaluate = false
      this.pendingReevaluateReason = null
      this.pendingReevaluateSkipVideoStart = false
      if (shouldReplay && replayReason && !this.debounceTimer) {
        this.scheduleOnMainQueueIdle(this.activeWorkspaceId, replayReason, {
          skipVideoStart: replaySkipVideo
        })
      }
    }
  }
}

export const idleBackfillCoordinator = new IdleBackfillCoordinator({
  isMainQueueActive: () => false,
  startVideoBackfill: () => false
})
idleBackfillCoordinator.bindQueueYieldPort(liveQueueYieldAdapter)
