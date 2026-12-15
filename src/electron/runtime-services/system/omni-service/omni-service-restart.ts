/**
 * OmniService 重启与指数退避调度逻辑
 * （由 omni-service.ts 拆分而来，保持原运行时行为与类型契约）
 */
/**
 * Omni Native Service - Omni Rust 原生微服务管理器
 * （class 主体按职责块原样搬移；types/helpers 已抽至同目录子文件）
 */
import { ChildProcess, spawn } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as path from 'node:path'
import * as fs from 'node:fs'
import { app, BrowserWindow, dialog, shell } from 'electron'
import { existsAsync, statOrNull } from '../../../infra/fs'
import { Agent as UndiciAgent, Dispatcher } from 'undici'
import {
  ResourceLocator,
  logger,
  LogCategory,
  APP_PORTS,
  findAvailablePort,
  isPathEqual,
  PluginPathResolver,
  resolveActiveModelPaths,
  BUILTIN_PLUGIN_CATALOG_META,
  BuiltinSharedResourceId,
  CHILD_MODEL_ENV_KEYS_TO_PURGE,
  ServiceDiscoveryFile,
  ServiceDiscoveryFileV1,
  readReadyMarkerSync,
  isPidAlive,
  killProcessTree,
  SSE_CONNECT_TIMEOUT_MS,
  SSE_READ_WATCHDOG_MS,
  DORMANT_MAX_ATTEMPTS,
  ConnectedTargetIdentity,
  readWithWatchdog,
  sleepCancellable,
  SseWatchdogTimeoutError,
  isTestEnvironment
} from '@firefly/shared'
import { MagikaFileCategory } from '@firefly/types'
import { resolveAnalysisTimeoutBudget } from '../analysis-timeout-policy'
import {
  isConnectionRefusedError,
  isTransientStatusFetchError,
  isTransientStatusHttpCode,
  shouldForceKillBeforeRespawn,
  shouldTriggerRestartOnFetchError,
  STATUS_VERIFY_BACKOFF_MS,
  STATUS_VERIFY_MAX_ATTEMPTS,
  STATUS_VERIFY_TIMEOUT_MS
} from './mount-verify-classify'
import { isLocalDevRuntime } from '../../../main/worktree-env'
import { OmniInstanceLock, OmniTokenManager, isOmniDeployLockPresent } from '../omni-security'
import { OmniPerceptionHttpError, type VisualVocabStatusTelemetry } from './types'
import type { AssetsReloadResult } from '../visual-vocab-txn'
import type {
  OmniRuntimeStatus,
  OmniBenchmarkResponse,
  PerceptionSlotResult,
  OmniExtractionResponse,
  OmniGeoReversePoint,
  OmniGeoReverseItem,
  OmniGeoReverseResponse,
  OmniPerceptionOptions,
  OmniExtractOptions,
  OmniPerceptionBenchmarkResponse,
  OmniTagChainItem,
  OmniResolveParentRequest,
  OmniResolveParentResponse,
  OmniRamTagItem,
  BinaryAnalysisInfo,
  OmniPerceptionResponse,
  OmniVideoChunkItem,
  OmniAudioTranscribeResponse,
  OmniAudioConvertResponse,
  OmniVisionTagsResponse,
  OmniVisionInspectResponse,
  OmniFsAdsResponse,
  OmniIndexedDocument,
  OmniIndexResponse,
  OmniFusedResult,
  OmniHybridSearchResponse,
  ClusteringMode,
  OmniClusterDocument,
  OmniClusterGroup,
  OmniClusterTreeResult,
  OmniClusterResponse,
  OmniHowNetSlot,
  OmniHowNetDescribeResult,
  OmniExtractedEntity,
  OmniStructuredSummary,
  OmniDocumentChunk,
  OmniTextAnalysisResult,
  InspectControlledTagItem,
  InspectControlledTagResult,
  InspectControlledTagsResponse
} from './types'
import { broadcastOmniStatus } from './helpers'
import {
  OmniStatusEvent,
  FireflyReadyFrame,
  parseOmniStatusEvent,
  parseFireflyReadyLine,
  verifyOmniSameOrigin
} from './omni-status-contract'
import {
  buildCoverUrl,
  buildExtractRequestBody,
  buildPerceiveRequestBody
} from './request-serialization'
import {
  classifyOmniCrash,
  computeNextDmlCrashMarker,
  serializeDmlCrashMarker,
  shouldForceCpuFromMarker
} from './ort-dml-crash-guard'
import {
  ServeContractCache,
  buildServeContractMismatchDetail,
  probeServeContract
} from './omni-binary-contract'
import {
  OmniService,
  type VerifyInstanceResult,
  type OmniFetchOptions,
  type OmniFetchKind,
  type LaunchContext
} from './omni-service'

export interface OmniRestartDetailedResult {
  ok: boolean
  outcome: 'ok' | 'failed' | 'cancelled'
}

const MAX_FOLLOWUP_ROUNDS = 3

/**
 * 优雅热重启 Omni 服务（带精确终态结果，唯一单飞真源为 host.restartDetailedPromise）：
 * - stopping 期间并发调用合并至当前重启；
 * - starting 期间并发调用置 queuedFollowupRestart 折叠为至多 1 次尾沿重启（单 task 上限 3 轮，超限诚实返回 failed）；
 * - 外部停机/关机（stopIntentSeq 变更、externalStopCount > 0、shutdownLatched）全窗口安全取消，返回 { ok: false, outcome: 'cancelled' }；
 * - 底层 stop()/start() 抛出未捕获异常时原样 reject，finally 按身份守卫原子复位状态。
 */
export async function omniRestartDetailed(host: any): Promise<OmniRestartDetailedResult> {
  // 守卫 1：不可逆关机闩锁或外部停机正在进行中 -> 直接取消（严禁读取 isIntentionalStopping）
  if (host.shutdownLatched || (host.externalStopCount ?? 0) > 0) {
    return { ok: false, outcome: 'cancelled' }
  }

  // 守卫 2：已有在途重启单飞任务
  if (host.restartDetailedPromise) {
    // 2a. 已注定取消交接：在途任务已被外部 stop() 标记取消，严禁入队或复用其结果；
    //     等待旧任务退出后重新进入 omniRestartDetailed（若外部停机仍在途/已关机由守卫 1 取消，否则起全新任务）
    if ((host.stopIntentSeq ?? 0) !== (host.restartBaseSeq ?? 0)) {
      await host.restartDetailedPromise.catch(() => {})
      return omniRestartDetailed(host)
    }
    // 2b. 有效在途折叠：starting 阶段标记尾沿重启，其余阶段直接合并至同一单飞任务
    if (host.restartPhase === 'starting') {
      host.queuedFollowupRestart = true
    }
    return await host.restartDetailedPromise
  }

  // 入口同步快照：必须在 Promise.resolve().then(...) 之前同步完成，杜绝同 tick `restart(); stop()` 吸收外部停机意图
  const seq0 = host.stopIntentSeq ?? 0
  host.restartBaseSeq = seq0

  const detailedTask: Promise<OmniRestartDetailedResult> = Promise.resolve().then(async () => {
    const isCancelledOrStale = (): boolean =>
      host.restartDetailedPromise !== detailedTask ||
      (host.stopIntentSeq ?? 0) !== seq0 ||
      Boolean(host.shutdownLatched)

    let round = 0
    let shouldRun = true
    let lastResult = false
    let genAtSpawn = host.configChangeGen ?? 0
    let capped = false

    try {
      // 首句校验：拦截同 tick 外部停机或关机闩锁
      if (isCancelledOrStale()) {
        return { ok: false, outcome: 'cancelled' as const }
      }

      while (shouldRun) {
        shouldRun = false
        lastResult = false
        host.queuedFollowupRestart = false

        logger.info(
          LogCategory.SYSTEM,
          round === 0
            ? '[OmniService] 正在优雅重启 Omni 服务进程...'
            : `[OmniService] 正在执行折叠尾沿重启 (round=${round}/${MAX_FOLLOWUP_ROUNDS})...`
        )

        // 阶段 1：内部停机（不递增 stopIntentSeq/externalStopCount）
        host.restartPhase = 'stopping'
        const pendingStart = host.startPromise
        await host.stop({ internal: true })
        if (isCancelledOrStale()) {
          return { ok: false, outcome: 'cancelled' as const }
        }
        if (pendingStart) {
          try {
            await pendingStart
          } catch {}
        }
        if (isCancelledOrStale()) {
          return { ok: false, outcome: 'cancelled' as const }
        }

        // 阶段 2：等待端口释放
        await host.waitForPortReleased(3000)
        if (isCancelledOrStale()) {
          return { ok: false, outcome: 'cancelled' as const }
        }

        // 阶段 3：拉起前同步快照 configChangeGen 并即时清理已被吸收的旧防抖定时器
        host.restartPhase = 'starting'
        genAtSpawn = host.configChangeGen ?? 0
        if (host.configRestartTimer) {
          clearTimeout(host.configRestartTimer)
          host.configRestartTimer = null
        }

        lastResult = await host.start({ fromRestart: true })
        if (isCancelledOrStale()) {
          return { ok: false, outcome: 'cancelled' as const }
        }

        // 轮末判定：若 starting 期间又有新请求入队，受控进入下一轮收敛或触发单 task 熔断
        if (host.queuedFollowupRestart) {
          if (round < MAX_FOLLOWUP_ROUNDS) {
            round++
            shouldRun = true
          } else {
            capped = true
            logger.warn(
              LogCategory.SYSTEM,
              `[OmniService] 单次重启任务命中尾沿折叠上限 (${MAX_FOLLOWUP_ROUNDS} 轮)，停止继续重试并返回失败`
            )
            break
          }
        }
      }

      if (capped) {
        return { ok: false, outcome: 'failed' as const }
      }
      return { ok: lastResult, outcome: lastResult ? ('ok' as const) : ('failed' as const) }
    } finally {
      if (host.restartDetailedPromise === detailedTask) {
        host.restartDetailedPromise = null
        host.restartPromise = null
        host.restartPhase = 'idle'
        host.queuedFollowupRestart = false
        // 仅当真正收敛成功、未命中熔断且最后一次拉起之后无新配置变更时，兜底清理防抖定时器
        if (!capped && lastResult === true && (host.configChangeGen ?? 0) === genAtSpawn) {
          if (host.configRestartTimer) {
            clearTimeout(host.configRestartTimer)
            host.configRestartTimer = null
          }
        }
      }
    }
  })

  host.restartDetailedPromise = detailedTask
  const compatPromise = detailedTask.then(r => r.ok)
  // 防止无人订阅兼容视图 restartPromise 时底层 reject 触发 Node unhandledRejection
  void compatPromise.catch(() => {})
  host.restartPromise = compatPromise

  return await detailedTask
}

/**
 * 优雅热重启 Omni 服务（向后兼容 boolean 签名，委托 omniRestartDetailed）
 */
export async function omniRestartRestart(host: any): Promise<boolean> {
  const res = await omniRestartDetailed(host)
  return res.ok
}

/**
 * 指数退避自愈重启
 */
export async function omniRestartScheduleRestart(host: any): Promise<void> {
  if (host.isIntentionalStopping) {
    return
  }
  try {
    const { engineHotUpdateService } = await import('../engine-hot-update-service')
    if (engineHotUpdateService.isBaselineDegraded('firefly-omni')) {
      logger.error(
        LogCategory.SYSTEM,
        '[OmniService] 处于 DEGRADED_BASELINE 终态（随包基线损坏），阻断自动重启循环，请修复安装应用'
      )
      return
    }
  } catch (err) {
    logger.warn(LogCategory.SYSTEM, '[OmniService] 检查 DEGRADED_BASELINE 状态异常:', err)
  }
  // 部署锁门闸：omni:deploy:watch 增量编译期会独占 target/debug/firefly-omni.exe 镜像，
  // 此期间守护拉起会与 cargo 链接覆盖 exe 产生 EBUSY (os error 5) 竞争。锁存在则暂缓自愈重启，
  // 用固定间隔重排 start() 而非 scheduleRestart()——后者递归回本函数会陷入无限等待，
  // 且会耗尽 maxRestartAttempts。锁释放后 Desktop 热更新监听触发真正重启。
  if (isOmniDeployLockPresent(host.resolveOmniExecutable())) {
    logger.debug(
      LogCategory.SYSTEM,
      '[OmniService] 检测到 Omni 部署锁 (编译部署中)，暂缓守护自愈重启，固定间隔重试'
    )
    if (!host.deployLockRetryTimeout) {
      host.deployLockRetryTimeout = setTimeout(() => {
        host.deployLockRetryTimeout = null
        host.start().catch((err: unknown) => {
          logger.error(LogCategory.SYSTEM, '[OmniService] 部署锁重试启动失败:', err)
        })
      }, 3000)
    }
    return
  }
  if (await host.checkHealth()) {
    logger.info(LogCategory.SYSTEM, '[OmniService] Omni 服务已在运行，跳过重启')
    host.restartAttempts = 0
    return
  }

  if (host.restartAttempts >= host.maxRestartAttempts) {
    logger.error(
      LogCategory.SYSTEM,
      `[OmniService] 已达到最大重启重试次数 (${host.maxRestartAttempts})，停止自动重启`
    )
    return
  }

  const delay = Math.min(1000 * Math.pow(2, host.restartAttempts), 15000)
  host.restartAttempts++
  logger.debug(
    LogCategory.SYSTEM,
    `[OmniService] 安排在 ${delay}ms 后尝试重启 Omni 服务 (第 ${host.restartAttempts} 次)...`
  )

  host.restartTimeout = setTimeout(() => {
    host.start().catch((err: unknown) => {
      logger.error(LogCategory.SYSTEM, '[OmniService] 自动重启失败:', err)
    })
  }, delay)
}

/**
 * 等待当前服务端口彻底释放（避免旧进程尚未完全退出时被误判为已存在而假活）
 */
export async function omniRestartWaitForPortReleased(
  host: any,
  limitMs: number = 3000
): Promise<boolean> {
  const tStart = Date.now()
  while (Date.now() - tStart < limitMs) {
    const alive = await host.checkHealth().catch(() => false)
    if (!alive) {
      return true
    }
    await new Promise(r => setTimeout(r, 100))
  }
  return !(await host.checkHealth().catch(() => false))
}
