/**
 * OmniService 进程启动编排、挂载清单校验与停止重启逻辑
 * （由 omni-service.ts 拆分而来，保持原运行时行为与类型契约）
 */
/**
 * Omni Native Service - Omni Rust 原生微服务管理器
 * （class 主体按职责块原样搬移；types/helpers 已抽至同目录子文件）
 */
import { ChildProcess, spawn } from 'node:child_process'
import * as crypto from 'node:crypto'
import * as os from 'node:os'
import * as path from 'node:path'
import * as fs from 'node:fs'
import { app, BrowserWindow, dialog, shell } from 'electron'
import { existsAsync, statOrNull } from '../../../infra/fs'
import { processTreeManager } from '../../engine-bridge/process-tree-manager'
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
import {
  isProHandshakeEnabled,
  createProHandshakeDriver,
  type ProHandshakeDriver,
  type ProHandshakeFailureReason
} from '@pro/omni/pro-handshake'
import {
  attachSingleOwnerStdoutRouter,
  classifyProHandshakeFailure,
  shouldSkipExternalAdoptionInPro
} from './omni-service-pro-session'
import { isValidDecisionLoadState } from './omni-status-contract'
import { OmniPerceptionHttpError, type VisualVocabStatusTelemetry } from './types'
import type { AssetsReloadResult } from '../visual-vocab-txn'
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
import { tryAdoptOrGuardExistingOmniInstance } from './omni-service-adoption'

/**
 * 解析 Omni 运行期锁/令牌目录候选（严格按 dbPath/run -> userDataDir/run -> tmpDir，绝不回退 process.cwd()）
 */
export function resolveOmniRunDirCandidates(
  dbPath?: string | null,
  userDataDir?: string | null,
  tmpDir: string = os.tmpdir()
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const pushUnique = (dir: string | null | undefined) => {
    const trimmed = typeof dir === 'string' ? dir.trim() : ''
    if (!trimmed) return
    const resolved = path.resolve(trimmed)
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
    if (!seen.has(key)) {
      seen.add(key)
      out.push(resolved)
    }
  }

  if (dbPath && dbPath.trim()) {
    pushUnique(path.join(path.dirname(dbPath.trim()), 'run'))
  }
  if (userDataDir && userDataDir.trim()) {
    pushUnique(path.join(userDataDir.trim(), 'run'))
  }
  if (tmpDir && tmpDir.trim()) {
    const seed = (userDataDir || dbPath || os.userInfo?.().username || 'default').trim()
    const shortHash = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 12)
    pushUnique(path.join(tmpDir.trim(), `firefly-omni-run-${shortHash}`))
  }
  return out
}

/**
 * 逐级探测并创建首个可写目录（mkdirSync + 原子写删探针）
 */
export function ensureWritableDir(candidates: string[]): string | null {
  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true })
      const probeFile = path.join(
        dir,
        `.writable-probe-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
      )
      const fd = fs.openSync(probeFile, 'wx')
      try {
        fs.writeSync(fd, '1')
      } finally {
        fs.closeSync(fd)
      }
      try {
        fs.unlinkSync(probeFile)
      } catch {}
      return dir
    } catch {
      // 只读目录 / EPERM / EACCES -> 继续尝试下一级候选
    }
  }
  return null
}

export interface OmniDoStartInternalState {
  transientRetries: number
  rolledBackFromHotSlot: boolean
}

export async function omniLauncherDoStart(
  host: any,
  internalState: OmniDoStartInternalState = { transientRetries: 0, rolledBackFromHotSlot: false }
): Promise<boolean> {
  if (host.fatalProBindingError) {
    host.lastMountValidationError = host.fatalProBindingError
    logger.error(
      LogCategory.SYSTEM,
      `[OmniService] doStart() 命中 Pro 绑定熔断锁，拒绝继续拉起: ${host.fatalProBindingError}`
    )
    return false
  }
  if (host.isIntentionalStopping) {
    host.lastMountValidationError = '引擎正在停止中，暂无法拉起'
    logger.warn(
      LogCategory.SYSTEM,
      '[OmniService] 处于主动停机状态 (isIntentionalStopping=true)，跳过本次拉起'
    )
    return false
  }
  if (host.stopPromise) {
    await host.stopPromise.catch(() => {})
  }
  if (host.isIntentionalStopping) {
    host.lastMountValidationError = '引擎正在停止中，暂无法拉起'
    logger.warn(LogCategory.SYSTEM, '[OmniService] 等待停机结束后仍处于主动停机状态，跳过本次拉起')
    return false
  }
  // 若存在上一代已退出或被强杀但 stderr 尚未排空的托管 LaunchContext，先等待其 closeDeferred（最多 2000ms）
  // 确保崩溃归因与 .omni-dml-crash.json 落盘完成后再决定本次是否需要 OMNI_DISABLE_DML=1
  const prevCtx = host.currentLaunchCtx
  if (
    prevCtx &&
    !prevCtx.closed &&
    (prevCtx.child.exitCode !== null ||
      prevCtx.child.signalCode !== null ||
      prevCtx.intentionalKill)
  ) {
    await host.awaitLaunchContextClose(prevCtx)
  }

  if (host.stopController.signal.aborted) {
    host.stopController = new AbortController()
  }
  host.mountDiscoveryWatcher()
  host.consecutiveFailures = 0
  host.lastAppliedRevision = 0
  host.lastAppliedInstanceId = null
  host.visualVocabWarmingPending = false
  host.visualVocabRefreshInFlight = false
  host.visualVocabRefreshQueued = false
  host.managedLifecycleActive = true
  host.isStarting = true

  let capturedLock: OmniInstanceLock | null = null
  let spawned = false
  const releaseCapturedLock = () => {
    if (!capturedLock) return
    const lockToRelease = capturedLock
    capturedLock = null
    lockToRelease.release()
    if (host.instanceLock === lockToRelease) {
      host.instanceLock = null
    }
  }

  try {
    // 缺失冷却检查：避免每个文件都触发一次 resolveOmniExecutable 的遍历
    // 注意：必须在清空 lastMountValidationError 之前判定冷却期，防止抹掉首次失败的真实原因
    if (host.missingBinaryRetryAt > Date.now()) {
      host.lastMountValidationError =
        host.lastMountValidationError || '未找到 firefly-omni 可执行文件（缺失冷却期内）'
      logger.warn(
        LogCategory.SYSTEM,
        '[OmniService] firefly-omni 二进制仍处于缺失冷却期，跳过本次拉起'
      )
      return false
    }
    // 契约不兼容冷却检查：旧版/错版构件已被确定性拒绝，冷却期内不再重复探测与拉起
    if (host.incompatibleBinaryRetryAt > Date.now()) {
      host.lastMountValidationError =
        host.lastMountValidationError || '检索式引擎组件版本过旧（CLI 契约不兼容冷却中）'
      logger.warn(
        LogCategory.SYSTEM,
        '[OmniService] firefly-omni 构件 CLI 契约不兼容冷却中，跳过本次拉起'
      )
      return false
    }

    host.lastMountValidationError = null

    // 契约预检后再拉起：旧版二进制（仅 `-a/--addr`）在 clap 解析阶段即以退出码 2 自杀，
    // 盲目 spawn 只会把确定性失败伪装成崩溃并耗尽重试次数（2026-11-26 事故形态）。
    const resolution = await host.resolveContractCompatibleExecutable()
    const exePath = resolution.exePath
    if (!exePath && resolution.contractMismatch) {
      host.incompatibleBinaryRetryAt = Date.now() + (OmniService as any).BINARY_CONTRACT_RETRY_MS
      host.lastMountValidationError = resolution.contractMismatch
      if (!host.incompatibleBinaryReported) {
        host.incompatibleBinaryReported = true
        logger.error(
          LogCategory.SYSTEM,
          `[OmniService] ❌ 检索式引擎组件版本过旧，已阻止拉起（未做无效重启）。\n${resolution.contractMismatch}`
        )
      } else {
        logger.debug(
          LogCategory.SYSTEM,
          '[OmniService] 引擎组件 CLI 契约仍不兼容，冷却期内跳过拉起'
        )
      }
      return false
    }
    if (!exePath) {
      host.missingBinaryRetryAt = Date.now() + 60_000
      host.lastMountValidationError = '未找到 firefly-omni 可执行文件，基础AI引擎无法启动'
      if (!host.missingBinaryReported) {
        host.missingBinaryReported = true
        logger.error(
          LogCategory.SYSTEM,
          `[OmniService] ❌ 未找到 firefly-omni 可执行二进制文件，基础AI引擎无法启动，分析能力将降级。${host.describeBinarySearch()}`
        )
      } else {
        logger.debug(LogCategory.SYSTEM, '[OmniService] firefly-omni 二进制仍缺失，跳过本次拉起')
      }
      host.notifyBinaryMissing()
      return false
    }
    // 二进制重新出现（如用户修复安装 / 从杀软隔离区恢复）后复位上报与冷却状态
    host.missingBinaryReported = false
    host.missingBinaryRetryAt = 0
    host.binaryMissingNotified = false
    host.binaryMissingNotifyDeferred = false

    // 获取业务主库 SQLite 绝对路径，用于 Worktree 隔离校验 (ADR-0035 & ADR-0038)
    const { databaseService } = await import('../../database/database-service')
    const dbPath = databaseService.getDbPath()
    const expectedVectorsDir = dbPath ? path.join(path.dirname(dbPath), 'vectors') : null
    const userDataDir = host.resolveUserDataDir()
    host.expectedMasterDbPath = dbPath || null
    host.expectedVectorsDir = expectedVectorsDir

    const verifyOpts = {
      timeoutMs: (OmniService as any).PROBE_DEFAULT_TIMEOUT_MS,
      internal: true,
      userDataDir,
      masterDbPath: dbPath || null,
      targetVectorsDir: expectedVectorsDir
    }

    const adoptOutcome = await tryAdoptOrGuardExistingOmniInstance({
      host,
      exePath,
      userDataDir,
      dbPath: dbPath || null,
      expectedVectorsDir,
      verifyOpts,
      skipExternalAdoption: shouldSkipExternalAdoptionInPro()
    })
    if (adoptOutcome.action === 'adopted') {
      return true
    }
    if (adoptOutcome.action === 'blocked_preserve_alive') {
      return false
    }

    if (host.isIntentionalStopping) {
      host.lastMountValidationError = '引擎正在停止中，暂无法拉起'
      logger.warn(LogCategory.SYSTEM, '[OmniService] 启动前检测到主动停机，取消本次拉起')
      return false
    }

    // 寻找可用端口作为建议基准（Rust 侧 bind-first 仍支持 38200..=38219 原子滑动）
    const port = await findAvailablePort(host.basePort, APP_PORTS.MAX_ATTEMPTS)
    host.actualPort = port
    host.baseUrl = `http://127.0.0.1:${port}`
    host.cachedVersion = null
    host.connectedTarget = null
    host.lastVerifiedAtMs = 0

    logger.info(
      LogCategory.SYSTEM,
      `[OmniService] 正在拉起 firefly-omni 守护进程 (Port: ${port}): ${exePath}`
    )
    const isDevMode = isLocalDevRuntime()
    const binDir = path.dirname(exePath)
    const staticResourcesRoot = ResourceLocator.getBaseResourceDir()
    const deployedOnnxDir = path.join(staticResourcesRoot, 'bin', 'omni')
    const runtimeDllDir = fs.existsSync(deployedOnnxDir) ? deployedOnnxDir : binDir
    const ffmpegDir = path.join(staticResourcesRoot, 'bin', 'ffmpeg')
    const ffprobeDir = path.join(staticResourcesRoot, 'bin', 'ffprobe')
    const mediaToolDirs = [ffmpegDir, ffprobeDir].filter(d => fs.existsSync(d))
    const existingPath = process.env.PATH || ''
    const injectedPath = [runtimeDllDir, binDir, ...mediaToolDirs, existingPath]
      .filter(Boolean)
      .join(path.delimiter)

    const isWin = process.platform === 'win32'
    const existingLibPath = process.env.LD_LIBRARY_PATH || ''
    const injectedLibPath = [runtimeDllDir, binDir, existingLibPath]
      .filter(Boolean)
      .join(path.delimiter)

    // 绑定操作系统单实例文件咨询锁与安全令牌 (Spec §8 / v1.4 §3.5-3.6)
    let userDataDirForRun = ''
    try {
      userDataDirForRun = app?.getPath?.('userData') || ''
    } catch {}
    let runDir: string | null = (host as any).cachedOmniRunDir || null
    if (!runDir) {
      const candidates = resolveOmniRunDirCandidates(dbPath, userDataDirForRun, os.tmpdir())
      runDir = ensureWritableDir(candidates)
      if (runDir) {
        ;(host as any).cachedOmniRunDir = runDir
      } else {
        runDir = candidates[candidates.length - 1] || path.join(os.tmpdir(), 'firefly-omni-run')
      }
    }

    const candidateLock = new OmniInstanceLock(runDir)
    const hasLiveManagedChild = Boolean(
      host.process && !host.process.killed && host.process.exitCode === null
    )
    if (candidateLock.acquire(hasLiveManagedChild)) {
      capturedLock = candidateLock
      host.instanceLock = candidateLock
    } else {
      logger.warn(
        LogCategory.SYSTEM,
        '[OmniService] 操作系统单实例文件锁检测到同用户实例已运行（不自动删锁，请退出残留进程或手动清理锁文件）'
      )
    }
    const proHandshakeEnabled = isProHandshakeEnabled()
    let legacyToken: string | undefined
    if (!proHandshakeEnabled) {
      host.tokenManager = new OmniTokenManager(runDir)
      const tokenPayload = host.tokenManager.createToken(port, `omni-boot-${Date.now()}`)
      legacyToken = tokenPayload.token
    } else {
      // Pro 模式下彻底禁止写 {userData}/run/omni.token 与传 FIREFLY_OMNI_TOKEN 环境变量（Spec §2.3 / §3.3）
      host.tokenManager = null
    }

    // 净化子进程环境变量：彻底收口 18 个散落环境变量与旧 CLI 参数，改由 omni-bootstrap.json 统一下发
    const env: Record<string, string | undefined> = {
      ...process.env,
      PATH: injectedPath,
      ...(isWin ? {} : { LD_LIBRARY_PATH: injectedLibPath }),
      ...(legacyToken ? { FIREFLY_OMNI_TOKEN: legacyToken } : {}),
      RUST_LOG:
        process.env.RUST_LOG ||
        (isDevMode ? 'info,omni_vision=info,omni_server=info,omni_text=info' : 'warn')
    }
    if (proHandshakeEnabled) {
      delete env.FIREFLY_OMNI_TOKEN
    }
    for (const purgeKey of CHILD_MODEL_ENV_KEYS_TO_PURGE) {
      delete env[purgeKey]
    }
    for (const obsoleteKey of [
      'FIREFLY_ACTIVE_MODEL_MOUNTS_FILE',
      'FIREFLY_STRICT_ACTIVE_PLUGINS',
      'FIREFLY_SHARED_DIR',
      'OMNI_PPOCR_MODEL_PATH',
      'OMNI_PORT',
      'OMNI_DEV_MODE',
      'OMNI_DB_PATH',
      'OMNI_VECTORS_PATH',
      'OMNI_GEO_DATA_PATH',
      'FIREFLY_ONNX_DIR',
      'FIREFLY_RUN_DIR',
      'FIREFLY_USER_DATA_DIR',
      'OMNI_WATCH_STDIN',
      'OMNI_DISABLE_DML',
      'OMNI_TTS_EAGER_WARMUP'
    ]) {
      delete env[obsoleteKey]
    }

    // 生成本次启动专属的唯一单轨挂载清单（域 A 与域 B 严格分界）
    let pluginsRoot = ''
    let sharedDir = ''
    let mountManifestPath: string | null = null
    let expectedMountResourceIds: string[] = []
    const mountsRecord: Record<string, Record<string, unknown>> = {}

    try {
      const { modularResourceService } = await import('../modular-resource-service')
      pluginsRoot = modularResourceService?.getPluginsRootDir?.() || ''
      const rootUnavailable = modularResourceService?.isRootUnavailable?.() === true

      if (pluginsRoot) {
        env.FIREFLY_MODULES_ROOT = pluginsRoot
        sharedDir = PluginPathResolver.getSharedDirForRoot(pluginsRoot)
        // 确保物理目录存在，防止全新启动（或重置用户目录后）Rust 端的 canonicalize 报 os error 3
        try {
          if (!fs.existsSync(sharedDir)) {
            fs.mkdirSync(sharedDir, { recursive: true })
          }
        } catch (mkdirErr) {
          logger.warn(
            LogCategory.SYSTEM,
            `[OmniService] 自动创建 sharedDir 失败 (${sharedDir}):`,
            mkdirErr
          )
        }
        env.FIREFLY_SHARED_DIR = sharedDir
        logger.debug(
          LogCategory.SYSTEM,
          `[OmniService] 🧩 统一插件根目录 (FIREFLY_MODULES_ROOT): ${pluginsRoot}`
        )
      }

      if (!rootUnavailable && modularResourceService) {
        const resourceIdToModuleInfo = new Map<
          string,
          { moduleId: string; capabilitySlot: string }
        >()
        for (const mod of modularResourceService.listModules?.() || []) {
          if (mod.install_state !== 'active') continue
          for (const res of mod.resources || []) {
            resourceIdToModuleInfo.set(res.resource_id, {
              moduleId: mod.id,
              capabilitySlot: mod.capability_slot || 'general'
            })
          }
        }

        const mountable = modularResourceService.getMountableResourcesSnapshot?.() || []
        for (const item of mountable) {
          const meta =
            item.catalogMeta ||
            BUILTIN_PLUGIN_CATALOG_META[item.resourceId as BuiltinSharedResourceId]
          if (!meta || !item.physicalDir || !fs.existsSync(item.physicalDir)) {
            if (item.physicalDir && !fs.existsSync(item.physicalDir)) {
              logger.warn(
                LogCategory.SYSTEM,
                `[OmniService] 跳过物理目录不存在的共享资源挂载: ${item.resourceId} (${item.physicalDir})`
              )
            }
            continue
          }

          // 语言场景互斥（chinese-clip vs mobile-clip）：
          // 中文环境优先且仅激活 chinese-clip；海外/非中文环境优先激活 mobile-clip
          const currentLang = host.getConfigValue('DEFAULT_LANGUAGE') || 'zh-CN'
          const isZh = currentLang.toLowerCase().startsWith('zh')
          if (isZh && item.resourceId === 'mobile-clip') {
            const hasChineseClip = mountable.some(m => m.resourceId === 'chinese-clip')
            if (hasChineseClip) {
              logger.debug(
                LogCategory.SYSTEM,
                '[OmniService] 中文语言环境下，chinese-clip 优先，跳过 mobile-clip 互斥挂载'
              )
              continue
            }
          } else if (!isZh && item.resourceId === 'chinese-clip') {
            const hasMobileClip = mountable.some(m => m.resourceId === 'mobile-clip')
            if (hasMobileClip) {
              logger.debug(
                LogCategory.SYSTEM,
                '[OmniService] 非中文语言环境下，mobile-clip 优先，跳过 chinese-clip 互斥挂载'
              )
              continue
            }
          }

          let envValue =
            meta.envVarType === 'file' && meta.envFileRelativePath
              ? path.join(item.physicalDir, meta.envFileRelativePath)
              : item.physicalDir

          // 不可变挂载指针契约 (Ticket 07 & Spec §3.2.1):
          // 优先从 current.json 反解真实物理文件路径
          const activePaths = resolveActiveModelPaths(item.physicalDir)
          if (activePaths?.activeFile) {
            envValue = path.join(item.physicalDir, activePaths.activeFile)
          } else if (activePaths?.activeFiles) {
            const allowInjectClipPaths = isZh
              ? item.resourceId === 'chinese-clip' ||
                !mountable.some(m => m.resourceId === 'chinese-clip')
              : item.resourceId === 'mobile-clip' ||
                !mountable.some(m => m.resourceId === 'mobile-clip')

            if (allowInjectClipPaths) {
              if (activePaths.activeFiles.visual) {
                env.VISUAL_MODEL_PATH = path.join(item.physicalDir, activePaths.activeFiles.visual)
              }
              if (activePaths.activeFiles.text) {
                env.TEXT_MODEL_PATH = path.join(item.physicalDir, activePaths.activeFiles.text)
              }
            }
          }

          if (meta.envVarType === 'file' && !fs.existsSync(envValue)) {
            logger.warn(
              LogCategory.SYSTEM,
              `[OmniService] 跳过缺失目标文件的共享资源挂载: ${item.resourceId} (${envValue})`
            )
            continue
          }

          // 仅向白名单生效资源注入对应 Env（禁止回退 extraResources / ~/.cache）
          env[meta.targetEnvVar] = envValue

          if (meta.optionalFileEnvVar) {
            const optPath = path.join(item.physicalDir, meta.optionalFileEnvVar.relativePath)
            if (fs.existsSync(optPath)) {
              env[meta.optionalFileEnvVar.envVar] = optPath
            }
          }

          const modInfo = resourceIdToModuleInfo.get(item.resourceId) || {
            moduleId: '',
            capabilitySlot: 'general'
          }
          // 视觉词库元数据严格由 BUILTIN_PLUGIN_CATALOG_META 单一事实源提供（禁止磁盘 .ready.json 伪造 minBakeRevision=1 放行）
          const effectiveVisualVocabMeta = meta.visualVocabMeta
          mountsRecord[item.resourceId] = {
            resourceId: item.resourceId,
            moduleId: modInfo.moduleId,
            capabilitySlot: modInfo.capabilitySlot,
            dir: item.physicalDir,
            envVar: meta.targetEnvVar,
            envValue,
            requiredFileGroups: meta.requiredFileGroups.map(g => [...g]),
            minPrimaryFileBytes: meta.minPrimaryFileBytes,
            ...(meta.tower ? { tower: meta.tower } : {}),
            ...(typeof meta.dim === 'number' ? { dim: meta.dim } : {}),
            ...(typeof meta.encoderId === 'number' ? { encoderId: meta.encoderId } : {}),
            ...(meta.vocabMeta ? { vocabMeta: { ...meta.vocabMeta } } : {}),
            ...(effectiveVisualVocabMeta
              ? { visualVocabMeta: { ...effectiveVisualVocabMeta } }
              : {})
          }
          expectedMountResourceIds.push(item.resourceId)
        }
      } else if (rootUnavailable) {
        logger.warn(
          LogCategory.SYSTEM,
          '[OmniService] 检测到插件根目录不可用，写入空挂载清单仅拉起域 A 基础能力'
        )
      }
    } catch (snapErr) {
      logger.warn(
        LogCategory.SYSTEM,
        '[OmniService] 读取插件挂载快照失败，使用空挂载清单拉起 Omni:',
        snapErr
      )
    }

    if (sharedDir) {
      const { recoverSharedVisualVocabTxns } = await import('../file-download-service')
      recoverSharedVisualVocabTxns(sharedDir)
    }

    try {
      await fs.promises.mkdir(runDir, { recursive: true })
      const manifestFileName = `active-mounts-${process.pid}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.json`
      const manifestAbsPath = path.join(runDir, manifestFileName)
      const tmpManifestPath = `${manifestAbsPath}.tmp`
      const manifestPayload = {
        version: 1,
        generatedAt: Date.now(),
        pid: process.pid,
        sharedDir,
        strict: true,
        mounts: mountsRecord
      }
      await fs.promises.writeFile(
        tmpManifestPath,
        JSON.stringify(manifestPayload, null, 2),
        'utf-8'
      )
      await fs.promises.rename(tmpManifestPath, manifestAbsPath)

      mountManifestPath = manifestAbsPath
      host.currentMountManifestPath = manifestAbsPath
      logger.debug(
        LogCategory.SYSTEM,
        `[OmniService] 📦 生成单轨挂载清单 (${expectedMountResourceIds.length} 项): ${expectedMountResourceIds.join(', ') || 'none'}`
      )
    } catch (manifestWriteErr) {
      logger.error(
        LogCategory.SYSTEM,
        '[OmniService] 写入单轨挂载清单失败，强制启用 strict 保护模式:',
        manifestWriteErr
      )
    }

    const expectedMountsSnapshot = {
      manifestPath: mountManifestPath,
      sharedDir: sharedDir || null,
      expectedResourceIds: [...expectedMountResourceIds],
      strict: true
    }
    host.lastExpectedMounts = expectedMountsSnapshot

    // 计算决策模型挂载态；待 Omni 进程启动并健康检查就绪后再同步单活就绪态
    const hasDecisionModelMount = expectedMountResourceIds.some(
      rid =>
        rid === 'decision-model-cpu-onnx-avx2' ||
        rid === 'decision-model-cpu-onnx-vnni' ||
        rid === 'decision-model-cpu-onnx-arm64'
    )
    const syncDecisionRuntimeReady = async (
      ready: boolean,
      ctx?: typeof host.currentLaunchCtx
    ): Promise<void> => {
      try {
        const { getDecisionRuntimeSingleton } = await import('../../ai/decision-runtime-singleton')
        if (
          ready &&
          (host.isIntentionalStopping ||
            ctx?.intentionalKill ||
            host.currentLaunchCtx?.intentionalKill)
        ) {
          return
        }
        const decisionRuntime = getDecisionRuntimeSingleton()
        let loadedManifestSummary = 'manifest=none'
        if (ready && sharedDir) {
          const decisionSubDirMap: Record<string, string> = {
            'decision-model-cpu-onnx-avx2': 'decision-onnx-avx2',
            'decision-model-cpu-onnx-vnni': 'decision-onnx-vnni',
            'decision-model-cpu-onnx-arm64': 'decision-onnx-arm64'
          }
          const mountedModelRid = expectedMountResourceIds.find(rid => rid in decisionSubDirMap)
          if (mountedModelRid) {
            const manifestFile = path.join(
              sharedDir,
              decisionSubDirMap[mountedModelRid],
              'manifest.json'
            )
            try {
              if (fs.existsSync(manifestFile)) {
                const raw = JSON.parse(await fs.promises.readFile(manifestFile, 'utf8')) as Record<
                  string,
                  unknown
                >
                const num = (v: unknown) =>
                  typeof v === 'number' && Number.isFinite(v) ? v : undefined
                const bool = (v: unknown) => (typeof v === 'boolean' ? v : undefined)
                const str = (v: unknown) =>
                  typeof v === 'string' && v.trim() ? v.trim() : undefined
                const reserved = Array.isArray(raw.reserved_tokens)
                  ? raw.reserved_tokens.filter((x): x is string => typeof x === 'string')
                  : undefined
                const normalizedManifest = {
                  maxCtxTokens: num(raw.max_ctx_tokens),
                  max_ctx_tokens: num(raw.max_ctx_tokens),
                  maxSeqLen: num(raw.max_seq_len),
                  max_seq_len: num(raw.max_seq_len),
                  maxOptionsPerChoice: num(raw.max_options_per_choice),
                  calibrationMode:
                    raw.calibration_mode === 'external' || raw.calibration_mode === 'builtin'
                      ? (raw.calibration_mode as 'external' | 'builtin')
                      : undefined,
                  noulLogitMarginAvailable: bool(raw.noul_logit_margin_available),
                  marginScale:
                    raw.margin_scale === 'raw' ||
                    raw.margin_scale === 'calibrated' ||
                    raw.margin_scale === 'none'
                      ? (raw.margin_scale as 'raw' | 'calibrated' | 'none')
                      : undefined,
                  escapeStrategy:
                    raw.escape_strategy === 'explicit_option' ||
                    raw.escape_strategy === 'builtin_unknown' ||
                    raw.escape_strategy === 'softmax_threshold'
                      ? (raw.escape_strategy as
                          | 'explicit_option'
                          | 'builtin_unknown'
                          | 'softmax_threshold')
                      : undefined,
                  reservedTokens: reserved,
                  reserved_tokens: reserved,
                  templateVersion: str(raw.template_version),
                  template_version: str(raw.template_version),
                  modelAssetHash: str(raw.model_asset_hash),
                  model_asset_hash: str(raw.model_asset_hash),
                  calibrationHash: str(raw.calibration_sha256),
                  calibration_sha256: str(raw.calibration_sha256),
                  calibrationsSha256: str(raw.calibrations_sha256),
                  calibrations_sha256: str(raw.calibrations_sha256),
                  reviewAdoptionGatePassed: bool(raw.review_adoption_gate_passed),
                  review_adoption_gate_passed: bool(raw.review_adoption_gate_passed),
                  scorerArchitecture: str(raw.scorer_architecture),
                  scorer_architecture: str(raw.scorer_architecture),
                  supportsSharedOptionEmbs: bool(raw.supports_shared_option_embs),
                  supports_shared_option_embs: bool(raw.supports_shared_option_embs)
                }
                decisionRuntime.setManifest(normalizedManifest)
                loadedManifestSummary = `arch=${normalizedManifest.scorerArchitecture ?? 'siamese'} seq=${normalizedManifest.maxSeqLen ?? 'default'} gate=${normalizedManifest.reviewAdoptionGatePassed === true} tpl=${normalizedManifest.templateVersion ?? 'default'}`
              }
            } catch (manifestErr) {
              logger.warn(
                LogCategory.SYSTEM,
                `[OmniService] 读取决策模型 manifest.json 失败 (${manifestFile})，保持 fail-closed:`,
                manifestErr
              )
              decisionRuntime.setManifest(undefined)
            }
          }
        } else if (!ready) {
          decisionRuntime.setManifest(undefined)
        }
        decisionRuntime.setReady(ready)
        logger.info(
          LogCategory.SYSTEM,
          `[OmniService] 同步决策模型运行时就绪态: ready=${ready} (${loadedManifestSummary}, mounts=${expectedMountResourceIds.filter(id => id.startsWith('decision-')).join(', ') || 'none'})`
        )
      } catch (decErr) {
        logger.warn(LogCategory.SYSTEM, '[OmniService] 同步决策模型就绪态失败:', decErr)
      }
    }

    // 提取当前激活的多模态嵌入画像档位与 MRL 维度
    // 萤核千寻（search_free）内置 engine_gemma_unified，默认画像为 gemma_unified
    const { getEditionPolicy } = await import('../../../../shared/edition')
    const defaultEmbeddingProfile: 'classic_light' | 'gemma_unified' = getEditionPolicy()
      .isSearchFree
      ? 'gemma_unified'
      : 'classic_light'
    let embeddingProfile: 'classic_light' | 'gemma_unified' = defaultEmbeddingProfile
    let mrlDimension = 512
    try {
      const { ConfigOrchestrator } = await import('../../../config/config-orchestrator')
      const configOrch = ConfigOrchestrator?.getInstance?.()
      if (configOrch) {
        embeddingProfile = getEditionPolicy().isSearchFree
          ? 'gemma_unified'
          : configOrch.getValue<'classic_light' | 'gemma_unified'>('AI_EMBEDDING_PROFILE') ||
            defaultEmbeddingProfile
        mrlDimension = configOrch.getValue<number>('EMBEDDING_MRL_DIMENSION') || 512
      }
    } catch {}

    // DirectML 原生崩溃守卫
    host.resolveDmlCrashMarker(dbPath)
    const dmlMarkerRaw = host.dmlCrashMarkerPath
      ? host.readTextFileSafe(host.dmlCrashMarkerPath)
      : null
    const shouldDisableDml = Boolean(
      host.forceCpuForNextStarts || shouldForceCpuFromMarker(dmlMarkerRaw, Date.now())
    )
    if (shouldDisableDml) {
      logger.warn(
        LogCategory.SYSTEM,
        '[OmniService] 检测到 DirectML 原生崩溃历史，本次在 bootstrap 中置位 disableDirectMl=true'
      )
    }

    // 写入唯一跨进程启动引导信封 runDir/omni-bootstrap.json 并通过 `--bootstrap <file>` 启动
    await fs.promises.mkdir(runDir, { recursive: true })
    const bootstrapPath = path.join(runDir, 'omni-bootstrap.json')
    const tmpBootstrapPath = `${bootstrapPath}.tmp`
    const resolvedVectorsDir = dbPath
      ? expectedVectorsDir || path.join(path.dirname(dbPath), 'vectors')
      : null
    const bootstrapConfig = {
      schemaVersion: 1,
      listenAddr: `127.0.0.1:${port}`,
      authTokenFile: null,
      staticResourcesRoot,
      storage: {
        dbPath: dbPath || null,
        vectorsDir: resolvedVectorsDir,
        runDir,
        userDataDir: userDataDir || null
      },
      runtime: {
        embeddingProfile,
        mrlDimension,
        disableDirectMl: shouldDisableDml,
        watchStdin: true,
        devMode: isDevMode,
        eagerTtsWarmup: false
      },
      pluginMountsFile: mountManifestPath
    }
    await fs.promises.writeFile(tmpBootstrapPath, JSON.stringify(bootstrapConfig, null, 2), 'utf-8')
    await fs.promises.rename(tmpBootstrapPath, bootstrapPath)
    const spawnArgs = proHandshakeEnabled
      ? ['serve', '--bootstrap', bootstrapPath, '--pro-handshake-stdio']
      : ['serve', '--bootstrap', bootstrapPath]
    logger.debug(
      LogCategory.SYSTEM,
      `[OmniService] ✉️ 已原子写入引导配置并启用单接缝启动 (--bootstrap): ${bootstrapPath} (staticResourcesRoot=${staticResourcesRoot})`
    )

    // 托管 spawn 前预留严格递增代际号并冻结独立 LaunchContext（启动期崩溃仍精准归因当前代）
    const launchGeneration = ++host.currentGeneration
    const spawnedWithDml = !shouldDisableDml

    // J-06 / B5：spawn 前必须等待 reaperDone 门闸落地，并复检退出态
    const { gate, isStartupGatesInitialized } = await import('../../../main/startup-gates')
    if (!isTestEnvironment() || isStartupGatesInitialized()) {
      await gate('reaperDone')
    }
    const { processReaper: omniReaperCheck } = await import('../../../main/process-reaper')
    if (omniReaperCheck.isQuittingState() || (host as any).isStopping) {
      host.lastMountValidationError = '应用正在退出或停止，取消拉起引擎'
      logger.info(LogCategory.SYSTEM, '[OmniService] 进程正在退出，取消拉起 firefly-omni')
      return false
    }
    // 部署锁门闸：omni:deploy:watch 增量编译期独占 target/debug/firefly-omni.exe，
    // 此窗口 spawn 引擎会与 cargo 链接覆盖 exe 产生 EBUSY (os error 5) 竞争。锁存在则取消本轮拉起。
    // start() 的调度方（自愈重启/契约重试）会周期重入，锁释放后自然恢复拉起。
    if (isOmniDeployLockPresent(exePath)) {
      host.lastMountValidationError = '检测到引擎部署锁（编译部署中），暂缓拉起'
      logger.warn(
        LogCategory.SYSTEM,
        '[OmniService] 检测到 Omni 部署锁 (编译部署中)，取消本轮 firefly-omni 拉起'
      )
      return false
    }

    // 生产只读基线自检门禁（Spec v1.4 §3.2 #3）：基线缺 VC++ / 关键伴生时在 spawn 前 Fail-Closed 置 DEGRADED_BASELINE，不震荡
    if (!isLocalDevRuntime() && !isTestEnvironment()) {
      try {
        const { engineHotUpdateService, verifyBaselineCompanions } =
          await import('../engine-hot-update-service')
        const hotOverride = engineHotUpdateService.getActiveExecutableOverride('firefly-omni')
        const isUsingBaseline =
          !hotOverride ||
          path.resolve(hotOverride).toLowerCase() !== path.resolve(exePath).toLowerCase()
        if (isUsingBaseline) {
          const check = await verifyBaselineCompanions('firefly-omni', exePath)
          if (!check.ok) {
            const detail = check.errors.join('; ')
            engineHotUpdateService.markBaselineDegraded('firefly-omni', detail)
            host.lastMountValidationError = `随包引擎运行环境损坏，请修复或重新安装应用 (${detail})`
            return false
          }
        }
      } catch (err) {
        logger.warn(
          LogCategory.SYSTEM,
          '[OmniService] 生产基线伴生自检异常（放行启动流程，由下游兜底）:',
          err
        )
      }
    }

    // 判断本次 exePath 是否来自热更新激活槽位（用于 Pro 永久握手失配时自动回滚至随包基线）
    let isUsingHotSlot = false
    try {
      const { engineHotUpdateService } = await import('../engine-hot-update-service')
      const hotOverride = engineHotUpdateService.getActiveExecutableOverride('firefly-omni')
      isUsingHotSlot = Boolean(
        hotOverride &&
        path.resolve(hotOverride).toLowerCase() === path.resolve(exePath).toLowerCase()
      )
    } catch {}

    let child!: ChildProcess
    const treeResult = processTreeManager.createProcessTreeWithFailChain({
      targetId: 'firefly-omni',
      generation: launchGeneration,
      spawnSuspendedProcess: () => {
        child = spawn(exePath, spawnArgs, {
          cwd: binDir,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true
        })
        return { pid: child.pid ?? 0 }
      }
    })
    if ('error' in treeResult) {
      logger.warn(
        LogCategory.SYSTEM,
        `[OmniService] ProcessTreeManager 进程树登记失败 (gen=${launchGeneration})`
      )
    }
    spawned = true
    host.lastSpawnedExePath = exePath
    const launchCtx = host.createLaunchContext(launchGeneration, child, spawnedWithDml)
    ;(launchCtx as any).proHandshakeCompleted = !proHandshakeEnabled
    ;(launchCtx as any).hostTerminationReason = null as ProHandshakeFailureReason | null
    host.currentLaunchCtx = launchCtx

    // 立即记录当前拉起的二进制签名与拉起时间戳（启动 15s 冷静期保护，防启动中途被 checkBinaryUpdated 误杀）
    host.lastSpawnedAt = Date.now()
    host.spawnedBinarySignature = host.binarySignature(exePath)
    host.pendingUpdateSignature = null
    host.pendingUpdateSince = 0

    // 登记进全局精准进程回收器
    try {
      const { processReaper } = require('../../../main/process-reaper')
      processReaper.registerChild(child.pid, 'firefly-omni')
    } catch {}

    const isCzkawkaDump = (str: string): boolean => {
      return (
        str.includes('DEBUG PRINT COMMON') ||
        str.includes('DEBUG PRINT MESSAGES') ||
        str.includes('Included paths(before optimization)') ||
        str.includes('Included files(optimized)') ||
        str.includes('Directories { included_directories')
      )
    }

    // 剥离子进程输出中的 ANSI 转义序列（CSI，如 \x1b[2m26:42\x1b[0m \x1b[32m INFO\x1b[0m）。
    // 引擎在强开 ANSI 或原生库（onnxruntime / sherpa C-API）直接着色输出时，这些控制
    // 字符会随日志透传到渲染进程控制台与 app.log，表现为时间戳/级别前缀乱码。
    const stripAnsi = (buf: Buffer): string =>
      buf.toString().replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')

    // 受管子进程 stdout `<1ms` FIREFLY_READY 快路径信号 Promise
    let resolveReadyFrame: ((frame: FireflyReadyFrame) => void) | null = null
    let readyFrameReceived = false
    const readyFramePromise = new Promise<FireflyReadyFrame>(resolve => {
      resolveReadyFrame = resolve
    })
    let proSessionToken: string | null = null

    const handshakeDriver: ProHandshakeDriver | null = proHandshakeEnabled
      ? createProHandshakeDriver({
          stdin: child.stdin,
          onBeforeTerminate: reason => {
            ;(launchCtx as any).hostTerminationReason = reason
            launchCtx.intentionalKill = true
          }
        })
      : null

    // 宿主 child.stdout 唯一 data 监听所有者：按行切分，协议帧绝不入 logger.debug（Spec §3.3.4 / §6 设计点 4）
    attachSingleOwnerStdoutRouter({
      stdout: child.stdout,
      handshakeDriver,
      onReadyFrame: readyFrame => {
        if (host.process === child && !host.isIntentionalStopping) {
          host.actualPort = readyFrame.port
          host.baseUrl = `http://127.0.0.1:${readyFrame.port}`
          host.expectedIdentity = {
            pid: readyFrame.pid,
            instanceId: readyFrame.instanceId,
            port: readyFrame.port
          }
          host.publishSessionSnapshot?.(
            launchGeneration,
            host.baseUrl,
            proHandshakeEnabled ? proSessionToken : null
          )
          logger.info(
            LogCategory.SYSTEM,
            `[OmniService] ⚡ 捕获 stdout FIREFLY_READY 快路径 (port=${readyFrame.port}, pid=${readyFrame.pid}, instanceId=${readyFrame.instanceId})`
          )
          host.kickEventStreamReconnect({
            expectedTarget: {
              baseUrl: host.baseUrl,
              pid: readyFrame.pid,
              instanceId: readyFrame.instanceId
            },
            resetFailures: true
          })
          if (!readyFrameReceived) {
            readyFrameReceived = true
            resolveReadyFrame?.(readyFrame)
          }
        }
      },
      onLogLine: cleanLine => {
        if (cleanLine && !isCzkawkaDump(cleanLine)) {
          logger.debug(LogCategory.SYSTEM, `[Omni] ${cleanLine}`)
        }
      }
    })

    child.stderr?.on('data', data => {
      const rawText = stripAnsi(data)
      host.appendLaunchStderr(launchCtx, rawText)
      const str = rawText.trim()
      if (str && !isCzkawkaDump(str)) {
        logger.warn(LogCategory.SYSTEM, `[Omni:err] ${str}`)
        if (str.includes('KeyEpochMismatch')) {
          logger.error(
            LogCategory.SYSTEM,
            `[OmniService] ❌ 检测到组件密钥代次不匹配 (KeyEpochMismatch): ${str}`
          )
          host.handleKeyEpochMismatch(str)
        }
      }
    })

    child.on('error', err => {
      releaseCapturedLock()
      try {
        const { handleExecutableSecurityBlock } = require('../antivirus-guard')
        if (handleExecutableSecurityBlock(exePath, err)) {
          return
        }
      } catch {}
      logger.error(LogCategory.SYSTEM, '[OmniService] 子进程启动失败:', err)
    })

    child.on('exit', (code, signal) => {
      handshakeDriver?.notifyProcessExit(code, signal)
      host.clearSessionSnapshotIfGeneration?.(launchCtx.generation)
      const wasIntentional = launchCtx.intentionalKill || host.isIntentionalStopping
      if (wasIntentional) {
        logger.debug(
          LogCategory.SYSTEM,
          `[OmniService] 受控终止子进程退出 (gen=${launchCtx.generation}, pid=${launchCtx.pid}, code=${code}, signal=${signal})`
        )
      } else {
        logger.warn(
          LogCategory.SYSTEM,
          `[OmniService] 子进程退出 (gen=${launchCtx.generation}, pid=${launchCtx.pid}, code=${code}, signal=${signal})`
        )
      }
      try {
        const { processReaper } = require('../../../main/process-reaper')
        processReaper.unregisterChild(child.pid)
      } catch {}
      if (child.pid) {
        const currentIdent = processTreeManager.currentIdentity('firefly-omni')
        if (currentIdent && currentIdent.pid === child.pid) {
          processTreeManager.notifyProcessTreeExit(currentIdent)
          processTreeManager.clearIdentity('firefly-omni')
        }
      }
    })

    // 统一延后到 child.on('close')（stderr 管道彻底排空后）做最终四分类崩溃归因与生命周期回调
    child.on('close', async (code, signal) => {
      const handshakeIncomplete = !(launchCtx as any).proHandshakeCompleted
      if (handshakeIncomplete) {
        // 握手尚未完成前退出的子进程：严禁进 classifyOmniCrash / ort-dml-crash-guard 与 scheduleRestart()，
        // 统一交由 doStart 两阶段状态机独占处理热更回滚、熔断锁或有界瞬时重试（Spec §2.3）
        logger.warn(
          LogCategory.SYSTEM,
          `[OmniService] 子进程在 Pro 握手完成前退出 (gen=${launchCtx.generation}, code=${code}, signal=${signal}, reason=${String((launchCtx as any).hostTerminationReason || 'none')})，跳过崩溃归因与自动重启`
        )
        launchCtx.closed = true
        launchCtx.resolveClose()
        host.unlinkManifestSafe(expectedMountsSnapshot.manifestPath)
        if (
          expectedMountsSnapshot.manifestPath &&
          host.currentMountManifestPath === expectedMountsSnapshot.manifestPath
        ) {
          host.currentMountManifestPath = null
        }
        if (launchCtx.generation === host.currentGeneration && host.process === child) {
          releaseCapturedLock()
          host.process = null
          host.expectedIdentity = null
          host.cachedVersion = null
          host.connectedTarget = null
          host.lastVerifiedAtMs = 0
          if (host.currentLaunchCtx === launchCtx) {
            host.currentLaunchCtx = null
          }
          host.clearSessionSnapshotIfGeneration?.(launchCtx.generation)
        }
        return
      }

      const stderrTail = host.getLaunchStderrTail(launchCtx)
      const category = classifyOmniCrash({
        managedChild: true,
        dmlEnabled: launchCtx.spawnedWithDml,
        wasIntentionalKill: launchCtx.intentionalKill || host.isIntentionalStopping,
        exitCode: code,
        signal,
        stderrTail
      })

      if (category === 'dml_native_crash') {
        host.persistDmlCrash(host.dmlCrashMarkerPath, typeof code === 'number' ? code : 0)
        logger.warn(
          LogCategory.SYSTEM,
          `[OmniService] 检测到 DirectML 原生崩溃 (gen=${launchCtx.generation}, code=${typeof code === 'number' ? `0x${(code >>> 0).toString(16)}` : code}, signal=${signal})，已按滑动窗口写入保护标记`
        )
      } else if (category === 'rust_oom') {
        logger.error(
          LogCategory.SYSTEM,
          `[OmniService] ❌ 检测到 Omni 内存耗尽崩溃 (rust_oom, gen=${launchCtx.generation}, code=${code})，绝不误封 DirectML 硬件加速`
        )
      } else if (category === 'intentional_kill') {
        logger.debug(
          LogCategory.SYSTEM,
          `[OmniService] 受控终止子进程已关闭 (gen=${launchCtx.generation}, code=${code}, signal=${signal})`
        )
      } else {
        logger.warn(
          LogCategory.SYSTEM,
          `[OmniService] 子进程关闭 (category=${category}, gen=${launchCtx.generation}, dml=${launchCtx.spawnedWithDml}, code=${code}, signal=${signal})，不写入 DirectML 封禁标记`
        )
      }

      launchCtx.closed = true
      launchCtx.resolveClose()

      host.unlinkManifestSafe(expectedMountsSnapshot.manifestPath)
      if (
        expectedMountsSnapshot.manifestPath &&
        host.currentMountManifestPath === expectedMountsSnapshot.manifestPath
      ) {
        host.currentMountManifestPath = null
      }

      // 单调代际归属守卫：过期代延迟 close 仅落归因日志，绝不污染新实例、绝不发回调、绝不释放新锁
      const isCurrentGen = launchCtx.generation === host.currentGeneration && host.process === child
      if (!isCurrentGen) {
        return
      }

      releaseCapturedLock()

      host.process = null
      host.expectedIdentity = null
      host.cachedVersion = null
      host.connectedTarget = null
      host.lastVerifiedAtMs = 0
      host.unhealthySince = null
      host.lastFailureAt = null
      if (host.currentLaunchCtx === launchCtx) {
        host.currentLaunchCtx = null
      }

      const nextGen = ++host.currentGeneration
      host.emitLifecycleInactive(nextGen)

      // 主动推送"未运行"状态至渲染进程（基础AI引擎 Footer 展示）
      host.pushStatus().catch(() => {})
      if (
        host.isIntentionalStopping ||
        launchCtx.intentionalKill ||
        (proHandshakeEnabled && code === 0)
      ) {
        // watch_stdin EOF 优雅停机（code === 0）或受控终止不自动重启
        return
      }
      // 崩溃后外部采纳门禁：Pro 下默认阻断外部实例采纳（Spec §2.3 双处外部采纳阻断）
      if (!shouldSkipExternalAdoptionInPro()) {
        // 子进程异常退出后，仅当同源验证通过才允许外部服务接管，并完整采纳新实例身份与重建 SSE
        const verifiedExternal = await host.verifyOmniInstance(
          host.actualPort,
          undefined,
          verifyOpts
        )
        if (
          host.currentGeneration !== nextGen ||
          host.isIntentionalStopping ||
          host.process !== null ||
          host.isStarting
        ) {
          return
        }
        if (verifiedExternal.ok) {
          const adoptedPid =
            typeof verifiedExternal.data?.pid === 'number' ? verifiedExternal.data.pid : undefined
          const adoptedInstanceId = host.resolveAdoptedInstanceId(
            verifiedExternal.data,
            verifiedExternal.headerInstanceId,
            host.actualPort
          )
          const version =
            typeof verifiedExternal.data?.version === 'string' && verifiedExternal.data.version
              ? verifiedExternal.data.version
              : null
          host.applyAdoptedInstanceIdentity({
            port: host.actualPort,
            pid: adoptedPid,
            instanceId: adoptedInstanceId,
            version
          })
          logger.debug(
            LogCategory.SYSTEM,
            `[OmniService] ${host.actualPort} 端口已有同源外部服务接管，已完成身份采纳与 SSE 重建`
          )
          host.restartAttempts = 0
          host.syncConfigFromDesktop().catch(() => {})
          host.kickEventStreamReconnect({
            expectedTarget: {
              baseUrl: host.baseUrl,
              pid: adoptedPid,
              instanceId: adoptedInstanceId
            },
            resetFailures: true
          })
          const externalGen = ++host.currentGeneration
          host.emitInstanceChanged(externalGen)
          if (verifiedExternal.data?.visualVocab) {
            host.handleStartupVisualVocabStatus({ statusData: verifiedExternal.data })
          }
          host.notifyReady()
          host.pushStatus().catch(() => {})
          return
        }
      }
      host.scheduleRestart()
    })

    host.process = child

    // 两阶段解耦：Pro 握手必须在 80s 健康探活轮询前同步 await 完成（Spec §2.3）
    if (proHandshakeEnabled && handshakeDriver) {
      try {
        const hsResult = await handshakeDriver.waitForCompletion()
        proSessionToken = hsResult.sessionToken
        ;(launchCtx as any).proHandshakeCompleted = true
        host.publishSessionSnapshot?.(launchGeneration, host.baseUrl, proSessionToken)
        logger.info(
          LogCategory.SYSTEM,
          `[OmniService] ✅ Pro 匿名管道 AEAD 握手完成 (gen=${launchGeneration}, keyEpoch=${hsResult.keyEpoch})`
        )
      } catch (hsErr) {
        const wasIntentionalStop =
          launchCtx.intentionalKill ||
          host.isIntentionalStopping ||
          host.restartPhase === 'stopping'
        if (wasIntentionalStop) {
          handshakeDriver.dispose()
          releaseCapturedLock()
          logger.debug(
            LogCategory.SYSTEM,
            `[OmniService] Pro 握手阶段因受控停机/重启中止 (gen=${launchCtx.generation})`
          )
          await syncDecisionRuntimeReady(false)
          return false
        }
        const decision = classifyProHandshakeFailure({
          error: hsErr,
          isUsingHotSlot,
          alreadyRolledBackFromHotSlot: internalState.rolledBackFromHotSlot,
          transientRetryCount: internalState.transientRetries
        })
        ;(launchCtx as any).hostTerminationReason = decision.reason
        if (child.exitCode === null && child.signalCode === null) {
          launchCtx.intentionalKill = true
          host.forceKillProcessTree(child, `pro_handshake_${decision.reason}`)
        }
        handshakeDriver.dispose()
        await host.awaitLaunchContextClose(launchCtx, 3000)
        releaseCapturedLock()

        if (decision.action === 'rollback_hot_slot') {
          logger.error(
            LogCategory.SYSTEM,
            `[OmniService] ❌ 热更新槽位 Pro 握手永久失配 (${decision.reason})，自动回滚随包基线并重试 1 次: ${decision.message}`
          )
          try {
            const { engineHotUpdateService } = await import('../engine-hot-update-service')
            const clearFn = (engineHotUpdateService as any).clearActiveExecutableOverride
            if (typeof clearFn === 'function') {
              clearFn.call(engineHotUpdateService, 'firefly-omni')
            } else {
              ;(engineHotUpdateService as any).activeExecutableOverrides?.delete?.('firefly-omni')
            }
          } catch {}
          host.invalidateExecutableProbeCache()
          host.isStarting = false
          return omniLauncherDoStart(host, {
            transientRetries: internalState.transientRetries,
            rolledBackFromHotSlot: true
          })
        }

        if (decision.action === 'retry_transient') {
          logger.warn(
            LogCategory.SYSTEM,
            `[OmniService] Pro 握手瞬时失败 (${decision.reason}, retry=${internalState.transientRetries + 1}/2)，释放锁后重新 spawn: ${decision.message}`
          )
          host.isStarting = false
          return omniLauncherDoStart(host, {
            transientRetries: internalState.transientRetries + 1,
            rolledBackFromHotSlot: internalState.rolledBackFromHotSlot
          })
        }

        host.fatalProBindingError = `Pro 握手绑定永久失配 (${decision.reason}): ${decision.message}`
        host.lastMountValidationError = host.fatalProBindingError
        logger.error(LogCategory.SYSTEM, `[OmniService] ⛔ ${host.fatalProBindingError}`)
        await syncDecisionRuntimeReady(false)
        host.pushStatus().catch(() => {})
        return false
      } finally {
        handshakeDriver.dispose()
      }
    }

    // 等待服务就绪（优先由 stdout FIREFLY_READY 快路径 <1ms 唤醒，兜底最多 400 次 * 200ms = 80s 兼容旧二进制）
    for (let i = 0; i < 400; i++) {
      // 关键防御：若子进程在探活期间提前退出或被终止，立即中止等待，拒绝僵尸死等 80s 阻塞系统
      if (
        child.exitCode !== null ||
        child.killed ||
        host.process !== child ||
        host.isIntentionalStopping ||
        launchCtx.intentionalKill
      ) {
        const wasIntentional =
          launchCtx.intentionalKill ||
          host.isIntentionalStopping ||
          host.restartPhase === 'stopping'
        if (wasIntentional) {
          logger.debug(
            LogCategory.SYSTEM,
            `[OmniService] firefly-omni 子进程在就绪前因受控停机/重启中止 (gen=${launchCtx.generation}, exitCode=${child.exitCode}, killed=${child.killed}, intentionalKill=${launchCtx.intentionalKill}, stopping=${host.isIntentionalStopping})`
          )
          await syncDecisionRuntimeReady(false)
          return false
        }
        const stderrSnippet = host.getLaunchStderrTail(launchCtx).trim().slice(-300)
        host.lastMountValidationError = `firefly-omni 子进程在就绪前退出或中止 (exitCode=${child.exitCode}, killed=${child.killed}, stopping=${host.isIntentionalStopping})${stderrSnippet ? `: ${stderrSnippet}` : ''}`
        logger.warn(LogCategory.SYSTEM, `[OmniService] ${host.lastMountValidationError}`)
        await syncDecisionRuntimeReady(false)
        return false
      }

      if (!readyFrameReceived) {
        await Promise.race([readyFramePromise, new Promise(r => setTimeout(r, 200))])
      } else if (i > 0) {
        await new Promise(r => setTimeout(r, 200))
      }
      if (await host.checkHealth()) {
        const verifyRes = await host.verifyMountManifestStatus(expectedMountsSnapshot)
        if (!verifyRes.ok) {
          host.lastMountValidationError = verifyRes.error || '挂载清单双向核验未通过'
          // Ticket 06 启动链三态非阻断约束：visualVocab / mount 状态为 stale / missing / corrupt
          // 或瞬时探测异常时，记录降级警告并放行纯文本服务激活，严禁调用 stop() 误杀引擎进程。
          logger.warn(
            LogCategory.SYSTEM,
            `[OmniService] 挂载清单/词表核验处于降级态（非阻断，放行纯文本服务继续运行）: ${host.lastMountValidationError}`
          )
        } else {
          host.handleStartupVisualVocabStatus(verifyRes)
        }
        const statusData = verifyRes.statusData
        const resolvedId = host.resolveAdoptedInstanceId(
          statusData,
          undefined,
          host.actualPort,
          host.expectedIdentity?.instanceId
        )
        host.expectedIdentity = {
          pid: typeof statusData?.pid === 'number' ? statusData.pid : child.pid,
          instanceId: resolvedId,
          port: host.actualPort
        }
        if (typeof statusData?.version === 'string' && statusData.version) {
          host.cachedVersion = statusData.version
        }
        host.connectedTarget = {
          baseUrl: host.baseUrl,
          pid: host.expectedIdentity.pid,
          instanceId: resolvedId
        }
        host.lastVerifiedAtMs = Date.now()
        host.unhealthySince = null
        host.lastFailureAt = null

        logger.info(
          LogCategory.SYSTEM,
          `[OmniService] firefly-omni 服务就绪并在 ${host.baseUrl} 正常监听 (gen=${launchGeneration})`
        )
        // 去静态假就绪（Spec §2.2-4）：优先按 Omni 状态回报的 decisionLoadState 驱动就绪态；
        // Pro 下未就绪时不静态假置 ready=true，等待后续 SSE OmniStatusEvent 终态广播驱动
        const reportedDecisionState =
          statusData?.decisionLoadState ?? statusData?.decision_load_state
        if (isValidDecisionLoadState(reportedDecisionState)) {
          if (reportedDecisionState === 'ready') {
            await syncDecisionRuntimeReady(true, launchCtx)
          } else {
            await syncDecisionRuntimeReady(false, launchCtx)
          }
          host.applyDecisionLoadState?.(reportedDecisionState)
        } else if (!proHandshakeEnabled) {
          await syncDecisionRuntimeReady(hasDecisionModelMount, launchCtx)
        }
        host.restartAttempts = 0
        // 探活就绪后，记录二进制签名，并开启开发态热更新监听
        host.spawnedBinarySignature = host.binarySignature(exePath)
        host.lastSpawnedAt = Date.now()
        host.pendingUpdateSignature = null
        host.pendingUpdateSince = 0
        host.startDevBinaryWatch()
        // 探活就绪后，立即同步一次当前配置（ENABLE_IMAGE_OCR, OCR_MODEL_SIZE 等），并在预热期间补一次终态核验
        host
          .syncConfigFromDesktop()
          .then(() => {
            if (
              host.visualVocabWarmingPending &&
              typeof host.refreshVisualVocabAfterWarmup === 'function'
            ) {
              void host.refreshVisualVocabAfterWarmup()
            }
          })
          .catch(() => {})
        // 确保单循环 SSE 状态流已建立，实时推送状态至渲染进程
        host.ensureEventStream()
        host.emitInstanceChanged(launchGeneration)
        host.notifyReady()
        return true
      }
    }

    host.lastMountValidationError = 'firefly-omni 启动探活超时 (80s)'
    logger.error(
      LogCategory.SYSTEM,
      `[OmniService] firefly-omni 启动探活超时 (80s)，终止当前未就绪子进程`
    )
    await syncDecisionRuntimeReady(false)
    await host.stop({ internal: true })
    // 启动失败（探活超时），推送"未运行"状态
    host.pushStatus().catch(() => {})
    return false
  } catch (err) {
    host.lastMountValidationError = `firefly-omni 启动异常: ${err instanceof Error ? err.message : String(err)}`
    logger.error(LogCategory.SYSTEM, '[OmniService] 启动服务发生异常:', err)
    try {
      const { getDecisionRuntimeSingleton } = await import('../../ai/decision-runtime-singleton')
      getDecisionRuntimeSingleton().setReady(false)
    } catch (decErr) {
      logger.warn(LogCategory.SYSTEM, '[OmniService] 重置决策模型就绪态失败:', decErr)
    }
    return false
  } finally {
    if (!spawned) {
      releaseCapturedLock()
    }
    host.isStarting = false
  }
}
