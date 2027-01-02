/**
 * 主进程启动数据库核心与健康检查阶段
 * 大文件模块化拆分：从 initialization.ts 原样迁出
 */

import { app } from 'electron'
import { logger, LogCategory, PluginPathResolver } from '@firefly/shared'
import type { LanguageCode } from '@firefly/types'
import { databaseService } from '../../runtime-services/database/database-service'
import { analysisQueueService } from '../../runtime-services/analysis-queue-service'
import { systemHealthService } from '../../runtime-services/system/system-health-service'
import { ConfigOrchestrator } from '../../config/config-orchestrator'
import { DirectoryContextService } from '../../runtime-services/filesystem/directory-context-service'
import { OrganizeRealDirectoryService } from '../../runtime-services/filesystem/organize-real-directory-service/index'
import { FileCleanupService } from '../../runtime-services/filesystem/file-cleanup-service'
import { fileWatcherService } from '../../runtime-services/filesystem/file-watcher-service'
import { workspaceAdmissionService } from '../../runtime-services/workspace/workspace-admission-service'
import { loadIgnoreRules } from '../../runtime-services/analysis/analysis-exclusion-service'
import { unifiedModelManager } from '../../runtime-services/llama/unified-model-manager'
import { omniClient } from '../../services/omni-client'
import { cloudSyncWorker } from '../../runtime-services/ai/cloud-sync-worker'
import { ConfigDbManager } from '../../runtime-services/config/config-db-manager'
import * as path from 'path'
import { type AppRegion } from '../worktree-env'
import {
  globalLlamaIndexService,
  coreEngine,
  setDirectoryContextService,
  setOrganizeRealDirectoryService,
  setFileCleanupService,
  setOrphanGcScheduler,
  orphanGcScheduler,
  virtualDirectoryService
} from '../state'
import { OrphanGcScheduler } from '../orphan-gc-scheduler'
import { recoverPendingFsJournals } from '../../runtime-services/filesystem/fs-journal-recovery'
import { changeLanguage } from '@app/languages'
import { mark } from '@pro/perf/startup-timeline'
import { settleGateOk, settleGateFailed } from '../startup-gates'
import { getEditionPolicy, type EditionPolicy } from '../../../shared/edition'
import { bootstrapAlightBundledModel } from '../ai/alight-bundled-model-bootstrap'
import { resolveAlightSourceDbPath } from '../migration/alight-inheritance'
import * as fs from 'fs'

export interface AlightEpoch1AnchorResult {
  ok: boolean
  anchored: boolean
  skippedReason?: string
  verifyMode?: string
  copiedBytes: 0
  existingServingEpoch?: number
  error?: string
}

/**
 * 萤核千寻（search_free）零拷贝 Trust-Ready 校验与单事务幂等 Epoch 1 锚定。
 *
 * 契约（Post-v1.8 Spec §2.3.1）：
 * 1. 通过已初始化的 PluginPathResolver 解析只读共享根 `_shared/emb-391b9a03`（零拷盘）；
 * 2. 先通过 Trust-Ready（.ready.json + stat.size + buildId，失败回退全量流式 SHA-256，仍失败 fail-closed）校验；
 * 3. 在单一 SQLite IMMEDIATE 事务内检查是否存在任何 `status = 'serving'` epoch：
 *    仅当不存在任何 `serving` epoch 时激活 `engine_gemma_unified` 并写入 `epoch = 1 (768, 768, 'serving')`，
 *    若已存在则保持原状绝不覆盖。
 */
export function anchorAlightEpoch1IfNeeded(
  db: NonNullable<typeof databaseService.db>,
  options?: {
    pluginsRootDir?: string
    expectedBuildId?: string
  }
): AlightEpoch1AnchorResult {
  let pluginsRoot: string
  try {
    pluginsRoot = options?.pluginsRootDir ?? PluginPathResolver.getPluginsRootDir()
  } catch (err) {
    return {
      ok: false,
      anchored: false,
      copiedBytes: 0,
      skippedReason: 'plugin_path_resolver_uninitialized',
      error: err instanceof Error ? err.message : String(err)
    }
  }

  const gemmaSharedDir = PluginPathResolver.getSharedResourceDirForRoot(pluginsRoot, 'emb-391b9a03')
  if (!fs.existsSync(path.join(gemmaSharedDir, '.ready.json'))) {
    return {
      ok: false,
      anchored: false,
      copiedBytes: 0,
      skippedReason: 'ready_marker_missing',
      error: `Missing bundled _shared/emb-391b9a03/.ready.json under ${pluginsRoot}`
    }
  }

  const bootRes = bootstrapAlightBundledModel({
    bundledDir: gemmaSharedDir,
    expectedBuildId: options?.expectedBuildId
  })
  if (!bootRes.ok) {
    return {
      ok: false,
      anchored: false,
      copiedBytes: 0,
      verifyMode: bootRes.verifyMode,
      error: bootRes.error || 'Trust-Ready verification failed'
    }
  }

  const tx = db.transaction(() => {
    const existingServing = db
      .prepare(
        "SELECT epoch, module_id, text_dim, image_dim FROM embedding_epochs WHERE status = 'serving' LIMIT 1"
      )
      .get() as
      | { epoch: number; module_id: string; text_dim: number; image_dim: number }
      | undefined

    if (existingServing) {
      return {
        anchored: false,
        existingServingEpoch: existingServing.epoch
      }
    }

    const now = Date.now()
    // 排他槽同步：仅在无 serving epoch 时确保 engine_gemma_unified 为唯一 active base_embedding
    try {
      db.prepare(
        "UPDATE builtin_modules SET install_state = 'installed', updated_at = ? WHERE capability_slot = 'base_embedding' AND install_state = 'active' AND id != 'engine_gemma_unified'"
      ).run(now)
      db.prepare(
        "UPDATE builtin_modules SET install_state = 'active', updated_at = ? WHERE id = 'engine_gemma_unified'"
      ).run(now)
    } catch (modErr) {
      logger.warn(
        LogCategory.MAIN,
        '[AlightBootstrap] 同步激活 builtin_modules.engine_gemma_unified 失败（继续锚定 Epoch 1）:',
        modErr
      )
    }

    const existingEpoch1 = db
      .prepare('SELECT epoch, status FROM embedding_epochs WHERE epoch = 1 LIMIT 1')
      .get() as { epoch: number; status: string } | undefined

    if (existingEpoch1) {
      db.prepare(
        "UPDATE embedding_epochs SET module_id = 'engine_gemma_unified', text_dim = 768, image_dim = 768, status = 'serving', reindex_cursor = NULL WHERE epoch = 1"
      ).run()
    } else {
      db.prepare(
        "INSERT INTO embedding_epochs (epoch, module_id, text_dim, image_dim, status, created_at, reindex_cursor) VALUES (1, 'engine_gemma_unified', 768, 768, 'serving', ?, NULL)"
      ).run(now)
    }

    return {
      anchored: true,
      existingServingEpoch: undefined
    }
  })

  const txResult = tx.immediate()
  return {
    ok: true,
    anchored: txResult.anchored,
    copiedBytes: 0,
    verifyMode: bootRes.verifyMode,
    existingServingEpoch: txResult.existingServingEpoch,
    ...(txResult.anchored ? {} : { skippedReason: 'serving_epoch_exists' })
  }
}

/**
 * 初始化数据库及依赖于数据库的服务
 */
/**
 * Critical 层纯本地数据库初始化（ST-P0-2：零网络、零外部进程，必须在 createMainWindow 之前完成）。
 * 含 databaseService.initialize + ConfigDbManager + recoverPendingFsJournals + reloadDatabase。
 * 任何致命失败均原样上浮并 settle dbReady 失败，绝不伪兜底。
 */
export async function initDatabaseCore(
  language: LanguageCode,
  force = false,
  region?: AppRegion
): Promise<void> {
  try {
    logger.debug(
      LogCategory.MAIN,
      `正在初始化数据库核心服务 (语言: ${language}${region ? `, 区域: ${region}` : ''}${force ? ', 强制重新初始化' : ''})...`
    )

    if (force && databaseService.db) {
      logger.debug(LogCategory.MAIN, '强制重新初始化：释放 Omni 只读连接并关闭旧数据库连接...')
      const currentDbPath =
        (databaseService.db as any)?.name || (databaseService.db as any)?.filename
      await omniClient.releaseTaxonomyDb(currentDbPath)
      await databaseService.close({ reason: 'switch' })
      virtualDirectoryService.reset()
      databaseService.clearPostMigrationCallbacks()
    }

    databaseService.registerPostMigrationCallback((db, currentLang) => {
      ConfigDbManager.getInstance().loadFromJson(db, currentLang)
    })

    ConfigOrchestrator.registerConfigDbManager(ConfigDbManager.getInstance())

    if (typeof changeLanguage === 'function') {
      try {
        await changeLanguage(language)
      } catch (err) {
        logger.warn(LogCategory.SYSTEM, '主进程切换 i18n 语言失败:', err)
      }
    }

    await databaseService.initialize(language, region)
    await ConfigDbManager.getInstance().initialize(language, force)

    workspaceAdmissionService.configureRuntimeDependencies({
      getDb: () => databaseService.db,
      systemRulesProvider: () => loadIgnoreRules()
    })

    const { modularResourceService } =
      await import('../../runtime-services/system/modular-resource-service')
    modularResourceService.configureRuntimeDependencies({
      getDb: () => databaseService.db,
      configOrchestrator: ConfigOrchestrator.getInstance()
    })
    modularResourceService.setConfigOrchestrator(ConfigOrchestrator.getInstance())
    // 正式区域主库刚初始化完成：同步消费欢迎向导无库首装期暂存的插件状态（内存或磁盘 JSON）
    const onboardingSync = modularResourceService.syncPendingOnboardingStateToRealDb()
    if (onboardingSync.error) {
      logger.warn(
        LogCategory.MAIN,
        '[Initialization] 首装暂存插件状态同步至正式主库异常（已保留快照待对账重试）:',
        onboardingSync.error
      )
    }

    const { workspacePolicyCommitService } =
      await import('../../runtime-services/workspace/workspace-policy-commit-service')
    workspacePolicyCommitService.configureDependencies({
      getDb: () => databaseService.db
    })

    unifiedModelManager.ensureLoaded(true)

    // 萤核千寻（search_free）冷启动：通过 PluginPathResolver 执行零拷贝 Trust-Ready 校验并单事务幂等锚定 Epoch 1
    if (getEditionPolicy().isSearchFree && databaseService.db) {
      try {
        const expectedBuildId =
          (process.env.ALIGHT_BUILD_ID || process.env.GITHUB_SHA || '').trim() ||
          (typeof app?.getVersion === 'function' ? app.getVersion() : undefined)
        const anchorRes = anchorAlightEpoch1IfNeeded(databaseService.db, {
          expectedBuildId
        })
        if (!anchorRes.ok) {
          if (anchorRes.skippedReason !== 'ready_marker_missing') {
            logger.warn(
              LogCategory.MAIN,
              `[AlightBootstrap] 内置模型 Trust-Ready 校验未通过: ${anchorRes.error || anchorRes.skippedReason || 'unknown'}`
            )
          }
        } else if (anchorRes.anchored) {
          logger.info(
            LogCategory.MAIN,
            `[AlightBootstrap] 零拷贝校验通过 (${anchorRes.verifyMode}) 并已单事务锚定 Epoch 1 (engine_gemma_unified, 768d/768d, copiedBytes=0)`
          )
        } else {
          logger.debug(
            LogCategory.MAIN,
            `[AlightBootstrap] 检测到已有 serving epoch=${anchorRes.existingServingEpoch}，保持原状跳过覆写 (${anchorRes.verifyMode})`
          )
        }
      } catch (bootErr) {
        logger.warn(LogCategory.MAIN, '[AlightBootstrap] 内置模型冷启检查异常:', bootErr)
      }
    } else if (!getEditionPolicy().isSearchFree && region) {
      // 完整版冷启动：探测同机是否存在萤核千寻源库以供纯净空库热继承链路感知
      try {
        const appDataDir = app.getPath('appData')
        const alightSourceDb = resolveAlightSourceDbPath(appDataDir, region)
        if (fs.existsSync(alightSourceDb)) {
          logger.info(
            LogCategory.MAIN,
            `[AlightInheritance] 检测到本机萤核千寻源库，可供纯净空库热继承: ${alightSourceDb}`
          )
        }
      } catch (inheritProbeErr) {
        logger.warn(LogCategory.MAIN, '[AlightInheritance] 源库探测异常:', inheritProbeErr)
      }
    }

    if (databaseService.db) {
      try {
        databaseService.db
          .prepare("DELETE FROM builtin_modules WHERE id = 'ai_organize_skill'")
          .run()
      } catch (cleanErr) {
        logger.warn(LogCategory.MAIN, '[Initialization] 清理 ai_organize_skill 记录失败:', cleanErr)
      }

      if (globalLlamaIndexService) {
        setDirectoryContextService(new DirectoryContextService(globalLlamaIndexService))
      }

      setOrganizeRealDirectoryService(new OrganizeRealDirectoryService(databaseService.db as any))
      const cleanupService = new FileCleanupService(databaseService.db)
      setFileCleanupService(cleanupService)

      orphanGcScheduler?.stop()
      const gcScheduler = new OrphanGcScheduler(cleanupService)
      setOrphanGcScheduler(gcScheduler)
      gcScheduler.start()

      // [Issue 04 收尾 / ST-P0-2] 启动期 fs_operation_journal 自愈必须在开放业务前完成；
      // 若抛出不可恢复致命异常，绝不吞掉伪兜底，由上层销毁 splash 并受控 exit(1)。
      await recoverPendingFsJournals(databaseService.db!)
      mark('db:journal-recovered')

      await analysisQueueService.reloadDatabase()
      mark('db:ready')
      settleGateOk('dbReady')
    } else {
      throw new Error('数据库初始化失败，未获得有效的数据库实例')
    }
  } catch (error) {
    settleGateFailed('dbReady', error)
    logger.error(LogCategory.MAIN, '初始化数据库核心服务失败:', error)
    throw error
  }
}

/**
 * Deferred 链 1（Phase 1 轻量项）：数据库就绪后的轻量上下文绑定、Tombstone 路径配置、工作区准入对账与云端同步订阅。
 * 默认 startWatchers = false（冷启动文件监听与 userTierService.initialize 已移至 Phase 2）；
 * 切语种等运行期重建入口按 fileWatcherService.isReady() 显式透传。
 */
export async function startDatabaseRuntimeWatchers(options?: {
  startWatchers?: boolean
  editionPolicy?: EditionPolicy
}): Promise<void> {
  if (!databaseService.db) return
  const policy = options?.editionPolicy ?? getEditionPolicy()

  if (options?.startWatchers === true) {
    // 切语种等运行期重建入口在文件监听服务已就绪时恢复自动监听
    await fileWatcherService.startAllAutoWatchers().catch(err => {
      logger.warn(LogCategory.MAIN, '启动文件监听失败:', err)
    })
  }

  try {
    const { workspaceRuntimeContextService } =
      await import('../../runtime-services/system/workspace-runtime-context-service')
    workspaceRuntimeContextService.initialize()
    workspaceRuntimeContextService.notifyChanged('database_ready')
  } catch (err) {
    logger.warn(
      LogCategory.MAIN,
      '[Initialization] 初始化 WorkspaceRuntimeContextService 异常:',
      err
    )
  }

  if (policy.hasCapability('av_enhance')) {
    try {
      const { initializeAvEnhanceRuntime } =
        await import('../../runtime-services/ai/av-enhance-runtime-bootstrap')
      initializeAvEnhanceRuntime(databaseService.db)
    } catch (err) {
      logger.warn(LogCategory.MAIN, '[Initialization] 初始化 AvEnhanceRuntime 异常:', err)
    }
  }

  try {
    const bilingualSupported = policy.hasCapability('subtitle_bilingual')
    const [{ initSubtitleRuntimeService }, { createElectronSubtitleBroadcaster }, { omniService }] =
      await Promise.all([
        import('../../runtime-services/ai/subtitle-runtime-service'),
        import('../../ipc/subtitles'),
        import('../../runtime-services/system/omni-service')
      ])
    const engineBridgeModule = bilingualSupported
      ? await import('../../runtime-services/engine-bridge')
      : null
    const resolveEngineBaseUrl = engineBridgeModule
      ? () => engineBridgeModule.engineBridgeService.getBaseUrl()
      : undefined
    const ensureEngineRunning = engineBridgeModule
      ? () =>
          engineBridgeModule.engineBridgeService.ensureRunning({ force: true, mode: 'language' })
      : undefined
    let releaseSubtitleYieldLease: (() => void) | null = null
    const subtitleService = initSubtitleRuntimeService({
      db: databaseService.db,
      broadcaster: createElectronSubtitleBroadcaster(),
      resolveOmniBaseUrl: () => omniService.getBaseUrl(),
      omniFetch: ((input, init) => {
        const target = typeof input === 'string' || input instanceof URL ? input : input.url
        return omniService.omniFetch(target, { ...(init ?? {}), kind: 'long' })
      }) as typeof fetch,
      resolveEngineBaseUrl,
      ensureEngineRunning,
      bilingualSupported,
      onForegroundStateChanged: async active => {
        if (active) {
          if (!releaseSubtitleYieldLease) {
            try {
              releaseSubtitleYieldLease = await analysisQueueService.acquireComputeYieldLease(
                'subtitle-p0-realtime',
                { scope: 'auto-by-gpu' }
              )
            } catch (err) {
              logger.warn(LogCategory.MAIN, '[SubtitleRuntime] 申请分析队列让路租约失败:', err)
            }
          }
        } else if (releaseSubtitleYieldLease) {
          const release = releaseSubtitleYieldLease
          releaseSubtitleYieldLease = null
          try {
            release()
          } catch (err) {
            logger.warn(LogCategory.MAIN, '[SubtitleRuntime] 释放分析队列让路租约失败:', err)
          }
        }
      }
    })
    try {
      const { moduleHibernationCoordinator } = await import('../../runtime-services/hibernation')
      moduleHibernationCoordinator.setSubtitleActiveChecker(() => subtitleService.isP0Active())
    } catch (hibErr) {
      logger.warn(
        LogCategory.MAIN,
        '[Initialization] 绑定实时字幕休眠守卫失败（忽略继续）:',
        hibErr
      )
    }
  } catch (err) {
    logger.warn(LogCategory.MAIN, '[Initialization] 初始化 SubtitleRuntimeService 异常:', err)
  }

  try {
    const { tombstoneGCService } =
      await import('../../runtime-services/modular-resource/tombstone-gc')
    const persistenceFile = path.join(
      app.getPath('userData'),
      'modules',
      '_pending_tombstones.json'
    )
    tombstoneGCService.setPersistenceFile(persistenceFile)
  } catch (err) {
    logger.warn(LogCategory.MAIN, '[Initialization] 配置 Tombstone 持久化异常:', err)
  }

  try {
    setImmediate(() => {
      void workspaceAdmissionService.reconcileAllWorkspacesOnStartup().catch(err => {
        logger.warn(LogCategory.MAIN, '启动期工作区准入对账自愈异常:', err)
      })
    })
  } catch (err) {
    logger.warn(LogCategory.MAIN, '[Initialization] 调度工作区准入对账异常:', err)
  }

  // 云端依赖（cloudSyncWorker + ConfigDbManager.syncFromCloud）严格受 account_cloud_sync 能力与 cloudReady 门闸双控
  if (policy.hasCapability('cloud_account')) {
    void import('../startup-gates')
      .then(async ({ gate }) => {
        const cloudSettlement = await gate('cloudReady')
        if (cloudSettlement.ok) {
          cloudSyncWorker.start()
          ConfigDbManager.getInstance()
            .syncFromCloud()
            .catch(err => {
              logger.error(LogCategory.CONFIG, '数据库初始化后同步云端配置失败:', err)
            })
        }
      })
      .catch(err => {
        logger.warn(LogCategory.MAIN, '[Initialization] 订阅 cloudReady 门闸异常:', err)
      })
  }
}

export async function initDatabaseAndDependentServices(
  language: LanguageCode,
  force = false,
  region?: AppRegion
): Promise<void> {
  await initDatabaseCore(language, force, region)
  await startDatabaseRuntimeWatchers({ startWatchers: fileWatcherService.isReady() })
  logger.debug(LogCategory.MAIN, '依赖数据库的业务服务初始化完成')
}

/** 模块级健康检查注册幂等守卫：全进程仅注册 1 次（切语种补跑 Lane B 不重复注册） */
let healthChecksRegistered = false

export function resetServiceHealthChecksForTest(): void {
  healthChecksRegistered = false
}

/**
 * 注册服务健康检查
 *
 * [N3] 周期健康巡检已停用（2026-11-27 决策），systemHealthService.start() 不再恢复；
 * 可用性由各能力用时检查与按需拉起保证，保留以下注册代码作命名防腐。
 */
export function registerServiceHealthChecks(): void {
  if (healthChecksRegistered) {
    return
  }
  healthChecksRegistered = true
  systemHealthService.registerServiceHealthCheck('database', async () => {
    try {
      const isConnected = await databaseService.isConnected()
      return {
        name: 'database',
        status: isConnected ? 'healthy' : 'critical',
        responseTime: 10,
        lastCheck: new Date(),
        details: { connected: isConnected }
      }
    } catch (error) {
      return {
        name: 'database',
        status: 'critical',
        responseTime: 0,
        lastCheck: new Date(),
        error: error instanceof Error ? error.message : String(error)
      }
    }
  })

  if (getEditionPolicy().hasCapability('generative_llm')) {
    systemHealthService.registerServiceHealthCheck('ai', async () => {
      try {
        if (!globalLlamaIndexService) {
          return {
            name: 'ai',
            status: 'warning',
            responseTime: 0,
            lastCheck: new Date(),
            details: { initialized: false, message: 'AI服务未创建' }
          }
        }

        const isInitialized = globalLlamaIndexService.isInitialized()
        return {
          name: 'ai',
          status: isInitialized ? 'healthy' : 'warning',
          responseTime: 5,
          lastCheck: new Date(),
          details: { initialized: isInitialized }
        }
      } catch (error) {
        return {
          name: 'ai',
          status: 'critical',
          responseTime: 0,
          lastCheck: new Date(),
          error: error instanceof Error ? error.message : String(error)
        }
      }
    })
  }

  systemHealthService.registerServiceHealthCheck('config', async () => {
    try {
      const config = ConfigOrchestrator.getInstance().getConfig()
      return {
        name: 'config',
        status: 'healthy',
        responseTime: 1,
        lastCheck: new Date(),
        details: { configLoaded: true }
      }
    } catch (error) {
      return {
        name: 'config',
        status: 'critical',
        responseTime: 0,
        lastCheck: new Date(),
        error: error instanceof Error ? error.message : String(error)
      }
    }
  })

  systemHealthService.registerServiceHealthCheck('core-engine', async () => {
    try {
      if (!coreEngine) {
        return {
          name: 'core-engine',
          status: 'warning',
          responseTime: 0,
          lastCheck: new Date(),
          details: { initialized: false, message: '引擎未初始化' }
        }
      }

      const isInitialized = coreEngine.isInitialized()
      const snapshot = coreEngine.getQueueSnapshot()

      return {
        name: 'core-engine',
        status: isInitialized ? 'healthy' : 'warning',
        responseTime: 2,
        lastCheck: new Date(),
        details: {
          initialized: isInitialized,
          queueStatus: snapshot
        }
      }
    } catch (error) {
      return {
        name: 'core-engine',
        status: 'critical',
        responseTime: 0,
        lastCheck: new Date(),
        error: error instanceof Error ? error.message : String(error)
      }
    }
  })

  logger.debug(LogCategory.MAIN, '服务健康检查注册完成')
}
