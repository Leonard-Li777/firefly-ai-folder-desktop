/**
 * 渲染层 IPC 客户端公共版本守卫拦截点：
 * 将主进程返回的 `EDITION_NOT_SUPPORTED` 视为静默终态（不重试、不抛异常、不弹错误 toast）。
 */

export interface RendererEditionBlockedError {
  ok: false
  code: 'EDITION_NOT_SUPPORTED'
  edition?: string
  channel?: string
  message?: string
}

export function isEditionBlockedError(value: unknown): value is RendererEditionBlockedError {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    (value as Record<string, unknown>).code === 'EDITION_NOT_SUPPORTED'
  )
}

/**
 * 包装渲染层 IPC 调用结果：若命中 `EDITION_NOT_SUPPORTED`，直接返回 fallback（默认 undefined），
 * 不触发任何重试与错误提示。
 */
export async function invokeWithEditionSilentTerminal<T>(
  invoker: () => Promise<T | RendererEditionBlockedError>,
  fallback: T
): Promise<T> {
  const result = await invoker()
  if (isEditionBlockedError(result)) {
    return fallback
  }
  return result
}
