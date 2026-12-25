/**
 * 主进程版本门禁（EditionGuard）
 * 严格消费 `EDITION_MANIFEST.editions[edition].ipcPolicy`（去正则化、deny > allow、`search_free` 默认拒绝），
 * 同时覆盖 `ipcMain.handle` 与 `ipcMain.on`。
 */

import {
  EDITION_MANIFEST,
  getEditionPolicy,
  type EditionIpcPolicy,
  type FireflyEdition
} from '../../../shared/edition'

export interface EditionBlockedError {
  ok: false
  code: 'EDITION_NOT_SUPPORTED'
  edition: 'search_free'
  channel: string
  message: string
}

export interface IpcMainGuardTarget {
  handle: (channel: string, listener: (...args: any[]) => any) => any
  on: (channel: string, listener: (...args: any[]) => any) => any
}

const guardedIpcTargets = new WeakSet<object>()

/**
 * 纯函数判定：根据去正则化 `EditionIpcPolicy` 判定某 IPC 通道是否允许通行。
 * 优先级：空通道拒绝 > denyExact / denyPrefixes 拒绝（deny > allow）> allow_all 放行 > allowExact / allowPrefixes 放行 > 默认拒绝。
 */
export function evaluateIpcPolicy(channel: string, policy: EditionIpcPolicy): boolean {
  const trimmed = String(channel || '').trim()
  if (!trimmed) return false

  // deny > allow：命中任意显式拒绝规则立即阻断
  if (policy.denyExact.includes(trimmed)) return false
  for (const prefix of policy.denyPrefixes) {
    if (prefix.length > 0 && trimmed.startsWith(prefix)) return false
  }

  if (policy.mode === 'allow_all') return true

  // allowlist 模式：仅显式命中 allowExact 或 allowPrefixes 才放行，否则默认拒绝（fail-closed）
  if (policy.allowExact.includes(trimmed)) return true
  for (const prefix of policy.allowPrefixes) {
    if (prefix.length > 0 && trimmed.startsWith(prefix)) return true
  }
  return false
}

export function isIpcChannelAllowedInEdition(channel: string, edition?: FireflyEdition): boolean {
  const targetEdition: FireflyEdition = edition ?? getEditionPolicy().edition
  const policy = EDITION_MANIFEST.editions[targetEdition].ipcPolicy
  return evaluateIpcPolicy(channel, policy)
}

export function createEditionBlockedError(channel: string): EditionBlockedError {
  return {
    ok: false,
    code: 'EDITION_NOT_SUPPORTED',
    edition: 'search_free',
    channel,
    message: `Channel "${channel}" is not available in Firefly Alight (search_free) edition.`
  }
}

export function guardIpcHandler<TArgs extends unknown[], TResult>(
  channel: string,
  handler: (...args: TArgs) => Promise<TResult> | TResult,
  edition?: FireflyEdition
): (...args: TArgs) => Promise<TResult | EditionBlockedError> {
  return async (...args: TArgs) => {
    if (!isIpcChannelAllowedInEdition(channel, edition)) {
      return createEditionBlockedError(channel)
    }
    return await handler(...args)
  }
}

export function guardIpcListener<TArgs extends unknown[]>(
  channel: string,
  listener: (...args: TArgs) => void,
  edition?: FireflyEdition
): (...args: TArgs) => void {
  return (...args: TArgs) => {
    if (!isIpcChannelAllowedInEdition(channel, edition)) {
      // ipcMain.on 单向消息在受限版本下静默丢弃；若带 returnValue（sendSync）则回填阻断结构
      const maybeEvent = args[0] as { returnValue?: unknown } | undefined
      if (maybeEvent && typeof maybeEvent === 'object' && 'returnValue' in maybeEvent) {
        maybeEvent.returnValue = createEditionBlockedError(channel)
      }
      return
    }
    listener(...args)
  }
}

/**
 * 幂等包裹 `ipcMain.handle` 与 `ipcMain.on`，确保主进程所有已注册通道统一经过版本白名单守卫。
 */
export function installEditionIpcGuard(
  targetIpcMain: IpcMainGuardTarget,
  edition?: FireflyEdition
): void {
  if (!targetIpcMain || guardedIpcTargets.has(targetIpcMain as object)) {
    return
  }
  guardedIpcTargets.add(targetIpcMain as object)

  const originalHandle = targetIpcMain.handle.bind(targetIpcMain)
  const originalOn = targetIpcMain.on.bind(targetIpcMain)

  targetIpcMain.handle = (channel: string, listener: (...args: any[]) => any) => {
    return originalHandle(channel, guardIpcHandler(channel, listener, edition))
  }

  targetIpcMain.on = (channel: string, listener: (...args: any[]) => any) => {
    return originalOn(channel, guardIpcListener(channel, listener, edition))
  }
}
