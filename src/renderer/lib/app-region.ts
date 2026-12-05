/**
 * 渲染层区域状态唯一响应式事实源（Spec v2.0 §3.3 / Ticket 03）
 *
 * - 基于 `useSyncExternalStore` 缓存稳定 `AppRegionState` 引用，字段无变化时不替换快照，杜绝无限重渲染；
 * - 订阅主进程 `region:stateChanged` 事件并首启拉取 `region:getState()`，实时同步
 *   `activeRegion`、`startupPhase` 与 `peerDataStatus`；
 * - 保留 `getAppRegion()` 同步读取入口供非 React 上下文使用。
 */

import { useSyncExternalStore } from 'react'
import { normalizeAppRegion, type AppRegion } from '@firefly/shared'

export type { AppRegion }

export type RegionSource = 'app_env_file' | 'user_preference' | 'env_override' | 'unconfirmed'
export type DeferredStartupPhase = 'idle' | 'running' | 'ready' | 'degraded'
export type PeerDataStatus = 'present' | 'absent' | 'unknown'

export interface AppRegionStateSnapshot {
  activeRegion: AppRegion
  pendingAuthRegion: AppRegion | null
  confirmed: boolean
  source: RegionSource
  confirmedBy: 'login' | 'offline_license' | null
  accountLinked: boolean
  canSwitchInAuth: boolean
  mountedDbRegion: AppRegion | null
  startupPhase: DeferredStartupPhase
  peerDataStatus: PeerDataStatus
}

function readInitialActiveRegion(): AppRegion {
  if (typeof window === 'undefined') return 'intl'
  const raw =
    (window as any)?.__APP_REGION__ || (window as any)?.electronAPI?.getAppRegion?.() || ''
  return normalizeAppRegion(raw)
}

function createInitialSnapshot(): AppRegionStateSnapshot {
  return {
    activeRegion: readInitialActiveRegion(),
    pendingAuthRegion: null,
    confirmed: false,
    source: 'unconfirmed',
    confirmedBy: null,
    accountLinked: false,
    canSwitchInAuth: true,
    mountedDbRegion: null,
    startupPhase: 'idle',
    peerDataStatus: 'unknown'
  }
}

function isSameRegionState(a: AppRegionStateSnapshot, b: AppRegionStateSnapshot): boolean {
  return (
    a.activeRegion === b.activeRegion &&
    a.pendingAuthRegion === b.pendingAuthRegion &&
    a.confirmed === b.confirmed &&
    a.source === b.source &&
    a.confirmedBy === b.confirmedBy &&
    a.accountLinked === b.accountLinked &&
    a.canSwitchInAuth === b.canSwitchInAuth &&
    a.mountedDbRegion === b.mountedDbRegion &&
    a.startupPhase === b.startupPhase &&
    a.peerDataStatus === b.peerDataStatus
  )
}

let cachedSnapshot: AppRegionStateSnapshot = createInitialSnapshot()
const listeners = new Set<() => void>()
let bridgeAttached = false
let unsubscribeIpc: (() => void) | null = null

function updateSnapshotIfChanged(next: Partial<AppRegionStateSnapshot> | null | undefined): void {
  if (!next || typeof next !== 'object') return
  const merged: AppRegionStateSnapshot = {
    activeRegion: next.activeRegion ? normalizeAppRegion(next.activeRegion) : cachedSnapshot.activeRegion,
    pendingAuthRegion:
      next.pendingAuthRegion === undefined ? cachedSnapshot.pendingAuthRegion : next.pendingAuthRegion,
    confirmed: next.confirmed === undefined ? cachedSnapshot.confirmed : Boolean(next.confirmed),
    source: next.source ?? cachedSnapshot.source,
    confirmedBy: next.confirmedBy === undefined ? cachedSnapshot.confirmedBy : next.confirmedBy,
    accountLinked:
      next.accountLinked === undefined ? cachedSnapshot.accountLinked : Boolean(next.accountLinked),
    canSwitchInAuth:
      next.canSwitchInAuth === undefined ? cachedSnapshot.canSwitchInAuth : Boolean(next.canSwitchInAuth),
    mountedDbRegion:
      next.mountedDbRegion === undefined ? cachedSnapshot.mountedDbRegion : next.mountedDbRegion,
    startupPhase: next.startupPhase ?? cachedSnapshot.startupPhase,
    peerDataStatus: next.peerDataStatus ?? cachedSnapshot.peerDataStatus
  }

  if (isSameRegionState(cachedSnapshot, merged)) {
    return
  }

  cachedSnapshot = Object.freeze(merged)
  listeners.forEach(listener => {
    try {
      listener()
    } catch (err) {
      console.warn('[AppRegion] 订阅监听器执行异常:', err)
    }
  })
}

function ensureBridgeAttached(): void {
  if (bridgeAttached || typeof window === 'undefined') return
  const regionBridge = (window as any)?.electronAPI?.region
  if (!regionBridge) return
  bridgeAttached = true

  if (typeof regionBridge.onStateChanged === 'function') {
    unsubscribeIpc = regionBridge.onStateChanged((state: AppRegionStateSnapshot) => {
      updateSnapshotIfChanged(state)
    })
  }

  if (typeof regionBridge.getState === 'function') {
    void Promise.resolve(regionBridge.getState())
      .then((res: any) => {
        if (res?.ok && res.state) {
          updateSnapshotIfChanged(res.state)
        }
      })
      .catch(err => {
        console.warn('[AppRegion] 首次拉取主进程区域状态失败，沿用初始快照:', err)
      })
  }
}

function subscribe(listener: () => void): () => void {
  ensureBridgeAttached()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getAppRegionStateSnapshot(): AppRegionStateSnapshot {
  ensureBridgeAttached()
  return cachedSnapshot
}

/**
 * React 响应式区域状态 Hook（基于 useSyncExternalStore，保证引用稳定无无限重渲染）
 */
export function useAppRegion(): AppRegionStateSnapshot {
  return useSyncExternalStore(subscribe, getAppRegionStateSnapshot, getAppRegionStateSnapshot)
}

/**
 * 同步读取当前活跃区域（优先返回最新响应式快照的 activeRegion，兼容非 React 调用方）
 */
export function getAppRegion(): AppRegion {
  if (bridgeAttached) {
    return cachedSnapshot.activeRegion
  }
  return readInitialActiveRegion()
}

export function _resetAppRegionStoreForTesting(): void {
  if (unsubscribeIpc) {
    try {
      unsubscribeIpc()
    } catch {}
    unsubscribeIpc = null
  }
  bridgeAttached = false
  listeners.clear()
  cachedSnapshot = createInitialSnapshot()
}
