/**
 * 零依赖运行时句柄注册表：打破 HybridSearchArbiter ↔ av-enhance-ipc / safe-ipc-handler / database-service 的模块循环依赖。
 */

import type { Database } from 'better-sqlite3'
import type { WeMMQuotaPolicy } from '@firefly/types'
import type { VideoAvEnhancementDao } from '@firefly/core-engine/av-enhance/video-av-enhancement-dao'

export interface RegisteredAvEnhanceDaoRuntime {
  db?: Database
  dao: VideoAvEnhancementDao
  isWaveActive?: () => boolean
  getActiveWaveStage?: () => 'stage2' | 'stage3' | null
  getActiveWaveWorkspaceId?: () => string | null
  preemptStage2ForSearch?: <T>(fn: () => Promise<T>) => Promise<{ preempted: boolean; result?: T }>
  isWeMMWarmResident?: () => boolean
  embedQueryText?: (req: { text: string; workspaceId?: string }) => Promise<{ embedding: number[] }>
}

export interface RegisteredWeMMPolicyReader {
  getQuotaPolicy: () => WeMMQuotaPolicy
  resolveCurrentAccountId: () => string | null
}

let registeredRuntime: RegisteredAvEnhanceDaoRuntime | null = null
let registeredPolicyReader: RegisteredWeMMPolicyReader | null = null

export function setRegisteredAvEnhanceRuntime(runtime: RegisteredAvEnhanceDaoRuntime | null): void {
  registeredRuntime = runtime
}

export function getRegisteredAvEnhanceRuntime(): RegisteredAvEnhanceDaoRuntime | null {
  return registeredRuntime
}

export function setRegisteredWeMMPolicyReader(reader: RegisteredWeMMPolicyReader | null): void {
  registeredPolicyReader = reader
}

export function getRegisteredWeMMPolicyReader(): RegisteredWeMMPolicyReader | null {
  return registeredPolicyReader
}
