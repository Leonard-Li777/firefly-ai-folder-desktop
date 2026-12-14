/**
 * ModularResourceService 资源级 Singleflight 下载协调器与 RAII 归档租约 (Ticket 09 / #200)
 *
 * 单一写入者职责：
 * 1. 独占管理资源级 Singleflight（复合键 `${rootGenSnapshot}:${resourceId}`），消除散落写入；
 * 2. 显式状态机 `ACTIVE → SETTLED | FAILED | ABORTED → EVICTED` 与逐订阅者幂等 RAII `DownloadLease`；
 * 3. `SETTLED && archiveHolders.size > 0` 时新订阅者直接登记 `archiveHolders` 复用既有归档，严禁覆盖确定性 `archivePath`；
 * 4. 归零时先同步 `fs.renameSync(archivePath, archivePath + '.del-' + evictToken)`，再同步置 `EVICTED` 摘键，最后异步 `unlink`，彻底消除 `unlink` TOCTOU；
 * 5. 保留确定性 `archivePath` 与 `${archivePath}.part` 4MiB 断点续传，不引入随机 nonce；
 * 6. 严格遵守单向锁序：`topologyCoordinator(全局锁) → flightMap`（Phase 2 回调内严禁同步抢全局锁）。
 *
 * @doc-anchor: docs/specs/batch2-9-todos-remediation-spec.md
 */

import * as fs from 'fs'
import * as path from 'path'
import {
  logger,
  LogCategory,
  BUILTIN_PLUGIN_CATALOG_META,
  type BuiltinSharedResourceId
} from '@firefly/shared'
import type {
  ModularResourceDao,
  ResourceDownloadRecord
} from '../database/dao/modular-resource-dao'
import { checkDiskSpace, type VerifiedDownloadResult } from '../system/file-download-service'
import { resolveAppRegion } from '../../main/worktree-env'
import type {
  BuiltinModuleView,
  CatalogResourceSpec,
  ModuleDownloadProgressEvent
} from '../system/types'

export type DownloadFlightState = 'ACTIVE' | 'SETTLED' | 'FAILED' | 'ABORTED' | 'EVICTED'

export interface DownloadedArchiveArtifact {
  readonly resourceId: string
  readonly assetName: string
  readonly archivePath: string
  readonly partPath: string
  readonly rootGenSnapshot: number
  readonly result: VerifiedDownloadResult
  readonly hadPartBefore: boolean
}

export interface DownloadLease {
  readonly key: string
  readonly artifact: DownloadedArchiveArtifact
  /** 幂等（exactly-once）：从 archiveHolders 摘除，归零时触发安全 renameSync + 同步摘键 + 异步 unlink */
  release(): void
}

export interface InFlightResourceDownload {
  key: string
  rootGenSnapshot: number
  resourceId: string
  archivePath: string
  partPath: string
  state: DownloadFlightState
  promise: Promise<DownloadedArchiveArtifact>
  artifact?: DownloadedArchiveArtifact
  activeDownloaders: Set<symbol>
  archiveHolders: Set<symbol>
  abortController: AbortController
  progressSubscribers: Set<(event: ModuleDownloadProgressEvent) => void>
}

export interface ModuleInstallFlightEntry {
  promise: Promise<BuiltinModuleView>
  token: symbol
  cancel: () => void
}

export interface AcquireDownloadLeaseOptions {
  rootGenSnapshot: number
  resourceId: string
  archivePath: string
  partPath: string
  cancelSignal?: AbortSignal
  onProgress?: (event: ModuleDownloadProgressEvent) => void
  executeDownload: (ctx: {
    signal: AbortSignal
    emitProgress: (event: ModuleDownloadProgressEvent) => void
  }) => Promise<DownloadedArchiveArtifact>
}

export interface ResourceDownloadLeaseRequest {
  moduleId: string
  task: ResourceDownloadRecord
  spec: CatalogResourceSpec
  rootGenSnapshot: number
  archivePath: string
  partPath: string
  targetAbsDir: string
  cancelSignal?: AbortSignal
  onProgress?: (event: ModuleDownloadProgressEvent) => void
}

export const DOWNLOAD_CANCELLED_ERROR_CODE = 'DOWNLOAD_CANCELLED'

export function createDownloadCancelledError(scope: string): Error {
  const err = new Error(`${DOWNLOAD_CANCELLED_ERROR_CODE}: ${scope}`)
  ;(err as any).code = DOWNLOAD_CANCELLED_ERROR_CODE
  return err
}

export function isDownloadCancelledError(err: unknown): boolean {
  if (!err) return false
  const anyErr = err as any
  if (anyErr.code === DOWNLOAD_CANCELLED_ERROR_CODE || anyErr.name === 'AbortError') {
    return true
  }
  const msg = typeof anyErr.message === 'string' ? anyErr.message : String(err)
  return msg.includes(DOWNLOAD_CANCELLED_ERROR_CODE) || msg.includes('DOWNLOAD_ABORTED')
}

/**
 * 资源级 Singleflight 协调器（单一写入者）
 */
export class ResourceDownloadFlightCoordinator {
  private readonly flightMap = new Map<string, InFlightResourceDownload>()
  private evictSeq = 0

  public buildKey(rootGenSnapshot: number, resourceId: string): string {
    return `${rootGenSnapshot}:${resourceId}`
  }

  public getFlight(key: string): InFlightResourceDownload | undefined {
    return this.flightMap.get(key)
  }

  public getActiveFlightCount(): number {
    return this.flightMap.size
  }

  /**
   * 查询指定资源在当前进程中是否存在尚未终结的在飞下载/提交任务（ACTIVE 或 SETTLED）
   */
  public hasActiveFlightForResource(resourceId: string): boolean {
    for (const flight of this.flightMap.values()) {
      if (
        flight.resourceId === resourceId &&
        (flight.state === 'ACTIVE' || flight.state === 'SETTLED')
      ) {
        return true
      }
    }
    return false
  }

  /**
   * 根目录切换提交时调用（必须在 topologyCoordinator 锁内调用，严守 topologyCoordinator → flightMap 锁序）：
   * 中止所有旧世代活跃 flight。
   */
  public abortOlderGenerations(newGeneration: number): void {
    for (const flight of this.flightMap.values()) {
      if (flight.rootGenSnapshot < newGeneration && flight.state === 'ACTIVE') {
        flight.state = 'ABORTED'
        flight.abortController.abort()
      }
    }
  }

  /**
   * 获取资源下载的幂等 RAII 归档租约：
   * - `ACTIVE`: 加入在途下载并共享单条 HTTP 流；
   * - `SETTLED && archiveHolders.size > 0`: 直接登记 `archiveHolders` 复用既有归档，严禁覆盖路径；
   * - `FAILED | ABORTED`: 严禁复用，同步摘键进入 `EVICTED` 后新建 Flight。
   */
  public async acquireDownloadLease(opts: AcquireDownloadLeaseOptions): Promise<DownloadLease> {
    if (opts.cancelSignal?.aborted) {
      throw createDownloadCancelledError(opts.resourceId)
    }

    const key = this.buildKey(opts.rootGenSnapshot, opts.resourceId)
    const subscriberId = Symbol(`dl-sub:${opts.resourceId}`)

    let existing = this.flightMap.get(key)
    if (existing) {
      if (
        existing.state === 'FAILED' ||
        existing.state === 'ABORTED' ||
        existing.state === 'EVICTED'
      ) {
        // 严禁复用失败/中止条目；同步摘键进入 EVICTED 后允许新建重试
        existing.state = 'EVICTED'
        if (this.flightMap.get(key) === existing) {
          this.flightMap.delete(key)
        }
        existing = undefined
      } else if (existing.state === 'SETTLED') {
        if (existing.archiveHolders.size > 0 && existing.artifact) {
          // v1.7 核心不变量：原 Flight 仍是确定性 archivePath 唯一所有者，直接复用既有归档并签发新租约
          const settledFlight = existing
          const settledArtifact = existing.artifact
          settledFlight.archiveHolders.add(subscriberId)
          let released = false
          return {
            key: settledFlight.key,
            artifact: settledArtifact,
            release: () => {
              if (released) return
              released = true
              settledFlight.archiveHolders.delete(subscriberId)
              this.tryEvictFlight(settledFlight)
            }
          }
        }
        // 防御性清理零持有者的 SETTLED 条目
        this.tryEvictFlight(existing)
        existing = undefined
      }
    }

    let flight: InFlightResourceDownload
    if (existing && existing.state === 'ACTIVE') {
      flight = existing
      flight.activeDownloaders.add(subscriberId)
      flight.archiveHolders.add(subscriberId)
      if (opts.onProgress) {
        flight.progressSubscribers.add(opts.onProgress)
      }
    } else {
      const abortController = new AbortController()
      const progressSubscribers = new Set<(event: ModuleDownloadProgressEvent) => void>()
      if (opts.onProgress) {
        progressSubscribers.add(opts.onProgress)
      }

      const emitProgress = (event: ModuleDownloadProgressEvent): void => {
        for (const cb of Array.from(progressSubscribers)) {
          try {
            cb(event)
          } catch (cbErr) {
            logger.warn(LogCategory.SYSTEM, `[DownloadFlight] 进度订阅回调异常 (${key}):`, cbErr)
          }
        }
      }

      let createdFlight!: InFlightResourceDownload
      const promise = Promise.resolve()
        .then(() =>
          opts.executeDownload({
            signal: abortController.signal,
            emitProgress
          })
        )
        .then(
          artifact => {
            if (createdFlight.state === 'ACTIVE') {
              if (abortController.signal.aborted) {
                createdFlight.state = 'ABORTED'
                throw createDownloadCancelledError(opts.resourceId)
              }
              createdFlight.artifact = artifact
              createdFlight.state = 'SETTLED'
            }
            return artifact
          },
          err => {
            if (createdFlight.state === 'ACTIVE') {
              createdFlight.state = abortController.signal.aborted ? 'ABORTED' : 'FAILED'
            }
            throw err
          }
        )
      // 防止所有订阅者提前取消退出后底层网络 promise reject 触发 UnhandledPromiseRejection
      promise.catch(() => {})

      createdFlight = {
        key,
        rootGenSnapshot: opts.rootGenSnapshot,
        resourceId: opts.resourceId,
        archivePath: opts.archivePath,
        partPath: opts.partPath,
        state: 'ACTIVE',
        promise,
        activeDownloaders: new Set([subscriberId]),
        archiveHolders: new Set([subscriberId]),
        abortController,
        progressSubscribers
      }
      flight = createdFlight
      this.flightMap.set(key, flight)
    }

    let leftDownload = false
    let released = false

    const releaseArchiveHolder = (): void => {
      if (released) return
      released = true
      flight.archiveHolders.delete(subscriberId)
      this.tryEvictFlight(flight)
    }

    const leaveDownloadPhase = (): void => {
      if (leftDownload) return
      leftDownload = true
      flight.activeDownloaders.delete(subscriberId)
      if (opts.onProgress) {
        flight.progressSubscribers.delete(opts.onProgress)
      }
      if (flight.state === 'ACTIVE' && flight.activeDownloaders.size === 0) {
        flight.state = 'ABORTED'
        flight.abortController.abort()
      }
      this.tryEvictFlight(flight)
    }

    let onCancelAbort: (() => void) | undefined
    try {
      const artifact = await new Promise<DownloadedArchiveArtifact>((resolve, reject) => {
        if (opts.cancelSignal?.aborted) {
          reject(createDownloadCancelledError(opts.resourceId))
          return
        }

        let settled = false
        const cleanupCancel = (): void => {
          if (onCancelAbort && opts.cancelSignal) {
            opts.cancelSignal.removeEventListener('abort', onCancelAbort)
            onCancelAbort = undefined
          }
        }

        if (opts.cancelSignal) {
          onCancelAbort = () => {
            if (settled) return
            settled = true
            cleanupCancel()
            leaveDownloadPhase()
            releaseArchiveHolder()
            reject(createDownloadCancelledError(opts.resourceId))
          }
          opts.cancelSignal.addEventListener('abort', onCancelAbort, { once: true })
        }

        flight.promise.then(
          val => {
            if (settled) return
            settled = true
            cleanupCancel()
            resolve(val)
          },
          err => {
            if (settled) return
            settled = true
            cleanupCancel()
            reject(err)
          }
        )
      })

      leaveDownloadPhase()

      if (opts.cancelSignal?.aborted || flight.state === 'ABORTED') {
        releaseArchiveHolder()
        throw createDownloadCancelledError(opts.resourceId)
      }

      return {
        key: flight.key,
        artifact,
        release: releaseArchiveHolder
      }
    } catch (err) {
      if (onCancelAbort && opts.cancelSignal) {
        opts.cancelSignal.removeEventListener('abort', onCancelAbort)
        onCancelAbort = undefined
      }
      leaveDownloadPhase()
      releaseArchiveHolder()
      throw err
    }
  }

  /**
   * 防 unlink 文件系统 TOCTOU 摘键协议：
   * 仅当 activeDownloaders 与 archiveHolders 全部归零时原子执行：
   * ① 已完成归档先同步 renameSync(archivePath, archivePath + '.del-' + evictToken)（保留 .part 供 4MiB 续传）；
   * ② 置 EVICTED 并同步 flightMap.delete(key)；
   * ③ 异步 fs.promises.unlink(renamedPath)（忽略 ENOENT）。
   */
  private tryEvictFlight(flight: InFlightResourceDownload): void {
    if (flight.state === 'EVICTED') return
    if (flight.activeDownloaders.size > 0 || flight.archiveHolders.size > 0) return

    let renamedPath: string | null = null
    if (flight.state === 'SETTLED') {
      const evictToken = `${process.pid}-${Date.now()}-${++this.evictSeq}`
      const candidatePath = `${flight.archivePath}.del-${evictToken}`
      try {
        if (fs.existsSync(flight.archivePath)) {
          fs.renameSync(flight.archivePath, candidatePath)
          renamedPath = candidatePath
        }
      } catch (err: any) {
        if (err?.code !== 'ENOENT') {
          logger.warn(
            LogCategory.SYSTEM,
            `[DownloadFlight] 归档原子摘除 renameSync 告警 (${flight.key}):`,
            err
          )
        }
      }
    }

    flight.state = 'EVICTED'
    if (this.flightMap.get(flight.key) === flight) {
      this.flightMap.delete(flight.key)
    }

    if (renamedPath) {
      void fs.promises.unlink(renamedPath).catch((err: any) => {
        if (err?.code !== 'ENOENT') {
          logger.warn(
            LogCategory.SYSTEM,
            `[DownloadFlight] 异步清理 .del 归档失败 (${renamedPath}):`,
            err
          )
        }
      })
    }
  }
}

/**
 * 读取当前宿主的插件根目录代际号（默认 0）
 */
export function getPluginsRootGeneration(host: any): number {
  if (typeof host.pluginsRootGeneration !== 'number') {
    host.pluginsRootGeneration = 0
  }
  return host.pluginsRootGeneration
}

/**
 * 在 topologyCoordinator 全局锁内自增插件根目录代际号并中止旧世代在途下载 flight
 */
export function incrementPluginsRootGeneration(host: any): number {
  const nextGen = getPluginsRootGeneration(host) + 1
  host.pluginsRootGeneration = nextGen
  getDownloadFlightCoordinator(host).abortOlderGenerations(nextGen)
  return nextGen
}

/**
 * 获取/懒初始化模块级安装 Singleflight 表
 */
export function getModuleInstallFlights(host: any): Map<string, ModuleInstallFlightEntry> {
  if (!(host.moduleInstallFlights instanceof Map)) {
    host.moduleInstallFlights = new Map<string, ModuleInstallFlightEntry>()
  }
  return host.moduleInstallFlights
}

/**
 * 获取/懒初始化资源级 Singleflight 协调器（单一写入者）
 */
export function getDownloadFlightCoordinator(host: any): ResourceDownloadFlightCoordinator {
  if (!(host.downloadFlightCoordinator instanceof ResourceDownloadFlightCoordinator)) {
    host.downloadFlightCoordinator = new ResourceDownloadFlightCoordinator()
  }
  return host.downloadFlightCoordinator
}

/**
 * 查询当前进程中某资源是否存在活跃在飞下载（不触发懒初始化，零副作用）
 */
export function mrFlightHasActiveResourceDownload(host: any, resourceId: string): boolean {
  const coordinator = host?.downloadFlightCoordinator
  if (coordinator instanceof ResourceDownloadFlightCoordinator) {
    return coordinator.hasActiveFlightForResource(resourceId)
  }
  return false
}

/**
 * 收集资源的候选下载源（双轨调度 + 额外备选 URL，返回独立数组副本）
 */
export function resolveResourceCandidateUrls(
  task: ResourceDownloadRecord,
  spec: CatalogResourceSpec
): string[] {
  const isIntl = resolveAppRegion() === 'intl'
  const candidateUrls: string[] = []

  const builtinMeta =
    BUILTIN_PLUGIN_CATALOG_META[spec.resource_id as BuiltinSharedResourceId] ||
    BUILTIN_PLUGIN_CATALOG_META[task.resource_id as BuiltinSharedResourceId]

  const isOfficialPreset =
    Boolean(builtinMeta) &&
    (!spec.active_url || spec.active_url === builtinMeta.defaultActiveUrl) &&
    (!task.active_url || task.active_url === builtinMeta.defaultActiveUrl)

  if (isOfficialPreset && builtinMeta) {
    const assetName = builtinMeta.assetName || task.asset_name || spec.asset_name
    const shaTag = (task.expected_sha256 || spec.expected_sha256 || '').trim().slice(0, 8)
    const githubUrl =
      builtinMeta.defaultActiveUrl ||
      (assetName
        ? `https://github.com/Leonard-Li777/firefly-resources/releases/download/resources/${assetName}`
        : null)
    // R2 文件名以发布源（defaultActiveUrl）的文件名为准，避免 sensevoice-onnx / moss-tts 等沿用旧 assetName 导致 404
    let r2AssetName = assetName
    if (githubUrl) {
      try {
        const base = path.posix.basename(new URL(githubUrl).pathname)
        if (base.endsWith('.zip') || base.endsWith('.ffp')) {
          r2AssetName = base
        }
      } catch {}
    }
    const r2Url = r2AssetName
      ? `https://download.iocn.cn/firefly-resources/${r2AssetName}${shaTag ? `?v=${shaTag}` : ''}`
      : null

    // 双轨下载调度策略（对齐 engine 资源下载）：
    // - 国际版 (intl): 海外网络环境优先直连 GitHub Releases，若失败/超时平滑回退 R2 CDN；
    // - 国内版 (cn): 国内优先腾讯云 EdgeOne CDN 加速的 R2 镜像，若失败平滑回退 GitHub Releases。
    if (isIntl) {
      if (githubUrl) candidateUrls.push(githubUrl)
      if (r2Url && !candidateUrls.includes(r2Url)) candidateUrls.push(r2Url)
    } else {
      if (r2Url) candidateUrls.push(r2Url)
      if (githubUrl && !candidateUrls.includes(githubUrl)) candidateUrls.push(githubUrl)
    }
  } else {
    if (spec.active_url) candidateUrls.push(spec.active_url)
    if (task.active_url && !candidateUrls.includes(task.active_url)) {
      candidateUrls.push(task.active_url)
    }
  }

  // 收集额外的备选 URL（如有）
  const rawUrls: string[] = []
  if (task.active_url && !candidateUrls.includes(task.active_url)) rawUrls.push(task.active_url)
  if (spec.active_url && !candidateUrls.includes(spec.active_url)) rawUrls.push(spec.active_url)
  if (Array.isArray((spec as any).urls)) {
    for (const u of (spec as any).urls) {
      if (u && !rawUrls.includes(u) && !candidateUrls.includes(u)) rawUrls.push(u)
    }
  }
  if (Array.isArray((task as any).urls)) {
    for (const u of (task as any).urls) {
      if (u && !rawUrls.includes(u) && !candidateUrls.includes(u)) rawUrls.push(u)
    }
  }
  for (const u of rawUrls) {
    candidateUrls.push(u)
  }

  return Array.from(new Set(candidateUrls))
}

/**
 * Phase 2 无全局锁获取单资源下载租约：
 * - 经 ResourceDownloadFlightCoordinator 统一执行 Singleflight 与进度扇出；
 * - 保留 4MiB 固定块断点续传（使用确定性 archivePath，严禁混入随机 nonce）；
 * - 支持多源 CHECKSUM_MISMATCH 精准归因与快速切源；
 * - 绝不触碰目标插件物理目录（解压与落盘推迟至 Phase 3 全局锁内）。
 */
export async function mrFlightAcquireResourceDownloadLease(
  host: any,
  req: ResourceDownloadLeaseRequest
): Promise<DownloadLease> {
  const coordinator = getDownloadFlightCoordinator(host)
  const dao: ModularResourceDao = host.getDao()

  // 逐订阅者进度包装：为当前订阅模块独立更新 liveProgress 与触发 onProgress
  const subscriberProgress = (event: ModuleDownloadProgressEvent): void => {
    if (req.cancelSignal?.aborted) return
    const moduleScopedEvent: ModuleDownloadProgressEvent = {
      ...event,
      moduleId: req.moduleId
    }
    if (event.state === 'downloading') {
      host.recordDownloadProgress(
        req.moduleId,
        req.task.resource_id,
        event.downloadedBytes,
        event.percentage,
        event.speedBytesPerSec,
        event.isResumed
      )
    }
    req.onProgress?.(moduleScopedEvent)
  }

  return await coordinator.acquireDownloadLease({
    rootGenSnapshot: req.rootGenSnapshot,
    resourceId: req.task.resource_id,
    archivePath: req.archivePath,
    partPath: req.partPath,
    cancelSignal: req.cancelSignal,
    onProgress: subscriberProgress,
    executeDownload: async ({ signal, emitProgress }) => {
      const dedupedUrls = resolveResourceCandidateUrls(req.task, req.spec)
      if (dedupedUrls.length === 0) {
        dao.resources.markVerifiedSync(
          req.task.resource_id,
          false,
          undefined,
          'MISSING_ACTIVE_DOWNLOAD_URL'
        )
        throw new Error(`MISSING_ACTIVE_DOWNLOAD_URL: ${req.task.resource_id}`)
      }

      const hadPartBefore = fs.existsSync(req.partPath) && fs.statSync(req.partPath).size > 0
      const partDiskBytes = fs.existsSync(req.partPath) ? fs.statSync(req.partPath).size : 0
      const diskCheck = checkDiskSpace(req.targetAbsDir, {
        archiveBytes: req.task.expected_bytes,
        existingPartDiskBytes: partDiskBytes,
        maxUncompressedBytes: Math.round(req.task.expected_bytes * 1.5),
        isLocalPreset: false
      })
      if (!diskCheck.sufficient) {
        const errMsg = `ENOSPC: 磁盘剩余空间不足 (需要 ${(diskCheck.requiredBytes / 1024 / 1024).toFixed(1)}MB, 可用 ${(diskCheck.availableBytes / 1024 / 1024).toFixed(1)}MB)`
        dao.resources.markVerifiedSync(req.task.resource_id, false, undefined, errMsg)
        throw new Error(errMsg)
      }

      if (signal.aborted) {
        throw createDownloadCancelledError(req.task.resource_id)
      }

      host.flushProgress(req.task.resource_id, 'downloading', req.task.downloaded_bytes || 0)

      const isChecksumMismatchCode = (errorCode?: string): boolean =>
        errorCode === 'CHECKSUM_MISMATCH' || errorCode === 'SHA256_HASH_MISMATCH'

      const flightTaskId = `flight:${req.rootGenSnapshot}:${req.task.resource_id}`
      const onFlightAbort = (): void => {
        try {
          host.downloadService?.cancel?.(flightTaskId)
        } catch {}
      }
      signal.addEventListener('abort', onFlightAbort, { once: true })

      try {
        // 大文件（>4MiB）且存在可用 URL 时，默认优先启用固定 4MiB 块网格并发断点续传下载器
        const canUseFixedBlocks =
          typeof host.downloadService.downloadWithFixedBlocks === 'function' &&
          dedupedUrls.length > 0 &&
          req.task.expected_bytes > 4 * 1024 * 1024

        let result: VerifiedDownloadResult | null = null
        let lastChecksumError: VerifiedDownloadResult | null = null
        let failedChecksumUrl: string | undefined
        // 严禁挂载至 this 或模块级对象，仅限定在本次下载调用作用域内
        const checksumFailedUrls = new Set<string>()

        const fanOutProgress = (prog: {
          receivedBytes: number
          totalBytes?: number
          speed: number
        }): void => {
          const total = prog.totalBytes || req.task.expected_bytes || 1
          const pct = Math.min(92, Math.round((prog.receivedBytes / total) * 92))
          emitProgress({
            moduleId: req.moduleId,
            resourceId: req.task.resource_id,
            downloadedBytes: prog.receivedBytes,
            expectedBytes: total,
            percentage: pct,
            speedBytesPerSec: prog.speed,
            isResumed: hadPartBefore,
            state: 'downloading'
          })
        }

        if (canUseFixedBlocks) {
          logger.debug(
            LogCategory.SYSTEM,
            `[Download] 启用固定 4MiB 块网格并发断点续传下载器 (${req.task.resource_id}, expected: ${(req.task.expected_bytes / 1024 / 1024).toFixed(1)}MB, 候选源: ${dedupedUrls.length})`
          )
          try {
            result = await host.downloadService.downloadWithFixedBlocks({
              taskId: flightTaskId,
              assetId: req.task.resource_id,
              urls: [...dedupedUrls],
              destPath: req.archivePath,
              expectedBytes: req.task.expected_bytes,
              expectedSha256: req.task.expected_sha256,
              maxConcurrency: 8,
              maxInflightBlocks: 8,
              router: host.sourceRouter,
              transport: host.transport,
              signal,
              onProgress: fanOutProgress
            })
            if (signal.aborted) {
              throw createDownloadCancelledError(req.task.resource_id)
            }
            if (!result || !result.success) {
              if (result && isChecksumMismatchCode(result.errorCode)) {
                lastChecksumError = result
                if (result.failedUrl) {
                  failedChecksumUrl = result.failedUrl
                }
              }
              logger.warn(
                LogCategory.SYSTEM,
                `[Download] 并发分块下载未成功 (${req.task.resource_id}): ${result?.errorMessage || result?.errorCode}，平滑降级至单流重试下载...`
              )
              result = null
            }
          } catch (blockErr: any) {
            if (signal.aborted || isDownloadCancelledError(blockErr)) {
              throw createDownloadCancelledError(req.task.resource_id)
            }
            logger.warn(
              LogCategory.SYSTEM,
              `[Download] 并发分块下载异常 (${req.task.resource_id}): ${blockErr.message}，平滑降级至单流重试下载...`
            )
            result = null
          }
        }

        if (!result) {
          if (signal.aborted) {
            throw createDownloadCancelledError(req.task.resource_id)
          }

          let lastDownloadError: any = null
          let successfulResult: VerifiedDownloadResult | null = null

          const attemptSingleStream = async (
            currentUrl: string
          ): Promise<VerifiedDownloadResult> => {
            if (signal.aborted) {
              throw createDownloadCancelledError(req.task.resource_id)
            }
            return await host.downloadService.downloadWithVerification({
              taskId: flightTaskId,
              url: currentUrl,
              destPath: req.archivePath,
              expectedBytes: req.task.expected_bytes,
              expectedSha256: req.task.expected_sha256,
              etag: req.task.etag ?? undefined,
              transport: host.transport,
              onProgress: fanOutProgress
            })
          }

          if (dedupedUrls.length === 1) {
            const onlyUrl = dedupedUrls[0]
            if (lastChecksumError) {
              logger.warn(
                LogCategory.SYSTEM,
                `[Download] 单源并发分块校验失败，保留 1 次单流重试兜底 (${req.task.resource_id}): ${onlyUrl}`
              )
            } else {
              logger.debug(
                LogCategory.SYSTEM,
                `[Download] 尝试下载源 [1/1] (${req.task.resource_id}): ${onlyUrl}`
              )
            }
            try {
              const attempt = await attemptSingleStream(onlyUrl)
              if (signal.aborted) {
                throw createDownloadCancelledError(req.task.resource_id)
              }
              if (attempt && attempt.success) {
                successfulResult = attempt
              } else {
                if (attempt && isChecksumMismatchCode(attempt.errorCode)) {
                  lastChecksumError = attempt
                }
                const failReason = attempt?.errorMessage || attempt?.errorCode || '校验未通过'
                lastDownloadError = new Error(failReason)
                logger.warn(LogCategory.SYSTEM, `[Download] 源未成功 (${onlyUrl}): ${failReason}`)
              }
            } catch (downloadErr: any) {
              if (signal.aborted || isDownloadCancelledError(downloadErr)) {
                throw createDownloadCancelledError(req.task.resource_id)
              }
              lastDownloadError = downloadErr
              logger.warn(
                LogCategory.SYSTEM,
                `[Download] 源异常 (${onlyUrl}): ${downloadErr?.message || String(downloadErr)}`
              )
            }
          } else {
            if (failedChecksumUrl) {
              checksumFailedUrls.add(failedChecksumUrl)
              logger.warn(
                LogCategory.SYSTEM,
                `[Download] 源校验失败已证伪，切源跳过 (${req.task.resource_id}): ${failedChecksumUrl}`
              )
            }
            const reorderedUrls = dedupedUrls.filter(u => !checksumFailedUrls.has(u))

            for (let i = 0; i < reorderedUrls.length; i++) {
              if (signal.aborted) {
                throw createDownloadCancelledError(req.task.resource_id)
              }
              const currentUrl = reorderedUrls[i]
              if (checksumFailedUrls.has(currentUrl)) continue
              logger.debug(
                LogCategory.SYSTEM,
                `[Download] 尝试下载源 [${i + 1}/${reorderedUrls.length}] (${req.task.resource_id}): ${currentUrl}`
              )
              try {
                const attempt = await attemptSingleStream(currentUrl)
                if (signal.aborted) {
                  throw createDownloadCancelledError(req.task.resource_id)
                }
                if (attempt && attempt.success) {
                  successfulResult = attempt
                  break
                } else {
                  if (attempt && isChecksumMismatchCode(attempt.errorCode)) {
                    checksumFailedUrls.add(currentUrl)
                    lastChecksumError = attempt
                  }
                  const failReason = attempt?.errorMessage || attempt?.errorCode || '校验未通过'
                  lastDownloadError = new Error(failReason)
                  logger.warn(
                    LogCategory.SYSTEM,
                    `[Download] 源未成功 (${currentUrl}): ${failReason}${i < reorderedUrls.length - 1 ? '，平滑回退下一个备用源...' : ''}`
                  )
                }
              } catch (downloadErr: any) {
                if (signal.aborted || isDownloadCancelledError(downloadErr)) {
                  throw createDownloadCancelledError(req.task.resource_id)
                }
                lastDownloadError = downloadErr
                logger.warn(
                  LogCategory.SYSTEM,
                  `[Download] 源异常 (${currentUrl}): ${downloadErr?.message || String(downloadErr)}${i < reorderedUrls.length - 1 ? '，平滑回退下一个备用源...' : ''}`
                )
              }
            }
          }

          if (!successfulResult) {
            if (lastChecksumError) {
              if (lastDownloadError) {
                const fallbackReason =
                  lastDownloadError?.message ||
                  lastDownloadError?.errorMessage ||
                  lastDownloadError?.errorCode ||
                  String(lastDownloadError)
                logger.warn(
                  LogCategory.SYSTEM,
                  `[Download] 多源下载均失败 (${req.task.resource_id}): 校验失败=${lastChecksumError.errorMessage || lastChecksumError.errorCode}；备用源末次失败=${fallbackReason}`
                )
              }
              result = lastChecksumError
            } else {
              throw lastDownloadError || new Error(`所有可用下载源均失败: ${req.task.resource_id}`)
            }
          } else {
            result = successfulResult
          }
        }

        if (signal.aborted) {
          throw createDownloadCancelledError(req.task.resource_id)
        }

        if (result.etag || result.lastModified) {
          dao.resources.updateHeadersSync(req.task.resource_id, result.etag, result.lastModified)
        }

        if (!result.success) {
          const errMsg = result.errorMessage || result.errorCode || '资源下载或校验失败'
          host.flushProgress(req.task.resource_id, 'failed', result.finalBytes, errMsg)
          dao.resources.markVerifiedSync(
            req.task.resource_id,
            false,
            result.actualSha256 || undefined,
            errMsg
          )
          emitProgress({
            moduleId: req.moduleId,
            resourceId: req.task.resource_id,
            downloadedBytes: result.finalBytes,
            expectedBytes: req.task.expected_bytes,
            percentage: 0,
            speedBytesPerSec: 0,
            isResumed: Boolean(result.isResumed),
            state: 'failed',
            errorMessage: errMsg
          })
          throw new Error(errMsg)
        }

        return {
          resourceId: req.task.resource_id,
          assetName: req.task.asset_name,
          archivePath: req.archivePath,
          partPath: req.partPath,
          rootGenSnapshot: req.rootGenSnapshot,
          result,
          hadPartBefore
        }
      } finally {
        signal.removeEventListener('abort', onFlightAbort)
      }
    }
  })
}
