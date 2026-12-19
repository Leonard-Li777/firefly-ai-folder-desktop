/**
 * AvEnhanceSetupService 锁管理、类型契约与纯函数校验工具 (Spec v1.11.1 §2.4 / Ticket 05)
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { logger, LogCategory, isPathEqual } from '@firefly/shared'
import type {
  ChunkDownloadOptions,
  VerifiedDownloadResult,
  DiskSpaceCheckResult
} from '../system/file-download-service'
import type { ModuleInstallState } from '../database/dao/modular-resource-dao'

export type AvEnhanceModuleId = 'av_embed' | 'av_video'
export type AvEnhanceDaoModuleId = 'wemm-stage2-omni-0.9b' | 'wemm-stage3-video-2b'
export type WeMMComputeBackend = 'vulkan' | 'cuda'

export const WEMM_MODEL_DOWNLOAD_BLOCK_SIZE = 32 * 1024 * 1024 // 32 MiB
export const WEMM_LOCK_HEARTBEAT_INTERVAL_MS = 10_000
export const WEMM_LOCK_STALE_TIMEOUT_MS = 60_000
export const WEMM_UNINSTALL_FREE_WAIT_TIMEOUT_MS = 10_000
export const WEMM_UNINSTALL_FREE_POLL_INTERVAL_MS = 250
export const WEMM_MAX_REDIRECTS = 5
export const DEFAULT_WEMM_LATEST_URL = 'https://download.iocn.cn/wemm-servers/latest.json'
export const DEFAULT_WEMM_LATEST_FALLBACK_URL =
  'https://github.com/Leonard-Li777/firefly-ai-engine/releases/latest/download/latest.json'
export const WEMM_GITHUB_RELEASE_BASE_URL =
  'https://github.com/Leonard-Li777/firefly-ai-engine/releases/download'

export function buildGithubReleaseRuntimeFallbackUrl(version: string, fileName: string): string {
  const trimmedVer = String(version || '').trim()
  const normalizedVer = trimmedVer && !trimmedVer.startsWith('v') ? `v${trimmedVer}` : trimmedVer
  const safeVer = encodeURIComponent(normalizedVer)
  const safeName = encodeURIComponent(String(fileName || '').trim())
  return `${WEMM_GITHUB_RELEASE_BASE_URL}/wemm-servers-${safeVer}/${safeName}`
}

const ALLOWED_MODEL_DOWNLOAD_HOSTS = new Set([
  'huggingface.co',
  'hf-mirror.com',
  'modelscope.cn',
  'www.modelscope.cn',
  'download.iocn.cn',
  'github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com'
])

const ALLOWED_MODEL_DOWNLOAD_SUFFIXES = [
  '.huggingface.co',
  '.hf-mirror.com',
  '.modelscope.cn',
  '.githubusercontent.com',
  '.r2.dev',
  '.r2.cloudflarestorage.com',
  '.iocn.cn'
]

export function toDaoModuleId(moduleId: AvEnhanceModuleId): AvEnhanceDaoModuleId {
  return moduleId === 'av_embed' ? 'wemm-stage2-omni-0.9b' : 'wemm-stage3-video-2b'
}

export function toSetupModuleId(rawId: string): AvEnhanceModuleId | null {
  if (rawId === 'av_embed' || rawId === 'wemm-stage2-omni-0.9b') return 'av_embed'
  if (rawId === 'av_video' || rawId === 'wemm-stage3-video-2b') return 'av_video'
  return null
}

export type AvEnhanceSetupPhase =
  | 'idle'
  | 'waking_engine'
  | 'preflight'
  | 'downloading_runtime'
  | 'downloading_model'
  | 'committing'
  | 'uninstalling'
  | 'completed'
  | 'error'

export type AvEnhanceSetupErrorCode =
  | 'ERR_ENGINE_BINARY_MISSING'
  | 'ERR_ENGINE_START_FAILED'
  | 'ERR_ENGINE_BUSY'
  | 'ERR_MODELS_DIR_INVALID'
  | 'ERR_MIGRATION_IN_PROGRESS'
  | 'ERR_LOCK_HELD'
  | 'ERR_LOCK_LOST'
  | 'ERR_RELEASE_INVALID'
  | 'ERR_ENGINE_VERSION_TOO_LOW'
  | 'ERR_DISK_SPACE_INSUFFICIENT'
  | 'ERR_PROXY_AUTH_REQUIRED'
  | 'ERR_DOWNLOAD_FAILED'
  | 'ERR_CHECKSUM_MISMATCH'
  | 'ERR_UNINSTALL_BUSY'
  | 'ERR_PENDING_DELETE_LOCKED'
  | 'ERR_CANCELLED'

export interface AvEnhanceModuleSetupState {
  moduleId: AvEnhanceModuleId
  phase: AvEnhanceSetupPhase
  progress: number
  downloadedBytes: number
  totalBytes: number
  estimatedTotalBytes: number
  speedBytesPerSec?: number
  errorCode?: AvEnhanceSetupErrorCode
  missingDiskBytes?: number
  installState: ModuleInstallState
  hasPendingDelete?: boolean
  installedRuntimeVersion?: string
  latestRuntimeVersion?: string
  runtimeUpdateAvailable?: boolean
  updatedAtMs: number
}

export interface AvEnhanceSetupResult {
  ok: boolean
  moduleId: AvEnhanceModuleId
  state: AvEnhanceModuleSetupState
  errorCode?: AvEnhanceSetupErrorCode
}

export interface WeMMModelManifestFileEntry {
  role: 'language' | 'mmproj' | 'audio'
  name: string
  size: number
  sha256: string
}

export interface WeMMModelManifestV1 {
  schemaVersion: 1
  moduleId: AvEnhanceModuleId
  revision: string
  digest16: string
  committedAt: string
  files: WeMMModelManifestFileEntry[]
}

export interface LatestServerBinaryEntry {
  name: string
  serverApi: number
  size: number
  unpackedSize: number
  sha256: string
  url: string
  cudaVersion?: string
  minDriver?: string
  computeCapability?: { min: string; max: string }
}

export interface LatestServersManifest {
  schemaVersion: number
  version: string
  minEngineVersion?: string
  updatedAt: string
  modelsLock: {
    url: string
    sha256: string
  }
  servers: {
    'wemm-embed-server'?: Partial<
      Record<'win32-x64-vulkan' | 'win32-x64-cuda', LatestServerBinaryEntry>
    >
    'wemm-video-server'?: Partial<
      Record<'win32-x64-vulkan' | 'win32-x64-cuda', LatestServerBinaryEntry>
    >
  }
}

export interface WeMMModelsLockFile {
  schemaVersion: 1
  models: Record<
    AvEnhanceModuleId,
    {
      hf: { repo: string; revision: string }
      modelscope: { repo: string; revision: string } | null
      files: WeMMModelManifestFileEntry[]
    }
  >
}

export interface SetupReleaseSnapshot {
  readonly version: string
  readonly minEngineVersion?: string
  readonly serverApi: number
  readonly runtime: LatestServerBinaryEntry & { backend: WeMMComputeBackend }
  readonly model: {
    readonly moduleId: AvEnhanceModuleId
    readonly revision: string
    readonly digest16: string
    readonly hf: { repo: string; revision: string }
    readonly modelscope: { repo: string; revision: string } | null
    readonly files: readonly WeMMModelManifestFileEntry[]
  }
}

export interface WemmLockPayload {
  pid: number
  processStartTime: number
  executableName: string
  ownerNonce: string
  epoch: number
  purpose: 'download'
  createdAtMs: number
  heartbeatAtMs: number
}

export interface WemmLockHandle {
  readonly lockPath: string
  readonly ownerNonce: string
  readonly epoch: number
  lastHeartbeatAtMs: number
  lost: boolean
}

export type ProcessLivenessProbe = (
  pid: number,
  expectedStartTime?: number,
  expectedExe?: string
) => 'alive' | 'dead' | 'access_denied'

export interface WemmLockManagerOptions {
  lockPath: string
  now?: () => number
  pid?: number
  processStartTime?: number
  executableName?: string
  heartbeatIntervalMs?: number
  staleTimeoutMs?: number
  probeProcess?: ProcessLivenessProbe
}

export interface VerifiedFileSidecar {
  size: number
  mtimeMs: number
  sha256: string
}

export interface RuntimeCheckpointMeta {
  zipSha256: string
  version: string
  serverApi: number
  backend: WeMMComputeBackend
  unpackedSize: number
}

export interface WemmEngineProfileSnapshot {
  modelsDir: string
  engineVersion?: string
  nvidiaDriverVersion?: string
  cudaComputeCapability?: string
  embedRuntimeReady?: boolean
  embedModelReady?: boolean
  videoRuntimeReady?: boolean
  videoModelReady?: boolean
  focusState?: 'free' | 'idle_lease' | 'held' | 'revoking' | 'reclaim_pending' | 'quarantined'
}

export interface AvEnhanceSetupDaoAdapter {
  isReadySync?: () => boolean
  getInstallStateSync: (daoModuleId: AvEnhanceDaoModuleId) => ModuleInstallState
  updateInstallStateSync: (
    daoModuleId: AvEnhanceDaoModuleId,
    state: ModuleInstallState,
    errorMessage?: string
  ) => void
  activateExclusiveModuleSync: (daoModuleId: AvEnhanceDaoModuleId) => void
  hasPendingDeleteSync: (daoModuleId: AvEnhanceDaoModuleId) => boolean
  markPendingDeleteSync: (daoModuleId: AvEnhanceDaoModuleId, targetPath: string) => void
  clearPendingDeleteSync: (daoModuleId: AvEnhanceDaoModuleId) => void
  getPendingDeletePathsSync: (daoModuleId: AvEnhanceDaoModuleId) => string[]
}

export interface AvEnhanceSetupEngineAdapter {
  isBinaryAvailable: () => boolean
  ensureManagedTokenHost: (options: {
    explicit: boolean
    forceTakeover?: boolean
  }) => Promise<{ ok: boolean; code?: string; error?: string }>
  fetchWemmProfile: () => Promise<{ ok: boolean; status: number; data?: WemmEngineProfileSnapshot }>
  /** 切换运行组件或卸载前协作暂停活跃的 WeMM 增强波次，避免释放焦点后立刻重占 */
  pauseActiveWeMMWave?: () => Promise<void>
  requestStopWeMMFocus?: () => Promise<boolean>
  deleteWeMMModels: (targetSubdir: '_wemm/av_embed' | '_wemm/av_video') => Promise<{
    ok: boolean
    status: number
  }>
}

export interface AvEnhanceSetupServiceDeps {
  userDataPath?: string
  latestUrl?: string
  fallbackLatestUrls?: string[]
  allowDevLoopback?: boolean
  appRegion?: 'cn' | 'intl'
  now?: () => number
  engine?: AvEnhanceSetupEngineAdapter
  dao?: AvEnhanceSetupDaoAdapter
  fetchJson?: <T>(
    url: string,
    signal?: AbortSignal
  ) => Promise<{ ok: boolean; status: number; data?: T; rawText?: string }>
  downloadChunked?: (options: ChunkDownloadOptions) => Promise<VerifiedDownloadResult>
  probeModelSourceOrder?: (urls: string[], signal?: AbortSignal) => Promise<string[]>
  extractArchive?: (zipPath: string, destDir: string) => Promise<void>
  checkDiskSpaceFn?: (dirPath: string, requiredBytes: number) => DiskSpaceCheckResult
  reconcileIntentsFn?: (intentsDir: string) => Promise<number>
  atomicSwitchFn?: (stagingDir: string, targetDir: string, intentsDir: string) => Promise<void>
  removeDirFn?: (dirPath: string) => Promise<boolean>
  probeProcess?: ProcessLivenessProbe
  subscribePowerResume?: (cb: () => void) => () => void
  subscribeEngineReady?: (cb: () => void) => () => void
  onStateChanged?: (state: AvEnhanceModuleSetupState) => void
  uninstallFreeWaitTimeoutMs?: number
  uninstallFreePollIntervalMs?: number
}

function defaultProbeProcess(pid: number): 'alive' | 'dead' | 'access_denied' {
  if (!Number.isInteger(pid) || pid <= 0) return 'dead'
  try {
    process.kill(pid, 0)
    return 'alive'
  } catch (err: any) {
    if (err?.code === 'EPERM' || err?.code === 'EACCES') {
      return 'access_denied'
    }
    return 'dead'
  }
}

/**
 * 固定锚点 Fencing 互斥锁管理器（{userData}/run/wemm-models.lock）
 */
export class WemmModelsLockManager {
  private readonly lockPath: string
  private readonly now: () => number
  private readonly pid: number
  private readonly processStartTime: number
  private readonly executableName: string
  private readonly heartbeatIntervalMs: number
  private readonly staleTimeoutMs: number
  private readonly probeProcess: ProcessLivenessProbe

  constructor(options: WemmLockManagerOptions) {
    this.lockPath = options.lockPath
    this.now = options.now ?? (() => Date.now())
    this.pid = options.pid ?? process.pid
    this.processStartTime =
      options.processStartTime ?? Math.floor(Date.now() - process.uptime() * 1000)
    this.executableName = options.executableName ?? path.basename(process.execPath || 'electron')
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? WEMM_LOCK_HEARTBEAT_INTERVAL_MS
    this.staleTimeoutMs = options.staleTimeoutMs ?? WEMM_LOCK_STALE_TIMEOUT_MS
    this.probeProcess = options.probeProcess ?? defaultProbeProcess
  }

  public async acquire(purpose: 'download' = 'download'): Promise<WemmLockHandle | null> {
    await fs.promises.mkdir(path.dirname(this.lockPath), { recursive: true })
    const tryCreate = async (epoch: number): Promise<WemmLockHandle | null> => {
      const ownerNonce = crypto.randomUUID()
      const ts = this.now()
      const payload: WemmLockPayload = {
        pid: this.pid,
        processStartTime: this.processStartTime,
        executableName: this.executableName,
        ownerNonce,
        epoch,
        purpose,
        createdAtMs: ts,
        heartbeatAtMs: ts
      }
      try {
        const fh = await fs.promises.open(this.lockPath, 'wx')
        try {
          await fh.writeFile(JSON.stringify(payload, null, 2), 'utf8')
        } finally {
          await fh.close()
        }
        return { lockPath: this.lockPath, ownerNonce, epoch, lastHeartbeatAtMs: ts, lost: false }
      } catch (err: any) {
        if (err?.code === 'EEXIST') {
          return null
        }
        throw err
      }
    }

    const first = await tryCreate(1)
    if (first) return first

    // 锁文件已存在：仅当同时满足 心跳 > 60s 且 进程明确已死 才允许 rename + O_CREAT|O_EXCL 递增 epoch 回收
    const existing = await this.readLockPayload()
    if (!existing) {
      // 文件可能刚被释放，先尝试一次独占建锁
      const retried = await tryCreate(1)
      if (retried) return retried
      // 若仍存在且无法解析，视为损坏锁文件：仅当 mtime 超过 staleTimeoutMs 时安全 rename 回收
      try {
        const st = await fs.promises.stat(this.lockPath)
        if (this.now() - st.mtimeMs > this.staleTimeoutMs) {
          const corruptMovedPath = `${this.lockPath}.corrupt-${crypto.randomUUID()}`
          await fs.promises.rename(this.lockPath, corruptMovedPath)
          try {
            return await tryCreate(1)
          } finally {
            await fs.promises.unlink(corruptMovedPath).catch(() => {})
          }
        }
      } catch {
        return tryCreate(1)
      }
      return null
    }

    const ageMs = this.now() - existing.heartbeatAtMs
    if (ageMs <= this.staleTimeoutMs) {
      return null
    }

    const liveness = this.probeProcess(
      existing.pid,
      existing.processStartTime,
      existing.executableName
    )
    // 存活或权限受限（ACCESS_DENIED）一律保守不回收
    if (liveness === 'alive' || liveness === 'access_denied') {
      return null
    }

    const staleMovedPath = `${this.lockPath}.stale-${crypto.randomUUID()}`
    try {
      await fs.promises.rename(this.lockPath, staleMovedPath)
    } catch {
      return null
    }
    try {
      const nextEpoch = (Number.isInteger(existing.epoch) ? existing.epoch : 0) + 1
      return await tryCreate(nextEpoch)
    } finally {
      await fs.promises.unlink(staleMovedPath).catch(() => {})
    }
  }

  public async readLockPayload(): Promise<WemmLockPayload | null> {
    try {
      const raw = await fs.promises.readFile(this.lockPath, 'utf8')
      const parsed = JSON.parse(raw) as WemmLockPayload
      if (
        typeof parsed?.ownerNonce !== 'string' ||
        typeof parsed?.epoch !== 'number' ||
        typeof parsed?.heartbeatAtMs !== 'number'
      ) {
        return null
      }
      return parsed
    } catch {
      return null
    }
  }

  /** 校验当前句柄是否仍持有该锁（失锁标记 handle.lost = true 且绝不重建） */
  public async verifyOwnership(handle: WemmLockHandle): Promise<boolean> {
    if (handle.lost) return false
    const current = await this.readLockPayload()
    if (!current || current.ownerNonce !== handle.ownerNonce || current.epoch !== handle.epoch) {
      handle.lost = true
      return false
    }
    return true
  }

  /** 续约心跳（失锁或休眠超期绝不重建/覆盖，直接标记 lost 并返回 false） */
  public async renewHeartbeat(handle: WemmLockHandle): Promise<boolean> {
    if (handle.lost) return false
    if (this.now() - handle.lastHeartbeatAtMs > this.staleTimeoutMs) {
      handle.lost = true
      return false
    }
    const owned = await this.verifyOwnership(handle)
    if (!owned) return false
    const current = await this.readLockPayload()
    if (!current || current.ownerNonce !== handle.ownerNonce || current.epoch !== handle.epoch) {
      handle.lost = true
      return false
    }
    const nextTs = this.now()
    if (nextTs - handle.lastHeartbeatAtMs > this.staleTimeoutMs) {
      handle.lost = true
      return false
    }
    const updated: WemmLockPayload = {
      ...current,
      heartbeatAtMs: nextTs
    }
    const tmpPath = `${this.lockPath}.hb-${crypto.randomUUID()}`
    const transientRetryDelaysMs = [50, 100, 200]
    try {
      await fs.promises.writeFile(tmpPath, JSON.stringify(updated, null, 2), 'utf8')
      for (let attempt = 0; attempt <= transientRetryDelaysMs.length; attempt++) {
        if (this.now() - handle.lastHeartbeatAtMs > this.staleTimeoutMs) {
          await fs.promises.unlink(tmpPath).catch(() => {})
          handle.lost = true
          return false
        }
        // rename 前再次校验所有权，防止覆盖并发新锁
        if (!(await this.verifyOwnership(handle))) {
          await fs.promises.unlink(tmpPath).catch(() => {})
          return false
        }
        try {
          await fs.promises.rename(tmpPath, this.lockPath)
          handle.lastHeartbeatAtMs = nextTs
          return true
        } catch (err: any) {
          const code = err?.code
          const isTransientLock = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
          if (isTransientLock && attempt < transientRetryDelaysMs.length) {
            await new Promise<void>(resolve => setTimeout(resolve, transientRetryDelaysMs[attempt]))
            continue
          }
          throw err
        }
      }
      await fs.promises.unlink(tmpPath).catch(() => {})
      handle.lost = true
      return false
    } catch {
      await fs.promises.unlink(tmpPath).catch(() => {})
      handle.lost = true
      return false
    }
  }

  public startHeartbeat(handle: WemmLockHandle, onLost: () => void): () => void {
    let renewing = false
    const timer = setInterval(() => {
      if (renewing) return
      renewing = true
      void this.renewHeartbeat(handle)
        .then(ok => {
          if (!ok) {
            clearInterval(timer)
            onLost()
          }
        })
        .finally(() => {
          renewing = false
        })
    }, this.heartbeatIntervalMs)
    if (typeof (timer as NodeJS.Timeout).unref === 'function') {
      ;(timer as NodeJS.Timeout).unref()
    }
    return () => clearInterval(timer)
  }

  public async release(handle: WemmLockHandle): Promise<void> {
    if (handle.lost) return
    const owned = await this.verifyOwnership(handle)
    if (!owned) return
    await fs.promises.unlink(this.lockPath).catch(() => {})
  }
}

/** 比较点分版本号（如 "528.33" vs "560.94" 或 "7.5" vs "8.9"） */
export function compareDottedVersion(a: string, b: string): number {
  const pa = a
    .replace(/^v/i, '')
    .split('.')
    .map(n => Number.parseInt(n, 10) || 0)
  const pb = b
    .replace(/^v/i, '')
    .split('.')
    .map(n => Number.parseInt(n, 10) || 0)
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const va = pa[i] ?? 0
    const vb = pb[i] ?? 0
    if (va > vb) return 1
    if (va < vb) return -1
  }
  return 0
}

/**
 * 依据 latest.json 的只读 minDriver / computeCapability 与 Engine 硬件探针联合选型 cuda/vulkan
 */
export function selectRuntimeBackend(
  entries: Partial<Record<'win32-x64-vulkan' | 'win32-x64-cuda', LatestServerBinaryEntry>>,
  profile: { nvidiaDriverVersion?: string; cudaComputeCapability?: string }
): { backend: WeMMComputeBackend; entry: LatestServerBinaryEntry; reason: string } | null {
  const cudaEntry = entries['win32-x64-cuda']
  const vulkanEntry = entries['win32-x64-vulkan']

  if (
    cudaEntry &&
    cudaEntry.serverApi >= 1 &&
    profile.nvidiaDriverVersion &&
    profile.cudaComputeCapability &&
    cudaEntry.minDriver &&
    cudaEntry.computeCapability
  ) {
    const driverOk = compareDottedVersion(profile.nvidiaDriverVersion, cudaEntry.minDriver) >= 0
    const capMinOk =
      compareDottedVersion(profile.cudaComputeCapability, cudaEntry.computeCapability.min) >= 0
    const capMaxOk =
      compareDottedVersion(profile.cudaComputeCapability, cudaEntry.computeCapability.max) <= 0
    if (driverOk && capMinOk && capMaxOk) {
      return { backend: 'cuda', entry: cudaEntry, reason: 'cuda_qualified' }
    }
    logger.warn(
      LogCategory.SYSTEM,
      `[AvEnhanceSetup] 硬件探针未满足加速包门槛 (driver=${profile.nvidiaDriverVersion}, cap=${profile.cudaComputeCapability})，回退通用图形后端`
    )
  } else if (cudaEntry) {
    logger.warn(
      LogCategory.SYSTEM,
      '[AvEnhanceSetup] 硬件探针缺少完整显卡驱动或算力信息，显式选用通用图形后端'
    )
  }

  if (vulkanEntry && vulkanEntry.serverApi >= 1) {
    return { backend: 'vulkan', entry: vulkanEntry, reason: 'vulkan_fallback' }
  }
  return null
}

/**
 * 判定主机名是否属于环回地址、链路本地地址或 RFC1918 / ULA 私网地址（防 SSRF）
 */
export function isPrivateOrLoopbackHost(hostname: string): boolean {
  if (!hostname || typeof hostname !== 'string') return true
  let h = hostname.trim().toLowerCase()
  if (h.startsWith('[') && h.endsWith(']')) {
    h = h.slice(1, -1)
  }
  h = h.replace(/\.$/, '')
  if (!h) return true

  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h === 'ip6-localhost' ||
    h === 'ip6-loopback' ||
    h === '0.0.0.0' ||
    h === '::1' ||
    h === '::' ||
    h === '0:0:0:0:0:0:0:1' ||
    h === '0:0:0:0:0:0:0:0'
  ) {
    return true
  }

  // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  if (h.startsWith('::ffff:')) {
    const mapped = h.slice(7)
    if (mapped.includes('.')) {
      return isPrivateOrLoopbackHost(mapped)
    }
    const parts = mapped.split(':')
    if (parts.length === 2) {
      const hi = Number.parseInt(parts[0], 16)
      const lo = Number.parseInt(parts[1], 16)
      if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
        const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
        return isPrivateOrLoopbackHost(ipv4)
      }
    }
    return true
  }

  // IPv6 ULA (fc00::/7) 与 Link-Local (fe80::/10)
  if (h.includes(':')) {
    const firstHextet = h.split(':')[0] || ''
    if (/^f[cd][0-9a-f]{0,2}$/.test(firstHextet)) return true
    if (/^fe[89ab][0-9a-f]$/.test(firstHextet)) return true
    return false
  }

  // IPv4 点分十进制校验
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (ipv4Match) {
    const a = Number(ipv4Match[1])
    const b = Number(ipv4Match[2])
    const c = Number(ipv4Match[3])
    const d = Number(ipv4Match[4])
    if (a > 255 || b > 255 || c > 255 || d > 255) return true
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
  }

  return false
}

/**
 * 校验 URL 必须为 HTTPS 且目标主机非私网/环回地址（防 HTTP 降级与 SSRF）
 */
export function validateHttpsUrlNoSsrf(
  rawUrl: string,
  options?: { allowDevLoopback?: boolean }
): {
  ok: boolean
  url?: URL
  reason?: string
} {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return { ok: false, reason: 'invalid_url' }
  }
  const host = parsed.hostname.toLowerCase()
  if (
    options?.allowDevLoopback &&
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    (host === '127.0.0.1' || host === 'localhost')
  ) {
    return { ok: true, url: parsed }
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, reason: 'https_required' }
  }
  if (!parsed.hostname || isPrivateOrLoopbackHost(parsed.hostname)) {
    return { ok: false, reason: 'ssrf_private_host' }
  }
  return { ok: true, url: parsed }
}

/**
 * 校验模型/元数据/运行时下载首跳 URL：强制 HTTPS + 防 SSRF + 域名白名单
 */
export function validateModelDownloadUrl(
  rawUrl: string,
  options?: { allowDevLoopback?: boolean }
): boolean {
  const checked = validateHttpsUrlNoSsrf(rawUrl, options)
  if (!checked.ok || !checked.url) return false
  const host = checked.url.hostname.toLowerCase()
  if (options?.allowDevLoopback && (host === '127.0.0.1' || host === 'localhost')) {
    return true
  }
  if (ALLOWED_MODEL_DOWNLOAD_HOSTS.has(host)) return true
  if (ALLOWED_MODEL_DOWNLOAD_SUFFIXES.some(suffix => host.endsWith(suffix))) return true
  if (
    host === 'firefly-resources' ||
    host.startsWith('firefly-resources.') ||
    host.endsWith('.firefly-resources') ||
    host.includes('.firefly-resources.')
  ) {
    return true
  }
  return false
}

/**
 * 校验 Engine 权威 models_dir：必须为绝对路径、非磁盘根/系统保护目录且可写
 */
export async function validateModelsDir(modelsDir: string): Promise<boolean> {
  if (!modelsDir || typeof modelsDir !== 'string' || !path.isAbsolute(modelsDir)) {
    return false
  }
  const normalized = path.resolve(modelsDir)
  const parsed = path.parse(normalized)
  // 禁止磁盘根目录（如 C:\ 或 /）
  if (normalized === parsed.root) {
    return false
  }
  const lower = normalized.toLowerCase()
  const forbiddenPrefixes = [
    'c:\\windows',
    'c:\\program files',
    'c:\\program files (x86)',
    '/system',
    '/usr',
    '/bin',
    '/sbin',
    '/etc'
  ]
  if (
    forbiddenPrefixes.some(
      prefix =>
        lower === prefix || lower.startsWith(`${prefix}\\`) || lower.startsWith(`${prefix}/`)
    )
  ) {
    return false
  }
  try {
    await fs.promises.mkdir(normalized, { recursive: true })
    const probeFile = path.join(normalized, `.wemm-write-probe-${crypto.randomUUID()}`)
    await fs.promises.writeFile(probeFile, 'ok', 'utf8')
    await fs.promises.unlink(probeFile)
    return true
  } catch {
    return false
  }
}

export function getVolumeKey(targetPath: string): string {
  const resolved = path.resolve(targetPath)
  const root = path.parse(resolved).root
  return process.platform === 'win32' ? root.toUpperCase() : root
}

export async function readVerifiedSidecar(
  filePath: string,
  expectedSha256: string
): Promise<number> {
  const sidecarPath = `${filePath}.sha256.ok`
  try {
    const [fileStat, rawSidecar] = await Promise.all([
      fs.promises.stat(filePath),
      fs.promises.readFile(sidecarPath, 'utf8')
    ])
    const sidecar = JSON.parse(rawSidecar) as VerifiedFileSidecar
    if (
      sidecar.sha256 === expectedSha256 &&
      sidecar.size === fileStat.size &&
      Math.abs(sidecar.mtimeMs - fileStat.mtimeMs) < 1
    ) {
      return fileStat.size
    }
    // 篡改或 mtime 变化：立即清理失效边车
    await fs.promises.unlink(sidecarPath).catch(() => {})
    return 0
  } catch {
    return 0
  }
}

export async function writeVerifiedSidecarAtomic(
  filePath: string,
  expectedSha256: string
): Promise<void> {
  const st = await fs.promises.stat(filePath)
  const sidecarPath = `${filePath}.sha256.ok`
  const tmpPath = `${sidecarPath}.tmp-${crypto.randomUUID()}`
  const payload: VerifiedFileSidecar = {
    size: st.size,
    mtimeMs: st.mtimeMs,
    sha256: expectedSha256
  }
  await fs.promises.writeFile(tmpPath, JSON.stringify(payload), 'utf8')
  await fs.promises.rename(tmpPath, sidecarPath)
}

export { isPathEqual }
