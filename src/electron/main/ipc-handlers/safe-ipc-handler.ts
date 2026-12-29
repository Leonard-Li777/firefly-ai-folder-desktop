import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { logger, LogCategory, ERR_REGION_UNRESOLVED } from '@firefly/shared'
import {
  DatabaseNotReadyError,
  ERR_DATABASE_NOT_READY,
  ERR_DB_PROBE_FAILED
} from '../../runtime-services/database/region-db-probe'
import {
  DatabaseQuarantinedError,
  DB_QUARANTINED_CODE
} from '../../runtime-services/database/database-service/shared'
import { guardIpcHandler } from '../ipc/edition-guard'

export interface IpcMainLike {
  handle(
    channel: string,
    listener: (event: IpcMainInvokeEvent, ...args: any[]) => Promise<any> | any
  ): void
}

export interface SafeIpcErrorEnvelope {
  ok: false
  code: string
  message?: string
  repairHint?: string
}

export const ERR_AUTH_REQUIRED = 'ERR_AUTH_REQUIRED'

let structuredErrorCodesCache: Set<string> | null = null

function getStructuredErrorCodes(): ReadonlySet<string> {
  if (!structuredErrorCodesCache) {
    structuredErrorCodesCache = new Set<string>([
      ERR_DATABASE_NOT_READY,
      ERR_REGION_UNRESOLVED,
      ERR_DB_PROBE_FAILED,
      ERR_AUTH_REQUIRED,
      DB_QUARANTINED_CODE,
      'ERR_QUITTING'
    ])
  }
  return structuredErrorCodesCache
}

/**
 * 统一安全 IPC 注册包装器（Spec §2.3 / Ticket 02）：
 * 集中捕获 DatabaseNotReadyError 与 ERR_REGION_UNRESOLVED（及 ERR_DB_PROBE_FAILED / ERR_QUITTING），
 * 映射为结构化单信封 `{ ok: false, code }` 返回渲染层，严禁向渲染层 rethrow 未捕获异常。
 */
export function registerSafeIpcHandler<TArgs extends any[], TResult>(
  channel: string,
  handler: (event: IpcMainInvokeEvent, ...args: TArgs) => Promise<TResult> | TResult,
  targetIpcMain: IpcMainLike = ipcMain
): void {
  const guardedHandler = guardIpcHandler(
    channel,
    async (event: IpcMainInvokeEvent, ...args: any[]) => {
      try {
        return await handler(event, ...(args as TArgs))
      } catch (err: any) {
        const code =
          err instanceof DatabaseNotReadyError
            ? ERR_DATABASE_NOT_READY
            : err instanceof DatabaseQuarantinedError
              ? DB_QUARANTINED_CODE
              : typeof err?.code === 'string' && getStructuredErrorCodes().has(err.code)
                ? err.code
                : typeof err?.message === 'string' && err.message.includes(ERR_REGION_UNRESOLVED)
                  ? ERR_REGION_UNRESOLVED
                  : null

        if (code) {
          logger.warn(
            LogCategory.MAIN,
            `[SafeIpcHandler] 通道 ${channel} 返回结构化门控错误 (${code}): ${err?.message || err}`
          )
          if (err instanceof DatabaseQuarantinedError) {
            return err.toIpcError()
          }
          const envelope: SafeIpcErrorEnvelope = {
            ok: false,
            code,
            message: typeof err?.message === 'string' ? err.message : undefined,
            ...(typeof err?.repairHint === 'string' ? { repairHint: err.repairHint } : {})
          }
          return envelope
        }

        throw err
      }
    }
  )
  targetIpcMain.handle(channel, guardedHandler)
}
