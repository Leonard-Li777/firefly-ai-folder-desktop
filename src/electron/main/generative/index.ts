/**
 * 生成式运行时端口公共出口
 *
 * 注意：仅导出接口、类型与零副作用 `DisabledGenerativeAdapter`，
 * 严禁在此静态导出 `FullGenerativeAdapter`，以免破坏 `search_free` 编译期 DCE。
 */

export {
  EDITION_NOT_SUPPORTED_CODE,
  EDITION_NOT_SUPPORTED_MESSAGE,
  getRegisteredGenerativeService,
  setRegisteredGenerativeService,
  type GenerativeHealthProbeRegistry,
  type GenerativeHealthProbeResult,
  type GenerativeOperationResult,
  type GenerativeRuntimePort,
  type GenerativeRuntimeSnapshot,
  type GenerativeRuntimeStatus
} from './generative-runtime-port'
export { DisabledGenerativeAdapter } from './disabled-generative-adapter'
export { createDisabledAIServiceNullObject } from './disabled-ai-service'
