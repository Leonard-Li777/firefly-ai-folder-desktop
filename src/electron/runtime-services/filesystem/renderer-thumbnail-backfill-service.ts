/**
 * 待补分析队列 —— 后台低并发渲染补图服务（单并发 `concurrency = 1`）
 *
 * 职责：
 * - 承接待补队列（`missing_thumbnail`）中后端 Sharp / Omni 无法直接出图的格式
 *   （3D GLB/IFC/IGS/STEP/STL/OBJ/FBX、KTX2 Basis、Lottie、MOC3、Atlas、EPS、IDML 等）。
 * - 严格单并发复用单个隐藏、全沙箱隔离（`sandbox: true`、`contextIsolation: true`、严格 CSP）
 *   的 `BrowserWindow` 加载既有 `preview.html?path=...&snapshotMode=1`。
 * - 优先接收渲染器主动回写的 `preview:save-renderer-thumbnail` 高清画布图；
 *   对于 Flyfish 3D/CAD 等不直接回写画布的格式，等待渲染稳定后使用 `capturePage()` 截帧落盘。
 * - 空闲 5 秒自动销毁隐藏窗口释放全部内存，单文件超时 12 秒硬熔断。
 */

import { app, BrowserWindow } from 'electron'
import path from 'node:path'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import { logger, LogCategory } from '@firefly/shared'
import { buildAppProtocolUrl } from '../../main/app-protocol-service'
import { getWorktreeInfo } from '../../main/worktree-env'
import { getCachedPerfFlagsArguments } from '../../main/perf-flags'
import { thumbnailService } from './thumbnail-service'
import { databaseService } from '../database/database-service'
import {
  isRendererThumbnailCapable,
  evaluateSnapshotProbe,
  isCaptureLikelyBlank,
  resolveSnapshotPreloadPath,
  DEFAULT_CAPTURE_SETTLE_MS,
  type SnapshotDomProbe,
  type SnapshotMediaRect,
  type SnapshotProbeDecision
} from './renderer-thumbnail-extensions'

export {
  evaluateSnapshotProbe,
  isCaptureLikelyBlank,
  resolveSnapshotPreloadPath,
  type SnapshotDomProbe,
  type SnapshotProbeDecision
}

export interface RendererThumbnailBackfillTask {
  filePath: string
  fileFingerprint?: string | null
  workspaceId?: number
  workspaceFileId?: number
  /** 任务来源：auto_idle 派发标为 'auto'（受用户暂停门控同步丢弃），其余默认 'manual'（暂停仍放行） */
  origin?: 'auto' | 'manual'
  missingReasons?: string[]
}

export interface RendererThumbnailRuntimeDeps {
  isUserPaused?: () => boolean
  isMainQueueActive?: () => boolean
  clearRecoveryCooldown?: (
    workspaceId: number,
    workspaceFileIds: number[],
    options?: { reasonFilter?: string }
  ) => number
  scheduleOnMainQueueIdle?: (workspaceId: number, reason: 'renderer_thumb_drained') => void
}

const PER_FILE_TIMEOUT_MS = 12_000
const CAPTURE_SETTLE_MS = DEFAULT_CAPTURE_SETTLE_MS
const SNAPSHOT_PROBE_INTERVAL_MS = 250
const SNAPSHOT_READY_PAINT_DELAY_MS = 800
const IDLE_DESTROY_MS = 5_000
const SNAPSHOT_SIZE = 512
/** 同目录缩略图回填 `directory-files-updated` 防抖窗口（毫秒） */
export const DIR_BROADCAST_DEBOUNCE_MS = 250
/** 持续流式回填时强制发射上限（毫秒），防止大目录回填期间 UI 长期饥饿 */
export const DIR_BROADCAST_MAX_WAIT_MS = 1_000
/** 同指纹 `thumbnail-updated` 去重分帧窗口（毫秒） */
export const THUMBNAIL_UPDATE_DEDUP_WINDOW_MS = 100

interface PendingDirBroadcastState {
  parentDir: string
  excludeWin: BrowserWindow | null
  debounceTimer: NodeJS.Timeout | null
  maxWaitTimer: NodeJS.Timeout | null
}

interface PendingThumbnailUpdateEntry {
  payload: {
    filePath: string
    fileFingerprint: string
    thumbnailPath: string
  }
  excludeWin: BrowserWindow | null
}

function normalizePathKey(filePath: string): string {
  return path.resolve(filePath).toLowerCase()
}

export class RendererThumbnailBackfillService {
  private queue: RendererThumbnailBackfillTask[] = []
  private enqueuedKeys = new Set<string>()
  private failedKeys = new Set<string>()
  private running = false
  private pausedByVramLease = false
  private hiddenWin: BrowserWindow | null = null
  private idleTimer: NodeJS.Timeout | null = null
  private activePathKey: string | null = null
  private activeCaptureResolver: ((saved: boolean) => void) | null = null
  private runtimeDeps: RendererThumbnailRuntimeDeps = {}
  private dirBroadcastStates = new Map<string, PendingDirBroadcastState>()
  private pendingThumbnailUpdates = new Map<string, PendingThumbnailUpdateEntry>()
  private thumbnailUpdateTimer: NodeJS.Timeout | null = null

  /** 注入运行时门控与协调器回调（便于生产接线与单测隔离） */
  public setRuntimeDeps(deps: Partial<RendererThumbnailRuntimeDeps>): void {
    this.runtimeDeps = { ...this.runtimeDeps, ...deps }
  }

  /**
   * 将缺失缩略图的待补文件加入低并发后台渲染队列（去重；手动触发可覆盖升级在队列中的 auto 任务）
   * @param options.forceRetry 手动触发恢复时清除历史失败黑名单并允许重试
   */
  public enqueue(
    tasks: RendererThumbnailBackfillTask[],
    options?: { forceRetry?: boolean }
  ): number {
    let added = 0
    for (const task of tasks) {
      if (!task.filePath || !isRendererThumbnailCapable(task.filePath)) continue
      const key = normalizePathKey(task.filePath)
      const incomingOrigin: 'auto' | 'manual' = task.origin ?? 'manual'
      if (options?.forceRetry) {
        this.failedKeys.delete(key)
      }
      if (this.enqueuedKeys.has(key)) {
        // 同文件已在队列中：若新入队为 manual，则将队列中既有 auto 项升级为 manual，防止被用户暂停误丢弃
        if (incomingOrigin === 'manual') {
          const existing = this.queue.find(q => normalizePathKey(q.filePath) === key)
          if (existing) {
            existing.origin = 'manual'
            if (task.workspaceFileId !== undefined && existing.workspaceFileId === undefined) {
              existing.workspaceFileId = task.workspaceFileId
            }
            if (task.workspaceId !== undefined && existing.workspaceId === undefined) {
              existing.workspaceId = task.workspaceId
            }
            if (task.fileFingerprint && !existing.fileFingerprint) {
              existing.fileFingerprint = task.fileFingerprint
            }
          }
        }
        continue
      }
      if (this.failedKeys.has(key)) continue
      this.enqueuedKeys.add(key)
      this.queue.push({ ...task, origin: incomingOrigin })
      added++
    }
    if (added > 0) {
      logger.info(
        LogCategory.FILE_PROCESSOR,
        `[RendererThumbBackfill] 入队 ${added} 个后台渲染补图任务，当前队列长度: ${this.queue.length}`
      )
      if (!this.pausedByVramLease) {
        // 延迟至微任务排空，保证调用侧（如 enqueueRecovery 的 onAutoDispatched）先完成冷却登记，避免暂停同步丢弃与冷却写入竞态
        queueMicrotask(() => {
          if (!this.pausedByVramLease) {
            void this.drain()
          }
        })
      }
    }
    return added
  }

  /**
   * WeMM 影音深度增强持有单 GPU 显存租约期间，暂停派发新的隐藏 WebGL 窗口任务；
   * 租约释放后自动恢复排空。
   */
  public setPausedByVramLease(paused: boolean): void {
    if (this.pausedByVramLease === paused) return
    this.pausedByVramLease = paused
    if (!paused && this.queue.length > 0 && !this.running) {
      void this.drain()
    }
  }

  public isPausedByVramLease(): boolean {
    return this.pausedByVramLease
  }

  public getPendingCount(): number {
    return this.queue.length
  }

  /**
   * 供 `preview:save-renderer-thumbnail` 通知当前正在后台补图的文件已完成保存
   */
  public notifyThumbnailSaved(filePath: string): void {
    const key = normalizePathKey(filePath)
    if (this.activePathKey === key && this.activeCaptureResolver) {
      const resolve = this.activeCaptureResolver
      this.activeCaptureResolver = null
      resolve(true)
    }
  }

  private disposeEpoch = 0

  public getStatus(): { running: boolean; queued: number } {
    return { running: this.running, queued: this.queue.length }
  }

  public stop(): void {
    this.dispose()
  }

  public dispose(): void {
    this.disposeEpoch += 1
    this.queue = []
    this.enqueuedKeys.clear()
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    this.clearPendingBroadcastTimers()
    if (this.hiddenWin && !this.hiddenWin.isDestroyed()) {
      this.hiddenWin.destroy()
    }
    this.hiddenWin = null
  }

  /** 清空所有挂起的缩略图/目录广播节流定时器 */
  private clearPendingBroadcastTimers(): void {
    for (const state of this.dirBroadcastStates.values()) {
      if (state.debounceTimer) clearTimeout(state.debounceTimer)
      if (state.maxWaitTimer) clearTimeout(state.maxWaitTimer)
    }
    this.dirBroadcastStates.clear()
    if (this.thumbnailUpdateTimer) {
      clearTimeout(this.thumbnailUpdateTimer)
      this.thumbnailUpdateTimer = null
    }
    this.pendingThumbnailUpdates.clear()
  }

  /** 供单测检查当前挂起的广播定时器数量 */
  public getPendingBroadcastTimerCount(): number {
    let count = this.thumbnailUpdateTimer ? 1 : 0
    for (const state of this.dirBroadcastStates.values()) {
      if (state.debounceTimer) count += 1
      if (state.maxWaitTimer) count += 1
    }
    return count
  }

  private scheduleIdleDestroy(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      if (
        !this.running &&
        this.queue.length === 0 &&
        this.hiddenWin &&
        !this.hiddenWin.isDestroyed()
      ) {
        logger.debug(
          LogCategory.FILE_PROCESSOR,
          '[RendererThumbBackfill] 队列空闲，销毁隐藏渲染窗口释放内存'
        )
        this.hiddenWin.destroy()
        this.hiddenWin = null
      }
    }, IDLE_DESTROY_MS)
  }

  private ensureHiddenWindow(): BrowserWindow {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    if (this.hiddenWin && !this.hiddenWin.isDestroyed()) {
      return this.hiddenWin
    }

    const preloadPath = resolveSnapshotPreloadPath(__dirname)
    if (!fsSync.existsSync(preloadPath)) {
      logger.error(
        LogCategory.FILE_PROCESSOR,
        `[RendererThumbBackfill] 隐藏窗口 preload 脚本不存在: ${preloadPath}`
      )
    }

    const win = new BrowserWindow({
      width: 640,
      height: 640,
      show: false,
      paintWhenInitiallyHidden: true,
      frame: false,
      skipTaskbar: true,
      focusable: false,
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
        additionalArguments: [
          `--is-packaged=${app.isPackaged}`,
          `--app-region=${process.env.APP_REGION || 'intl'}`,
          ...getCachedPerfFlagsArguments(getWorktreeInfo()?.userDataDir || app.getPath('userData'))
        ]
      }
    })
    win.setMenu(null)
    win.on('closed', () => {
      if (this.hiddenWin === win) this.hiddenWin = null
    })
    this.hiddenWin = win
    return win
  }

  private checkIsUserPaused(): boolean {
    if (this.runtimeDeps.isUserPaused) {
      return this.runtimeDeps.isUserPaused()
    }
    return false
  }

  private checkIsMainQueueActive(): boolean {
    if (this.runtimeDeps.isMainQueueActive) {
      return this.runtimeDeps.isMainQueueActive()
    }
    return false
  }

  private async clearCooldownForMissingThumbnail(
    workspaceId: number,
    workspaceFileIds: number[]
  ): Promise<void> {
    if (!Number.isFinite(workspaceId) || workspaceFileIds.length === 0) return
    if (this.runtimeDeps.clearRecoveryCooldown) {
      this.runtimeDeps.clearRecoveryCooldown(workspaceId, workspaceFileIds, {
        reasonFilter: 'missing_thumbnail'
      })
      return
    }
    try {
      const { idleBackfillCoordinator } = await import('../system/idle-backfill-coordinator')
      idleBackfillCoordinator.clearRecoveryCooldown(workspaceId, workspaceFileIds, {
        reasonFilter: 'missing_thumbnail'
      })
    } catch {
      // ignore if coordinator not available
    }
  }

  private async notifyCoordinatorDrained(workspaceId: number): Promise<void> {
    if (!Number.isFinite(workspaceId)) return
    if (this.runtimeDeps.scheduleOnMainQueueIdle) {
      this.runtimeDeps.scheduleOnMainQueueIdle(workspaceId, 'renderer_thumb_drained')
      return
    }
    try {
      const { idleBackfillCoordinator } = await import('../system/idle-backfill-coordinator')
      idleBackfillCoordinator.scheduleOnMainQueueIdle(workspaceId, 'renderer_thumb_drained')
    } catch {
      // ignore if coordinator not available
    }
  }

  private async drain(): Promise<void> {
    if (this.running || this.pausedByVramLease) return
    this.running = true
    const succeededByWorkspace = new Map<number, Set<number>>()
    const discardedByWorkspace = new Map<number, Set<number>>()
    try {
      while (this.queue.length > 0 && !this.pausedByVramLease) {
        const task = this.queue.shift()!
        const key = normalizePathKey(task.filePath)
        const origin = task.origin ?? 'manual'
        // D-9 统一暂停门控：auto 任务在用户暂停期间同步丢弃并清理冷却，manual 任务照常放行
        if (origin === 'auto' && this.checkIsUserPaused()) {
          this.enqueuedKeys.delete(key)
          if (
            typeof task.workspaceId === 'number' &&
            Number.isFinite(task.workspaceId) &&
            typeof task.workspaceFileId === 'number' &&
            Number.isFinite(task.workspaceFileId)
          ) {
            let set = discardedByWorkspace.get(task.workspaceId)
            if (!set) {
              set = new Set<number>()
              discardedByWorkspace.set(task.workspaceId, set)
            }
            set.add(task.workspaceFileId)
          }
          continue
        }
        try {
          const outcome = await this.processOne(task, key)
          if (
            outcome.succeeded &&
            typeof outcome.workspaceId === 'number' &&
            Number.isFinite(outcome.workspaceId) &&
            typeof outcome.workspaceFileId === 'number' &&
            Number.isFinite(outcome.workspaceFileId)
          ) {
            let set = succeededByWorkspace.get(outcome.workspaceId)
            if (!set) {
              set = new Set<number>()
              succeededByWorkspace.set(outcome.workspaceId, set)
            }
            set.add(outcome.workspaceFileId)
          }
        } catch (err) {
          this.failedKeys.add(key)
          logger.warn(
            LogCategory.FILE_PROCESSOR,
            `[RendererThumbBackfill] 后台补图失败 (${task.filePath}):`,
            err
          )
        } finally {
          this.enqueuedKeys.delete(key)
          this.activePathKey = null
          this.activeCaptureResolver = null
        }
      }
    } finally {
      this.running = false
      this.scheduleIdleDestroy()

      // 用户暂停丢弃的 auto 任务：精确清掉 missing_thumbnail 冷却并记 info 日志，不发 renderer_thumb_drained
      if (discardedByWorkspace.size > 0) {
        for (const [wsId, idSet] of discardedByWorkspace.entries()) {
          const ids = Array.from(idSet)
          await this.clearCooldownForMissingThumbnail(wsId, ids)
          logger.info(
            LogCategory.FILE_PROCESSOR,
            `[RendererThumbBackfill] 用户暂停期间同步丢弃 ${ids.length} 条自动渲染补图任务并清理冷却 (workspaceId=${wsId})`
          )
        }
      }

      // 拉取式回流（#303）：仅对真正成功的任务精确清理 missing_thumbnail 冷却，
      // 并在主队列空闲时通知 IdleBackfillCoordinator 走 2500ms 防抖重新评估（禁止直调 addItems）
      if (succeededByWorkspace.size > 0) {
        for (const [wsId, idSet] of succeededByWorkspace.entries()) {
          const ids = Array.from(idSet)
          await this.clearCooldownForMissingThumbnail(wsId, ids)
          if (!this.checkIsMainQueueActive()) {
            await this.notifyCoordinatorDrained(wsId)
          }
        }
      }
    }
  }

  private async processOne(
    task: RendererThumbnailBackfillTask,
    key: string
  ): Promise<{ succeeded: boolean; workspaceId?: number; workspaceFileId?: number }> {
    // 确认源文件存在
    try {
      await fs.access(task.filePath)
    } catch {
      return { succeeded: false }
    }

    // 确认数据库指纹与是否已存在缩略图
    const db = databaseService.db
    let fingerprint = task.fileFingerprint || null
    let workspaceId = task.workspaceId
    let workspaceFileId = task.workspaceFileId
    if (db && (!fingerprint || workspaceId === undefined || workspaceFileId === undefined)) {
      const row = db
        .prepare(
          `SELECT id, workspace_id, file_fingerprint, thumbnail_path FROM workspace_files WHERE path = ? LIMIT 1`
        )
        .get(task.filePath) as
        | {
            id: number
            workspace_id: number
            file_fingerprint: string | null
            thumbnail_path: string | null
          }
        | undefined
      if (row) {
        if (workspaceFileId === undefined) workspaceFileId = row.id
        if (workspaceId === undefined) workspaceId = row.workspace_id
        if (!fingerprint) {
          if (row.thumbnail_path) return { succeeded: false }
          fingerprint = row.file_fingerprint || null
        }
      }
    }
    if (!fingerprint || typeof fingerprint !== 'string') return { succeeded: false }
    if (workspaceId === undefined || workspaceFileId === undefined) return { succeeded: false }

    const verifyFingerprintStillMatches = (): boolean => {
      if (!db) return true
      const current = db
        .prepare(`SELECT file_fingerprint FROM workspace_files WHERE id = ? LIMIT 1`)
        .get(workspaceFileId) as { file_fingerprint: string | null } | undefined
      if (!current || typeof current.file_fingerprint !== 'string' || !current.file_fingerprint) {
        return false
      }
      return current.file_fingerprint === fingerprint
    }

    const existing = await thumbnailService.hasThumbnail(undefined, fingerprint)
    if (existing.exists) {
      if (!verifyFingerprintStillMatches()) {
        logger.debug(
          LogCategory.FILE_PROCESSOR,
          `[RendererThumbBackfill] 源文件指纹已变化，跳过 CAS 回写: ${path.basename(task.filePath)}`
        )
        return { succeeded: false }
      }
      if (db) {
        const res = db
          .prepare(
            `UPDATE workspace_files SET thumbnail_path = ? WHERE id = ? AND file_fingerprint = ? AND (thumbnail_path IS NULL OR thumbnail_path = '')`
          )
          .run(existing.absolutePath, workspaceFileId, fingerprint)
        if (res.changes > 0) {
          await this.broadcastThumbnailReady(
            task.filePath,
            fingerprint,
            existing.absolutePath,
            null
          )
        }
      }
      return { succeeded: true, workspaceId, workspaceFileId }
    }

    const win = this.ensureHiddenWindow()
    this.activePathKey = key

    const rendererUrl = process.env['ELECTRON_RENDERER_URL']
    const query = `?path=${encodeURIComponent(task.filePath)}&snapshotMode=1`
    const previewUrl = rendererUrl
      ? `${rendererUrl.replace(/\/+$/, '')}/preview.html${query}`
      : buildAppProtocolUrl('preview.html', query)

    const savedByRendererPromise = new Promise<boolean>(resolve => {
      this.activeCaptureResolver = resolve
    })

    let timeoutTimer: NodeJS.Timeout | null = null
    let probeStopped = false
    try {
      const startedAt = Date.now()
      const timeoutPromise = new Promise<'timeout'>(resolve => {
        timeoutTimer = setTimeout(() => resolve('timeout'), PER_FILE_TIMEOUT_MS)
      })

      const loadResult = await Promise.race([
        win.loadURL(previewUrl).then(() => 'loaded' as const),
        timeoutPromise
      ])
      if (loadResult === 'timeout' || win.isDestroyed()) {
        this.failedKeys.add(key)
        return { succeeded: false }
      }

      const sharpMod = await import('sharp')
      const sharpFn = ((sharpMod as any).default ?? sharpMod) as any

      // 优先等待渲染器主动回写；同时轮询 DOM 就绪/错误状态，并对候选截帧做像素方差/熵校验，
      // 严禁对加载中、报错占位页或 WASM 尚未绘出模型的空白 <canvas> 落盘。
      const readinessPromise = (async (): Promise<{
        outcome: 'ready_for_capture' | 'abort_error'
        detail?: string
        pngBuffer?: Buffer
      }> => {
        while (!probeStopped && !win.isDestroyed()) {
          const probe = await this.probeSnapshotDom(win)
          const elapsed = Date.now() - startedAt
          const decision = evaluateSnapshotProbe(probe, elapsed)
          if (decision === 'abort_error') {
            return {
              outcome: 'abort_error',
              detail:
                probe?.detail || (probe?.hasErrorText ? 'error UI detected' : 'renderer error')
            }
          }
          if (decision === 'capture') {
            await new Promise(r => setTimeout(r, SNAPSHOT_READY_PAINT_DELAY_MS))
            if (probeStopped || win.isDestroyed()) {
              return { outcome: 'abort_error', detail: 'stopped' }
            }
            const recheck = await this.probeSnapshotDom(win)
            if (recheck && (recheck.status === 'error' || recheck.hasErrorText)) {
              return { outcome: 'abort_error', detail: recheck.detail || 'late error UI' }
            }
            if (recheck && (recheck.hasSpinner || !recheck.hasRenderableMedia)) {
              continue
            }
            const rect = recheck?.mediaRect ?? probe?.mediaRect ?? null
            const captureRect =
              rect && rect.width >= 64 && rect.height >= 64
                ? {
                    x: Math.max(0, Math.floor(rect.x)),
                    y: Math.max(0, Math.floor(rect.y)),
                    width: Math.max(64, Math.floor(rect.width)),
                    height: Math.max(64, Math.floor(rect.height))
                  }
                : undefined
            const captured = captureRect
              ? await win.webContents.capturePage(captureRect)
              : await win.webContents.capturePage()
            if (!captured || captured.isEmpty()) {
              await new Promise(r => setTimeout(r, 500))
              continue
            }
            const candidatePng = captured.toPNG()
            try {
              const stats = await sharpFn(candidatePng).stats()
              if (isCaptureLikelyBlank(stats)) {
                // 画布尚为空白/纯底色（如 occt-import-js WASM 仍在三角化 STEP 模型），继续等待
                await new Promise(r => setTimeout(r, 500))
                continue
              }
            } catch {
              // stats 读取异常时继续走落盘流程
            }
            return {
              outcome: 'ready_for_capture',
              pngBuffer: candidatePng
            }
          }
          await new Promise(r => setTimeout(r, SNAPSHOT_PROBE_INTERVAL_MS))
        }
        return { outcome: 'abort_error', detail: 'window destroyed' }
      })()

      const raceFirst = await Promise.race([
        savedByRendererPromise.then(() => ({ outcome: 'saved' as const })),
        readinessPromise,
        timeoutPromise.then(() => ({ outcome: 'timeout' as const }))
      ])
      probeStopped = true

      if (raceFirst.outcome === 'saved') {
        if (!verifyFingerprintStillMatches()) {
          logger.debug(
            LogCategory.FILE_PROCESSOR,
            `[RendererThumbBackfill] 渲染器回写完成但源文件指纹已变化，放弃回流触发: ${path.basename(task.filePath)}`
          )
          return { succeeded: false }
        }
        logger.info(
          LogCategory.FILE_PROCESSOR,
          `[RendererThumbBackfill] 渲染器主动回写补图成功: ${path.basename(task.filePath)}`
        )
        return { succeeded: true, workspaceId, workspaceFileId }
      }

      if (raceFirst.outcome === 'abort_error') {
        logger.warn(
          LogCategory.FILE_PROCESSOR,
          `[RendererThumbBackfill] 渲染失败，已拦截错误页截帧: ${path.basename(task.filePath)} (${raceFirst.detail || 'unknown'})`
        )
        this.failedKeys.add(key)
        return { succeeded: false }
      }

      if (raceFirst.outcome === 'timeout' || win.isDestroyed()) {
        logger.warn(
          LogCategory.FILE_PROCESSOR,
          `[RendererThumbBackfill] 渲染超时未就绪，放弃截帧避免保存空白/加载页: ${path.basename(task.filePath)}`
        )
        this.failedKeys.add(key)
        return { succeeded: false }
      }

      // 兜底：使用已通过空白帧校验的画布截帧压缩落盘
      const pngBuffer = raceFirst.outcome === 'ready_for_capture' ? raceFirst.pngBuffer : undefined
      if (!pngBuffer || pngBuffer.length === 0) {
        this.failedKeys.add(key)
        return { succeeded: false }
      }
      if (!verifyFingerprintStillMatches()) {
        logger.debug(
          LogCategory.FILE_PROCESSOR,
          `[RendererThumbBackfill] 截帧完成但源文件指纹已变化，静默丢弃: ${path.basename(task.filePath)}`
        )
        return { succeeded: false }
      }
      const outputPath = await thumbnailService.ensureThumbnailPathForFingerprint(fingerprint)
      await sharpFn(pngBuffer)
        .resize(SNAPSHOT_SIZE, SNAPSHOT_SIZE, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 85 })
        .toFile(outputPath)

      thumbnailService.clearNegativeCache()

      if (db) {
        const res = db
          .prepare(
            `UPDATE workspace_files SET thumbnail_path = ? WHERE id = ? AND file_fingerprint = ?`
          )
          .run(outputPath, workspaceFileId, fingerprint)
        if (res.changes === 0) {
          return { succeeded: false }
        }
      }

      await this.broadcastThumbnailReady(task.filePath, fingerprint, outputPath, win)

      logger.info(
        LogCategory.FILE_PROCESSOR,
        `[RendererThumbBackfill] 后台截帧补图成功: ${path.basename(task.filePath)}`
      )
      return { succeeded: true, workspaceId, workspaceFileId }
    } finally {
      probeStopped = true
      if (timeoutTimer) clearTimeout(timeoutTimer)
    }
  }

  private async probeSnapshotDom(win: BrowserWindow): Promise<SnapshotDomProbe | null> {
    if (win.isDestroyed()) return null
    try {
      const res = await win.webContents.executeJavaScript(
        `(() => {
          const status = (document.documentElement && document.documentElement.dataset && document.documentElement.dataset.snapshotStatus) || '';
          const detail = (document.documentElement && document.documentElement.dataset && document.documentElement.dataset.snapshotDetail) || '';
          const isVisible = (el) => {
            if (!el || !el.getBoundingClientRect) return false;
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return false;
            const style = window.getComputedStyle(el);
            return style.display !== 'none' && style.visibility !== 'hidden' && parseFloat(style.opacity || '1') > 0.05;
          };
          const detectSpinner = (root) => {
            if (!root || !root.querySelectorAll) return false;
            const candidates = root.querySelectorAll('.animate-spin, [role="progressbar"], [class*="spinner"], [class*="Spinner"], [class*="loading"], [class*="Loading"]');
            for (const el of candidates) {
              if (!isVisible(el)) continue;
              const cls = String(el.className || '');
              const rect = el.getBoundingClientRect();
              if (
                cls.includes('animate-spin') ||
                el.getAttribute('role') === 'progressbar' ||
                (rect.width <= 120 && rect.height <= 120)
              ) {
                return true;
              }
            }
            const all = root.querySelectorAll('*');
            for (const node of all) {
              if (node.shadowRoot && detectSpinner(node.shadowRoot)) return true;
            }
            return false;
          };
          const hasSpinner = detectSpinner(document);
          const collectText = (root) => {
            if (!root) return '';
            let out = root.body ? (root.body.innerText || '') : (root.textContent || '');
            if (root.querySelectorAll) {
              for (const node of root.querySelectorAll('*')) {
                if (node.shadowRoot) out += ' ' + collectText(node.shadowRoot);
              }
            }
            return out;
          };
          const bodyText = collectText(document);
          // 仅检测纯技术型桥接故障标识，禁止在业务逻辑中匹配自然语言中文错误文案；
          // 各预览组件已统一通过 documentElement.dataset.snapshotStatus = 'error' 上报结构化错误态。
          const hasErrorText = bodyText.includes('IPC unavailable');
          let bestRect = null;
          let bestArea = 0;
          const findLargestMedia = (root) => {
            if (!root || !root.querySelectorAll) return;
            const els = root.querySelectorAll('canvas, svg, img');
            for (const el of els) {
              if (!isVisible(el)) continue;
              const rect = el.getBoundingClientRect();
              if (rect.width >= 64 && rect.height >= 64) {
                const area = rect.width * rect.height;
                if (area > bestArea) {
                  bestArea = area;
                  bestRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
                }
              }
            }
            const all = root.querySelectorAll('*');
            for (const node of all) {
              if (node.shadowRoot) findLargestMedia(node.shadowRoot);
            }
          };
          findLargestMedia(document);
          return {
            status,
            detail,
            hasSpinner,
            hasErrorText,
            hasRenderableMedia: bestArea > 0,
            mediaRect: bestRect
          };
        })()`,
        true
      )
      return res as SnapshotDomProbe
    } catch {
      return null
    }
  }

  public async broadcastThumbnailReady(
    filePath: string,
    fingerprint: string,
    thumbnailPath: string,
    excludeWin: BrowserWindow | null
  ): Promise<void> {
    // 1. thumbnail-updated：保持单条 Payload 兼容，按 100ms 窗口去重同指纹后分帧发射
    const dedupKey = fingerprint || normalizePathKey(filePath)
    this.pendingThumbnailUpdates.set(dedupKey, {
      payload: {
        filePath,
        fileFingerprint: fingerprint,
        thumbnailPath
      },
      excludeWin
    })
    if (!this.thumbnailUpdateTimer) {
      this.thumbnailUpdateTimer = setTimeout(() => {
        this.flushPendingThumbnailUpdates()
      }, THUMBNAIL_UPDATE_DEDUP_WINDOW_MS)
    }

    // 2. directory-files-updated：按 parentDir 维护 250ms 防抖 + maxWait = 1000ms，
    //    并在窗口尾部合并触发 1 次 workspaceRuntimeContextService.notifyChanged
    const parentDir = path.dirname(filePath)
    const dirKey = normalizePathKey(parentDir)
    let state = this.dirBroadcastStates.get(dirKey)
    if (!state) {
      state = {
        parentDir,
        excludeWin,
        debounceTimer: null,
        maxWaitTimer: null
      }
      this.dirBroadcastStates.set(dirKey, state)
    } else {
      state.parentDir = parentDir
      state.excludeWin = excludeWin
    }

    if (state.debounceTimer) {
      clearTimeout(state.debounceTimer)
    }
    state.debounceTimer = setTimeout(() => {
      void this.flushDirectoryBroadcast(dirKey)
    }, DIR_BROADCAST_DEBOUNCE_MS)

    if (!state.maxWaitTimer) {
      state.maxWaitTimer = setTimeout(() => {
        void this.flushDirectoryBroadcast(dirKey)
      }, DIR_BROADCAST_MAX_WAIT_MS)
    }
  }

  private flushPendingThumbnailUpdates(): void {
    this.thumbnailUpdateTimer = null
    if (this.pendingThumbnailUpdates.size === 0) return
    const entries = Array.from(this.pendingThumbnailUpdates.values())
    this.pendingThumbnailUpdates.clear()
    const windows = BrowserWindow.getAllWindows()
    for (const entry of entries) {
      for (const w of windows) {
        if (!w.isDestroyed() && w !== entry.excludeWin) {
          w.webContents.send('thumbnail-updated', entry.payload)
        }
      }
    }
  }

  private async flushDirectoryBroadcast(dirKey: string): Promise<void> {
    const state = this.dirBroadcastStates.get(dirKey)
    if (!state) return
    if (state.debounceTimer) {
      clearTimeout(state.debounceTimer)
      state.debounceTimer = null
    }
    if (state.maxWaitTimer) {
      clearTimeout(state.maxWaitTimer)
      state.maxWaitTimer = null
    }
    this.dirBroadcastStates.delete(dirKey)

    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed() && w !== state.excludeWin) {
        w.webContents.send('directory-files-updated', state.parentDir)
      }
    }
    const epoch = this.disposeEpoch
    try {
      const { workspaceRuntimeContextService } =
        await import('../system/workspace-runtime-context-service')
      if (this.disposeEpoch !== epoch) {
        return
      }
      workspaceRuntimeContextService.notifyChanged('renderer_thumbnail_backfilled')
    } catch (err) {
      logger.debug(
        LogCategory.FILE_PROCESSOR,
        '[RendererThumbBackfill] workspaceRuntimeContextService 未就绪，跳过通知:',
        err
      )
    }
  }
}

export const rendererThumbnailBackfillService = new RendererThumbnailBackfillService()
