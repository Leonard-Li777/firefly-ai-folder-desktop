import { LogCategory, logger } from '@firefly/shared'
import { t } from '@app/languages'
import { toast } from '../components/common/Toast'

/**
 * 延迟注册 IPC 模块（tts / av-enhance-ipc / external-api）初始化失败时，
 * 主进程降级 stub handler 抛出的标准错误标记前缀。
 * Electron 跨进程序列化会将原始 Error 包装为：
 * "Error invoking remote method '<ch>': Error: [IPC_SETUP_FAILED:<module>] ..."
 * 因此渲染层必须使用 `.includes('[IPC_SETUP_FAILED:')` 匹配，严禁使用 `startsWith`。
 */
export const IPC_SETUP_FAILED_MARKER = '[IPC_SETUP_FAILED:'

const notifiedModules = new Set<string>()

function extractErrorMessage(err: unknown): string {
  if (!err) return ''
  if (typeof err === 'string') return err
  if (err instanceof Error) return err.message || ''
  if (typeof err === 'object' && 'message' in err) {
    const msg = (err as { message?: unknown }).message
    return typeof msg === 'string' ? msg : ''
  }
  return ''
}

export function isDeferredIpcSetupFailedError(err: unknown): boolean {
  const msg = extractErrorMessage(err)
  return msg.includes(IPC_SETUP_FAILED_MARKER)
}

export function extractDeferredIpcModule(err: unknown): string | null {
  const msg = extractErrorMessage(err)
  const idx = msg.indexOf(IPC_SETUP_FAILED_MARKER)
  if (idx === -1) return null
  const start = idx + IPC_SETUP_FAILED_MARKER.length
  const end = msg.indexOf(']', start)
  if (end === -1) return null
  const mod = msg.slice(start, end).trim()
  return mod || null
}

/**
 * 检测是否为延迟 IPC 初始化失败错误；若命中，每个模块仅触发一次降级提示与 warn 日志，
 * 供调用方立即中止重试/轮询，杜绝同步自旋或无限自动重试。
 */
export function handleDeferredIpcSetupError(err: unknown, fallbackModule?: string): boolean {
  if (!isDeferredIpcSetupFailedError(err)) {
    return false
  }
  const moduleKey = extractDeferredIpcModule(err) || fallbackModule || 'unknown'
  if (!notifiedModules.has(moduleKey)) {
    notifiedModules.add(moduleKey)
    logger.warn(
      LogCategory.RENDERER,
      `[DeferredIPC] 延迟模块 ${moduleKey} 初始化失败，已降级停止后续自动重试:`,
      err
    )
    toast.warning(
      t('部分扩展功能初始化未完成，已自动跳过，重启应用后可恢复'),
      4500,
      `ipc-setup-failed-${moduleKey}`
    )
  }
  return true
}

export function resetDeferredIpcErrorNotifiedForTest(): void {
  notifiedModules.clear()
}
