// @doc-anchor: docs/specs/video-fast-first-slice-and-idle-backfill-spec.md#23-独立单切片后台回填器-videosegmentbackfillworker
import {
  LogCategory,
  logger,
  isPathEqual,
  isSubPath,
  computeVideoVisualParamsHash,
  isVideoSegmentReusable
} from '@firefly/shared'
import type {
  VideoBackfillCurrentTask,
  VideoBackfillPauseReason,
  VideoBackfillSnapshot,
  WorkspaceBackfillListResult
} from '@firefly/types'
import {
  executeSingleVideoSegment,
  type ExecuteSingleVideoSegmentInput,
  type ExecuteSingleVideoSegmentResult,
  type VideoSegmentExecutorDeps
} from './file-processor/video-segment-executor'

const CREEP_TIME_CONSTANT_MS = (4 * 60 * 1000) / 3
const CREEP_INTERVAL_MS = 3000
const SLICE_YIELD_DELAY_MS = 50
const MANUAL_BACKFILL_REASONS = new Set([
  'manual_start',
  'user_resume',
  'user_prioritize',
  'retry_failed',
  'requeue_api',
  'manual_recovery'
])

/**
 * 后台视频补全单调进度公式（对齐 analysis-queue-slice-progress-visualization-spec.md §3.2）：
 * - 同文件内绝不回退；
 * - targetSlices <= 0 防除零/NaN 回退 1；
 * - 片内渐近上限占当前片宽 85%，单调钳制在 [1, 98]，全部完成后由调用方推 100。
 */
export function computeVideoBackfillProgressPct(
  completedSlices: number,
  targetSlices: number,
  elapsedMs: number,
  lastReportedPct: number
): number {
  if (!Number.isFinite(targetSlices) || targetSlices <= 0) {
    return Math.max(lastReportedPct, 1)
  }
  const safeCompleted = Math.max(0, Math.min(completedSlices, targetSlices))
  const basePct = (safeCompleted / targetSlices) * 100
  const sliceWidth = 100 / targetSlices
  const ratio = elapsedMs > 0 ? 1 - Math.exp(-elapsedMs / CREEP_TIME_CONSTANT_MS) : 0
  const rawPct = basePct + sliceWidth * 0.85 * ratio
  return Math.max(lastReportedPct, Math.min(98, Math.max(1, Math.round(rawPct))))
}

export interface VideoBackfillWorkspaceContext {
  /** 是否处于免费版或权益未就绪受限态（为 true 时严禁执行后台补齐；undefined 时按 >300s 兼容旧桩） */
  isFreeTier?: boolean
  effectiveLimitSec: number
  /** 用户在工作区配置中设定的目标分析上限（从 workspace.config.videoAnalyzeDurationSec 读取，如 1800 秒） */
  configuredLimitSec: number
  videoVisualAnalysisEnabled: boolean
  /** 目录级空闲自动后台补全开关：false 时自动空闲触发跳过，手动触发不受限 */
  autoIdleBackfillEnabled?: boolean
  workspaceName?: string
  paramsHash: string
  perceptionParams: ExecuteSingleVideoSegmentInput['perceptionParams']
}

export interface VideoSegmentBackfillWorkerDeps {
  isMainQueueActive: () => boolean
  /** DEC-9: 主分析队列用户暂停门禁（与 worker 内置 userPaused 正交） */
  isUserPaused?: () => boolean
  /** 硬账单/配额暂停门禁 */
  isSystemQuotaPaused?: () => boolean
  /** 后台回填循环退出后回调，传递本轮是否实际完成过切片工作（workDone: false 时不重调度，防 B→idle 乒乓） */
  onDrained?: (workspaceId: number | null, info: { workDone: boolean }) => void
  emitSnapshotUpdate: () => void
  onHibernationChange?: (active: boolean) => void
  resolveWorkspaceContext: (workspaceId: number) => Promise<VideoBackfillWorkspaceContext | null>
  getWorkspaceIdsWithPendingVideoSegments: () => number[]
  getPendingVideoSegmentsForWorkspace: (
    workspaceId: number,
    maxStartPtsSec: number
  ) => Array<{
    fileFingerprint: string
    segmentIndex: number
    startPtsSec: number
    endPtsSec: number
    paramsHash: string
    workspaceId: number
    path: string
    name: string
  }>
  getWorkspacePendingBackfillVideos: (
    workspaceId: number,
    displayLimitSec: number
  ) => Array<{
    workspaceFileId?: number
    fileFingerprint: string
    path: string
    name: string
    smartName?: string | null
    totalElapsedMs?: number | null
    completedSlices: number
    targetSlices: number
    totalSlices: number
    completedDurationSec: number
    targetDurationSec: number
    totalDurationSec: number
    failedSlices: number
  }>
  resetFailedVideoSegmentsForWorkspace: (workspaceId: number, effectiveLimitSec: number) => number
  clearVideoBackfillClearedMeta?: (workspaceId: number, fileFingerprint?: string) => number
  resetUpgradedVideoSegmentsForWorkspace?: (
    workspaceId: number,
    effectiveLimitSec: number,
    expectedParamsHash: string,
    isReusableFn: typeof isVideoSegmentReusable
  ) => number
  getVideoSegments: (fileId: string) => Array<{
    segment_index: number
    start_pts_sec: number
    end_pts_sec: number
    status: string
  }>
  executeSegment?: (
    input: ExecuteSingleVideoSegmentInput
  ) => Promise<ExecuteSingleVideoSegmentResult>
  executorDeps?: VideoSegmentExecutorDeps
  sliceYieldDelayMs?: number
  creepIntervalMs?: number
}

/**
 * 独立单切片视频后台回填器 (Spec §2.3)
 *
 * 职责边界：
 * 1. 仅在主分析队列自然排空且未暂停时运行，每次仅认领 1 个 k >= 1 切片；
 * 2. 纯 Stage 2 视觉补全，不回灌主队列、0 次多余 LLM 调用；
 * 3. 主队列新文件入队时，当前切片结束后立即让路；
 * 4. 逐工作区按有效上限过滤 pending 切片，物理免疫超限尾巴与免费用户死循环。
 */
export class VideoSegmentBackfillWorker {
  private running = false
  private userPaused = false
  private visualBreakerPaused = false
  private yieldRequested = false
  private priorityTarget?: { workspaceId: number; fileFingerprint: string }
  private current?: VideoBackfillCurrentTask
  private currentAbortController: AbortController | null = null
  private activeLoopPromise: Promise<void> | null = null
  private pendingVideoCount = 0
  private pendingSliceCount = 0
  private lastReportedPctByFile = new Map<string, number>()
  /** 本轮回填中跨设备缺失的原文件跳过集，防止 missing_file 不改 DB 状态导致 50ms 热循环死锁 */
  private sessionMissingFiles = new Set<string>()
  /** 纯内存连续抢占退避状态（Zero DB Migration：不新增表列，防止压力抖动时频繁启停空转） */
  private consecutivePreemptCount = 0
  private preemptBackoffUntilMs = 0

  constructor(private readonly deps: VideoSegmentBackfillWorkerDeps) {}

  public getSnapshot(): VideoBackfillSnapshot {
    let pauseReason: VideoBackfillPauseReason | undefined
    if (!this.running) {
      if (this.userPaused) {
        pauseReason = 'user'
      } else if (this.visualBreakerPaused) {
        pauseReason = 'visual_breaker'
      } else if (this.deps.isMainQueueActive()) {
        pauseReason = 'main_queue'
      }
    }
    return {
      running: this.running,
      userPaused: this.userPaused || this.visualBreakerPaused,
      pauseReason,
      current: this.current ? { ...this.current } : undefined,
      pendingVideoCount: this.pendingVideoCount,
      pendingSliceCount: this.pendingSliceCount
    }
  }

  public isRunning(): boolean {
    return this.running
  }

  /**
   * 尝试启动后台单切片补全（幂等、防重入）
   */
  public scheduleStart(reason: string): boolean {
    if (this.running || this.userPaused || this.visualBreakerPaused) {
      return false
    }
    if (this.deps.isSystemQuotaPaused?.()) {
      return false
    }
    const isManual = MANUAL_BACKFILL_REASONS.has(reason)
    if (!isManual && this.deps.isUserPaused?.()) {
      return false
    }
    if (!isManual && Date.now() < this.preemptBackoffUntilMs) {
      return false
    }
    if (isManual) {
      this.consecutivePreemptCount = 0
      this.preemptBackoffUntilMs = 0
    }
    if (this.deps.isMainQueueActive()) {
      return false
    }
    this.yieldRequested = false
    this.running = true
    const loop = this.runLoop(reason).finally(() => {
      if (this.activeLoopPromise === loop) {
        this.activeLoopPromise = null
      }
    })
    this.activeLoopPromise = loop
    return true
  }

  /**
   * D-9 安全边界让出：不硬中断正在执行的切片，仅标记在当前切片结束后自然退出循环
   */
  public requestSafeBoundaryYield(): void {
    if (this.running) {
      this.yieldRequested = true
    }
  }

  /**
   * 主队列出现新任务或恢复启动时调用：立即中止当前正在执行的后台补全切片并让路，
   * 保证全局同一时刻仅有一个视频在 Omni 执行视觉分析（被中止切片由执行器回滚为 pending，主队列排空后无缝续跑）
   */
  public requestYield(): void {
    if (this.running) {
      this.abortCurrent()
    }
  }

  /**
   * 外部 ResourceArbiter / QueueYieldPort 压力抢占让路（< 1,000 ms 合作取消）：
   * 立即触发 AbortController 中止在途切片并记录纯内存指数退避（1s → 2s → 4s… 上限 30s），
   * 由 executeSingleVideoSegment 区分 isAbortedByPreemption 执行零毒药整片回滚。
   *
   * @pitfall: 退避状态严格保持纯内存（Zero DB Migration），且仅由外部压力抢占触发；
   * 严禁把真实解码/推理崩溃误归类为抢占退避，防止毒药切片绕过重试熔断。
   */
  public requestPreemptionYield(reason = 'arbiter_pressure'): number {
    this.consecutivePreemptCount += 1
    const backoffMs = Math.min(30_000, 1_000 * Math.pow(2, this.consecutivePreemptCount - 1))
    this.preemptBackoffUntilMs = Date.now() + backoffMs
    logger.info(
      LogCategory.ANALYSIS_QUEUE,
      `[视频补全] 收到外部资源压力抢占 (${reason})，执行合作取消让路并退避 ${backoffMs}ms (连续第 ${this.consecutivePreemptCount} 次)`
    )
    if (this.running) {
      this.abortCurrent()
    }
    return backoffMs
  }

  /** 读取当前纯内存连续抢占退避状态（供测试与诊断观测） */
  public getPreemptionBackoffState(): {
    consecutivePreemptCount: number
    preemptBackoffUntilMs: number
  } {
    return {
      consecutivePreemptCount: this.consecutivePreemptCount,
      preemptBackoffUntilMs: this.preemptBackoffUntilMs
    }
  }

  /** 成功完成或手动恢复后清零纯内存抢占退避计数 */
  public resetPreemptionBackoff(): void {
    this.consecutivePreemptCount = 0
    this.preemptBackoffUntilMs = 0
  }

  /**
   * 用户在「待补分析文件」页手动暂停后台补全
   */
  public async pauseByUser(): Promise<void> {
    this.userPaused = true
    await this.abortAndWaitCurrent()
    await this.refreshPendingCounts()
    this.deps.emitSnapshotUpdate()
  }

  /**
   * 用户在「待补分析文件」页手动恢复/立即开始补全
   */
  public resumeByUser(): boolean {
    this.userPaused = false
    const started = this.scheduleStart('user_resume')
    if (!started) {
      this.deps.emitSnapshotUpdate()
    }
    return started
  }

  /**
   * 视觉打标器触发 N=3 熔断时联动暂停后台视频切片补全（防止整库烧切片）
   */
  public async pauseByVisualBreaker(): Promise<void> {
    this.visualBreakerPaused = true
    await this.abortAndWaitCurrent()
    await this.refreshPendingCounts()
    this.deps.emitSnapshotUpdate()
  }

  /**
   * 在 runLoop 回调内部安全标记视觉熔断暂停（不 await activeLoopPromise，彻底杜绝自等待死锁）
   */
  public requestPauseByVisualBreakerNonBlocking(): void {
    this.visualBreakerPaused = true
    if (this.currentAbortController) {
      this.currentAbortController.abort()
    }
    this.deps.emitSnapshotUpdate()
  }

  /**
   * 视觉打标器恢复（generation 递增）后恢复后台视频切片补全
   */
  public resumeFromVisualBreaker(): boolean {
    this.visualBreakerPaused = false
    const started = this.scheduleStart('visual_breaker_recovered')
    if (!started) {
      this.deps.emitSnapshotUpdate()
    }
    return started
  }

  /**
   * 将指定视频设为最高优先补全目标并尝试立即启动
   */
  public prioritizeFile(workspaceId: number, fileFingerprint: string): boolean {
    this.deps.clearVideoBackfillClearedMeta?.(workspaceId, fileFingerprint)
    this.priorityTarget = { workspaceId, fileFingerprint }
    this.userPaused = false
    const started = this.scheduleStart('user_prioritize')
    if (!started) {
      this.deps.emitSnapshotUpdate()
    }
    return true
  }

  /**
   * 判定工作区是否允许执行后台切片补全（Spec §3.3）：
   * - 免费用户（isFreeTier === true）物理阻断后台补全；
   * - Pro 用户（isFreeTier === false）只要 effectiveLimitSec > 0 即放行（含 300s 默认档补齐短视频后 40%）；
   * - 未显式传 isFreeTier（兼容旧单测桩）时回退按 effectiveLimitSec > 300 判定。
   */
  private isWorkspaceEligibleForExecution(ctx: VideoBackfillWorkspaceContext | null): boolean {
    if (!ctx || !ctx.videoVisualAnalysisEnabled) return false
    if (ctx.isFreeTier === true) return false
    if (ctx.isFreeTier === false) return ctx.effectiveLimitSec > 0
    return ctx.effectiveLimitSec > 300
  }

  /**
   * 复位指定工作区失败的 k >= 1 切片并尝试唤醒补全
   */
  public async retryFailedForWorkspace(workspaceId: number): Promise<number> {
    const ctx = await this.deps.resolveWorkspaceContext(workspaceId)
    if (!this.isWorkspaceEligibleForExecution(ctx) || !ctx) return 0
    const resetCount = this.deps.resetFailedVideoSegmentsForWorkspace(
      workspaceId,
      ctx.effectiveLimitSec
    )
    await this.refreshPendingCounts()
    if (resetCount > 0) {
      this.userPaused = false
      this.scheduleStart('retry_failed')
    } else {
      this.deps.emitSnapshotUpdate()
    }
    return resetCount
  }

  /**
   * 工作区配置变更钩子：抽帧升档时重置失效切片；调大时长上限时按需唤醒补全
   */
  public async onWorkspaceConfigChanged(workspaceId: number): Promise<void> {
    const ctx = await this.deps.resolveWorkspaceContext(workspaceId)
    if (!ctx) return
    if (
      this.isWorkspaceEligibleForExecution(ctx) &&
      this.deps.resetUpgradedVideoSegmentsForWorkspace
    ) {
      this.deps.resetUpgradedVideoSegmentsForWorkspace(
        workspaceId,
        ctx.effectiveLimitSec,
        ctx.paramsHash,
        isVideoSegmentReusable
      )
    }
    await this.refreshPendingCounts()
    if (this.isWorkspaceEligibleForExecution(ctx) && !this.userPaused) {
      this.scheduleStart('workspace_config_changed')
    } else {
      this.deps.emitSnapshotUpdate()
    }
  }

  /**
   * 查询指定工作区待补视频列表（供「待补分析文件」Tab 展示）
   */
  public async listWorkspacePendingVideos(
    workspaceId: number
  ): Promise<WorkspaceBackfillListResult> {
    try {
      const ctx = await this.deps.resolveWorkspaceContext(workspaceId)
      const effectiveLimitSec = ctx?.effectiveLimitSec ?? 300
      const configuredLimitSec = ctx?.configuredLimitSec ?? effectiveLimitSec
      // 免费态工作区默认上限常为 300s，若直接传 300 会令总长 >= 500s 的视频（seg_1.start_pts_sec = 300）
      // 因 300 < 300 被展示查询过滤；免费态展示窗口放宽至至少 10800s（3 小时，对齐升级漏斗文案），
      // 执行侧仍由 isWorkspaceEligibleForExecution 物理阻断零偷跑。
      const displayLimitSec = ctx?.isFreeTier
        ? Math.max(configuredLimitSec, 10800)
        : configuredLimitSec
      const items =
        ctx && ctx.videoVisualAnalysisEnabled && displayLimitSec > 0
          ? this.deps.getWorkspacePendingBackfillVideos(workspaceId, displayLimitSec)
          : []
      await this.refreshPendingCounts()
      return {
        success: true,
        workspaceId,
        effectiveLimitSec,
        configuredLimitSec: displayLimitSec,
        items,
        snapshot: this.getSnapshot()
      }
    } catch (err: any) {
      logger.warn(LogCategory.ANALYSIS_QUEUE, '[视频补全] 查询工作区待补列表失败:', err)
      return {
        success: false,
        workspaceId,
        effectiveLimitSec: 300,
        items: [],
        snapshot: this.getSnapshot(),
        error: err?.message || String(err)
      }
    }
  }

  /**
   * 中止在途切片并等待退出（删除目录/文件或暂停时防 Windows EBUSY）
   */
  public async abortAndWaitCurrent(targetPath?: string): Promise<void> {
    if (!this.running && !this.activeLoopPromise) return
    if (targetPath && this.current?.filePath) {
      const hit =
        isPathEqual(this.current.filePath, targetPath) ||
        isSubPath(targetPath, this.current.filePath)
      if (!hit) return
    }
    this.yieldRequested = true
    if (this.currentAbortController) {
      this.currentAbortController.abort()
      this.currentAbortController = null
    }
    if (this.activeLoopPromise) {
      await this.activeLoopPromise.catch(() => {})
    }
  }

  /**
   * 仅发中止信号不等待（同步 pause() 快捷入口）
   */
  public abortCurrent(): void {
    this.yieldRequested = true
    if (this.currentAbortController) {
      this.currentAbortController.abort()
      this.currentAbortController = null
    }
  }

  /**
   * 挑选下一个满足工作区有效上限的待补单切片（物理免疫死循环与超限尾巴）
   */
  public async pickNextEligibleSegment(options?: { isAutoIdle?: boolean }): Promise<{
    segment: {
      fileFingerprint: string
      segmentIndex: number
      startPtsSec: number
      endPtsSec: number
      paramsHash: string
      workspaceId: number
      path: string
      name: string
    }
    ctx: VideoBackfillWorkspaceContext
    pendingVideoCount: number
    pendingSliceCount: number
  } | null> {
    const workspaceIds = this.deps.getWorkspaceIdsWithPendingVideoSegments()
    if (workspaceIds.length === 0) {
      this.pendingVideoCount = 0
      this.pendingSliceCount = 0
      return null
    }

    // 优先把 priorityTarget 所属工作区排在最前
    const orderedWsIds = this.priorityTarget
      ? [
          this.priorityTarget.workspaceId,
          ...workspaceIds.filter(id => id !== this.priorityTarget!.workspaceId)
        ]
      : workspaceIds

    let totalVideos = 0
    let totalSlices = 0
    let chosen: {
      segment: ReturnType<VideoSegmentBackfillWorkerDeps['getPendingVideoSegmentsForWorkspace']>[0]
      ctx: VideoBackfillWorkspaceContext
    } | null = null

    for (const wsId of orderedWsIds) {
      const ctx = await this.deps.resolveWorkspaceContext(wsId)
      if (!this.isWorkspaceEligibleForExecution(ctx) || !ctx) {
        continue
      }
      if (options?.isAutoIdle && ctx.autoIdleBackfillEnabled === false) {
        continue
      }
      const pendingSegs = this.deps
        .getPendingVideoSegmentsForWorkspace(wsId, ctx.effectiveLimitSec)
        .filter(s => !this.sessionMissingFiles.has(s.fileFingerprint))
      if (pendingSegs.length === 0) continue

      const uniqueFiles = new Set(pendingSegs.map(s => s.fileFingerprint))
      totalVideos += uniqueFiles.size
      totalSlices += pendingSegs.length

      if (!chosen) {
        if (this.priorityTarget && this.priorityTarget.workspaceId === wsId) {
          const prioSeg = pendingSegs.find(
            s => s.fileFingerprint === this.priorityTarget!.fileFingerprint
          )
          if (prioSeg) {
            chosen = { segment: prioSeg, ctx }
            continue
          }
          // 优先目标已无 pending 切片，清理优先标记
          this.priorityTarget = undefined
        }
        chosen = { segment: pendingSegs[0], ctx }
      }
    }

    this.pendingVideoCount = totalVideos
    this.pendingSliceCount = totalSlices

    if (!chosen) return null
    return {
      segment: chosen.segment,
      ctx: chosen.ctx,
      pendingVideoCount: totalVideos,
      pendingSliceCount: totalSlices
    }
  }

  private async refreshPendingCounts(): Promise<void> {
    try {
      await this.pickNextEligibleSegment()
    } catch (err) {
      logger.warn(LogCategory.ANALYSIS_QUEUE, '[视频补全] 刷新待补计数失败:', err)
    }
  }

  private async runLoop(reason: string): Promise<void> {
    logger.debug(LogCategory.ANALYSIS_QUEUE, `[视频补全] 后台回填器启动 (reason=${reason})`)
    this.sessionMissingFiles.clear()
    this.deps.onHibernationChange?.(true)
    const yieldDelayMs = this.deps.sliceYieldDelayMs ?? SLICE_YIELD_DELAY_MS
    const creepIntervalMs = this.deps.creepIntervalMs ?? CREEP_INTERVAL_MS
    const isManualStart = MANUAL_BACKFILL_REASONS.has(reason)
    let workDone = false
    let lastWorkspaceId: number | null = null

    try {
      while (
        !this.yieldRequested &&
        !this.userPaused &&
        !this.visualBreakerPaused &&
        (isManualStart || !this.deps.isUserPaused?.()) &&
        !this.deps.isSystemQuotaPaused?.()
      ) {
        // 1. 抢占让路检查：主队列忙碌或有待办则立即退出让位
        if (this.deps.isMainQueueActive()) {
          logger.debug(LogCategory.ANALYSIS_QUEUE, '[视频补全] 主队列有新任务，后台回填暂停让路')
          break
        }

        // 2. 挑选 1 个满足有效上限的待补切片
        const next = await this.pickNextEligibleSegment({ isAutoIdle: !isManualStart })
        if (!next) {
          break
        }

        const { segment, ctx } = next
        const allSegs = this.deps.getVideoSegments(segment.fileFingerprint)
        const targetSegs = allSegs.filter(s => s.start_pts_sec < ctx.effectiveLimitSec)
        const completedSlices = targetSegs.filter(s => s.status === 'completed').length
        const targetSlices = Math.max(1, targetSegs.length)
        const totalSlices = Math.max(targetSlices, allSegs.length)

        const prevPct = this.lastReportedPctByFile.get(segment.fileFingerprint) ?? 0
        const initPct = computeVideoBackfillProgressPct(completedSlices, targetSlices, 0, prevPct)
        this.lastReportedPctByFile.set(segment.fileFingerprint, initPct)

        this.current = {
          fileFingerprint: segment.fileFingerprint,
          workspaceId: segment.workspaceId,
          workspaceName: ctx.workspaceName,
          fileName: segment.name,
          filePath: segment.path,
          completedSlices,
          targetSlices,
          totalSlices,
          currentSliceIndex: segment.segmentIndex,
          progressPct: initPct
        }
        this.deps.emitSnapshotUpdate()

        // 3. 启动片内渐近爬升定时器
        const sliceStartAt = Date.now()
        let creepTimer: ReturnType<typeof setInterval> | null = null
        if (creepIntervalMs > 0) {
          creepTimer = setInterval(() => {
            if (!this.current || this.current.fileFingerprint !== segment.fileFingerprint) return
            const last = this.lastReportedPctByFile.get(segment.fileFingerprint) ?? 0
            const nextPct = computeVideoBackfillProgressPct(
              completedSlices,
              targetSlices,
              Date.now() - sliceStartAt,
              last
            )
            if (nextPct !== last) {
              this.lastReportedPctByFile.set(segment.fileFingerprint, nextPct)
              this.current = { ...this.current, progressPct: nextPct }
              this.deps.emitSnapshotUpdate()
            }
          }, creepIntervalMs)
        }

        // 4. 执行这 1 个切片（纯 Stage 2）
        const controller = new AbortController()
        this.currentAbortController = controller
        let result: ExecuteSingleVideoSegmentResult
        try {
          const execFn = this.deps.executeSegment ?? executeSingleVideoSegment
          if (!this.deps.executeSegment && !this.deps.executorDeps) {
            throw new Error('VideoSegmentBackfillWorker missing executorDeps')
          }
          result = await execFn({
            segment: {
              fileFingerprint: segment.fileFingerprint,
              filePath: segment.path,
              segmentIndex: segment.segmentIndex,
              startPtsSec: segment.startPtsSec,
              endPtsSec: segment.endPtsSec
            },
            effectiveLimitSec: ctx.effectiveLimitSec,
            paramsHash: ctx.paramsHash,
            perceptionParams: ctx.perceptionParams,
            signal: controller.signal,
            deps: this.deps.executorDeps!
          })
        } finally {
          if (creepTimer) {
            clearInterval(creepTimer)
            creepTimer = null
          }
          if (this.currentAbortController === controller) {
            this.currentAbortController = null
          }
        }

        // 5. 更新切片完成进度
        if (result.outcome === 'completed') {
          workDone = true
          lastWorkspaceId = segment.workspaceId
          const nextDone = completedSlices + 1
          const donePct =
            nextDone >= targetSlices
              ? 100
              : computeVideoBackfillProgressPct(
                  nextDone,
                  targetSlices,
                  0,
                  this.lastReportedPctByFile.get(segment.fileFingerprint) ?? 0
                )
          this.lastReportedPctByFile.set(segment.fileFingerprint, donePct)
          if (nextDone >= targetSlices) {
            this.lastReportedPctByFile.delete(segment.fileFingerprint)
          }
          if (this.current) {
            this.current = {
              ...this.current,
              completedSlices: nextDone,
              progressPct: donePct
            }
          }
          this.deps.emitSnapshotUpdate()
        } else if (result.outcome === 'aborted') {
          break
        } else if (result.outcome === 'degraded') {
          workDone = true
          lastWorkspaceId = segment.workspaceId
          // 终态降级切片已由执行器直落 failed（不回滚 pending），此处仅记日志并推进 UI 快照
          logger.info(
            LogCategory.ANALYSIS_QUEUE,
            `[视频补全] 切片 ${segment.segmentIndex} 触发预算降级终态: file=${segment.fileFingerprint}, reason=${result.reason || 'degraded'}`
          )
          this.deps.emitSnapshotUpdate()
        } else if (result.outcome === 'missing_file') {
          // 跨设备原文件缺失不改 DB 状态，本轮加入跳过集避免 50ms 无限热循环饿死后续视频
          this.sessionMissingFiles.add(segment.fileFingerprint)
        } else if (result.outcome === 'skipped' && result.reason === 'engine_not_ready_409') {
          // 视觉引擎 409 对账窗口期间立即退出回填循环，由对账成功或冷却定时器重新唤醒
          break
        }

        // 6. 协程让出，给主队列与事件循环喘息窗口 (FIN-10)
        if (yieldDelayMs > 0 && !this.yieldRequested && !this.userPaused) {
          await new Promise(resolve => setTimeout(resolve, yieldDelayMs))
        }
      }
    } catch (err) {
      logger.warn(LogCategory.ANALYSIS_QUEUE, '[视频补全] 后台回填循环异常退出:', err)
    } finally {
      this.running = false
      this.current = undefined
      this.currentAbortController = null
      await this.refreshPendingCounts()
      const mainActive = this.deps.isMainQueueActive()
      const yielded = this.yieldRequested
      this.yieldRequested = false
      if (!mainActive) {
        this.deps.onHibernationChange?.(false)
      }
      this.deps.emitSnapshotUpdate()
      if (
        !mainActive &&
        !yielded &&
        !this.userPaused &&
        !this.visualBreakerPaused &&
        !this.deps.isUserPaused?.() &&
        !this.deps.isSystemQuotaPaused?.()
      ) {
        this.deps.onDrained?.(lastWorkspaceId, { workDone })
      }
    }
  }
}

export { computeVideoVisualParamsHash }
