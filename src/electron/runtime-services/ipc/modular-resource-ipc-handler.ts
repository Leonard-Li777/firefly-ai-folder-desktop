/**
 * 插件中心与模块化资源生命周期 IPC 处理器
 *
 * 暴露通道：
 * - modular-resource:list -> 获取所有模块完整视图
 * - modular-resource:install -> 幂等下载并安装模块（推送 modular-resource:progress 事件）
 * - modular-resource:uninstall -> 卸载模块与关联资源两阶段 Tombstone 回收
 * - modular-resource:update-state -> 切换模块启用状态、更新 user_config 或变体
 * - modular-resource:sync-catalog -> 增量同步目录元数据（IN-04 版本防回退）
 * - modular-resource:reconcile -> 执行启动期对账与孤儿清理
 */

import { ipcMain, BrowserWindow, dialog, app } from 'electron'
import { promises as fsp } from 'fs'
import * as path from 'path'
import { logger, LogCategory } from '@firefly/shared'
import { toOfflineImportRejection } from '../modular-resource/offline-package-base'
import { existsAsync, readdirTyped } from '../../infra/fs'
import { isE2EMode } from '../e2e/e2e-gate'
import { ProbeBridgeService } from '../e2e/probe-bridge'
import {
  modularResourceService,
  type IModularResourceService,
  type ModuleDownloadProgressEvent,
  type CatalogModuleEntry
} from '../system/modular-resource-service'
import { safeRestartApp } from '../system/app-lifecycle'
import {
  gate as waitForStartupGate,
  isStartupGatesInitialized,
  type GateSettlement
} from '../../main/startup-gates'
import {
  EnvironmentVisibilityCoordinator,
  type EnvironmentVisibilityEnvelope
} from '../modular-resource/environment-visibility'
import {
  TRANSLATION_PLUGIN_MODULE_ID,
  getTranslationModelSetupService,
  isTranslationModelInstalledSync,
  resolveTranslationModelDir
} from '../ai/translation-model-setup-service'

const DB_READY_GATE_TIMEOUT_MS = 10_000

/**
 * 启动期/热更新竞态防护：IPC 在 databaseService.initialize() 之前注册，
 * 若渲染进程在正式主库就绪前提前调用模块化资源 IPC，会误命中空的 :memory: 首装暂存库，
 * 导致 App.tsx 欢迎向导强门禁误判 base_engine_missing 并打回欢迎向导 Step 2，或写入丢失。
 *
 * 契约：
 * - 单测/隔离环境未初始化 startup gates：直接放行；
 * - 无库首装态（!isDatabaseGateReady()）：main/index.ts 在创建窗口前已 settleGateOk('dbReady')，零阻塞；
 * - 门闸失败落地：显式抛错上浮，禁止将 DB 故障伪装成空列表触发误判；
 * - 有界超时熔断（默认 10s）：防止底层 I/O 异常卡死渲染进程。
 */
export async function ensureModularResourceDbReady(
  action: string,
  timeoutMs = DB_READY_GATE_TIMEOUT_MS
): Promise<void> {
  if (!isStartupGatesInitialized()) {
    return
  }

  let timer: ReturnType<typeof setTimeout> | null = null
  const timeoutSentinel = Symbol('db_ready_timeout')
  let result: GateSettlement | typeof timeoutSentinel

  try {
    result = await Promise.race<GateSettlement | typeof timeoutSentinel>([
      waitForStartupGate('dbReady'),
      new Promise<typeof timeoutSentinel>(resolve => {
        timer = setTimeout(() => resolve(timeoutSentinel), timeoutMs)
      })
    ])
  } finally {
    if (timer !== null) {
      clearTimeout(timer)
    }
  }

  if (result === timeoutSentinel) {
    logger.warn(
      LogCategory.MAIN,
      `[ModularResourceIPC] ${action} 等待 dbReady 门闸超时 (${timeoutMs}ms)，按 fail-closed 拒绝以避免误读/误写空暂存库`
    )
    throw new Error(`DB_GATE_TIMEOUT: ${action} timed out after ${timeoutMs}ms`)
  }

  if (!result.ok) {
    logger.warn(
      LogCategory.MAIN,
      `[ModularResourceIPC] ${action} 等待 dbReady 门闸失败落地 (${result.reason})`
    )
    throw new Error(`DB_GATE_FAILED: ${result.reason}`)
  }
}

export function broadcastEnvironmentVisibility(envelope: EnvironmentVisibilityEnvelope): void {
  try {
    const windows = BrowserWindow.getAllWindows()
    for (const win of windows) {
      if (!win.isDestroyed()) {
        win.webContents.send('modular-resource:environment-visibility-changed', envelope)
      }
    }
  } catch (err) {
    logger.warn(LogCategory.MAIN, '[ModularResourceIPC] 广播环境可见性变更失败:', err)
  }
}

export function broadcastModularResourceProgress(event: ModuleDownloadProgressEvent): void {
  try {
    const windows = BrowserWindow.getAllWindows()
    for (const win of windows) {
      if (!win.isDestroyed()) {
        win.webContents.send('modular-resource:progress', event)
      }
    }
  } catch (err) {
    logger.warn(LogCategory.MAIN, '[ModularResourceIPC] 广播下载进度失败:', err)
  }
}

export function broadcastOfflineImportProgress(event: {
  stage: 'verifying' | 'extracting' | 'committing' | 'completed'
  fileName: string
  percentage: number
}): void {
  try {
    const windows = BrowserWindow.getAllWindows()
    for (const win of windows) {
      if (!win.isDestroyed()) {
        win.webContents.send('modular-resource:offline-import-progress', event)
      }
    }
  } catch (err) {
    logger.warn(LogCategory.MAIN, '[ModularResourceIPC] 广播离线包导入进度失败:', err)
  }
}

export function registerModularResourceIpcHandlers(
  service: IModularResourceService = modularResourceService
): void {
  logger.info(LogCategory.MAIN, '正在注册 ModularResource IPC 处理器...')

  // 为后台静默安装队列注入窗口进度广播通道
  if (typeof service.setProgressBroadcaster === 'function') {
    service.setProgressBroadcaster(progressEvt => {
      broadcastModularResourceProgress(progressEvt)
    })
  }

  let devModeEnabled = typeof app !== 'undefined' ? !app.isPackaged : true

  ipcMain.handle(
    'modular-resource:list',
    async (
      _event,
      filter?: { scope?: 'market' | 'installed'; category?: string; includeDraft?: boolean }
    ) => {
      try {
        await ensureModularResourceDbReady('list')
        const effectiveDevMode =
          typeof app !== 'undefined' && app.isPackaged ? false : devModeEnabled
        const listFilter = {
          ...filter,
          includeDraft: filter?.includeDraft ?? effectiveDevMode
        }
        let modules = service.listModules(listFilter)

        // 同目录跨区域切换（CN <-> INTL 共用 userData/modules/_shared 但主库按区域隔离）与冷启动竞态兜底：
        // 若当前区域库尚无已安装基础检索引擎，先执行轻量绑定补齐与磁盘逆向自愈，避免欢迎向导门禁误判 base_engine_missing。
        const hasInstalledBaseEngine = modules.some(
          m =>
            (m.capability_slot === 'base_embedding' ||
              m.id === 'engine_classic_light' ||
              m.id === 'engine_gemma_unified') &&
            (m.install_state === 'active' || m.install_state === 'installed_inactive')
        )
        if (
          !hasInstalledBaseEngine &&
          typeof (service as any).healInstalledModulesFromDisk === 'function'
        ) {
          try {
            if (typeof (service as any).reconcileBuiltinModuleBindingsSync === 'function') {
              ;(service as any).reconcileBuiltinModuleBindingsSync()
            }
            const healed = await (service as any).healInstalledModulesFromDisk()
            if (Array.isArray(healed) && healed.length > 0) {
              modules = service.listModules(listFilter)
            }
          } catch (healErr) {
            logger.warn(
              LogCategory.MAIN,
              '[ModularResourceIPC] list 磁盘逆向自愈已安装模块失败（非致命）:',
              healErr
            )
          }
        }

        // 冷启动竞态与历史路径缺失自愈兜底：
        // 1. 若冷启动对账早于 firefly-ai-engine 上线导致通用离线翻译仍停留在 not_installed；
        // 2. 或历史版本因 catalog_version_regression 拦截导致 install_state='active' 但 install_path 为空；
        // 当引擎就绪且磁盘 4 个模型文件已完整落盘时，即时回填 install_path 并自愈为 active。
        const isTestEnv = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST)
        const translationMod = modules.find(m => m.id === TRANSLATION_PLUGIN_MODULE_ID)
        const needsTranslationSelfHeal =
          translationMod?.install_state === 'not_installed' ||
          (translationMod?.install_state === 'active' && !translationMod.install_path)
        if (!isTestEnv && needsTranslationSelfHeal) {
          try {
            const setupService = getTranslationModelSetupService()
            const modelsDir =
              typeof setupService.resolveModelsDirDetailed === 'function'
                ? (await setupService.resolveModelsDirDetailed()).modelsDir
                : await setupService.getModelsDir()
            if (modelsDir && isTranslationModelInstalledSync(modelsDir)) {
              const dao = (service as any).getDao?.()
              if (dao?.modules) {
                const expectedInstallPath = resolveTranslationModelDir(modelsDir)
                dao.modules.updateInstallPathSync(TRANSLATION_PLUGIN_MODULE_ID, expectedInstallPath)
                if (translationMod?.install_state === 'not_installed') {
                  dao.modules.updateInstallStateSync(TRANSLATION_PLUGIN_MODULE_ID, 'active')
                  logger.info(
                    LogCategory.MAIN,
                    `[ModularResourceIPC] list 检测到通用离线翻译模型已落盘 (${expectedInstallPath})，即时自愈为 active`
                  )
                } else {
                  logger.info(
                    LogCategory.MAIN,
                    `[ModularResourceIPC] list 检测到通用离线翻译 install_path 缺失，已自动回填 (${expectedInstallPath})`
                  )
                }
                return service.listModules(listFilter)
              }
            }
          } catch (selfHealErr) {
            logger.warn(
              LogCategory.MAIN,
              `[ModularResourceIPC] list 通用离线翻译自愈检查跳过: ${
                selfHealErr instanceof Error ? selfHealErr.message : String(selfHealErr)
              }`
            )
          }
        }

        return modules
      } catch (err: any) {
        // 启动时序竞态防御：首次运行/升级时窗口提前创建（main/index.ts:875），
        // 渲染进程可能在 databaseService.initialize() 完成前调用本接口。
        // 此时 getDb() 抛出 DB_NOT_INITIALIZED，返回空列表避免崩溃，
        // 数据库就绪后前端重新请求会返回真实数据。
        const errMsg = String(err?.message || '')
        if (
          err?.code === 'DB_NOT_INITIALIZED' ||
          errMsg.includes('DB_NOT_INITIALIZED') ||
          errMsg.includes('Database not initialized') ||
          errMsg.includes('数据库尚未初始化')
        ) {
          logger.warn(LogCategory.MAIN, '[ModularResourceIPC] list 时数据库未就绪，返回空列表')
          return []
        }
        logger.error(LogCategory.MAIN, '[ModularResourceIPC] list 失败:', err)
        throw err
      }
    }
  )

  ipcMain.handle('modular-resource:get-environment-visibility', async () => {
    const isPackaged = typeof app !== 'undefined' ? app.isPackaged : false
    return EnvironmentVisibilityCoordinator.getInstance().getEnvelope(isPackaged)
  })

  ipcMain.handle(
    'modular-resource:set-developer-mode',
    async (_event, payload: { enabled: boolean }) => {
      const isPackaged = typeof app !== 'undefined' ? app.isPackaged : false
      devModeEnabled = !!payload.enabled
      const envelope = EnvironmentVisibilityCoordinator.getInstance().setDeveloperMode(
        payload.enabled,
        isPackaged
      )
      broadcastEnvironmentVisibility(envelope)
      return envelope
    }
  )

  ipcMain.handle('modular-resource:get-dev-mode', async () => {
    const effective = typeof app !== 'undefined' && app.isPackaged ? false : devModeEnabled
    return { enabled: devModeEnabled, devModeEffective: effective }
  })

  ipcMain.handle('modular-resource:set-dev-mode', async (_event, payload: { enabled: boolean }) => {
    const isPackaged = typeof app !== 'undefined' ? app.isPackaged : false
    devModeEnabled = !!payload.enabled
    const envelope = EnvironmentVisibilityCoordinator.getInstance().setDeveloperMode(
      payload.enabled,
      isPackaged
    )
    broadcastEnvironmentVisibility(envelope)
    return { devModeEffective: envelope.visibility.developerModeEnabled }
  })

  ipcMain.handle(
    'modular-resource:install',
    async (_event, moduleId: string, options?: { skipLocalPreset?: boolean }) => {
      try {
        await ensureModularResourceDbReady(`install(${moduleId})`)
        const res = await service.installModule(
          moduleId,
          progressEvt => {
            broadcastModularResourceProgress(progressEvt)
          },
          options
        )
        if (res?.install_state === 'active') {
          const { syncPluginPreviewersFromDir } = await import('../preview/plugin-previewer-bridge')
          const rootDir = res.install_path || path.join(service.getPluginsRootDir(), moduleId)
          syncPluginPreviewersFromDir({
            pluginId: moduleId,
            action: 'updated',
            rootDir,
            isOfficialCertified: res.author_code === 'official'
          })
        }
        return res
      } catch (err: any) {
        logger.error(LogCategory.MAIN, `[ModularResourceIPC] install(${moduleId}) 失败:`, err)
        throw err
      }
    }
  )

  ipcMain.handle(
    'modular-resource:enqueue-background-installs',
    async (_event, moduleIds: string[]) => {
      try {
        await ensureModularResourceDbReady('enqueue-background-installs')
        const res = await service.enqueueBackgroundInstalls(moduleIds)
        return res
      } catch (err: any) {
        logger.error(
          LogCategory.MAIN,
          `[ModularResourceIPC] enqueue-background-installs 失败:`,
          err
        )
        throw err
      }
    }
  )

  ipcMain.handle('modular-resource:uninstall', async (_event, moduleId: string) => {
    try {
      await ensureModularResourceDbReady(`uninstall(${moduleId})`)
      // 先吊销静态快照并广播 uninstalled，避免卸载过程中活跃 iframe 继续读取文件或造成 Windows 文件句柄占用
      const { syncPluginPreviewersFromDir } = await import('../preview/plugin-previewer-bridge')
      syncPluginPreviewersFromDir({ pluginId: moduleId, action: 'uninstalled' })
      try {
        return await service.uninstallModule(moduleId)
      } catch (uninstallErr) {
        const current = service.getModule(moduleId)
        if (current?.install_state === 'active') {
          const rootDir = current.install_path || path.join(service.getPluginsRootDir(), moduleId)
          syncPluginPreviewersFromDir({
            pluginId: moduleId,
            action: 'enabled',
            rootDir,
            isOfficialCertified: current.author_code === 'official'
          })
        }
        throw uninstallErr
      }
    } catch (err: any) {
      logger.error(LogCategory.MAIN, `[ModularResourceIPC] uninstall(${moduleId}) 失败:`, err)
      throw err
    }
  })

  ipcMain.handle(
    'modular-resource:update-state',
    async (
      _event,
      moduleId: string,
      patch: {
        active?: boolean
        userConfig?: Record<string, unknown> | string | null
        selectedVariant?: string
        userConsent?: boolean
      }
    ) => {
      try {
        await ensureModularResourceDbReady(`update-state(${moduleId})`)
        const res = await service.updateModuleState(moduleId, patch)
        if (typeof patch.active === 'boolean') {
          const { syncPluginPreviewersFromDir } = await import('../preview/plugin-previewer-bridge')
          const rootDir = res?.install_path || path.join(service.getPluginsRootDir(), moduleId)
          syncPluginPreviewersFromDir({
            pluginId: moduleId,
            action: patch.active ? 'enabled' : 'disabled',
            rootDir,
            isOfficialCertified: res?.author_code === 'official'
          })
        }
        return res
      } catch (err: any) {
        logger.error(LogCategory.MAIN, `[ModularResourceIPC] update-state(${moduleId}) 失败:`, err)
        throw err
      }
    }
  )

  ipcMain.handle('modular-resource:sync-catalog', async (_event, entries: CatalogModuleEntry[]) => {
    try {
      await ensureModularResourceDbReady('sync-catalog')
      return await service.syncCatalog(entries)
    } catch (err: any) {
      logger.error(LogCategory.MAIN, '[ModularResourceIPC] sync-catalog 失败:', err)
      throw err
    }
  })

  ipcMain.handle('modular-resource:reconcile', async () => {
    try {
      await ensureModularResourceDbReady('reconcile')
      const res = await service.reconcileOnStartup()
      const { hydrateActivePluginPreviewers } = await import('../preview/plugin-previewer-bridge')
      hydrateActivePluginPreviewers(service.listModules(), service.getPluginsRootDir())
      return res
    } catch (err: any) {
      logger.error(LogCategory.MAIN, '[ModularResourceIPC] reconcile 失败:', err)
      throw err
    }
  })

  ipcMain.handle('modular-resource:abort-all', async () => {
    try {
      const { fileDownloadService } = await import('../system/file-download-service')
      fileDownloadService.abortAll()
      return true
    } catch (err: any) {
      logger.error(LogCategory.MAIN, '[ModularResourceIPC] abort-all 失败:', err)
      return false
    }
  })

  ipcMain.handle(
    'modular-resource:smoke-test',
    async (
      _event,
      payload: {
        profile: 'classic_light' | 'gemma_unified'
        model_paths?: Record<string, string>
        test_tokens?: string[]
      }
    ) => {
      try {
        const { omniService } = await import('../system/omni-service')
        return await omniService.runSmokeTest({
          profile: payload.profile,
          model_paths: payload.model_paths || {},
          test_tokens: payload.test_tokens
        })
      } catch (err: any) {
        logger.error(LogCategory.MAIN, '[ModularResourceIPC] smoke-test 失败:', err)
        return { success: false, error: err?.message || String(err) }
      }
    }
  )

  ipcMain.handle('modular-resource:get-pending-tombstones', async () => {
    try {
      return service.getPendingTombstones()
    } catch (err: any) {
      logger.error(LogCategory.MAIN, '[ModularResourceIPC] get-pending-tombstones 失败:', err)
      return []
    }
  })

  ipcMain.handle('modular-resource:has-pending-tombstones', async () => {
    try {
      return service.hasPendingTombstones()
    } catch (err: any) {
      logger.error(LogCategory.MAIN, '[ModularResourceIPC] has-pending-tombstones 失败:', err)
      return false
    }
  })

  ipcMain.handle('modular-resource:restart-app', async () => {
    try {
      await safeRestartApp()
      return true
    } catch (err: any) {
      logger.error(LogCategory.MAIN, '[ModularResourceIPC] restart-app 失败:', err)
      return false
    }
  })

  ipcMain.handle('modular-resource:export-offline-bundle', async () => {
    try {
      const res = await dialog.showSaveDialog({
        title: '导出离线插件总包',
        defaultPath: 'firefly-offline-bundle.ffbundle',
        filters: [{ name: 'Firefly 离线总包 (*.ffbundle)', extensions: ['ffbundle', 'ffp', 'zip'] }]
      })
      if (res.canceled || !res.filePath) return null
      return await service.exportOfflineBundle(res.filePath)
    } catch (err: unknown) {
      logger.error(LogCategory.MAIN, '[ModularResourceIPC] export-offline-bundle 失败:', err)
      throw err
    }
  })

  ipcMain.handle(
    'modular-resource:export-offline-package',
    async (_event, payload: { moduleId: string; targetFilePath?: string }) => {
      try {
        let dest = payload.targetFilePath
        if (!dest) {
          const res = await dialog.showSaveDialog({
            title: '导出离线插件包',
            defaultPath: `${payload.moduleId}.ffp`,
            filters: [{ name: 'Firefly 离线插件包 (*.ffp)', extensions: ['ffp', 'zip'] }]
          })
          if (res.canceled || !res.filePath) return null
          dest = res.filePath
        }
        return await service.exportOfflinePackage(payload.moduleId, dest)
      } catch (err: any) {
        logger.error(
          LogCategory.MAIN,
          `[ModularResourceIPC] export-offline-package(${payload.moduleId}) 失败:`,
          err
        )
        throw err
      }
    }
  )

  ipcMain.handle(
    'modular-resource:import-offline-package',
    async (
      _event,
      payload?: {
        archivePath?: string
        preferredEngineId?: string
        autoActivateModuleIds?: string[]
      }
    ) => {
      try {
        let src = payload?.archivePath
        if (!src) {
          const res = await dialog.showOpenDialog({
            title: '导入离线总包',
            properties: ['openFile'],
            filters: [
              {
                name: 'Firefly 离线包 (*.ffbundle, *.ffp, *.zip)',
                extensions: ['ffbundle', 'ffp', 'zip']
              }
            ]
          })
          if (res.canceled || !res.filePaths || res.filePaths.length === 0) return null
          src = res.filePaths[0]
        }
        broadcastOfflineImportProgress({
          stage: 'verifying',
          fileName: path.basename(src),
          percentage: 15
        })
        const importRes = await service.importOfflinePackage(src, {
          preferredEngineId: payload?.preferredEngineId,
          autoActivateModuleIds: Array.isArray(payload?.autoActivateModuleIds)
            ? payload.autoActivateModuleIds
            : undefined,
          onProgress: broadcastOfflineImportProgress
        })
        const { hydrateActivePluginPreviewers } = await import('../preview/plugin-previewer-bridge')
        hydrateActivePluginPreviewers(service.listModules(), service.getPluginsRootDir())
        return importRes
      } catch (err: any) {
        logger.error(LogCategory.MAIN, '[ModularResourceIPC] import-offline-package 失败:', err)
        const rejection = toOfflineImportRejection(err)
        throw new Error(`[${rejection.userErrorCode}] ${rejection.userMessage}`)
      }
    }
  )

  ipcMain.handle('modular-resource:pick-and-import-local-plugin', async event => {
    try {
      const { PluginImporter } = await import('../plugin/plugin-importer')
      // 显式传入 service 当前生效根目录：首次运行向导设定新目录后，
      // PluginPathResolver 仍锁定启动期旧根，这里必须以 service 为准，避免插件落到旧目录。
      const importer = new PluginImporter({ targetBaseDir: service.getPluginsRootDir() })
      const win = BrowserWindow.fromWebContents(event.sender) ?? undefined
      const res = await importer.pickAndImportLocalPlugin(win)
      if (res.canceled) {
        return { canceled: true }
      }
      if (res.error) {
        return { canceled: false, error: res.error }
      }
      const view = res.module ? service.getModule(res.module.id) : null
      if (view?.install_state === 'active') {
        const { syncPluginPreviewersFromDir } = await import('../preview/plugin-previewer-bridge')
        const rootDir = view.install_path || path.join(service.getPluginsRootDir(), view.id)
        syncPluginPreviewersFromDir({
          pluginId: view.id,
          action: 'updated',
          rootDir,
          isOfficialCertified: view.author_code === 'official'
        })
      }
      return { canceled: false, module: view }
    } catch (err: any) {
      logger.error(LogCategory.MAIN, '[ModularResourceIPC] pick-and-import-local-plugin 失败:', err)
      return { canceled: false, error: err?.message || '导入失败' }
    }
  })

  // 获取插件目录详细信息与运行态状态
  ipcMain.handle('modular-resource:get-plugin-dir-info', async () => {
    try {
      return await service.getPluginDirInfo()
    } catch (err: any) {
      logger.error(LogCategory.MAIN, '[ModularResourceIPC] get-plugin-dir-info 失败:', err)
      throw err
    }
  })

  // 调起系统原生文件夹选择器 (Issue 06)
  ipcMain.handle('modular-resource:pick-directory', async event => {
    try {
      const win = BrowserWindow.fromWebContents(event.sender) ?? undefined
      const res = await dialog.showOpenDialog(win as any, {
        title: '选择插件与模型存储文件夹',
        properties: ['openDirectory', 'createDirectory', 'dontAddToRecent']
      })
      if (res.canceled || !res.filePaths || res.filePaths.length === 0) {
        return { canceled: true }
      }
      return { canceled: false, selectedPath: res.filePaths[0] }
    } catch (err: any) {
      logger.error(LogCategory.MAIN, '[ModularResourceIPC] pick-directory 失败:', err)
      return { canceled: false, error: err?.message || '打开选择器失败' }
    }
  })

  // 校验候选路径合法性（11步管线校验与诊断）
  ipcMain.handle(
    'modular-resource:validate-plugin-dir',
    async (_event, payload: { targetPath: string }) => {
      try {
        return await service.validatePluginDir(payload?.targetPath ?? '')
      } catch (err: any) {
        logger.error(LogCategory.MAIN, '[ModularResourceIPC] validate-plugin-dir 失败:', err)
        return {
          valid: false,
          errorCode: 'PATH_NOT_WRITABLE',
          errorMessage: err?.message || '校验失败'
        }
      }
    }
  )

  // 发起目录迁移
  ipcMain.handle(
    'modular-resource:change-plugin-dir',
    async (_event, payload: { targetPath: string }) => {
      try {
        return await service.changePluginDirectory(payload?.targetPath ?? '')
      } catch (err: any) {
        logger.error(LogCategory.MAIN, '[ModularResourceIPC] change-plugin-dir 失败:', err)
        return {
          success: false,
          errorCode: err?.code ?? 'PATH_NOT_WRITABLE'
        }
      }
    }
  )

  // 首次运行引导期设定插件安装目录（无资产可迁移，不进入 PENDING_RESTART 写冻结）
  // 与插件中心的 change-plugin-dir 严格区分：后者仍走两阶段迁移 + 重启生效。
  ipcMain.handle(
    'modular-resource:apply-initial-plugin-dir',
    async (_event, payload: { targetPath: string }) => {
      try {
        return await service.applyInitialPluginDirectory(payload?.targetPath ?? '')
      } catch (err: any) {
        logger.error(LogCategory.MAIN, '[ModularResourceIPC] apply-initial-plugin-dir 失败:', err)
        return {
          success: false,
          errorCode: err?.code ?? 'PATH_NOT_WRITABLE'
        }
      }
    }
  )

  // 取消正在执行的目录迁移 (仅在 PRECHECK/STAGING/VERIFYING 生效)
  ipcMain.handle('modular-resource:cancel-dir-migration', async () => {
    try {
      return await service.cancelDirMigration()
    } catch (err: any) {
      logger.error(LogCategory.MAIN, '[ModularResourceIPC] cancel-dir-migration 失败:', err)
      return {
        cancelled: false,
        errorCode: err?.code
      }
    }
  })

  // 清理历史旧目录残留
  ipcMain.handle('modular-resource:cleanup-old-dir', async () => {
    try {
      return await service.cleanupOldPluginDirectory()
    } catch (err: any) {
      logger.error(LogCategory.MAIN, '[ModularResourceIPC] cleanup-old-dir 失败:', err)
      return {
        success: false,
        freedBytes: 0,
        errorCode: err?.code ?? 'PATH_NOT_WRITABLE'
      }
    }
  })

  // 忽略历史旧目录清理提示
  ipcMain.handle('modular-resource:dismiss-old-dir-cleanup', async () => {
    service.dismissOldDirCleanup()
    return true
  })

  // 检查是否已忽略历史旧目录清理提示
  ipcMain.handle('modular-resource:is-old-dir-cleanup-dismissed', async () => {
    return service.isOldDirCleanupDismissed()
  })

  // E2E 模式注册只读探针处理器 (Spec §3.4 / §5.3)
  if (isE2EMode()) {
    ProbeBridgeService.registerScopeHandler('embedding-epoch', async () => {
      try {
        const dao = service.getDao()
        const serving = dao.epochs.findServingEpochSync()
        return {
          epoch: serving?.epoch ?? 1,
          activeSlotId: serving?.module_id ?? null
        }
      } catch {
        return { epoch: 1, activeSlotId: null }
      }
    })

    ProbeBridgeService.registerScopeHandler('dir-switch-intent', async () => {
      try {
        const intentsDir = path.join(service.getBaseDir(), '.intents')
        const intents: Array<{
          state: 'prepared' | 'old-moved' | 'new-moved'
          targetDir: string
          trashDir: string
          stagingDir: string
          updatedAt: number
        }> = []
        if (await existsAsync(intentsDir)) {
          const entries = await readdirTyped(intentsDir)
          const files = entries
            .map(e => e.name)
            .filter(
              f =>
                (f.startsWith('dir-switch-') && f.endsWith('.json')) || f.endsWith('.intent.json')
            )
          for (const f of files) {
            try {
              const content = JSON.parse(await fsp.readFile(path.join(intentsDir, f), 'utf-8'))
              intents.push(content)
            } catch {}
          }
        }
        return { intents }
      } catch {
        return { intents: [] }
      }
    })

    ProbeBridgeService.registerScopeHandler('tombstone-queue', async () => {
      try {
        const pending = service.getPendingTombstones()
        const pendingItems = (pending || []).map(item => ({
          id: item.path,
          type: 'directory',
          registeredAt: item.registeredAt,
          reason: item.reason
        }))

        const db = service.getDb()
        const rows = db
          .prepare(
            "SELECT resource_id as resourceId, target_local_path as targetLocalPath, download_state as downloadState FROM resource_downloads WHERE download_state = 'pending_delete'"
          )
          .all() as Array<{ resourceId: string; targetLocalPath: string; downloadState: string }>

        return {
          pendingItems,
          pendingDeleteResources: rows
        }
      } catch {
        return { pendingItems: [], pendingDeleteResources: [] }
      }
    })
  }
}
