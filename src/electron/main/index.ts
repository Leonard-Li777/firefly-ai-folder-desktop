// 【必须保持为第一条 import】在 logging-service / config-orchestrator 等模块「模块求值阶段」
// 捕获 app.getPath('userData') 之前完成 userData 隔离，否则配置与日志会写入 Electron 默认
// 共享裸目录，导致 clear:user-data 后语言确认状态残留、启动不再进入欢迎向导。
// 详见 ./worktree-bootstrap.ts 的说明。
import { worktreeInfo } from './worktree-bootstrap'
import { mark, setStartupTimelineLogger, flushIfNeeded } from '@pro/perf/startup-timeline'
import { startEventLoopDelayMonitor, stopEventLoopDelayMonitor } from '@pro/perf/event-loop-monitor'
import {
  startIpcDiagnostics,
  stopIpcDiagnostics,
  formatIpcCounterSummaryJson,
  logIpcCounterSummary,
  isIpcSendCounterInstalled,
  isTimerWakeSamplerRunning
} from '@pro/perf/ipc-counter'
import * as fs from 'node:fs'
import fixPath from 'fix-path'

// 精确记录静态 import 图求值结束时刻（ESM import 会提升至模块体前求值，W0-02 §9）
mark('mod:imports:evaluated')

/** 统一主进程 SYSTEM 告警适配器：未传 error 时避免向 logger.warn 透传 undefined 尾缀 */
function logSystemWarn(message: string, error?: unknown): void {
  if (error === undefined) {
    logger.warn(LogCategory.SYSTEM, message)
  } else {
    logger.warn(LogCategory.SYSTEM, message, error)
  }
}

// IO-02 同步 I/O 插桩入口接线：仅非生产构建且显式开启 FF_SYNC_IO_INSTRUMENT=1 时在最早期生效；
// 生产构建由 __IS_DEV__ 死代码消除与 vite 插件双重剥离，确保不打入正式产物。
if (__IS_DEV__ && process.env.FF_SYNC_IO_INSTRUMENT === '1') {
  // eslint-disable-next-line @typescript-eslint/no-var-requires -- dev/harness 条件加载，prod 由 __IS_DEV__ 与 vite 插件共同剥离
  const instr = require('../infra/fs/instrument') as typeof import('../infra/fs/instrument')
  const rawDelayMs = Number(process.env.FF_SYNC_IO_DELAY_MS)
  instr.enableSyncIoInstrumentation({
    delayMs: Number.isFinite(rawDelayMs) && rawDelayMs >= 0 ? rawDelayMs : undefined,
    countSync: true,
    countAsync: process.env.FF_SYNC_IO_COUNT_ASYNC === '1',
    logger: {
      warn: (message, error) => {
        try {
          logSystemWarn(message, error)
        } catch {
          console.warn(message, error)
        }
      }
    }
  })
}

// 在 macOS 和 Linux 上修复 PATH 环境变量（必须在所有其他逻辑之前执行）
if (process.platform !== 'win32') {
  try {
    const fixPathFunc = typeof fixPath === 'function' ? fixPath : (fixPath as any).default
    if (typeof fixPathFunc === 'function') {
      fixPathFunc()
    }
  } catch (e) {
    loggingService.error(LogCategory.SYSTEM, 'Failed to fix PATH in main/index.ts:', e)
  }
}

// 必须放在文件最顶部！
if (process.platform === 'darwin') {
  process.env.ELECTRON_DISABLE_SECURITY_WARNINGS = 'true' // 顺便关闭安全警告（可选）

  // 对应的 Chromium 环境变量
  process.env.CHROMIUM_USER_FLAGS = '--password-store=basic --use-mock-keychain'
}

// 后续逻辑...
import { app, BrowserWindow, net, dialog, shell, protocol, powerMonitor } from 'electron'

// 注册自定义预览与缩略图协议为特权方案（必须在 app.whenReady() 之前静态注册，全局仅一次）
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'ff-preview',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true
    }
  },
  {
    scheme: 'ff-thumb',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true
    }
  }
])

// Linux 平台代码级追加 --no-sandbox 兼容国产系统与老旧内核 (Spec §2.2)
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('no-sandbox')
}
import * as path from 'node:path'
import { logger, LogCategory, ErrorNormalizer, PluginPathResolver } from '@firefly/shared'
import { loggingService } from '../runtime-services/system/logging-service'
// 逆地理编码适配器注册：将 omniService 能力注入 core-engine（模块求值即注册，须早于任何维度分析）
import '../runtime-services/system/geo-adapter'
import {
  touchActiveWorktree,
  isRegionConfirmed,
  requireConfirmedRegion
} from './worktree-env'
import {
  isDatabaseGateReady,
  bootRegion,
  acquireSingleInstanceLockWithRetry,
  shouldPerformRegionRelaunch,
  executeSingleFlightRelaunch,
  markSystemShutdown,
  buildRendererStorageWhitelistCleanupScript,
  B7_STEP_BUDGETS_MS,
  B7_WATCHDOG_TIMEOUT_MS
} from './region-lifecycle'
import { DesktopDevRuntimeController, extractDevServerPort } from './dev-runtime-cdp'

// 仅在区域已确认时写入 process.env.APP_REGION；生产打包启动先清除 OS 继承值，严禁未确认态写入（Spec §2.1）
if (app.isPackaged) {
  delete process.env.APP_REGION
}
if (isRegionConfirmed()) {
  process.env.APP_REGION = requireConfirmedRegion()
}
import { processReaper } from './process-reaper'
import { iconExtractorClient } from './icon-extractor-client'
import {
  createWindow,
  createSplash,
  createMainWindow,
  destroySplash,
  focusSplashOrMainWindow,
  getMainWindow
} from './window'
import { deepLinkManager } from './deep-link'
import { initStartupGates, settleGateOk, settleGateFailed } from './startup-gates'
import { getPerfFlagsSnapshot } from './perf-flags'
import {
  initPowerEventHub,
  disposePowerEventHub,
  shouldSkipConfigBroadcast,
  filterBroadcastConfigPayload
} from './power-hub'
import { t } from '@app/languages'

// 1. Worktree 实例环境与 userData 隔离已在 worktree-bootstrap 模块求值阶段完成
// （见文件顶部第一条 import 的说明），此处仅输出启动实例信息。
loggingService.info(
  LogCategory.STARTUP,
  `[Worktree] 启动实例: ${worktreeInfo.appName}, 数据目录: ${worktreeInfo.userDataDir}`
)

// 1.1 E2E 模式启动看门狗（Spec §4.5 assertE2ESandboxOrThrow 启动第一道防线）
// 严禁生产打包未剥离运行、严禁 DB 路径越界、严禁破坏用户真实 appData
if (typeof __FF_E2E__ !== 'undefined' && __FF_E2E__) {
  const { assertE2ESandboxOrThrow } =
    require('../runtime-services/e2e/e2e-gate') as typeof import('../runtime-services/e2e/e2e-gate')
  assertE2ESandboxOrThrow(process.env)
}

/** 退出路径专用：在 app.exit / process.exit 前同步刷出剩余日志缓冲（IO-07 / INV-6） */
function flushLogsBeforeExit(): void {
  loggingService.flushSync()
}

/**
 * 启动致命错误唯一受控退出终态（ST-P0-2 / B6）：
 * 立即销毁 splash（绝不留僵尸启动画面），正常交互态弹原生大白话提示后 exit(1)；
 * test / __FF_E2E__ / --ff-test-staged-startup 自动化模式下跳过模态框，记错后直接 exit(1)。
 */
function handleFatalStartupError(message: string, error?: unknown): never {
  logger.error(LogCategory.MAIN, `[FATAL_STARTUP_ERROR] ${message}`, error)
  console.error('[FATAL_STARTUP_ERROR]', message, error)
  destroySplash()

  const isAutomated =
    process.env.NODE_ENV === 'test' ||
    process.env.IS_E2E_TEST === 'true' ||
    (typeof __FF_E2E__ !== 'undefined' && __FF_E2E__) ||
    process.argv.includes('--ff-test-staged-startup')

  if (!isAutomated) {
    try {
      dialog.showErrorBox(t('应用启动失败'), message)
    } catch (dialogErr) {
      logger.warn(LogCategory.MAIN, '[FATAL_STARTUP_ERROR] 显示错误弹窗失败:', dialogErr)
    }
  }

  flushLogsBeforeExit()
  app.exit(1)
  process.exit(1)
}

// 2. 检查单实例锁，避免重复打开多个应用实例
// E2E 模式下同一测试套件可能并发启动多个沙箱实例（每个用例独立 runId），
// 此时必须跳过 requestSingleInstanceLock，严禁互踢（Spec §4.4 Worktree 引导隔离规约）
const isE2EMode = typeof __FF_E2E__ !== 'undefined' && __FF_E2E__
const gotSingleInstanceLock = isE2EMode ? true : acquireSingleInstanceLockWithRetry(app)
if (!gotSingleInstanceLock) {
  console.log(`[App] 检测到已有实例正在运行 (${worktreeInfo.appName})，本实例直接退出。`)
  app.quit()
  flushLogsBeforeExit()
  process.exit(0)
}

// 3. 启动前异步清理历史遗留的僵尸子进程，并衔接 reaperDone 门闸（J-06 / B5）
void processReaper
  .cleanupStaleProcessesAsync()
  .then(() => settleGateOk('reaperDone'))
  .catch(err => settleGateFailed('reaperDone', err))

// 3.1 本地开发运行时 CDP 端口治理与镜像发布控制器（严格置于单实例锁成功之后）
const devRuntimeController = new DesktopDevRuntimeController({
  worktreeName: worktreeInfo.worktreeName,
  userDataDir: app.getPath('userData'),
  deps: {
    appendSwitch: (name, value) => app.commandLine.appendSwitch(name, value),
    relaunch: opts => app.relaunch(opts),
    exit: code => app.exit(code)
  }
})

// 记录本 Worktree 实例活跃状态
touchActiveWorktree(worktreeInfo.worktreeName, {
  platform: process.platform,
  devServerPort: extractDevServerPort(),
  userDataDir: app.getPath('userData')
})

app.on('second-instance', (_event, commandLine) => {
  touchActiveWorktree(worktreeInfo.worktreeName, {
    platform: process.platform,
    devServerPort: extractDevServerPort(),
    userDataDir: app.getPath('userData')
  })
  void devRuntimeController.republishOnSecondInstance().catch(err => {
    logger.warn(LogCategory.MAIN, '[DevRuntime] second-instance 重发布开发运行时镜像失败:', err)
  })
  focusSplashOrMainWindow()

  const deepLinkArg = commandLine.find(arg => arg.startsWith('firefly://'))
  if (deepLinkArg) {
    deepLinkManager.dispatch(deepLinkArg)
  }
})

app.on('open-url', (event, url) => {
  event.preventDefault()
  deepLinkManager.dispatch(url)
})

// 执行双应用数据目录隔离与迁移（用于改名 yonuc-ai-folder -> firefly-ai-folder 的无缝升级）
// 须保持具名函数 migrateLegacyUserDataSync：与 infra/fs/sync-allowlist.ts 精确登记键一致（J-05 / IO-23）
function migrateLegacyUserDataSync(): void {
  // Spec §2.1：区域未确认前严禁拷贝旧版 .db 到统一 userData 目录
  if (!isRegionConfirmed()) {
    loggingService.info(LogCategory.DATABASE, '[Migration] 区域尚未确认，跳过旧版用户数据目录迁移')
    return
  }
  try {
    const appDataDir = app.getPath('appData')
    const oldDir = path.join(appDataDir, 'yonuc-ai-folder')
    // 新目录使用 app.getPath('userData') 获取的实际路径（打包后含 region 后缀）
    const newDir = app.getPath('userData')

    // 检查旧目录是否存在数据库文件（模糊匹配 *.db）
    const hasOldDb =
      fs.existsSync(oldDir) &&
      fs
        .readdirSync(oldDir)
        .some(f => f.endsWith('.db') && !f.includes('-shm') && !f.includes('-wal'))

    // 检查新目录是否存在数据库文件
    const hasNewDb =
      fs.existsSync(newDir) &&
      fs
        .readdirSync(newDir)
        .some(f => f.endsWith('.db') && !f.includes('-shm') && !f.includes('-wal'))

    loggingService.info(
      LogCategory.DATABASE,
      `[Migration] 旧数据库存在: ${hasOldDb}, 新数据库存在: ${hasNewDb}`
    )

    // 如果旧数据库存在，新数据库不存在，则执行迁移
    if (hasOldDb && !hasNewDb) {
      loggingService.info(LogCategory.DATABASE, '[Migration] 开始执行迁移...')

      // 1. 确保新数据目录存在
      if (!fs.existsSync(newDir)) {
        fs.mkdirSync(newDir, { recursive: true })
      }

      // 2. 复制配置文件与数据库相关文件（秒级完成）
      const files = fs.readdirSync(oldDir)
      loggingService.info(LogCategory.DATABASE, `[Migration] 旧目录文件列表: ${files.join(', ')}`)
      for (const file of files) {
        // 白名单过滤：只拷贝这两个配置文件以及数据库相关文件 (*.db, *.db-shm, *.db-wal 等)
        const isConfigFile =
          file === 'yonuc-ai-folder-config.json' || file === 'yonuc-unified-config.json'
        const isDatabaseFile = file.includes('.db')
        if (!isConfigFile && !isDatabaseFile) continue

        const oldFilePath = path.join(oldDir, file)

        // 如果文件名中包含旧的品牌名，将其更名为新品牌名
        const newFileName = file.replace(/yonuc/g, 'firefly')
        const newFilePath = path.join(newDir, newFileName)

        try {
          const stat = fs.statSync(oldFilePath)
          if (stat.isFile()) {
            fs.copyFileSync(oldFilePath, newFilePath)
            loggingService.info(
              LogCategory.DATABASE,
              `[Migration] 成功复制并更名: ${file} -> ${newFileName}`
            )

            // 3. 修改 firefly-unified-config.json 中的版本号 VERSION 为当前软件版本号
            if (newFileName === 'firefly-unified-config.json') {
              try {
                const content = fs.readFileSync(newFilePath, 'utf-8')
                const configObj = JSON.parse(content)
                if (configObj && configObj.app) {
                  const currentVersion = app.getVersion()
                  configObj.app.VERSION = currentVersion
                  fs.writeFileSync(newFilePath, JSON.stringify(configObj, null, 2), 'utf-8')
                  loggingService.info(
                    LogCategory.DATABASE,
                    `[Migration] 已成功将 firefly-unified-config.json 中的 VERSION 更新为 ${currentVersion}`
                  )
                }
              } catch (innerErr) {
                loggingService.error(LogCategory.DATABASE, '[Migration] 修改版本号失败:', innerErr)
              }
            }
          }
        } catch (e) {
          loggingService.error(LogCategory.DATABASE, `[Migration] 复制文件 ${file} 失败:`, e)
        }
      }
      loggingService.info(LogCategory.DATABASE, '[Migration] 双应用数据隔离与继承迁移完成')
      // 验证迁移结果
      const newFiles = fs.readdirSync(newDir)
      loggingService.info(
        LogCategory.DATABASE,
        `[Migration] 新目录文件列表: ${newFiles.join(', ')}`
      )
    } else {
      loggingService.info(
        LogCategory.DATABASE,
        '[Migration] 跳过迁移: 旧数据库不存在或新数据库已存在'
      )
    }
  } catch (err) {
    loggingService.error(LogCategory.DATABASE, '[Migration] 初始化新版数据目录失败:', err)
  }
}
migrateLegacyUserDataSync()

// 开发模式下清理陈旧 DevToolsActivePort 与孤儿 desktop-dev-config.json，
// 并基于平台有界子槽位 + 单次快照选定候选 CDP 端口（子槽位耗尽则自动切入 --remote-debugging-port=0）
devRuntimeController.prepareBeforeReady()

// 检测代理环境变量并配置 Electron Chromium 网络栈
// Electron 的 net.request/net.fetch 使用 Chromium 网络栈，不读取 HTTP_PROXY/HTTPS_PROXY 环境变量
// 需要通过命令行开关 --proxy-server 显式配置
const httpsProxy = process.env.HTTPS_PROXY || process.env.https_proxy
const httpProxy = process.env.HTTP_PROXY || process.env.http_proxy
const proxyRules = httpsProxy || httpProxy
if (proxyRules && !process.argv.some(arg => arg.includes('--proxy-server'))) {
  app.commandLine.appendSwitch('proxy-server', proxyRules)
  const noProxy = process.env.NO_PROXY || process.env.no_proxy || ''
  if (noProxy) {
    app.commandLine.appendSwitch('proxy-bypass-rules', noProxy)
  }
  loggingService.info(
    LogCategory.STARTUP,
    `[native-network] 已通过命令行开关配置 Chromium 代理: ${proxyRules}`
  )
}

// 为 Node.js 环境提供 DOMMatrix 全局变量
if (typeof (globalThis as any).DOMMatrix === 'undefined') {
  ;(globalThis as any).DOMMatrix = class DOMMatrix {
    a = 1
    b = 0
    c = 0
    d = 1
    e = 0
    f = 0
    m11 = 1
    m12 = 0
    m13 = 0
    m14 = 0
    m21 = 0
    m22 = 1
    m23 = 0
    m24 = 0
    m31 = 0
    m32 = 0
    m33 = 1
    m34 = 0
    m41 = 0
    m42 = 0
    m43 = 0
    m44 = 1
    constructor(init?: string | number[]) {}
    static fromMatrix(other?: DOMMatrix | DOMMatrixInit): DOMMatrix {
      return new DOMMatrix()
    }
    static fromFloat32Array(array32: Float32Array): DOMMatrix {
      return new DOMMatrix()
    }
    static fromFloat64Array(array64: Float64Array): DOMMatrix {
      return new DOMMatrix()
    }
    multiply(other: DOMMatrix): DOMMatrix {
      return this
    }
    multiplySelf(other: DOMMatrix): DOMMatrix {
      return this
    }
    preMultiplySelf(other: DOMMatrix): DOMMatrix {
      return this
    }
    translate(tx: number, ty: number, tz?: number): DOMMatrix {
      return this
    }
    translateSelf(tx: number, ty: number, tz?: number): DOMMatrix {
      return this
    }
    scale(scale: number, originX?: number, originY?: number): DOMMatrix {
      return this
    }
    scaleSelf(scale: number, originX?: number, originY?: number): DOMMatrix {
      return this
    }
    rotate(angle: number, originX?: number, originY?: number): DOMMatrix {
      return this
    }
    rotateSelf(angle: number, originX?: number, originY?: number): DOMMatrix {
      return this
    }
    rotateFromVector(x: number, y: number): DOMMatrix {
      return this
    }
    rotateFromVectorSelf(x: number, y: number): DOMMatrix {
      return this
    }
    skewX(sx: number): DOMMatrix {
      return this
    }
    skewXSelf(sx: number): DOMMatrix {
      return this
    }
    skewY(sy: number): DOMMatrix {
      return this
    }
    skewYSelf(sy: number): DOMMatrix {
      return this
    }
    invertSelf(): DOMMatrix {
      return this
    }
    inverse(): DOMMatrix {
      return this
    }
    transformPoint(point?: DOMPointInit): any {
      return { x: 0, y: 0, z: 0, w: 1 }
    }
    toFloat32Array(): Float32Array {
      return new Float32Array(16)
    }
    toFloat64Array(): Float64Array {
      return new Float64Array(16)
    }
    toString(): string {
      return ''
    }
  }
}

import { databaseService } from '../runtime-services/database/database-service'
import { ConfigOrchestrator } from '../config/config-orchestrator'
import {
  ConfigOrchestrator as AIPackageConfigOrchestrator,
  LlamaIndexAIService
} from '@firefly/electron-llamaIndex-service'
import { systemHealthService } from '../runtime-services/system/system-health-service'
import { fileWatcherService } from '../runtime-services/filesystem/file-watcher-service'
import { analysisQueueService } from '../runtime-services/analysis-queue-service'
import { SystemIdentityService } from '../runtime-services/system/system-identity-service'
import { LicenseService, LicenseStatus } from '../runtime-services/system/license-service'
import { postHogMain } from '../services/posthog-service'

// PRD-0044（S4）：llamaModelManager 导入随 MODEL_STORAGE_PATH 订阅点删除后已无使用，清退
import { omniService } from '../runtime-services/system/omni-service'
import { hardwareDetectionService } from '../runtime-services/system/hardware-detection-service'
import { deploymentIntegrityVerifier } from '../runtime-services/llama/deployment-integrity-verifier'

// Import local main modules
import {
  initializeMinimalServices,
  initializeFullServices,
  initializeHardwareDetection,
  initializeLlamaServer,
  initDatabaseCore,
  runDeferredStartupChain,
  initDatabaseAndDependentServices
} from './initialization'
import { trayService } from '../runtime-services/system/tray-service'
import { setupIPCHandlers } from './ipc-handlers'
import {
  earlyInitializationPromise,
  setEarlyInitializationPromise,
  globalLlamaIndexService,
  setActiveHardwareBackendCache
} from './state'
import { ConfigDbManager } from '../runtime-services/config/config-db-manager'
import { omniClient } from '../services/omni-client'
import { LanguageCode } from '@firefly/types'

// =================================================================
// 日志处理逻辑 (含脱水单行化、时间戳对齐与全局令牌桶)
// =================================================================
let logBatch: any[] = []
let logThrottleTimer: NodeJS.Timeout | null = null

// 全局令牌桶：每秒 10 个 token，最大突发 30
let tokenBucket = 30
const TOKEN_MAX = 30
const TOKEN_REFILL_RATE = 10 // 每秒恢复 10 个
let lastRefillTime = Date.now()
let droppedInfoCount = 0

const refillTokens = () => {
  const now = Date.now()
  const elapsed = (now - lastRefillTime) / 1000
  if (elapsed > 0) {
    tokenBucket = Math.min(TOKEN_MAX, tokenBucket + elapsed * TOKEN_REFILL_RATE)
    lastRefillTime = now
  }
}

const flushLogs = () => {
  if (logBatch.length === 0) return

  const currentBatch = [...logBatch]
  logBatch = []
  logThrottleTimer = null

  BrowserWindow.getAllWindows().forEach(win => {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send('system:log-forward-batch', currentBatch)
    }
  })
}

logger.on(
  'log',
  ({ category, level, args }: { category: LogCategory; level: string; args: any[] }) => {
    const originTs = Date.now()
    const seq = loggingService.getLogSequence()
    const currentSession = loggingService.getCurrentSessionId()

    // 提取消息与结构化摘要
    let foundStack: string | undefined
    const parts: string[] = []
    let extractedTraceId: string | undefined
    let extractedCode: string | undefined

    for (const arg of args) {
      if (typeof arg === 'object' && arg !== null) {
        if (arg instanceof Error) {
          foundStack = arg.stack
          parts.push(`${arg.name}: ${arg.message}`)
        } else if (arg instanceof Date) {
          parts.push(arg.toISOString())
        } else {
          // 提取可能带有的 trace_id / code 诊断字段
          if (arg.trace_id || arg.traceId || arg.trace) {
            extractedTraceId = String(arg.trace_id || arg.traceId || arg.trace)
          }
          if (arg.code) {
            extractedCode = String(arg.code)
          }
          try {
            const rawJson = JSON.stringify(arg)
            // 开发模式：不截断，原样输出完整 JSON；生产/E2E 保留 80 字符软截断
            const isDev = process.env.NODE_ENV === 'development'
            parts.push(!isDev && rawJson.length > 80 ? rawJson.slice(0, 80) + '...' : rawJson)
          } catch {
            parts.push('[Object]')
          }
        }
      } else {
        parts.push(String(arg))
      }
    }

    const rawMessage = parts.join(' ')

    const isDebugOrE2E =
      process.env.IS_E2E_TEST === 'true' ||
      process.env.LOG_LEVEL?.toLowerCase().includes('debug') ||
      process.env.LOG_LEVEL?.toLowerCase().includes('all')

    if (!isDebugOrE2E) {
      if (category === LogCategory.HTTP_CLIENT) {
        if (level === 'debug') return
        if (level === 'info') {
          const upperMsg = rawMessage.toUpperCase()
          if (upperMsg.includes('[DEBUG]') || upperMsg.includes('[INFO]')) return
        }
      }

      if (category === LogCategory.ANALYSIS_QUEUE) {
        if ((level === 'debug' || level === 'info') && rawMessage.includes('发送状态更新')) return
      }
    }

    // 本地持久化保持原样写入 app.log
    switch (level) {
      case 'info':
        loggingService.info(category, rawMessage)
        break
      case 'warn':
        loggingService.warn(category, rawMessage)
        break
      case 'error':
        if (category === LogCategory.ERROR) return
        loggingService.error(category, rawMessage, undefined, foundStack)
        break
      case 'debug':
        loggingService.debug(category, rawMessage)
        break
      default:
        loggingService.info(category, rawMessage)
    }

    // 向渲染进程轻轨派发：严格单行纯文本、零 Object、白名单保留
    if (category !== LogCategory.RENDERER) {
      const isUrgent = level === 'warn' || level === 'error'

      // 生产环境在非 debug 模式下屏蔽 debug/trace
      if (!isDebugOrE2E && (level === 'debug' || level === 'trace')) {
        return
      }

      // INFO 级别受全局令牌桶流控
      if (!isDebugOrE2E && level === 'info') {
        refillTokens()
        if (tokenBucket >= 1) {
          tokenBucket -= 1
        } else {
          droppedInfoCount += 1
          return
        }
      }

      // 构造绝对时间戳与单调序号前缀: [HH:mm:ss.SSS #0001]
      const d = new Date(originTs)
      const timeStr = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}.${String(d.getMilliseconds()).padStart(3, '0')}`
      const seqStr = `#${String(seq).padStart(4, '0')}`

      // 组装格式化单行纯文本（生产/E2E 软截断 ≤200 字符；开发模式不截断，保留完整消息与换行）
      const isDevMsg = process.env.NODE_ENV === 'development'
      let cleanMsg: string
      if (isDevMsg) {
        // 开发模式：不截断长度，仅把换行折叠成空格避免破坏单行展示
        cleanMsg = rawMessage.replace(/[\r\n]+/g, ' ')
      } else {
        cleanMsg = rawMessage.replace(/[\r\n]+/g, ' ')
        if (cleanMsg.length > 120) {
          cleanMsg = cleanMsg.slice(0, 120) + '...'
        }
      }

      const metaParts: string[] = []
      if (extractedCode) metaParts.push(`code=${extractedCode}`)
      if (extractedTraceId) metaParts.push(`trace=${extractedTraceId}`)
      const metaSuffix = metaParts.length > 0 ? ` (${metaParts.join(', ')})` : ''

      const singleLineMessage = `[${timeStr} ${seqStr}] [${category}] [${level.toUpperCase()}] ${cleanMsg}${metaSuffix}`

      logBatch.push({
        category,
        level,
        message: singleLineMessage,
        origin: 'backend',
        origin_ts: originTs,
        trace_id: extractedTraceId,
        session_id: currentSession
      })

      // WARN/ERROR 前沿紧急冲刷；普通批次 50ms 窗口防抖合并
      if (isUrgent || logBatch.length >= 30) {
        if (logThrottleTimer) {
          clearTimeout(logThrottleTimer)
          logThrottleTimer = null
        }
        flushLogs()
      } else if (!logThrottleTimer) {
        logThrottleTimer = setTimeout(flushLogs, 50)
      }
    }
  }
)

// logger 的日志已由上方监听器转发给 loggingService 统一输出到控制台与文件，
// 当 loggingService 的控制台输出启用时（debug/E2E 模式），关闭 logger 自身的控制台输出，避免同一消息重复打印
if (loggingService.getConfig().enableConsole) {
  logger.setConsoleOutputEnabled(false)
}

// =================================================================
// 早期服务初始化
// =================================================================
setEarlyInitializationPromise(
  (async () => {
    try {
      await SystemIdentityService.getInstance().initialize()
      // PostHog 客户端已在模块加载时创建（临时标识），此处更新为真实机器 ID 并检查授权
      await postHogMain.init()
      logger.debug(LogCategory.MAIN, '[App] 身份系统与追踪服务早期初始化完成')
    } catch (err) {
      console.error('Early service initialization background task failed:', err)
    }
  })()
)

// =================================================================
// 核心监听器
// =================================================================

app.on('certificate-error', (event, webContents, url, error, certificate, callback) => {
  logger.error(LogCategory.ERROR, `证书错误: ${error} URL: ${url}`)
  loggingService.error(LogCategory.ERROR, '证书验证失败', {
    url,
    error,
    certificateIssuer: certificate.issuer,
    certificateSubject: certificate.subject
  })
  event.preventDefault()
  callback(false)
  BrowserWindow.getAllWindows().forEach(win => {
    win.webContents.send('ssl-certificate-error', { url, error })
  })
})

ConfigOrchestrator.getInstance().on('unified-change', async (newConfig, prevConfig) => {
  if (shouldSkipConfigBroadcast(newConfig, prevConfig)) {
    return
  }
  const filtered = filterBroadcastConfigPayload(newConfig)
  BrowserWindow.getAllWindows().forEach(win => {
    if (!win.isDestroyed()) {
      win.webContents.send('config:change', filtered)
    }
  })
})

ConfigOrchestrator.getInstance().onValueChange<boolean>('LANGUAGE_CONFIRMED', async confirmed => {
  if (confirmed) {
    // Spec §2.1 / Ticket 03：LANGUAGE_CONFIRMED 后在后台异步触发首次并发网络探针（绝不阻塞欢迎向导）
    void import('../runtime-services/system/region-detection-service')
      .then(({ regionDetectionService }) => regionDetectionService.probe())
      .catch(err => {
        logger.warn(LogCategory.MAIN, '[RegionProbe] LANGUAGE_CONFIRMED 后台首探异常:', err)
      })
  }
  if (confirmed && !databaseService.db) {
    if (!isDatabaseGateReady()) {
      logger.debug(
        LogCategory.MAIN,
        '用户已确认语言但区域尚未确认 (REGION_CONFIRMED = false)，延迟建库等待选区确认...'
      )
      return
    }
    const language = (ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE') ||
      'zh-CN') as LanguageCode
    const activeRegion = requireConfirmedRegion()
    logger.debug(
      LogCategory.MAIN,
      `用户已在欢迎界面确认语言 (${language}) 且区域已确认 (${activeRegion})，开始建立并初始化数据库...`
    )
    try {
      await bootRegion(activeRegion, {
        language,
        cause: 'confirmed_cold_start',
        force: true
      })
      // 通知 Omni 热重连新语言的只读 SQLite (ADR-0035 §8.4 双消费者架构)
      omniService.reconnect(databaseService.getDbPath()).catch(err => {
        logger.warn(LogCategory.MAIN, 'Omni 欢迎向导热重连失败:', err)
      })
      BrowserWindow.getAllWindows().forEach(win => {
        win.webContents.send('database-switched', { language })
      })
      void runDeferredStartupChain()
    } catch (error) {
      handleFatalStartupError(t('本地数据初始化失败，请检查磁盘空间与文件权限后重试。'), error)
    }
  }
})

ConfigOrchestrator.getInstance().onValueChange<string>(
  'DEFAULT_LANGUAGE',
  async (newLanguage, oldLanguage) => {
    if (!isDatabaseGateReady()) {
      logger.debug(
        LogCategory.MAIN,
        `数据库门控未就绪 (LANGUAGE_CONFIRMED && REGION_CONFIRMED)，跳过自动创建/切换数据库 (${newLanguage})`
      )
      return
    }

    if (newLanguage !== oldLanguage) {
      logger.debug(
        LogCategory.MAIN,
        `语言由 ${oldLanguage} 切换为 ${newLanguage}，基于当前区域主库动态刷新多语言展示与服务...`
      )
      try {
        await initDatabaseAndDependentServices(
          newLanguage as any,
          true,
          requireConfirmedRegion()
        )
        await analysisQueueService.reloadDatabase()

        // 核心：多语言切换完成后，按新语言重建动态调试视图（v_* 只读视图，零数据行写入）。
        // 模型 B 下 name_path 物化已退役，展示名由 code_path 按段实时译名，无需再回写物化路径。
        if (databaseService.db) {
          try {
            databaseService.rebuildDebugTagViewsForLanguage(newLanguage)
            logger.debug(
              LogCategory.MAIN,
              `[LanguageSwitch] 已按 ${newLanguage} 重建调试视图 v_tag_paths_readable / v_file_tags_readable`
            )
          } catch (rebuildErr) {
            logger.error(LogCategory.MAIN, '[LanguageSwitch] 重建调试视图失败:', rebuildErr)
          }
        }

        // 清理 Desktop 客户端分类树内存缓存，保证后续标签树渲染即刻拉取新语言树
        omniClient.clearTaxonomyTreeCache()

        // 数据库重建后，重新同步 UserTierDataManager
        const { userTierService } = await import('../runtime-services/user-tier/user-tier-service')
        const { SystemIdentityService } =
          await import('../runtime-services/system/system-identity-service')
        const machineId = await SystemIdentityService.getInstance().getMachineId()
        userTierService.syncToCache(machineId).catch(err => {
          logger.error(LogCategory.MAIN, '语言切换后同步失败:', err)
        })
        // 重新同步云端对应语言的配置（forceFull=true：单主库 system_config 为多语种共享表，
        // 切回历史曾同步过的语言时必须忽略旧水位全量重拉，避免 LATEST_NEWS 等停留在上一语种）
        ConfigDbManager.getInstance()
          .syncFromCloud({ forceFull: true })
          .catch(err => {
            logger.error(LogCategory.MAIN, '语言切换后同步云端配置失败:', err)
          })

        // 通知 Omni 热重连新语言的只读 SQLite (ADR-0035 §8.4 双消费者架构)
        omniService.reconnect(databaseService.getDbPath()).catch(err => {
          logger.warn(LogCategory.MAIN, 'Omni 语言切换热重连失败:', err)
        })

        BrowserWindow.getAllWindows().forEach(win => {
          win.webContents.send('database-switched', { language: newLanguage })
        })
      } catch (error) {
        logger.error(LogCategory.MAIN, '切换数据库失败:', error)
      }
    }
  }
)

// PRD-0044：MODEL_STORAGE_PATH 配置键删除，模型目录由萤核AI引擎独占管理，
// 原"模型存储路径变更 → 刷新模型管理器/硬件/AI服务"订阅点一并移除

ConfigOrchestrator.getInstance().onValueChange<string>(
  'AI_ENGINE',
  async (newEngine, oldEngine) => {
    if (newEngine !== oldEngine) {
      logger.debug(
        LogCategory.MAIN,
        `AI 引擎由 ${oldEngine} 切换为 ${newEngine}，正在刷新硬件信息...`
      )
      try {
        const resources = await hardwareDetectionService.detectSystemResources(true)
        ConfigOrchestrator.getInstance().updateValues({ HARDWARE_STORAGE_INFO: resources.storage })
      } catch (error) {
        logger.error(LogCategory.MAIN, '刷新 AI 引擎相关硬件信息失败:', error)
      }
    }
  }
)

ConfigOrchestrator.getInstance().onValueChange('HARDWARE_GPU_INFO', () => {
  setActiveHardwareBackendCache(null)
})

// PRD-0049：AI_ENGINE_FORCE_CPU_MODE 变更监听已清退
// 引擎切换归萤核AI引擎（engineBridge.switchBackend），桌面不再以该配置驱动服务重启

setStartupTimelineLogger(logger)
mark('mod:eval:end')

// =================================================================
// 应用启动入口
// =================================================================

app.on('ready', async () => {
  mark('app:ready')
  initPowerEventHub()
  const perfFlags = getPerfFlagsSnapshot(app.getPath('userData'))
  initStartupGates({ bypassAll: !perfFlags.startup.earlyWindow })
  // ST-P0-1：ready 首步立即弹出启动画面，解除主窗/splash 与网络及外部进程的串行阻塞
  if (perfFlags.startup.earlySplash) {
    createSplash()
  }
  // IO-03 主进程事件循环延迟监控（dev / FF_EVENT_LOOP_MONITOR=1 canary 默认启用；生产构建门禁关闭）
  startEventLoopDelayMonitor({
    logger: {
      warn: logSystemWarn
    },
    reporter: (event, properties) => {
      postHogMain.capture(event, properties)
    }
  })
  // W0-03 IPC 发送计数与定时器唤醒采样（dev 默认启用；打包/生产须由 FF_IPC_COUNTER=1 / FF_TIMER_WAKE_SAMPLER=1 显式启用）
  startIpcDiagnostics({
    logger: {
      info: message => logger.info(LogCategory.SYSTEM, message),
      warn: logSystemWarn
    }
  })
  // 本地开发模式：建窗前完成 DevToolsActivePort + /json/version 真值核验与镜像发布；
  // 若发生 TOCTOU 抢占导致绑定失败，静默 relaunch 切入 --remote-debugging-port=0 后立即返回
  try {
    const cdpVerify = await devRuntimeController.verifyAndPublishOnReady()
    if (cdpVerify.relaunched) {
      return
    }
  } catch (err) {
    logger.warn(LogCategory.STARTUP, '[DevRuntime] 开发模式 CDP 真值核验与镜像发布异常:', err)
  }

  // E2E 模式：安装出站网络拦截守卫并挂载主进程受控探针与故障总线 (Ticket 02 Spec §4.7 / §5.3)
  if (typeof __FF_E2E__ !== 'undefined' && __FF_E2E__) {
    const { session } = require('electron')
    const { EgressGuardService } = require('../runtime-services/e2e/egress-guard')
    const { ProbeBridgeService } = require('../runtime-services/e2e/probe-bridge')
    const { FaultInjectorService } = require('../runtime-services/e2e/fault-injector')

    EgressGuardService.install(session.defaultSession)
    app.on('session-created', (s: any) => EgressGuardService.install(s))
    ;(globalThis as any).__e2e_probe_bridge = {
      'test:getInternalState': (scope: any, query: any, token: string) =>
        ProbeBridgeService.getInternalState(scope, query, token),
      'test:getEventTrace': (sinceSeq: number, token: string) =>
        ProbeBridgeService.getEventTrace(sinceSeq, token),
      'test:injectFault': (fault: any, token: string) =>
        FaultInjectorService.injectFault(fault, token),
      'test:getFaultReport': (token: string) => FaultInjectorService.getFaultReport(token),
      'test:clearFaults': (token: string) => FaultInjectorService.clearFaults(token),
      'test:getEgressLedger': (token: string) => EgressGuardService.getLedger(token),
      'test:assertCleanEgress': (token: string) =>
        EgressGuardService.assertCleanEgressOrThrow(token)
    }
  }

  // 关键：在注册 IPC 处理器之前注入包内 ConfigOrchestrator，
  // 避免 setupIPCHandlers 中包内服务早期读取配置触发
  // "ConfigOrchestrator has not been injected in AI package" 错误（日志已确认）
  AIPackageConfigOrchestrator.setInstance(ConfigOrchestrator.getInstance())

  // 关键：在注册 IPC 处理器与创建窗口之前注入硬件探测服务的依赖
  // (ConfigOrchestrator, deploymentIntegrityVerifier)。
  // 首次安装/升级模式下窗口会提前创建，欢迎向导、授权在线确认等早期流程
  // 会触发硬件探测与 fastfetch 完整性校验；若此时依赖未注入，
  // 完整性校验会被跳过并记录 "deploymentIntegrityVerifier 未注入" 日志。
  hardwareDetectionService.setConfigOrchestrator(ConfigOrchestrator.getInstance())
  hardwareDetectionService.setDeploymentIntegrityVerifier(deploymentIntegrityVerifier)

  // SSOT P0：在 setupIPCHandlers() 与 LANGUAGE_CONFIRMED 分支判断前初始化全局唯一插件根目录解析器，
  // 确保 Welcome 向导及 get-plugin-dir-info 等早期 IPC 调用可用；运行期内锁定不变（IN-01）。
  const configuredPluginsRoot =
    ConfigOrchestrator.getInstance().getValue<string>('PLUGIN_MODULES_PATH')
  const initialPluginsRoot =
    configuredPluginsRoot &&
    typeof configuredPluginsRoot === 'string' &&
    configuredPluginsRoot.trim()
      ? path.resolve(configuredPluginsRoot.trim())
      : path.join(app.getPath('userData'), 'modules')
  PluginPathResolver.initialize(initialPluginsRoot)
  try {
    const sharedSubDir = PluginPathResolver.getSharedDirForRoot(initialPluginsRoot)
    if (!fs.existsSync(sharedSubDir)) {
      fs.mkdirSync(sharedSubDir, { recursive: true })
    }
  } catch (err) {
    logger.warn(LogCategory.MAIN, `[App] 预创建插件共享目录失败: ${initialPluginsRoot}`, err)
  }
  try {
    const {
      modularResourceService
    } = require('../runtime-services/system/modular-resource-service')
    modularResourceService.setConfigOrchestrator(ConfigOrchestrator.getInstance())
    // 提前注入 getDb 依赖（方案 B）：在 IPC handler 注册前建立数据库访问通道，
    // 避免打包产物中动态 require('../database/database-service') 路径不可达的问题。
    // 使用 getter 函数延迟求值，databaseService.db 在 initialize() 前为 null，
    // 但 IPC 层已有容错逻辑（方案 A）返回空数组，不会导致崩溃。
    modularResourceService.configureRuntimeDependencies({
      getDb: () => databaseService.db,
      configOrchestrator: ConfigOrchestrator.getInstance()
    })
  } catch {}

  // 注册 IPC 处理器，确保在任何窗口创建及前端加载之前 IPC 响应就绪
  await setupIPCHandlers()
  mark('ipc:registered')
  deepLinkManager.init()

  const orchestrator = ConfigOrchestrator.getInstance()

  // 1. 探测启动状态（首次运行或版本升级）
  const isFirstRun = orchestrator.getValue<boolean>('IS_FIRST_RUN')
  const storedVersion = orchestrator.getValue<string>('VERSION')
  const currentVersion = __APP_VERSION__
  const isUpgrade = storedVersion && storedVersion !== currentVersion
  const isInitialSetupNeeded = isFirstRun || isUpgrade

  logger.info(
    LogCategory.MAIN,
    `[App] 启动状态检测: isFirstRun=${isFirstRun}, isUpgrade=${isUpgrade} (Stored: ${storedVersion}, Current: ${currentVersion})`
  )

  // 2. 如果需要初始安装/升级，则提前创建窗口
  // PRD-0044：渲染进程的 InitialSetupOverlay 安装遮罩已清退，主进程不再等待
  // system:setup-overlay-ready 就绪信号（该信号已无发送方），避免首启无谓等待 5s 超时
  if (isInitialSetupNeeded) {
    logger.info(LogCategory.MAIN, '[App] 检测到首次运行或版本升级，提前创建窗口')
    createMainWindow()
  }

  // 处理安装程序的语言选择
  try {
    const langFilePath = require('node:path').join(
      app.getPath('userData'),
      'installer_language.txt'
    )
    if (fs.existsSync(langFilePath)) {
      const lcid = fs.readFileSync(langFilePath, 'utf-8').trim()

      const lcidMap: Record<string, string> = {
        '1028': 'zh-TW',
        '1033': 'en-US',
        '1041': 'ja-JP',
        '1042': 'ko-KR',
        '1036': 'fr-FR',
        '1031': 'de-DE',
        '1034': 'es-ES',
        '1049': 'ru-RU',
        '2070': 'pt-PT',
        '1025': 'ar-EG',
        '2052': 'zh-CN'
      }

      const langCode = lcidMap[lcid]
      if (langCode) {
        orchestrator.updateValues({ DEFAULT_LANGUAGE: langCode }, { source: 'runtime' })
        logger.debug(LogCategory.MAIN, `[App] 从安装程序中读取到语言选择: ${langCode} (${lcid})`)
      }

      // 删除文件，确保只在初次运行时处理一次
      fs.unlinkSync(langFilePath)
    }
  } catch (err) {
    logger.error(LogCategory.MAIN, '[App] 处理安装程序语言文件失败:', err)
  }

  const baseInitPromise = (async () => {
    await earlyInitializationPromise
    logger.debug(LogCategory.MAIN, '[App] 身份系统与追踪服务初始化已就绪')
  })()

  // Spec §2.3 B7：系统关机事件优先级高于跨区重启计划
  powerMonitor.on('shutdown', () => {
    markSystemShutdown()
  })

  // Spec §2.1：移除 app.whenReady() 无条件 detectAndSetMirror()，统一收口至 LANGUAGE_CONFIRMED 后后台异步探针

  // 本地推理引擎已外置为 Tier 2 独立应用（firefly-ai-engine），
  // desktop 不再按构建期常量注入 AI_ENGINE，引擎状态由 engine-bridge 探活驱动。

  try {
    await baseInitPromise
    logger.debug(LogCategory.MAIN, '[App] 应用启动，进入配置阶段...')

    // 1. 初始化最小服务（所有环境通用）
    // PRD-0044：安装进度 IPC（system:initial-setup-status）随 InitialSetupOverlay 一并清退，
    // 首启/升级进度改由主进程日志记录（渲染进程已无监听方）
    logger.debug(
      LogCategory.MAIN,
      isFirstRun
        ? '[App] 正在准备首次启动安装...'
        : `[App] 正在从版本 ${storedVersion} 升级到 ${currentVersion}...`
    )

    await initializeMinimalServices({
      onProgress: msg => logger.debug(LogCategory.MAIN, `[App] 安装进度: ${msg}`)
    })

    if (isInitialSetupNeeded) {
      await orchestrator.updateValues({
        VERSION: currentVersion,
        MIGRATION_VERSION: currentVersion
      })
      logger.info(LogCategory.MAIN, '[App] 初始安装/升级任务已完成')
    }

    // 2. 测试环境下的特殊注入逻辑
    if (process.env.NODE_ENV === 'test') {
      logger.debug(LogCategory.MAIN, '[Test] 检测到测试环境，执行全量服务初始化并注入工作目录')
      try {
        await initializeFullServices()
        // 注意：initializeFullServices 内部已调用 globalLlamaIndexService.initialize()
        // 且有独立的 try-catch 处理初始化错误，此处不需要重复调用
        if (globalLlamaIndexService) {
          logger.debug(LogCategory.MAIN, '[Test] 服务初始化完成')
        }

        const desktopPath = process.env.TEST_SPEEDY_PATH!
        const collectionPath = process.env.TEST_PRIVATE_PATH!
        await databaseService.addWorkspaceDirectory({
          path: desktopPath,
          name: '桌面',
          type: 'SPEEDY',
          recursive: true,
          isActive: true
        })
        await databaseService.addWorkspaceDirectory({
          path: collectionPath,
          name: '图片',
          type: 'PRIVATE',
          recursive: true,
          isActive: true
        })
        logger.debug(LogCategory.MAIN, '[Test] 已成功注入预设工作目录')
      } catch (err) {
        handleFatalStartupError(t('测试模式初始化失败'), err)
      }
    }

    // Spec §2.1：区域网络探针已从 app.whenReady() 剥离，启动阶段不再阻塞等待 regionDetectPromise
    mark('region:done')
  } catch (error) {
    handleFatalStartupError(t('应用核心服务初始化失败，请检查本地数据目录后重启应用。'), error)
  }

  const isSplitMode = perfFlags.startup.earlyWindow && process.env.NODE_ENV !== 'test'
  if (!isSplitMode) {
    try {
      let licenseResult = await LicenseService.getInstance().checkLicenseStatus(true)
      mark('license:local')
      logger.info(LogCategory.MAIN, '[App] 初始授权检查结果:', licenseResult.status)

      if (licenseResult.status !== LicenseStatus.AUTHORIZED) {
        try {
          logger.debug(LogCategory.MAIN, '[App] 未检测到授权，尝试执行一次在线同步确认...')
          await initializeHardwareDetection(true)
          licenseResult = await LicenseService.getInstance().checkLicenseStatus(true)
          mark('license:online')
          if (licenseResult.status === LicenseStatus.AUTHORIZED) {
            logger.info(LogCategory.MAIN, '[App] 在线授权确认成功')
            await orchestrator.updateValue('MACHINE_REGISTERED', true)
          }
        } catch (e) {
          logger.warn(LogCategory.MAIN, '[App] 启动阶段在线授权同步尝试失败:', e)
        }
      }

      if (licenseResult.status !== LicenseStatus.AUTHORIZED) {
        logger.warn(LogCategory.MAIN, '★★★ 授权校验未通过，锁定 AI 核心服务初始化 ★★★')
      } else {
        logger.debug(LogCategory.MAIN, '[App] 授权校验通过，正在加载 AI 服务模块...')
        await initializeLlamaServer()
        logger.debug(LogCategory.MAIN, '[App] AI 服务模块加载完成')
      }
    } catch (error) {
      logger.error(LogCategory.MAIN, '[App] 授权检查过程发生异常:', error)
    }
  }

  const scheduleDeferredOnMainReady = (win: BrowserWindow) => {
    if (!isSplitMode) return
    const triggerDeferred = () => {
      if (orchestrator.getValue<boolean>('LANGUAGE_CONFIRMED')) {
        void runDeferredStartupChain()
      }
    }
    if (win.isVisible()) {
      triggerDeferred()
    } else {
      win.once('ready-to-show', triggerDeferred)
    }
  }

  if (!isInitialSetupNeeded) {
    logger.debug(LogCategory.MAIN, '[App] 准备创建主窗口...')
    const mainWin = createMainWindow()
    scheduleDeferredOnMainReady(mainWin)
    logger.info(LogCategory.MAIN, '[App] 主窗口创建指令已发送。')
  } else {
    const existingWin = getMainWindow()
    if (existingWin) {
      scheduleDeferredOnMainReady(existingWin)
    }
    logger.debug(LogCategory.MAIN, '[App] 初始安装已在早期创建窗口，跳过重复创建')
  }
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    // [R2-8] 严禁在此提前关库：before-quit 才按「Omni 先停 → busy_timeout=1500 →
    // PRAGMA optimize + wal_checkpoint(PASSIVE) → 关库」顺序收口。若此处先 close，
    // checkpointBeforeClose() 会因 _db 已空直接空转，退出时序形同虚设。
    app.quit()
  }
})

let quitCleanupStarted = false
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
    } catch {}
  }

  // 兜底超时：B7 预算放宽至 20_000ms；超时先强杀子进程树再退出或单飞补排 relaunch
  const forceExitTimer = setTimeout(() => {
    logger.warn(
      LogCategory.MAIN,
      `[R2-8] 退出清理超时(${B7_WATCHDOG_TIMEOUT_MS}ms)，强制清理子进程并退出`
    )
    try {
      processReaper.cleanup()
    } catch {}
    if (restoreAutoInstallOnQuit) {
      try {
        restoreAutoInstallOnQuit()
      } catch {}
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

  const runWithStepBudget = async <T>(
    label: string,
    budgetMs: number,
    task: () => Promise<T>
  ): Promise<T | undefined> => {
    let timer: NodeJS.Timeout | null = null
    const taskPromise = task()
    // 防止超时先返回后底层任务迟到 reject 触发 unhandledRejection
    taskPromise.catch(() => undefined)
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
                  win.webContents.executeJavaScript(cleanupScript, true).catch(() => undefined)
                )
            )
          }
        )
      }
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
      // 退出关库前优雅关停分析队列、Worker 线程、孤儿 watchdog 并冲刷防抖 FTS 与尾钩子，防止末批漏索引
      await runWithStepBudget(
        'analysisQueueDispose',
        B7_STEP_BUDGETS_MS.analysisQueueDispose,
        () => analysisQueueService.dispose()
      )
      // [R2-8] 释放 Omni 只读连接池后再对主库做安全 checkpoint，再真正关闭连接
      const mainDbPath = (databaseService.db as any)?.name || (databaseService.db as any)?.filename
      await runWithStepBudget('releaseTaxonomyDb', B7_STEP_BUDGETS_MS.releaseTaxonomyDb, () =>
        omniClient.releaseTaxonomyDb(mainDbPath)
      )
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
      await runWithStepBudget('posthogAndRevoke', B7_STEP_BUDGETS_MS.posthogAndRevoke, async () => {
        await postHogMain.shutdown()
        // 撤销开发模式 desktop-dev-config.json 与工作区 .firefly-dev-runtime 镜像（严禁挂 will-quit，因 app.exit 会跳过）
        await devRuntimeController.revokeAsync()
      })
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
        } catch {}
        restoreAutoInstallOnQuit = null
      }
      // 清理失败以非零码退出，禁止用 exit(0) 掩盖 R2-8 时序故障
      flushLogsBeforeExit()
      if (isRegionRelaunch) {
        executeSingleFlightRelaunch()
      } else {
        app.exit(cleanupFailed ? 1 : 0)
      }
    }
  })()
})

app.on('activate', () => {
  if (!getMainWindow() && BrowserWindow.getAllWindows().length === 0) createWindow()
})

process.on('uncaughtException', err => {
  if (
    (err as any)?.code === 'EPIPE' ||
    (err as any)?.code === 'ERR_STREAM_DESTROYED' ||
    String(err?.message || '').includes('EPIPE')
  ) {
    return
  }
  logger.error(LogCategory.MAIN, '[uncaughtException]', err)
  try {
    postHogMain.captureException(err, { source: 'uncaughtException' })
  } catch (e) {
    console.error('[uncaughtException] postHogMain.captureException 失败:', e)
  }
})
process.on('unhandledRejection', reason => {
  if (
    (reason as any)?.code === 'EPIPE' ||
    (reason as any)?.code === 'ERR_STREAM_DESTROYED' ||
    String((reason as any)?.message || '').includes('EPIPE')
  ) {
    return
  }
  logger.error(LogCategory.MAIN, '[unhandledRejection]', reason)
  try {
    postHogMain.captureException(reason, { source: 'unhandledRejection' })
  } catch (e) {
    console.error('[unhandledRejection] postHogMain.captureException 失败:', e)
  }
})

// 处理终端终止信号 (Ctrl+C / 进程管理器杀进程)，确保 omni 等所有常驻子服务彻底释放
const handleProcessTermination = () => {
  processReaper.markQuitting()
  try {
    devRuntimeController.revokeSync()
    omniService.stopImmediatelySync()
    const { engineBridgeService } = require('../runtime-services/engine-bridge')
    engineBridgeService.stopSyncForSignal()
  } catch {}
  flushLogsBeforeExit()
  process.exit(0)
}
process.on('SIGINT', handleProcessTermination)
process.on('SIGTERM', handleProcessTermination)
