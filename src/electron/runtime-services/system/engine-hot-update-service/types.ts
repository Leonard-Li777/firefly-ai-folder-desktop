/**
 * 双引擎独立热更新 — 常量与类型定义
 */

import type {
  HotEngineEnvelope,
  HotEngineId,
  HotSwapResult,
  HotUpdateRootState,
  SlotRecord
} from '@firefly/shared'

export const HOT_ENVELOPE_BASE_URL = 'https://download.iocn.cn/firefly-resources/hot-engines'
export const HOT_ARCHIVE_R2_BASE = 'https://download.iocn.cn/firefly-resources'
export const HOT_ARCHIVE_GH_BASE =
  'https://github.com/Leonard-Li777/firefly-resources/releases/download/resources'
export const STARTUP_POLL_DELAY_MS = 45_000
export const PERIODIC_POLL_INTERVAL_MS = 6 * 60 * 60 * 1000
export const ORPHAN_STAGING_TTL_MS = 30 * 60 * 1000
export const CONTRACT_FAILURE_BASE_BACKOFF_MS = 6 * 60 * 60 * 1000
export const CONTRACT_FAILURE_MAX_BACKOFF_MS = 24 * 60 * 60 * 1000
export const TRANSIENT_FAILURE_BASE_BACKOFF_MS = 5 * 60 * 1000
export const TRANSIENT_FAILURE_MAX_BACKOFF_MS = 30 * 60 * 1000
export const DEFECTIVE_PACKAGE_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const COLD_START_STALE_TEMP_TTL_MS = 24 * 60 * 60 * 1000
export const AV_RENAME_BACKOFF_MS = [50, 150, 400, 1000] as const
export const AV_TRANSIENT_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])

export type FailureKind = 'contractFailure' | 'transientFailure'

export interface NegativeCacheEntry {
  version: string
  archiveSha256: string
  kind: FailureKind
  failures: number
  nextRetryAt: number
  reason: string
}

export interface EngineRuntimeAdapter {
  stop: () => Promise<void>
  start: () => Promise<boolean>
  probe: () => Promise<boolean>
  isRunning?: () => boolean
  getRunningExecutablePath?: () => string | null
  killOwnProcess?: () => Promise<void> | void
}

export interface HotUpdateCheckOutcome {
  engineId: HotEngineId
  action:
    | 'skipped_or_rejected'
    | 'needs_shell_upgrade'
    | 'revoked_to_bundled'
    | 'ready_to_swap'
    | 'swapped'
    | 'swap_failed'
    | 'fetch_error'
  reason?: string
  swapResult?: HotSwapResult
}

export interface CompanionHydrationResult {
  ok: boolean
  errors: string[]
  repairedFiles: string[]
  errorCode?: 'ERR_COMPANION_ABI_MISMATCH' | 'ERR_COMPANION_CLOSURE_FAILED'
}

export interface BaselineVerifyResult {
  ok: boolean
  errors: string[]
  baselineExePath: string
}

export interface DefectivePackageRecord {
  version: string
  platform: string
  arch: string
  digestOrSize: string
  reason: string
  recordedAt: number
  expiresAt: number
}

export interface PersistedHotUpdateRootState extends HotUpdateRootState {
  defectivePackages?: Partial<Record<HotEngineId, DefectivePackageRecord[]>>
}

export interface SlotMetaRecord {
  version: string
  sha256: string
  platform: string
  arch: string
  installedAt: string
}

export interface BackgroundRepairOutcome {
  engineId: HotEngineId
  status: 'repaired' | 'repair_superseded' | 'failed'
  reason?: string
  slot?: SlotRecord
}

export interface EngineHotUpdateServiceOptions {
  stateFilePath?: string
  slotsRootDir?: string
  desktopVersion?: string
  bundledResourcesDir?: string
  buildIdentityPath?: string
  platform?: 'win32' | 'darwin' | 'linux'
  fetchEnvelope?: (engineId: HotEngineId) => Promise<HotEngineEnvelope>
  downloadArchive?: (assetName: string, destPath: string, meta?: { size?: number; sha256?: string }) => Promise<void>
  extractArchive?: (archivePath: string, targetDir: string) => void | Promise<void>
  renameFn?: (src: string, dst: string) => void | Promise<void>
  avBackoffMs?: readonly number[]
  resolveBaselineExe?: (engineId: HotEngineId) => string | null | Promise<string | null>
  /** 仅在明确传入 stateFilePath 构造且尚无持久 activeSlot 时自动就绪；有历史 activeSlot 必须经 reconcileActiveSlotsOnStartup 放行 */
  skipStartupReconcileGate?: boolean
}
