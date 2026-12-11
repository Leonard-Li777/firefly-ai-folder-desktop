/**
 * 主进程内非重入异步互斥锁 (PluginAdmissionMutex, Spec v1.9 §2.2 & §2.4)
 *
 * 生产 Electron 已由 `app.requestSingleInstanceLock()` 保证单实例单写者。
 * 本锁限定 5 类唯一顶层获锁入口：
 *   - `startup-reconcile`
 *   - `manual-import`
 *   - `auto-upgrade`
 *   - `vocab-hotfix`
 *   - `runtime-rejection-writeback`
 *
 * 内部子函数仅接收 `lockToken` 透传并通过 `assertValidLockToken` 校验，
 * 严禁二次调用 `acquire` / `runExclusive`（同异步上下文重入会立即抛错以杜绝死锁）。
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import type { PluginAdmissionPurpose } from '@firefly/shared'

export interface PluginAdmissionLockToken {
  readonly id: symbol
  readonly purpose: PluginAdmissionPurpose
  readonly acquiredAt: number
}

export class PluginAdmissionReentrantLockError extends Error {
  public readonly code = 'PLUGIN_ADMISSION_REENTRANT_LOCK'
  public readonly activePurpose: PluginAdmissionPurpose
  public readonly requestedPurpose: PluginAdmissionPurpose

  constructor(activePurpose: PluginAdmissionPurpose, requestedPurpose: PluginAdmissionPurpose) {
    super(
      `禁止在已持锁异步上下文中重入 PluginAdmissionMutex (active=${activePurpose}, requested=${requestedPurpose})；内部子函数请透传 lockToken`
    )
    this.name = 'PluginAdmissionReentrantLockError'
    this.activePurpose = activePurpose
    this.requestedPurpose = requestedPurpose
  }
}

export class PluginAdmissionMutex {
  private readonly als = new AsyncLocalStorage<PluginAdmissionLockToken>()
  private activeToken: PluginAdmissionLockToken | null = null
  private readonly waiters: Array<() => void> = []

  public isLocked(): boolean {
    return this.activeToken !== null
  }

  public getActivePurpose(): PluginAdmissionPurpose | null {
    return this.activeToken?.purpose ?? null
  }

  public getCurrentContextToken(): PluginAdmissionLockToken | undefined {
    return this.als.getStore()
  }

  /**
   * 校验子函数透传的 `lockToken` 是否为当前有效持锁令牌。
   */
  public assertValidLockToken(token: PluginAdmissionLockToken | null | undefined): void {
    if (!token || !this.activeToken || token.id !== this.activeToken.id) {
      throw new Error('无效或已释放的 PluginAdmissionLockToken，拒绝在未持锁状态下执行写操作')
    }
  }

  /**
   * 顶层互斥执行入口：在独立 AsyncLocalStorage 上下文中持有锁并向回调透传 `lockToken`。
   * 若在同一异步调用链中二次调用，立即抛出 `PluginAdmissionReentrantLockError`。
   */
  public async runExclusive<T>(
    purpose: PluginAdmissionPurpose,
    fn: (lockToken: PluginAdmissionLockToken) => Promise<T>
  ): Promise<T> {
    const existingInContext = this.als.getStore()
    if (existingInContext && this.activeToken && existingInContext.id === this.activeToken.id) {
      throw new PluginAdmissionReentrantLockError(existingInContext.purpose, purpose)
    }

    if (this.activeToken !== null) {
      await new Promise<void>(resolve => {
        this.waiters.push(resolve)
      })
    }

    const token: PluginAdmissionLockToken = Object.freeze({
      id: Symbol(`plugin-admission-lock:${purpose}`),
      purpose,
      acquiredAt: Date.now()
    })
    this.activeToken = token

    try {
      return await this.als.run(token, () => fn(token))
    } finally {
      if (this.activeToken?.id === token.id) {
        this.activeToken = null
      }
      const next = this.waiters.shift()
      if (next) {
        next()
      }
    }
  }
}

export const pluginAdmissionMutex = new PluginAdmissionMutex()
