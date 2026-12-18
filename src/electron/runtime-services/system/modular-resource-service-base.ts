/**
 * 插件中心与资源下载生命周期协调器 (ModularResourceService)
 *
 * 作为深模块（Deep Module），将 BuiltinModuleDao、ResourceDownloadDao 与底层文件/网络原语
 * （三级探活拓扑、后备预置包直通、固定 4MiB 块网格断点续传、双轨源 AIMD 退避、
 * 启动期自愈与 IN-04 catalog_version 防回退）收拢在统一的高杠杆接口背后。
 *
 * @doc-anchor: docs/specs/plugin-download-multithread-hash-verify-and-preset-fallback-spec.md
 */

import * as fs from 'fs'
import * as path from 'path'
import { app as electronApp } from 'electron'
import type { Database } from 'better-sqlite3'
import {
  logger,
  LogCategory,
  BUILTIN_PLUGIN_CATALOG_META,
  buildResourceSpecFromCatalog,
  PluginPathResolver,
  READY_MARKER_FILENAME,
  LEGACY_READY_MARKER_PREFIX,
  computeDirectoryReadyDigest,
  writeReadyMarker,
  invalidateReadyMarkers,
  type BuiltinSharedResourceId
} from '@firefly/shared'
import {
  ModularResourceDao,
  type ResourceDownloadRecord,
  type ModuleInstallState,
  type PluginCapabilitySlot,
  type SlotPolicy,
  type BackendType,
  type EmbeddingEpochRecord,
  type DownloadState
} from '../database/dao/modular-resource-dao'
import {
  cleanupLegacyVocabBinSync,
  computeFileSha256Sync,
  getVisualVocabCatalogMeta,
  getVisualVocabEncoderId,
  hasLocalVisualVocabFiles,
  isVisualVocabPluginResource,
  verifyVisualVocabWithOmniCli,
  writePluginReadyMarkerWithVisualVocab,
  type ReloadAssetsFn,
  type VerifyVisualVocabFn
} from './visual-vocab-txn'
import { PluginProcessManager } from './plugin-process-manager'
import { TombstoneGCService, tombstoneGCService, OfflinePackageService } from '../modular-resource'
import { ModuleSizeCalculator } from '../modular-resource/module-size-calculator'
import {
  FileDownloadService,
  fileDownloadService,
  safeDeleteDirectory,
  cleanOldTrashAndOrphanParts,
  DualTrackSourceRouter,
  type VerifiedDownloadResult,
  type IDownloadTransport
} from './file-download-service'
import {
  validatePluginDirectory,
  probeDirectoryWritableAndSpace,
  getDiskFreeSpace,
  ModularResourceError,
  RESERVED_DEVICE_REG,
  isReservedDeviceName,
  resolvePhysicalPath
} from './plugin-dir-validator'
import {
  dirMigrationCoordinator,
  DirMigrationCoordinator,
  type DirMigrationProgressPayload
} from './dir-migration-coordinator'
import type {
  DirRuntimePhase,
  PluginDirErrorCode,
  PluginDirInfo,
  ValidatePluginDirResult
} from '@firefly/types/config-types'

// ─── 目录种子 / 运行时拓扑协调器 / 共享类型：单一事实源移至独立子文件，本文件复用 ───
import type {
  BuiltinModuleView,
  CatalogResourceSpec,
  ModuleDownloadProgressEvent,
  ResourceValidationEntry,
  TopologyChangeHandler,
  TopologyChangeNotificationOptions
} from './types'
import { RuntimeTopologyCoordinator } from './runtime-topology-coordinator'
import { mrReconcileRecordDownloadProgress } from '../modular-resource/modular-resource-reconcile'

import {
  mrStagingIsUsingStagingDb,
  mrStagingPersistIfActive,
  mrStagingResolveDb,
  mrStagingSyncPendingToRealDb
} from '../modular-resource/modular-resource-onboarding-staging'

export type { PluginCapabilitySlot, SlotPolicy, BackendType, EmbeddingEpochRecord }

export {
  validatePluginDirectory,
  probeDirectoryWritableAndSpace,
  getDiskFreeSpace,
  ModularResourceError,
  RESERVED_DEVICE_REG,
  isReservedDeviceName,
  resolvePhysicalPath,
  dirMigrationCoordinator,
  DirMigrationCoordinator
}
export type {
  VerifiedDownloadResult,
  DirRuntimePhase,
  PluginDirErrorCode,
  PluginDirInfo,
  ValidatePluginDirResult,
  DirMigrationProgressPayload
}
export type { IModularResourceService } from '../modular-resource/modular-resource-types'

/**
 * 依据资源下载任务状态列表映射上层模块安装状态 (ISS-09 / Ticket 04)
 */
export function mapTaskStatesToModuleState(
  tasks: readonly ResourceDownloadRecord[]
): ModuleInstallState {
  if (tasks.length === 0) return 'not_installed'

  // 1. 若所有关联资源任务均处于 completed，模块确立为 active
  if (tasks.every(t => t.download_state === 'completed')) {
    return 'active'
  }

  // 2. 若存在任何任务正在进行中，模块呈现 downloading
  if (
    tasks.some(t =>
      ['downloading', 'verifying', 'extracting', 'pending'].includes(t.download_state)
    )
  ) {
    return 'downloading'
  }

  // 3. 若存在失败且无在途任务，呈现 error
  if (tasks.some(t => t.download_state === 'failed')) {
    return 'error'
  }

  // 4. paused / cancelled 映射为 not_installed (保留本地断点进度)
  return 'not_installed'
}

export const LEGACY_HEAL_MARKER_FILENAME = `${LEGACY_READY_MARKER_PREFIX}legacy.json`

export function hasAnyReadyMarkerFile(files: string[]): boolean {
  return files.some(
    f =>
      f === READY_MARKER_FILENAME ||
      (f.startsWith(LEGACY_READY_MARKER_PREFIX) && f.endsWith('.json'))
  )
}

export function resolveSharedSubDir(resourceId: string): string {
  const meta = (BUILTIN_PLUGIN_CATALOG_META as Record<string, { sharedSubDir?: string }>)[
    resourceId
  ]
  return meta?.sharedSubDir ?? resourceId
}

/**
 * 解析 `ux_exclusive_active_slot` SQL 索引中的 `IN (...)` 白名单槽位
 */
export function parseExclusiveSlotsFromIndexSql(sql: string | undefined | null): string[] {
  if (!sql) return []
  const match = sql.match(/capability_slot\s+IN\s*\(([^)]+)\)/i)
  if (!match || !match[1]) return []
  return match[1]
    .split(',')
    .map(part => part.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean)
}

export interface ModularResourceServiceOptions {
  db?: Database
  baseDir?: string
  pluginsRootDir?: string
  presetDir?: string
  downloadService?: FileDownloadService
  transport?: IDownloadTransport
  deleteDirectoryFn?: (dirPath: string) => Promise<boolean>
  tombstoneGC?: TombstoneGCService
  offlinePackageService?: OfflinePackageService
  processManager?: PluginProcessManager
  onTopologyChanged?: TopologyChangeHandler
  verifyVisualVocabFn?: VerifyVisualVocabFn
  reloadAssetsFn?: ReloadAssetsFn
}

export abstract class ModularResourceServiceBase {
  public readonly processManager: PluginProcessManager
  protected customDb: Database | null = null
  protected customBaseDir: string | null = null
  protected customPluginsRootDir: string | null = null
  protected customPresetDir: string | null = null
  protected customDbGetter?: () => Database | null
  protected downloadService: FileDownloadService
  protected transport?: IDownloadTransport
  protected deleteDirectoryFn: (dirPath: string) => Promise<boolean>
  protected tombstoneGC: TombstoneGCService
  protected offlinePackageService: OfflinePackageService
  protected customVerifyVisualVocabFn?: VerifyVisualVocabFn
  protected customReloadAssetsFn?: ReloadAssetsFn
  protected inFlightResources = new Map<string, Promise<void>>()
  protected liveProgress = new Map<
    string,
    { percentage: number; speed_bytes_per_sec: number; is_resumed: boolean }
  >()
  /** [Issue 04 收尾] 进度落盘节流间隔：高频回调只更内存，DB 至少间隔 3000ms 才写（状态跃迁不受限） */
  protected static readonly PROGRESS_PERSIST_INTERVAL_MS = 3000
  /** 距上次真正落盘的时间戳（按 resourceId） */
  protected lastProgressPersistAt = new Map<string, number>()
  /** 最近一次已落盘状态（按 resourceId），用于识别状态跃迁 */
  protected lastPersistedDownloadState = new Map<string, DownloadState>()
  /** 最近一次已落盘字节数（按 resourceId），防乱序回调让进度回退 */
  protected lastPersistedBytes = new Map<string, number>()
  /** 按 resourceId 记录的历史最大 UI 百分比，防乱序/跨节流窗口进度条回退 */
  protected lastLivePercentage = new Map<string, number>()
  /** 尚未落盘的最新进度（按 resourceId），供 flushProgress 强制落盘 */
  protected pendingProgressPersist = new Map<
    string,
    { bytes: number; state: DownloadState; errorMessage?: string }
  >()
  protected seeded = false
  /** 按具体 Database 实例追踪是否已补灌默认种子，避免内存暂存库置位后跳过正式区域主库 */
  protected seededDbs = new WeakSet<Database>()
  /** 无库首装态（REGION_CONFIRMED=false）按需创建的纯内存 SQLite 暂存库（零 .db 落盘） */
  protected stagingDb: Database | null = null
  /** 防止 stagingDb 初始化或向正式库迁移期间发生重入递归 */
  protected isHydratingStagingDb = false
  protected corruptedPresetCache = new Map<string, boolean>()
  protected resourceBomOverrides = new Map<
    string,
    Array<{ name: string; size: number; sha256: string }>
  >()
  protected verificationPromises = new Map<string, Promise<boolean>>()
  public readonly sourceRouter: DualTrackSourceRouter = new DualTrackSourceRouter()

  protected effectivePluginsRootDir: string | null = null
  protected dirRuntimePhase: DirRuntimePhase = 'STABLE'
  protected moduleSizeCalculator = new ModuleSizeCalculator()
  protected oldDirCleanupDismissed = false
  protected injectedConfigOrchestrator?: any
  protected slotLocks = new Map<string, Promise<unknown>>()
  protected readonly topologyCoordinator = new RuntimeTopologyCoordinator()
  protected topologyListener: TopologyChangeHandler | null = null
  protected fastReadySnapshot = new Map<string, ResourceValidationEntry>()
  protected repairPendingResources = new Set<string>()
  protected unknownResources = new Set<string>()
  protected deferredBackfillResources = new Set<string>()
  protected rootUnavailable = false
  protected schemaIndexDriftDetected = false
  protected bgVerificationInFlight: Promise<void> | null = null
  protected bgVerificationTimer: NodeJS.Timeout | null = null
  protected backgroundInstallQueue: string[] = []
  protected isProcessingBackgroundQueue = false
  protected activeInstallingModuleId: string | null = null
  protected backgroundProgressBroadcaster?: (event: ModuleDownloadProgressEvent) => void

  /**
   * 槽位排他事务单写者互斥锁 (Spec §3.1)
   * 路由至统一 RuntimeTopologyCoordinator 单锁链，防跨槽位拓扑重入死锁并保持 slotLocks 追踪语义
   */
  public async withSlotMutex<T>(slot: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.slotLocks.get(slot) ?? Promise.resolve()
    let resolveCurrent!: () => void
    const current = new Promise<void>(resolve => {
      resolveCurrent = resolve
    })
    const tail = prev
      .catch(() => {})
      .then(() => this.topologyCoordinator.execute(fn))
      .finally(() => {
        resolveCurrent()
        if (this.slotLocks.get(slot) === tail) {
          this.slotLocks.delete(slot)
        }
      })
    this.slotLocks.set(slot, tail)
    return tail
  }

  public setConfigOrchestrator(orchestrator: any): void {
    this.injectedConfigOrchestrator = orchestrator
  }

  protected getConfigOrchestrator(): any {
    if (this.injectedConfigOrchestrator) {
      return this.injectedConfigOrchestrator
    }
    try {
      const { ConfigOrchestrator } = require('../../config/config-orchestrator')
      return ConfigOrchestrator.getInstance()
    } catch {
      return null
    }
  }

  constructor(options?: ModularResourceServiceOptions) {
    this.customDb = options?.db ?? null
    this.customBaseDir = options?.baseDir ?? null
    this.customPluginsRootDir = options?.pluginsRootDir
      ? path.resolve(options.pluginsRootDir)
      : null
    this.customPresetDir = options?.presetDir ?? null
    this.downloadService = options?.downloadService ?? fileDownloadService
    this.transport = options?.transport
    this.deleteDirectoryFn = options?.deleteDirectoryFn ?? safeDeleteDirectory
    this.tombstoneGC = options?.tombstoneGC ?? tombstoneGCService
    try {
      const persistenceFile = path.join(this.getBaseDir(), 'modules', '_pending_tombstones.json')
      this.tombstoneGC.setPersistenceFile(persistenceFile)
    } catch {
      // ignore
    }
    this.offlinePackageService = options?.offlinePackageService ?? new OfflinePackageService(this)
    this.topologyListener = options?.onTopologyChanged ?? null
    this.customVerifyVisualVocabFn = options?.verifyVisualVocabFn
    this.customReloadAssetsFn = options?.reloadAssetsFn
    this.processManager =
      options?.processManager ??
      new PluginProcessManager({
        getDao: () => this.getDao()
      })

    // ISS-15: 应用启动后延迟 15 秒后台扫描清理超过 7 天的 .trash-* 与未完成孤儿断点
    const maintenanceTimer = setTimeout(() => {
      try {
        const base = this.getBaseDir()
        cleanOldTrashAndOrphanParts(base).catch(() => {})
      } catch {}
      try {
        const rootDir = this.getPluginsRootDir()
        cleanOldTrashAndOrphanParts(rootDir).catch(() => {})
      } catch {}
    }, 15000)
    maintenanceTimer.unref?.()
  }

  /**
   * 注入或替换运行时拓扑变化监听器（由 OmniService / 集成测试注入）
   */
  public setTopologyChangeHandler(handler: TopologyChangeHandler | null): void {
    this.topologyListener = handler
  }

  protected resolveDefaultVerifyVisualVocabFn(): VerifyVisualVocabFn | undefined {
    if (this.customVerifyVisualVocabFn) {
      return this.customVerifyVisualVocabFn
    }
    try {
      const { omniService } = require('./omni-service')
      const exePath = omniService?.resolveOmniExecutable?.()
      if (!exePath) {
        return undefined
      }
      return (dirPath, encoderId) =>
        verifyVisualVocabWithOmniCli(dirPath, encoderId, { executablePath: exePath })
    } catch {
      return undefined
    }
  }

  protected resolveDefaultReloadAssetsFn(): ReloadAssetsFn | undefined {
    if (this.customReloadAssetsFn) {
      return this.customReloadAssetsFn
    }
    try {
      const { omniService } = require('./omni-service')
      if (omniService?.isServiceReady?.()) {
        return () => omniService.reloadVisualAssets()
      }
      return undefined
    } catch {
      return undefined
    }
  }

  /**
   * 409/stale 本地优先单锁对账入口（Spec v2.12 §3.3 / Ticket 08-09）：
   * 1. 与安装/切换/卸载共用 `withSlotMutex` 单锁链；
   * 2. 第一步固定执行本地同源复验（通过则零联网补写 `.ready.json` 并 `reload`）；
   * 3. 磁盘与 catalog  hashes 一致却被引擎判不兼容 ➔ 返回 `diskMatchesCatalog: true` 暴露发布契约缺陷。
   */
  protected async writeReadyMarkerGuardedForVisual(
    targetDir: string,
    resourceId: string,
    sharedSubDir: string,
    opts?: {
      skipDigest?: boolean
      onFailure?: (reason: 'missing' | 'stale' | 'corrupt' | 'cli_unavailable') => void
    }
  ): Promise<boolean> {
    const isVisual = isVisualVocabPluginResource(resourceId)
    const hasLocalVocab = hasLocalVisualVocabFiles(targetDir)
    const catalogEntry = (BUILTIN_PLUGIN_CATALOG_META as Record<string, any>)[resourceId]
    if (!isVisual && !(catalogEntry?.encoderId && hasLocalVocab)) {
      await writePluginReadyMarkerWithVisualVocab(targetDir, {
        resourceId,
        sharedSubDir,
        skipDigest: opts?.skipDigest
      })
      return true
    }

    const targetEncoderId =
      getVisualVocabEncoderId(resourceId) ??
      (typeof catalogEntry?.encoderId === 'number' ? catalogEntry.encoderId : undefined)
    const vMeta = getVisualVocabCatalogMeta(resourceId)
    if (vMeta) {
      const matrixPath = path.join(targetDir, vMeta.matrixFileName)
      const metaPath = path.join(targetDir, vMeta.metaFileName)
      if (!fs.existsSync(matrixPath) || !fs.existsSync(metaPath)) {
        opts?.onFailure?.('missing')
        logger.warn(
          LogCategory.SYSTEM,
          `[ModularResource] 视觉词表文件缺失，拒绝写 .ready.json: ${resourceId}`
        )
        return false
      }
      try {
        const actualMatrixSha = computeFileSha256Sync(matrixPath).toLowerCase()
        const actualMetaSha = computeFileSha256Sync(metaPath).toLowerCase()
        const expectedMatrixSha = vMeta.matrixSha256.toLowerCase()
        const expectedMetaSha = vMeta.metaSha256.toLowerCase()

        if (actualMatrixSha !== expectedMatrixSha || actualMetaSha !== expectedMetaSha) {
          // 对齐 visual-vocab-txn.ts 滑窗兼容契约（minBakeRevision..bakeRevision）：
          // 旧版修订在滑窗内且矩阵自洽时允许继续交由同源 CLI 校验放行，不强等最新版 metaSha256
          let parsedMeta: Record<string, unknown>
          try {
            const rawMeta = await fs.promises.readFile(metaPath, 'utf-8')
            parsedMeta = JSON.parse(rawMeta) as Record<string, unknown>
          } catch {
            opts?.onFailure?.('corrupt')
            logger.warn(
              LogCategory.SYSTEM,
              `[ModularResource] 视觉词表元数据损坏，拒绝写 .ready.json: ${resourceId}`
            )
            return false
          }

          const schemaVersion = Number(parsedMeta.schema_version)
          const domainOrderVersion =
            parsedMeta.domain_order_version !== undefined
              ? Number(parsedMeta.domain_order_version)
              : 2
          const diskDigest =
            typeof parsedMeta.encoder_digest === 'string'
              ? parsedMeta.encoder_digest.toLowerCase()
              : ''
          const diskBakeRevision = Number(parsedMeta.bake_revision)
          const diskEncoderId =
            parsedMeta.encoder_id !== undefined ? Number(parsedMeta.encoder_id) : undefined
          const declaredMatrixSha =
            typeof parsedMeta.matrix_sha256 === 'string'
              ? parsedMeta.matrix_sha256.toLowerCase()
              : ''

          if (declaredMatrixSha && actualMatrixSha !== declaredMatrixSha) {
            opts?.onFailure?.('corrupt')
            logger.warn(
              LogCategory.SYSTEM,
              `[ModularResource] 视觉词表矩阵 SHA-256 与元数据声明失配，拒绝写 .ready.json: ${resourceId}`
            )
            return false
          }

          if (
            schemaVersion !== 2 ||
            domainOrderVersion !== 2 ||
            !diskDigest.startsWith(vMeta.encoderDigestPrefix.toLowerCase()) ||
            (targetEncoderId !== undefined &&
              diskEncoderId !== undefined &&
              diskEncoderId !== targetEncoderId) ||
            !Number.isInteger(diskBakeRevision) ||
            diskBakeRevision < vMeta.minBakeRevision
          ) {
            opts?.onFailure?.('stale')
            logger.warn(
              LogCategory.SYSTEM,
              `[ModularResource] 视觉词表版本超出滑窗兼容范围 (stale)，拒绝写 .ready.json: ${resourceId} (diskBakeRevision=${String(parsedMeta.bake_revision)}, min=${vMeta.minBakeRevision}, expected=${vMeta.bakeRevision})`
            )
            return false
          }

          if (diskBakeRevision === vMeta.bakeRevision) {
            opts?.onFailure?.('corrupt')
            logger.warn(
              LogCategory.SYSTEM,
              `[ModularResource] 视觉词表同修订 SHA-256 与 catalog 失配，拒绝写 .ready.json: ${resourceId} (bakeRevision=${diskBakeRevision})`
            )
            return false
          }

          logger.debug(
            LogCategory.SYSTEM,
            `[ModularResource] 视觉词表处于滑窗兼容态，交由同源校验放行: ${resourceId} (diskBakeRevision=${diskBakeRevision}, expected=${vMeta.bakeRevision}, min=${vMeta.minBakeRevision})`
          )
        }
      } catch {
        opts?.onFailure?.('corrupt')
        return false
      }
    }

    const verifyFn = this.resolveDefaultVerifyVisualVocabFn()
    if (verifyFn) {
      const verifyRes = await verifyFn(targetDir, targetEncoderId)
      if (verifyRes.ok) {
        await writePluginReadyMarkerWithVisualVocab(targetDir, {
          resourceId,
          sharedSubDir,
          verifyRes,
          skipDigest: opts?.skipDigest
        })
        return true
      }
      if (verifyRes.code !== 'OMNI_BINARY_UNAVAILABLE') {
        const failReason =
          verifyRes.status === 'incompatible' || verifyRes.code === 'VISUAL_VOCAB_STALE'
            ? 'stale'
            : verifyRes.status === 'missing' || verifyRes.code === 'ASSET_MISSING'
              ? 'missing'
              : 'corrupt'
        opts?.onFailure?.(failReason)
        logger.warn(
          LogCategory.SYSTEM,
          `[ModularResource] 视觉词表 CLI 同源校验失败，拒绝写 .ready.json (${resourceId}): ${verifyRes.error || verifyRes.code}`
        )
        return false
      }
    }

    let isPackaged = false
    try {
      isPackaged = Boolean(electronApp?.isPackaged)
    } catch {
      isPackaged = false
    }
    if (isPackaged) {
      opts?.onFailure?.('cli_unavailable')
      logger.warn(
        LogCategory.SYSTEM,
        `[ModularResource] 打包环境缺少视觉校验程序，fail-closed 拒绝写 .ready.json: ${resourceId}`
      )
      return false
    }

    logger.warn(
      LogCategory.SYSTEM,
      `[ModularResource] 非打包环境未运行视觉校验，仅写基础 .ready.json（省略 visualVocab 契约块）: ${resourceId}`
    )
    await invalidateReadyMarkers(targetDir)
    const digestResult = opts?.skipDigest ? undefined : await computeDirectoryReadyDigest(targetDir)
    await writeReadyMarker(targetDir, { resourceId, sharedSubDir, digestResult })
    return true
  }

  public async reconcileVisualVocabResource(
    resourceId: string,
    opts?: { skipDownload?: boolean; forceDownload?: boolean }
  ): Promise<{ ok: boolean; diskMatchesCatalog?: boolean; error?: string }> {
    return this.withSlotMutex(resourceId, async () => {
      const dao = this.getDao()
      const resRecord = dao.resources.findByIdSync(resourceId)
      const sharedSubDir = resolveSharedSubDir(resourceId)
      const relPath = resRecord?.target_local_path || `modules/_shared/${sharedSubDir}`
      const targetDir = this.resolvePhysicalPath(relPath)
      const vMeta = getVisualVocabCatalogMeta(resourceId)
      const catalogEntry = (BUILTIN_PLUGIN_CATALOG_META as Record<string, any>)[resourceId]
      const hasLocalVocab = fs.existsSync(targetDir) && hasLocalVisualVocabFiles(targetDir)
      const needsVisualVerify =
        isVisualVocabPluginResource(resourceId) ||
        (typeof catalogEntry?.encoderId === 'number' && hasLocalVocab)
      const expectedEncoderId =
        getVisualVocabEncoderId(resourceId) ??
        (typeof catalogEntry?.encoderId === 'number' ? catalogEntry.encoderId : undefined)

      let diskMatchesCatalog = false
      if (vMeta && fs.existsSync(targetDir)) {
        const matrixPath = path.join(targetDir, vMeta.matrixFileName)
        const metaPath = path.join(targetDir, vMeta.metaFileName)
        if (fs.existsSync(matrixPath) && fs.existsSync(metaPath)) {
          try {
            diskMatchesCatalog =
              computeFileSha256Sync(matrixPath).toLowerCase() ===
                vMeta.matrixSha256.toLowerCase() &&
              computeFileSha256Sync(metaPath).toLowerCase() === vMeta.metaSha256.toLowerCase()
          } catch {
            diskMatchesCatalog = false
          }
        }
      }

      if (!opts?.forceDownload && fs.existsSync(targetDir)) {
        const verifyFn = this.resolveDefaultVerifyVisualVocabFn()
        const reloadFn = this.resolveDefaultReloadAssetsFn()
        if (needsVisualVerify && !verifyFn) {
          return {
            ok: false,
            diskMatchesCatalog,
            error: '无法定位本地视觉校验程序，暂不能确认视觉词表完整性'
          }
        }
        let verifyRes = { ok: true, dir: targetDir } as Awaited<ReturnType<VerifyVisualVocabFn>>
        if (verifyFn && needsVisualVerify) {
          verifyRes = await verifyFn(targetDir, expectedEncoderId)
        }
        if (verifyRes.ok && (!vMeta || diskMatchesCatalog)) {
          await writePluginReadyMarkerWithVisualVocab(targetDir, {
            resourceId,
            sharedSubDir,
            verifyRes
          })
          if (reloadFn) {
            const reloadRes = await reloadFn()
            const slotStatus =
              expectedEncoderId !== undefined
                ? reloadRes.byEncoder?.[String(expectedEncoderId)]?.status
                : reloadRes.activeStatus
            if (!reloadRes.success || (slotStatus && slotStatus !== 'ok')) {
              return {
                ok: false,
                diskMatchesCatalog,
                error: reloadRes.error || `reload 后视觉槽状态异常 (${slotStatus || 'unknown'})`
              }
            }
          }
          return { ok: true, diskMatchesCatalog }
        }
        if (diskMatchesCatalog) {
          return {
            ok: false,
            diskMatchesCatalog: true,
            error: verifyRes.error || '磁盘视觉资产与目录清单一致但未通过同源验证'
          }
        }
      }

      if (opts?.skipDownload) {
        return { ok: false, diskMatchesCatalog, error: '本地复验未通过且跳过下载' }
      }

      // 本地未通过：触发对应所属模块下载修复
      const moduleRows = dao.modules.listAllSync()
      const owningMod = moduleRows.find(m =>
        dao.resources.findResourcesByModuleSync(m.id).some(r => r.resource_id === resourceId)
      )
      if (!owningMod) {
        return { ok: false, diskMatchesCatalog, error: `未找到视觉资源所属模块: ${resourceId}` }
      }
      const spec = buildResourceSpecFromCatalog(resourceId as BuiltinSharedResourceId)
      let task = dao.resources.findByIdSync(resourceId)
      if (!spec || !task) {
        return { ok: false, diskMatchesCatalog, error: `未找到资源规格或下载任务: ${resourceId}` }
      }
      if (dao.resources.syncCatalogMetadataSync(spec)) {
        task = dao.resources.findByIdSync(resourceId) ?? task
      }
      const prevDownloadState = task.download_state
      const prevActualSha256 = task.actual_sha256 ?? undefined
      const prevOwningInstallState = owningMod.install_state
      try {
        await this.downloadAndInstallSingleResource(owningMod.id, task, spec)
      } catch (dlErr: any) {
        // 视觉词表后台修复下载失败/中断时，若旧版主模型物理目录仍完好在盘，必须恢复 resource_downloads 为 completed，
        // 防止残留 downloading/failed 在后续冷启动或热更新对账时把整个已激活底座（如 engine_gemma_unified）误打回 not_installed。
        if (prevDownloadState === 'completed' && fs.existsSync(targetDir)) {
          const requiredOk = catalogEntry?.requiredFileGroups
            ? PluginPathResolver.checkRequiredFileGroupsSync(
                targetDir,
                catalogEntry.requiredFileGroups,
                catalogEntry.minPrimaryFileBytes
              )
            : fs.readdirSync(targetDir).some(f => !f.startsWith('.'))
          if (requiredOk) {
            this.getDao().resources.markVerifiedSync(
              resourceId,
              true,
              prevActualSha256 || task.expected_sha256 || undefined
            )
            this.persistOnboardingStateIfStaging()
          }
        }
        return {
          ok: false,
          diskMatchesCatalog,
          error: dlErr?.message || String(dlErr)
        }
      }
      cleanupLegacyVocabBinSync(targetDir)
      // 兜底保活：若后台修复期间所属模块因并发对账被误降级为 not_installed，修复完成后恢复其原状态
      if (prevOwningInstallState === 'active' || prevOwningInstallState === 'installed_inactive') {
        const latestMod = this.getDao().modules.findByIdSync(owningMod.id)
        if (latestMod && latestMod.install_state === 'not_installed') {
          this.getDao().modules.updateInstallStateSync(owningMod.id, prevOwningInstallState)
          this.persistOnboardingStateIfStaging()
        }
      }
      return { ok: true }
    })
  }

  public configureRuntimeDependencies(deps: {
    getDb?: () => Database | null
    configOrchestrator?: any
  }): void {
    if (deps.getDb) {
      this.customDbGetter = deps.getDb
    }
    if (deps.configOrchestrator) {
      this.injectedConfigOrchestrator = deps.configOrchestrator
    }
  }

  /** 当前是否正运行于无库首装内存暂存态（正式区域主库尚未就绪） */
  public isUsingStagingDb(): boolean {
    return mrStagingIsUsingStagingDb(this)
  }

  /** 在无库首装态下将内存暂存库快照原子落盘到 `<pluginsRootDir>/_onboarding_state.json` */
  public persistOnboardingStateIfStaging(): void {
    mrStagingPersistIfActive(this)
  }

  /**
   * 正式区域主库就绪后，将内存暂存库或跨进程遗留的 `_onboarding_state.json` 同步回灌至正式主库。
   * 幂等安全：无暂存态时返回 `{ synced: false }`。
   */
  public syncPendingOnboardingStateToRealDb(): { synced: boolean; error?: unknown } {
    return mrStagingSyncPendingToRealDb(this)
  }

  public getDb(): Database {
    return mrStagingResolveDb(this)
  }

  public getDao(): ModularResourceDao {
    const self = this
    // 动态代理至当前活跃 DB，确保后台下载等跨 await 长链路在 bootRegion 建库交接后无缝切入正式主库
    return new Proxy({} as ModularResourceDao, {
      get(_target, prop) {
        const dao = new ModularResourceDao(self.getDb())
        return Reflect.get(dao, prop, dao)
      },
      getPrototypeOf() {
        return ModularResourceDao.prototype
      }
    })
  }

  /**
   * [Issue 04 收尾] 高频下载进度回调的节流包装（不改底层 SQL）。
   * 内存 liveProgress 始终即时更新，保证 UI 进度平滑；DB 仅在两种情况落盘：
   * ① 状态跃迁（由显式 flushProgress 调用负责，立即写）；
   * ② 距上次落盘 >= 3000ms 且进度字节有实质变化。
   * 并发分块回调可能乱序，取历史最大值防止进度回退。
   */
  protected recordDownloadProgress(
    moduleId: string,
    resourceId: string,
    downloadedBytes: number,
    percentage: number,
    speedBytesPerSec: number,
    isResumed: boolean
  ): void {
    mrReconcileRecordDownloadProgress(
      this,
      moduleId,
      resourceId,
      downloadedBytes,
      percentage,
      speedBytesPerSec,
      isResumed
    )
  }

  /**
   * 强制把某资源最新进度立即落盘（暂停/完成/状态跃迁前调用，不节流）。
   * @param resourceId 资源 ID
   * @param state 显式状态；省略时取 pending 中状态（默认 downloading）
   * @param downloadedBytes 显式字节数；省略时取 pending 中最新值
   */
  flushProgress(
    resourceId: string,
    state?: DownloadState,
    downloadedBytes?: number,
    errorMessage?: string
  ): void {
    const pending = this.pendingProgressPersist.get(resourceId)
    const finalState: DownloadState = state ?? pending?.state ?? 'downloading'
    const bytes = downloadedBytes ?? pending?.bytes ?? 0
    this.getDao().resources.updateProgressSync(resourceId, bytes, finalState, errorMessage)
    this.lastProgressPersistAt.set(resourceId, Date.now())
    this.lastPersistedDownloadState.set(resourceId, finalState)
    this.lastPersistedBytes.set(resourceId, bytes)
    this.pendingProgressPersist.delete(resourceId)

    // 终态回收：资源完成后节流状态不再有用途，避免随资源数量长期驻留（对齐 liveProgress 的 delete 纪律）
    const terminal =
      finalState === 'completed' ||
      finalState === 'failed' ||
      finalState === 'cancelled' ||
      finalState === 'pending_delete'
    if (terminal) {
      this.lastProgressPersistAt.delete(resourceId)
      // lastPersistedDownloadState 必须保留为终态哨兵，供 recordDownloadProgress 的终态闸拦截迟到回调；
      // 下次下载开始时显式 flushProgress('downloading') 会自然解除该哨兵。
      this.lastPersistedBytes.delete(resourceId)
      this.lastLivePercentage.delete(resourceId)
      this.persistOnboardingStateIfStaging()
    }
  }

  public getBaseDir(): string {
    if (this.customBaseDir) return this.customBaseDir
    try {
      return electronApp.getPath('userData')
    } catch {
      return process.cwd()
    }
  }

  /**
   * 当前进程内存生效插件根目录 (IN-01: 生命周期内恒定不变，直至重启)
   */
  public getPluginsRootDir(): string {
    if (this.effectivePluginsRootDir) {
      return this.effectivePluginsRootDir
    }

    if (this.customPluginsRootDir) {
      this.effectivePluginsRootDir = this.customPluginsRootDir
      process.env.FIREFLY_MODULES_ROOT = this.effectivePluginsRootDir
      return this.effectivePluginsRootDir
    }

    try {
      const ssotRoot = PluginPathResolver.getPluginsRootDir()
      if (ssotRoot) {
        this.effectivePluginsRootDir = ssotRoot
        process.env.FIREFLY_MODULES_ROOT = ssotRoot
        return ssotRoot
      }
    } catch {}

    if (this.customBaseDir) {
      let committedPath: string | undefined
      try {
        committedPath = this.injectedConfigOrchestrator?.getValue?.('PLUGIN_MODULES_PATH')
      } catch {
        // 容错
      }
      this.effectivePluginsRootDir =
        committedPath && typeof committedPath === 'string' && committedPath.trim()
          ? path.resolve(committedPath.trim())
          : path.join(this.customBaseDir, 'modules')
      process.env.FIREFLY_MODULES_ROOT = this.effectivePluginsRootDir
      return this.effectivePluginsRootDir
    }

    const resolved = PluginPathResolver.getPluginsRootDir()
    process.env.FIREFLY_MODULES_ROOT = resolved
    return resolved
  }

  /**
   * 测试接缝：重置或覆盖当前运行态生效根目录
   */
  public setPluginsRootDirForTesting(dir: string | null): void {
    this.effectivePluginsRootDir = dir ? path.resolve(dir) : null
  }

  /**
   * 获取持久化配置中已提交的新根目录
   */
  public getCommittedPluginsRootDir(): string {
    try {
      const val = this.getConfigOrchestrator()?.getValue('PLUGIN_MODULES_PATH')
      if (val && typeof val === 'string' && val.trim()) {
        return path.resolve(val.trim())
      }
    } catch {}
    return this.getPluginsRootDir()
  }

  /**
   * 获取当前运行态相位
   */
  public getDirRuntimePhase(): DirRuntimePhase {
    return this.dirRuntimePhase
  }

  /**
   * 设置运行态相位
   */
  public setDirRuntimePhase(phase: DirRuntimePhase): void {
    this.dirRuntimePhase = phase
  }

  /**
   * 计算当前生效插件目录下已就绪模块的真实磁盘占用（Worker 计算 + 模块级 mtime 缓存）
   */
  public async calculateCurrentDirUsedBytes(forceRefresh = false): Promise<number> {
    return this.moduleSizeCalculator.calculateUsedBytes(this.getPluginsRootDir(), forceRefresh)
  }

  /**
   * 显式失效模块体积缓存，并联动失效依赖插件/目录的能力探针缓存（Omni / LLM / Poppler）
   */
  public invalidateUsedBytesCache(moduleId?: string): void {
    this.moduleSizeCalculator.invalidate(moduleId)
    void this.invalidateCapabilityProbeCaches()
  }

  /**
   * 联动失效三大能力探针缓存（动态 import 规避服务间循环引用，失败显式告警不静默吞错）
   */
  public async invalidateCapabilityProbeCaches(): Promise<void> {
    const tasks: Array<{ name: string; run: () => Promise<void> }> = [
      {
        name: 'omniService.invalidateExecutableProbeCache',
        run: async () => {
          const { omniService } = await import('./omni-service/omni-service')
          omniService.invalidateExecutableProbeCache()
        }
      },
      {
        name: 'llmGatewayService.invalidateLocalProbeCache',
        run: async () => {
          const { llmGatewayService } = await import('../llm/llm-gateway-service')
          llmGatewayService.invalidateLocalProbeCache()
        }
      },
      {
        name: 'popplerDetector.invalidateCache',
        run: async () => {
          const { popplerDetector } = await import('./poppler-detector')
          popplerDetector.invalidateCache()
        }
      }
    ]

    const results = await Promise.allSettled(tasks.map(t => t.run()))
    results.forEach((res, idx) => {
      if (res.status === 'rejected') {
        logger.warn(
          LogCategory.SYSTEM,
          `[ModularResource] 失效能力探针缓存失败 (${tasks[idx].name}):`,
          res.reason
        )
      }
    })
  }

  /**
   * 测试接缝：获取或注入目录迁移协调器实例
   */
  protected migrationCoordinatorInstance: DirMigrationCoordinator = dirMigrationCoordinator
  public abstract resolvePhysicalPath(targetLocalPath: string): string
  public abstract getModule(moduleId: string): BuiltinModuleView | null
  public abstract notifyRuntimePluginTopologyChanged(
    reasonOrOpts?: string | TopologyChangeNotificationOptions
  ): Promise<void>
  protected abstract downloadAndInstallSingleResource(
    moduleId: string,
    task: ResourceDownloadRecord,
    spec: CatalogResourceSpec,
    onProgress?: (event: ModuleDownloadProgressEvent) => void
  ): Promise<void>
}
