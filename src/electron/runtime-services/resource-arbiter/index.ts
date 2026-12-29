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

let omniEndpointProvider: OmniEndpointProvider | null = null

export function registerOmniEndpointProvider(provider: OmniEndpointProvider): void {
  omniEndpointProvider = provider
}

export const liveQueueYieldAdapter = new LiveQueueYieldAdapter()
export const liveProcessTreeAdapter = new LiveProcessTreeAdapter()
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
  // 按 Slice 2 灰度约定默认启用 Shadow 观测模式，仅当显式配置 FIREFLY_RESOURCE_ARBITER_MODE=enforced 时强制拦截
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
