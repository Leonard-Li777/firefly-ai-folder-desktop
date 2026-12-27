// 【必须保持为第一条 import】先于 worktree-bootstrap / app.getPath('userData') 与所有业务模块完成
// 打包态版本身份守卫、globalThis.__FIREFLY_EDITION__ 同步与 @firefly/shared DI 注册。
// @pitfall: 必须作为 index.ts 首条静态 import 执行；打包态身份缺失/冲突须在访问 userData 前 fail-fast 退出，禁止静默降级
import './edition-bootstrap'
import { getEditionPolicy } from '../../shared/edition'
import { resolveAlightBundledPluginsRoot } from './ai/alight-bundled-plugins-root'
// 【紧随其后】在 logging-service / config-orchestrator 等模块「模块求值阶段」
// 捕获 app.getPath('userData') 之前完成 userData 隔离，否则配置与日志会写入 Electron 默认
// 共享裸目录，导致 clear:user-data 后语言确认状态残留、启动不再进入欢迎向导。
// 详见 ./worktree-bootstrap.ts 的说明。
import { worktreeInfo } from './worktree-bootstrap'
import { mark, setStartupTimelineLogger, flushIfNeeded } from '@pro/perf/startup-timeline'
import {
  startEventLoopDelayMonitor,
  stopEventLoopDelayMonitor,
  recordMainThreadOpDuration
} from '@pro/perf/event-loop-monitor'
import { setTagSaverSlowOpObserver } from '@firefly/core-engine'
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
import {
  getLogForwardBudget,
  shouldMuteForwardInfo,
  formatForwardMessage,
  LogForwardDeduplicator,
  LOG_FLUSH_POLL_INTERVAL_MS,
  LOG_THROTTLE_SUMMARY_INTERVAL_MS,
  type SuppressedLogSummary
} from '../services/log-forward-policy'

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
  // 对应的 Chromium 环境变量
  process.env.CHROMIUM_USER_FLAGS = '--password-store=basic --use-mock-keychain'
}

// 后续逻辑...
import { app, BrowserWindow, net, dialog, shell, protocol, powerMonitor, session } from 'electron'

// 注册自定义预览、缩略图、本地受控媒体与应用协议为特权方案（必须在 app.whenReady() 之前静态注册，全局仅一次）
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
  },
  {
    scheme: 'ff-media',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true
    }
  },
  {
    scheme: 'ff-app',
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

// 桌面端使用受信任自有协议（ff-app:// / file://），关闭 Chromium 针对陌生网页的 3D API 域名级封禁，
// 防止显存吃紧或 GPU 子进程偶发崩溃重启后，整个应用被连坐封禁 WebGL 数分钟导致 3D 预览持续失败。
app.commandLine.appendSwitch('disable-domain-blocking-for-3d-apis')
import * as path from 'node:path'
import {
  logger,
  LogCategory,
  ErrorNormalizer,
  PluginPathResolver,
  registerSystemLocaleProvider
} from '@firefly/shared'
import { loggingService } from '../runtime-services/system/logging-service'
// 逆地理编码适配器注册：将 omniService 能力注入 core-engine（模块求值即注册，须早于任何维度分析）
import '../runtime-services/system/geo-adapter'
import {
  touchActiveWorktree,
  isRegionConfirmed,
  getRegionHint,
  requireConfirmedRegion,
  resolveAppRegionState,
  resolveDefaultLanguageForRegion,
  isQuittingForRegionSwitch
} from './worktree-env'
import {
  isDatabaseGateReady,
  bootRegion,
  acquireSingleInstanceLockWithRetry,
  markSystemShutdown
} from './region-lifecycle'
import { registerQuitCoordinator } from './quit-coordinator'
import { appProtocolService } from './app-protocol-service'
import { installDevCspHeaders } from './security-csp'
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
import { FatalStartupErrorKey, executeFatalStartupError } from '../config/fatal-startup-error'
import {
  LEGACY_MIGRATION_SENTINEL_FILE,
  runLegacyUserDataMigration
} from '../config/legacy-migration-sentinel'
import { writeFileAtomicSync } from '../infra/fs/atomic-write'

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

/** 退出前清理日志转发定时巡检与最终冲刷钩子（避免提前退出路径触碰模块下方 let 变量的 TDZ） */
let flushForwardLogsBeforeExitHook: (() => void) | null = null

/** 退出路径专用：在 app.exit / process.exit 前同步刷出剩余日志缓冲（IO-07 / INV-6） */
function flushLogsBeforeExit(): void {
  flushForwardLogsBeforeExitHook?.()
  loggingService.flushSync()
}

/**
 * 启动致命错误唯一受控退出终态（ST-P0-2 / B6 / Ticket 01）：
 * 正常冷启动零字节求值 `@app/languages`；仅致命错误触发时动态加载静态词典并带 try/catch 兜底，
 * 立即销毁 splash，正常交互态弹原生大白话提示后 exit(1)；自动化模式下跳过模态框直接 exit(1)。
 */
async function handleFatalStartupError(key: FatalStartupErrorKey, error?: unknown): Promise<never> {
  const isAutomated =
    process.env.NODE_ENV === 'test' ||
    process.env.IS_E2E_TEST === 'true' ||
    (typeof __FF_E2E__ !== 'undefined' && __FF_E2E__) ||
    process.argv.includes('--ff-test-staged-startup')

  return executeFatalStartupError(key, error, {
    isAutomated,
    resolveLocale: () => {
      try {
        const configured = ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE')
        if (configured) return configured
      } catch {
        // 启动极早期 ConfigOrchestrator 可能尚未就绪，回退系统 locale
      }
      return app.isReady() ? app.getLocale() : undefined
    },
    logError: (msg, err) => logger.error(LogCategory.MAIN, msg, err),
    logWarn: (msg, err) => logger.warn(LogCategory.MAIN, msg, err),
    destroySplash,
    showErrorBox: (title, content) => dialog.showErrorBox(title, content),
    flushLogsBeforeExit,
    appExit: code => app.exit(code),
    processExit: code => process.exit(code)
  })
}

// 2. 检查单实例锁，避免重复打开多个应用实例
// E2E 模式下同一测试套件可能并发启动多个沙箱实例（每个用例独立 runId），
// 此时必须跳过 requestSingleInstanceLock，严禁互踢（Spec §4.4 Worktree 引导隔离规约）
const isE2EMode = typeof __FF_E2E__ !== 'undefined' && __FF_E2E__
const isIntegrationTestMode = !app.isPackaged && process.env.IS_INTEGRATION_TEST === 'true'
const gotSingleInstanceLock =
  isE2EMode || isIntegrationTestMode ? true : acquireSingleInstanceLockWithRetry(app)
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
  const newDir = app.getPath('userData')
  // O(1) 哨兵快速通道：常规启动命中后 0 次 readdirSync 立即返回
  if (fs.existsSync(path.join(newDir, LEGACY_MIGRATION_SENTINEL_FILE))) {
    return
  }
  const oldDir = path.join(app.getPath('appData'), 'yonuc-ai-folder')
  runLegacyUserDataMigration({
    oldDir,
    newDir,
    currentVersion: app.getVersion(),
    fsOps: {
      exists: fs.existsSync,
      readdir: fs.readdirSync as (p: string) => string[],
      mkdir: fs.mkdirSync,
      stat: fs.statSync,
      copyFile: fs.copyFileSync,
      readFile: fs.readFileSync as (p: string, encoding: 'utf-8') => string,
      writeFile: fs.writeFileSync,
      writeSentinelAtomic: writeFileAtomicSync
    },
    log: {
      info: msg => loggingService.info(LogCategory.DATABASE, msg),
      error: (msg, err) => loggingService.error(LogCategory.DATABASE, msg, err)
    }
  })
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
import { ConfigOrchestrator as AIPackageConfigOrchestrator } from '@firefly/electron-llamaIndex-service'
import { getGenerativeRuntimePort } from './runtime-composition'
import { systemHealthService } from '../runtime-services/system/system-health-service'
import { fileWatcherService } from '../runtime-services/filesystem/file-watcher-service'
import { analysisQueueService } from '../runtime-services/analysis-queue-service'
import { SystemIdentityService } from '../runtime-services/system/system-identity-service'
import { LicenseService, LicenseStatus } from '../runtime-services/system/license-service'
import { postHogMain } from '../services/posthog-service'

// PRD-0044（S4）：llamaModelManager 导入随 MODEL_STORAGE_PATH 订阅点删除后已无使用，清退
import { omniService, setOmniConfigValueProvider } from '../runtime-services/system/omni-service'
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
  initDatabaseAndDependentServices,
  requestLocalStackCancelAndWait,
  resetLocalStackCancelFlag,
  resumeLocalStackWarmup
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
// 日志处理逻辑 (四层分级治理：静音过滤、20s 滑动窗口去重、分级截断与全局令牌桶)
// =================================================================
let logBatch: any[] = []
let logThrottleTimer: NodeJS.Timeout | null = null
const logForwardDeduplicator = new LogForwardDeduplicator()

// 全局令牌桶：每秒 10 个 token，最大突发 30
let tokenBucket = 30
const TOKEN_MAX = 30
const TOKEN_REFILL_RATE = 10 // 每秒恢复 10 个
let lastRefillTime = Date.now()
let droppedInfoCount = 0
let lastThrottleSummaryAt = Date.now()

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

const formatLogPrefix = (originTs: number, seq: number): string => {
  const d = new Date(originTs)
  const timeStr = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}.${String(d.getMilliseconds()).padStart(3, '0')}`
  const seqStr = `#${String(seq).padStart(4, '0')}`
  return `[${timeStr} ${seqStr}]`
}

const scheduleOrFlushBatch = (isUrgent: boolean) => {
  if (isUrgent || logBatch.length >= 30) {
    if (logThrottleTimer) {
      clearTimeout(logThrottleTimer)
      logThrottleTimer = null
    }
    flushLogs()
  } else if (!logThrottleTimer) {
    logThrottleTimer = setTimeout(flushLogs, 50)
    logThrottleTimer.unref?.()
  }
}

const enqueueSuppressedSummaries = (
  summaries: readonly SuppressedLogSummary[],
  originTs: number,
  currentSession: string | null
) => {
  if (summaries.length === 0) return
  let hasUrgent = false
  for (const summary of summaries) {
    const seq = loggingService.getLogSequence()
    const prefix = formatLogPrefix(originTs, seq)
    const singleLineMessage = `${prefix} [${summary.category}] [${summary.level.toUpperCase()}] ${summary.sampleMessage} (重复 ${summary.count} 次)`
    logBatch.push({
      category: summary.category,
      level: summary.level,
      message: singleLineMessage,
      origin: 'backend',
      origin_ts: originTs,
      trace_id: undefined,
      session_id: currentSession
    })
    if (summary.level === 'warn' || summary.level === 'error') {
      hasUrgent = true
    }
  }
  scheduleOrFlushBatch(hasUrgent)
}

const enqueueThrottleSummaryIfNeeded = (
  now: number,
  currentSession: string | null,
  force: boolean
) => {
  if (
    droppedInfoCount > 0 &&
    (force || now - lastThrottleSummaryAt >= LOG_THROTTLE_SUMMARY_INTERVAL_MS)
  ) {
    const dropped = droppedInfoCount
    droppedInfoCount = 0
    lastThrottleSummaryAt = now
    const seq = loggingService.getLogSequence()
    const prefix = formatLogPrefix(now, seq)
    logBatch.push({
      category: LogCategory.MAIN,
      level: 'info',
      message: `${prefix} [${LogCategory.MAIN}] [INFO] [LogThrottle] 最近 30s 因令牌桶限流跳过 ${dropped} 条高频 INFO 日志（完整日志已落盘 app.log）`,
      origin: 'backend',
      origin_ts: now,
      trace_id: undefined,
      session_id: currentSession
    })
    if (!force) {
      scheduleOrFlushBatch(false)
    }
  } else if (droppedInfoCount === 0) {
    lastThrottleSummaryAt = now
  }
}

const runPeriodicLogForwardPoll = (now: number = Date.now()) => {
  const currentSession = loggingService.getCurrentSessionId()
  const expiredSummaries = logForwardDeduplicator.flushExpired(now)
  if (expiredSummaries.length > 0) {
    enqueueSuppressedSummaries(expiredSummaries, now, currentSession)
  }
  enqueueThrottleSummaryIfNeeded(now, currentSession, false)
}

let logForwardPollTimer: NodeJS.Timeout | null = setInterval(() => {
  runPeriodicLogForwardPoll(Date.now())
}, LOG_FLUSH_POLL_INTERVAL_MS)
logForwardPollTimer.unref?.()

// 退出清理接入既有 before-quit / flushLogsBeforeExit() 编排（严禁挂在 will-quit）
flushForwardLogsBeforeExitHook = () => {
  if (logForwardPollTimer) {
    clearInterval(logForwardPollTimer)
    logForwardPollTimer = null
  }
  if (logThrottleTimer) {
    clearTimeout(logThrottleTimer)
    logThrottleTimer = null
  }
  const now = Date.now()
  const currentSession = loggingService.getCurrentSessionId()
  const remainingSummaries = logForwardDeduplicator.flushExpired(Number.POSITIVE_INFINITY)
  if (remainingSummaries.length > 0) {
    enqueueSuppressedSummaries(remainingSummaries, now, currentSession)
  }
  enqueueThrottleSummaryIfNeeded(now, currentSession, true)
  flushLogs()
}

logger.on(
  'log',
  ({ category, level, args }: { category: LogCategory; level: string; args: any[] }) => {
    const originTs = Date.now()
    const seq = loggingService.getLogSequence()
    const currentSession = loggingService.getCurrentSessionId()
    const isDev = process.env.NODE_ENV === 'development'
    const objBudget = getLogForwardBudget(level).maxObjectChars

    // 提取消息与结构化摘要（本地重轨全量无损，轻轨按级别对象预算软截断）
    let foundStack: string | undefined
    const localParts: string[] = []
    const forwardParts: string[] = []
    let extractedTraceId: string | undefined
    let extractedCode: string | undefined

    for (const arg of args) {
      if (typeof arg === 'object' && arg !== null) {
        if (arg instanceof Error) {
          foundStack = arg.stack
          const errStr = `${arg.name}: ${arg.message}`
          localParts.push(errStr)
          forwardParts.push(errStr)
        } else if (arg instanceof Date) {
          const iso = arg.toISOString()
          localParts.push(iso)
          forwardParts.push(iso)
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
            localParts.push(rawJson)
            // 开发模式：不截断，原样输出完整 JSON；生产/E2E 按级别预算软截断（INFO 80 / WARN 160 / ERROR 240）
            forwardParts.push(
              !isDev && rawJson.length > objBudget ? rawJson.slice(0, objBudget) + '...' : rawJson
            )
          } catch {
            localParts.push('[Object]')
            forwardParts.push('[Object]')
          }
        }
      } else {
        const str = String(arg)
        localParts.push(str)
        forwardParts.push(str)
      }
    }

    const localRawMessage = localParts.join(' ')
    const forwardRawMessage = forwardParts.join(' ')

    // 重轨：本地持久化保持 100% 原样写入 app.log（零噪音过滤、零路径压缩、零截断）
    switch (level) {
      case 'info':
        loggingService.info(category, localRawMessage)
        break
      case 'warn':
        loggingService.warn(category, localRawMessage)
        break
      case 'error':
        if (category === LogCategory.ERROR) return
        loggingService.error(category, localRawMessage, undefined, foundStack)
        break
      case 'debug':
        loggingService.debug(category, localRawMessage)
        break
      default:
        loggingService.info(category, localRawMessage)
    }

    const isDebugOrE2E =
      process.env.IS_E2E_TEST === 'true' ||
      process.env.LOG_LEVEL?.toLowerCase().includes('debug') ||
      process.env.LOG_LEVEL?.toLowerCase().includes('all')

    // 轻轨：向渲染进程派发（严格单行纯文本、零 Object、四层治理流水线）
    if (category !== LogCategory.RENDERER) {
      const isUrgent = level === 'warn' || level === 'error'

      // 生产环境在非 debug 模式下屏蔽 debug/trace
      if (!isDebugOrE2E && (level === 'debug' || level === 'trace')) {
        return
      }

      // Layer 1: 高频噪音静音过滤（单一真相源，仅作用于 INFO；WARN/ERROR 永不静音）
      if (!isDebugOrE2E && shouldMuteForwardInfo(category, level, localRawMessage)) {
        return
      }

      const metaParts: string[] = []
      if (extractedCode) metaParts.push(`code=${extractedCode}`)
      if (extractedTraceId) metaParts.push(`trace=${extractedTraceId}`)
      const metaSuffix = metaParts.length > 0 ? ` (${metaParts.join(', ')})` : ''

      // Layer 3: 路径压缩并同步分段脱敏 + 分级截断 + metaSuffix 比例封顶
      const formattedBody = formatForwardMessage({
        level,
        rawMessage: forwardRawMessage,
        metaSuffix,
        isDev
      })

      // Layer 2: 20s 滑动窗口同模板去重（被抑制且无到期摘要时直接 return，绝不触发空 flushLogs）
      if (!isDebugOrE2E && (level === 'info' || level === 'warn' || level === 'error')) {
        const decision = logForwardDeduplicator.evaluate(category, level, formattedBody, originTs)
        if (decision.suppressedSummaries.length > 0) {
          enqueueSuppressedSummaries(decision.suppressedSummaries, originTs, currentSession)
        }
        if (decision.action === 'suppress') {
          return
        }
      }

      // Layer 4: INFO 级别受全局令牌桶流控（丢弃计数由 10s 巡检在 30s 窗口末汇总补发）
      if (!isDebugOrE2E && level === 'info') {
        refillTokens()
        if (tokenBucket >= 1) {
          tokenBucket -= 1
        } else {
          droppedInfoCount += 1
          return
        }
      }

      const prefix = formatLogPrefix(originTs, seq)
      const singleLineMessage = `${prefix} [${category}] [${level.toUpperCase()}] ${formattedBody}`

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
      scheduleOrFlushBatch(isUrgent)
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
    // Spec §2.1 / Ticket 03：LANGUAGE_CONFIRMED 后在后台异步触发首次并发网络探针（绝不阻塞欢迎向导）；
    // 探测完成后若冲突态/建议区/切区许可发生变化，立即广播 region:stateChanged 通知渲染层
    void Promise.all([
      import('../runtime-services/system/region-detection-service'),
      import('./ipc-handlers/region')
    ])
      .then(async ([{ regionDetectionService }, { regionIpcController }]) => {
        await regionDetectionService.probe()
        regionIpcController.broadcastIfChanged()
      })
      .catch(err => {
        logger.warn(LogCategory.MAIN, '[RegionProbe] LANGUAGE_CONFIRMED 后台首探异常:', err)
      })
  }
  if (confirmed && !databaseService.db) {
    if (!isDatabaseGateReady()) {
      logger.debug(
        LogCategory.MAIN,
        '用户已确认语言但区域尚未确认或未建立激活态，延迟建库等待激活确认...'
      )
      return
    }
    const language = (ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE') ||
      resolveDefaultLanguageForRegion(getRegionHint())) as LanguageCode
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
      await handleFatalStartupError(FatalStartupErrorKey.LOCAL_DATA_INIT_FAILED, error)
      return
    }
  }
})

let languageSwitchTail: Promise<void> = Promise.resolve()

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
      const runSwitch = async () => {
        logger.debug(
          LogCategory.MAIN,
          `语言由 ${oldLanguage} 切换为 ${newLanguage}，基于当前区域主库动态刷新多语言展示与服务...`
        )
        let cancelledWarmup = false
        let rebuildSucceeded = false
        try {
          // 协作取消在途 Phase 2 Lane B，避免关库重建与后台预热并发撞车
          cancelledWarmup = await requestLocalStackCancelAndWait()
          if (isQuittingForRegionSwitch()) {
            logger.debug(LogCategory.MAIN, '[LanguageSwitch] 正在切区退出，中止切语种重建')
            return
          }

          // Ticket 03 时机 ③：切语种即刻递增单调 localeEpoch 并向常驻写进程广播 SET_DISPLAY_LOCALE
          const { bumpDisplayLocaleEpoch } =
            await import('../runtime-services/database/database-service/display-locale-seam')
          const nextLocaleEpoch = bumpDisplayLocaleEpoch()
          analysisQueueService
            .getDbWriterProcess()
            .updateDisplayLocale(newLanguage, nextLocaleEpoch)

          await initDatabaseAndDependentServices(newLanguage as any, true, requireConfirmedRegion())
          await analysisQueueService.reloadDatabase()
          rebuildSucceeded = true

          // 切语种后触发活跃受控码全量差集补译（支持在途期间 trailing dirty 续跑 + zh-* 拼音对账）
          ConfigDbManager.getInstance().requestActiveControlledCodesHydration(newLanguage)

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
          const { userTierService } =
            await import('../runtime-services/user-tier/user-tier-service')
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

          // 刷新引擎桥接多语言模型目录并广播最新快照，避免设置页「当前模型」残留旧语种名称
          import('../runtime-services/engine-bridge')
            .then(({ engineBridgeService }) =>
              engineBridgeService.refreshLocalizedModelCatalog(newLanguage)
            )
            .catch(err => {
              logger.warn(LogCategory.MAIN, '语言切换后刷新引擎模型目录失败:', err)
            })

          BrowserWindow.getAllWindows().forEach(win => {
            win.webContents.send('database-switched', { language: newLanguage })
          })
        } catch (error) {
          logger.error(LogCategory.MAIN, '切换数据库失败:', error)
        } finally {
          const interruptedDuringRebuild = resetLocalStackCancelFlag(rebuildSucceeded)
          if (
            (cancelledWarmup || interruptedDuringRebuild) &&
            rebuildSucceeded &&
            !isQuittingForRegionSwitch()
          ) {
            void resumeLocalStackWarmup()
          }
        }
      }

      const queued = languageSwitchTail.then(runSwitch, runSwitch)
      languageSwitchTail = queued.then(
        () => undefined,
        () => undefined
      )
      await queued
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
// 模块顶层完成 Omni 配置提供者注入（纯闭包赋值，零提前实例化副作用，彻底消除 ready 前窗口）
setOmniConfigValueProvider(<T>(key: string) =>
  ConfigOrchestrator.getInstance().getValue<T>(key as any)
)
mark('mod:eval:end')

// =================================================================
// 应用启动入口
// =================================================================

app.on('ready', async () => {
  mark('app:ready')
  registerSystemLocaleProvider(() => (app.isReady() ? app.getLocale() : undefined))
  initPowerEventHub()
  const perfFlags = getPerfFlagsSnapshot(app.getPath('userData'))
  initStartupGates({ bypassAll: !perfFlags.startup.earlyWindow })
  // ST-P0-1：ready 首步立即弹出启动画面，解除主窗/splash 与网络及外部进程的串行阻塞
  if (perfFlags.startup.earlySplash) {
    createSplash()
  }
  // IO-03 主进程事件循环延迟监控（dev / FF_EVENT_LOOP_MONITOR=1 canary 默认启用；生产构建门禁关闭）
  setTagSaverSlowOpObserver(recordMainThreadOpDuration)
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
  // 萤核千寻（search_free）优先零拷贝只读直挂随包预解压目录 `<resourcesPath>/bundled-plugins`。
  const configuredPluginsRoot =
    ConfigOrchestrator.getInstance().getValue<string>('PLUGIN_MODULES_PATH')
  let initialPluginsRoot: string
  let isReadOnlyBundledPluginsRoot = false
  if (getEditionPolicy().isSearchFree) {
    const bundledRoot = resolveAlightBundledPluginsRoot({
      resourcesPath: process.resourcesPath,
      appPath: app.getAppPath()
    })
    if (bundledRoot) {
      initialPluginsRoot = bundledRoot
      isReadOnlyBundledPluginsRoot = true
      logger.info(
        LogCategory.MAIN,
        `[App] 萤核千寻已启用只读内置插件根目录 (零拷贝直挂): ${bundledRoot}`
      )
    } else {
      initialPluginsRoot = path.join(app.getPath('userData'), 'modules')
    }
  } else {
    const currentUserDataDir = app.getPath('userData')
    const defaultPluginsRoot = path.join(currentUserDataDir, 'modules')
    const trimmedConfigured =
      configuredPluginsRoot && typeof configuredPluginsRoot === 'string'
        ? configuredPluginsRoot.trim()
        : ''
    const resolvedConfigured = trimmedConfigured ? path.resolve(trimmedConfigured) : ''
    // 防御性兜底：若当前 userData 已隔离到专属目录，但 configuredPluginsRoot 误落默认 Electron\modules，回退至当前 userData\modules
    const isStaleElectronModulesRoot =
      Boolean(resolvedConfigured) &&
      path.basename(currentUserDataDir).toLowerCase() !== 'electron' &&
      path.basename(resolvedConfigured).toLowerCase() === 'modules' &&
      path.basename(path.dirname(resolvedConfigured)).toLowerCase() === 'electron'
    initialPluginsRoot =
      resolvedConfigured && !isStaleElectronModulesRoot ? resolvedConfigured : defaultPluginsRoot
  }
  PluginPathResolver.initialize(initialPluginsRoot)
  if (!isReadOnlyBundledPluginsRoot) {
    try {
      const sharedSubDir = PluginPathResolver.getSharedDirForRoot(initialPluginsRoot)
      if (!fs.existsSync(sharedSubDir)) {
        fs.mkdirSync(sharedSubDir, { recursive: true })
      }
    } catch (err) {
      logger.warn(LogCategory.MAIN, `[App] 预创建插件共享目录失败: ${initialPluginsRoot}`, err)
    }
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

  // 注入自动更新开关持久化适配器（Spec §3.3：在 setupIPCHandlers 与建窗前同步就绪，保持 AutoUpdateService 零 ConfigOrchestrator 静态依赖）
  try {
    const { autoUpdateService } = await import('../runtime-services/system/auto-update-service')
    autoUpdateService.setPreferenceStore({
      getAutoUpdateEnabled: () => {
        const raw = ConfigOrchestrator.getInstance().getValue('AUTO_UPDATE_ENABLED')
        if (raw !== undefined && typeof raw !== 'boolean') {
          logger.warn(
            LogCategory.MAIN,
            '[AutoUpdate] AUTO_UPDATE_ENABLED 非布尔脏值，内存态回退 true:',
            raw
          )
          return true
        }
        return raw !== false
      },
      setAutoUpdateEnabled: async enabled => {
        await ConfigOrchestrator.getInstance().updateValue('AUTO_UPDATE_ENABLED', enabled)
      }
    })
  } catch (err) {
    logger.warn(LogCategory.MAIN, '[AutoUpdate] 注入自动更新偏好存储失败（将使用内存默认态）:', err)
  }

  // 初始化生产态 ff-app:// 应用协议与开发态 CSP 响应头（必须在任何窗口创建之前就绪，#130）
  appProtocolService.initProtocolHandler()
  if (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) {
    installDevCspHeaders(session.defaultSession, process.env['ELECTRON_RENDERER_URL'])
  }

  // 注册 IPC 处理器，确保在任何窗口创建及前端加载之前 IPC 响应就绪
  await setupIPCHandlers()
  mark('ipc:registered')
  deepLinkManager.init()

  const orchestrator = ConfigOrchestrator.getInstance()
  // Ticket 02：异步预加载无库态预置 system-config_<lang>.json（具备 in-flight 去重与代际防污染）
  void orchestrator.preloadPreDbSystemConfigAsync().catch(err => {
    logger.debug(LogCategory.MAIN, '[App] 预加载无库态本地预置配置失败（已忽略）:', err)
  })

  // Spec v1.9.1：冷启动对侧 V4 数据库只读探测 happens-before 门禁
  // 严格位于 setupIPCHandlers() / ConfigOrchestrator 之后、首个 createMainWindow() 之前：
  // 已激活用户 0ms 同步早退；未激活 app_env_file 场景外层 500ms 限时 Promise.race 兜底不阻塞建窗，
  // 晚归结果仍受 snapshotRegion 二次校验守卫且绝不伪造 absent。
  try {
    const { regionIpcController } = await import('./ipc-handlers/region')
    let coldStartPeerTimer: ReturnType<typeof setTimeout> | null = null
    try {
      await Promise.race([
        regionIpcController.probePeerDataOnColdStartIfNeeded(),
        new Promise<void>(resolve => {
          coldStartPeerTimer = setTimeout(resolve, 500)
          coldStartPeerTimer.unref?.()
        })
      ])
    } finally {
      if (coldStartPeerTimer) {
        clearTimeout(coldStartPeerTimer)
      }
    }
  } catch (err) {
    logger.warn(LogCategory.MAIN, '[App] 冷启动对侧区域数据库探测门禁异常（已放行建窗）:', err)
  }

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

  // 无库首装态（!isDatabaseGateReady()）在提前创建窗口前立即放行 dbReady 门闸（first-settle-wins 幂等），
  // 确保欢迎向导调用 modular-resource:list 等 IPC 时零阻塞、无死锁边界。
  if (!isDatabaseGateReady()) {
    settleGateOk('dbReady')
  }

  // 2. 如果需要初始安装/升级，则提前创建窗口
  // PRD-0044：渲染进程的 InitialSetupOverlay 安装遮罩已清退，主进程不再等待
  // system:setup-overlay-ready 就绪信号（该信号已无发送方），避免首启无谓等待 5s 超时
  if (isInitialSetupNeeded) {
    logger.info(LogCategory.MAIN, '[App] 检测到首次运行或版本升级，提前创建窗口')
    await createMainWindow()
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

    // 2. 测试环境下的特殊注入逻辑（仅当数据库门控已就绪时执行；欢迎向导首装态跳过）
    if (process.env.NODE_ENV === 'test' && isDatabaseGateReady()) {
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
        await handleFatalStartupError(FatalStartupErrorKey.TEST_MODE_INIT_FAILED, err)
        return
      }
    }

    // Spec §2.1：区域网络探针已从 app.whenReady() 剥离，启动阶段不再阻塞等待 regionDetectPromise
    mark('region:done')
  } catch (error) {
    try {
      settleGateFailed('dbReady', error)
    } catch {}
    await handleFatalStartupError(FatalStartupErrorKey.CORE_SERVICES_INIT_FAILED, error)
    return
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
    const mainWin = await createMainWindow()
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

// B7 退出清理与跨区重启编排已抽离至独立模块 quit-coordinator.ts（控制入口文件 < 1500 行红线）
app.once('before-quit', () => {
  void import('../runtime-services/filesystem/renderer-thumbnail-backfill-service')
    .then(mod => mod.rendererThumbnailBackfillService.dispose())
    .catch(err => {
      logger.warn(LogCategory.MAIN, '[App] 退出清理缩略图回填服务失败:', err)
    })
  ConfigOrchestrator.getConfigDbManager()?.clearPendingConfigBroadcast()
})
registerQuitCoordinator({
  trayService,
  omniService,
  omniClient,
  fileWatcherService,
  systemHealthService,
  LicenseService,
  analysisQueueService,
  databaseService,
  disposeGenerativeRuntime: () => getGenerativeRuntimePort().dispose(),
  postHogMain,
  devRuntimeController,
  flushLogsBeforeExit
})

app.on('activate', () => {
  if (!getMainWindow() && BrowserWindow.getAllWindows().length === 0) {
    void createWindow().catch(err => {
      logger.error(LogCategory.MAIN, '[App] activate 创建窗口失败:', err)
    })
  }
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
  } catch (err) {
    logger.warn(LogCategory.MAIN, '[Signal] 终止信号同步清理子服务异常:', err)
  }
  flushLogsBeforeExit()
  process.exit(0)
}
process.on('SIGINT', handleProcessTermination)
process.on('SIGTERM', handleProcessTermination)
