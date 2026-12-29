/**
 * 主进程生成式 AI 运行时生命周期端口契约（SSOT）
 *
 * 职责严格收敛为 5 个生命周期与观测成员，不包含通用 `invoke` 方法：
 * - `enabled`：当前版本是否启用生成式 LLM 运行时
 * - `initialize()`：单飞幂等初始化，返回结构化结果而非未捕获异常
 * - `dispose()`：幂等销毁并释放底层运行时资源
 * - `getStatus()`：同步读取当前生命周期状态快照
 * - `registerHealthProbe(registry)`：幂等挂载健康探针
 *
 * 业务推理调用一律经由 `IAIAdapterFactory` / `ILlamaIndexAIService` 端口路由。
 * 本模块严禁被 `@firefly/shared/index.browser.ts` 导出。
 */

import type { ILlamaIndexAIService } from '@firefly/types'

export type GenerativeRuntimeStatus =
  | 'disabled'
  | 'uninitialized'
  | 'initializing'
  | 'ready'
  | 'degraded'
  | 'disposed'

export interface GenerativeRuntimeSnapshot {
  readonly enabled: boolean
  readonly status: GenerativeRuntimeStatus
  readonly reasonCode?: 'EDITION_NOT_SUPPORTED' | string
  readonly message?: string
}

export interface GenerativeOperationResult<T = void> {
  readonly ok: boolean
  readonly code?: 'EDITION_NOT_SUPPORTED' | string
  readonly message?: string
  readonly data?: T
}

export interface GenerativeHealthProbeResult {
  readonly healthy: boolean
  readonly detail?: string
}

export interface GenerativeHealthProbeRegistry {
  registerProbe?: (name: string, probe: () => Promise<GenerativeHealthProbeResult>) => void
}

export interface GenerativeRuntimePort {
  readonly enabled: boolean
  initialize(): Promise<GenerativeOperationResult>
  dispose(): Promise<void>
  getStatus(): GenerativeRuntimeSnapshot
  registerHealthProbe(registry: GenerativeHealthProbeRegistry): void
}

export const EDITION_NOT_SUPPORTED_CODE = 'EDITION_NOT_SUPPORTED' as const
export const EDITION_NOT_SUPPORTED_MESSAGE =
  'Current edition does not support generative LLM runtime (search_free)'

let registeredGenerativeService: ILlamaIndexAIService | null = null

/**
 * 零依赖生成式服务句柄注册表（避免适配器层反向导入 heavy `main/state`）
 */
export function getRegisteredGenerativeService(): ILlamaIndexAIService | null {
  return registeredGenerativeService
}

export function setRegisteredGenerativeService(service: ILlamaIndexAIService | null): void {
  registeredGenerativeService = service
}
