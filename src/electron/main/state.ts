import { BrowserWindow } from 'electron'
import type { ILlamaIndexAIService } from '@firefly/types'
import type { ICoreEngine } from '@firefly/core-engine'
import { VirtualDirectoryService } from '../runtime-services/filesystem/virtual-directory-service/index'
import { DirectoryContextService } from '../runtime-services/filesystem/directory-context-service'
import { OrganizeRealDirectoryService } from '../runtime-services/filesystem/organize-real-directory-service/index'
import { FileCleanupService } from '../runtime-services/filesystem/file-cleanup-service'
import { setRegisteredGenerativeService } from './generative'
import type { OrphanGcScheduler } from './orphan-gc-scheduler'

// Global service instances
export let globalLlamaIndexService: ILlamaIndexAIService | null = null
export function setGlobalLlamaIndexService(service: ILlamaIndexAIService | null) {
  globalLlamaIndexService = service
  setRegisteredGenerativeService(service)
}

export let coreEngine: ICoreEngine | null = null
export function setCoreEngine(engine: ICoreEngine | null) {
  coreEngine = engine
}

export const virtualDirectoryService = new VirtualDirectoryService()
export const analyzedDirectoryService = virtualDirectoryService

export let directoryContextService: DirectoryContextService | null = null
export function setDirectoryContextService(service: DirectoryContextService | null) {
  directoryContextService = service
}

export let organizeRealDirectoryService: OrganizeRealDirectoryService | null = null
export function setOrganizeRealDirectoryService(service: OrganizeRealDirectoryService | null) {
  organizeRealDirectoryService = service
}

export let fileCleanupService: FileCleanupService | null = null
export function setFileCleanupService(service: FileCleanupService | null) {
  fileCleanupService = service
}

// [Issue 04 Step 1] 孤儿指纹 GC 调度器（两阶段对账触发时机编排）
export let orphanGcScheduler: OrphanGcScheduler | null = null
export function setOrphanGcScheduler(scheduler: OrphanGcScheduler | null) {
  orphanGcScheduler = scheduler
}

// State and caches
export const organizePlanAbortControllers = new Map<string, AbortController>()
// Reorganize 暂停/结束控制标志（key: virtualDirectoryId）
export const reorganizePauseFlags = new Map<number, boolean>()
export const reorganizeEndFlags = new Map<number, boolean>()
// 硬件加速后端描述缓存统一由 AI 包维护（引擎侧运行状态写入），
// 此处 re-export 包内绑定，避免迁移后出现两份独立状态导致 Footer 无法感知 CUDA 等后端
export {
  activeHardwareBackendCache,
  setActiveHardwareBackendCache
} from '@firefly/electron-llamaIndex-service'

export const syncedDirectories = new Set<string>()

export const cliForceConfigStage =
  process.argv.includes('--force-config-stage') ||
  process.env.FORCE_CONFIG_STAGE === '1' ||
  process.env.FORCE_CONFIG_STAGE?.toLowerCase() === 'true'

export let initializationPhaseStarted = false
export function setInitializationPhaseStarted(started: boolean) {
  initializationPhaseStarted = started
}

export let earlyInitializationPromise: Promise<void> | null = null
export function setEarlyInitializationPromise(promise: Promise<void> | null) {
  earlyInitializationPromise = promise
}
