/**
 * Deep Module 1: 生产环境四条端口 Adapter 实现
 * - LiveHostAndEngineTelemetryAdapter (TelemetryPort)
 * - OmniVaultHttpAdapter (RuntimeTargetPort)
 * - LiveProcessTreeAdapter (ProcessTreePort)
 * - LiveQueueYieldAdapter (QueueYieldPort)
 */

import { LogCategory, logger } from '@firefly/shared'
import { extractPluginIdFromTarget, isPluginTargetId } from '@pro'
import { memoryProbe, MemoryProbe } from '../../hibernation/memory-probe'
import { processTreeManager, ProcessTreeManager } from '../../engine-bridge/process-tree-manager'
import {
  HostSystemTelemetry,
  PerAdapterVramTelemetry,
  ProcessTreePort,
  QueueYieldPort,
  ResourceTelemetrySnapshot,
  RuntimeTargetPort,
  TargetEvictResult,
  TargetId,
  TelemetryDimension,
  TelemetryPort,
  UmaStatus
} from '../types'

/**
 * Spec v1.6.3 §3.2 槽位点号别名 -> 运行时下划线槽位 ID 规范映射表
 */
export const VAULT_SLOT_ALIAS_TO_RUNTIME_ID: Readonly<Record<string, string>> = {
  'gemma.text_embedder': 'gemma_text',
  'gemma.multimodal_text_projector': 'gemma_multimodal_text',
  'gemma.vision_encoder': 'gemma_vision',
  'gemma.vision_aux_heads': 'vision_gemma_aux',
  'decision.student_cpu': 'decision_student_cpu',
  'vision.nsfw': 'vision_nsfw',
  'vision.nsfw_mobilenetv2': 'vision_nsfw',
  'text.nsfw_l3': 'text_nsfw_l3',
  'bekko.text_embedder': 'text_bekko',
  'magika.detector': 'vision_magika',
  'pocket.cpu_generator': 'llm_pocket_cpu',
  'm5.tts': 'audio_m5_tts',
  'moss.tts': 'audio_moss_tts'
}

/**
 * 统一规范化 OmniSessionVault 槽位 ID（对齐点号逻辑名与下划线运行时注册 ID）
 */
export function normalizeVaultSlotId(rawId: string): string {
  const trimmed = String(rawId ?? '').trim()
  if (!trimmed) return ''
  return VAULT_SLOT_ALIAS_TO_RUNTIME_ID[trimmed] ?? trimmed
}

export interface OmniVaultSlotSnapshotWire {
  slot_id: string
  tier: string
  ep: string
  state: 'absent' | 'loading' | 'ready' | 'evicting'
  epoch: number
  strong_refs: number
  last_used_ms: number
  approx_mb: number
  can_evict: boolean
  protected_by?: string
}

export interface OmniHostSystemWire {
  platform?: string
  // 兼容 Rust HostSystemMemorySnapshot (ram_total_mb / ram_available_mb / commit_total_mb / unified_memory)
  // 与历史 TS 契约别名 (total_ram_mb / available_ram_mb / commit_limit_mb / global_unified_memory)
  ram_total_mb?: number
  ram_available_mb?: number
  total_ram_mb?: number
  available_ram_mb?: number
  commit_total_mb?: number | null
  commit_limit_mb?: number | null
  commit_used_mb?: number | null
  commit_free_mb?: number | null
  per_adapter_vram?: Array<{
    adapter_index?: number
    name: string
    luid: string
    dedicated_total_mb: number
    dedicated_used_mb?: number | null
    dedicated_free_mb?: number | null
    shared_total_mb?: number
    shared_system_mb?: number
    uma_status: UmaStatus
    is_discrete?: boolean
  }>
  unified_memory?: boolean
  global_unified_memory?: boolean
}

export interface OmniRuntimeMemoryResponse {
  process_rss_bytes?: number
  total_resident_mb?: number
  resident_mb?: number
  sample_epoch?: number
  sampled_at_ms?: number
  in_flight_requests?: number
  slots?: OmniVaultSlotSnapshotWire[]
  host_system?: OmniHostSystemWire | null
}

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
  /** 从 firefly-omni GET /v1/runtime/memory 获取全平台系统内存与多适配器 LUID 探针 */
  probeOmniHostSystem?: () => Promise<HostSystemTelemetry | null>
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
    let totalMb = Math.round(this.probe.getTotalMemoryBytes() / (1024 * 1024))
    let freeMb = Math.round(this.probe.getAvailableMemoryBytes() / (1024 * 1024))
    let ramSource = process.platform === 'darwin' ? 'macos_freemem_hint' : 'memory_probe'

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
    let hostSystem: HostSystemTelemetry | undefined

    if (this.providers.probeOmniHostSystem) {
      try {
        const host = await this.providers.probeOmniHostSystem()
        if (host) {
          hostSystem = host
          unifiedMemory = host.globalUnifiedMemory
          if (
            typeof host.totalRamMb === 'number' &&
            host.totalRamMb > 0 &&
            typeof host.availableRamMb === 'number' &&
            host.availableRamMb >= 0
          ) {
            totalMb = host.totalRamMb
            // macOS 下优先使用原生 vm_statistics64 可用内存，os.freemem() 仅作提示不触发误杀
            freeMb = host.availableRamMb
            ramSource = `omni_host_${host.platform}`
          }
          if (
            typeof host.commitFreeMb === 'number' &&
            typeof host.commitLimitMb === 'number' &&
            host.commitLimitMb > 0
          ) {
            commitCharge = {
              freeMb: Math.max(0, host.commitFreeMb),
              totalMb: host.commitLimitMb,
              usedMb: host.commitUsedMb ?? Math.max(0, host.commitLimitMb - host.commitFreeMb),
              freshness: 'live',
              source: 'omni_host_commit'
            }
          }
          // 多 dGPU 时按最小可用显存保守上报；纯 UMA 跳过独立 VRAM
          if (!host.globalUnifiedMemory && host.perAdapterVram.length > 0) {
            const discreteLive = host.perAdapterVram.filter(
              a =>
                a.umaStatus === 'confirmed_discrete' &&
                a.dedicatedTotalMb > 0 &&
                typeof a.dedicatedUsedMb === 'number'
            )
            if (discreteLive.length > 0) {
              const worst = discreteLive.reduce((acc, cur) => {
                const curFree = Math.max(0, cur.dedicatedTotalMb - (cur.dedicatedUsedMb ?? 0))
                const accFree = Math.max(0, acc.dedicatedTotalMb - (acc.dedicatedUsedMb ?? 0))
                return curFree < accFree ? cur : acc
              })
              const used = worst.dedicatedUsedMb ?? 0
              vram = {
                freeMb: Math.max(0, worst.dedicatedTotalMb - used),
                totalMb: worst.dedicatedTotalMb,
                usedMb: used,
                freshness: 'live',
                source: `omni_dxgi_pdh:${worst.luid}`
              }
            }
          }
        }
      } catch {
        // 保持回退态，严禁写 0
      }
    }

    if (this.providers.probeEngineHardware) {
      try {
        const hw = await this.providers.probeEngineHardware()
        if (hw) {
          if (typeof hw.unifiedMemory === 'boolean' && !hostSystem) {
            unifiedMemory = hw.unifiedMemory
          }
          if (
            vram.freshness !== 'live' &&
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
            commitCharge.freshness !== 'live' &&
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

    // macOS 若未能从原生探针获取真实可用内存，os.freemem() 仅作提示（freshness='unsupported'），避免把 macOS 页缓存误判为 OOM
    const ramFreshness =
      process.platform === 'darwin' && ramSource === 'macos_freemem_hint'
        ? 'unsupported'
        : totalMb > 0
          ? 'live'
          : 'unknown'

    const snapshot: ResourceTelemetrySnapshot = {
      sampleSeq: ++this.sampleSeq,
      sampledAt: Date.now(),
      ram: {
        freeMb,
        totalMb,
        usedMb: Math.max(0, totalMb - freeMb),
        freshness: ramFreshness,
        source: ramSource
      },
      vram,
      commitCharge,
      unifiedMemory,
      hostSystem,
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
  private lastOmniInstanceId: string | null = null
  private lastMemorySnapshot: OmniRuntimeMemoryResponse | null = null

  constructor(private readonly options: OmniVaultHttpAdapterOptions) {}

  /**
   * 仅当 Omni 进程重启、新实例握手或响应头 X-Omni-Instance-Id 变化时复位熔断位；
   * 严禁以 /v1/runtime/memory 返回 200 复位 evictApiUnsupported。
   */
  resetCircuitForNewInstance(newInstanceId?: string | null): void {
    this.memoryApiUnsupported = false
    this.evictApiUnsupported = false
    this.lastMemorySnapshot = null
    if (typeof newInstanceId === 'string' && newInstanceId.trim()) {
      this.lastOmniInstanceId = newInstanceId.trim()
    } else {
      this.lastOmniInstanceId = null
    }
  }

  isEvictApiUnsupported(): boolean {
    return this.evictApiUnsupported
  }

  private observeInstanceHeader(resp: Response): void {
    const instId = resp.headers?.get?.('x-omni-instance-id')?.trim()
    if (!instId) return
    if (this.lastOmniInstanceId === null) {
      this.lastOmniInstanceId = instId
    } else if (this.lastOmniInstanceId !== instId) {
      this.lastOmniInstanceId = instId
      this.memoryApiUnsupported = false
      this.evictApiUnsupported = false
    }
  }

  private buildHeaders(withJson = false): Record<string, string> {
    const h: Record<string, string> = withJson ? { 'Content-Type': 'application/json' } : {}
    const token = this.options.getAuthToken?.() ?? process.env.FIREFLY_OMNI_TOKEN?.trim()
    if (token) h['X-Omni-Token'] = token
    return h
  }

  async fetchRuntimeMemorySnapshot(): Promise<OmniRuntimeMemoryResponse | null> {
    if (this.memoryApiUnsupported) {
      return null
    }
    const baseUrl = this.options.getBaseUrl()
    if (!baseUrl) {
      return null
    }
    const fetchImpl = this.options.fetchFn ?? fetch
    try {
      let resp = await fetchImpl(`${baseUrl}/v1/runtime/memory`, {
        method: 'GET',
        headers: this.buildHeaders(false)
      })
      if (resp.status === 401) {
        resp = await fetchImpl(`${baseUrl}/v1/runtime/memory`, {
          method: 'GET',
          headers: this.buildHeaders(false)
        })
      }
      // 注意：先观察实例头（仅在实例 ID 变更时复位熔断；同实例 200 绝不复位 evictApiUnsupported）
      this.observeInstanceHeader(resp)
      if (resp.status === 404) {
        this.memoryApiUnsupported = true
        logger.warn(
          LogCategory.SYSTEM,
          '[ResourceArbiter] Omni /v1/runtime/memory 返回 404（旧版二进制），已自动降级为 unsupported 并不再重复探测'
        )
        return null
      }
      if (!resp.ok) {
        return null
      }
      const data = (await resp.json()) as OmniRuntimeMemoryResponse
      this.lastMemorySnapshot = data
      return data
    } catch (err) {
      if (err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError') {
        throw err
      }
      return null
    }
  }

  async probeHostSystemTelemetry(): Promise<HostSystemTelemetry | null> {
    const snap = await this.fetchRuntimeMemorySnapshot()
    const wire = snap?.host_system
    if (!wire) return null
    const perAdapterVram: PerAdapterVramTelemetry[] = Array.isArray(wire.per_adapter_vram)
      ? wire.per_adapter_vram.map((a, idx) => ({
          adapterIndex: typeof a.adapter_index === 'number' ? a.adapter_index : idx,
          name: a.name,
          luid: a.luid,
          dedicatedTotalMb: a.dedicated_total_mb,
          dedicatedUsedMb:
            typeof a.dedicated_used_mb === 'number'
              ? a.dedicated_used_mb
              : typeof a.dedicated_free_mb === 'number'
                ? Math.max(0, a.dedicated_total_mb - a.dedicated_free_mb)
                : null,
          sharedSystemMb: a.shared_system_mb ?? a.shared_total_mb ?? 0,
          umaStatus: a.uma_status,
          isDiscrete:
            typeof a.is_discrete === 'boolean'
              ? a.is_discrete
              : a.uma_status === 'confirmed_discrete'
        }))
      : []
    const totalRamMb = wire.total_ram_mb ?? wire.ram_total_mb ?? 0
    const availableRamMb = wire.available_ram_mb ?? wire.ram_available_mb ?? 0
    const commitLimitMb = wire.commit_limit_mb ?? wire.commit_total_mb ?? null
    const commitFreeMb = wire.commit_free_mb ?? null
    const commitUsedMb =
      wire.commit_used_mb ??
      (typeof commitLimitMb === 'number' && typeof commitFreeMb === 'number'
        ? Math.max(0, commitLimitMb - commitFreeMb)
        : null)
    const globalUnifiedMemory = Boolean(wire.global_unified_memory ?? wire.unified_memory ?? false)
    return {
      platform: wire.platform ?? process.platform,
      totalRamMb,
      availableRamMb,
      commitLimitMb,
      commitUsedMb,
      commitFreeMb,
      perAdapterVram,
      globalUnifiedMemory
    }
  }

  async probeTargetMemoryMb(target: TargetId): Promise<{ residentMb: number; supported: boolean }> {
    if (target !== 'omni_ort') {
      return { residentMb: 0, supported: false }
    }
    const data = await this.fetchRuntimeMemorySnapshot()
    if (!data) {
      return { residentMb: 0, supported: false }
    }
    const residentMb =
      typeof data.process_rss_bytes === 'number' && data.process_rss_bytes > 0
        ? Math.round(data.process_rss_bytes / (1024 * 1024))
        : Number(data.total_resident_mb ?? data.resident_mb ?? 0)
    return {
      residentMb,
      supported: true
    }
  }

  /**
   * 对单个指定槽位发起 POST /v1/runtime/evict（区分结构化 404 already_absent 与裸 404 unsupported）
   */
  async evictSlotDirect(params: {
    slotId: string
    expectedEpoch: number
    deadlineAt: number
    reason: string
    forceTopology?: boolean
    allowedSlotIds?: readonly string[]
  }): Promise<TargetEvictResult> {
    if (this.evictApiUnsupported) {
      return { target: 'omni_ort', status: 'unsupported' }
    }
    const baseUrl = this.options.getBaseUrl()
    if (!baseUrl) {
      return { target: 'omni_ort', status: 'failed', error: 'omni_offline' }
    }

    const normalizedSlotId = normalizeVaultSlotId(params.slotId)
    const fetchImpl = this.options.fetchFn ?? fetch
    const timeoutMs = Math.max(150, params.deadlineAt - Date.now())
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()

    const requestId = `evict-${normalizedSlotId}-${params.expectedEpoch}-${Date.now()}`
    const bodyObj: Record<string, unknown> = {
      slot_id: normalizedSlotId,
      expected_epoch: params.expectedEpoch,
      request_id: requestId,
      reason: params.reason,
      deadline_ms: timeoutMs
    }
    if (params.forceTopology) {
      bodyObj.force_topology = true
      bodyObj.allowed_slot_ids = (params.allowedSlotIds ?? []).map(normalizeVaultSlotId)
    }
    const payload = JSON.stringify(bodyObj)

    try {
      let resp = await fetchImpl(`${baseUrl}/v1/runtime/evict`, {
        method: 'POST',
        headers: this.buildHeaders(true),
        signal: ac.signal,
        body: payload
      })
      if (resp.status === 401) {
        resp = await fetchImpl(`${baseUrl}/v1/runtime/evict`, {
          method: 'POST',
          headers: this.buildHeaders(true),
          signal: ac.signal,
          body: payload
        })
      }
      this.observeInstanceHeader(resp)

      if (resp.status === 404) {
        const parsed = (await resp.json().catch(() => null)) as {
          slot_id?: string
          status?: string
        } | null
        // 仅当结构化 404 JSON 同时含匹配 slot_id 与 status === 'not_found' 时映射为 already_absent
        if (
          parsed &&
          parsed.status === 'not_found' &&
          typeof parsed.slot_id === 'string' &&
          normalizeVaultSlotId(parsed.slot_id) === normalizedSlotId
        ) {
          return { target: 'omni_ort', status: 'already_absent', releasedMb: 0 }
        }
        // 非结构化裸 404 才熔断 evictApiUnsupported
        this.evictApiUnsupported = true
        logger.warn(
          LogCategory.SYSTEM,
          '[ResourceArbiter] Omni /v1/runtime/evict 返回裸 404（旧版二进制），已熔断为 unsupported（等待实例切换复位）'
        )
        return { target: 'omni_ort', status: 'unsupported' }
      }

      if (!resp.ok && resp.status !== 409) {
        return { target: 'omni_ort', status: 'failed', error: `http_${resp.status}` }
      }
      const data = (await resp.json().catch(() => ({}))) as {
        status?: 'evicted' | 'skipped_busy' | 'already_absent' | 'epoch_mismatch' | 'failed'
        released_bytes?: number
        released_mb?: number
      }
      if (resp.status === 409 && data.status !== 'skipped_busy') {
        return {
          target: 'omni_ort',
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
          ? 'already_absent'
          : data.status === 'epoch_mismatch'
            ? 'failed'
            : (data.status ?? 'evicted')
      return {
        target: 'omni_ort',
        status: normalizedStatus,
        releasedMb
      }
    } catch (err: any) {
      return {
        target: 'omni_ort',
        status: 'failed',
        error: err?.name === 'AbortError' ? 'timeout' : String(err?.message ?? err)
      }
    } finally {
      clearTimeout(timer)
    }
  }

  async evictTarget(params: {
    target: TargetId
    expectedEpoch: number
    deadlineAt: number
    reason: string
    deficitMb?: number
    forceTopology?: boolean
    allowedSlotIds?: readonly string[]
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

    // 若调用方拉取不到槽位快照（如旧测试直接拦截 /v1/runtime/evict），回退到单次直调
    const snap = await this.fetchRuntimeMemorySnapshot()
    const rawSlots = snap?.slots
    if (!Array.isArray(rawSlots) || rawSlots.length === 0) {
      return this.evictSlotDirect({
        slotId: params.target,
        expectedEpoch: params.expectedEpoch,
        deadlineAt: params.deadlineAt,
        reason: params.reason,
        forceTopology: params.forceTopology,
        allowedSlotIds: params.allowedSlotIds
      })
    }

    // 按 Spec §2.1.1：仅选 (tier2|tier3) && ready && can_evict && strong_refs === 0；
    // tier3 优先于 tier2，同 tier 按 last_used_ms 升序逐槽驱逐，满足缺口即止。
    const tierOrder = (tier: string): number => (tier === 'tier3' ? 0 : tier === 'tier2' ? 1 : 99)
    const candidates = rawSlots
      .filter(
        s =>
          (s.tier === 'tier2' || s.tier === 'tier3') &&
          s.state === 'ready' &&
          s.can_evict === true &&
          s.strong_refs === 0
      )
      .sort((a, b) => {
        const td = tierOrder(a.tier) - tierOrder(b.tier)
        if (td !== 0) return td
        return a.last_used_ms - b.last_used_ms
      })

    if (candidates.length === 0) {
      return { target: params.target, status: 'skipped_busy', releasedMb: 0 }
    }

    let totalReleasedMb = 0
    let evictedCount = 0
    let sawAlreadyAbsent = false
    const deficitMb =
      typeof params.deficitMb === 'number' && params.deficitMb > 0 ? params.deficitMb : 0

    for (const slot of candidates) {
      if (Date.now() >= params.deadlineAt) break
      const res = await this.evictSlotDirect({
        slotId: slot.slot_id,
        expectedEpoch: slot.epoch,
        deadlineAt: params.deadlineAt,
        reason: params.reason,
        forceTopology: params.forceTopology,
        allowedSlotIds: params.allowedSlotIds
      })
      if (res.status === 'unsupported') {
        return res
      }
      if (res.status === 'evicted') {
        evictedCount += 1
        totalReleasedMb += res.releasedMb ?? slot.approx_mb ?? 0
        if (deficitMb > 0 && totalReleasedMb >= deficitMb) {
          break
        }
      } else if (res.status === 'already_absent') {
        sawAlreadyAbsent = true
        // 结构化 404 映射 already_absent，重采快照后继续下一候选
        await this.fetchRuntimeMemorySnapshot().catch(() => null)
      }
    }

    if (evictedCount > 0) {
      return { target: params.target, status: 'evicted', releasedMb: totalReleasedMb }
    }
    if (sawAlreadyAbsent) {
      return { target: params.target, status: 'already_absent', releasedMb: 0 }
    }
    return { target: params.target, status: 'skipped_busy', releasedMb: 0 }
  }
}

export type PluginPreemptHandler = (
  pluginId: string,
  reason: string
) => Promise<'killed' | 'no_handle' | 'unknown'>

let registeredPluginPreemptHandler: PluginPreemptHandler | null = null

/**
 * 依赖反转注册插件抢占处理器（由 plugin-process-manager 模块单向注入），
 * 严禁 live-adapters 反向静态 import plugin-process-manager 形成 Rollup 打包环与 TDZ 崩溃。
 */
export function registerPluginPreemptHandler(handler: PluginPreemptHandler | null): void {
  registeredPluginPreemptHandler = handler
}

export interface LiveProcessTreeAdapterOptions {
  /** 优先走 OmniSessionVault 槽级驱逐，避免误杀共享进程兄弟目标 */
  evictOmniVaultSlot?: (
    deadlineAt: number
  ) => Promise<'evicted' | 'already_absent' | 'skipped_busy' | 'unsupported' | 'failed'>
  /** 优先走 POST /api/model-broker/stop-translation 停止翻译模型（404 优雅回退，409 skipped_busy 严禁穿透强杀） */
  stopAiEngineTranslation?: (
    deadlineAt: number
  ) => Promise<'stopped' | 'already_absent' | 'skipped_busy' | 'not_found' | 'failed'>
  /** 插件目标直连 PluginProcessManager / PluginHost.preemptTerminate() */
  preemptPlugin?: (pluginId: string, reason: string) => Promise<'killed' | 'no_handle' | 'unknown'>
  /** 检查同一物理进程下是否存在活跃兄弟目标（存在时严禁盲杀整进程） */
  hasActiveSiblingTargets?: (
    processTargetId: 'firefly-omni' | 'firefly-ai-engine',
    excludingTarget: TargetId
  ) => boolean
}

/**
 * 进程树强杀生产 Adapter（Ticket 04 / Spec §2.5.1 目标级优先抢占升级梯）：
 * 1. inproc_ram_burst：严禁强杀；
 * 2. plugin:*：直连 PluginProcessManager.preemptTerminate()，绝不误伤主引擎；
 * 3. omni_ort：优先走 Vault 槽级驱逐；
 * 4. ai_engine_mt：优先走 /api/model-broker/stop-translation（404 优雅回退）；
 * 5. 仅当无活跃兄弟目标共享进程或优雅卸载失败且确认超时时才升级整进程强杀。
 */
export class LiveProcessTreeAdapter implements ProcessTreePort {
  constructor(
    private readonly manager: ProcessTreeManager = processTreeManager,
    private readonly options: LiveProcessTreeAdapterOptions = {}
  ) {}

  async terminateTargetTree(
    target: TargetId,
    deadlineAt: number
  ): Promise<'killed' | 'no_handle' | 'unknown'> {
    if (target === 'inproc_ram_burst') {
      return 'no_handle'
    }

    // 1. 动态插件目标：直连插件宿主零毒药抢占，绝不触碰主引擎进程
    if (isPluginTargetId(target)) {
      const pluginId = extractPluginIdFromTarget(target)
      if (!pluginId) return 'no_handle'
      if (this.options.preemptPlugin) {
        return this.options.preemptPlugin(pluginId, 'arbiter_preempted')
      }
      if (registeredPluginPreemptHandler) {
        return registeredPluginPreemptHandler(pluginId, 'arbiter_preempted')
      }
      return 'no_handle'
    }

    // 2. omni_ort：优先走 Vault 槽级驱逐（仅 unsupported 且无活跃兄弟时才允许回退整进程终止）
    if (target === 'omni_ort' && this.options.evictOmniVaultSlot) {
      const vaultRes = await this.options
        .evictOmniVaultSlot(deadlineAt)
        .catch(() => 'failed' as const)
      if (vaultRes === 'evicted' || vaultRes === 'already_absent') {
        return 'killed'
      }
      if (vaultRes === 'skipped_busy' || vaultRes === 'failed') {
        return 'unknown'
      }
    }

    // 3. ai_engine_mt：优先走 stop-translation 端点（409/reclaimed=false/瞬态失败均禁强杀；仅 404 旧版无活跃兄弟时优雅回退）
    if (target === 'ai_engine_mt' && this.options.stopAiEngineTranslation) {
      const mtRes = await this.options
        .stopAiEngineTranslation(deadlineAt)
        .catch(() => 'failed' as const)
      if (mtRes === 'stopped' || mtRes === 'already_absent') {
        return 'killed'
      }
      if (mtRes === 'skipped_busy' || mtRes === 'failed') {
        return 'unknown'
      }
    }

    let processTargetId: 'firefly-omni' | 'firefly-ai-engine'
    switch (target) {
      case 'omni_ort':
        processTargetId = 'firefly-omni'
        break
      case 'ai_engine_llm':
      case 'ai_engine_mt':
      case 'ai_engine_wemm':
        processTargetId = 'firefly-ai-engine'
        break
      default:
        return 'no_handle'
    }
    if (this.options.hasActiveSiblingTargets?.(processTargetId, target)) {
      return 'unknown'
    }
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
