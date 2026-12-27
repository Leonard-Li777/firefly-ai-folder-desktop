/**
 * Deep Module 1: ResourceArbiter 统一导出与全局单例
 */

export * from './types'
export * from './lease-ledger'
export * from './hibernation-policy-scheduler'
export * from './resource-arbiter'
export * from './adapters/live-adapters'
export * from './adapters/fake-adapters'

import {
  LiveHostAndEngineTelemetryAdapter,
  LiveProcessTreeAdapter,
  LiveQueueYieldAdapter,
  OmniVaultHttpAdapter
} from './adapters/live-adapters'
import { ResourceArbiter } from './resource-arbiter'
import { omniService } from '../system/omni-service'

export const liveQueueYieldAdapter = new LiveQueueYieldAdapter()
export const liveTelemetryAdapter = new LiveHostAndEngineTelemetryAdapter()
export const liveProcessTreeAdapter = new LiveProcessTreeAdapter()
export const liveOmniVaultAdapter = new OmniVaultHttpAdapter({
  getBaseUrl: () => {
    try {
      const url = omniService?.getBaseUrl?.()?.trim()
      if (url) return url
    } catch {
      // ignore in isolated unit tests
    }
    return process.env.FIREFLY_OMNI_URL?.trim() || null
  },
  getAuthToken: () => {
    try {
      const token = omniService?.getOmniToken?.()?.trim()
      if (token) return token
    } catch {
      // ignore in isolated unit tests
    }
    return process.env.FIREFLY_OMNI_TOKEN?.trim() || null
  }
})

export const resourceArbiter = new ResourceArbiter({
  telemetryPort: liveTelemetryAdapter,
  runtimeTargetPort: liveOmniVaultAdapter,
  processTreePort: liveProcessTreeAdapter,
  queueYieldPort: liveQueueYieldAdapter,
  // 按 Slice 2 灰度约定默认启用 Shadow 观测模式，仅当显式配置 FIREFLY_RESOURCE_ARBITER_MODE=enforced 时强制拦截
  shadowMode: process.env.FIREFLY_RESOURCE_ARBITER_MODE !== 'enforced'
})
resourceArbiter.init()
