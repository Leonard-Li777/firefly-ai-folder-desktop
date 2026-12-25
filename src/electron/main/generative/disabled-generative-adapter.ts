/**
 * 禁用态生成式运行时适配器（Null-Object）
 *
 * 用于 `search_free`（萤核千寻）版本：
 * - 零副作用、不导入任何 `@firefly/electron-llamaIndex-service` 运行时实现
 * - 永不抛出未捕获异常
 * - `initialize()` 始终返回结构化 `{ ok: false, code: 'EDITION_NOT_SUPPORTED' }`
 * - `dispose()` 与 `registerHealthProbe()` 均为安全空操作
 */

import {
  EDITION_NOT_SUPPORTED_CODE,
  EDITION_NOT_SUPPORTED_MESSAGE,
  type GenerativeHealthProbeRegistry,
  type GenerativeOperationResult,
  type GenerativeRuntimePort,
  type GenerativeRuntimeSnapshot
} from './generative-runtime-port'

export class DisabledGenerativeAdapter implements GenerativeRuntimePort {
  readonly enabled = false

  async initialize(): Promise<GenerativeOperationResult> {
    return {
      ok: false,
      code: EDITION_NOT_SUPPORTED_CODE,
      message: EDITION_NOT_SUPPORTED_MESSAGE
    }
  }

  async dispose(): Promise<void> {
    // 无底层运行时资源，幂等空操作
  }

  getStatus(): GenerativeRuntimeSnapshot {
    return {
      enabled: false,
      status: 'disabled',
      reasonCode: EDITION_NOT_SUPPORTED_CODE,
      message: EDITION_NOT_SUPPORTED_MESSAGE
    }
  }

  registerHealthProbe(_registry: GenerativeHealthProbeRegistry): void {
    // 禁用态不注册语言模型健康探针
  }
}
