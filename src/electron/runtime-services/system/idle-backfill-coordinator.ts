/**
 * 统一空闲后台补全级联调度器 (IdleBackfillCoordinator)
 *
 * 对应规格书：`docs/specs/unified-idle-backfill-cascade-scheduler-spec.md`
 *
 * 职责：
 * - 在主分析队列进入空闲态（queue_drained / main_queue_idle / main_queue_paused）后，
 *   经 2500ms 防抖按 P1(渲染补图) → P2(能力恢复分批自动入队) → P3(长视频单切片) → P4(WeMM 影音增强) 顺序级联推进。
 * - 通过会话级复合键冷却表 (`workspaceId:fileId:sortedReasons`) + 单批上限 (30 条) 彻底杜绝自动回流死循环。
 * - 主队列一激活立即取消防抖让位；WeMM 持有显存租约期间自动暂停 P1 新窗口派发并在租约释放后恢复。
 */

import { logger, LogCategory } from '@firefly/shared'
import type { RecoverableFileItem } from './workspace-recovery-queue-service'
import { enqueueRecovery } from './workspace-recovery-queue-service'
import { rendererThumbnailBackfillService } from '../filesystem/renderer-thumbnail-backfill-service'

export type IdleBackfillTriggerReason =
  | 'queue_drained'
  | 'main_queue_idle'
  | 'main_queue_paused'
  | 'video_backfill_drained'
  | 'wemm_wave_finalized'
  | 'manual_recovery'

export type IdleBackfillPhase =
  | 'inactive'
  | 'debouncing'
  | 'p0_pan_cluster'
  | 'p1_renderer_thumbnail'
  | 'p2_env_recovery'
  | 'p3_video_backfill'
  | 'p4_wemm_enhance'

export interface IdleBackfillCoordinatorSnapshot {
  phase: IdleBackfillPhase
  activeWorkspaceId: number | null
  cooldownEntryCount: number
  rendererThumbQueued: number
  rendererThumbPausedByVram: boolean
  lastTriggerReason: IdleBackfillTriggerReason | null
  updatedAt: number
}

export interface IdleBackfillCoordinatorDeps {
  isMainQueueActive: () => boolean
  startVideoBackfill: (reason: string) => boolean
  isWeMMWaveActive?: () => boolean
  tryStartWeMMAutoIdle?: (workspaceId: number) => Promise<boolean>
  enqueueAutoRecovery?: typeof enqueueRecovery
  setRendererThumbPausedByVram?: (paused: boolean) => void
  getRendererThumbPendingCount?: () => number
  now?: () => number
  debounceMs?: number
  cooldownMs?: number
  autoRecoveryBatchLimit?: number
}

const DEFAULT_DEBOUNCE_MS = 2_500
const DEFAULT_COOLDOWN_MS = 30 * 60 * 1000 // 30 分钟
const DEFAULT_AUTO_RECOVERY_BATCH_LIMIT = 30

function buildCooldownKey(workspaceId: number, item: RecoverableFileItem): string {
  const reasons = [...item.missingReasons].sort().join(',')
  return `${workspaceId}:${item.workspaceFileId}:${reasons}`
}

export class IdleBackfillCoordinator {
  private deps: IdleBackfillCoordinatorDeps
  private phase: IdleBackfillPhase = 'inactive'
  private activeWorkspaceId: number | null = null
  private lastTriggerReason: IdleBackfillTriggerReason | null = null
  private updatedAt = Date.now()
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private cooldownMap = new Map<string, number>()
  private evaluating = false

  constructor(deps: IdleBackfillCoordinatorDeps) {
    this.deps = deps
  }

  public updateDeps(partial: Partial<IdleBackfillCoordinatorDeps>): void {
    this.deps = { ...this.deps, ...partial }
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  private setPhase(phase: IdleBackfillPhase): void {
    this.phase = phase
    this.updatedAt = this.now()
  }

  public getSnapshot(): IdleBackfillCoordinatorSnapshot {
    return {
      phase: this.phase,
      activeWorkspaceId: this.activeWorkspaceId,
      cooldownEntryCount: this.cooldownMap.size,
      rendererThumbQueued: this.deps.getRendererThumbPendingCount
        ? this.deps.getRendererThumbPendingCount()
        : rendererThumbnailBackfillService.getPendingCount(),
      rendererThumbPausedByVram: rendererThumbnailBackfillService.isPausedByVramLease(),
      lastTriggerReason: this.lastTriggerReason,
      updatedAt: this.updatedAt
    }
  }

  /**
   * 主队列开始活跃时立即取消待触发防抖定时器，确保绝对优先权。
   */
  public onMainQueueActivated(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    if (this.phase !== 'p4_wemm_enhance' || !this.deps.isWeMMWaveActive?.()) {
      this.setPhase('inactive')
    }
  }

  public dispose(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    this.setPhase('inactive')
  }

  /**
   * 主队列排空/空闲/暂停出口调用：防抖后按 P1 → P2 → P3 → P4 级联评估。
   */
  public scheduleOnMainQueueIdle(
    workspaceId: number | null,
    reason: IdleBackfillTriggerReason
  ): void {
    if (workspaceId !== null && Number.isFinite(workspaceId)) {
      this.activeWorkspaceId = workspaceId
    }
    this.lastTriggerReason = reason

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }

    const delay = this.deps.debounceMs ?? DEFAULT_DEBOUNCE_MS
    this.setPhase('debouncing')
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      void this.runCascadeEvaluation(reason)
    }, delay)
    const timerAny = this.debounceTimer as unknown as { unref?: () => void }
    timerAny.unref?.()
  }

  /**
   * WeMM 影音深度增强租约状态同步：拿锁时暂停 P1 新渲染窗口，释放后恢复。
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
      if (workspaceId != null && Number.isFinite(workspaceId)) {
        this.scheduleOnMainQueueIdle(workspaceId, 'wemm_wave_finalized')
      }
    }
  }

  /**
   * 长视频单切片回填器排空回调：推进检查 P4 或回到 inactive。
   */
  public async onVideoBackfillDrained(workspaceId?: number): Promise<void> {
    if (this.deps.isMainQueueActive()) return
    const targetWs = workspaceId ?? this.activeWorkspaceId
    if (targetWs != null && this.deps.tryStartWeMMAutoIdle) {
      this.setPhase('p4_wemm_enhance')
      const started = await this.deps.tryStartWeMMAutoIdle(targetWs)
      if (started) return
    }
    this.setPhase('inactive')
  }

  /**
   * 清空指定工作区（或指定文件）的自动恢复冷却记录（用户手动补全或工作区能力变更时调用）。
   */
  public clearRecoveryCooldown(workspaceId: number, workspaceFileIds?: number[]): void {
    const wsPrefix = `${workspaceId}:`
    if (!workspaceFileIds || workspaceFileIds.length === 0) {
      for (const key of Array.from(this.cooldownMap.keys())) {
        if (key.startsWith(wsPrefix)) {
          this.cooldownMap.delete(key)
        }
      }
      return
    }
    const idSet = new Set(workspaceFileIds)
    for (const key of Array.from(this.cooldownMap.keys())) {
      if (!key.startsWith(wsPrefix)) continue
      const parts = key.split(':')
      const fileId = Number(parts[1])
      if (idSet.has(fileId)) {
        this.cooldownMap.delete(key)
      }
    }
  }

  private isInCooldown(workspaceId: number, item: RecoverableFileItem): boolean {
    const key = buildCooldownKey(workspaceId, item)
    const ts = this.cooldownMap.get(key)
    if (ts == null) return false
    const ttl = this.deps.cooldownMs ?? DEFAULT_COOLDOWN_MS
    if (this.now() - ts >= ttl) {
      this.cooldownMap.delete(key)
      return false
    }
    return true
  }

  private markCooldown(workspaceId: number, items: RecoverableFileItem[]): void {
    const ts = this.now()
    for (const item of items) {
      this.cooldownMap.set(buildCooldownKey(workspaceId, item), ts)
    }
  }

  private async runCascadeEvaluation(reason: IdleBackfillTriggerReason): Promise<void> {
    if (this.evaluating) return
    if (this.deps.isMainQueueActive()) {
      this.setPhase('inactive')
      return
    }
    if (this.deps.isWeMMWaveActive?.()) {
      this.setPhase('p4_wemm_enhance')
      return
    }

    this.evaluating = true
    try {
      const wsId = this.activeWorkspaceId

      // P1 + P2：用户手动暂停主队列 (main_queue_paused) 时不往主队列倒回 P2 推理任务，跳过 P1/P2 自动入队并仅评估独立 P3/P4
      if (wsId != null && Number.isFinite(wsId) && reason !== 'main_queue_paused') {
        this.setPhase('p2_env_recovery')
        const doEnqueue = this.deps.enqueueAutoRecovery ?? enqueueRecovery
        const res = await doEnqueue(wsId, undefined, {
          source: 'auto_idle',
          batchLimit: this.deps.autoRecoveryBatchLimit ?? DEFAULT_AUTO_RECOVERY_BATCH_LIMIT,
          skipVideoBackfillStart: true,
          shouldSkipItem: item => this.isInCooldown(wsId, item),
          onAutoDispatched: dispatched => this.markCooldown(wsId, dispatched)
        })

        if ((res.rendererThumbQueued ?? 0) > 0) {
          logger.info(
            LogCategory.ANALYSIS_QUEUE,
            `[IdleBackfill] 工作区 ${wsId} 已自动派发 ${res.rendererThumbQueued} 个后台渲染补图任务 (P1)`
          )
        }

        // 若本批有推理型待补文件回流主队列，本轮停止向下推进，等主队列消化完排空后再自然进入 P3
        if ((res.nonVideoQueued ?? 0) > 0) {
          logger.info(
            LogCategory.ANALYSIS_QUEUE,
            `[IdleBackfill] 工作区 ${wsId} 已自动分批回流 ${res.nonVideoQueued} 个能力恢复任务至主队列 (P2)`
          )
          this.setPhase('p2_env_recovery')
          return
        }
      }

      // 再次检查主队列是否已被抢占
      if (this.deps.isMainQueueActive()) {
        this.setPhase('inactive')
        return
      }

      // P3：长视频单切片后台回填
      this.setPhase('p3_video_backfill')
      const videoStarted = this.deps.startVideoBackfill(reason)
      if (videoStarted) {
        return
      }

      // P4：WeMM 影音深度增强（若外部注入了空闲自动触发器）
      if (wsId != null && this.deps.tryStartWeMMAutoIdle) {
        this.setPhase('p4_wemm_enhance')
        const wemmStarted = await this.deps.tryStartWeMMAutoIdle(wsId)
        if (wemmStarted) return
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
    }
  }
}

export const idleBackfillCoordinator = new IdleBackfillCoordinator({
  isMainQueueActive: () => false,
  startVideoBackfill: () => false
})
