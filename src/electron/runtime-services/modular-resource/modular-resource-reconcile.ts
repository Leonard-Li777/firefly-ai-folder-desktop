/**
 * ModularResourceService 启动自愈对账 (reconcileOnStartup) 与进度落盘节流逻辑
 * （由 modular-resource-service-core.ts 拆分而来，保持原运行时行为与类型契约）
 */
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
import { promises as fsp } from 'fs'
import * as path from 'path'
import { existsAsync } from '../../infra/fs'
import { AsyncLocalStorage } from 'async_hooks'
import { app as electronApp } from 'electron'
import type { Database } from 'better-sqlite3'
import {
  logger,
  LogCategory,
  ResourceLocator,
  isPathEqual,
  isSubPath,
  BUILTIN_MODULE_CATALOG_META,
  BUILTIN_PLUGIN_CATALOG_META,
  EXCLUSIVE_CAPABILITY_SLOTS,
  OBSOLETE_SHARED_RESOURCE_IDS,
  deriveTargetLocalPath,
  computeModuleTotalBytes,
  buildResourceSpecFromCatalog,
  isExclusiveCapabilitySlot,
  PluginPathResolver,
  READY_MARKER_FILENAME,
  LEGACY_READY_MARKER_PREFIX,
  SecurityViolationError,
  computeDirectoryReadyDigest,
  readReadyMarker,
  writeReadyMarker,
  invalidateReadyMarkers,
  type BuiltinSharedResourceId
} from '@firefly/shared'
import {
  ModularResourceDao,
  WEMM_MEDIA_ENHANCE_SLOT_SPECS,
  type BuiltinModuleRecord,
  type ResourceDownloadRecord,
  type ModuleKind,
  type ModuleCategory,
  type ModuleInstallState,
  type ModuleAuthorCode,
  type ModuleAvailability,
  type PluginCapabilitySlot,
  type SlotPolicy,
  type BackendType,
  type EmbeddingEpochRecord,
  type DownloadState
} from '../database/dao/modular-resource-dao'
import { GENESIS_V1_SCHEMA } from '../database/database'
import {
  cleanupLegacyVocabBinSync,
  commitPluginDirectoryWithTxn,
  computeFileSha256Sync,
  getVisualVocabCatalogMeta,
  getVisualVocabEncoderId,
  hasLocalVisualVocabFiles,
  hasPendingPluginTxns,
  isVisualVocabPluginResource,
  recoverPendingPluginTxns,
  verifyVisualVocabWithOmniCli,
  writePluginReadyMarkerWithVisualVocab,
  type AssetsReloadResult,
  type ReloadAssetsFn,
  type VerifyVisualVocabFn
} from '../system/visual-vocab-txn'

export type { PluginCapabilitySlot, SlotPolicy, BackendType, EmbeddingEpochRecord }
import { PluginProcessManager, getPluginProcessManager } from '../system/plugin-process-manager'
import {
  TRANSLATION_PLUGIN_MODULE_ID,
  getTranslationModelSetupService,
  isTranslationModelInstalledSync,
  resolveModelsDirFromStoredInstallPath,
  resolveTranslationModelDir
} from '../ai/translation-model-setup-service'
import {
  TombstoneGCService,
  tombstoneGCService,
  OfflinePackageService,
  offlinePackageService,
  type PendingDeletionItem
} from './'
import {
  FileDownloadService,
  fileDownloadService,
  safeExtractZip,
  safeDeleteDirectory,
  cleanOrphanTombstones,
  streamVerifySha256,
  renameWithRetry,
  reconcileDirSwitchIntents,
  recoverSharedVisualVocabTxns,
  checkDiskSpace,
  cleanOldTrashAndOrphanParts,
  DualTrackSourceRouter,
  type VerifiedDownloadResult,
  type IDownloadTransport
} from '../system/file-download-service'
import {
  validatePluginDirectory,
  probeDirectoryWritableAndSpace,
  getDiskFreeSpace,
  ModularResourceError,
  RESERVED_DEVICE_REG,
  isReservedDeviceName,
  resolvePhysicalPath
} from '../system/plugin-dir-validator'
import {
  dirMigrationCoordinator,
  DirMigrationCoordinator,
  type DirMigrationProgressPayload
} from '../system/dir-migration-coordinator'
import { voiceArchiveService } from '../audio/voice-archive-service'
import { resolveAppRegion } from '../../main/worktree-env'
import type {
  DirRuntimePhase,
  PluginDirErrorCode,
  PluginDirInfo,
  ValidatePluginDirResult
} from '@firefly/types/config-types'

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

// ─── 目录种子 / 运行时拓扑协调器 / 共享类型：单一事实源移至独立子文件，本文件复用 ───
import type {
  CatalogResourceSpec,
  CatalogModuleEntry,
  ModuleDownloadProgressEvent,
  BuiltinModuleView,
  FastReadyStatus,
  ResourceValidationEntry,
  FastReadyBarrierResult,
  TopologyChangeNotificationOptions,
  TopologyChangeHandler
} from '../system/types'
import {
  RuntimeTopologyCoordinator,
  runtimeTopologyCoordinator
} from '../system/runtime-topology-coordinator'
import { DEFAULT_CATALOG_SEEDS } from '../system/catalog-seeds'
import { emitRuntimeContextChange } from '../system/workspace-runtime-context-bus'
import {
  mrStateSyncCpuEngineStateToConfig,
  mrStateSyncEmbeddingProfileToConfig,
  mrStateExecuteUpdateModuleState
} from './modular-resource-state-executor'
import {
  mrInstallerUninstallModule,
  mrInstallerFindReadyBackupModulesSync,
  mrInstallerAssertModuleResourcesReadyForActivation,
  mrInstallerStopOmniProcessForUninstall,
  mrInstallerDownloadAndInstallSingleResource,
  mrInstallerProcessBackgroundInstallQueue,
  mrInstallerEnqueueBackgroundInstalls,
  mrInstallerInstallModule
} from './modular-resource-installer'
import {
  mrCatalogResolveModuleResourceSpecs,
  mrCatalogBuildModuleView,
  mrCatalogSyncCatalogSync,
  mrCatalogTriggerCompanionBackfill,
  mrCatalogIsClassicEngineCoreReady,
  mrCatalogReconcileBuiltinModuleBindingsSync,
  mrCatalogRebuildBuiltinModulesTableForGenesisDrift,
  mrCatalogIsBuiltinModulesCategoryGateDrifted,
  mrCatalogEnsureDefaultSeeds
} from './modular-resource-catalog'
import {
  mrBarrierNotifyRuntimePluginTopologyChanged,
  mrBarrierGetMountableResourcesSnapshot,
  mrBarrierProcessBackgroundVerification,
  mrBarrierScheduleBackgroundFullVerification,
  mrBarrierRunFastReadyBarrier
} from './modular-resource-barrier'
import {
  mrPreflightCheckL2LocalPresetPreflight,
  mrPreflightIsolateCorruptDirectory,
  mrPreflightCheckL1TargetDirPreflight,
  mrPreflightLoadResourceBom,
  mrPreflightLoadBomFilesForResource,
  mrPreflightGetCandidateBomPaths,
  mrPreflightEnsureVerified
} from './modular-resource-preflight'
import {
  mrDirCleanupOldPluginDirectory,
  mrDirCancelDirMigration,
  mrDirApplyInitialPluginDirectory,
  mrDirChangePluginDirectory,
  mrDirGetPluginDirInfo,
  mrDirValidatePluginDir
} from './modular-resource-dir-manager'
import { mrFlightHasActiveResourceDownload } from './modular-resource-download-flight'
import {
  ModularResourceService,
  LEGACY_HEAL_MARKER_FILENAME,
  hasAnyReadyMarkerFile,
  resolveSharedSubDir,
  parseExclusiveSlotsFromIndexSql,
  mapTaskStatesToModuleState
} from '../system/modular-resource-service-core'
import { getModuleInstallFlights } from './modular-resource-download-flight'
import {
  DESKTOP_COMPAT_SNAPSHOT_FILENAME,
  readDesktopCompatSnapshot,
  recoverPendingApplyDirectories,
  runStartupCompatCheck,
  type StartupCompatResourceInput
} from './compat-reconcile-coordinator'
import { pluginAdmissionMutex } from './plugin-admission-mutex'
import { omniService } from '../system/omni-service'

const ORPHAN_ARCHIVE_MAX_AGE_MS = 24 * 60 * 60 * 1000

/**
 * 启动期自愈与孤儿清理：
 * 1. 扫描清理遗留的 .tmp-* / .deleting-* / 历史 .tombstone-* 与陈旧 active-mounts-*.json；
 * 2. 清理此前被标记为 pending_delete 且已无模块引用的资源目录与记录；
 * 3. 对账 builtin_modules 与 resource_downloads：保障单资源故障隔离与 engine_classic_light 保活；
 * 4. 执行 OfflinePackage/StartupReconciler 离线自愈。
 */
export async function mrReconcileReconcileOnStartup(host: any): Promise<{
  cleanedTombstones: number
  resetModules: string[]
  resetDownloads: string[]
}> {
  const baseDir = host.getBaseDir()
  const pluginsRootDir = host.getPluginsRootDir()
  const sharedDir = PluginPathResolver.getSharedDirForRoot(pluginsRootDir)

  // 外置慢盘/磁盘不可达时，执行 0ms 保护性短路，严禁破坏性清扫与退档数据库状态
  const parsedRoot = path.parse(pluginsRootDir)
  const rootDriveAvailable = !parsedRoot.root || fs.existsSync(parsedRoot.root)
  if (!rootDriveAvailable) {
    host.rootUnavailable = true
    host.fastReadySnapshot.clear()
    logger.error(
      LogCategory.SYSTEM,
      `[ModularResource] 插件根目录磁盘不可达，保护性跳过清扫并将挂载置空: ${pluginsRootDir}`
    )
    return {
      cleanedTombstones: 0,
      resetModules: [],
      resetDownloads: []
    }
  }
  host.rootUnavailable = false

  // 防护：若 userData 已重定向到专属目录（如 Folder/Alight 开发或正式目录），
  // 但 pluginsRootDir 异常回落至默认 Electron\modules，必须短路对账，严禁将历史已装模块误重置为 not_installed。
  const resolvedBaseDir = path.resolve(baseDir)
  const resolvedPluginsRoot = path.resolve(pluginsRootDir)
  const isDefaultElectronModules =
    path.basename(resolvedPluginsRoot).toLowerCase() === 'modules' &&
    path.basename(path.dirname(resolvedPluginsRoot)).toLowerCase() === 'electron' &&
    path.basename(resolvedBaseDir).toLowerCase() !== 'electron'
  if (isDefaultElectronModules) {
    host.rootUnavailable = true
    host.fastReadySnapshot.clear()
    logger.error(
      LogCategory.SYSTEM,
      `[ModularResource] 检测到 pluginsRootDir 异常落入默认 Electron\\modules (baseDir=${resolvedBaseDir}, pluginsRootDir=${resolvedPluginsRoot})，保护性跳过启动对账`
    )
    return {
      cleanedTombstones: 0,
      resetModules: [],
      resetDownloads: []
    }
  }

  let cleanedTombstones = 0
  cleanedTombstones += await cleanOrphanTombstones(baseDir)
  cleanedTombstones += await cleanOrphanTombstones(pluginsRootDir)
  cleanedTombstones += await cleanOrphanTombstones(sharedDir)
  cleanedTombstones += await host.tombstoneGC.reconcileOnStartup([
    baseDir,
    pluginsRootDir,
    sharedDir
  ])

  // 清理应用异常退出残留的 active-mounts-*.json 清单文件（跳过当前进程写入的实时清单，防止并发启动竞态误删触发 os error 2）
  const runDir = path.join(baseDir, 'run')
  const currentPidPrefix = `active-mounts-${process.pid}-`
  if (fs.existsSync(runDir)) {
    try {
      for (const f of fs.readdirSync(runDir)) {
        if (f.startsWith('active-mounts-') && f.endsWith('.json')) {
          if (f.startsWith(currentPidPrefix)) {
            continue
          }
          try {
            fs.unlinkSync(path.join(runDir, f))
            cleanedTombstones++
          } catch {}
        }
      }
    } catch {}
  }

  // B4: 扫描并自愈由于杀软占用或断电未完成的目录切换意图日志、视觉插件事务日志 (.txn.json)
  // 与 _shared/*/.txn.json 共享词表事务日志
  const intentsDir = path.join(baseDir, '.intents')
  await reconcileDirSwitchIntents(intentsDir)
  recoverSharedVisualVocabTxns(path.join(baseDir, '_shared'))
  if (await hasPendingPluginTxns(intentsDir)) {
    await host.withSlotMutex('__startup_txn__', () =>
      recoverPendingPluginTxns({
        intentsDir,
        verifyFn: host.resolveDefaultVerifyVisualVocabFn(),
        reloadAssetsFn: host.resolveDefaultReloadAssetsFn()
      })
    )
  }

  // 自愈未完成的插件根目录大迁移意图日志 (Issue 03)
  cleanedTombstones += await host.migrationCoordinatorInstance.reconcileOnStartup(
    baseDir,
    host.getCommittedPluginsRootDir()
  )

  // 若存在无库首装期暂存的插件安装/激活状态（内存或跨进程 _onboarding_state.json），
  // 在对账前先同步回灌到正式区域主库，防止对账误将首装已就绪模块当作未安装
  host.syncPendingOnboardingStateToRealDb?.()

  const dao: ModularResourceDao = host.getDao()
  const resetDownloads: string[] = []
  const resetModules: string[] = []

  // 1. 单资源隔离对账物理资源记录
  const allResources = dao.resources.listAllSync()

  // 1.0 清理下载临时目录中的 .del-* 残片（无条件）及超 24h 的无主/已终结孤儿归档与 .part（保留活跃未完成任务的 4MiB 断点 .part）
  const downloadsTmpDir = path.join(baseDir, 'downloads', 'tmp')
  if (fs.existsSync(downloadsTmpDir)) {
    const activeArchiveBasenames = new Set<string>()
    for (const res of allResources) {
      if (
        res.download_state === 'downloading' ||
        res.download_state === 'pending' ||
        res.download_state === 'paused' ||
        res.download_state === 'verifying' ||
        res.download_state === 'extracting'
      ) {
        try {
          const expectedArchive = host.resolveDownloadArchivePath(res.resource_id, res.asset_name)
          activeArchiveBasenames.add(path.basename(expectedArchive))
        } catch {}
      }
    }

    const nowMs = Date.now()
    try {
      for (const entry of fs.readdirSync(downloadsTmpDir)) {
        const fullPath = path.join(downloadsTmpDir, entry)
        let stat: fs.Stats
        try {
          stat = fs.lstatSync(fullPath)
        } catch {
          continue
        }
        if (!stat.isFile()) continue

        // 无条件清理 renameSync 隔离后残留的 .del-* 残片
        if (entry.includes('.del-')) {
          try {
            fs.unlinkSync(fullPath)
            cleanedTombstones++
          } catch {}
          continue
        }

        // 仅清理 mtime 超 24h 且无主/已终结任务的孤儿归档与 .part
        if (nowMs - stat.mtimeMs <= ORPHAN_ARCHIVE_MAX_AGE_MS) {
          continue
        }

        let baseArchiveName = entry
        if (baseArchiveName.endsWith('.part.meta.json')) {
          baseArchiveName = baseArchiveName.slice(0, -'.part.meta.json'.length)
        } else if (baseArchiveName.endsWith('.part')) {
          baseArchiveName = baseArchiveName.slice(0, -'.part'.length)
        }

        if (!activeArchiveBasenames.has(baseArchiveName)) {
          try {
            fs.unlinkSync(fullPath)
            cleanedTombstones++
          } catch {}
        }
      }
    } catch {}
  }
  for (const res of allResources) {
    if (host.repairPendingResources.has(res.resource_id)) {
      continue
    }

    let targetAbsPath: string
    try {
      targetAbsPath = host.resolvePhysicalPath(res.target_local_path)
    } catch (pathErr: any) {
      logger.error(
        LogCategory.SYSTEM,
        `[ModularResource] 对账阶段检测到非法路径，标为 pending_repair: ${res.resource_id}`,
        pathErr
      )
      host.repairPendingResources.add(res.resource_id)
      host.fastReadySnapshot.set(res.resource_id, {
        resourceId: res.resource_id,
        sharedSubDir: resolveSharedSubDir(res.resource_id),
        physicalDir: null,
        status: 'pending_repair',
        validationLevel: 'full',
        reason: pathErr?.message || 'invalid_target_local_path',
        checkedAt: Date.now()
      })
      continue
    }

    try {
      if (res.download_state === 'pending_delete') {
        const refCount = dao.resources.getResourceActiveRefCountSync(res.resource_id)
        if (refCount === 0) {
          const deleted = await host.deleteDirectoryFn(targetAbsPath)
          if (deleted) {
            dao.resources.deleteResourceSync(res.resource_id)
            cleanedTombstones++
          }
        }
        continue
      }

      const checkPhysicalDirValid = (): boolean => {
        if (!fs.existsSync(targetAbsPath)) return false
        const files = fs.readdirSync(targetAbsPath)
        const nonHidden = files.filter(f => !f.startsWith('.'))
        const catalogMeta = (
          BUILTIN_PLUGIN_CATALOG_META as Record<
            string,
            {
              requiredFileGroups?: readonly (readonly string[])[]
              minPrimaryFileBytes?: number
            }
          >
        )[res.resource_id]
        const filesValid = catalogMeta
          ? PluginPathResolver.checkRequiredFileGroupsSync(
              targetAbsPath,
              catalogMeta.requiredFileGroups,
              catalogMeta.minPrimaryFileBytes
            )
          : nonHidden.length > 0
        return filesValid && (hasAnyReadyMarkerFile(files) || nonHidden.length > 0)
      }

      if (res.download_state === 'completed') {
        const exists = fs.existsSync(targetAbsPath)
        if (!exists) {
          const archivePath = host.resolveDownloadArchivePath(res.resource_id, res.asset_name)
          const partPath = `${archivePath}.part`
          if (fs.existsSync(partPath)) {
            const partSize = fs.statSync(partPath).size
            host.flushProgress(res.resource_id, 'paused', partSize)
          } else {
            host.flushProgress(res.resource_id, 'pending', 0)
          }
          resetDownloads.push(res.resource_id)
        }
      } else if (res.download_state === 'downloading') {
        // 仅当当前进程确实存在该资源的活跃在飞下载时保留 downloading；
        // 若为热更新/重启后残留的无主 downloading：物理资产完好则自愈回 completed，否则重置为 paused/pending，避免后续把已激活模块误判为 not_installed。
        if (!mrFlightHasActiveResourceDownload(host, res.resource_id)) {
          if (checkPhysicalDirValid()) {
            dao.resources.markVerifiedSync(res.resource_id, true, res.expected_sha256 || undefined)
            cleanedTombstones++
            logger.info(
              LogCategory.SYSTEM,
              `[ModularResource] 启动对账检测到无主 downloading 但物理资产完好，已自愈为 completed: ${res.resource_id}`
            )
          } else {
            const archivePath = host.resolveDownloadArchivePath(res.resource_id, res.asset_name)
            const partPath = `${archivePath}.part`
            if (fs.existsSync(partPath)) {
              const partSize = fs.statSync(partPath).size
              host.flushProgress(res.resource_id, 'paused', partSize)
            } else {
              host.flushProgress(res.resource_id, 'pending', 0)
            }
            resetDownloads.push(res.resource_id)
          }
        }
      } else {
        // 逆向自愈收录：若未标记 completed 但物理目录完整存在（有 .ready 标记或有效文件组），自动逆向收录为 completed
        if (checkPhysicalDirValid()) {
          dao.resources.markVerifiedSync(res.resource_id, true, res.expected_sha256 || undefined)
          cleanedTombstones++
        }
      }
    } catch (resErr: any) {
      logger.error(
        LogCategory.SYSTEM,
        `[ModularResource] 单资源启动对账失败，隔离为 pending_repair: ${res.resource_id}`,
        resErr
      )
      host.repairPendingResources.add(res.resource_id)
      host.fastReadySnapshot.set(res.resource_id, {
        resourceId: res.resource_id,
        sharedSubDir: resolveSharedSubDir(res.resource_id),
        physicalDir: null,
        status: 'pending_repair',
        validationLevel: 'full',
        reason: resErr?.message || String(resErr),
        checkedAt: Date.now()
      })
    }
  }

  // 2. 对账模块状态（严守 engine_classic_light 对 mobile-clip 缺失的业务连续性保活）
  const wemmManagedModuleIds = new Set<string>(
    WEMM_MEDIA_ENHANCE_SLOT_SPECS.map(spec => spec.moduleId)
  )
  const allModules = dao.modules.listAllSync()
  for (const mod of allModules) {
    // WeMM 影音深度增强槽位（与 WEMM_MEDIA_ENHANCE_SLOT_SPECS 单一事实源 1:1 对齐）
    // 由 AvEnhanceSetupService 独立对账，无 module_resource_downloads 绑定记录，严禁在此误重置。
    if (wemmManagedModuleIds.has(mod.id)) {
      continue
    }
    // 通用离线翻译插件（HY-MT3-1.8B）：独立存放于 {modelsDir}/_translation/hy-mt3-1.8b，无 module_resource_downloads 绑定记录
    if (mod.id === TRANSLATION_PLUGIN_MODULE_ID) {
      if (
        mod.install_state === 'downloading' &&
        (host.backgroundInstallQueue.includes(mod.id) ||
          host.activeInstallingModuleId === mod.id ||
          getModuleInstallFlights(host).has(mod.id))
      ) {
        continue
      }

      let modelsDir = resolveModelsDirFromStoredInstallPath(mod.install_path) ?? ''
      let hasAuthoritativeDir = Boolean(modelsDir)
      const isTestEnvForTranslation = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST)
      if (!isTestEnvForTranslation && (!modelsDir || !isTranslationModelInstalledSync(modelsDir))) {
        try {
          const { engineBridgeService } = await import('../engine-bridge')
          const profileRes = await engineBridgeService.fetchWemmProfile()
          if (profileRes?.ok && profileRes.data?.modelsDir) {
            hasAuthoritativeDir = true
            if (isTranslationModelInstalledSync(profileRes.data.modelsDir)) {
              modelsDir = profileRes.data.modelsDir
            }
          } else {
            const fallbackDir = await getTranslationModelSetupService().getModelsDir()
            if (fallbackDir && isTranslationModelInstalledSync(fallbackDir)) {
              modelsDir = fallbackDir
              hasAuthoritativeDir = true
            }
          }
        } catch (err) {
          hasAuthoritativeDir = false
          logger.warn(
            LogCategory.SYSTEM,
            `[ModularResource] 启动对账查询通用离线翻译模型目录失败，跳过本次重置: ${
              err instanceof Error ? err.message : String(err)
            }`
          )
        }
      }

      const installedOnDisk = Boolean(modelsDir && isTranslationModelInstalledSync(modelsDir))
      if (installedOnDisk) {
        const expectedInstallPath = resolveTranslationModelDir(modelsDir)
        if (mod.install_path !== expectedInstallPath) {
          dao.modules.updateInstallPathSync(mod.id, expectedInstallPath)
        }
        // 磁盘 4 个核心文件与字节数均完整匹配：若 DB 因历史冷启动竞态停留在 not_installed / downloading，自动自愈为 active
        if (mod.install_state === 'not_installed' || mod.install_state === 'downloading') {
          dao.modules.updateInstallStateSync(mod.id, 'active')
          logger.info(
            LogCategory.SYSTEM,
            `[ModularResource] 检测到通用离线翻译模型已完整落盘 (${expectedInstallPath})，自动自愈模块状态为 active`
          )
        }
      } else if (mod.install_state === 'active' || mod.install_state === 'installed_inactive') {
        // 仅在拿到权威目录（已有 install_path 或引擎已返回真实 modelsDir）且确认缺失时才重置，
        // 杜绝冷启动阶段引擎尚未上线导致误将已安装翻译插件重置为 not_installed
        if (hasAuthoritativeDir) {
          dao.modules.updateInstallStateSync(mod.id, 'not_installed')
          dao.modules.updateInstallPathSync(mod.id, null)
          resetModules.push(mod.id)
        }
      } else if (mod.install_state === 'downloading') {
        dao.modules.updateInstallStateSync(mod.id, 'not_installed')
        resetModules.push(mod.id)
      }
      continue
    }
    if (
      mod.install_state === 'active' ||
      mod.install_state === 'installed_inactive' ||
      mod.install_state === 'downloading'
    ) {
      // 关键时序防护：如果模块正处于后台静默安装队列、或正在进行安装执行（含 moduleInstallFlights 占位），绝不能在启动对账中重置，保持其生命周期正常完成
      if (
        mod.install_state === 'downloading' &&
        (host.backgroundInstallQueue.includes(mod.id) ||
          host.activeInstallingModuleId === mod.id ||
          getModuleInstallFlights(host).has(mod.id))
      ) {
        continue
      }

      const boundResources = dao.resources.findResourcesByModuleSync(mod.id)
      let missingPhysical = false
      let needsClassicMobileClipBackfill = false

      if (mod.install_path) {
        try {
          const modAbsPath = host.resolvePhysicalPath(mod.install_path)
          if (!fs.existsSync(modAbsPath)) {
            missingPhysical = true
          }
        } catch {
          missingPhysical = true
        }
      }

      if (boundResources.length > 0) {
        const coreReadyForClassic =
          mod.id === 'engine_classic_light' &&
          (mod.install_state === 'active' || mod.install_state === 'installed_inactive') &&
          host.isClassicEngineCoreReady(boundResources)

        for (const res of boundResources) {
          let resExists = false
          try {
            const resAbsPath = host.resolvePhysicalPath(res.target_local_path)
            resExists = fs.existsSync(resAbsPath)
          } catch {
            resExists = false
          }

          if (res.download_state !== 'completed' || !resExists) {
            // 已安装/已激活模块的关联资源正处于当前进程的原子覆盖修复/重下中（如 reconcileVisualVocabResource），
            // 且既有物理目录仍在磁盘上服役时，绝不能在跨库交接或启动对账中将模块打回 not_installed。
            if (
              (mod.install_state === 'active' || mod.install_state === 'installed_inactive') &&
              res.download_state === 'downloading' &&
              resExists &&
              mrFlightHasActiveResourceDownload(host, res.resource_id)
            ) {
              continue
            }
            const currentLang =
              host.getConfigOrchestrator()?.getValue?.('DEFAULT_LANGUAGE') || 'zh-CN'
            const isZh = String(currentLang).toLowerCase().startsWith('zh')
            // 语言互斥处理：中文环境 mobile-clip 互斥放行；非中文环境 chinese-clip 互斥放行
            if (res.resource_id === 'mobile-clip' && isZh && coreReadyForClassic) {
              continue
            }
            if (res.resource_id === 'chinese-clip' && !isZh && coreReadyForClassic) {
              continue
            }
            if (res.resource_id === 'mobile-clip' && !isZh && coreReadyForClassic) {
              needsClassicMobileClipBackfill = true
              continue
            }
            missingPhysical = true
            break
          }
        }
      } else if (mod.install_state === 'downloading') {
        missingPhysical = true
      }

      if (missingPhysical) {
        dao.modules.updateInstallStateSync(mod.id, 'not_installed')
        resetModules.push(mod.id)
      } else if (needsClassicMobileClipBackfill) {
        host.deferredBackfillResources.add('mobile-clip')
        host.triggerCompanionBackfill('engine_classic_light', 'mobile-clip')
      }
    }
  }

  // 2.5 逆向自愈同目录跨区域切换（CN <-> INTL 共用 userData/modules/_shared 但主库按区域隔离）：
  // 若资源物理资产已在磁盘完整就绪，但当前区域库中 builtin_modules 仍为 not_installed，
  // 自动按独占槽位约束与共享 AI_EMBEDDING_PROFILE 偏好逆向收录为 active / installed_inactive 并补齐 serving epoch。
  try {
    await mrReconcileHealInstalledModulesFromDisk(host)
  } catch (healErr) {
    logger.warn(
      LogCategory.SYSTEM,
      '[ModularResource] 启动对账阶段磁盘逆向自愈异常（非致命，继续后续对账）:',
      healErr
    )
  }

  // 3. 启动期离线总包两阶段对账自愈与后台 Dry-Run 校验队列
  try {
    const { StartupReconciler } = await import('../modular-resource/startup-reconciler')
    const { OfflinePackageDao } = await import('../modular-resource/offline-package-dao')
    const db: Database = host.getDb()
    const offlineDao = new OfflinePackageDao(db)
    const isTestEnv = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST)
    await StartupReconciler.reconcileOnStartup({
      baseDir,
      pluginsRootDir,
      dao: offlineDao,
      db,
      skipDeferredQueue: isTestEnv
    })
  } catch (reconcileErr) {
    logger.warn(LogCategory.SYSTEM, '[ModularResource] 离线总包冷启动对账自愈异常:', reconcileErr)
  }

  // 3.5 冷启动 Step 2–5：持单锁串行执行 *.pending-apply 复验换入 + 双因子缓存复水 / 批量兼容体检（不阻断主流程）
  try {
    const isTestEnv = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST)
    const exePath = omniService?.resolveOmniExecutable?.() ?? undefined
    const preflightFn = host.compatPreflightFn
    const moduleVersionMap = new Map<string, string>()
    for (const m of dao.modules.listAllSync()) {
      if (m.version) moduleVersionMap.set(m.id, m.version)
    }

    await pluginAdmissionMutex.runExclusive('startup-reconcile', async lockToken => {
      const invalidatedResourceIds = new Set<string>()
      const snapshotPath = path.join(baseDir, DESKTOP_COMPAT_SNAPSHOT_FILENAME)
      const prevSnapshot = readDesktopCompatSnapshot(snapshotPath)
      const pendingItems = await recoverPendingApplyDirectories({
        sharedDir,
        db: host.getDb(),
        exePath,
        preflightFn,
        lockToken,
        getCurrentModuleVersion: modId => moduleVersionMap.get(modId),
        isUpgradeRequiredResource: resId =>
          host.compatVerdicts?.[resId]?.compatState === 'upgrade_required' ||
          prevSnapshot?.verdicts?.[resId]?.compatState === 'upgrade_required',
        onInvalidateResource: resId => {
          invalidatedResourceIds.add(resId)
        }
      })
      host.discardedPendingApplies = pendingItems.filter(p => p.status === 'discarded')
      if (host.discardedPendingApplies.length > 0) {
        logger.warn(
          LogCategory.SYSTEM,
          `[ModularResource] 启动期有 ${host.discardedPendingApplies.length} 个待生效离线更新未通过复验已丢弃: ${host.discardedPendingApplies.map((p: any) => `${p.resourceId}(${p.reason || 'unknown'})`).join(', ')}`
        )
      }

      // 生产环境无论 exePath 是否存在都必须 fail-closed 进入 runStartupCompatCheck（缺失二进制会标 check_failed）；
      // 单测环境仅在注入了 preflightFn 或存在真实 exePath 时执行，避免干扰未 mock 的存量单测
      if (preflightFn || (exePath && fs.existsSync(exePath)) || !isTestEnv) {
        const compatInputs: StartupCompatResourceInput[] = []
        const seenRes = new Set<string>()
        for (const mod of dao.modules.listAllSync()) {
          if (mod.install_state !== 'active' && mod.install_state !== 'installed_inactive') continue
          for (const res of dao.resources.findResourcesByModuleSync(mod.id)) {
            if (res.download_state !== 'completed' || seenRes.has(res.resource_id)) continue
            try {
              const absDir = host.resolvePhysicalPath(res.target_local_path)
              if (fs.existsSync(absDir)) {
                seenRes.add(res.resource_id)
                let minDesktopVersion: string | undefined
                let pluginContractVersion: number | undefined
                const readyPath = path.join(absDir, READY_MARKER_FILENAME)
                if (fs.existsSync(readyPath)) {
                  try {
                    const readyObj = JSON.parse(fs.readFileSync(readyPath, 'utf8'))
                    if (typeof readyObj?.min_desktop_version === 'string') {
                      minDesktopVersion = readyObj.min_desktop_version
                    }
                    if (typeof readyObj?.plugin_contract_version === 'number') {
                      pluginContractVersion = readyObj.plugin_contract_version
                    }
                  } catch {}
                }
                compatInputs.push({
                  resourceId: res.resource_id,
                  physicalDir: absDir,
                  moduleId: mod.id,
                  moduleVersion: mod.version,
                  minDesktopVersion,
                  pluginContractVersion
                })
              }
            } catch {}
          }
        }
        if (compatInputs.length > 0) {
          const snapshotPath = path.join(baseDir, DESKTOP_COMPAT_SNAPSHOT_FILENAME)
          const desktopVersion =
            process.env.FIREFLY_DESKTOP_VERSION ||
            (typeof electronApp !== 'undefined' ? electronApp.getVersion?.() : undefined) ||
            '4.0.2'
          const compatCheck = await runStartupCompatCheck({
            snapshotPath,
            desktopVersion,
            exePath,
            resources: compatInputs,
            preflightFn,
            invalidatedResourceIds
          })
          host.compatPreflightBuildId = compatCheck.preflightBuildId
          host.compatVerdicts = compatCheck.snapshot.verdicts
          host.checkFailedResources = new Set(compatCheck.checkFailedResourceIds)
          host.startupUpgradeRequiredResources = new Set(
            compatCheck.startupUpgradeRequiredResourceIds
          )
        }
      }
    })

    // 若启动期存在未挂载的 upgrade_required 资源，异步消费受限自动升级队列（单测环境需显式注入下载器避免真实外网请求）
    if (
      host.startupUpgradeRequiredResources &&
      host.startupUpgradeRequiredResources.size > 0 &&
      typeof host.triggerStartupAutoUpgradeIfNeeded === 'function' &&
      (!isTestEnv || typeof host.autoUpgradeDownloadToStagingFn === 'function')
    ) {
      void Promise.resolve(host.triggerStartupAutoUpgradeIfNeeded()).catch(err => {
        logger.warn(LogCategory.SYSTEM, '[ModularResource] 启动期受限自动升级队列异常:', err)
      })
    }
  } catch (compatErr) {
    logger.warn(LogCategory.SYSTEM, '[ModularResource] 冷启动兼容体检阶段异常:', compatErr)
  }

  // 4. 确保当前激活底座与 ConfigOrchestrator 的 AI_EMBEDDING_PROFILE 强一致
  await host.syncEmbeddingProfileToConfig()

  if (resetModules.length > 0 || resetDownloads.length > 0) {
    host.persistOnboardingStateIfStaging?.()
  }

  // 5. DB 延迟就绪兜底：若引擎早于主库上线导致初始边沿回调被跳过，此处非阻塞补触发一次 WeMM 对账
  const isTestEnv = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST)
  if (!isTestEnv) {
    void import('../ai/av-enhance-setup-service')
      .then(({ AvEnhanceSetupService }) => {
        const svc = AvEnhanceSetupService.getInstance()
        if (!svc.hasReconciledStartup()) {
          return svc.reconcileOnStartup({ force: true })
        }
        return undefined
      })
      .catch(err => {
        logger.warn(LogCategory.SYSTEM, '[ModularResource] 触发 WeMM 启动补对账失败:', err)
      })
  }

  return {
    cleanedTombstones,
    resetModules,
    resetDownloads
  }
}

/**
 * [Issue 04 收尾] 高频下载进度回调的节流包装（不改底层 SQL）。
 * 内存 liveProgress 始终即时更新，保证 UI 进度平滑；DB 仅在两种情况落盘：
 * ① 状态跃迁（由显式 flushProgress 调用负责，立即写）；
 * ② 距上次落盘 >= 3000ms 且进度字节有实质变化。
 * 并发分块回调可能乱序，取历史最大值防止进度回退。
 */
export function mrReconcileRecordDownloadProgress(
  host: any,
  moduleId: string,
  resourceId: string,
  downloadedBytes: number,
  percentage: number,
  speedBytesPerSec: number,
  isResumed: boolean
): void {
  // 终态闸：资源已进入 completed/failed/cancelled 后，并发分块的迟到回调
  // 不得再把 DB 状态写回 downloading（否则状态跃迁被覆盖、终端节流状态泄漏）。
  const recordedState = host.lastPersistedDownloadState.get(resourceId)
  if (
    recordedState === 'completed' ||
    recordedState === 'failed' ||
    recordedState === 'cancelled' ||
    recordedState === 'pending_delete'
  ) {
    return
  }

  const effectivePercentage = Math.max(percentage, host.lastLivePercentage.get(resourceId) ?? 0)
  host.lastLivePercentage.set(resourceId, effectivePercentage)
  host.liveProgress.set(moduleId, {
    percentage: effectivePercentage,
    speed_bytes_per_sec: speedBytesPerSec,
    is_resumed: isResumed
  })
  const state: DownloadState = 'downloading'
  const prev = host.pendingProgressPersist.get(resourceId)
  const effectiveBytes = Math.max(
    downloadedBytes,
    prev?.bytes ?? 0,
    host.lastPersistedBytes.get(resourceId) ?? 0
  )
  host.pendingProgressPersist.set(resourceId, { bytes: effectiveBytes, state })

  const lastAt = host.lastProgressPersistAt.get(resourceId) ?? 0
  const lastState = host.lastPersistedDownloadState.get(resourceId)
  const intervalElapsed =
    Date.now() - lastAt >= (ModularResourceService as any).PROGRESS_PERSIST_INTERVAL_MS
  // 状态跃迁必须立即落盘，避免崩溃丢状态；稳态进度按 3000ms 节流。
  const stateChanged = lastState !== undefined && lastState !== state
  // 用「已落盘字节」而非 pending 判据：flush 后 pending 被清空，若仅判 prev===undefined，
  // 满 3000ms 但进度未变也会重复写盘，违背「>=3000ms 且字节有实质变化」契约。
  const bytesChanged = host.lastPersistedBytes.get(resourceId) !== effectiveBytes
  if (stateChanged || (intervalElapsed && bytesChanged)) {
    host.flushProgress(resourceId)
  }
}

/**
 * @oss-thin-shell: 公开仓插件生命周期与本地 DB 状态对账薄壳；资产元数据与物理校验规则全部委派给 @firefly/shared（BUILTIN_PLUGIN_CATALOG_META / PluginPathResolver）。
 *
 * 轻量异步磁盘逆向自愈：
 * 适用于 CN / INTL 共用同一 userData（共享 modules/_shared 物理资产）但主库按区域隔离的场景，
 * 以及欢迎向导门禁（modular-resource:list）早于 initializeFullServices 完成时的冷启动竞态兜底。
 *
 * 契约：
 * - 单飞互斥（in-flight promise guard）：并发触发共享同一次执行，防独占槽位误降级与重复扫盘；
 * - 零外网、零子进程，仅做异步本地目录校验与短事务 DB 更新；
 * - 严守独占槽位（ux_exclusive_active_slot）：写入前重读最新 install_state，同槽位已有 active 时新收录模块标为 installed_inactive；
 * - base_embedding 优先按共享 ConfigOrchestrator 的 AI_EMBEDDING_PROFILE 决定激活底座（默认 engine_gemma_unified），
 *   并在无 serving/building epoch 时按 MAX(epoch)+1 幂等补建新代际。
 */
export async function mrReconcileHealInstalledModulesFromDisk(host: any): Promise<string[]> {
  if (host.healDiskInFlightPromise) {
    return host.healDiskInFlightPromise
  }

  const runPromise = runHealInstalledModulesFromDisk(host)
  host.healDiskInFlightPromise = runPromise
  try {
    return await runPromise
  } finally {
    if (host.healDiskInFlightPromise === runPromise) {
      host.healDiskInFlightPromise = null
    }
  }
}

async function runHealInstalledModulesFromDisk(host: any): Promise<string[]> {
  const baseDir: string = host.getBaseDir()
  const pluginsRootDir: string = host.getPluginsRootDir()

  const parsedRoot = path.parse(pluginsRootDir)
  if (parsedRoot.root && !(await existsAsync(parsedRoot.root))) {
    return []
  }

  const resolvedBaseDir = path.resolve(baseDir)
  const resolvedPluginsRoot = path.resolve(pluginsRootDir)
  const isDefaultElectronModules =
    path.basename(resolvedPluginsRoot).toLowerCase() === 'modules' &&
    path.basename(path.dirname(resolvedPluginsRoot)).toLowerCase() === 'electron' &&
    path.basename(resolvedBaseDir).toLowerCase() !== 'electron'
  if (isDefaultElectronModules) {
    return []
  }

  const dao: ModularResourceDao = host.getDao()

  // 1. 先对尚未标记 completed 的资源做一次轻量磁盘逆向收录（跳过 pending_delete 与在飞下载）
  const allResources = dao.resources.listAllSync()
  for (const res of allResources) {
    if (
      host.repairPendingResources.has(res.resource_id) ||
      res.download_state === 'completed' ||
      res.download_state === 'pending_delete'
    ) {
      continue
    }
    if (
      res.download_state === 'downloading' &&
      mrFlightHasActiveResourceDownload(host, res.resource_id)
    ) {
      continue
    }
    let targetAbsPath: string
    try {
      targetAbsPath = host.resolvePhysicalPath(res.target_local_path)
    } catch (pathErr) {
      logger.warn(
        LogCategory.SYSTEM,
        `[ModularResource] 逆向自愈解析资源物理路径失败，已跳过: ${res.resource_id}`,
        pathErr
      )
      continue
    }
    if (!(await existsAsync(targetAbsPath))) continue

    let files: string[]
    try {
      files = await fsp.readdir(targetAbsPath)
    } catch (readErr) {
      logger.warn(
        LogCategory.SYSTEM,
        `[ModularResource] 逆向自愈读取资源目录失败，已跳过: ${res.resource_id}`,
        readErr
      )
      continue
    }
    const catalogMeta = (
      BUILTIN_PLUGIN_CATALOG_META as Record<
        string,
        {
          requiredFileGroups?: readonly (readonly string[])[]
          minPrimaryFileBytes?: number
        }
      >
    )[res.resource_id]
    const isReady = catalogMeta
      ? await PluginPathResolver.checkRequiredFileGroupsAsync(
          targetAbsPath,
          catalogMeta.requiredFileGroups,
          catalogMeta.minPrimaryFileBytes
        )
      : hasAnyReadyMarkerFile(files)

    if (isReady) {
      dao.resources.markVerifiedSync(res.resource_id, true, res.expected_sha256 || undefined)
    }
  }

  // 2. 扫描 not_installed 模块：若其全部必需绑定资源均已 completed 且物理目录存在，则逆向自愈模块状态
  const wemmManagedModuleIds = new Set<string>(
    WEMM_MEDIA_ENHANCE_SLOT_SPECS.map(spec => spec.moduleId)
  )
  const currentLang = host.getConfigOrchestrator()?.getValue?.('DEFAULT_LANGUAGE') || 'zh-CN'
  const isZh = String(currentLang).toLowerCase().startsWith('zh')
  const preferredProfile = String(
    host.getConfigOrchestrator()?.getValue?.('AI_EMBEDDING_PROFILE') || ''
  ).toLowerCase()

  const candidates: Array<{ mod: BuiltinModuleRecord; needsClassicMobileClipBackfill: boolean }> =
    []

  for (const mod of dao.modules.listAllSync()) {
    if (mod.install_state !== 'not_installed') continue
    if (mod.availability === 'coming_soon') continue
    if (wemmManagedModuleIds.has(mod.id) || mod.id === TRANSLATION_PLUGIN_MODULE_ID) continue
    if (
      (Array.isArray(host.backgroundInstallQueue) &&
        host.backgroundInstallQueue.includes(mod.id)) ||
      host.activeInstallingModuleId === mod.id ||
      getModuleInstallFlights(host).has(mod.id)
    ) {
      continue
    }

    if (mod.install_path) {
      try {
        const modAbsPath = host.resolvePhysicalPath(mod.install_path)
        if (!(await existsAsync(modAbsPath))) continue
      } catch (modPathErr) {
        logger.warn(
          LogCategory.SYSTEM,
          `[ModularResource] 逆向自愈解析模块安装路径失败，已跳过: ${mod.id}`,
          modPathErr
        )
        continue
      }
    }

    const boundResources = dao.resources.findResourcesByModuleSync(mod.id)
    if (boundResources.length === 0) continue

    const coreReadyForClassic =
      mod.id === 'engine_classic_light' &&
      typeof host.isClassicEngineCoreReady === 'function' &&
      host.isClassicEngineCoreReady(boundResources)

    let allReady = true
    let needsClassicMobileClipBackfill = false

    for (const res of boundResources) {
      if (host.repairPendingResources.has(res.resource_id)) {
        allReady = false
        break
      }
      let resExists = false
      try {
        const resAbsPath = host.resolvePhysicalPath(res.target_local_path)
        resExists = await existsAsync(resAbsPath)
      } catch (resPathErr) {
        logger.warn(
          LogCategory.SYSTEM,
          `[ModularResource] 逆向自愈校验绑定资源路径失败: ${res.resource_id}`,
          resPathErr
        )
        resExists = false
      }
      if (res.download_state !== 'completed' || !resExists) {
        if (mod.id === 'engine_classic_light' && coreReadyForClassic) {
          if (res.resource_id === 'mobile-clip' && isZh) continue
          if (res.resource_id === 'chinese-clip' && !isZh) continue
          if (res.resource_id === 'mobile-clip' && !isZh) {
            needsClassicMobileClipBackfill = true
            continue
          }
        }
        allReady = false
        break
      }
    }

    if (allReady) {
      candidates.push({ mod, needsClassicMobileClipBackfill })
    }
  }

  if (candidates.length === 0) {
    return []
  }

  // base_embedding 槽位按共享 AI_EMBEDDING_PROFILE 偏好排序（默认优先 engine_gemma_unified），确保首选底座获得 active
  const baseEnginePriority = (modId: string): number => {
    if (preferredProfile === 'classic_light') {
      if (modId === 'engine_classic_light') return 0
      if (modId === 'engine_gemma_unified') return 1
    } else {
      if (modId === 'engine_gemma_unified') return 0
      if (modId === 'engine_classic_light') return 1
    }
    return 2
  }
  candidates.sort((a, b) => baseEnginePriority(a.mod.id) - baseEnginePriority(b.mod.id))

  const healedModules: string[] = []
  for (const { mod, needsClassicMobileClipBackfill } of candidates) {
    // 跨越异步磁盘校验后重读最新 DB 状态，防止并发安装/卸载/自愈覆写或误降级已激活模块
    const latestMod = dao.modules.findByIdSync?.(mod.id)
    if (latestMod && latestMod.install_state !== 'not_installed') {
      continue
    }

    const slot = mod.capability_slot
    const isExclusive = isExclusiveCapabilitySlot(slot)
    const existingActive = isExclusive && slot ? dao.modules.findActiveBySlotSync(slot) : null
    const targetState: ModuleInstallState =
      isExclusive && existingActive ? 'installed_inactive' : 'active'

    dao.modules.updateInstallStateSync(mod.id, targetState)
    healedModules.push(mod.id)

    if (targetState === 'active' && slot === 'base_embedding') {
      const servingEpoch = dao.epochs?.findServingEpochSync?.()
      const buildingEpoch = dao.epochs?.findBuildingEpochSync?.()
      if (!servingEpoch && !buildingEpoch && dao.epochs?.createEpochSync) {
        try {
          let nextEpoch = 1
          const db = host.getDb?.()
          if (db && typeof db.prepare === 'function') {
            const maxRow = db
              .prepare('SELECT COALESCE(MAX(epoch), 0) AS max_epoch FROM embedding_epochs')
              .get() as { max_epoch?: number } | undefined
            nextEpoch = (maxRow?.max_epoch ?? 0) + 1
          }
          const isClassic = mod.id.includes('classic')
          dao.epochs.createEpochSync({
            epoch: nextEpoch,
            module_id: mod.id,
            text_dim: isClassic ? 384 : 768,
            image_dim: isClassic ? 512 : 768,
            status: 'serving',
            reindex_cursor: null
          })
        } catch (epochErr) {
          logger.warn(
            LogCategory.SYSTEM,
            `[ModularResource] 逆向自愈补建 serving epoch 失败（非致命）: ${mod.id}`,
            epochErr
          )
        }
      }
    }

    if (needsClassicMobileClipBackfill) {
      host.deferredBackfillResources.add('mobile-clip')
      host.triggerCompanionBackfill('engine_classic_light', 'mobile-clip')
    }
  }

  if (healedModules.length > 0) {
    logger.info(
      LogCategory.SYSTEM,
      `[ModularResource] 检测到本地共享插件目录已有完整资产，已自动逆向自愈 ${healedModules.length} 个已安装模块`
    )
    if (typeof host.syncEmbeddingProfileToConfig === 'function') {
      await host.syncEmbeddingProfileToConfig()
    }
    host.persistOnboardingStateIfStaging?.()
  }

  return healedModules
}
