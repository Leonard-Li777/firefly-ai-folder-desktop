// @oss-thin-shell: Ticket 04 pre-split Omni instance adoption & bootstrap helper extracted from omni-service-launcher.ts
/**
 * OmniService 外部实例发现、同源采纳与 Anti-Fratricide / PreserveAlive 启动前决策闸
 * （由 omni-service-launcher.ts 拆分而来，保持原运行时行为与类型契约）
 */
import {
  logger,
  LogCategory,
  APP_PORTS,
  PluginPathResolver,
  ServiceDiscoveryFile,
  ServiceDiscoveryFileV1,
  isPidAlive
} from '@firefly/shared'
import { shouldForceKillBeforeRespawn } from './mount-verify-classify'
import { verifyOmniSameOrigin } from './omni-status-contract'
import { OmniService, type VerifyInstanceResult } from './omni-service'

export interface OmniVerifyOptions {
  timeoutMs: number
  internal: boolean
  userDataDir: string | null
  masterDbPath: string | null
  targetVectorsDir: string | null
}

export interface TryAdoptOrGuardParams {
  host: any
  exePath: string
  userDataDir: string | null
  dbPath: string | null
  expectedVectorsDir: string | null
  verifyOpts: OmniVerifyOptions
  /** 当为 true 时跳过发现文件与端口扫描的外部实例采纳（Pro 绑定模式由 Ticket 05 启用） */
  skipExternalAdoption?: boolean
}

export type AdoptOrGuardOutcome =
  | { action: 'adopted' }
  | { action: 'blocked_preserve_alive' }
  | { action: 'proceed_spawn' }

export async function tryAdoptOrGuardExistingOmniInstance(
  params: TryAdoptOrGuardParams
): Promise<AdoptOrGuardOutcome> {
  const {
    host,
    exePath,
    userDataDir,
    dbPath,
    expectedVectorsDir,
    verifyOpts,
    skipExternalAdoption = false
  } = params

  const completeAdoption = async (
    targetPort: number,
    verifiedData: Record<string, any> | undefined,
    headerInstanceId: string | null | undefined,
    opts: {
      isReuseAdoption: boolean
      matchedFromDiscovery: boolean
      discovered: ServiceDiscoveryFileV1 | null
      df: ServiceDiscoveryFile | null
    }
  ): Promise<AdoptOrGuardOutcome> => {
    const prevInstanceId =
      host.expectedIdentity?.instanceId ?? host.connectedTarget?.instanceId ?? null
    const adoptedPid =
      typeof verifiedData?.pid === 'number'
        ? verifiedData.pid
        : opts.isReuseAdoption
          ? opts.discovered?.pid
          : host.process?.pid
    const adoptedInstanceId = host.resolveAdoptedInstanceId(
      verifiedData,
      headerInstanceId,
      targetPort,
      opts.discovered?.instanceId
    )
    const isSameExternalInstance =
      opts.isReuseAdoption && Boolean(prevInstanceId && prevInstanceId === adoptedInstanceId)
    const version =
      typeof verifiedData?.version === 'string' && verifiedData.version
        ? verifiedData.version
        : null
    host.applyAdoptedInstanceIdentity({
      port: targetPort,
      pid: adoptedPid,
      instanceId: adoptedInstanceId,
      version
    })

    // 仅当发现文件缺失且通过验证采纳外部未写盘实例时回填发现文件
    if (
      !opts.matchedFromDiscovery &&
      opts.df &&
      !opts.discovered &&
      adoptedPid &&
      adoptedInstanceId
    ) {
      void opts.df
        .publish({
          instanceId: adoptedInstanceId,
          revision: typeof verifiedData?.revision === 'number' ? verifiedData.revision : 1,
          host: '127.0.0.1',
          port: targetPort,
          pid: adoptedPid,
          startedAt: new Date().toISOString(),
          userDataDir: userDataDir || undefined,
          capabilities: [],
          masterDbPath: dbPath || undefined,
          targetVectorsDir: expectedVectorsDir || undefined
        })
        .catch(() => {})
    }
    logger.info(
      LogCategory.SYSTEM,
      `[OmniService] 成功匹配并复用当前 Worktree 专属 Omni 服务 (Port: ${targetPort}, ${host.baseUrl})，接入 SSE 状态流`
    )
    host.restartAttempts = 0
    host.spawnedBinarySignature = host.binarySignature(exePath)
    if (!isSameExternalInstance) {
      host.lastSpawnedAt = Date.now()
    }
    host.pendingUpdateSignature = null
    host.pendingUpdateSince = 0
    host.startDevBinaryWatch()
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
    // 复用已运行实例三步串行启动链（Ticket 06）：① .txn.json 恢复 ➔ ② reloadAssets ➔ ③ 非阻断状态核验
    try {
      const { modularResourceService } = await import('../modular-resource-service')
      const rootDir = modularResourceService?.getPluginsRootDir?.() || ''
      if (rootDir) {
        const { recoverSharedVisualVocabTxns } = await import('../file-download-service')
        recoverSharedVisualVocabTxns(PluginPathResolver.getSharedDirForRoot(rootDir))
      }
    } catch {}
    await host.reloadAssets().catch(() => false)
    const reuseVerify = await host.verifyMountManifestStatus().catch(() => null)
    if (reuseVerify && !reuseVerify.ok) {
      host.lastMountValidationError = reuseVerify.error || '挂载清单核验处于降级态'
      logger.warn(
        LogCategory.SYSTEM,
        `[OmniService] 复用实例挂载核验降级（非阻断）: ${host.lastMountValidationError}`
      )
    }
    host.kickEventStreamReconnect({
      expectedTarget: {
        baseUrl: host.baseUrl,
        pid: adoptedPid,
        instanceId: adoptedInstanceId
      },
      resetFailures: true
    })
    if (opts.isReuseAdoption && !isSameExternalInstance) {
      const nextGen = ++host.currentGeneration
      host.emitInstanceChanged(nextGen)
    }
    const postReloadStatus = reuseVerify?.statusData ?? verifiedData
    if (postReloadStatus?.visualVocab) {
      host.handleStartupVisualVocabStatus({ statusData: postReloadStatus })
    }
    host.notifyReady()
    return { action: 'adopted' }
  }

  // 优先读取 userData/run/omni-config.json 零扫描复用（通过 PID 存活 + 同源校验）
  let matchedPort: number | null = null
  let matchedData: Record<string, any> | undefined
  let matchedHeaderInstanceId: string | null | undefined
  let matchedFromDiscovery = false
  const df = skipExternalAdoption ? null : (host.getDiscoveryFile?.() ?? null)
  const discovered = skipExternalAdoption ? null : (df?.read({ verifyPid: true }) ?? null)

  if (!skipExternalAdoption && discovered) {
    const dfOrigin = verifyOmniSameOrigin(
      {
        port: discovered.port,
        pid: discovered.pid,
        userDataDir: discovered.userDataDir,
        masterDbPath: discovered.masterDbPath,
        targetVectorsDir: discovered.targetVectorsDir
      },
      {
        userDataDir,
        masterDbPath: dbPath || null,
        targetVectorsDir: expectedVectorsDir
      }
    )
    if (dfOrigin.ok) {
      const verified = await host.verifyOmniInstance(discovered.port, discovered.pid, verifyOpts)
      if (verified.ok) {
        matchedPort = discovered.port
        matchedData = verified.data
        matchedHeaderInstanceId = verified.headerInstanceId
        matchedFromDiscovery = true
      }
    } else {
      logger.warn(
        LogCategory.SYSTEM,
        `[OmniService] 发现文件同源校验未通过，忽略并跳过复用: ${dfOrigin.reason}`
      )
    }
  }

  // 仅当发现文件未命中时，对 38200..=38219 执行并发单发 3000ms（0 重试）探测（彻底弃用同步端口快照）
  const scanResultByPort = new Map<number, VerifyInstanceResult>()
  if (!skipExternalAdoption && matchedPort === null) {
    const ports = Array.from({ length: APP_PORTS.MAX_ATTEMPTS }, (_, idx) => host.basePort + idx)
    const settled = await Promise.allSettled(
      ports.map(async p => ({
        port: p,
        result: await host.verifyOmniInstance(p, undefined, verifyOpts)
      }))
    )
    for (const item of settled) {
      if (item.status === 'fulfilled') {
        scanResultByPort.set(item.value.port, item.value.result)
        if (matchedPort === null && item.value.result.ok) {
          matchedPort = item.value.port
          matchedData = item.value.result.data
          matchedHeaderInstanceId = item.value.result.headerInstanceId
        }
      }
    }
  }

  if (!skipExternalAdoption && matchedPort !== null) {
    return completeAdoption(matchedPort, matchedData, matchedHeaderInstanceId, {
      isReuseAdoption: !host.hasLiveManagedProcess(),
      matchedFromDiscovery,
      discovered,
      df
    })
  }

  // —— Anti-Fratricide / PreserveAlive 严格决策闸 ——
  // 严禁 `??` 混选 PID：托管态仅取 host.process.pid，复用态仅取 host.expectedIdentity.pid
  const hasLiveChild = host.hasLiveManagedProcess()
  const probePid = hasLiveChild ? host.process?.pid : host.expectedIdentity?.pid
  const pidAlive = typeof probePid === 'number' && probePid > 0 ? isPidAlive(probePid) : false
  const withinStartupGrace = host.isWithinStartupGrace()
  const targetPort = hasLiveChild
    ? host.actualPort
    : (host.expectedIdentity?.port ?? host.actualPort)
  const prevScan = scanResultByPort.get(targetPort)
  const verifyTimedOut = prevScan?.timedOut === true
  const portRefused = prevScan?.portRefused === true
  const explicitNonTimeoutFailure = prevScan?.explicitNonTimeoutFailure === true

  if (hasLiveChild || pidAlive) {
    const allowForceKill = shouldForceKillBeforeRespawn({
      hasLiveChild,
      pidAlive,
      verifyTimedOut,
      portRefused,
      withinStartupGrace
    })

    if (!allowForceKill) {
      // 1) 启动宽限期内：改为有界轮询等待至宽限期结束
      let reprobed: VerifyInstanceResult | null = null
      if (!skipExternalAdoption || hasLiveChild) {
        if (withinStartupGrace) {
          const graceDeadline = host.lastSpawnedAt + (OmniService as any).STARTUP_GRACE_MS
          while (Date.now() < graceDeadline && !host.isIntentionalStopping) {
            if (hasLiveChild && !host.hasLiveManagedProcess()) {
              break
            }
            const attempt = await host.verifyOmniInstance(targetPort, probePid, verifyOpts)
            if (attempt.ok) {
              reprobed = attempt
              break
            }
            await new Promise(r => setTimeout(r, 300))
          }
        } else if (!explicitNonTimeoutFailure) {
          // 2) 非宽限期且未明确非超时失败：单发复探一次
          reprobed = await host.verifyOmniInstance(targetPort, probePid, verifyOpts)
        }
      }

      if (reprobed?.ok && (hasLiveChild || !skipExternalAdoption)) {
        return completeAdoption(targetPort, reprobed.data, reprobed.headerInstanceId, {
          isReuseAdoption: !hasLiveChild,
          matchedFromDiscovery: false,
          discovered,
          df
        })
      }

      // 3) 核验仍失败：严格区分存活托管子进程（PreserveFailClosed + 60s 恢复终态）与外部陈旧 PID
      if (hasLiveChild && pidAlive) {
        host.recordManagedUnhealthyFailure(false)
        host.lastMountValidationError = `PreserveFailClosed: 托管子进程仍存活 (PID=${probePid}, port=${targetPort}) 但状态核验未通`
        logger.warn(
          LogCategory.SYSTEM,
          `[OmniService] PreserveFailClosed: 托管子进程仍存活 (PID=${probePid}, port=${targetPort}) 但状态核验未通，禁止双开 spawn`
        )
        return { action: 'blocked_preserve_alive' }
      }

      // 外部陈旧 PID 无法同源核验：视为陈旧缓存跳过并走新端口 spawn（绝不 taskkill，亦绝不永久拒服）
      logger.warn(
        LogCategory.SYSTEM,
        `[OmniService] 外部复用缓存 PID=${probePid} 无法通过同源核验，清除陈旧身份并在新端口拉起托管实例`
      )
      host.expectedIdentity = null
      host.connectedTarget = null
      host.cachedVersion = null
      host.lastVerifiedAtMs = 0
    } else if (host.process && !host.process.killed) {
      // GuardedKill：若子进程物理上已失活或已退出（如原生崩溃尚未投递 close），
      // 严禁调用 forceKillProcessTree 误置 intentionalKill = true 掩盖真实 OOM/DML 崩溃；
      // 仅对确认存活且无退出码的子进程执行强杀，已死子进程仅等待 close 管道排空归因。
      const killCtx = host.currentLaunchCtx
      const processAlreadyDead =
        !pidAlive || host.process.exitCode !== null || host.process.signalCode !== null
      if (!processAlreadyDead) {
        host.forceKillProcessTree(host.process, 'doStart_guarded_kill')
      }
      await host.awaitLaunchContextClose(killCtx)
    }
  }

  return { action: 'proceed_spawn' }
}
