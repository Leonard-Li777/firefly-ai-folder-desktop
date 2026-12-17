/**
 * 主进程 B7 退出协调器（从 main/index.ts 抽离，控制单文件行数在 1500 行红线以内）
 *
 * 严格遵循 Spec §2.3 B7 与 R2-8 退出时序：
 * 1. 同步不可取消门闩（绝不弹退出确认弹窗）；
 * 2. 跨区重启前禁用 autoInstallOnAppQuit 并按白名单清理渲染层 storage；
 * 3. 单步预算 + 20_000ms 看门狗兜底：Omni 先停 → 引擎桥 → 视频流 → 文件监听 → 分析队列 →
 *    释放只读连接池 → WAL checkpoint + 关库 → PostHog + devRuntime 撤销 → 子进程树回收；
 * 4. 清理完毕后若 isRegionRelaunch 执行单飞重启，否则按 cleanupFailed 状态码退出。
 */

import * as fs from 'node:fs'
import { app, BrowserWindow } from 'electron'
import { logger, LogCategory } from '@firefly/shared'
import { flushIfNeeded } from '@pro/perf/startup-timeline'
import { stopEventLoopDelayMonitor } from '@pro/perf/event-loop-monitor'
import {
  stopIpcDiagnostics,
  formatIpcCounterSummaryJson,
  logIpcCounterSummary,
  isIpcSendCounterInstalled,
  isTimerWakeSamplerRunning
} from '@pro/perf/ipc-counter'
import {
  B7_STEP_BUDGETS_MS,
  B7_WATCHDOG_TIMEOUT_MS,
  buildRendererStorageWhitelistCleanupScript,
  executeSingleFlightRelaunch,
  shouldPerformRegionRelaunch
} from './region-lifecycle'
import { processReaper } from './process-reaper'
import { iconExtractorClient } from './icon-extractor-client'
import { disposePowerEventHub } from './power-hub'
import { clearSessionSentinelsSync } from '../runtime-services/database/dirty-exit-sentinel'
import { hasPendingBodyFtsTruncation } from '../runtime-services/analysis-queue-service/fts-sync-hooks'

export interface QuitCoordinatorDeps {
  trayService: { setQuitting: (quitting: boolean) => void }
  omniService: { stop: () => Promise<unknown> }
  omniClient: { releaseTaxonomyDb: (mainDbPath?: string) => Promise<unknown> }
  fileWatcherService: { cleanup: () => Promise<unknown> }
  systemHealthService: { stop: () => Promise<unknown> }
  LicenseService: { getInstance: () => { stopTimeMonitor: () => void } }
  analysisQueueService: { dispose: () => Promise<unknown> }
  databaseService: {
    db: unknown
    checkpointBeforeClose: () => Promise<unknown>
    close: () => Promise<unknown>
  }
  LlamaIndexAIService: {
    hasInstance: () => boolean
    getInstance: () => { isInitialized: () => boolean; stop: () => Promise<unknown> } | null
  }
  postHogMain: { shutdown: () => Promise<unknown> }
  devRuntimeController: { revokeAsync: () => Promise<unknown> }
  flushLogsBeforeExit: () => void
}

let quitCleanupStarted = false

async function runWithStepBudget<T>(
  label: string,
  budgetMs: number,
  task: () => Promise<T>
): Promise<T | undefined> {
  let timer: NodeJS.Timeout | null = null
  const taskPromise = task()
  // 防止超时先返回后底层任务迟到 reject 触发 unhandledRejection
  taskPromise.catch(err => {
    logger.warn(LogCategory.MAIN, `[B7] 退出步骤 ${label} 延迟异常（已记录）:`, err)
  })
  try {
    return await Promise.race([
      taskPromise,
      new Promise<undefined>(resolve => {
        timer = setTimeout(() => {
          logger.warn(
            LogCategory.MAIN,
            `[B7] 退出步骤 ${label} 超出单步预算 (${budgetMs}ms)，继续后续清理`
          )
          resolve(undefined)
        }, budgetMs)
        timer.unref?.()
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function registerQuitCoordinator(deps: QuitCoordinatorDeps): void {
  const {
    trayService,
    omniService,
    omniClient,
    fileWatcherService,
    systemHealthService,
    LicenseService,
    analysisQueueService,
    databaseService,
    LlamaIndexAIService,
    postHogMain,
    devRuntimeController,
    flushLogsBeforeExit
  } = deps

  // Windows 关机/注销 session-end 同步清理双哨兵（Spec §2.3 / Ticket 05；若冷正文 FTS 排空截断则保留 .session.alive.checking）
  app.on('session-end' as any, () => {
    clearSessionSentinelsSync(undefined, {
      preserveCheckingSentinel: hasPendingBodyFtsTruncation()
    })
  })

  app.on('before-quit', event => {
    trayService.setQuitting(true)
    processReaper.markQuitting()
    if (quitCleanupStarted) return
    // B7 不可取消红线：同步门闩单向置位绝不复位，严禁在此放置任何退出确认弹窗
    quitCleanupStarted = true
    // Electron 不等待 async before-quit 监听器的 Promise；必须先阻止默认退出，
    // 待 R2-8 时序全部 await 完成后再显式 app.exit，否则 checkpoint/close 会被跳过。
    event.preventDefault()
    // 若启动尚未到达 full:done 即退出，收口前补打一次启动时间线（仅开启且未 flush 时生效）
    flushIfNeeded()
    logger.info(LogCategory.MAIN, '应用正在退出，清理资源...')

    // Spec §2.3 B7：入口仲裁 isRegionRelaunch（显式用户退出/系统关机优先）
    const isRegionRelaunch = shouldPerformRegionRelaunch()
    let restoreAutoInstallOnQuit: (() => void) | null = null
    if (isRegionRelaunch) {
      try {
        const { autoUpdateService } =
          require('../runtime-services/system/auto-update-service') as typeof import('../runtime-services/system/auto-update-service')
        restoreAutoInstallOnQuit = autoUpdateService.temporarilyDisableAutoInstallOnAppQuit()
      } catch (err) {
        logger.warn(LogCategory.MAIN, '[B7] 临时禁用退出自动安装更新失败（继续跨区重启）:', err)
      }
    }

    // 兜底超时：B7 预算放宽至 20_000ms；超时先强杀子进程树再退出或单飞补排 relaunch
    const forceExitTimer = setTimeout(() => {
      logger.warn(
        LogCategory.MAIN,
        `[R2-8] 退出清理超时(${B7_WATCHDOG_TIMEOUT_MS}ms)，强制清理子进程并退出`
      )
      try {
        processReaper.cleanup()
      } catch (err) {
        logger.warn(LogCategory.MAIN, '[R2-8] 看门狗强杀子进程树异常:', err)
      }
      if (restoreAutoInstallOnQuit) {
        try {
          restoreAutoInstallOnQuit()
        } catch (err) {
          logger.warn(LogCategory.MAIN, '[B7] 看门狗恢复 autoInstallOnAppQuit 异常:', err)
        }
        restoreAutoInstallOnQuit = null
      }
      flushLogsBeforeExit()
      if (isRegionRelaunch) {
        executeSingleFlightRelaunch()
      } else {
        app.exit(1)
      }
    }, B7_WATCHDOG_TIMEOUT_MS)
    forceExitTimer.unref?.()
    let cleanupFailed = false

    void (async () => {
      try {
        // Spec §2.3 B7：跨区重启前按白名单清理渲染层 sessionStorage 及 region:/auth:/sb- 前缀
        if (isRegionRelaunch) {
          const cleanupScript = buildRendererStorageWhitelistCleanupScript()
          await runWithStepBudget(
            'rendererStorageCleanup',
            B7_STEP_BUDGETS_MS.rendererStorageCleanup,
            async () => {
              await Promise.allSettled(
                BrowserWindow.getAllWindows()
                  .filter(win => !win.isDestroyed())
                  .map(win =>
                    win.webContents.executeJavaScript(cleanupScript, true).catch(err => {
                      logger.warn(LogCategory.MAIN, '[B7] 清理窗口存储失败（忽略单窗）:', err)
                    })
                  )
              )
            }
          )
        }
        // Spec §2.1 / §3.2 退出期确定性偏序：先优雅关停分析队列（3s 兜底）并释放 Omni 只读连接池（2s 兜底），
        // 再停止 Omni 进程，避免 Omni 已停后才 releaseTaxonomyDb 或分析队列回退触发 ECONNREFUSED 噪音。
        await runWithStepBudget(
          'analysisQueueDispose',
          B7_STEP_BUDGETS_MS.analysisQueueDispose,
          () => analysisQueueService.dispose()
        )
        const mainDbPath =
          (databaseService.db as any)?.name || (databaseService.db as any)?.filename
        await runWithStepBudget('releaseTaxonomyDb', B7_STEP_BUDGETS_MS.releaseTaxonomyDb, () =>
          omniClient.releaseTaxonomyDb(mainDbPath)
        )
        await runWithStepBudget('omniStop', B7_STEP_BUDGETS_MS.omniStop, async () => {
          await omniService.stop()
        })
        const { engineBridgeService } = await import('../runtime-services/engine-bridge')
        await runWithStepBudget('engineBridgeStop', B7_STEP_BUDGETS_MS.engineBridgeStop, () =>
          engineBridgeService.stop()
        )
        // 关闭图标提取子进程，避免遗留孤儿子进程
        iconExtractorClient.dispose()
        // 确权关闭本地 HTTP 视频流子进程与回环网关，未确权时标记 cleanupFailed
        const { localVideoStreamService } =
          await import('../runtime-services/system/local-video-stream-service')
        const videoStreamShutdown = await runWithStepBudget(
          'videoStreamShutdown',
          B7_STEP_BUDGETS_MS.videoStreamShutdown,
          () => localVideoStreamService.shutdown()
        )
        if (videoStreamShutdown !== 'CLEAN') {
          cleanupFailed = true
          logger.error(LogCategory.MAIN, '[视频流] before-quit 清理未确权 (CLEANUP_FAILED)')
        }
        await runWithStepBudget('fileWatcherCleanup', B7_STEP_BUDGETS_MS.fileWatcherCleanup, () =>
          fileWatcherService.cleanup()
        )
        await systemHealthService.stop()
        LicenseService.getInstance().stopTimeMonitor()
        const [
          { memoryManager },
          { resourceManager },
          { performanceOptimizer },
          { voiceArchiveService }
        ] = await Promise.all([
          import('../runtime-services/system/memory-manager'),
          import('../runtime-services/system/resource-manager'),
          import('../runtime-services/system/performance-optimizer'),
          import('../runtime-services/audio/voice-archive-service')
        ])
        memoryManager.stopMemoryMonitoring()
        resourceManager.stopResourceMonitoring()
        performanceOptimizer.stopPerformanceMonitoring()
        voiceArchiveService.stopCleanupTimer()
        // 停止事件循环延迟监控并释放直方图/定时器
        stopEventLoopDelayMonitor()
        // [R2-8] Omni 已先释放连接池并停止进程，此处安全执行 WAL checkpoint 后关闭主库
        await runWithStepBudget(
          'checkpointAndCloseDb',
          B7_STEP_BUDGETS_MS.checkpointAndCloseDb,
          async () => {
            await databaseService.checkpointBeforeClose()
            await databaseService.close()
          }
        )
        if (LlamaIndexAIService.hasInstance()) {
          const aiService = LlamaIndexAIService.getInstance()
          if (aiService && aiService.isInitialized()) await aiService.stop()
        }
        // 确保 PostHog 挂起事件在退出前全部发送
        await runWithStepBudget(
          'posthogAndRevoke',
          B7_STEP_BUDGETS_MS.posthogAndRevoke,
          async () => {
            await postHogMain.shutdown()
            // 撤销开发模式 desktop-dev-config.json 与工作区 .firefly-dev-runtime 镜像（严禁挂 will-quit，因 app.exit 会跳过）
            await devRuntimeController.revokeAsync()
          }
        )
        // 精准清理所有名下登记的子进程
        processReaper.cleanup()
        disposePowerEventHub()
        // 停止 W0-03 IPC/定时器诊断，如有落盘目标或显式采样开关则先导出摘要再还原原生定时器与 send
        if (isIpcSendCounterInstalled() || isTimerWakeSamplerRunning()) {
          const ipcReportPath = process.env.FF_IPC_COUNTER_REPORT_PATH
          if (ipcReportPath) {
            await fs.promises.writeFile(ipcReportPath, formatIpcCounterSummaryJson(), 'utf8')
          }
          if (
            process.env.FF_IPC_COUNTER === '1' ||
            process.env.FF_TIMER_WAKE_SAMPLER === '1' ||
            process.env.FF_IPC_COUNTER_LOG === '1'
          ) {
            logIpcCounterSummary({ info: message => logger.info(LogCategory.SYSTEM, message) })
          }
          stopIpcDiagnostics()
        }
        if (__IS_DEV__ && process.env.FF_SYNC_IO_INSTRUMENT === '1') {
          // eslint-disable-next-line @typescript-eslint/no-var-requires -- dev/harness 条件加载，与入口保持对称
          const instr = require('../infra/fs/instrument') as typeof import('../infra/fs/instrument')
          const reportPath = process.env.FF_SYNC_IO_REPORT_PATH
          if (reportPath) {
            instr.writeSyncIoReportToFile(reportPath)
          }
          instr.disableSyncIoInstrumentation()
        }
        logger.info(LogCategory.MAIN, '资源清理完成')
      } catch (error) {
        cleanupFailed = true
        logger.error(LogCategory.MAIN, '资源清理失败:', error)
      } finally {
        clearTimeout(forceExitTimer)
        if (restoreAutoInstallOnQuit) {
          try {
            restoreAutoInstallOnQuit()
          } catch (err) {
            logger.warn(LogCategory.MAIN, '[B7] 恢复 autoInstallOnAppQuit 异常:', err)
          }
          restoreAutoInstallOnQuit = null
        }
        // 清理失败以非零码退出，禁止用 exit(0) 掩盖 R2-8 时序故障
        // Spec §2.3 / Ticket 05 / Ticket 02：正常退出同步清理哨兵；若冷正文 FTS 排空截断则保留 .session.alive.checking
        clearSessionSentinelsSync(undefined, {
          preserveCheckingSentinel: hasPendingBodyFtsTruncation()
        })
        flushLogsBeforeExit()
        if (isRegionRelaunch) {
          executeSingleFlightRelaunch()
        } else {
          app.exit(cleanupFailed ? 1 : 0)
        }
      }
    })()
  })
}
