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

export const liveQueueYieldAdapter = new LiveQueueYieldAdapter()
export const liveTelemetryAdapter = new LiveHostAndEngineTelemetryAdapter()
export const liveProcessTreeAdapter = new LiveProcessTreeAdapter()
export const liveOmniVaultAdapter = new OmniVaultHttpAdapter({
  getBaseUrl: () => null
})

export const resourceArbiter = new ResourceArbiter({
  telemetryPort: liveTelemetryAdapter,
  runtimeTargetPort: liveOmniVaultAdapter,
  processTreePort: liveProcessTreeAdapter,
  queueYieldPort: liveQueueYieldAdapter,
  shadowMode: false
})
resourceArbiter.init()
