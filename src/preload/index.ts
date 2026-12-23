/**
 * ModularResourceService 预加载 IPC 桥定义
 *
 * 供渲染进程 usePluginCenterStore 通过 window.electronAPI.modularResource 调用主进程
 * ModularResourceService 的生命周期编排能力与实时下载进度订阅。
 */

import { ipcRenderer } from 'electron'
import type {
  AvEnhanceItem,
  ResolvedWeMMConfig,
  SubtitleCapabilitySummaryResponse,
  SubtitleControlQueueRequest,
  SubtitleControlQueueResponse,
  SubtitleCuePatchEvent,
  SubtitleEditCueRequest,
  SubtitleEditCueResponse,
  SubtitleEnqueueBackgroundRequest,
  SubtitleEnqueueImmediateRequest,
  SubtitleJobProgressEvent,
  SubtitleJobRemovedEvent,
  SubtitleListQueueRequest,
  SubtitleListQueueResponse,
  SubtitleModelReadiness,
  SubtitleProbeTracksRequest,
  SubtitleProbeTracksResponse,
  SubtitleSeekRequest,
  SubtitleSeekResponse,
  SubtitleSetAutoBgExtractRequest,
  SubtitleStartSessionRequest,
  SubtitleStartSessionResponse,
  SubtitleStopSessionRequest,
  VideoSubtitleJobRecord,
  WeMMExecutionMode,
  WeMMIpcErrorCode
} from '@firefly/types'
import type {
  EnvironmentVisibilityEnvelope,
  IModularResourceBridge,
  ModularResourceProgressPayload,
  PluginModuleItem
} from '../renderer/stores/plugin-center-store'

export const modularResourcePreloadBridge: IModularResourceBridge = {
  list: (filter?: {
    scope?: 'market' | 'installed'
    category?: string
    includeDraft?: boolean
  }): Promise<PluginModuleItem[]> => ipcRenderer.invoke('modular-resource:list', filter),
  getDevMode: () => ipcRenderer.invoke('modular-resource:get-dev-mode'),
  setDevMode: (payload: { enabled: boolean }) =>
    ipcRenderer.invoke('modular-resource:set-dev-mode', payload),
  install: (moduleId: string, options?: { skipLocalPreset?: boolean }): Promise<PluginModuleItem> =>
    ipcRenderer.invoke('modular-resource:install', moduleId, options),
  enqueueBackgroundInstalls: (moduleIds: string[]): Promise<string[]> =>
    ipcRenderer.invoke('modular-resource:enqueue-background-installs', moduleIds),
  uninstall: (moduleId: string): Promise<PluginModuleItem> =>
    ipcRenderer.invoke('modular-resource:uninstall', moduleId),
  updateState: (
    moduleId: string,
    patch: {
      active?: boolean
      userConfig?: Record<string, unknown> | string | null
      selectedVariant?: string
      userConsent?: boolean
    }
  ): Promise<PluginModuleItem> =>
    ipcRenderer.invoke('modular-resource:update-state', moduleId, patch),
  abortAll: (): Promise<boolean> => ipcRenderer.invoke('modular-resource:abort-all'),
  reconcile: (): Promise<unknown> => ipcRenderer.invoke('modular-resource:reconcile'),
  smokeTest: (payload: {
    profile: 'classic_light' | 'gemma_unified'
    model_paths?: Record<string, string>
    test_tokens?: string[]
  }): Promise<{ success: boolean; latency_ms?: number; error?: string }> =>
    ipcRenderer.invoke('modular-resource:smoke-test', payload),
  getPendingTombstones: () => ipcRenderer.invoke('modular-resource:get-pending-tombstones'),
  hasPendingTombstones: () => ipcRenderer.invoke('modular-resource:has-pending-tombstones'),
  restartApp: () => ipcRenderer.invoke('modular-resource:restart-app'),
  exportOfflinePackage: (payload: { moduleId: string; targetFilePath?: string }) =>
    ipcRenderer.invoke('modular-resource:export-offline-package', payload),
  importOfflinePackage: (payload?: {
    archivePath?: string
    preferredEngineId?: string
    autoActivateModuleIds?: string[]
  }) => ipcRenderer.invoke('modular-resource:import-offline-package', payload),
  exportOfflineBundle: (): Promise<string | null> =>
    ipcRenderer.invoke('modular-resource:export-offline-bundle'),
  getEnvironmentVisibility: (): Promise<EnvironmentVisibilityEnvelope> =>
    ipcRenderer.invoke('modular-resource:get-environment-visibility'),
  setDeveloperMode: (payload: { enabled: boolean }): Promise<EnvironmentVisibilityEnvelope> =>
    ipcRenderer.invoke('modular-resource:set-developer-mode', payload),
  onEnvironmentVisibilityChanged: (callback: (envelope: EnvironmentVisibilityEnvelope) => void) => {
    const handler = (_event: unknown, envelope: EnvironmentVisibilityEnvelope) => callback(envelope)
    ipcRenderer.on('modular-resource:environment-visibility-changed', handler as any)
    return () => {
      ipcRenderer.removeListener('modular-resource:environment-visibility-changed', handler as any)
    }
  },
  pickAndImportLocalPlugin: () =>
    ipcRenderer.invoke('modular-resource:pick-and-import-local-plugin'),
  pickDirectory: async (): Promise<string | null> => {
    const res: any = await ipcRenderer.invoke('modular-resource:pick-directory')
    if (!res || res.canceled || !res.selectedPath) return null
    return res.selectedPath
  },
  getPluginDirInfo: () => ipcRenderer.invoke('modular-resource:get-plugin-dir-info'),
  validatePluginDir: (targetPath: string) =>
    ipcRenderer.invoke('modular-resource:validate-plugin-dir', { targetPath }),
  changePluginDir: (targetPath: string) =>
    ipcRenderer.invoke('modular-resource:change-plugin-dir', { targetPath }),
  // 首次运行引导期专用：不迁移、不冻结写操作，设定后紧接着就能安装插件
  applyInitialPluginDir: (targetPath: string) =>
    ipcRenderer.invoke('modular-resource:apply-initial-plugin-dir', { targetPath }),
  cancelDirMigration: () => ipcRenderer.invoke('modular-resource:cancel-dir-migration'),
  cleanupOldDir: () => ipcRenderer.invoke('modular-resource:cleanup-old-dir'),
  dismissOldDirCleanup: () => ipcRenderer.invoke('modular-resource:dismiss-old-dir-cleanup'),
  isOldDirCleanupDismissed: () =>
    ipcRenderer.invoke('modular-resource:is-old-dir-cleanup-dismissed'),
  onDirMigrationProgress: (callback: (payload: any) => void) => {
    const handler = (_event: unknown, payload: any) => callback(payload)
    ipcRenderer.on('modular-resource:dir-migration-progress', handler as any)
    return () => {
      ipcRenderer.removeListener('modular-resource:dir-migration-progress', handler as any)
    }
  },
  onProgress: (callback: (event: ModularResourceProgressPayload) => void) => {
    const handler = (_event: unknown, payload: ModularResourceProgressPayload) => callback(payload)
    ipcRenderer.on('modular-resource:progress', handler as any)
    return () => {
      ipcRenderer.removeListener('modular-resource:progress', handler as any)
    }
  },
  onOfflineImportProgress: (
    callback: (event: {
      stage: 'verifying' | 'extracting' | 'committing' | 'completed'
      fileName: string
      percentage: number
    }) => void
  ) => {
    const handler = (
      _event: unknown,
      payload: {
        stage: 'verifying' | 'extracting' | 'committing' | 'completed'
        fileName: string
        percentage: number
      }
    ) => callback(payload)
    ipcRenderer.on('modular-resource:offline-import-progress', handler as any)
    return () => {
      ipcRenderer.removeListener('modular-resource:offline-import-progress', handler as any)
    }
  },
  onCrash: (callback: (event: any) => void) => {
    const handler = (_event: unknown, data: any) => callback(data)
    ipcRenderer.on('plugin:crashed', handler as any)
    return () => {
      ipcRenderer.removeListener('plugin:crashed', handler as any)
    }
  }
}

export interface IHibernationBridge {
  getSnapshot: () => Promise<any>
  reclaimAll: () => Promise<{ success: boolean; releasedBytes: number }>
  forceReset: (targetId: string) => Promise<boolean>
  retryModule: (targetId: string) => Promise<boolean>
  onSnapshotChanged: (callback: (snapshot: any) => void) => () => void
}

export const hibernationPreloadBridge: IHibernationBridge = {
  getSnapshot: () => ipcRenderer.invoke('module-hibernation:get-snapshot'),
  reclaimAll: () => ipcRenderer.invoke('module-hibernation:reclaim-all'),
  forceReset: (targetId: string) => ipcRenderer.invoke('module-hibernation:force-reset', targetId),
  retryModule: (targetId: string) =>
    ipcRenderer.invoke('module-hibernation:retry-module', targetId),
  onSnapshotChanged: (callback: (snapshot: any) => void) => {
    const handler = (_event: unknown, snap: any) => callback(snap)
    ipcRenderer.on('module-hibernation:snapshot-changed', handler as any)
    return () => {
      ipcRenderer.removeListener('module-hibernation:snapshot-changed', handler as any)
    }
  }
}

import type {
  AvEnhanceModuleId,
  AvEnhanceModuleSetupState,
  AvEnhanceSetupResult
} from '../electron/runtime-services/ai/av-enhance-setup-lock'

export interface IAvEnhanceListFilter {
  directoryPrefix?: string
  maxDurationSec?: number
  preferredQueue?: 'stage2' | 'stage3'
  preemptRunning?: boolean
}

export interface IAvEnhanceErrorEnvelope {
  ok: false
  code: WeMMIpcErrorCode | 'ERR_NOT_INITIALIZED' | 'ERR_INTERNAL'
  reason?: string
  holdingWorkspaceId?: string
  message: string
}

export interface IAvEnhanceConfigEvent {
  workspaceId: string
  config: ResolvedWeMMConfig
}

export interface IAvEnhanceDisplayItem extends AvEnhanceItem {
  smartName?: string | null
  fileName?: string | null
  filePath?: string | null
  totalElapsedMs?: number | null
}

export interface IAvEnhanceBridge {
  getResolvedConfig: (
    workspaceId: string
  ) => Promise<{ ok: true; config: ResolvedWeMMConfig } | IAvEnhanceErrorEnvelope>
  listPendingVideos: (
    workspaceId: string,
    filter?: IAvEnhanceListFilter
  ) => Promise<{ ok: true; items: IAvEnhanceDisplayItem[] } | IAvEnhanceErrorEnvelope>
  getActiveProgress: () => Promise<
    | {
        ok: true
        running: boolean
        workspaceId?: string
        currentWave?: 'stage2' | 'stage3'
        pendingCount: number
        current: {
          workspaceId: string
          fileFingerprint: string
          fileName: string
          stage: 'stage2' | 'stage3'
          completedChunks: number
          totalChunks: number
          progressPct: number
        } | null
      }
    | IAvEnhanceErrorEnvelope
  >
  start: (
    workspaceId: string,
    filter?: IAvEnhanceListFilter
  ) => Promise<
    | { ok: true; jobId: string; mode: WeMMExecutionMode; pendingCount: number }
    | IAvEnhanceErrorEnvelope
  >
  pause: (workspaceId: string) => Promise<{ ok: true } | IAvEnhanceErrorEnvelope>
  retry: (workspaceId: string) => Promise<{ ok: true } | IAvEnhanceErrorEnvelope>
  clearDegradation: (workspaceId: string) => Promise<{ ok: true } | IAvEnhanceErrorEnvelope>
  prioritize: (
    workspaceId: string,
    fileFingerprint: string,
    segIndex: number,
    version: number
  ) => Promise<{ ok: true; version: number } | IAvEnhanceErrorEnvelope>
  onConfigChanged: (callback: (payload: IAvEnhanceConfigEvent) => void) => () => void
  onVramRecovered: (callback: (payload: IAvEnhanceConfigEvent) => void) => () => void
  getSetupState: (
    moduleId?: AvEnhanceModuleId
  ) => Promise<
    | { ok: true; states: Record<AvEnhanceModuleId, AvEnhanceModuleSetupState> }
    | { ok: true; state: AvEnhanceModuleSetupState }
    | IAvEnhanceErrorEnvelope
  >
  installModule: (moduleId: AvEnhanceModuleId) => Promise<AvEnhanceSetupResult>
  cancelSetup: (
    moduleId: AvEnhanceModuleId
  ) => Promise<{ ok: true } | { ok: false; errorCode: string }>
  uninstallModule: (moduleId: AvEnhanceModuleId) => Promise<AvEnhanceSetupResult>
  skipWorkspace: (
    workspaceId: string,
    queue: 'stage2' | 'stage3'
  ) => Promise<{ ok: true; skipped: number } | IAvEnhanceErrorEnvelope>
  onSetupStateChanged: (callback: (state: AvEnhanceModuleSetupState) => void) => () => void
}

export const avEnhancePreloadBridge: IAvEnhanceBridge = {
  getResolvedConfig: (workspaceId: string) =>
    ipcRenderer.invoke('av-enhance:get-resolved-config', workspaceId),
  listPendingVideos: (workspaceId: string, filter?: IAvEnhanceListFilter) =>
    ipcRenderer.invoke('av-enhance:list-pending-videos', workspaceId, filter),
  getActiveProgress: () => ipcRenderer.invoke('av-enhance:get-active-progress'),
  start: (workspaceId: string, filter?: IAvEnhanceListFilter) =>
    ipcRenderer.invoke('av-enhance:start', workspaceId, filter),
  pause: (workspaceId: string) => ipcRenderer.invoke('av-enhance:pause', workspaceId),
  retry: (workspaceId: string) => ipcRenderer.invoke('av-enhance:retry', workspaceId),
  clearDegradation: (workspaceId: string) =>
    ipcRenderer.invoke('av-enhance:clear-degradation', workspaceId),
  prioritize: (workspaceId: string, fileFingerprint: string, segIndex: number, version: number) =>
    ipcRenderer.invoke('av-enhance:prioritize', workspaceId, fileFingerprint, segIndex, version),
  skipWorkspace: (workspaceId: string, queue: 'stage2' | 'stage3') =>
    ipcRenderer.invoke('av-enhance:skip-workspace', workspaceId, queue),
  onConfigChanged: (callback: (payload: IAvEnhanceConfigEvent) => void) => {
    const handler = (_event: unknown, payload: IAvEnhanceConfigEvent) => callback(payload)
    ipcRenderer.on('av-enhance:config-changed', handler as any)
    return () => {
      ipcRenderer.removeListener('av-enhance:config-changed', handler as any)
    }
  },
  onVramRecovered: (callback: (payload: IAvEnhanceConfigEvent) => void) => {
    const handler = (_event: unknown, payload: IAvEnhanceConfigEvent) => callback(payload)
    ipcRenderer.on('av-enhance:vram-recovered', handler as any)
    return () => {
      ipcRenderer.removeListener('av-enhance:vram-recovered', handler as any)
    }
  },
  getSetupState: (moduleId?: AvEnhanceModuleId) =>
    ipcRenderer.invoke('av-enhance:setup-get-state', moduleId),
  installModule: (moduleId: AvEnhanceModuleId) =>
    ipcRenderer.invoke('av-enhance:setup-install', moduleId),
  cancelSetup: (moduleId: AvEnhanceModuleId) =>
    ipcRenderer.invoke('av-enhance:setup-cancel', moduleId),
  uninstallModule: (moduleId: AvEnhanceModuleId) =>
    ipcRenderer.invoke('av-enhance:setup-uninstall', moduleId),
  onSetupStateChanged: (callback: (state: AvEnhanceModuleSetupState) => void) => {
    const handler = (_event: unknown, state: AvEnhanceModuleSetupState) => callback(state)
    ipcRenderer.on('av-enhance:setup-state', handler as any)
    return () => {
      ipcRenderer.removeListener('av-enhance:setup-state', handler as any)
    }
  }
}

export interface ISubtitleBridge {
  probeTracks: (req: SubtitleProbeTracksRequest) => Promise<SubtitleProbeTracksResponse>
  startSession: (
    req: SubtitleStartSessionRequest
  ) => Promise<SubtitleStartSessionResponse | { cancelled: true; error: string }>
  stopSession: (req: SubtitleStopSessionRequest) => Promise<{ success: boolean }>
  seek: (req: SubtitleSeekRequest) => Promise<SubtitleSeekResponse>
  editCue: (req: SubtitleEditCueRequest) => Promise<SubtitleEditCueResponse>
  enqueueImmediate: (
    req: SubtitleEnqueueImmediateRequest
  ) => Promise<
    | { job: VideoSubtitleJobRecord; created: boolean; promoted: boolean }
    | { blockedReason: SubtitleModelReadiness }
  >
  enqueueBackground: (
    req: SubtitleEnqueueBackgroundRequest
  ) => Promise<{ jobs: VideoSubtitleJobRecord[]; blockedReason?: SubtitleModelReadiness }>
  listQueue: (req: SubtitleListQueueRequest) => Promise<SubtitleListQueueResponse>
  controlQueue: (req: SubtitleControlQueueRequest) => Promise<SubtitleControlQueueResponse>
  getCapability: () => Promise<SubtitleCapabilitySummaryResponse>
  setAutoBgExtract: (req: SubtitleSetAutoBgExtractRequest) => Promise<{
    success: boolean
    autoBgExtractEnabled: boolean
    onlyWhenIdle: boolean
    onlyOnAcPower: boolean
    defaultTargetLang: string
  }>
  onCuePatch: (callback: (event: SubtitleCuePatchEvent) => void) => () => void
  onJobProgress: (callback: (event: SubtitleJobProgressEvent) => void) => () => void
  onJobRemoved: (callback: (event: SubtitleJobRemovedEvent) => void) => () => void
}

export const subtitlePreloadBridge: ISubtitleBridge = {
  probeTracks: (req: SubtitleProbeTracksRequest) =>
    ipcRenderer.invoke('subtitle:probe-tracks', req),
  startSession: (req: SubtitleStartSessionRequest) =>
    ipcRenderer.invoke('subtitle:start-session', req),
  stopSession: (req: SubtitleStopSessionRequest) =>
    ipcRenderer.invoke('subtitle:stop-session', req),
  seek: (req: SubtitleSeekRequest) => ipcRenderer.invoke('subtitle:seek', req),
  editCue: (req: SubtitleEditCueRequest) => ipcRenderer.invoke('subtitle:edit-cue', req),
  enqueueImmediate: (req: SubtitleEnqueueImmediateRequest) =>
    ipcRenderer.invoke('subtitle:enqueue-immediate', req),
  enqueueBackground: (req: SubtitleEnqueueBackgroundRequest) =>
    ipcRenderer.invoke('subtitle:enqueue-background', req),
  listQueue: (req: SubtitleListQueueRequest) => ipcRenderer.invoke('subtitle:list-queue', req),
  controlQueue: (req: SubtitleControlQueueRequest) =>
    ipcRenderer.invoke('subtitle:control-queue', req),
  getCapability: () => ipcRenderer.invoke('subtitle:get-capability'),
  setAutoBgExtract: (req: SubtitleSetAutoBgExtractRequest) =>
    ipcRenderer.invoke('subtitle:set-auto-bg-extract', req),
  onCuePatch: (callback: (event: SubtitleCuePatchEvent) => void) => {
    const handler = (_event: unknown, payload: SubtitleCuePatchEvent) => callback(payload)
    ipcRenderer.on('subtitle:cue-patch', handler as any)
    return () => {
      ipcRenderer.removeListener('subtitle:cue-patch', handler as any)
    }
  },
  onJobProgress: (callback: (event: SubtitleJobProgressEvent) => void) => {
    const handler = (_event: unknown, payload: SubtitleJobProgressEvent) => callback(payload)
    ipcRenderer.on('subtitle:job-progress', handler as any)
    return () => {
      ipcRenderer.removeListener('subtitle:job-progress', handler as any)
    }
  },
  onJobRemoved: (callback: (event: SubtitleJobRemovedEvent) => void) => {
    const handler = (_event: unknown, payload: SubtitleJobRemovedEvent) => callback(payload)
    ipcRenderer.on('subtitle:job-removed', handler as any)
    return () => {
      ipcRenderer.removeListener('subtitle:job-removed', handler as any)
    }
  }
}

export default modularResourcePreloadBridge
