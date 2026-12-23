/**
 * 区域路由与后置购买续跳 Preload IPC 桥（Spec v2.0 §3.3 / Ticket 03）
 */

import { ipcRenderer } from 'electron'
import type { AppRegion, AppRegionState } from '../main/worktree-env'
import type { RegionProbeResult } from '../runtime-services/system/region-detection-service'
import type {
  ConfirmAndActivatePayload,
  ConfirmAndActivateResponse,
  RetryDeferredStartupResponse,
  PendingPurchaseIntentInput,
  PendingPurchaseIntent
} from '../main/ipc-handlers/region'

export const regionApi = {
  region: {
    getState: (): Promise<{ ok: true; state: AppRegionState } | { ok: false; code: string }> =>
      ipcRenderer.invoke('region:getState'),

    probe: (options?: {
      force?: boolean
    }): Promise<
      { ok: true; result: RegionProbeResult; state?: AppRegionState } | { ok: false; code: string }
    > => ipcRenderer.invoke('region:probe', options),

    setPendingAuthRegion: (
      region: AppRegion | null
    ): Promise<
      { ok: true } | { ok: false; code: 'ERR_IN_PROGRESS' | 'ERR_QUITTING' | 'ERR_REGION_LOCKED' }
    > => ipcRenderer.invoke('region:setPendingAuthRegion', region),

    confirmAndActivate: (payload: ConfirmAndActivatePayload): Promise<ConfirmAndActivateResponse> =>
      ipcRenderer.invoke('region:confirmAndActivate', payload),

    acknowledgeRestart: (): Promise<{ ok: true } | { ok: false; code: string }> =>
      ipcRenderer.invoke('region:acknowledgeRestart'),

    retryDeferredStartup: (): Promise<RetryDeferredStartupResponse> =>
      ipcRenderer.invoke('region:retryDeferredStartup'),

    onStateChanged: (callback: (state: AppRegionState) => void): (() => void) => {
      const handler = (_event: unknown, state: AppRegionState) => callback(state)
      ipcRenderer.on('region:stateChanged', handler)
      return () => ipcRenderer.removeListener('region:stateChanged', handler)
    }
  },

  purchase: {
    setPendingIntent: (
      intent: PendingPurchaseIntentInput | null
    ): Promise<{ ok: true; expiresAt?: number } | { ok: false; code: string }> =>
      ipcRenderer.invoke('purchase:setPendingIntent', intent),

    onResume: (callback: (intent: PendingPurchaseIntent) => void): (() => void) => {
      const handler = (_event: unknown, intent: PendingPurchaseIntent) => callback(intent)
      ipcRenderer.on('purchase:resume', handler)
      return () => ipcRenderer.removeListener('purchase:resume', handler)
    }
  }
}
