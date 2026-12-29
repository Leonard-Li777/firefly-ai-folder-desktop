/**
 * Deep Module 1: ResourceArbiter 统一导出与全局单例
 */

export * from './types'
export * from './lease-ledger'
export * from './hibernation-policy-scheduler'
export * from './resource-arbiter'
export * from './adapters/live-adapters'
export * from './adapters/fake-adapters'

import { LogCategory, logger } from '@firefly/shared'
import {
  LiveHostAndEngineTelemetryAdapter,
  LiveProcessTreeAdapter,
  LiveQueueYieldAdapter,
  OmniVaultHttpAdapter
} from './adapters/live-adapters'
import { ResourceArbiter } from './resource-arbiter'

export interface OmniEndpointProvider {
  getBaseUrl?: () => string | null | undefined
  getOmniToken?: () => string | null | undefined
}

export interface EngineEndpointProvider {
  getBaseUrl?: () => string | null | undefined
}

let omniEndpointProvider: OmniEndpointProvider | null = null
let engineEndpointProvider: EngineEndpointProvider | null = null

export function registerOmniEndpointProvider(provider: OmniEndpointProvider): void {
  omniEndpointProvider = provider
}

export function registerEngineEndpointProvider(provider: EngineEndpointProvider): void {
  engineEndpointProvider = provider
}

function resolveAiEngineBaseUrl(): string {
  try {
    const url = engineEndpointProvider?.getBaseUrl?.()?.trim()
    if (url) return url.replace(/\/+$/, '')
  } catch {
    // ignore in isolated unit tests
  }
  const envUrl = process.env.FIREFLY_AI_ENGINE_URL?.trim()
  if (envUrl) return envUrl.replace(/\/+$/, '')
  return 'http://127.0.0.1:18765'
}

export const liveQueueYieldAdapter = new LiveQueueYieldAdapter()
export const liveOmniVaultAdapter = new OmniVaultHttpAdapter({
  getBaseUrl: () => {
    try {
      const url = omniEndpointProvider?.getBaseUrl?.()?.trim()
      if (url) return url
    } catch {
      // ignore in isolated unit tests
    }
    return process.env.FIREFLY_OMNI_URL?.trim() || null
  },
  getAuthToken: () => {
    try {
      const token = omniEndpointProvider?.getOmniToken?.()?.trim()
      if (token) return token
    } catch {
      // ignore in isolated unit tests
    }
    return process.env.FIREFLY_OMNI_TOKEN?.trim() || null
  },
  evictAiEngineTarget: async ({ target, deadlineAt }) => {
    const endpoint =
      target === 'ai_engine_llm'
        ? '/api/engine/stop'
        : target === 'ai_engine_wemm'
          ? '/api/wemm/focus/release'
          : target === 'ai_engine_mt'
            ? '/api/model-broker/stop-translation'
            : null
    if (!endpoint) return { target, status: 'unsupported', releasedMb: 0 }
    const ac = new AbortController()
    const timer = setTimeout(
      () => ac.abort(),
      Math.max(500, Math.min(8_000, deadlineAt - Date.now()))
    )
    try {
      const resp = await globalThis.fetch(`${resolveAiEngineBaseUrl()}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: ac.signal
      })
      if (resp.status === 404) return { target, status: 'unsupported', releasedMb: 0 }
      if (resp.status === 409) return { target, status: 'skipped_busy', releasedMb: 0 }
      if (!resp.ok) return { target, status: 'failed', releasedMb: 0 }
      if (target === 'ai_engine_mt') {
        const data = (await resp.json().catch(() => null)) as {
          reclaimed?: boolean
          stopped?: boolean
        } | null
        if (data?.reclaimed === false) return { target, status: 'skipped_busy', releasedMb: 0 }
        if (data?.stopped === false) return { target, status: 'already_absent', releasedMb: 0 }
      }
      return { target, status: 'evicted', releasedMb: 0 }
    } catch {
      return { target, status: 'failed', releasedMb: 0 }
    } finally {
      clearTimeout(timer)
    }
  }
})
export const liveProcessTreeAdapter = new LiveProcessTreeAdapter(undefined, {
  evictOmniVaultSlot: async deadlineAt => {
    const res = await liveOmniVaultAdapter.evictTarget('omni_ort', {
      reason: 'arbiter_preempt',
      deadlineAt
    })
    if (res.status === 'evicted') return 'evicted'
    if (res.status === 'already_absent') return 'already_absent'
    if (res.status === 'skipped_busy') return 'skipped_busy'
    if (res.status === 'unsupported') return 'unsupported'
    return 'failed'
  },
  stopAiEngineTranslation: async deadlineAt => {
    const remainingMs = deadlineAt - Date.now()
    if (remainingMs <= 0) return 'failed'
    const timeoutMs = Math.max(500, Math.min(8_000, remainingMs))
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), timeoutMs)
    try {
      const resp = await globalThis.fetch(
        `${resolveAiEngineBaseUrl()}/api/model-broker/stop-translation`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: ac.signal
        }
      )
      if (resp.status === 404) return 'not_found'
      if (resp.status === 409) return 'skipped_busy'
      if (!resp.ok) return 'failed'
      const data = (await resp.json().catch(() => null)) as {
        reclaimed?: boolean
        stopped?: boolean
      } | null
      if (data?.reclaimed === true) {
        return data.stopped === false ? 'already_absent' : 'stopped'
      }
      // reclaimed === false 时按未回收处理，严禁穿透强杀整进程
      if (data?.reclaimed === false) {
        return 'skipped_busy'
      }
      return 'failed'
    } catch {
      return 'failed'
    } finally {
      clearTimeout(timer)
    }
  },
  hasActiveSiblingTargets: (processTargetId, excludingTarget) => {
    // 当前 firefly-omni 进程仅承载 omni_ort 单一顶层目标（内部多模型槽位统一经 OmniSessionVault 槽级驱逐）；
    // firefly-ai-engine 进程共享 ai_engine_llm / ai_engine_mt / ai_engine_wemm 三个兄弟目标。
    const siblingSet =
      processTargetId === 'firefly-omni'
        ? new Set<string>(['omni_ort'])
        : new Set<string>(['ai_engine_llm', 'ai_engine_mt', 'ai_engine_wemm'])
    const snap = resourceArbiter.snapshot()
    const hasLeaseSibling = snap.activeLeases.some(
      lease =>
        lease.state !== 'released' &&
        lease.targets.some(t => t !== excludingTarget && siblingSet.has(t))
    )
    if (hasLeaseSibling) return true
    return snap.residencies.some(
      r => r.target !== excludingTarget && siblingSet.has(r.target) && r.state !== 'absent'
    )
  }
})
export const liveTelemetryAdapter = new LiveHostAndEngineTelemetryAdapter(undefined, {
  probeOmniMemoryMb: () => liveOmniVaultAdapter.probeTargetMemoryMb('omni_ort'),
  probeOmniHostSystem: () => liveOmniVaultAdapter.probeHostSystemTelemetry()
})

// Post-v1.8 切入 enforced 默认模式；仅当显式配置 FIREFLY_RESOURCE_ARBITER_MODE=shadow 时退回观测模式
const defaultShadowMode = process.env.FIREFLY_RESOURCE_ARBITER_MODE === 'shadow'

export const resourceArbiter = new ResourceArbiter({
  telemetryPort: liveTelemetryAdapter,
  runtimeTargetPort: liveOmniVaultAdapter,
  processTreePort: liveProcessTreeAdapter,
  queueYieldPort: liveQueueYieldAdapter,
  auditLogger: {
    log: entry => {
      try {
        const eventName = typeof entry.event === 'string' ? entry.event : 'audit'
        let serialized: string
        try {
          serialized = JSON.stringify(entry)
        } catch {
          serialized = `{event:${eventName}}`
        }
        if (
          eventName === 'lease_admitted' ||
          eventName === 'lease_rejected' ||
          eventName === 'shadow_would_reject' ||
          eventName === 'preempt_evict' ||
          eventName === 'pressure_changed'
        ) {
          logger.info(LogCategory.SYSTEM, `[ResourceArbiter] ${eventName}: ${serialized}`)
        } else {
          logger.debug(LogCategory.SYSTEM, `[ResourceArbiter] ${eventName}: ${serialized}`)
        }
      } catch {
        // 审计日志异常绝不阻断仲裁主链路
      }
    }
  },
  shadowMode: defaultShadowMode
})
resourceArbiter.init()
try {
  logger.info(
    LogCategory.SYSTEM,
    `[ResourceArbiter] 全局内存/显存仲裁器已初始化 (mode=${defaultShadowMode ? 'shadow' : 'enforced'})`
  )
} catch {
  // ignore in isolated unit tests
}
