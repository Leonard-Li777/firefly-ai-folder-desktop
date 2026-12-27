/**
 * Deep Module 1: 生产环境四条端口 Adapter 实现
 * - LiveHostAndEngineTelemetryAdapter (TelemetryPort)
 * - OmniVaultHttpAdapter (RuntimeTargetPort)
 * - LiveProcessTreeAdapter (ProcessTreePort)
 * - LiveQueueYieldAdapter (QueueYieldPort)
 */

import { LogCategory, logger } from '@firefly/shared'
import { memoryProbe, MemoryProbe } from '../../hibernation/memory-probe'
import { processTreeManager, ProcessTreeManager } from '../../engine-bridge/process-tree-manager'
import {
  ProcessTreePort,
  QueueYieldPort,
  ResourceTelemetrySnapshot,
  RuntimeTargetPort,
  TargetEvictResult,
  TargetId,
  TelemetryDimension,
  TelemetryPort
} from '../types'

export interface ExternalTelemetryProviders {
  /** 从 firefly-ai-engine 或原生探针获取 VRAM 与可选 Windows Commit Charge */
  probeEngineHardware?: () => Promise<{
    vramFreeMb?: number | null
    vramTotalMb?: number | null
    unifiedMemory?: boolean
    commitChargeFreeMb?: number | null
    commitChargeTotalMb?: number | null
  } | null>
  /** 从 firefly-omni GET /v1/runtime/memory 获取 ORT 会话驻留快照 */
  probeOmniMemoryMb?: () => Promise<{ residentMb: number; supported: boolean } | null>
}

/**
 * 生产遥测 Adapter：
 * - RAM 统一通过 MemoryProbe 获取（禁止直调裸 os.freemem()）；
 * - VRAM / Commit Charge 异常时必须返回 freshness='unknown' 或 'unsupported'，严禁兜底为 0 误杀正常业务。
 */
// @pitfall: 遥测探测失败、超时或平台不支持时，必须保持 freeMb: null + freshness: 'unknown'|'unsupported'，
// 严禁把异常兜底为 freeVramMb = 0 或 freeRamMb = 0，否则会引发全局误驱逐风暴。
export class LiveHostAndEngineTelemetryAdapter implements TelemetryPort {
  private sampleSeq = 0
  private lastSnapshot: ResourceTelemetrySnapshot | null = null

  constructor(
    private readonly probe: MemoryProbe = memoryProbe,
    private readonly providers: ExternalTelemetryProviders = {}
  ) {}

  sampleSync(): ResourceTelemetrySnapshot | null {
    const totalMb = Math.round(this.probe.getTotalMemoryBytes() / (1024 * 1024))
    const freeMb = Math.round(this.probe.getAvailableMemoryBytes() / (1024 * 1024))
    const commitInfo = this.probe.getCommitChargeSnapshot?.() ?? null

    const snapshot: ResourceTelemetrySnapshot = {
      sampleSeq: ++this.sampleSeq,
      sampledAt: Date.now(),
      ram: {
        freeMb,
        totalMb,
        usedMb: Math.max(0, totalMb - freeMb),
        freshness: totalMb > 0 ? 'live' : 'unknown',
        source: 'memory_probe'
      },
      vram: this.lastSnapshot?.vram ?? {
        freeMb: null,
        totalMb: null,
        freshness: 'unknown',
        source: 'none'
      },
      commitCharge: commitInfo
        ? {
            freeMb: commitInfo.freeMb,
            totalMb: commitInfo.totalMb,
            freshness: commitInfo.freshness,
            source: commitInfo.source
          }
        : (this.lastSnapshot?.commitCharge ?? {
            freeMb: null,
            totalMb: null,
            freshness: 'unsupported',
            source: 'none'
          }),
      unifiedMemory: this.lastSnapshot?.unifiedMemory ?? process.platform === 'darwin',
      perTargetResidentMb: this.lastSnapshot?.perTargetResidentMb
    }
    this.lastSnapshot = snapshot
    return snapshot
  }

  async sample(): Promise<ResourceTelemetrySnapshot> {
    const totalMb = Math.round(this.probe.getTotalMemoryBytes() / (1024 * 1024))
    const freeMb = Math.round(this.probe.getAvailableMemoryBytes() / (1024 * 1024))

    let vram: TelemetryDimension = {
      freeMb: null,
      totalMb: null,
      freshness: 'unknown',
      source: 'engine_probe'
    }
    const localCommit = this.probe.getCommitChargeSnapshot?.() ?? null
    let commitCharge: TelemetryDimension = localCommit
      ? {
          freeMb: localCommit.freeMb,
          totalMb: localCommit.totalMb,
          freshness: localCommit.freshness,
          source: localCommit.source
        }
      : {
          freeMb: null,
          totalMb: null,
          freshness: 'unsupported',
          source: 'none'
        }
    let unifiedMemory = process.platform === 'darwin'

    if (this.providers.probeEngineHardware) {
      try {
        const hw = await this.providers.probeEngineHardware()
        if (hw) {
          if (typeof hw.unifiedMemory === 'boolean') {
            unifiedMemory = hw.unifiedMemory
          }
          if (
            typeof hw.vramFreeMb === 'number' &&
            typeof hw.vramTotalMb === 'number' &&
            hw.vramTotalMb > 0
          ) {
            vram = {
              freeMb: Math.max(0, hw.vramFreeMb),
              totalMb: hw.vramTotalMb,
              usedMb: Math.max(0, hw.vramTotalMb - hw.vramFreeMb),
              freshness: 'live',
              source: 'engine_hardware'
            }
          }
          if (
            typeof hw.commitChargeFreeMb === 'number' &&
            typeof hw.commitChargeTotalMb === 'number' &&
            hw.commitChargeTotalMb > 0
          ) {
            commitCharge = {
              freeMb: Math.max(0, hw.commitChargeFreeMb),
              totalMb: hw.commitChargeTotalMb,
              freshness: 'live',
              source: 'engine_commit_probe'
            }
          }
        }
      } catch {
        // 保持 unknown/unsupported，严禁写 0
      }
    }

    const perTargetResidentMb: Partial<Record<TargetId, number>> = {}
    if (this.providers.probeOmniMemoryMb) {
      try {
        const omniMem = await this.providers.probeOmniMemoryMb()
        if (omniMem && omniMem.supported) {
          perTargetResidentMb.omni_ort = omniMem.residentMb
        }
      } catch {
        // 忽略探测异常
      }
    }

    const snapshot: ResourceTelemetrySnapshot = {
      sampleSeq: ++this.sampleSeq,
      sampledAt: Date.now(),
      ram: {
        freeMb,
        totalMb,
        usedMb: Math.max(0, totalMb - freeMb),
        freshness: totalMb > 0 ? 'live' : 'unknown',
        source: 'memory_probe'
      },
      vram,
      commitCharge,
      unifiedMemory,
      perTargetResidentMb
    }
    this.lastSnapshot = snapshot
    return snapshot
  }
}

export interface OmniVaultHttpAdapterOptions {
  readonly getBaseUrl: () => string | null
  readonly getAuthToken?: () => string | null
  readonly fetchFn?: typeof fetch
  readonly evictAiEngineTarget?: (params: {
    target: TargetId
    expectedEpoch: number
    deadlineAt: number
    reason: string
  }) => Promise<TargetEvictResult>
}

/**
 * OmniSessionVault HTTP 适配层：
 * - 对接 GET /v1/runtime/memory 与 POST /v1/runtime/evict（必传 expected_epoch）；
 * - 遇到旧版 firefly-omni 返回 404 时降级标记 unsupported 并仅 warn 一次，避免日志刷屏。
 */
export class OmniVaultHttpAdapter implements RuntimeTargetPort {
  private memoryApiUnsupported = false
  private evictApiUnsupported = false

  constructor(private readonly options: OmniVaultHttpAdapterOptions) {}

  async probeTargetMemoryMb(target: TargetId): Promise<{ residentMb: number; supported: boolean }> {
    if (target !== 'omni_ort') {
      return { residentMb: 0, supported: false }
    }
    if (this.memoryApiUnsupported) {
      return { residentMb: 0, supported: false }
    }
    const baseUrl = this.options.getBaseUrl()
    if (!baseUrl) {
      return { residentMb: 0, supported: false }
    }

    const fetchImpl = this.options.fetchFn ?? fetch
    const buildHeaders = (): Record<string, string> => {
      const h: Record<string, string> = {}
      const token = this.options.getAuthToken?.() ?? process.env.FIREFLY_OMNI_TOKEN?.trim()
      if (token) h['X-Omni-Token'] = token
      return h
    }

    try {
      let resp = await fetchImpl(`${baseUrl}/v1/runtime/memory`, {
        method: 'GET',
        headers: buildHeaders()
      })
      // 幂等 GET /v1/runtime/memory 单次 401 自动重握手（Slice 2 红线）
      if (resp.status === 401) {
        resp = await fetchImpl(`${baseUrl}/v1/runtime/memory`, {
          method: 'GET',
          headers: buildHeaders()
        })
      }
      if (resp.status === 404) {
        this.memoryApiUnsupported = true
        logger.warn(
          LogCategory.SYSTEM,
          '[ResourceArbiter] Omni /v1/runtime/memory 返回 404（旧版二进制），已自动降级为 unsupported 并不再重复探测'
        )
        return { residentMb: 0, supported: false }
      }
      if (!resp.ok) {
        return { residentMb: 0, supported: false }
      }
      const data = (await resp.json()) as {
        process_rss_bytes?: number
        total_resident_mb?: number
        resident_mb?: number
      }
      const residentMb =
        typeof data.process_rss_bytes === 'number' && data.process_rss_bytes > 0
          ? Math.round(data.process_rss_bytes / (1024 * 1024))
          : Number(data.total_resident_mb ?? data.resident_mb ?? 0)
      return {
        residentMb,
        supported: true
      }
    } catch (err) {
      if (err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError') {
        throw err
      }
      return { residentMb: 0, supported: false }
    }
  }

  async evictTarget(params: {
    target: TargetId
    expectedEpoch: number
    deadlineAt: number
    reason: string
  }): Promise<TargetEvictResult> {
    if (params.target === 'inproc_ram_burst') {
      return { target: params.target, status: 'evicted', releasedMb: 0 }
    }
    if (params.target !== 'omni_ort') {
      if (this.options.evictAiEngineTarget) {
        return this.options.evictAiEngineTarget(params)
      }
      return { target: params.target, status: 'unsupported' }
    }
    if (this.evictApiUnsupported) {
      return { target: params.target, status: 'unsupported' }
    }
    const baseUrl = this.options.getBaseUrl()
    if (!baseUrl) {
      return { target: params.target, status: 'failed', error: 'omni_offline' }
    }

    const fetchImpl = this.options.fetchFn ?? fetch
    const buildHeaders = (): Record<string, string> => {
      const h: Record<string, string> = { 'Content-Type': 'application/json' }
      const token = this.options.getAuthToken?.() ?? process.env.FIREFLY_OMNI_TOKEN?.trim()
      if (token) h['X-Omni-Token'] = token
      return h
    }

    const timeoutMs = Math.max(150, params.deadlineAt - Date.now())
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()

    const requestId = `evict-${params.target}-${params.expectedEpoch}-${Date.now()}`
    const payload = JSON.stringify({
      slot_id: params.target,
      expected_epoch: params.expectedEpoch,
      request_id: requestId,
      reason: params.reason,
      deadline_ms: timeoutMs
    })

    try {
      let resp = await fetchImpl(`${baseUrl}/v1/runtime/evict`, {
        method: 'POST',
        headers: buildHeaders(),
        signal: ac.signal,
        body: payload
      })
      // 携带相同 (request_id, slot_id, expected_epoch) 的幂等驱逐单次 401 重握手
      if (resp.status === 401) {
        resp = await fetchImpl(`${baseUrl}/v1/runtime/evict`, {
          method: 'POST',
          headers: buildHeaders(),
          signal: ac.signal,
          body: payload
        })
      }
      if (resp.status === 404) {
        this.evictApiUnsupported = true
        logger.warn(
          LogCategory.SYSTEM,
          '[ResourceArbiter] Omni /v1/runtime/evict 返回 404（旧版二进制），已降级为 unsupported'
        )
        return { target: params.target, status: 'unsupported' }
      }
      if (!resp.ok && resp.status !== 409) {
        return { target: params.target, status: 'failed', error: `http_${resp.status}` }
      }
      const data = (await resp.json().catch(() => ({}))) as {
        status?: 'evicted' | 'skipped_busy' | 'already_absent' | 'epoch_mismatch' | 'failed'
        released_bytes?: number
        released_mb?: number
      }
      if (resp.status === 409 && data.status !== 'skipped_busy') {
        return {
          target: params.target,
          status: 'failed',
          error: data.status ?? 'http_409'
        }
      }
      const releasedMb =
        typeof data.released_bytes === 'number'
          ? Math.round(data.released_bytes / (1024 * 1024))
          : (data.released_mb ?? 0)
      const normalizedStatus =
        data.status === 'already_absent'
          ? 'evicted'
          : data.status === 'epoch_mismatch'
            ? 'failed'
            : (data.status ?? 'evicted')
      return {
        target: params.target,
        status: normalizedStatus,
        releasedMb
      }
    } catch (err: any) {
      return {
        target: params.target,
        status: 'failed',
        error: err?.name === 'AbortError' ? 'timeout' : String(err?.message ?? err)
      }
    } finally {
      clearTimeout(timer)
    }
  }
}

/**
 * 进程树强杀生产 Adapter：委派给 Slice 0 加固后的 ProcessTreeManager，严禁触碰 inproc_ram_burst
 */
export class LiveProcessTreeAdapter implements ProcessTreePort {
  constructor(private readonly manager: ProcessTreeManager = processTreeManager) {}

  async terminateTargetTree(
    target: TargetId,
    _deadlineAt: number
  ): Promise<'killed' | 'no_handle' | 'unknown'> {
    if (target === 'inproc_ram_burst') {
      return 'no_handle'
    }
    const processTargetId = target === 'omni_ort' ? 'firefly-omni' : 'firefly-ai-engine'
    const identity = this.manager.currentIdentity(processTargetId)
    if (!identity) {
      return 'no_handle'
    }
    return this.manager.forceKillOldGeneration(
      processTargetId,
      identity.generation,
      identity.treeHandle
    )
  }
}

/**
 * 队列让路生产 Adapter：维护单调 evalEpoch 并同步通知已注册的后台回填队列协调器
 */
export class LiveQueueYieldAdapter implements QueueYieldPort {
  private evalEpoch = 1
  private readonly listeners = new Set<(epoch: number, reason: string, active: boolean) => void>()

  subscribe(listener: (epoch: number, reason: string, active: boolean) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  yieldBackgroundQueues(reason: string): number {
    this.evalEpoch += 1
    for (const listener of this.listeners) {
      try {
        listener(this.evalEpoch, reason, true)
      } catch {
        // 忽略单个监听器异常
      }
    }
    return this.evalEpoch
  }

  clearBackgroundPressure(reason = 'pressure_cleared'): void {
    for (const listener of this.listeners) {
      try {
        listener(this.evalEpoch, reason, false)
      } catch {
        // 忽略单个监听器异常
      }
    }
  }

  getCurrentEvalEpoch(): number {
    return this.evalEpoch
  }
}
