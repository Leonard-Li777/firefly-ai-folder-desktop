/**
 * Engine Bridge Service - 桌面端与 Tier 2 上层 AI 引擎的桥接服务
 * （class 主体按职责职责块原样搬移；types/constants 已抽至同目录子文件）
 */
import { ChildProcess, spawn } from 'node:child_process'
import * as path from 'node:path'
import {
  logger,
  LogCategory,
  isTestEnvironment,
  getFfmpegPathAsync,
  getFfprobePathAsync
} from '@firefly/shared'
import { t } from '@app/languages'
import { isEngineMissingCooldownActive, isModelCooldownActive } from '../service-start-policy'
import {
  createAbortError,
  DEFAULT_ENSURE_MODE_TIMEOUT_MS,
  matchesEngineTargetMode,
  SHARED_STARTUP_HARD_TIMEOUT_MS,
  waitForEngineStatusReactive,
  type EngineTargetMode,
  type EnsureReadyOptions,
  type EnsureReadyResult
} from '../engine-readiness-barrier'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import { getEditionPolicy } from '../../../../shared/edition'
import {
  engineHotUpdateService,
  verifyBaselineCompanions
} from '../../system/engine-hot-update-service'
import { resourceArbiter } from '../../resource-arbiter'
import {
  TIER2_ENGINE_PORT,
  ENGINE_STATUS_PATH,
  ENGINE_OPEN_UI_PATH,
  ENGINE_SHUTDOWN_PATH,
  ENGINE_MODELS_PATH,
  ENGINE_SERVICE_START_PATH,
  ENGINE_SERVICE_STOP_PATH,
  ENGINE_SWITCH_PATH,
  ENGINE_THINKING_PATH,
  ENGINE_TOKEN_ENV_KEY,
  EXTERNAL_HOST_OFFLINE_POLL_TIMEOUT_MS,
  EXTERNAL_HOST_OFFLINE_POLL_INTERVAL_MS,
  STATUS_TIMEOUT_MS,
  OPEN_UI_TIMEOUT_MS,
  SHUTDOWN_TIMEOUT_MS,
  SERVICE_ACTION_TIMEOUT_MS,
  READY_WAIT_LIMIT_MS,
  STDOUT_BUFFER_MAX_BYTES,
  FIREFLY_READY_PREFIX
} from './constants'

import { EngineBridgeStreamMixin } from './engine-bridge-stream'

/**
 * 解析桌面端内置 FFmpeg / FFprobe 所在目录并按系统 PATH 分隔符去重拼接，
 * 供 Tier 2 引擎通过 `FIREFLY_FFMPEG_DIR` 注入受托管 WeMM 子进程的 `PATH` 首位。
 */
export async function resolveWeMMFfmpegDirEnv(
  overrideEnv?: string | null,
  resolvers?: {
    getFfmpeg?: () => Promise<string | null>
    getFfprobe?: () => Promise<string | null>
  }
): Promise<string | null> {
  const explicit = overrideEnv?.trim()
  if (explicit) {
    const validOverrideDirs: string[] = []
    const seenOverride = new Set<string>()
    for (const rawEntry of explicit.split(path.delimiter)) {
      const entry = rawEntry.trim()
      if (!entry || !path.isAbsolute(entry)) continue
      const key = process.platform === 'win32' ? entry.toLowerCase() : entry
      if (!seenOverride.has(key)) {
        seenOverride.add(key)
        validOverrideDirs.push(entry)
      }
    }
    if (validOverrideDirs.length > 0) {
      return validOverrideDirs.join(path.delimiter)
    }
  }
  const getFfmpeg =
    resolvers?.getFfmpeg ??
    (() =>
      typeof getFfmpegPathAsync === 'function'
        ? getFfmpegPathAsync().catch(() => null)
        : Promise.resolve(null))
  const getFfprobe =
    resolvers?.getFfprobe ??
    (() =>
      typeof getFfprobePathAsync === 'function'
        ? getFfprobePathAsync().catch(() => null)
        : Promise.resolve(null))
  const [ffmpegPath, ffprobePath] = await Promise.all([getFfmpeg(), getFfprobe()])
  const dirs: string[] = []
  const seen = new Set<string>()
  for (const binPath of [ffmpegPath, ffprobePath]) {
    const trimmed = binPath?.trim()
    if (!trimmed || !path.isAbsolute(trimmed)) continue
    const dir = path.dirname(trimmed)
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir
    if (!seen.has(key)) {
      seen.add(key)
      dirs.push(dir)
    }
  }
  return dirs.length > 0 ? dirs.join(path.delimiter) : null
}

/**
 * 缺模型统一大白话提示（严格静态 `t('...')` 字面量，覆盖「未下载」与「所选路径缺失」双场景）
 */
export function getNoModelHint(mode?: 'language' | 'embedding' | string | null): string {
  const safeMode = mode === 'embedding' ? 'embedding' : 'language'
  if (safeMode === 'embedding') {
    return t('未找到可用的嵌入模型文件，请在模型管理中检查或下载')
  }
  return t('未找到可用的语言模型文件，请在模型管理中检查或下载')
}

/**
 * EngineBridge 错误出口按类消毒：彻底杜绝裸 `[I18N:...]` 令牌冒泡到上层对话或 UI，
 * 且严禁将 500/OOM 等真实故障误报为缺模型提示。
 */
export function sanitizeEngineError(
  rawError: string | undefined | null,
  code?: string | null,
  mode?: 'language' | 'embedding' | string | null
): string {
  if (code === 'no_model_installed') {
    return getNoModelHint(mode)
  }
  if (code === 'no_engine_installed') {
    return t('未检测到可用的本地 AI 引擎，请在模型管理中安装')
  }
  const trimmed = typeof rawError === 'string' ? rawError.trim() : ''
  if (!trimmed) {
    return t('本地 AI 引擎启动失败，请稍后重试或查看日志')
  }
  if (trimmed.includes('[I18N:')) {
    if (trimmed.includes('[I18N:GUARD_RUNTIME_EXIT')) {
      return t('本地 AI 引擎运行中意外中断，正在尝试自动恢复，请稍后重试')
    }
    if (trimmed.includes('[I18N:GUARD_VRAM_OOM') || trimmed.includes('[I18N:GUARD_VULKAN_OOM')) {
      return t('显存不足，本地 AI 引擎正在尝试降级恢复')
    }
    if (trimmed.includes('[I18N:GUARD_NVIDIA_DRIVER_LOW')) {
      return t('显卡驱动版本过低，建议更新驱动后重试')
    }
    if (trimmed.includes('[I18N:GUARD_MISSING_DLL')) {
      return t('本地 AI 引擎缺少必要运行组件，请重新安装或修复引擎')
    }
    if (trimmed.includes('[I18N:GUARD_ILLEGAL_INSTRUCTION')) {
      return t('当前处理器不支持所选引擎版本，系统将尝试切换兼容引擎')
    }
    return t('本地 AI 引擎启动失败，请稍后重试或查看日志')
  }
  return trimmed
}

export abstract class EngineBridgeLifecycleMixin extends EngineBridgeStreamMixin {
  /** 严格单调递增的子进程纪元计数器（永不复用），隔离跨代际停机意图与崩溃自愈 */
  protected spawnEpoch = 0
  /** 被明确下达主动停机意图的具体进程纪元 */
  protected intentStopEpoch = 0
  /** 最近一次主动停机意图写入时间戳（ms，配合 60s 上限兜底） */
  protected intentStopAt = 0
  /** 在途的外部无令牌宿主接管单飞 Promise（并发调用复用同一个在途接管流程） */
  protected ensureManagedTokenHostPromise: Promise<{
    ok: boolean
    code?: 'busy_processing' | 'takeover_timeout' | 'start_failed' | 'unmanaged_skipped'
    error?: string
  }> | null = null

  protected abstract markIntentionalStop(epoch?: number): void
  protected abstract scheduleCrashHeal(
    deploying: boolean,
    exitCode: number | null,
    exitEpoch?: number
  ): Promise<void>

  /**
   * 确保引擎在线：在线则直接复用；离线则尝试静默拉起（受熔断器保护）
   * @param options.force 显式启动（用户点击）时跳过熔断冷却，避免「点了没反应」
   */
  public async ensureRunning(options?: {
    force?: boolean
    mode?: 'language' | 'embedding'
  }): Promise<boolean> {
    if (!getEditionPolicy().hasCapability('generative_llm')) {
      logger.debug(
        LogCategory.SYSTEM,
        '[EngineBridge] 萤核千寻（search_free）禁用生成式 AI 引擎，跳过 ensureRunning'
      )
      return false
    }
    if (options?.force) {
      // 显式启动视为用户意图，复位熔断器重新放行
      this.circuitBreaker.reset()
      // 同时清零隐式启动节流窗口：否则隐式启动失败后 30s 内用户点「启动」会被节流挡住，
      // 且因返回 true 而表现为「点了没反应」
      this.lastImplicitStartAt = 0
      if (this.startPromise) {
        if (!this.stopPromise && !this.stopController.signal.aborted) {
          return this.startPromise
        }
        // stop() 正在中止旧的在途启动：不提前替换 stopController 以免剥夺旧 doStart() 的中止信号，
        // 等待旧启动自然收尾后再走下方重新拉起
        await this.startPromise.catch(() => false)
      }
      // 若此前因已完成的 stop() 中止了 stopController，显式启动时重建以便后续复用分支可唤醒 SSE 流
      if (!this.stopPromise && this.stopController.signal.aborted) {
        this.stopController = new AbortController()
      }
    } else {
      // 若当前已有健康的在途引擎拉起流程，优先合流等待，避免在冷启动窗口内被熔断器误拦截（host_start_failed）
      const inFlight =
        !this.stopPromise && !this.stopController.signal.aborted ? this.startPromise : null
      if (inFlight) {
        if (!(await this.shouldEngineRun())) {
          logger.debug(
            LogCategory.SYSTEM,
            '[EngineBridge] 当前高级AI引擎已禁用或处于云端模式，跳过拉起'
          )
          return false
        }
        return inFlight
      }
      if (this.circuitBreaker.getState() === 'open') {
        logger.warn(
          LogCategory.SYSTEM,
          '[EngineBridge] Tier 2 引擎处于熔断冷却期，跳过静默拉起（分析将降级到 Tier 1）'
        )
        return false
      }
      if (!(await this.shouldEngineRun())) {
        logger.debug(
          LogCategory.SYSTEM,
          '[EngineBridge] 当前高级AI引擎已禁用或处于云端模式，跳过拉起'
        )
        return false
      }
    }

    // 先探活复用（熔断器允许时）：冷启动前的复用探活走裸探活，避免把「尚未启动」计入熔断失败
    if (this.circuitBreaker.canExecute()) {
      const status = await this.healthCheck({ recordFailure: false })
      if (status) {
        if (this.isDevMode()) {
          this.startDevBinaryWatch()
        }
        // 复用已运行引擎时，若 SSE 事件流处于 Dormant 静默态则同步唤醒，保持后续状态实时推送
        this.ensureEventStream()
        // 「HTTP 可响应」≠「推理服务可用」：必须按 status 分层判定
        if (this.isServiceUsable(status)) {
          logger.debug(
            LogCategory.SYSTEM,
            `[EngineBridge] 复用已运行的 Tier 2 引擎 (${this.baseUrl})`
          )
          this.broadcastStatus()
          return true
        }
        // 当上层明确指定 mode（如 runSharedEnsureReady('language' | 'embedding')）且宿主在线但推理服务未报错时，
        // 不在此触发无 mode 参数的异步 fire-and-forget 隐式启动，交由上层按目标 mode 精准调度，
        // 避免跨模式污染或单次 ensureReady 周期内并发双打 /api/engine/start（'auto|' + 'language|'）
        if (options?.mode && status.status !== 'error') {
          this.broadcastStatus()
          return true
        }
        const explicit = options?.force === true
        if (this.shouldTriggerServiceStart(status, { explicit })) {
          this.triggerServiceStartIfNeeded(explicit, status)
          this.broadcastStatus()
          return true
        }
        if (status.status === 'error') {
          // 启动失败已落库：返回 false 让上层诚实降级到 Tier 1，严禁谎报「引擎在线」
          const detail = status.last_error || status.error || ''
          logger.warn(
            LogCategory.SYSTEM,
            `[EngineBridge] 引擎宿主在线但推理服务启动失败（status=error），交由 Tier 1 兜底${
              detail ? `：${detail}` : ''
            }`
          )
          this.broadcastStatus()
          return false
        }
        if (isModelCooldownActive(this.modelMissingAt.language, Date.now())) {
          logger.debug(
            LogCategory.SYSTEM,
            `[EngineBridge] 引擎宿主在线但 language 模式处于缺模型冷却窗内（status=${status.status ?? 'unknown'}），跳过重复触发`
          )
        } else {
          logger.warn(
            LogCategory.SYSTEM,
            `[EngineBridge] 引擎宿主在线但推理服务未就绪（status=${status.status ?? 'unknown'}），节流窗口内不重复触发`
          )
        }
        this.broadcastStatus()
        return true
      }
    }

    return this.start()
  }

  /**
   * 启动并守护 firefly-ai-engine 子进程（支持并发 Promise 合并）
   */
  public async start(): Promise<boolean> {
    if (!getEditionPolicy().hasCapability('generative_llm')) {
      logger.debug(
        LogCategory.SYSTEM,
        '[EngineBridge] 萤核千寻（search_free）禁用生成式 AI 引擎，跳过 start'
      )
      return false
    }
    if (this.startPromise) {
      return this.startPromise
    }

    if (this.process && !this.process.killed) {
      const status = await this.healthCheck({ recordFailure: false })
      if (status) {
        this.ensureEventStream()
        // 宿主在线 ≠ 推理服务可用：此处不得直接 return true，否则「有进程但模型没起」
        // 会被当作启动成功，调用方继续发请求即撞 503（2026-10-30 事故形态）
        if (!this.isServiceUsable(status)) {
          this.triggerServiceStartIfNeeded(true, status)
        }
        return true
      }
    }

    this.startPromise = this.doStart()
    try {
      return await this.startPromise
    } finally {
      this.startPromise = null
    }
  }

  protected async doStart(): Promise<boolean> {
    // 1. 重入保护：若 stop() 尚在途，先串行等待停机闭环彻底完成
    if (this.stopPromise) {
      await this.stopPromise
    }
    // 2. 重入重置：重建已中止的 stopController、重臂 DirWatcher、清零失败与版本状态
    if (this.stopController.signal.aborted) {
      this.stopController = new AbortController()
    }
    this.armDiscoveryWatcher()
    this.consecutiveFailures = 0
    this.lastAppliedRevision = 0
    this.lastAppliedInstanceId = null

    this.isStarting = true
    const exePath = this.resolveEngineExecutable()
    if (!exePath) {
      const msg = '未找到萤核AI引擎可执行文件，跳过自动拉起（由基础AI引擎全程保底）'
      logger.warn(LogCategory.SYSTEM, `[EngineBridge] ${msg}`)
      this.setLastError(msg)
      this.broadcastStatus()
      this.isStarting = false
      return false
    }

    try {
      // 拉起前再探活一次，仍存在则直接复用（裸探活，避免冷启动前未监听计入熔断）
      const alive = await this.healthCheck({ recordFailure: false })
      if (alive) {
        // 复用已运行宿主时若语言不一致则同步当前 Desktop 语言，避免引擎停留在旧语种
        const desiredLang = (this.getActiveLanguage() || '').trim()
        if (desiredLang && alive.language?.toLowerCase() !== desiredLang.toLowerCase()) {
          await this.syncEngineLanguage(desiredLang)
        }
        // 复用的是「已存在但推理服务未启动」的宿主时，同样必须收口
        if (!this.isServiceUsable(alive)) {
          this.triggerServiceStartIfNeeded(true, alive)
        }
        this.isStarting = false
        this.broadcastStatus()
        return true
      }

      // J-06 / B5：spawn 前必须等待 reaperDone 门闸落地，并复检退出态
      const { gate, isStartupGatesInitialized } = await import('../../../main/startup-gates')
      if (!isTestEnvironment() || isStartupGatesInitialized()) {
        await gate('reaperDone')
      }
      const { processReaper: reaperForCheck } = await import('../../../main/process-reaper')
      if (reaperForCheck.isQuittingState() || this.stopController.signal.aborted) {
        logger.info(LogCategory.SYSTEM, '[EngineBridge] 进程正在退出，取消拉起 Tier 2 引擎')
        this.isStarting = false
        return false
      }

      // 即将拉起新宿主：清零隐式启动节流窗口（新进程 ⇒ 新窗口）
      this.lastImplicitStartAt = 0
      const activeLanguage = (this.getActiveLanguage() || '').trim()
      logger.info(
        LogCategory.SYSTEM,
        `[EngineBridge] 静默拉起 Tier 2 引擎: ${exePath} (lang=${activeLanguage || 'default'})`
      )
      // ENGINE_PORT 仅作前向兼容提示：引擎当前从自身按环境隔离的数据目录
      // （生产 %APPDATA%/com.firefly.ai-engine，开发 %APPDATA%/com.firefly.ai-engine_development[_<worktree>]）
      // 的 config.json 取 base_port 基准端口，并在被占用时于 38400~38419 内顺延；
      // APP_ENV / FIREFLY_ENGINE_DEV 显式透传当前 Desktop 环境策略（与 worktree-env.ts 对齐），
      // 确保打包与开发态的引擎数据目录严格隔离；
      // FIREFLY_USER_DATA_DIR 显式传递当前 Desktop userData 目录，供引擎写入 userData/run/engine-config.json 并做同源校验；
      // FIREFLY_LANGUAGE + --lang 显式传递当前 Desktop 展示语言，确保引擎首次冷启与语言切换后均以一致语种启动。
      const isDev = this.isDevMode()
      const resolvedAppEnv = isDev
        ? 'development'
        : process.env.APP_ENV === 'canary'
          ? 'canary'
          : 'production'
      const resolvedWorktreeName = (process.env.WORKTREE_NAME || '').trim()
      const resolvedFfmpegDir = await resolveWeMMFfmpegDirEnv(process.env.FIREFLY_FFMPEG_DIR)
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        APP_ENV: resolvedAppEnv,
        ENGINE_PORT: String(TIER2_ENGINE_PORT),
        FIREFLY_USER_DATA_DIR: this.userDataPath,
        [ENGINE_TOKEN_ENV_KEY]: this.engineToken,
        ...(activeLanguage ? { FIREFLY_LANGUAGE: activeLanguage } : {}),
        // 宿主生命周期守护：以管道方式提供 stdin（见下方 stdio），桌面端进程一旦消失
        // （正常退出 / 崩溃 / 任务管理器强杀），管道写端由内核关闭，引擎读到 EOF 后
        // 主动退出并带走 llama-server。与 firefly-omni 的 OMNI_WATCH_STDIN 同一约定。
        ENGINE_WATCH_STDIN: '1'
      }
      if (isDev) {
        env.FIREFLY_ENGINE_DEV = '1'
      } else {
        // 生产打包态显式清除可能从宿主机终端继承的开发标记，防止污染生产数据目录与日志级别
        delete env.FIREFLY_ENGINE_DEV
        delete env.OMNI_DEV_MODE
      }
      if (resolvedWorktreeName) {
        env.WORKTREE_NAME = resolvedWorktreeName
      } else {
        delete env.WORKTREE_NAME
      }
      if (resolvedFfmpegDir) {
        env.FIREFLY_FFMPEG_DIR = resolvedFfmpegDir
      } else {
        delete env.FIREFLY_FFMPEG_DIR
      }
      // windowsHide: 抑制 Windows 控制台窗口闪烁（debug 构建的引擎为控制台子系统）
      // stdio[0] 必须保留 'pipe'：'ignore' 会让引擎拿到 NUL 设备句柄而永远读不到 EOF；
      // stdio[1] 改为 'pipe'：用于 <1ms 解析引擎 stdout FIREFLY_READY 快路径（必须持续消费以防缓冲区阻塞）。
      // 生产只读基线自检门禁（Spec v1.4 §3.2 #3）：基线损坏时在 spawn 前 Fail-Closed 置 DEGRADED_BASELINE，不进入自愈循环
      if (!this.isDevMode() && !isTestEnvironment()) {
        try {
          const hotOverride =
            engineHotUpdateService.getActiveExecutableOverride('firefly-ai-engine')
          const isUsingBaseline =
            !hotOverride ||
            path.resolve(hotOverride).toLowerCase() !== path.resolve(exePath).toLowerCase()
          if (isUsingBaseline) {
            const check = await verifyBaselineCompanions('firefly-ai-engine', exePath)
            if (!check.ok) {
              const detail = check.errors.join('; ')
              engineHotUpdateService.markBaselineDegraded('firefly-ai-engine', detail)
              this.setLastError(`随包引擎运行环境损坏，请修复或重新安装应用 (${detail})`)
              this.broadcastStatus()
              this.isStarting = false
              return false
            }
          }
        } catch (err) {
          logger.warn(LogCategory.SYSTEM, '[EngineBridge] 基线伴生只读自检异常:', err)
        }
      }

      const spawnArgs = [
        '--silent',
        '--tray',
        ...(activeLanguage ? [`--lang=${activeLanguage}`] : [])
      ]
      let child!: ReturnType<typeof spawn>
      const childEpoch = ++this.spawnEpoch
      const treeResult = this.processTreeManager.createProcessTreeWithFailChain({
        targetId: 'firefly-ai-engine',
        generation: childEpoch,
        spawnSuspendedProcess: () => {
          child = spawn(exePath, spawnArgs, {
            detached: true,
            stdio: ['pipe', 'pipe', 'ignore'],
            windowsHide: true,
            env
          })
          return { pid: child.pid ?? 0 }
        }
      })
      if ('error' in treeResult) {
        logger.warn(
          LogCategory.SYSTEM,
          `[EngineBridge] ProcessTreeManager 进程树登记失败 (gen=${childEpoch})`
        )
      }
      this.process = child
      this.lastSelfKillAt = 0
      this.lastSpawnedExePath = exePath
      this.attachStdoutReadyListener(child)
      child.unref()

      // 登记进全局精准进程回收器
      try {
        const { processReaper } = require('../../../main/process-reaper')
        processReaper.registerChild(child.pid, 'firefly-ai-engine', path.basename(exePath), exePath)
      } catch {}

      // 记录本次拉起的二进制签名，并开启热更新监听：
      // engine:deploy:watch 覆盖集成目录产物后据此自动重启引擎
      this.spawnedBinarySignature = this.binarySignature(exePath)
      this.lastSpawnedAt = Date.now()
      this.pendingUpdateSignature = null
      this.pendingUpdateSince = 0
      this.startDevBinaryWatch()

      child.once('error', err => {
        if (this.process !== child) {
          return
        }
        this.setLastError(`引擎子进程异常: ${err.message}`)
        logger.error(LogCategory.SYSTEM, '[EngineBridge] 引擎子进程异常:', err)
        this.broadcastStatus()
      })
      child.once('exit', (code, signal) => {
        // 严格身份绑定：旧子进程延迟到达的 exit 绝不允许清空新拉起的 this.process 或覆盖新状态
        if (this.process !== child) {
          return
        }
        // 区分「开发态二进制热部署的预期内退出」与真正的崩溃：
        // 部署脚本替换 exe 前会先强杀进程（退出码 -1），若按崩溃记录会让用户看到「引擎异常」，
        // 并在分析中途触发上层错误恢复（再次重启），放大成连环重启。
        const exePathNow = this.resolveEngineExecutable()
        const sigNow = exePathNow ? this.binarySignature(exePathNow) : null
        const deploying =
          this.deferredBinaryRestart ||
          this.pendingUpdateSignature !== null ||
          (sigNow !== null &&
            this.spawnedBinarySignature !== null &&
            sigNow !== this.spawnedBinarySignature)
        if (deploying) {
          logger.info(
            LogCategory.SYSTEM,
            `[EngineBridge] 引擎因二进制更新退出 (code=${code})，随后自动加载新版本`
          )
        } else {
          logger.warn(
            LogCategory.SYSTEM,
            `[EngineBridge] 引擎子进程已退出 (code=${code}, signal=${signal})`
          )
        }
        try {
          const { processReaper } = require('../../../main/process-reaper')
          processReaper.unregisterChild(child.pid)
        } catch {}
        if (child.pid) {
          const currentIdent = this.processTreeManager.currentIdentity('firefly-ai-engine')
          if (currentIdent && currentIdent.pid === child.pid) {
            this.processTreeManager.notifyProcessTreeExit(currentIdent)
            this.processTreeManager.clearIdentity('firefly-ai-engine')
          }
        }
        this.process = null
        this.wemmFooterProjection.resetToIdle('process_exit')
        this.applyOffline()
        // 宿主已死：在途的启动请求必然失败（连接被拒 / abort），清空在途表避免残留
        // 最长 130s（SERVICE_ACTION_TIMEOUT_MS）挡住新进程拉起后的下一次启动。
        // 串行链本身无需重置：旧请求会快速 settle 后自然排空。
        this.startServiceInFlight.clear()
        // 非预期退出（非主动停止 / 非热部署）时自愈一次。
        // 2026-10-22 事故：引擎以 0xC0000005 崩溃后无人拉起，分析队列 166 个文件
        // 全部连接被拒，直到用户手动点开引擎面板才恢复。
        void this.scheduleCrashHeal(deploying, code, childEpoch)
      })

      // 等待引擎就绪（支持 stdout FIREFLY_READY 即时唤醒 + /api/engine/status 兜底）
      const ready = await this.waitForReady(READY_WAIT_LIMIT_MS)
      this.isStarting = false
      // 主动停机中止启动时直接退出，避免向熔断器误记失败或回写「启动超时」
      if (this.stopController.signal.aborted) {
        this.broadcastStatus()
        return false
      }
      // 并发探活可能已把 lastRawStatus 置好：此时不得再回写「启动超时」或触发多余探活记账
      // 就绪窗口结束后再做一次终确认：引擎可能在临界点刚起来，
      // 否则会出现「界面已显示状态良好 / 已连接，日志却打启动超时」
      const finalAlive = ready || !!this.lastRawStatus ? true : !!(await this.healthCheck())
      const alreadyUp = !!this.lastRawStatus
      if (!finalAlive && !alreadyUp) {
        const msg = '萤核AI引擎启动超时，未能在规定时间内完成就绪'
        this.setLastError(msg)
        logger.warn(LogCategory.SYSTEM, `[EngineBridge] ${msg}`)
      } else {
        this.setLastError(null)
      }
      this.broadcastStatus()
      if (finalAlive || alreadyUp) {
        // 引擎已真正起来：稳定运行满 STABLE_RUN_RESET_MS 后归还崩溃自愈配额
        this.armStableReset()
        // 【核心收口】waitForReady 只保证 `/api/engine/status` 可响应，新宿主的推理服务
        // 仍是 `stopped`（target_port 为 None）。此处必须显式触发一次启动，否则
        // 「宿主起来了但模型从未启动」，所有 /v1/* 请求恒被反代拒绝为 503
        // —— 2026-10-30 事故即为此形态，持续 87 分钟直到用户手动打开引擎面板。
        this.triggerServiceStartIfNeeded(true)
      }
      return finalAlive || alreadyUp
    } catch (err) {
      this.isStarting = false
      this.circuitBreaker.recordFailure()
      const msg = err instanceof Error ? err.message : String(err)
      this.setLastError(msg)
      logger.error(LogCategory.SYSTEM, '[EngineBridge] 引擎启动失败:', err)
      this.broadcastStatus()
      return false
    }
  }

  /**
   * 唤醒源 2：监听受管子进程 stdout 输出 `FIREFLY_READY:{"port":...,"pid":...,"instanceId":"..."}`
   * 实现 <1ms 零延迟唤醒与端口切换（绕过熔断器 canExecute 门控）
   */
  protected attachStdoutReadyListener(child: ChildProcess): void {
    const stdout = child.stdout
    if (!stdout) {
      return
    }
    let lineBuffer = ''
    stdout.on('data', (chunk: Buffer | string) => {
      if (this.process !== child || this.stopController.signal.aborted) {
        return
      }
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      lineBuffer += text
      if (lineBuffer.length > STDOUT_BUFFER_MAX_BYTES) {
        lineBuffer = lineBuffer.slice(-STDOUT_BUFFER_MAX_BYTES)
      }
      const lines = lineBuffer.split(/\r?\n/)
      lineBuffer = lines.pop() ?? ''
      for (const line of lines) {
        const idx = line.indexOf(FIREFLY_READY_PREFIX)
        if (idx === -1) {
          continue
        }
        const jsonPart = line.slice(idx + FIREFLY_READY_PREFIX.length).trim()
        if (!jsonPart) {
          continue
        }
        try {
          const payload = JSON.parse(jsonPart) as {
            port?: unknown
            pid?: unknown
            instanceId?: unknown
            userDataDir?: unknown
          }
          const port = payload.port
          if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
            continue
          }
          if (
            typeof payload.userDataDir === 'string' &&
            !this.isSameOriginUserDataDir(payload.userDataDir)
          ) {
            logger.warn(
              LogCategory.SYSTEM,
              `[EngineBridge] 忽略跨 Worktree stdout FIREFLY_READY 帧 (${payload.userDataDir})`
            )
            continue
          }
          const pid =
            typeof payload.pid === 'number' && Number.isInteger(payload.pid) && payload.pid > 0
              ? payload.pid
              : child.pid
          const instanceId =
            typeof payload.instanceId === 'string' && payload.instanceId
              ? payload.instanceId
              : undefined
          logger.info(
            LogCategory.SYSTEM,
            `[EngineBridge] 通过 stdout FIREFLY_READY 快路径感知引擎就绪: port=${port}, pid=${pid ?? 'unknown'}`
          )
          this.activePort = port
          this.kickEventStreamReconnect({
            expectedTarget: {
              baseUrl: `http://127.0.0.1:${port}`,
              pid,
              instanceId
            },
            resetFailures: true
          })
          // 立即唤醒所有等待中的 waitForReady
          for (const resolve of this.readySignalResolvers) {
            resolve()
          }
          this.readySignalResolvers.clear()
        } catch {
          // 忽略非 JSON 格式行
        }
      }
    })
  }

  /**
   * 等待引擎 HTTP 就绪。
   *
   * **不得将启动期失败计入熔断器**：拉起后的启动窗口内探活失败是预期现象（引擎仍在初始化），
   * 若记入熔断器，3 次失败即 open，后续 canExecute()=false 会直接跳过探测，
   * 表现为「引擎明明已就绪，desktop 仍报启动超时」。这里统一走 `healthCheck({ recordFailure: false })` 裸探活。
   */
  protected async waitForReady(limitMs: number): Promise<boolean> {
    const start = Date.now()
    while (Date.now() - start < limitMs) {
      if (this.stopController.signal.aborted) {
        return false
      }
      // 裸探活：失败不记入熔断器，成功复位熔断器并兼容基准端口与 38400~38419 滑动端口
      const status = await this.healthCheck({ recordFailure: false })
      if (status) {
        return true
      }
      await new Promise<void>(resolve => {
        let settled = false
        const done = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          this.readySignalResolvers.delete(done)
          resolve()
        }
        const timer = setTimeout(done, 1200)
        this.readySignalResolvers.add(done)
      })
    }
    return false
  }

  /**
   * 打开引擎管理面板
   * @param options.panel 目标面板：error=错误分析侧边栏，logs=运行日志，models=模型列表页（下载引导流深链，见 PRD-0043），default=仅显示主窗口
   * @param options.focusModel 目标模型关键词（Issue 0046 §3）：引擎前端据此滚动聚焦并呼吸高亮对应模型行
   * @param options.source 推荐模型源（modelscope / huggingface）：引擎前端据此预选可顺畅下载的源
   */
  public async openUI(options?: {
    panel?: 'error' | 'logs' | 'models' | 'default'
    focusModel?: string
    source?: string
  }): Promise<{ ok: boolean; error?: string }> {
    try {
      // 引擎未运行或正处于离线状态时，先平稳拉起并等待就绪，避免 fetch 直接抛错
      if (!this.lastRawStatus) {
        logger.debug(LogCategory.SYSTEM, '[EngineBridge] 打开面板前检测到引擎未运行，主动平稳拉起')
        const ok = await this.ensureRunning({ force: true })
        if (!ok) {
          return { ok: false, error: '未能成功拉起引擎服务' }
        }
      }

      // 请求 /api/engine/open-ui，增加轻量重试（最多3次，每次间隔600ms），吸收刚启动时的瞬态连接拒绝
      let lastErr: Error | null = null
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await fetch(`${this.baseUrl}${ENGINE_OPEN_UI_PATH}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              panel: options?.panel || 'default',
              ...(options?.focusModel ? { focus_model: options.focusModel } : {}),
              ...(options?.source ? { source: options.source } : {})
            }),
            signal: AbortSignal.timeout(OPEN_UI_TIMEOUT_MS)
          })
          if (res.ok) {
            return { ok: true }
          }
          lastErr = new Error(`引擎返回 ${res.status}`)
        } catch (e) {
          lastErr = e instanceof Error ? e : new Error(String(e))
        }
        await new Promise(r => setTimeout(r, 600))
      }
      const errorMsg = lastErr ? lastErr.message : '打开管理面板重试失败'
      logger.warn(LogCategory.SYSTEM, `[EngineBridge] 打开引擎管理面板失败: ${errorMsg}`)
      return { ok: false, error: errorMsg }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      logger.warn(LogCategory.SYSTEM, `[EngineBridge] 打开引擎管理面板失败: ${error}`)
      return { ok: false, error }
    }
  }

  /**
   * 探测引擎侧是否已安装指定模型（Issue 0046 §3：高维修正开关的未安装预警）。
   *
   * 引擎 `/api/models` 只返回磁盘实际扫描到的模型（`isDownloaded: true`），
   * 其 `id` 为 GGUF 文件名主干或自定义模型 id。因此以「关键词包含」做宽松匹配：
   * 任一已下载条目的 id / name / localPath / fileName 命中任一关键词即视为已安装。
   *
   * @returns reachable 表示引擎是否在线可达；未连接或请求失败时 installed 恒为 false
   */
  public async checkModelsInstalled(keywords: string[]): Promise<{
    reachable: boolean
    installed: boolean
    matched: string[]
  }> {
    const normalized = keywords.map(k => k.trim().toLowerCase()).filter(Boolean)
    if (normalized.length === 0) {
      return { reachable: false, installed: false, matched: [] }
    }

    // 第一步：通过 healthCheck 探活（内置基准端口探活 + 38400~38419 滑动端口扫描与自动绑定）
    // 确保引擎即便因端口冲突顺延绑定，也能被正确识别为在线并校准 this.activePort
    let reachable = false
    try {
      const status = await this.healthCheck()
      if (status !== null) {
        reachable = true
      } else if (this.getSnapshot().connected === true) {
        reachable = true
      } else {
        // 兜底再次扫描滑动区间
        reachable = await this.adoptRunningEnginePort()
      }
    } catch {
      reachable = this.getSnapshot().connected === true
    }

    if (!reachable) {
      return { reachable: false, installed: false, matched: [] }
    }

    // 第二步：引擎已确认在线，拉取模型列表并匹配关键词
    try {
      const res = await fetch(`${this.baseUrl}${ENGINE_MODELS_PATH}`, {
        method: 'GET',
        signal: AbortSignal.timeout(8000)
      })
      if (!res.ok) {
        // 引擎可达但端点返回非 2xx（如 500/404），判定为「引擎已运行，但模型未安装/不可用」
        return { reachable: true, installed: false, matched: [] }
      }
      const list = (await res.json()) as Array<Record<string, unknown>>
      if (!Array.isArray(list)) {
        return { reachable: true, installed: false, matched: [] }
      }
      const matched: string[] = []
      for (const item of list) {
        if (item?.isDownloaded !== true) continue
        const haystack = [
          item.id,
          item.name,
          item.localPath,
          item.fileName,
          item.author,
          item.downloadId
        ]
          .filter(v => typeof v === 'string')
          .join(' ')
          .toLowerCase()
        if (!haystack) continue
        const hit = normalized.find(k => haystack.includes(k))
        if (hit && !matched.includes(hit)) {
          matched.push(hit)
        }
      }
      return { reachable: true, installed: matched.length > 0, matched }
    } catch (err) {
      // /api/models 超时或失败，但引擎已确认在线，判定为「引擎已运行，但尚未安装该模型」
      logger.debug(LogCategory.SYSTEM, '[EngineBridge] 拉取 /api/models 失败（引擎已在线）:', err)
      return { reachable: true, installed: false, matched: [] }
    }
  }

  /**
   * 请求引擎优雅退出（不影响引擎管理面板自启），随后清理自己拉起的进程
   */
  public async shutdown(): Promise<{ ok: boolean }> {
    // 用户显式停用引擎：同步标记主动停机意图并撤销待执行的崩溃自愈，避免 8s 后被自己重新拉起
    this.markIntentionalStop(this.spawnEpoch)
    if (this.autoHealTimer) {
      clearTimeout(this.autoHealTimer)
      this.autoHealTimer = null
    }
    if (this.stableResetTimer) {
      clearTimeout(this.stableResetTimer)
      this.stableResetTimer = null
    }
    this.autoHealAttempts = 0
    const tryPorts = [this.activePort]
    if (this.activePort !== TIER2_ENGINE_PORT) {
      tryPorts.push(TIER2_ENGINE_PORT)
    }
    for (const port of tryPorts) {
      try {
        await fetch(`http://127.0.0.1:${port}${ENGINE_SHUTDOWN_PATH}`, {
          method: 'POST',
          signal: AbortSignal.timeout(SHUTDOWN_TIMEOUT_MS)
        })
      } catch (err) {
        // 引擎可能已下线或未运行，属可容忍降级；仍记 debug 便于排查优雅退出是否真正送达
        logger.debug(LogCategory.SYSTEM, `[EngineBridge] shutdown 请求未送达端口 ${port}:`, err)
      }
    }
    this.killOwnProcess()
    // 注意：这里曾经有一段 `taskkill /F /T /IM firefly-ai-engine.exe` 的兜底。
    // 它按镜像名击杀本机**所有**同名引擎，包括其他 worktree 实例正在使用的，
    // 与「杜绝跨 worktree 误杀」直接冲突，且绕过了 ProcessReaper 的 PID 身份校验。
    // killOwnProcess() 已经按本实例持有的 pid 做 /T /F，足够覆盖自拉起场景；
    // 若引擎是外部复用（非本实例拉起），本就不该由这里强杀。
    // 引擎已请求退出，端口复位到基准值，下次拉起按默认端口协商
    this.activePort = TIER2_ENGINE_PORT
    this.wemmFooterProjection.resetToIdle('stop')
    this.applyOffline()
    return { ok: true }
  }

  /**
   * 外部复用无令牌宿主（managed === false）或 401 分级自愈接管（Spec v1.11.1 §2.4 第 2 条）：
   * - 冷启动静默对账（explicit === false）：遇 managed === false 或 401 仅记日志跳过，绝不强杀外部宿主；
   * - 显式触发（explicit === true，安装/卸载/启用）：
   *   - 若外部宿主正忙（status === 'processing'），返回可重试提示，绝不中断前台对话；
   *   - 空闲态调用 shutdown()（POST /api/engine/shutdown，严禁调用空操作 stop()）+ 有界轮询确认彻底离线，
   *     确认离线后再 start() 重新 spawn 并注入 FIREFLY_ENGINE_TOKEN；轮询超时返回可重试提示，绝不强杀外部进程。
   */
  public async ensureManagedTokenHost(options: {
    explicit: boolean
    forceTakeover?: boolean
    offlinePollTimeoutMs?: number
    offlinePollIntervalMs?: number
  }): Promise<{
    ok: boolean
    code?: 'busy_processing' | 'takeover_timeout' | 'start_failed' | 'unmanaged_skipped'
    error?: string
  }> {
    if (!getEditionPolicy().hasCapability('generative_llm')) {
      return {
        ok: false,
        code: 'unmanaged_skipped',
        error: '萤核千寻不拉起生成式 AI 引擎'
      }
    }
    if (this.ensureManagedTokenHostPromise) {
      return this.ensureManagedTokenHostPromise
    }
    const task = this.doEnsureManagedTokenHost(options).finally(() => {
      if (this.ensureManagedTokenHostPromise === task) {
        this.ensureManagedTokenHostPromise = null
      }
    })
    this.ensureManagedTokenHostPromise = task
    return task
  }

  protected async doEnsureManagedTokenHost(options: {
    explicit: boolean
    forceTakeover?: boolean
    offlinePollTimeoutMs?: number
    offlinePollIntervalMs?: number
  }): Promise<{
    ok: boolean
    code?: 'busy_processing' | 'takeover_timeout' | 'start_failed' | 'unmanaged_skipped'
    error?: string
  }> {
    const isManagedProcessAlive = this.process !== null && !this.process.killed
    if (isManagedProcessAlive && !options.forceTakeover) {
      const alive = await this.healthCheck({ recordFailure: false })
      if (alive) {
        return { ok: true }
      }
    }

    const status = await this.healthCheck({ recordFailure: false })
    if (!status) {
      if (!options.explicit) {
        logger.debug(LogCategory.SYSTEM, '[EngineBridge] 静默对账跳过：本地 AI 引擎未运行')
        return { ok: false, code: 'unmanaged_skipped' }
      }
      const started = await this.start()
      return started
        ? { ok: true }
        : { ok: false, code: 'start_failed', error: '本地 AI 服务启动失败，请稍后重试' }
    }

    // 宿主在线但非本进程托管（managed === false）或明确收到 401 需要重建令牌绑定
    const needsTakeover = !isManagedProcessAlive || options.forceTakeover === true
    if (!needsTakeover) {
      return { ok: true }
    }

    if (!options.explicit) {
      logger.info(
        LogCategory.SYSTEM,
        '[EngineBridge] 检测到外部预启引擎宿主或鉴权未同步，冷启动静默对账跳过且不中断外部进程'
      )
      return { ok: false, code: 'unmanaged_skipped' }
    }

    if (status.status === 'processing') {
      logger.info(
        LogCategory.SYSTEM,
        '[EngineBridge] 外部引擎宿主正在处理前台任务，跳过接管重启并提示稍后重试'
      )
      return {
        ok: false,
        code: 'busy_processing',
        error: '当前有 AI 任务正在处理中，请完成后再重试'
      }
    }

    const targetPort = this.activePort
    logger.info(
      LogCategory.SYSTEM,
      `[EngineBridge] 显式操作触发外部无令牌宿主空闲接管：发送优雅关闭 (port=${targetPort}) 并轮询确认离线`
    )
    await this.shutdown()

    const pollTimeoutMs = options.offlinePollTimeoutMs ?? EXTERNAL_HOST_OFFLINE_POLL_TIMEOUT_MS
    const pollIntervalMs = options.offlinePollIntervalMs ?? EXTERNAL_HOST_OFFLINE_POLL_INTERVAL_MS
    const deadline = Date.now() + pollTimeoutMs
    let offlineConfirmed = false

    while (Date.now() <= deadline) {
      let reachable = false
      try {
        const res = await fetch(`http://127.0.0.1:${targetPort}${ENGINE_STATUS_PATH}`, {
          method: 'GET',
          signal: AbortSignal.timeout(Math.min(STATUS_TIMEOUT_MS, 1000))
        })
        reachable = res.ok
      } catch {
        reachable = false
      }
      if (!reachable) {
        offlineConfirmed = true
        break
      }
      await new Promise<void>(resolve => setTimeout(resolve, pollIntervalMs))
    }

    if (!offlineConfirmed) {
      logger.warn(
        LogCategory.SYSTEM,
        `[EngineBridge] 外部宿主在优雅关闭超时窗口内未离线 (port=${targetPort})，取消重启以防强杀外部进程`
      )
      return {
        ok: false,
        code: 'takeover_timeout',
        error: '等待旧服务退出超时，请稍后重试'
      }
    }

    this.activePort = TIER2_ENGINE_PORT
    const started = await this.start()
    return started
      ? { ok: true }
      : { ok: false, code: 'start_failed', error: '重新启动本地 AI 服务失败，请稍后重试' }
  }

  /**
   * 读取引擎全局思考模式（GET /api/engine/thinking）
   */
  public async getThinkingMode(): Promise<{
    ok: boolean
    enableThinking?: boolean
    error?: string
  }> {
    try {
      const res = await fetch(`${this.baseUrl}${ENGINE_THINKING_PATH}`, {
        method: 'GET',
        signal: AbortSignal.timeout(STATUS_TIMEOUT_MS)
      })
      const body = (await res.json().catch(() => ({}))) as { enableThinking?: boolean }
      if (!res.ok) {
        return { ok: false, error: `引擎返回 ${res.status}` }
      }
      return { ok: true, enableThinking: Boolean(body.enableThinking) }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      return { ok: false, error }
    }
  }

  /**
   * 写入引擎全局思考模式（POST /api/engine/thinking，持久化至引擎 config.json）
   * 下次 startService 拉起 llama-server 时按该值注入思考/抑制参数
   */
  public async setThinkingMode(enableThinking: boolean): Promise<{ ok: boolean; error?: string }> {
    try {
      const res = await fetch(`${this.baseUrl}${ENGINE_THINKING_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enableThinking }),
        signal: AbortSignal.timeout(STATUS_TIMEOUT_MS)
      })
      const body = (await res.json().catch(() => ({}))) as {
        success?: boolean
        enableThinking?: boolean
        error?: string
      }
      const ok = res.ok && body.success !== false
      if (ok) {
        this.lastSyncedThinking = enableThinking
        logger.debug(
          LogCategory.SYSTEM,
          `[EngineBridge] 已同步思考模式至引擎: enable_thinking=${enableThinking}`
        )
      } else {
        logger.warn(
          LogCategory.SYSTEM,
          `[EngineBridge] 同步思考模式至引擎失败: ${body.error || res.status}`
        )
      }
      return { ok, error: ok ? undefined : body.error || `引擎返回 ${res.status}` }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      logger.warn(LogCategory.SYSTEM, `[EngineBridge] 同步思考模式请求失败: ${error}`)
      return { ok: false, error }
    }
  }

  /**
   * 从引擎拉取思考模式并回写桌面 ENABLE_THINKING_MODE（引擎 UI 变更感知）
   *
   * 请求级思考开关（http-client）与 Footer 展示均读 ENABLE_THINKING_MODE，
   * 本地分析要真正吃到引擎思考能力，必须与引擎 config.json 的 enable_thinking 对齐。
   */
  public async syncThinkingModeFromEngine(): Promise<void> {
    if (this.thinkingSyncPromise) {
      return this.thinkingSyncPromise
    }
    this.thinkingSyncPromise = this.doSyncThinkingModeFromEngine().finally(() => {
      this.thinkingSyncPromise = null
    })
    return this.thinkingSyncPromise
  }

  protected async doSyncThinkingModeFromEngine(): Promise<void> {
    try {
      const orchestrator = ConfigOrchestrator.getInstance()
      // 云端/禁用模式不覆盖桌面思考开关（该键同时是云端请求级开关；本地才以引擎 CLI 为权威）
      const mode = orchestrator.getValue<string>('AI_SERVICE_MODE') || 'local'
      if (mode !== 'local') {
        return
      }

      const result = await this.getThinkingMode()
      if (!result.ok || typeof result.enableThinking !== 'boolean') {
        return
      }
      const engineValue = result.enableThinking
      this.lastSyncedThinking = engineValue

      const desktopValue = Boolean(orchestrator.getValue<boolean>('ENABLE_THINKING_MODE'))
      if (desktopValue !== engineValue) {
        // preventAutoReload: false —— 需触发 AIService 重载，使 http-client 请求级思考参数即时生效
        await orchestrator.updateValue('ENABLE_THINKING_MODE', engineValue, {
          source: 'runtime',
          preventAutoReload: false
        })
        logger.debug(
          LogCategory.SYSTEM,
          `[EngineBridge] 已从引擎同步思考模式至桌面: ENABLE_THINKING_MODE=${engineValue}（原值 ${desktopValue}）`
        )
        this.broadcastStatus()
      }
    } catch (err) {
      logger.debug(LogCategory.SYSTEM, '[EngineBridge] 同步引擎思考模式失败（可容忍）:', err)
    }
  }

  /**
   * 启动引擎侧 AI 推理服务（llama.cpp 子进程），不退出引擎应用本身
   * 对应引擎端 POST /api/engine/start
   *
   * 并发语义（两层，缺一不可）：
   * - **同意图合并**：同一 `mode|modelId` 的并发调用共享同一个 Promise，避免重复下发；
   * - **跨意图串行**：不同意图排队执行，绝不并发。并发会让引擎侧 `start_engine_service`
   *   在 `Starting` 态直接覆写 `active_model` 后调用 `start_service`，而后者因 `Starting`
   *   早返回成功 ⇒ 返回「启动成功」但实际加载的仍是上一个模型，随后
   *   `waitForServiceReady` 必然超时。
   */
  /**
   * 按模式精准失效模型计数缓存与缺模型冷却窗（供模型下载完成、导入/删除、手动刷新回调调用）。
   * - 传入 `mode`：仅递增该模式代际号并清空其缺模型冷却；
   * - 不传参数：双模式同时递增代际号并清空冷却，随后触发异步刷新。
   */
  public invalidateModelCountCache(mode?: 'language' | 'embedding'): void {
    if (mode === 'language' || mode === 'embedding') {
      this.modelCacheEpoch[mode]++
      this.modelMissingAt[mode] = null
    } else {
      this.modelCacheEpoch.language++
      this.modelCacheEpoch.embedding++
      this.modelMissingAt.language = null
      this.modelMissingAt.embedding = null
    }
    void this.refreshModelCount()
  }

  /**
   * 隐式拉起前置引擎可用性门控（覆盖 `runSharedEnsureReady` 与 `startService({ explicit: false })`）：
   * 1. 若已知无可用引擎且未记录 422 冷却（由 `/api/engine/list` 空列表确立），零 HTTP 往返直接短路；
   * 2. 若因 422 `no_engine_installed` 进入 60s 冷却窗：窗内零 HTTP 往返短路；到期（或时钟回拨）时
   *    在同一同步段内立即乐观续期 `engineMissingAt = now`，防止多入口并发打穿 `/api/engine/start`，
   *    仅放行单次探测以支持引擎侧合规缓存被清除后的自动恢复。
   */
  protected checkEngineMissingBeforeImplicitStart(
    targetMode: 'language' | 'embedding'
  ): { ok: false; code: 'no_engine_installed'; canDegrade: true; error: string } | null {
    const missingAt = this.engineMissingAt
    const now = Date.now()
    if (missingAt != null) {
      if (isEngineMissingCooldownActive(missingAt, now)) {
        logger.debug(
          LogCategory.SYSTEM,
          `[EngineBridge] 处于无可用计算引擎冷却窗内，跳过隐式启动 (mode=${targetMode})`
        )
        return {
          ok: false,
          code: 'no_engine_installed',
          canDegrade: true,
          error: sanitizeEngineError(undefined, 'no_engine_installed', targetMode)
        }
      }
      // 冷却窗到期（或时钟回拨）：同一同步段内乐观续期，防并发惊群，仅放行本次单次探测
      this.engineMissingAt = now
      logger.debug(
        LogCategory.SYSTEM,
        `[EngineBridge] 无可用计算引擎冷却窗已到期，放行单次隐式探测并乐观续期 (mode=${targetMode})`
      )
      return null
    }

    if (this.hasInstalledEngines === false) {
      logger.debug(
        LogCategory.SYSTEM,
        `[EngineBridge] 已知未安装可用计算引擎，跳过隐式启动 (mode=${targetMode})`
      )
      return {
        ok: false,
        code: 'no_engine_installed',
        canDegrade: true,
        error: sanitizeEngineError(undefined, 'no_engine_installed', targetMode)
      }
    }

    return null
  }

  /**
   * 隐式拉起统一前置门控（覆盖 `runSharedEnsureReady` 与 `startService({ explicit: false })`）：
   * 1. 冷却窗内零 HTTP 往返短路返回 `no_model_installed`；
   * 2. 超 60s 到期放行时，在同一同步段内（无 `await` 间隔）乐观续期 `modelMissingAt[targetMode] = now`
   *    防止多入口并发双打 `/api/models`，再执行只读 `await this.refreshModelCount()`；
   *    仅当目标模式最新计数 `> 0` 才放行启动，仍为 `0` 则维持冷却并返回。
   */
  protected async probeModelsBeforeImplicitStart(
    targetMode: 'language' | 'embedding'
  ): Promise<{ ok: false; code: 'no_model_installed'; canDegrade: true; error: string } | null> {
    const missingAt = this.modelMissingAt[targetMode]
    if (missingAt == null) {
      return null
    }

    const now = Date.now()
    if (isModelCooldownActive(missingAt, now)) {
      logger.debug(
        LogCategory.SYSTEM,
        `[EngineBridge] ${targetMode} 模式处于缺模型冷却窗内，跳过隐式启动`
      )
      return {
        ok: false,
        code: 'no_model_installed',
        canDegrade: true,
        error: getNoModelHint(targetMode)
      }
    }

    // 冷却窗已到期（或时钟回拨）：同一同步段内立即乐观续期，防止多入口并发双打 /api/models
    this.modelMissingAt[targetMode] = now
    await this.refreshModelCount().catch(() => {})

    const latestCount =
      targetMode === 'embedding' ? this.lastEmbeddingModelCount : this.lastModelCount
    if (typeof latestCount === 'number' && latestCount > 0) {
      return null
    }

    logger.debug(
      LogCategory.SYSTEM,
      `[EngineBridge] ${targetMode} 模式到期只读探测仍无可用模型（count=${latestCount ?? 'null'}），维持冷却`
    )
    return {
      ok: false,
      code: 'no_model_installed',
      canDegrade: true,
      error: getNoModelHint(targetMode)
    }
  }

  public async startService(options?: {
    mode?: 'language' | 'embedding'
    modelId?: string
    forceRestart?: boolean
    explicit?: boolean
    force?: boolean
    skipImplicitProbe?: boolean
  }): Promise<{ ok: boolean; code?: string; canDegrade?: boolean; error?: string }> {
    if (!getEditionPolicy().hasCapability('generative_llm')) {
      return {
        ok: false,
        code: 'engine_disabled',
        canDegrade: true,
        error: '萤核千寻不拉起生成式 AI 引擎'
      }
    }
    const key = `${options?.mode ?? 'auto'}|${options?.modelId ?? ''}`
    const isExplicit =
      options?.explicit === true || options?.force === true || options?.forceRestart === true

    const existing = this.startServiceInFlight.get(key)
    if (existing && !isExplicit) {
      return existing
    }

    const task = this.startServiceChain.then(async () => {
      // 拉起本地 GPU 模型冷启动期向 ResourceArbiter 申请 P1 租约，通知后台 P3 队列让路防 GPU 撞车
      const admission = await resourceArbiter
        .admit({
          callerId: `engine_bridge_cold_start:${options?.mode ?? 'language'}`,
          priority: 'P1',
          targets: ['ai_engine_llm'],
          targetModes: { ai_engine_llm: 'gpu_heavy' },
          targetDemands: { ai_engine_llm: { ramMb: 512, vramMb: 2048 } },
          executionProvider: 'cuda',
          cancelable: false
        })
        .catch(() => null)
      const coldStartLease = admission && admission.admitted ? admission.lease : null
      try {
        return await this.doStartService(options)
      } finally {
        await coldStartLease?.release().catch(() => {})
      }
    })
    // 链上吞掉 Reject：否则一次启动失败会毒化整条串行链，后续请求永久拒绝
    this.startServiceChain = task.then(
      () => undefined,
      () => undefined
    )
    this.startServiceInFlight.set(key, task)
    void task
      .finally(() => {
        // 身份校验：旧 Promise settle 晚于 clear 时不得误删新条目
        if (this.startServiceInFlight.get(key) === task) {
          this.startServiceInFlight.delete(key)
        }
      })
      .catch(() => {})
    return task
  }

  /** `startService` 的实际实现；错误由调用方统一处理 */
  protected async doStartService(options?: {
    mode?: 'language' | 'embedding'
    modelId?: string
    forceRestart?: boolean
    explicit?: boolean
    force?: boolean
    skipImplicitProbe?: boolean
  }): Promise<{ ok: boolean; code?: string; canDegrade?: boolean; error?: string }> {
    const reqMode: 'language' | 'embedding' =
      options?.mode === 'embedding' ? 'embedding' : 'language'
    const isExplicit = options?.explicit === true || options?.force === true

    if (isExplicit) {
      // 显式启动跳过冷却短路，先 best-effort 刷新模型计数（失败不阻断显式启动、亦不清冷却）
      await this.refreshModelCount().catch(() => {})
    } else if (!options?.skipImplicitProbe) {
      const engineBlocked = this.checkEngineMissingBeforeImplicitStart(reqMode)
      if (engineBlocked) {
        return engineBlocked
      }
      const blocked = await this.probeModelsBeforeImplicitStart(reqMode)
      if (blocked) {
        return blocked
      }
    }

    // 启动前对齐思考模式：CLI 启动参数以引擎 config.json 为准，先拉回桌面保证请求级一致；
    // 若桌面配置与引擎不一致且桌面是用户刚改过的，setThinkingMode 路径会在配置变更时已推送。
    await this.syncThinkingModeFromEngine()

    const reqEpochs = {
      language: this.modelCacheEpoch.language,
      embedding: this.modelCacheEpoch.embedding
    }

    const payload: Record<string, unknown> = {}
    if (options?.mode) payload.mode = options.mode
    if (options?.modelId) payload.modelId = options.modelId
    if (options?.forceRestart !== undefined) payload.forceRestart = options.forceRestart
    const hasPayload = Object.keys(payload).length > 0
    const engineEpochAtStart = this.engineStateEpoch

    try {
      const res = await fetch(`${this.baseUrl}${ENGINE_SERVICE_START_PATH}`, {
        method: 'POST',
        headers: hasPayload ? { 'Content-Type': 'application/json' } : undefined,
        body: hasPayload ? JSON.stringify(payload) : undefined,
        signal: AbortSignal.timeout(SERVICE_ACTION_TIMEOUT_MS)
      })
      const body = (await res.json().catch(() => ({}))) as {
        success?: boolean
        code?: string
        mode?: string
        error?: string
      }
      const ok = res.ok && body.success !== false
      if (!ok) {
        // 统一按 body.code 分流，禁止仅按 HTTP 422 误判 no_engine_installed
        if (body.code === 'no_engine_installed') {
          const errMsg = sanitizeEngineError(body.error, 'no_engine_installed', reqMode)
          if (this.engineStateEpoch === engineEpochAtStart) {
            this.hasInstalledEngines = false
            this.engineMissingAt = Date.now()
            this.setLastError(errMsg)
            this.broadcastStatus()
            // 挂载点 2a：startService 命中 no_engine_installed 时直采 engine_lifecycle_fault（60s 去重）
            this.reportLifecycleFault('no_engine_installed', 'no_engine_installed', body.error)
          } else {
            logger.debug(
              LogCategory.SYSTEM,
              `[EngineBridge] 丢弃过期在途 no_engine_installed 422 写回 (reqEpoch=${engineEpochAtStart}, currentEpoch=${this.engineStateEpoch})`
            )
          }
          logger.info(
            LogCategory.SYSTEM,
            `[EngineBridge] 引擎未安装或无兼容硬件引擎包，切换至未安装降级待命态: ${body.error || 'no_engine_installed'}`
          )
          return {
            ok: false,
            code: 'no_engine_installed',
            canDegrade: true,
            error: errMsg
          }
        }

        if (body.code === 'no_model_installed') {
          this.hasInstalledEngines = true
          this.engineMissingAt = null
          this.engineStateEpoch++
          // 缺模型属状态非故障，不写入 this.lastError，避免 stopped 态红字残留
          const targetMode: 'language' | 'embedding' | null =
            body.mode === 'embedding' || body.mode === 'language'
              ? body.mode
              : options?.mode === 'embedding'
                ? 'embedding'
                : options?.mode === 'language'
                  ? 'language'
                  : null

          if (targetMode) {
            if (reqEpochs[targetMode] === this.modelCacheEpoch[targetMode]) {
              this.modelMissingAt[targetMode] = Date.now()
              // 挂载点 2b：startService 命中 no_model_installed 时直采 engine_lifecycle_fault（60s 去重）
              this.reportLifecycleFault('no_model_installed', 'no_model_installed', body.error)
              logger.info(
                LogCategory.SYSTEM,
                `[EngineBridge] ${targetMode} 模式未找到可用模型，进入缺模型冷却窗口: ${body.error || 'no_model_installed'}`
              )
              void this.refreshModelCount()
            } else {
              logger.debug(
                LogCategory.SYSTEM,
                `[EngineBridge] 丢弃过期在途 ${targetMode} 缺模型 422 冷却写回 (reqEpoch=${reqEpochs[targetMode]}, currentEpoch=${this.modelCacheEpoch[targetMode]})`
              )
            }
          } else {
            this.reportLifecycleFault('no_model_installed', 'no_model_installed', body.error)
            logger.warn(
              LogCategory.SYSTEM,
              `[EngineBridge] 收到 no_model_installed 响应但缺少合法 mode，跳过冷却写回: ${body.error || ''}`
            )
          }

          return {
            ok: false,
            code: 'no_model_installed',
            canDegrade: true,
            error: sanitizeEngineError(body.error, 'no_model_installed', targetMode ?? 'language')
          }
        }

        const resolvedCode = body.code || 'start_failed'
        const errMsg = sanitizeEngineError(body.error, resolvedCode, reqMode)
        this.setLastError(errMsg)
        this.broadcastStatus()
        logger.warn(
          LogCategory.SYSTEM,
          `[EngineBridge] 启动 AI 服务失败 (status=${res.status}, code=${resolvedCode}): ${body.error || res.status}`
        )
        return { ok: false, code: resolvedCode, error: errMsg }
      } else {
        this.hasInstalledEngines = true
        this.engineMissingAt = null
        this.engineStateEpoch++
        this.setLastError(null)
        const targetMode: 'language' | 'embedding' =
          body.mode === 'embedding' ? 'embedding' : body.mode === 'language' ? 'language' : reqMode
        this.modelMissingAt[targetMode] = null
        if (reqEpochs[targetMode] === this.modelCacheEpoch[targetMode]) {
          this.modelCacheEpoch[targetMode]++
        }
        const currentCount =
          targetMode === 'embedding' ? this.lastEmbeddingModelCount : this.lastModelCount
        if (currentCount === 0 || currentCount === null) {
          void this.refreshModelCount()
        }
      }
      return { ok: true }
    } catch (err) {
      const rawError = err instanceof Error ? err.message : String(err)
      const errMsg = sanitizeEngineError(rawError, 'start_failed', reqMode)
      this.setLastError(t('无法连接到本地 AI 引擎服务，请检查引擎是否正常运行'))
      this.broadcastStatus()
      logger.warn(LogCategory.SYSTEM, `[EngineBridge] 启动 AI 服务请求失败: ${rawError}`)
      return { ok: false, code: 'start_failed', error: errMsg }
    }
  }

  /**
   * 订阅 Single-Flight 共享体自身的启动失败终态事件（单向依赖，供上层如 AIServiceManager 记账冷却）。
   * 仅在共享体自身以失败终态结束时触发一次（含孤儿共享体终态）；
   * 单个调用方自身的短超时或 Abort 绝不触发本事件。
   */
  public onEnsureFailed(fn: (mode: EngineTargetMode, res: EnsureReadyResult) => void): () => void {
    this.ensureFailedListeners.add(fn)
    return () => {
      this.ensureFailedListeners.delete(fn)
    }
  }

  /** 广播共享体失败终态给所有订阅者 */
  protected emitEnsureFailed(mode: EngineTargetMode, res: EnsureReadyResult): void {
    for (const listener of this.ensureFailedListeners) {
      try {
        listener(mode, res)
      } catch (err) {
        logger.warn(LogCategory.SYSTEM, '[EngineBridge] onEnsureFailed 订阅回调异常:', err)
      }
    }
  }

  /**
   * Single-Flight 统一拉起并等待引擎进入目标意图模式就绪（零轮询 SSE 反应式屏障）。
   *
   * - 按 `mode` 复用共享在途 Promise（共享体自带 120s 硬上限，不绑定任何单个调用方的 AbortSignal 或短预算）；
   * - `force: true` 不合并进在途非 force 调用，待在途结束后重发；
   * - 每个调用方独立竞争自身 `timeoutMs` 与 `signal`，超时/取消绝不中止共享体，也绝不触发 `onEnsureFailed`；
   * - 仅共享体自身失败终态（含孤儿共享体终态）触发一次 `onEnsureFailed` 与共享体级 warn。
   */
  public async ensureReady(options: EnsureReadyOptions): Promise<EnsureReadyResult> {
    if (!getEditionPolicy().hasCapability('generative_llm')) {
      return {
        ok: false,
        code: 'engine_disabled',
        error: '萤核千寻不拉起生成式 AI 引擎'
      }
    }
    const {
      mode,
      timeoutMs: callerTimeoutMs = SHARED_STARTUP_HARD_TIMEOUT_MS,
      signal,
      force = false
    } = options

    if (signal?.aborted) {
      throw createAbortError()
    }

    const deadline = Date.now() + Math.max(0, callerTimeoutMs)

    // force: true 不合并进在途非 force 调用：等待在途结束后再重发，防止强制重启/换模型被吞
    while (force) {
      const existing = this.inFlightEnsureByMode.get(mode)
      if (!existing || existing.force) {
        break
      }
      const waitRemaining = deadline - Date.now()
      if (waitRemaining <= 0) {
        return {
          ok: false,
          code: 'caller_timeout',
          error: `等待引擎切换至 ${
            mode === 'embedding' ? 'WeMM 嵌入' : '主语言'
          } 模型就绪超时（${Math.round(callerTimeoutMs / 1000)}s）`
        }
      }
      const waitRes = await this.raceCallerWithShared(existing.promise, mode, waitRemaining, signal)
      if (waitRes.code === 'caller_timeout') {
        return waitRes
      }
    }

    if (signal?.aborted) {
      throw createAbortError()
    }

    let entry = this.inFlightEnsureByMode.get(mode)
    if (!entry) {
      const sharedPromise = this.runSharedEnsureReady(mode, force)
      entry = { promise: sharedPromise, force }
      this.inFlightEnsureByMode.set(mode, entry)
      void sharedPromise
        .finally(() => {
          // 身份校验：仅删除与自身一致的在途条目
          if (this.inFlightEnsureByMode.get(mode)?.promise === sharedPromise) {
            this.inFlightEnsureByMode.delete(mode)
          }
        })
        .catch(() => {})
    }

    const remainingMs = Math.max(0, deadline - Date.now())
    return this.raceCallerWithShared(entry.promise, mode, remainingMs, signal)
  }

  /**
   * 共享启动体实现：自带 `SHARED_STARTUP_HARD_TIMEOUT_MS`（120s）硬上限，与调用方预算完全解耦。
   * 仅在本方法产出失败终态时输出共享体级 warn 并触发一次 `emitEnsureFailed`。
   */
  protected async runSharedEnsureReady(
    mode: EngineTargetMode,
    force: boolean
  ): Promise<EnsureReadyResult> {
    if (!force) {
      const engineBlocked = this.checkEngineMissingBeforeImplicitStart(mode)
      if (engineBlocked) {
        this.emitEnsureFailed(mode, engineBlocked)
        return engineBlocked
      }
      const blocked = await this.probeModelsBeforeImplicitStart(mode)
      if (blocked) {
        this.emitEnsureFailed(mode, blocked)
        return blocked
      }
    }

    const running = await this.ensureRunning({ mode, force })
    if (!running) {
      const res: EnsureReadyResult = {
        ok: false,
        code: 'host_start_failed',
        error: 'AI引擎未运行且拉起失败'
      }
      logger.warn(
        LogCategory.SYSTEM,
        `[EngineBridge] 引擎推理服务拉起失败（模式: ${mode}, code=${res.code}）: ${res.error}`
      )
      this.emitEnsureFailed(mode, res)
      return res
    }

    let snap = this.getSnapshot()
    if (
      !force &&
      snap.connected &&
      (snap.raw?.status === 'ready' || snap.raw?.status === 'processing') &&
      matchesEngineTargetMode(snap.raw, mode)
    ) {
      return { ok: true }
    }

    if (!snap.connected || !snap.raw) {
      await this.healthCheck()
      snap = this.getSnapshot()
      if (
        !force &&
        snap.connected &&
        (snap.raw?.status === 'ready' || snap.raw?.status === 'processing') &&
        matchesEngineTargetMode(snap.raw, mode)
      ) {
        return { ok: true }
      }
    }

    const baselineRevision = snap.raw?.revision ?? 0
    const baselineInstanceId = snap.raw?.instance_id

    const needKick =
      force || snap.raw?.status !== 'starting' || !matchesEngineTargetMode(snap.raw, mode)
    if (needKick) {
      const startRes = await this.startService({
        mode,
        explicit: force,
        force,
        skipImplicitProbe: !force
      })
      if (!startRes.ok) {
        if (startRes.code === 'no_model_installed' || startRes.code === 'no_engine_installed') {
          logger.info(
            LogCategory.SYSTEM,
            `[EngineBridge] 推理服务前置条件未满足（模式: ${mode}, code=${startRes.code}）: ${startRes.error ?? ''}`
          )
        } else {
          logger.warn(
            LogCategory.SYSTEM,
            `[EngineBridge] 启动推理服务指令失败（模式: ${mode}, code=${startRes.code ?? 'start_failed'}）: ${startRes.error ?? ''}`
          )
        }
        this.emitEnsureFailed(mode, startRes)
        return startRes
      }
    }

    const res = await waitForEngineStatusReactive({
      subscribe: fn => this.subscribe(fn),
      getSnapshot: () => this.getSnapshot(),
      isAutoHealing: () => this.isAutoHealing(),
      isCrashHealExhausted: () => this.isCrashHealExhaustedAndOffline(),
      mode,
      baselineRevision,
      baselineInstanceId,
      timeoutMs: SHARED_STARTUP_HARD_TIMEOUT_MS
    })

    if (res.ok) {
      logger.info(LogCategory.SYSTEM, `[EngineBridge] 引擎推理服务已就绪（模式: ${mode}）`)
      return res
    }

    logger.warn(
      LogCategory.SYSTEM,
      `[EngineBridge] 引擎推理服务拉起失败（模式: ${mode}, code=${res.code ?? 'unknown'}）: ${res.error ?? ''}`
    )
    this.emitEnsureFailed(mode, res)
    return res
  }

  /**
   * 调用方独立竞争：在共享体、自身超时、自身 AbortSignal 之间取最快结束项，
   * 并在任一路径结束后立刻清理调用方自身定时器与 abort 监听（绝不中止共享体）。
   */
  protected raceCallerWithShared(
    sharedPromise: Promise<EnsureReadyResult>,
    mode: EngineTargetMode,
    callerTimeoutMs: number,
    signal?: AbortSignal
  ): Promise<EnsureReadyResult> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError())
    }

    return new Promise<EnsureReadyResult>((resolve, reject) => {
      let settled = false
      let ownTimer: ReturnType<typeof setTimeout> | null = null

      const cleanup = () => {
        if (ownTimer !== null) {
          clearTimeout(ownTimer)
          ownTimer = null
        }
        if (signal) {
          signal.removeEventListener('abort', onAbort)
        }
      }

      const onAbort = () => {
        if (settled) return
        settled = true
        cleanup()
        reject(createAbortError())
      }

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true })
      }

      if (callerTimeoutMs < SHARED_STARTUP_HARD_TIMEOUT_MS) {
        const safeMs = Math.max(0, callerTimeoutMs)
        ownTimer = setTimeout(() => {
          ownTimer = null
          if (settled) return
          settled = true
          cleanup()
          resolve({
            ok: false,
            code: 'caller_timeout',
            error: `等待引擎切换至 ${
              mode === 'embedding' ? 'WeMM 嵌入' : '主语言'
            } 模型就绪超时（${Math.round(safeMs / 1000)}s）`
          })
        }, safeMs)
      }

      sharedPromise.then(
        res => {
          if (settled) return
          settled = true
          cleanup()
          resolve(res)
        },
        err => {
          if (settled) return
          settled = true
          cleanup()
          reject(err)
        }
      )
    })
  }

  /**
   * 确保引擎以指定的意图模式运行（'language' | 'embedding'）
   * - 'language'：主语言模型模式（用于文件分析、文本分类）
   * - 'embedding'：多模态嵌入模式（用于 Stage 5 高维修正 WeMM 向量嵌入）
   * 向下兼容壳（默认 timeoutMs = 45_000），内部统一委托零轮询 Single-Flight `ensureReady`。
   */
  public async ensureMode(
    mode: 'language' | 'embedding',
    options?: { force?: boolean; timeoutMs?: number; signal?: AbortSignal }
  ): Promise<EnsureReadyResult> {
    return this.ensureReady({
      mode,
      force: options?.force,
      timeoutMs: options?.timeoutMs ?? DEFAULT_ENSURE_MODE_TIMEOUT_MS,
      signal: options?.signal
    })
  }

  /**
   * 停止引擎侧 AI 推理服务（llama.cpp 子进程），不退出引擎应用本身
   * 对应引擎端 POST /api/engine/stop
   */
  public async stopService(): Promise<{ ok: boolean; error?: string }> {
    try {
      const res = await fetch(`${this.baseUrl}${ENGINE_SERVICE_STOP_PATH}`, {
        method: 'POST',
        signal: AbortSignal.timeout(SERVICE_ACTION_TIMEOUT_MS)
      })
      const body = (await res.json().catch(() => ({}))) as { success?: boolean; error?: string }
      const ok = res.ok && body.success !== false
      if (!ok) {
        logger.warn(
          LogCategory.SYSTEM,
          `[EngineBridge] 停止 AI 服务失败: ${body.error || res.status}`
        )
      } else {
        this.wemmFooterProjection.resetToIdle('stop')
      }
      return { ok, error: ok ? undefined : body.error || `引擎返回 ${res.status}` }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      logger.warn(LogCategory.SYSTEM, `[EngineBridge] 停止 AI 服务请求失败: ${error}`)
      return { ok: false, error }
    }
  }

  /**
   * 切换引擎计算后端（PRD-0049：引擎激活单一化）。
   * 对应引擎端 POST /api/engine/switch：写入 preferred_backend 并清除 active_engine，
   * 需随后调用 startService/stopService 重启推理服务后生效。
   * @param backend 目标后端（cuda / cuda134 / vulkan / cpu 等，与引擎列表 id/backend 一致）
   */
  public async switchBackend(backend: string): Promise<{ ok: boolean; error?: string }> {
    try {
      const res = await fetch(`${this.baseUrl}${ENGINE_SWITCH_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ backend }),
        signal: AbortSignal.timeout(STATUS_TIMEOUT_MS)
      })
      const body = (await res.json().catch(() => ({}))) as {
        success?: boolean
        error?: string
        message?: string
      }
      const ok = res.ok && body.success !== false
      if (!ok) {
        logger.warn(
          LogCategory.SYSTEM,
          `[EngineBridge] 切换后端 ${backend} 失败: ${body.error || res.status}`
        )
      } else {
        logger.debug(
          LogCategory.SYSTEM,
          `[EngineBridge] 已请求切换后端至 ${backend}（重启服务后生效）`
        )
      }
      return { ok, error: ok ? undefined : body.error || `引擎返回 ${res.status}` }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      logger.warn(LogCategory.SYSTEM, `[EngineBridge] 切换后端请求失败: ${error}`)
      return { ok: false, error }
    }
  }
}
