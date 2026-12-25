/**
 * 完整版生成式运行时适配器（FullGenerativeAdapter）
 *
 * 仅在编译期 `__FIREFLY_EDITION__ !== 'search_free'` 分支内被动态导入，
 * 以便 Rollup 在 `search_free` 构建中彻底剔除 `LlamaIndexAIService` 依赖闭包。
 */

import { LlamaIndexAIService, llamaServerService } from '@firefly/electron-llamaIndex-service'
import type { ILlamaIndexAIService } from '@firefly/types'
import { logger, LogCategory, shouldSkipAIServiceInTest } from '@firefly/shared'
import { ConfigOrchestrator } from '../../config/config-orchestrator'
import { globalLlamaIndexService, setGlobalLlamaIndexService } from '../state'
import type {
  GenerativeHealthProbeRegistry,
  GenerativeOperationResult,
  GenerativeRuntimePort,
  GenerativeRuntimeSnapshot,
  GenerativeRuntimeStatus
} from './generative-runtime-port'

export interface FullGenerativeAdapterDeps {
  getService?: () => ILlamaIndexAIService | null
  bindService?: (service: ILlamaIndexAIService) => void
  shouldSkipInit?: () => boolean
}

/**
 * 幂等创建并同步全局 `LlamaIndexAIService` 实例（不触发 `initialize()`）
 */
export function ensureFullGenerativeServiceInstance(
  bindService?: (service: ILlamaIndexAIService) => void
): ILlamaIndexAIService {
  let service = globalLlamaIndexService
  if (!service) {
    const created = LlamaIndexAIService.getInstance(
      ConfigOrchestrator.getInstance(),
      llamaServerService,
      ConfigOrchestrator.getInstance()
    )
    if (!created) {
      throw new Error('无法获取 LlamaIndexAIService 实例')
    }
    service = created
    setGlobalLlamaIndexService(service)
  }
  if (bindService && service) {
    bindService(service)
  }
  return service
}

export class FullGenerativeAdapter implements GenerativeRuntimePort {
  readonly enabled = true

  private status: GenerativeRuntimeStatus = 'uninitialized'
  private lastErrorCode: string | undefined
  private lastErrorMessage: string | undefined
  private inFlightInit: Promise<GenerativeOperationResult> | null = null
  private disposed = false
  private probeRegistered = false
  private readonly deps: FullGenerativeAdapterDeps

  constructor(deps: FullGenerativeAdapterDeps = {}) {
    this.deps = deps
  }

  private resolveService(): ILlamaIndexAIService | null {
    if (this.deps.getService) {
      return this.deps.getService()
    }
    return ensureFullGenerativeServiceInstance(this.deps.bindService)
  }

  async initialize(): Promise<GenerativeOperationResult> {
    if (this.disposed) {
      return {
        ok: false,
        code: 'RUNTIME_DISPOSED',
        message: 'Generative runtime has already been disposed'
      }
    }

    if (this.status === 'ready') {
      return { ok: true }
    }

    if (this.inFlightInit) {
      return this.inFlightInit
    }

    const run = (async (): Promise<GenerativeOperationResult> => {
      this.status = 'initializing'
      this.lastErrorCode = undefined
      this.lastErrorMessage = undefined

      try {
        const service = this.resolveService()
        if (!service) {
          this.status = 'degraded'
          this.lastErrorCode = 'SERVICE_UNAVAILABLE'
          this.lastErrorMessage = 'Unable to resolve LlamaIndexAIService instance'
          return {
            ok: false,
            code: this.lastErrorCode,
            message: this.lastErrorMessage
          }
        }

        const skipInit = this.deps.shouldSkipInit
          ? this.deps.shouldSkipInit()
          : shouldSkipAIServiceInTest()

        if (!skipInit && !service.isInitialized()) {
          await service.initialize()
        }

        if (this.disposed) {
          return {
            ok: false,
            code: 'RUNTIME_DISPOSED',
            message: 'Generative runtime disposed during initialization'
          }
        }

        this.status = 'ready'
        return { ok: true }
      } catch (error) {
        const errCode = (error as { code?: string })?.code ?? 'INIT_FAILED'
        const errMsg = error instanceof Error ? error.message : String(error)
        this.status = 'degraded'
        this.lastErrorCode = errCode
        this.lastErrorMessage = errMsg
        logger.warn(LogCategory.MAIN, `[FullGenerativeAdapter] initialize failed: ${errMsg}`)
        return {
          ok: false,
          code: errCode,
          message: errMsg
        }
      } finally {
        this.inFlightInit = null
      }
    })()

    this.inFlightInit = run
    return run
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return
    }
    this.disposed = true
    this.inFlightInit = null
    this.status = 'disposed'

    try {
      const service = this.deps.getService
        ? this.deps.getService()
        : LlamaIndexAIService.hasInstance()
          ? LlamaIndexAIService.getInstance()
          : globalLlamaIndexService
      if (service && typeof service.isInitialized === 'function' && service.isInitialized()) {
        if (typeof service.stop === 'function') {
          await service.stop()
        }
      }
    } catch (error) {
      logger.warn(LogCategory.MAIN, '[FullGenerativeAdapter] dispose error:', error)
    }
  }

  getStatus(): GenerativeRuntimeSnapshot {
    return {
      enabled: true,
      status: this.status,
      ...(this.lastErrorCode ? { reasonCode: this.lastErrorCode } : {}),
      ...(this.lastErrorMessage ? { message: this.lastErrorMessage } : {})
    }
  }

  registerHealthProbe(registry: GenerativeHealthProbeRegistry): void {
    if (this.probeRegistered || typeof registry?.registerProbe !== 'function') {
      return
    }
    this.probeRegistered = true
    registry.registerProbe('generative-runtime', async () => {
      if (this.disposed) {
        return { healthy: false, detail: 'disposed' }
      }
      const service = this.deps.getService ? this.deps.getService() : globalLlamaIndexService
      if (!service) {
        return { healthy: false, detail: 'uninitialized' }
      }
      try {
        if (typeof service.healthCheck === 'function') {
          const healthy = await service.healthCheck()
          return { healthy: Boolean(healthy), detail: healthy ? 'ok' : 'unhealthy' }
        }
        const healthy = typeof service.isInitialized === 'function' && service.isInitialized()
        return { healthy, detail: healthy ? 'ok' : 'not_initialized' }
      } catch (error) {
        return {
          healthy: false,
          detail: error instanceof Error ? error.message : String(error)
        }
      }
    })
  }
}
