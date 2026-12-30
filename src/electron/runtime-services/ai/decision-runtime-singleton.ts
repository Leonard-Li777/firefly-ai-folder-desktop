/**
 * Process-level Decision Runtime Singleton (§2.3, §2.5, §6)
 *
 * Centralizes:
 * - Bounded `DecisionLruCache`
 * - `HttpDecisionRuntimePort` (dynamically resolving Omni baseUrl -> POST /api/v1/decision/evaluate)
 * - `CachingDecisionRuntimePort` (sanitize-then-hash LRU wrapper)
 * - `DecisionCalibrationHotUpdater` (atomic swap clears `lruCache`)
 * - In-flight `AbortController` registry for safe uninstall / deactivate cancellation
 * - `requestDecisionUnload(signal)` -> POST ${omniBaseUrl}/api/v1/decision/unload
 * - `getDecisionLifecycleHostHooks()` for ModularResourceService lifecycle integration
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { logger, LogCategory } from '@firefly/shared'
import {
  HttpDecisionRuntimePort,
  type DecisionFetchFn,
  type DecisionRuntimeManifestSubset
} from './decision-runtime-port'
import {
  CachingDecisionRuntimePort,
  DecisionLruCache,
  type DecisionCacheKeyVersions
} from './decision-lru-cache'
import { DecisionCalibrationHotUpdater } from '../modular-resource/decision-plugin-lifecycle'
import { OmniService } from '../system/omni-service'

export const DECISION_UNLOAD_ENDPOINT = '/api/v1/decision/unload' as const
export const DECISION_UNLOAD_DRAIN_TIMEOUT_MS = 5000
const DEFAULT_OMNI_BASE_URL = 'http://127.0.0.1:38200'

export type DecisionUnloadFetchFn = (
  url: string,
  init: {
    method: string
    headers: Record<string, string>
    body: string
    signal?: AbortSignal
  }
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>

export interface DecisionLifecycleHostHooks {
  cancelDecisionInFlightTasks: () => number
  requestDecisionUnload: (signal?: AbortSignal) => Promise<boolean>
  clearDecisionLruCache: () => void
  revalidateDecisionCalibration: (nextResourceId?: string) => Promise<void>
}

export interface DecisionRuntimeSingletonOptions {
  baseUrl?: string
  resolveOmniBaseUrl?: () => string
  fetchFn?: DecisionFetchFn
  unloadFetchFn?: DecisionUnloadFetchFn
  lruMaxEntries?: number
  getVersions?: () => DecisionCacheKeyVersions
  getManifest?: () => DecisionRuntimeManifestSubset | undefined
  isModelInstalled?: () => boolean
  getCalibrationState?: () => 'ready' | 'unavailable' | 'corrupt'
}

/**
 * Resolve dynamic Omni baseUrl (prefers OmniService singleton, then run/firefly-omni.json fallback).
 */
export function resolveDefaultOmniBaseUrl(): string {
  try {
    const omni = OmniService.getInstance()
    const url = omni.getBaseUrl()
    if (url && url.startsWith('http')) {
      return url.replace(/\/+$/, '')
    }
  } catch {
    // OmniService may not be initialized in tests or early startup
  }

  try {
    // Lazy require electron to keep pure Node/unit test compatibility
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electronMod = require('electron') as { app?: { getPath?: (name: string) => string } }
    const userData = electronMod?.app?.getPath?.('userData')
    if (userData) {
      const runFile = path.join(userData, 'run', 'firefly-omni.json')
      if (fs.existsSync(runFile)) {
        const data = JSON.parse(fs.readFileSync(runFile, 'utf8')) as { port?: number | string }
        if (data.port) {
          return `http://127.0.0.1:${data.port}`
        }
      }
    }
  } catch {
    // Ignore missing electron/run file
  }

  return DEFAULT_OMNI_BASE_URL
}

export class DecisionRuntimeSingleton {
  public readonly lruCache: DecisionLruCache
  public readonly httpPort: HttpDecisionRuntimePort
  public readonly cachingPort: CachingDecisionRuntimePort
  public readonly calibrationUpdater: DecisionCalibrationHotUpdater

  private readonly resolveOmniBaseUrl: () => string
  private readonly unloadFetchFn: DecisionUnloadFetchFn
  private readonly manifestGetter: () => DecisionRuntimeManifestSubset | undefined
  private manifestSnapshot: DecisionRuntimeManifestSubset | undefined
  private readonly inFlightControllers = new Set<AbortController>()
  private modelReady = false
  private versions: DecisionCacheKeyVersions = {
    taxonomyVersion: 'default',
    templateVersion: '1.0.0',
    modelAssetHash: 'uninitialized',
    calibrationHash: 'uninitialized',
    calibrationsSha256: ''
  }

  constructor(options: DecisionRuntimeSingletonOptions = {}) {
    this.resolveOmniBaseUrl =
      options.resolveOmniBaseUrl ??
      (options.baseUrl ? () => options.baseUrl!.replace(/\/+$/, '') : resolveDefaultOmniBaseUrl)

    const baseFetch: DecisionFetchFn =
      options.fetchFn ?? ((url, init) => globalThis.fetch(url, init))
    this.unloadFetchFn = options.unloadFetchFn ?? baseFetch
    this.manifestGetter = options.getManifest ?? (() => this.manifestSnapshot)

    this.lruCache = new DecisionLruCache(options.lruMaxEntries ?? 1024)
    this.calibrationUpdater = new DecisionCalibrationHotUpdater()

    const dynamicEvaluateFetch: DecisionFetchFn = (url, init) => {
      const base = this.resolveOmniBaseUrl().replace(/\/+$/, '')
      const targetUrl = url.startsWith('http') ? url : `${base}${url}`
      return baseFetch(targetUrl, init)
    }

    this.httpPort = new HttpDecisionRuntimePort({
      baseUrl: this.resolveOmniBaseUrl(),
      isModelInstalled: options.isModelInstalled ?? (() => this.modelReady),
      getCalibrationState: options.getCalibrationState ?? (() => 'ready'),
      getManifest: () => this.getManifest(),
      fetchFn: dynamicEvaluateFetch
    })

    this.cachingPort = new CachingDecisionRuntimePort({
      inner: this.httpPort,
      cache: this.lruCache,
      getVersions: options.getVersions ?? (() => this.versions),
      getReservedTokens: () => {
        const m = this.getManifest()
        return m?.reservedTokens ?? m?.reserved_tokens ?? []
      }
    })
  }

  public isReady(): boolean {
    return this.modelReady
  }

  public setReady(ready: boolean): void {
    this.modelReady = ready
  }

  public getVersions(): DecisionCacheKeyVersions {
    return { ...this.versions }
  }

  /** 暴露当前运行时 manifest 快照（供整理灰区仲裁、搜索重排惰性读取 reviewAdoptionGatePassed / scorer_architecture 等字段） */
  public getManifest(): DecisionRuntimeManifestSubset | undefined {
    const m = this.manifestGetter()
    return m ? { ...m } : undefined
  }

  /** 更新运行时已加载决策模型的 manifest 快照并同步版本哈希（模型切换或热更新时自动失效 LRU 缓存） */
  public setManifest(manifest: DecisionRuntimeManifestSubset | undefined): void {
    this.manifestSnapshot = manifest ? { ...manifest } : undefined
    if (!manifest) return
    const nextTemplateVersion =
      (typeof manifest.templateVersion === 'string' && manifest.templateVersion.trim()) ||
      (typeof manifest.template_version === 'string' && manifest.template_version.trim()) ||
      undefined
    const nextModelAssetHash =
      (typeof manifest.modelAssetHash === 'string' && manifest.modelAssetHash.trim()) ||
      (typeof manifest.model_asset_hash === 'string' && manifest.model_asset_hash.trim()) ||
      undefined
    const nextCalibrationHash =
      (typeof manifest.calibrationHash === 'string' && manifest.calibrationHash.trim()) ||
      (typeof manifest.calibration_sha256 === 'string' && manifest.calibration_sha256.trim()) ||
      undefined
    const nextCalibrationsSha256 =
      (typeof manifest.calibrationsSha256 === 'string' && manifest.calibrationsSha256.trim()) ||
      (typeof manifest.calibrations_sha256 === 'string' && manifest.calibrations_sha256.trim()) ||
      undefined

    const hashChanged =
      (nextModelAssetHash && nextModelAssetHash !== this.versions.modelAssetHash) ||
      (nextCalibrationsSha256 && nextCalibrationsSha256 !== this.versions.calibrationsSha256)
    if (hashChanged) {
      this.lruCache.clear()
    }
    this.versions = {
      ...this.versions,
      ...(nextTemplateVersion ? { templateVersion: nextTemplateVersion } : {}),
      ...(nextModelAssetHash ? { modelAssetHash: nextModelAssetHash } : {}),
      ...(nextCalibrationHash ? { calibrationHash: nextCalibrationHash } : {}),
      ...(nextCalibrationsSha256 ? { calibrationsSha256: nextCalibrationsSha256 } : {})
    }
  }

  public updateVersions(patch: Partial<DecisionCacheKeyVersions>): void {
    this.versions = { ...this.versions, ...patch }
  }

  public registerInFlightController(controller: AbortController): () => void {
    this.inFlightControllers.add(controller)
    return () => {
      this.inFlightControllers.delete(controller)
    }
  }

  public getInFlightCount(): number {
    return this.inFlightControllers.size
  }

  public cancelDecisionInFlightTasks(): number {
    const controllers = Array.from(this.inFlightControllers)
    this.inFlightControllers.clear()
    let cancelled = 0
    for (const controller of controllers) {
      if (!controller.signal.aborted) {
        controller.abort()
        cancelled += 1
      }
    }
    return cancelled
  }

  public clearDecisionLruCache(): void {
    this.lruCache.clear()
  }

  public async requestDecisionUnload(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) {
      this.modelReady = false
      return false
    }
    const baseUrl = this.resolveOmniBaseUrl().replace(/\/+$/, '')
    const url = `${baseUrl}${DECISION_UNLOAD_ENDPOINT}`

    const controller = new AbortController()
    const onExternalAbort = () => controller.abort()
    if (signal) {
      signal.addEventListener('abort', onExternalAbort, { once: true })
    }
    const timer = setTimeout(() => {
      controller.abort()
    }, DECISION_UNLOAD_DRAIN_TIMEOUT_MS + 1000)
    timer.unref?.()

    try {
      const resp = await this.unloadFetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ drainTimeoutMs: DECISION_UNLOAD_DRAIN_TIMEOUT_MS }),
        signal: controller.signal
      })
      if (!resp.ok) {
        this.modelReady = false
        logger.warn(
          LogCategory.SYSTEM,
          `[DecisionRuntime] requestDecisionUnload HTTP ${resp.status}; degrading modelReady=false`
        )
        return false
      }
      const data = (await resp.json()) as { unloaded?: unknown } | null
      const unloaded = Boolean(data && data.unloaded === true)
      this.modelReady = false
      if (!unloaded) {
        logger.warn(
          LogCategory.AI_SERVICE,
          `[DecisionRuntime] requestDecisionUnload returned HTTP ${resp.status} without unloaded=true; degrading modelReady=false`
        )
      }
      return unloaded
    } catch (err) {
      this.modelReady = false
      logger.warn(
        LogCategory.SYSTEM,
        `[DecisionRuntime] requestDecisionUnload failed; degrading modelReady=false: ${
          err instanceof Error ? err.message : String(err)
        }`
      )
      return false
    } finally {
      clearTimeout(timer)
      if (signal) {
        signal.removeEventListener('abort', onExternalAbort)
      }
    }
  }

  /**
   * Bind calibration hot-updater atomic swap to clear the LRU cache and record the active 3-tuple hashes.
   */
  public bindCalibrationAtomicActivate(
    activeCalibrationHash: string,
    activeCalibrationsSha256?: string
  ): void {
    this.lruCache.invalidateAndSwapCalibration(
      activeCalibrationHash,
      undefined,
      activeCalibrationsSha256
    )
    this.versions = {
      ...this.versions,
      calibrationHash: activeCalibrationHash,
      calibrationsSha256: activeCalibrationsSha256 ?? ''
    }
  }

  public async revalidateDecisionCalibration(nextResourceId?: string): Promise<void> {
    this.calibrationUpdater.clearForModelSwitch()
    this.lruCache.clear()
    if (nextResourceId) {
      this.versions = {
        ...this.versions,
        modelAssetHash: nextResourceId
      }
    }
  }

  public getLifecycleHostHooks(): DecisionLifecycleHostHooks {
    return {
      cancelDecisionInFlightTasks: () => this.cancelDecisionInFlightTasks(),
      requestDecisionUnload: signal => this.requestDecisionUnload(signal),
      clearDecisionLruCache: () => this.clearDecisionLruCache(),
      revalidateDecisionCalibration: nextResourceId =>
        this.revalidateDecisionCalibration(nextResourceId)
    }
  }
}

let singletonInstance: DecisionRuntimeSingleton | null = null

export function getDecisionRuntimeSingleton(): DecisionRuntimeSingleton {
  if (!singletonInstance) {
    singletonInstance = new DecisionRuntimeSingleton()
  }
  return singletonInstance
}

export function resetDecisionRuntimeSingletonForTest(
  replacement: DecisionRuntimeSingleton | null = null
): void {
  singletonInstance = replacement
}

export async function requestDecisionUnload(signal?: AbortSignal): Promise<boolean> {
  return getDecisionRuntimeSingleton().requestDecisionUnload(signal)
}

export function getDecisionLifecycleHostHooks(): DecisionLifecycleHostHooks {
  return getDecisionRuntimeSingleton().getLifecycleHostHooks()
}
