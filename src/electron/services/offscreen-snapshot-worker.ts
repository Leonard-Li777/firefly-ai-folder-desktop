/**
 * 2D 离屏抓拍 Worker (`OffscreenSnapshotWorker`)
 *
 * 规格对齐：Pro Design Asset Parsing & Multimodal Pipeline Spec v1.8.4 §2.2 / Ticket 05
 *
 * 核心安全与稳定性不变量：
 * 1. 独立非持久化 `partition: 'offscreen-snapshot'`（严禁 `persist:`），独立注册 `ff-preview`
 *    仅 `session` 只读分支（禁 `plugin` 分支）；`onBeforeRequest` 仅白名单放行引导页 URL、
 *    主仓 Flyfish 静态源、`ff-preview://session/`、`data:`、`blob:`、`about:blank`，
 *    拦截全部其余 `file:`/`http(s):`/`ws(s):`。
 * 2. 隐藏窗口强制 `sandbox: true, contextIsolation: true, nodeIntegration: false,
 *    backgroundThrottling: false, webgl: false, disableBlinkFeatures: 'WebGL,WebGL2'`，
 *    配置 `setWindowOpenHandler(() => ({ action: 'deny' }))`、`will-navigate` 拒跳、
 *    preload 置空 `alert/confirm/prompt`，并执行 bootstrap 断言 `getContext('webgl'/'webgl2') === null`。
 * 3. 仅处理 2D 且非 3D/WebGL 且非 `.dcm`/`.dicom`；串行队列 `max_active=1`, `max_pending=8`，
 *    去重键 `(canonical_path, file_fingerprint)`，入队前先查 `PRIVATE/thumbs` 命中即返 `CacheHit`。
 * 4. 统一绝对截止 `min(20_000, remaining_job_budget)` 与三段计时（`queue_wait ≤ 10s`、
 *    `nav_load ≤ 10s`、`paint ≤ 15s`），固定 `1024×1024` CSS px、`devicePixelRatio=1`，
 *    `capturePage → resize → toPNG`；空白帧仅在整幅全像素 RGBA 完全相同时触发。
 * 5. 空闲 60s / 20 任务 / `app.getAppMetrics()` 匹配 `webContents.getOSProcessId()` 工作集
 *    `> 300 MB` 销毁重建；全局熔断 `CLOSED → OPEN(60s) → HALF_OPEN`（内置极简静态 HTML 探针
 *    单 CAS + 60s→120s→300s→600s 退避）；文件级计数分轨（LRU `≤ 4096`，`busy_defer_count ≤ 8`
 *    永不拉黑，`crash_count >= 1` 标 `poison` / `>= 2` 本会话不再调度）。
 */

import path from 'node:path'
import filePoliciesJson from '../../../pro/packages/shared/resources/file-extension-policies.json'
import { OFFSCREEN_IPC_CHANNELS } from './offscreen-preload'
import type { ThumbnailCacheService, ThumbnailLookupResult } from './thumbnail-cache-service'

// ============================================================================
// 常量定义（严格对齐 Spec v1.8.4 §2.2）
// ============================================================================

export const OFFSCREEN_PARTITION = 'offscreen-snapshot'
export const OFFSCREEN_MAX_ACTIVE = 1
export const OFFSCREEN_MAX_PENDING = 8

export const OFFSCREEN_VIEWPORT_WIDTH = 1024
export const OFFSCREEN_VIEWPORT_HEIGHT = 1024
export const OFFSCREEN_DEVICE_PIXEL_RATIO = 1

export const OFFSCREEN_TOTAL_CAP_MS = 20_000
export const OFFSCREEN_QUEUE_WAIT_CAP_MS = 10_000
export const OFFSCREEN_NAV_LOAD_CAP_MS = 10_000
export const OFFSCREEN_PAINT_CAP_MS = 15_000

export const OFFSCREEN_IDLE_DESTROY_MS = 60_000
export const OFFSCREEN_MAX_TASKS_PER_WINDOW = 20
/** Electron `app.getAppMetrics().memory.workingSetSize` 单位为 KB；300 MB = 307,200 KB */
export const OFFSCREEN_MAX_WORKING_SET_KB = 300 * 1024

export const OFFSCREEN_CIRCUIT_BACKOFF_MS: readonly number[] = [
  60_000,
  120_000,
  300_000,
  600_000
]

export const FILE_COUNTER_MAX_ENTRIES = 4096
export const FILE_BUSY_DEFER_MAX = 8
export const FILE_CRASH_POISON_THRESHOLD = 1
export const FILE_CRASH_BLOCK_THRESHOLD = 2
export const FILE_CONTENT_FAIL_MAX = 2
export const FILE_CONTENT_FAIL_BACKOFF_MS: readonly number[] = [30_000, 120_000]

export const DEFAULT_OFFSCREEN_BOOTSTRAP_URL =
  'data:text/html;charset=utf-8,' +
  encodeURIComponent('<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>')

/**
 * 内置极简静态 HTML 健康探针页（与业务文件完全解耦，防止 poison 文件导致永久 OPEN）。
 * 绘制 2×2 非单色画布避免空白帧误判，并验证 WebGL 禁用断言。
 */
export const HEALTH_PROBE_HTML_DATA_URL =
  'data:text/html;charset=utf-8,' +
  encodeURIComponent(
    '<!doctype html><html><head><meta charset="utf-8"><style>' +
      'html,body{margin:0;padding:0;width:1024px;height:1024px;background:#ffffff;overflow:hidden}' +
      '#p{width:16px;height:16px;background:#1a73e8}' +
      '</style></head><body><div id="p"></div><script>' +
      '(function(){' +
      'if(window.__FF_OFFSCREEN__&&typeof window.__FF_OFFSCREEN__.signalReady==="function"){' +
      'window.__FF_OFFSCREEN__.signalReady({taskId:"__health_probe__",width:1024,height:1024});' +
      '}' +
      '})();' +
      '</script></body></html>'
  )

// ============================================================================
// SSOT 2D / 3D / DICOM 格式门控
// ============================================================================

const DICOM_EXTENSIONS = new Set<string>(['.dcm', '.dicom'])

const HARD_FORBIDDEN_3D_EXTENSIONS = new Set<string>([
  '.glb',
  '.gltf',
  '.fbx',
  '.obj',
  '.stl',
  '.3mf',
  '.blend',
  '.blend1',
  '.step',
  '.stp',
  '.iges',
  '.igs',
  '.ifc',
  '.dae',
  '.ply',
  '.usdz',
  '.usd',
  '.3ds',
  '.c4d',
  '.max',
  '.mb',
  '.ma'
])

/** 从 SSOT `file-extension-policies.json` 动态加载 3D 扩展名与 `offscreen_flyfish` 声明集合 */
const ssotModel3dExtensions: ReadonlySet<string> = (() => {
  const list: string[] =
    (filePoliciesJson as { categories?: { subcategories?: { model_3d?: string[] } } })
      ?.categories?.subcategories?.model_3d ?? []
  const merged = new Set<string>(HARD_FORBIDDEN_3D_EXTENSIONS)
  for (const ext of list) {
    if (typeof ext === 'string' && ext.trim()) {
      const normalized = ext.trim().toLowerCase()
      merged.add(normalized.startsWith('.') ? normalized : `.${normalized}`)
    }
  }
  return merged
})()

interface SsotProviderEntry {
  thumbnail?: string[]
  preview?: string
}

const ssotProvidersMap: Readonly<Record<string, SsotProviderEntry>> =
  ((filePoliciesJson as { perception_policies?: { providers?: Record<string, SsotProviderEntry> } })
    ?.perception_policies?.providers ?? {})

/** 2D Flyfish 可抓拍扩展名默认集合（SSOT 声明含 `offscreen_flyfish` 且补充通用 2D 文档/图表，严格排除 3D 与 DICOM） */
const DEFAULT_ELIGIBLE_2D_EXTENSIONS: ReadonlySet<string> = (() => {
  const set = new Set<string>([
    '.drawio',
    '.excalidraw',
    '.ofd',
    '.xmind',
    '.dwg',
    '.dxf',
    '.svg',
    '.pdf',
    '.typ',
    '.typst'
  ])
  for (const [ext, entry] of Object.entries(ssotProvidersMap)) {
    const normalized = ext.toLowerCase().startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`
    if (
      Array.isArray(entry?.thumbnail) &&
      entry.thumbnail.includes('offscreen_flyfish') &&
      !DICOM_EXTENSIONS.has(normalized) &&
      !ssotModel3dExtensions.has(normalized)
    ) {
      set.add(normalized)
    }
  }
  return set
})()

export interface EligibilityCheckResult {
  eligible: boolean
  extension: string
  reason?: 'dicom_forbidden' | '3d_webgl_forbidden' | 'extension_not_eligible'
}

/**
 * 归一化扩展名（小写、带前导点）。
 */
export function normalizeExtension(filePathOrExt: string): string {
  const trimmed = filePathOrExt.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('.') && !trimmed.includes('/') && !trimmed.includes('\\')) {
    return trimmed.toLowerCase()
  }
  return path.extname(trimmed).toLowerCase()
}

/**
 * 2D 离屏抓拍准入守卫：
 * - 硬性排除 `.dcm` / `.dicom` 与 DICOM MIME；
 * - 硬性排除全部 3D / WebGL 格式（`.glb`/`.gltf`/`.fbx`/`.step`/`.ifc`/`.obj`/`.stl` 等）；
 * - 校验扩展名位于 2D Flyfish 允许集合内。
 */
export function isEligibleForOffscreenSnapshot(input: {
  filePath?: string
  extension?: string
  mimeType?: string
  allowed2DExtensions?: ReadonlySet<string>
}): EligibilityCheckResult {
  const ext = normalizeExtension(input.extension ?? input.filePath ?? '')
  const mime = (input.mimeType ?? '').trim().toLowerCase()

  if (DICOM_EXTENSIONS.has(ext) || mime.includes('dicom')) {
    return { eligible: false, extension: ext, reason: 'dicom_forbidden' }
  }

  if (ssotModel3dExtensions.has(ext)) {
    return { eligible: false, extension: ext, reason: '3d_webgl_forbidden' }
  }

  // 若 SSOT 明确为该扩展名声明了 thumbnail 提供者且不包含 offscreen_flyfish，则拒入队
  const ssotEntry = ssotProvidersMap[ext]
  if (ssotEntry && Array.isArray(ssotEntry.thumbnail)) {
    if (!ssotEntry.thumbnail.includes('offscreen_flyfish')) {
      return { eligible: false, extension: ext, reason: 'extension_not_eligible' }
    }
    return { eligible: true, extension: ext }
  }

  const allowSet = input.allowed2DExtensions ?? DEFAULT_ELIGIBLE_2D_EXTENSIONS
  if (!ext || !allowSet.has(ext)) {
    return { eligible: false, extension: ext, reason: 'extension_not_eligible' }
  }

  return { eligible: true, extension: ext }
}

// ============================================================================
// 请求白名单与导航拦截（纯函数，主进程与单测共用）
// ============================================================================

export interface OffscreenRequestPolicy {
  /** 隐藏窗口自身 bootstrap 页面 URL（精确或同前缀匹配） */
  bootstrapUrl?: string
  /** 允许的隐藏窗口引导页 URL 列表 */
  allowedBootstrapUrls?: readonly string[]
  /** 主仓 Flyfish 静态资产源（如 `file:///.../resources/flyfish/` 或 `http://127.0.0.1:5173/flyfish/`） */
  flyfishStaticPrefixes?: readonly string[]
}

function normalizeUrlPrefix(raw: string): string {
  return raw.trim()
}

function matchesPrefix(url: string, prefix: string): boolean {
  const normalizedPrefix = normalizeUrlPrefix(prefix)
  if (!normalizedPrefix) return false
  if (url === normalizedPrefix) return true
  const basePrefix = normalizedPrefix.endsWith('/') ? normalizedPrefix : `${normalizedPrefix}/`
  return url.startsWith(basePrefix) || url.startsWith(`${normalizedPrefix}?`) || url.startsWith(`${normalizedPrefix}#`)
}

/**
 * 离屏窗口 `session.webRequest.onBeforeRequest` 严格白名单判定：
 * 仅放行：
 * 1. `about:blank`（窗口回收清理）
 * 2. `data:` 与 `blob:`
 * 3. `ff-preview://session/...`（严格拒绝 `ff-preview://plugin/...` 与其他 host）
 * 4. 隐藏窗口自身 bootstrap 页面 URL
 * 5. 主仓 Flyfish 静态资产源前缀
 * 其余全部 `file:` / `http:` / `https:` / `ws:` / `wss:` / 未知协议一律拦截。
 */
export function isOffscreenRequestUrlAllowed(
  rawUrl: string,
  policy: OffscreenRequestPolicy = {}
): { allowed: boolean; reason: string } {
  const trimmed = (rawUrl ?? '').trim()
  if (!trimmed) {
    return { allowed: false, reason: 'empty_url' }
  }

  if (trimmed === 'about:blank') {
    return { allowed: true, reason: 'about_blank' }
  }

  if (trimmed.startsWith('data:')) {
    return { allowed: true, reason: 'data_scheme' }
  }

  if (trimmed.startsWith('blob:')) {
    return { allowed: true, reason: 'blob_scheme' }
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { allowed: false, reason: 'invalid_url' }
  }

  // ff-preview:// 仅允许 session 分支，严禁 plugin 分支
  if (parsed.protocol === 'ff-preview:') {
    if (parsed.host === 'session') {
      return { allowed: true, reason: 'ff_preview_session' }
    }
    return { allowed: false, reason: 'ff_preview_non_session_forbidden' }
  }

  // 引导页 URL 白名单
  const bootstrapCandidates: string[] = []
  if (policy.bootstrapUrl) bootstrapCandidates.push(policy.bootstrapUrl)
  if (policy.allowedBootstrapUrls) bootstrapCandidates.push(...policy.allowedBootstrapUrls)
  for (const candidate of bootstrapCandidates) {
    if (matchesPrefix(trimmed, candidate)) {
      return { allowed: true, reason: 'bootstrap_url' }
    }
  }

  // 主仓 Flyfish 静态资产源前缀白名单
  if (policy.flyfishStaticPrefixes) {
    for (const prefix of policy.flyfishStaticPrefixes) {
      if (matchesPrefix(trimmed, prefix)) {
        return { allowed: true, reason: 'flyfish_static_asset' }
      }
    }
  }

  // 其余全部 file: / http: / https: / ws: / wss: 一律拦截
  return { allowed: false, reason: `blocked_scheme:${parsed.protocol}` }
}

/**
 * 离屏 `ff-preview://` 独立协议路由守卫：
 * 仅允许 `ff-preview://session/...` 委托至只读 `sessionHandler`，
 * 任何 `ff-preview://plugin/...` 或其他 host 直接返回 403。
 */
export async function handleOffscreenPreviewProtocolRequest(
  request: Request,
  sessionHandler: (req: Request) => Promise<Response>
): Promise<Response> {
  let parsed: URL
  try {
    parsed = new URL(request.url)
  } catch {
    return new Response('Invalid ff-preview URL', { status: 400 })
  }

  if (parsed.protocol !== 'ff-preview:' || parsed.host !== 'session') {
    return new Response('Forbidden: only ff-preview://session is allowed in offscreen-snapshot', {
      status: 403
    })
  }

  return sessionHandler(request)
}

// ============================================================================
// 空白帧检测（全像素 RGBA 完全相同判定）
// ============================================================================

/**
 * 检测抓拍图像是否为空白帧：
 * **仅当整幅图像所有像素 RGBA（或 BGRA，4 字节/像素）完全相同时返回 `true`**。
 * 只要存在任意 1 个像素的任一通道与首像素不同，即返回 `false`，避免误杀纯白底线稿/极简浅色 SVG。
 */
export function isBlankRgbaFrame(pixels: Uint8Array | Buffer): boolean {
  if (!pixels || pixels.byteLength < 4) {
    return true
  }
  const usableLength = pixels.byteLength - (pixels.byteLength % 4)
  if (usableLength < 4) {
    return true
  }

  const c0 = pixels[0]
  const c1 = pixels[1]
  const c2 = pixels[2]
  const c3 = pixels[3]

  for (let i = 4; i < usableLength; i += 4) {
    if (
      pixels[i] !== c0 ||
      pixels[i + 1] !== c1 ||
      pixels[i + 2] !== c2 ||
      pixels[i + 3] !== c3
    ) {
      return false
    }
  }

  return true
}

// ============================================================================
// 文件级计数分轨（进程内 LRU Map ≤ 4096）
// ============================================================================

export interface FileFailureCounterEntry {
  busyDeferCount: number
  crashCount: number
  contentFailCount: number
  poison: boolean
  terminalUnsupported: boolean
  lastUpdatedAt: number
}

/**
 * 进程内 LRU 文件级失败计数器（容量 `≤ 4096`，重启清空）：
 * - `busyDeferCount ≤ 8`（仅 `SkippedBusy`、排队超时、`429`；**永不标记 `poison`**）；
 * - `crashCount`（仅渲染超时/窗崩溃/worker崩溃；`>= 1` 标 `poison`，`>= 2` 本会话不再调度）；
 * - `contentFailCount ≤ 2`（仅 Omni `Failed`/`5xx`，不含 `429`，30s/120s 退避）。
 */
export class FileFailureCounterMap {
  private readonly maxEntries: number
  private readonly map = new Map<string, FileFailureCounterEntry>()
  private readonly nowFn: () => number

  constructor(maxEntries = FILE_COUNTER_MAX_ENTRIES, nowFn: () => number = () => Date.now()) {
    this.maxEntries = Math.max(1, maxEntries)
    this.nowFn = nowFn
  }

  get size(): number {
    return this.map.size
  }

  get(key: string): FileFailureCounterEntry | undefined {
    const entry = this.map.get(key)
    if (!entry) return undefined
    // 刷新 LRU 位置
    this.map.delete(key)
    this.map.set(key, entry)
    return entry
  }

  private getOrCreate(key: string): FileFailureCounterEntry {
    const existing = this.get(key)
    if (existing) return existing

    if (this.map.size >= this.maxEntries) {
      const oldestKey = this.map.keys().next().value
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey)
      }
    }

    const fresh: FileFailureCounterEntry = {
      busyDeferCount: 0,
      crashCount: 0,
      contentFailCount: 0,
      poison: false,
      terminalUnsupported: false,
      lastUpdatedAt: this.nowFn()
    }
    this.map.set(key, fresh)
    return fresh
  }

  /** 记录繁忙延后（`SkippedBusy` / 排队超时 / `429`）；绝不影响 `crashCount` 或 `poison` */
  recordBusyDefer(key: string): { entry: FileFailureCounterEntry; exceeded: boolean } {
    const entry = this.getOrCreate(key)
    entry.busyDeferCount += 1
    entry.lastUpdatedAt = this.nowFn()
    return {
      entry,
      exceeded: entry.busyDeferCount > FILE_BUSY_DEFER_MAX
    }
  }

  /** 记录渲染超时或窗口崩溃；`crashCount >= 1` 标 `poison`，`>= 2` 阻断本会话调度 */
  recordCrash(key: string): { entry: FileFailureCounterEntry; blocked: boolean } {
    const entry = this.getOrCreate(key)
    entry.crashCount += 1
    if (entry.crashCount >= FILE_CRASH_POISON_THRESHOLD) {
      entry.poison = true
    }
    entry.lastUpdatedAt = this.nowFn()
    return {
      entry,
      blocked: entry.crashCount >= FILE_CRASH_BLOCK_THRESHOLD
    }
  }

  /** 记录 Omni `Failed`/`5xx`（不含 `429`），返回建议退避毫秒数（超限返回 `null`） */
  recordContentFail(key: string): {
    entry: FileFailureCounterEntry
    exceeded: boolean
    retryAfterMs: number | null
  } {
    const entry = this.getOrCreate(key)
    entry.contentFailCount += 1
    entry.lastUpdatedAt = this.nowFn()
    const exceeded = entry.contentFailCount > FILE_CONTENT_FAIL_MAX
    const retryAfterMs = exceeded
      ? null
      : FILE_CONTENT_FAIL_BACKOFF_MS[
          Math.min(entry.contentFailCount - 1, FILE_CONTENT_FAIL_BACKOFF_MS.length - 1)
        ]
    return { entry, exceeded, retryAfterMs }
  }

  /** 标记确定性不可支持终态（`Unsupported`/`422`/`403`/`404`） */
  markTerminalUnsupported(key: string): FileFailureCounterEntry {
    const entry = this.getOrCreate(key)
    entry.terminalUnsupported = true
    entry.lastUpdatedAt = this.nowFn()
    return entry
  }

  isBlockedByPoison(key: string): boolean {
    const entry = this.map.get(key)
    return Boolean(entry && entry.crashCount >= FILE_CRASH_BLOCK_THRESHOLD)
  }

  isPoison(key: string): boolean {
    return Boolean(this.map.get(key)?.poison)
  }

  isBusyDeferExceeded(key: string): boolean {
    const entry = this.map.get(key)
    return Boolean(entry && entry.busyDeferCount > FILE_BUSY_DEFER_MAX)
  }

  clear(): void {
    this.map.clear()
  }
}

// ============================================================================
// 全局熔断状态机 (`CLOSED → OPEN → HALF_OPEN`)
// ============================================================================

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN'

export interface CircuitSnapshot {
  state: CircuitState
  backoffIndex: number
  currentBackoffMs: number
  openedAtMs: number | null
  nextProbeAtMs: number | null
  probeInFlight: boolean
}

export class OffscreenCircuitBreaker {
  private state: CircuitState = 'CLOSED'
  private backoffIndex = 0
  private openedAtMs: number | null = null
  private nextProbeAtMs: number | null = null
  private probeInFlight = false
  private readonly nowFn: () => number
  private readonly backoffSchedule: readonly number[]

  constructor(
    nowFn: () => number = () => Date.now(),
    backoffSchedule: readonly number[] = OFFSCREEN_CIRCUIT_BACKOFF_MS
  ) {
    this.nowFn = nowFn
    this.backoffSchedule = backoffSchedule
  }

  getSnapshot(): CircuitSnapshot {
    return {
      state: this.state,
      backoffIndex: this.backoffIndex,
      currentBackoffMs: this.backoffSchedule[this.backoffIndex] ?? 60_000,
      openedAtMs: this.openedAtMs,
      nextProbeAtMs: this.nextProbeAtMs,
      probeInFlight: this.probeInFlight
    }
  }

  /** 业务任务是否允许进入 Worker 队列（仅 CLOSED 允许） */
  canAcceptBusinessTask(): boolean {
    return this.state === 'CLOSED'
  }

  /** 触发熔断 OPEN（初始 60s，或在探针失败时按 60s→120s→300s→600s 指数退避） */
  tripOpen(escalateBackoff = false): void {
    const now = this.nowFn()
    if (escalateBackoff) {
      this.backoffIndex = Math.min(this.backoffIndex + 1, this.backoffSchedule.length - 1)
    } else if (this.state === 'CLOSED') {
      this.backoffIndex = 0
    }
    const backoffMs = this.backoffSchedule[this.backoffIndex] ?? 60_000
    this.state = 'OPEN'
    this.openedAtMs = now
    this.nextProbeAtMs = now + backoffMs
  }

  /**
   * 原子 CAS 尝试获取唯一的 `HALF_OPEN` 健康探针槽位：
   * - 仅当处于 `OPEN` 且冷却期已满且 `probeInFlight === false` 时转入 `HALF_OPEN` 并返回 `true`；
   * - 并发调用时仅 1 个调用者获得 `true`，其余一律返回 `false`。
   */
  tryAcquireHalfOpenProbe(): boolean {
    if (this.state !== 'OPEN') return false
    if (this.probeInFlight) return false
    const now = this.nowFn()
    if (this.nextProbeAtMs !== null && now < this.nextProbeAtMs) {
      return false
    }
    this.state = 'HALF_OPEN'
    this.probeInFlight = true
    return true
  }

  /**
   * 归还探针结果（必须在 `finally` 块中调用，确保绝不泄漏 `probeInFlight` 锁）：
   * - `succeeded === true` → 转 `CLOSED` 并重置退避；
   * - `succeeded === false`（失败、超时或取消）→ 回 `OPEN` 并指数退避（60s→120s→300s→600s）。
   */
  completeHalfOpenProbe(succeeded: boolean): void {
    this.probeInFlight = false
    if (succeeded) {
      this.state = 'CLOSED'
      this.backoffIndex = 0
      this.openedAtMs = null
      this.nextProbeAtMs = null
    } else {
      this.tripOpen(true)
    }
  }
}

// ============================================================================
// Electron 抽象适配层（主进程真实运行 + 无头单测可 100% 注入验证）
// ============================================================================

export interface NativeImageLike {
  resize(options: { width: number; height: number }): NativeImageLike
  toBitmap(): Buffer
  toPNG(): Buffer
  getSize(): { width: number; height: number }
}

export interface OffscreenWebContentsLike {
  getOSProcessId(): number
  isDestroyed(): boolean
  destroy(): void
  loadURL(url: string): Promise<void>
  executeJavaScript<T = unknown>(code: string): Promise<T>
  capturePage(rect?: { x: number; y: number; width: number; height: number }): Promise<NativeImageLike>
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' | 'allow' }): void
  on(event: string, listener: (...args: unknown[]) => void): void
  once(event: string, listener: (...args: unknown[]) => void): void
  removeListener(event: string, listener: (...args: unknown[]) => void): void
}

export interface OffscreenBrowserWindowLike {
  readonly webContents: OffscreenWebContentsLike
  isDestroyed(): boolean
  destroy(): void
  setContentSize?(width: number, height: number): void
}

export interface OffscreenSessionLike {
  protocol: {
    handle(scheme: string, handler: (request: Request) => Promise<Response>): void
  }
  webRequest: {
    onBeforeRequest(
      listener: (
        details: { url: string },
        callback: (response: { cancel?: boolean }) => void
      ) => void
    ): void
  }
}

export interface AppProcessMetricLike {
  pid: number
  type?: string
  memory: {
    workingSetSize: number
  }
}

export interface OffscreenBrowserWindowConfig {
  width: number
  height: number
  show: boolean
  useContentSize: boolean
  webPreferences: {
    partition: string
    sandbox: true
    contextIsolation: true
    nodeIntegration: false
    backgroundThrottling: false
    webgl: false
    disableBlinkFeatures: 'WebGL,WebGL2'
    preload: string
  }
}

export interface OffscreenElectronAdapter {
  getSessionFromPartition(partition: string): OffscreenSessionLike
  createBrowserWindow(config: OffscreenBrowserWindowConfig): OffscreenBrowserWindowLike
  getAppMetrics(): AppProcessMetricLike[]
  onIpc?(channel: string, listener: (event: unknown, payload: unknown) => void): void
  offIpc?(channel: string, listener: (event: unknown, payload: unknown) => void): void
}

// ============================================================================
// 任务输入/输出与 Worker 配置类型
// ============================================================================

export interface OffscreenSnapshotRequest {
  /** 规范绝对路径（用于去重键与挂载 `ff-preview://session/`） */
  canonicalPath: string
  /** 首轮 `/api/perceive` 产出的 `file_fingerprint` */
  fileFingerprint: string
  /** 文件扩展名（可选，默认从 `canonicalPath` 推导） */
  extension?: string
  /** 文件 MIME（可选，用于 DICOM 复核） */
  mimeType?: string
  /** 覆盖默认引导页 URL（例如带 sessionId / file 查询参数的 Flyfish 2D 引导页） */
  targetUrl?: string
  /** 当前单文件总任务的剩余预算毫秒数（与 20s 阶段上限取最小值） */
  remainingJobBudgetMs?: number
  /** 可选外部取消信号 */
  signal?: AbortSignal
}

export type OffscreenSnapshotResult =
  | {
      status: 'CacheHit'
      mappedDecision: 'NotNeeded'
      thumbKey: string
      thumbPath: string
      bytes: number
    }
  | {
      status: 'Captured'
      pngBuffer: Buffer
      width: number
      height: number
      durationMs: number
    }
  | {
      status: 'SkippedBusy'
      reason:
        | 'circuit_open'
        | 'circuit_half_open'
        | 'queue_full'
        | 'queue_wait_timeout'
        | 'deadline_exceeded_in_queue'
        | 'aborted_in_queue'
    }
  | {
      status: 'Unsupported'
      reason: 'dicom_forbidden' | '3d_webgl_forbidden' | 'extension_not_eligible' | 'poison_file_blocked'
    }
  | {
      status: 'Failed'
      reason:
        | 'nav_load_timeout'
        | 'paint_timeout'
        | 'blank_frame'
        | 'renderer_crashed'
        | 'renderer_error'
        | 'webgl_assertion_failed'
        | 'aborted'
        | 'internal_error'
      detail?: string
    }

export interface OffscreenSnapshotWorkerOptions {
  /** 独立非持久化 partition 名称（默认 `'offscreen-snapshot'`，严禁 `persist:`） */
  partition?: string
  /** 离屏 preload 脚本路径 */
  preloadPath?: string
  /** 默认隐藏窗口引导页 URL */
  bootstrapUrl?: string
  /** 允许的隐藏窗口引导页 URL 列表 */
  allowedBootstrapUrls?: readonly string[]
  /** 主仓 Flyfish 静态资产源前缀 */
  flyfishStaticPrefixes?: readonly string[]
  /** `ff-preview://session/` 只读流式处理器（默认复用 `previewResourceService.handleRequest`） */
  previewSessionHandler?: (request: Request) => Promise<Response>
  /** 可选受管缩略图缓存（入队前查询命中直接短路返回 `CacheHit`） */
  thumbnailCache?: Pick<ThumbnailCacheService, 'get'>
  /** 可选外部共享的文件级失败计数器 */
  fileCounters?: FileFailureCounterMap
  /** 可选允许的 2D 扩展名覆盖集合 */
  allowed2DExtensions?: ReadonlySet<string>
  /** 队列与超时参数（默认严格对齐 Spec） */
  maxPending?: number
  totalCapMs?: number
  queueWaitCapMs?: number
  navLoadCapMs?: number
  paintCapMs?: number
  idleDestroyMs?: number
  maxTasksPerWindow?: number
  maxWorkingSetKb?: number
  circuitBackoffScheduleMs?: readonly number[]
  /** 可选单调时钟（默认 `() => Date.now()`） */
  nowFn?: () => number
  /** 可选 Electron 适配层（未传时延迟绑定真实 `electron`） */
  electronAdapter?: OffscreenElectronAdapter
  /** 可选挂载/卸载 `ff-preview://session` 钩子 */
  mountPreviewSession?: (sessionId: string, filePath: string) => void
  unmountPreviewSession?: (sessionId: string) => void
  /** 可选目标 URL 构造器（默认基于 bootstrapUrl + sessionId） */
  buildRenderUrl?: (params: {
    bootstrapUrl: string
    sessionId: string
    canonicalPath: string
    extension: string
    taskId: string
  }) => string
}

interface PendingTaskItem {
  dedupeKey: string
  taskId: string
  request: OffscreenSnapshotRequest
  enqueuedAt: number
  taskDeadlineAt: number
  queueTimer?: ReturnType<typeof setTimeout>
  abortCleanup?: () => void
  settled: boolean
  resolve: (result: OffscreenSnapshotResult) => void
}

// ============================================================================
// 默认真实 Electron 适配层（延迟 require，避免纯 Node 单测加载原生 Electron）
// ============================================================================

function createDefaultElectronAdapter(): OffscreenElectronAdapter {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const electron = require('electron') as typeof import('electron')
  return {
    getSessionFromPartition(partition: string): OffscreenSessionLike {
      const ses = electron.session.fromPartition(partition)
      return {
        protocol: {
          handle: (scheme, handler) => {
            ses.protocol.handle(scheme, handler)
          }
        },
        webRequest: {
          onBeforeRequest: (listener) => {
            ses.webRequest.onBeforeRequest((details, callback) => {
              listener({ url: details.url }, callback)
            })
          }
        }
      }
    },
    createBrowserWindow(config: OffscreenBrowserWindowConfig): OffscreenBrowserWindowLike {
      const win = new electron.BrowserWindow({
        width: config.width,
        height: config.height,
        show: config.show,
        useContentSize: config.useContentSize,
        webPreferences: config.webPreferences
      })
      return win as unknown as OffscreenBrowserWindowLike
    },
    getAppMetrics(): AppProcessMetricLike[] {
      return electron.app.getAppMetrics() as unknown as AppProcessMetricLike[]
    },
    onIpc(channel, listener) {
      electron.ipcMain.on(channel, listener as Parameters<typeof electron.ipcMain.on>[1])
    },
    offIpc(channel, listener) {
      electron.ipcMain.removeListener(
        channel,
        listener as Parameters<typeof electron.ipcMain.removeListener>[1]
      )
    }
  }
}

async function defaultPreviewSessionHandler(request: Request): Promise<Response> {
  // 延迟引入，仅只读复用 previewResourceService.handleRequest（绝不修改 preview-resource-service.ts）
  const mod = await import('../runtime-services/preview/preview-resource-service')
  return mod.previewResourceService.handleRequest(request)
}

// ============================================================================
// OffscreenSnapshotWorker 核心实现
// ============================================================================

export class OffscreenSnapshotWorker {
  readonly partition: string
  readonly preloadPath: string
  readonly bootstrapUrl: string
  readonly maxPending: number
  readonly totalCapMs: number
  readonly queueWaitCapMs: number
  readonly navLoadCapMs: number
  readonly paintCapMs: number
  readonly idleDestroyMs: number
  readonly maxTasksPerWindow: number
  readonly maxWorkingSetKb: number

  readonly circuitBreaker: OffscreenCircuitBreaker
  readonly fileCounters: FileFailureCounterMap

  private readonly requestPolicy: OffscreenRequestPolicy
  private readonly previewSessionHandler: (request: Request) => Promise<Response>
  private readonly thumbnailCache?: Pick<ThumbnailCacheService, 'get'>
  private readonly allowed2DExtensions?: ReadonlySet<string>
  private readonly nowFn: () => number
  private readonly mountPreviewSession?: (sessionId: string, filePath: string) => void
  private readonly unmountPreviewSession?: (sessionId: string) => void
  private readonly buildRenderUrl?: OffscreenSnapshotWorkerOptions['buildRenderUrl']

  private electronAdapter?: OffscreenElectronAdapter
  private sessionInitialized = false
  private window: OffscreenBrowserWindowLike | null = null
  private tasksProcessedInWindow = 0
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private halfOpenTimer: ReturnType<typeof setTimeout> | null = null

  private activeCount = 0
  private readonly pendingQueue: PendingTaskItem[] = []
  private readonly inFlightPromises = new Map<string, Promise<OffscreenSnapshotResult>>()
  private taskSeq = 0

  /** 正在等待显式 ready / error 的当前渲染任务回调 */
  private currentReadyWaiter: {
    taskId: string
    resolve: (payload: { webglDisabled: boolean }) => void
    reject: (err: Error) => void
  } | null = null

  private ipcBound = false
  private readonly onRendererReadyIpc = (_event: unknown, rawPayload: unknown): void => {
    if (!this.currentReadyWaiter) return
    const payload = (rawPayload ?? {}) as { taskId?: string; webglDisabled?: boolean }
    if (payload.taskId && payload.taskId !== this.currentReadyWaiter.taskId) {
      return
    }
    const waiter = this.currentReadyWaiter
    this.currentReadyWaiter = null
    waiter.resolve({ webglDisabled: payload.webglDisabled !== false })
  }

  private readonly onRendererErrorIpc = (_event: unknown, rawPayload: unknown): void => {
    if (!this.currentReadyWaiter) return
    const payload = (rawPayload ?? {}) as { taskId?: string; code?: string; message?: string }
    if (payload.taskId && payload.taskId !== this.currentReadyWaiter.taskId) {
      return
    }
    const waiter = this.currentReadyWaiter
    this.currentReadyWaiter = null
    const err = new Error(payload.message ?? 'Offscreen renderer error')
    ;(err as Error & { code?: string }).code = payload.code ?? 'RENDERER_ERROR'
    waiter.reject(err)
  }

  /** 统计指标（便于诊断与单测断言） */
  private windowCreatedCount = 0
  private windowDestroyedCount = 0
  private probeExecutionCount = 0

  constructor(options: OffscreenSnapshotWorkerOptions = {}) {
    const partition = options.partition ?? OFFSCREEN_PARTITION
    if (partition.startsWith('persist:')) {
      throw new Error(
        `OffscreenSnapshotWorker partition must be non-persistent (got "${partition}")`
      )
    }
    this.partition = partition
    this.preloadPath = options.preloadPath ?? path.join(__dirname, 'offscreen-preload.js')
    this.bootstrapUrl = options.bootstrapUrl ?? DEFAULT_OFFSCREEN_BOOTSTRAP_URL
    this.maxPending = Math.max(0, options.maxPending ?? OFFSCREEN_MAX_PENDING)
    this.totalCapMs = options.totalCapMs ?? OFFSCREEN_TOTAL_CAP_MS
    this.queueWaitCapMs = options.queueWaitCapMs ?? OFFSCREEN_QUEUE_WAIT_CAP_MS
    this.navLoadCapMs = options.navLoadCapMs ?? OFFSCREEN_NAV_LOAD_CAP_MS
    this.paintCapMs = options.paintCapMs ?? OFFSCREEN_PAINT_CAP_MS
    this.idleDestroyMs = options.idleDestroyMs ?? OFFSCREEN_IDLE_DESTROY_MS
    this.maxTasksPerWindow = options.maxTasksPerWindow ?? OFFSCREEN_MAX_TASKS_PER_WINDOW
    this.maxWorkingSetKb = options.maxWorkingSetKb ?? OFFSCREEN_MAX_WORKING_SET_KB

    this.nowFn = options.nowFn ?? (() => Date.now())
    this.circuitBreaker = new OffscreenCircuitBreaker(
      this.nowFn,
      options.circuitBackoffScheduleMs ?? OFFSCREEN_CIRCUIT_BACKOFF_MS
    )
    this.fileCounters = options.fileCounters ?? new FileFailureCounterMap(FILE_COUNTER_MAX_ENTRIES, this.nowFn)

    this.requestPolicy = {
      bootstrapUrl: this.bootstrapUrl,
      allowedBootstrapUrls: options.allowedBootstrapUrls,
      flyfishStaticPrefixes: options.flyfishStaticPrefixes
    }
    this.previewSessionHandler = options.previewSessionHandler ?? defaultPreviewSessionHandler
    this.thumbnailCache = options.thumbnailCache
    this.allowed2DExtensions = options.allowed2DExtensions
    this.electronAdapter = options.electronAdapter
    this.mountPreviewSession = options.mountPreviewSession
    this.unmountPreviewSession = options.unmountPreviewSession
    this.buildRenderUrl = options.buildRenderUrl
  }

  private getAdapter(): OffscreenElectronAdapter {
    if (!this.electronAdapter) {
      this.electronAdapter = createDefaultElectronAdapter()
    }
    return this.electronAdapter
  }

  /** 返回当前 Worker 内部运行态指标 */
  getStats(): {
    activeCount: number
    pendingCount: number
    hasWindow: boolean
    tasksProcessedInWindow: number
    windowCreatedCount: number
    windowDestroyedCount: number
    probeExecutionCount: number
    circuit: CircuitSnapshot
  } {
    return {
      activeCount: this.activeCount,
      pendingCount: this.pendingQueue.length,
      hasWindow: this.window !== null && !this.window.isDestroyed(),
      tasksProcessedInWindow: this.tasksProcessedInWindow,
      windowCreatedCount: this.windowCreatedCount,
      windowDestroyedCount: this.windowDestroyedCount,
      probeExecutionCount: this.probeExecutionCount,
      circuit: this.circuitBreaker.getSnapshot()
    }
  }

  /**
   * 构造去重键 `(canonical_path, file_fingerprint)`。
   */
  static makeDedupeKey(canonicalPath: string, fileFingerprint: string): string {
    return `${canonicalPath}\0${fileFingerprint}`
  }

  /**
   * 初始化独立非持久化 `offscreen-snapshot` session：
   * 1. 独立注册 `ff-preview` 仅 `session` 只读分支（禁 `plugin` 分支）；
   * 2. 注册 `webRequest.onBeforeRequest` 严格白名单拦截器；
   * 3. 绑定 IPC 监听。
   */
  ensureSessionConfigured(): void {
    if (this.sessionInitialized) return
    const adapter = this.getAdapter()
    const ses = adapter.getSessionFromPartition(this.partition)

    // 独立注册 ff-preview 仅 session 只读分支（绝不注册 plugin 分支）
    ses.protocol.handle('ff-preview', async (request: Request) =>
      handleOffscreenPreviewProtocolRequest(request, this.previewSessionHandler)
    )

    // 严格白名单拦截一切非授权外发请求
    ses.webRequest.onBeforeRequest((details, callback) => {
      const check = isOffscreenRequestUrlAllowed(details.url, this.requestPolicy)
      callback({ cancel: !check.allowed })
    })

    if (!this.ipcBound && adapter.onIpc) {
      adapter.onIpc(OFFSCREEN_IPC_CHANNELS.RENDERER_READY, this.onRendererReadyIpc)
      adapter.onIpc(OFFSCREEN_IPC_CHANNELS.RENDERER_ERROR, this.onRendererErrorIpc)
      this.ipcBound = true
    }

    this.sessionInitialized = true
  }

  /**
   * 创建或复用隐藏 BrowserWindow（严格强制安全 webPreferences 与弹窗/导航锁闭）。
   */
  private ensureWindow(): OffscreenBrowserWindowLike {
    this.clearIdleTimer()
    this.ensureSessionConfigured()

    if (this.window && !this.window.isDestroyed()) {
      return this.window
    }

    const adapter = this.getAdapter()
    const win = adapter.createBrowserWindow({
      width: OFFSCREEN_VIEWPORT_WIDTH,
      height: OFFSCREEN_VIEWPORT_HEIGHT,
      show: false,
      useContentSize: true,
      webPreferences: {
        partition: this.partition,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        webgl: false,
        disableBlinkFeatures: 'WebGL,WebGL2',
        preload: this.preloadPath
      }
    })

    // 拒绝任何新开窗口
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

    // 拒绝任何非预期页面跳转
    win.webContents.on('will-navigate', (rawEvent: unknown, rawUrl: unknown) => {
      const targetUrl = typeof rawUrl === 'string' ? rawUrl : ''
      const check = isOffscreenRequestUrlAllowed(targetUrl, this.requestPolicy)
      if (!check.allowed) {
        const evt = rawEvent as { preventDefault?: () => void } | undefined
        evt?.preventDefault?.()
      }
    })

    // 监听渲染器崩溃：立即销毁重建并触发全局熔断 OPEN
    win.webContents.on('render-process-gone', () => {
      this.handleRendererCrash()
    })

    this.window = win
    this.tasksProcessedInWindow = 0
    this.windowCreatedCount += 1
    return win
  }

  private handleRendererCrash(): void {
    const waiter = this.currentReadyWaiter
    this.currentReadyWaiter = null
    if (waiter) {
      const err = new Error('Offscreen renderer process gone')
      ;(err as Error & { code?: string }).code = 'RENDERER_CRASHED'
      waiter.reject(err)
    }
    this.destroyWindow()
    if (this.circuitBreaker.canAcceptBusinessTask()) {
      this.circuitBreaker.tripOpen(false)
      this.scheduleHalfOpenProbeTimer()
    }
  }

  /**
   * 主动销毁隐藏窗口并清理空闲计时器。
   */
  destroyWindow(): void {
    this.clearIdleTimer()
    if (!this.window) return
    const win = this.window
    this.window = null
    this.tasksProcessedInWindow = 0
    try {
      if (!win.isDestroyed()) {
        if (!win.webContents.isDestroyed()) {
          win.webContents.destroy()
        }
        if (!win.isDestroyed()) {
          win.destroy()
        }
      }
    } catch {
      // ignore destroy errors
    }
    this.windowDestroyedCount += 1
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer()
    if (!this.window || this.window.isDestroyed()) return
    this.idleTimer = setTimeout(() => {
      if (this.activeCount === 0 && this.pendingQueue.length === 0) {
        this.destroyWindow()
      }
    }, this.idleDestroyMs)
    if (typeof (this.idleTimer as { unref?: () => void }).unref === 'function') {
      ;(this.idleTimer as { unref: () => void }).unref()
    }
  }

  private clearHalfOpenTimer(): void {
    if (this.halfOpenTimer !== null) {
      clearTimeout(this.halfOpenTimer)
      this.halfOpenTimer = null
    }
  }

  private scheduleHalfOpenProbeTimer(): void {
    this.clearHalfOpenTimer()
    const snap = this.circuitBreaker.getSnapshot()
    if (snap.state !== 'OPEN' || snap.nextProbeAtMs === null) return
    const delayMs = Math.max(0, snap.nextProbeAtMs - this.nowFn())
    this.halfOpenTimer = setTimeout(() => {
      void this.triggerHalfOpenProbeIfDue()
    }, delayMs)
    if (typeof (this.halfOpenTimer as { unref?: () => void }).unref === 'function') {
      ;(this.halfOpenTimer as { unref: () => void }).unref()
    }
  }

  /**
   * 查询隐藏窗口 Renderer 进程工作集内存（KB）：
   * 严格通过 `app.getAppMetrics()` 匹配 `webContents.getOSProcessId()`，
   * 绝不误用主进程 `process.memoryUsage().rss`。
   */
  getRendererWorkingSetKb(): number | null {
    if (!this.window || this.window.isDestroyed() || this.window.webContents.isDestroyed()) {
      return null
    }
    const osPid = this.window.webContents.getOSProcessId()
    if (!Number.isFinite(osPid) || osPid <= 0) return null
    const metrics = this.getAdapter().getAppMetrics()
    const matched = metrics.find((m) => m.pid === osPid)
    return matched ? matched.memory.workingSetSize : null
  }

  /**
   * 触发 `OPEN → HALF_OPEN` 单 CAS 内置静态 HTML 健康探针：
   * - 与业务文件彻底解耦，豁免 `queue_wait`；
   * - 仅允许 1 个探针在途，`finally` 必清标志；
   * - 成功转 `CLOSED` 并重置退避；失败/超时/取消回 `OPEN` 并按 60s→120s→300s→600s 退避。
   */
  async triggerHalfOpenProbeIfDue(): Promise<{ ran: boolean; succeeded: boolean }> {
    if (!this.circuitBreaker.tryAcquireHalfOpenProbe()) {
      return { ran: false, succeeded: false }
    }

    this.probeExecutionCount += 1
    let succeeded = false
    try {
      const probeDeadline = this.nowFn() + Math.min(this.totalCapMs, 10_000)
      const outcome = await this.executeRenderAndCapture({
        taskId: `__health_probe_${this.probeExecutionCount}__`,
        renderUrl: HEALTH_PROBE_HTML_DATA_URL,
        taskDeadlineAt: probeDeadline,
        isHealthProbe: true
      })
      succeeded = outcome.status === 'Captured'
    } catch {
      succeeded = false
    } finally {
      this.circuitBreaker.completeHalfOpenProbe(succeeded)
      if (!succeeded) {
        this.destroyWindow()
        this.scheduleHalfOpenProbeTimer()
      }
    }

    return { ran: true, succeeded }
  }

  /**
   * 请求 2D 离屏抓拍（公开主入口）：
   * 1. 格式准入检查（拒 3D/WebGL 与 `.dcm`/`.dicom`）；
   * 2. 入队前先查 `PRIVATE/thumbs` 缓存，命中直接短路返回 `CacheHit`；
   * 3. 校验 poison 文件（`crash_count >= 2` 拒调度）；
   * 4. 校验全局熔断（`OPEN`/`HALF_OPEN` 非探针业务任务不入队列，返 `SkippedBusy` 计 `busy_defer_count`）；
   * 5. 去重键 `(canonical_path, file_fingerprint)` 命中在途任务直接 join 同一 Promise；
   * 6. 满队列新键返 `SkippedBusy` 计 `busy_defer_count`；
   * 7. 入串行队列并在 `min(20_000, remaining_job_budget)` 总截止内执行三段计时抓拍。
   */
  async capture(request: OffscreenSnapshotRequest): Promise<OffscreenSnapshotResult> {
    // 1. 格式准入守卫（仅 2D、禁 3D/WebGL、禁 DICOM）
    const eligibility = isEligibleForOffscreenSnapshot({
      filePath: request.canonicalPath,
      extension: request.extension,
      mimeType: request.mimeType,
      allowed2DExtensions: this.allowed2DExtensions
    })
    if (!eligibility.eligible) {
      return {
        status: 'Unsupported',
        reason: eligibility.reason ?? 'extension_not_eligible'
      }
    }

    // 2. 入队前先查受管缩略图缓存 PRIVATE/thumbs
    if (this.thumbnailCache && request.fileFingerprint) {
      let cached: ThumbnailLookupResult | null = null
      try {
        cached = await this.thumbnailCache.get(request.fileFingerprint)
      } catch {
        cached = null
      }
      if (cached) {
        return {
          status: 'CacheHit',
          mappedDecision: 'NotNeeded',
          thumbKey: cached.thumbKey,
          thumbPath: cached.filePath,
          bytes: cached.bytes
        }
      }
    }

    const counterKey = request.fileFingerprint || request.canonicalPath

    // 3. 文件级 poison 检查（crash_count >= 2 本会话不再调度）
    if (this.fileCounters.isBlockedByPoison(counterKey)) {
      return {
        status: 'Unsupported',
        reason: 'poison_file_blocked'
      }
    }

    // 4. 全局熔断门控（OPEN / HALF_OPEN 业务任务一律不入队列，直接返 SkippedBusy）
    const circuitSnap = this.circuitBreaker.getSnapshot()
    if (!this.circuitBreaker.canAcceptBusinessTask()) {
      this.fileCounters.recordBusyDefer(counterKey)
      if (circuitSnap.state === 'OPEN') {
        // 若冷却已到，异步尝试单 CAS 静态探针（不影响本次业务任务立即返回 SkippedBusy）
        void this.triggerHalfOpenProbeIfDue()
        return { status: 'SkippedBusy', reason: 'circuit_open' }
      }
      return { status: 'SkippedBusy', reason: 'circuit_half_open' }
    }

    // 5. 剩余总预算校验（remaining <= 0 立即返回，计 busy_defer_count，不计 poison）
    const effectiveTotalCap =
      typeof request.remainingJobBudgetMs === 'number'
        ? Math.min(this.totalCapMs, request.remainingJobBudgetMs)
        : this.totalCapMs
    if (effectiveTotalCap <= 0) {
      this.fileCounters.recordBusyDefer(counterKey)
      return { status: 'SkippedBusy', reason: 'deadline_exceeded_in_queue' }
    }

    if (request.signal?.aborted) {
      this.fileCounters.recordBusyDefer(counterKey)
      return { status: 'SkippedBusy', reason: 'aborted_in_queue' }
    }

    // 6. 去重键命中在途任务：直接 join 同一 Promise，不占新槽位
    const dedupeKey = OffscreenSnapshotWorker.makeDedupeKey(
      request.canonicalPath,
      request.fileFingerprint
    )
    const existingPromise = this.inFlightPromises.get(dedupeKey)
    if (existingPromise) {
      return existingPromise
    }

    // 7. 队列容量检查（max_active = 1, max_pending = 8；满队列新键返 SkippedBusy）
    if (this.activeCount >= OFFSCREEN_MAX_ACTIVE && this.pendingQueue.length >= this.maxPending) {
      this.fileCounters.recordBusyDefer(counterKey)
      return { status: 'SkippedBusy', reason: 'queue_full' }
    }

    const enqueuedAt = this.nowFn()
    const taskDeadlineAt = enqueuedAt + effectiveTotalCap
    const taskId = `snap_${++this.taskSeq}`

    const taskPromise = new Promise<OffscreenSnapshotResult>((resolve) => {
      const item: PendingTaskItem = {
        dedupeKey,
        taskId,
        request,
        enqueuedAt,
        taskDeadlineAt,
        settled: false,
        resolve: (result) => {
          if (item.settled) return
          item.settled = true
          if (item.queueTimer !== undefined) {
            clearTimeout(item.queueTimer)
            item.queueTimer = undefined
          }
          item.abortCleanup?.()
          this.inFlightPromises.delete(dedupeKey)
          resolve(result)
        }
      }

      // 绑定排队阶段 AbortSignal
      if (request.signal) {
        const onAbort = (): void => {
          const idx = this.pendingQueue.indexOf(item)
          if (idx >= 0) {
            this.pendingQueue.splice(idx, 1)
            this.fileCounters.recordBusyDefer(counterKey)
            item.resolve({ status: 'SkippedBusy', reason: 'aborted_in_queue' })
          }
        }
        request.signal.addEventListener('abort', onAbort, { once: true })
        item.abortCleanup = () => request.signal?.removeEventListener('abort', onAbort)
      }

      // 绑定排队超时（queue_wait <= min(10_000, remaining)）：仅计 busy_defer_count，永不计 poison！
      const queueWaitBudget = Math.min(this.queueWaitCapMs, Math.max(0, taskDeadlineAt - this.nowFn()))
      item.queueTimer = setTimeout(() => {
        const idx = this.pendingQueue.indexOf(item)
        if (idx >= 0) {
          this.pendingQueue.splice(idx, 1)
          this.fileCounters.recordBusyDefer(counterKey)
          item.resolve({ status: 'SkippedBusy', reason: 'queue_wait_timeout' })
        }
      }, queueWaitBudget)
      if (typeof (item.queueTimer as { unref?: () => void }).unref === 'function') {
        ;(item.queueTimer as { unref: () => void }).unref()
      }

      this.pendingQueue.push(item)
      this.pumpQueue()
    })

    this.inFlightPromises.set(dedupeKey, taskPromise)
    return taskPromise
  }

  private pumpQueue(): void {
    if (this.activeCount >= OFFSCREEN_MAX_ACTIVE) return
    const next = this.pendingQueue.shift()
    if (!next) {
      this.armIdleTimer()
      return
    }
    if (next.settled) {
      this.pumpQueue()
      return
    }

    // 出队即停止排队计时器
    if (next.queueTimer !== undefined) {
      clearTimeout(next.queueTimer)
      next.queueTimer = undefined
    }

    const counterKey = next.request.fileFingerprint || next.request.canonicalPath

    // 二次校验熔断与剩余预算（防止在排队期间熔断打开或预算耗尽）
    if (!this.circuitBreaker.canAcceptBusinessTask()) {
      this.fileCounters.recordBusyDefer(counterKey)
      next.resolve({ status: 'SkippedBusy', reason: 'circuit_open' })
      this.pumpQueue()
      return
    }

    if (next.request.signal?.aborted) {
      this.fileCounters.recordBusyDefer(counterKey)
      next.resolve({ status: 'SkippedBusy', reason: 'aborted_in_queue' })
      this.pumpQueue()
      return
    }

    if (next.taskDeadlineAt - this.nowFn() <= 0) {
      this.fileCounters.recordBusyDefer(counterKey)
      next.resolve({ status: 'SkippedBusy', reason: 'deadline_exceeded_in_queue' })
      this.pumpQueue()
      return
    }

    this.activeCount += 1
    void this.runTask(next).finally(() => {
      this.activeCount = Math.max(0, this.activeCount - 1)
      this.pumpQueue()
    })
  }

  private async runTask(item: PendingTaskItem): Promise<void> {
    const counterKey = item.request.fileFingerprint || item.request.canonicalPath
    const sessionId = `offscreen_${item.taskId}`
    const ext = normalizeExtension(item.request.extension ?? item.request.canonicalPath)

    let sessionMounted = false
    try {
      if (this.mountPreviewSession) {
        this.mountPreviewSession(sessionId, item.request.canonicalPath)
        sessionMounted = true
      }

      const renderUrl =
        item.request.targetUrl ??
        (this.buildRenderUrl
          ? this.buildRenderUrl({
              bootstrapUrl: this.bootstrapUrl,
              sessionId,
              canonicalPath: item.request.canonicalPath,
              extension: ext,
              taskId: item.taskId
            })
          : this.bootstrapUrl)

      const result = await this.executeRenderAndCapture({
        taskId: item.taskId,
        renderUrl,
        taskDeadlineAt: item.taskDeadlineAt,
        signal: item.request.signal,
        isHealthProbe: false
      })

      // 渲染超时、崩溃、空白帧、WebGL 断言失败触发窗口销毁重建，且渲染超时/崩溃计入 crash_count
      if (result.status === 'Failed') {
        this.destroyWindow()
        if (
          result.reason === 'nav_load_timeout' ||
          result.reason === 'paint_timeout' ||
          result.reason === 'renderer_crashed'
        ) {
          this.fileCounters.recordCrash(counterKey)
        }
      } else if (result.status === 'Captured') {
        await this.postTaskRecycleCheck()
      }

      item.resolve(result)
    } catch (err) {
      this.destroyWindow()
      this.fileCounters.recordCrash(counterKey)
      item.resolve({
        status: 'Failed',
        reason: 'internal_error',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      if (sessionMounted && this.unmountPreviewSession) {
        try {
          this.unmountPreviewSession(sessionId)
        } catch {
          // ignore unmount errors
        }
      }
    }
  }

  /**
   * 单次任务后窗口生命周期检查：
   * 1. 累计 20 个任务 → 销毁重建；
   * 2. `app.getAppMetrics()` 匹配隐藏窗口 Renderer `getOSProcessId()` 工作集 `> 300 MB` → 销毁重建；
   * 3. 否则加载 `about:blank` 清理页面内存。
   */
  private async postTaskRecycleCheck(): Promise<void> {
    this.tasksProcessedInWindow += 1

    if (this.tasksProcessedInWindow >= this.maxTasksPerWindow) {
      this.destroyWindow()
      return
    }

    const workingSetKb = this.getRendererWorkingSetKb()
    if (workingSetKb !== null && workingSetKb > this.maxWorkingSetKb) {
      this.destroyWindow()
      return
    }

    // 复用窗口时先导航回 about:blank 释放 DOM/Canvas 内存
    if (this.window && !this.window.isDestroyed() && !this.window.webContents.isDestroyed()) {
      try {
        await this.window.webContents.loadURL('about:blank')
      } catch {
        this.destroyWindow()
      }
    }
  }

  /**
   * 执行导航加载（`nav_load_budget ≤ 10s`）+ 显式 ready/2×rAF 等待（`paint_budget ≤ 15s`）
   * + `capturePage → resize(1024×1024) → 空白帧校验 → toPNG`。
   */
  private async executeRenderAndCapture(params: {
    taskId: string
    renderUrl: string
    taskDeadlineAt: number
    signal?: AbortSignal
    isHealthProbe: boolean
  }): Promise<OffscreenSnapshotResult> {
    const startedAt = this.nowFn()
    const win = this.ensureWindow()
    const wc = win.webContents

    // 校验导航 URL 自身符合白名单
    const urlCheck = isOffscreenRequestUrlAllowed(params.renderUrl, this.requestPolicy)
    if (!urlCheck.allowed) {
      return {
        status: 'Failed',
        reason: 'renderer_error',
        detail: `Disallowed render URL: ${urlCheck.reason}`
      }
    }

    // ---------- 阶段 A：导航加载（每次任务独立计时 nav_load_budget ≤ 10s） ----------
    const navRemaining = Math.min(this.navLoadCapMs, params.taskDeadlineAt - this.nowFn())
    if (navRemaining <= 0) {
      return { status: 'Failed', reason: 'nav_load_timeout', detail: 'No budget left for navigation' }
    }

    // 预先挂好显式 ready 等待器（避免 loadURL 返回前快速静态页面已触发 IPC 而丢信号）
    const readyPromise = new Promise<{ webglDisabled: boolean }>((resolve, reject) => {
      this.currentReadyWaiter = {
        taskId: params.taskId,
        resolve,
        reject
      }
    })
    // 防止在阶段 A 失败提前返回时 readyPromise 成为 unhandledRejection
    readyPromise.catch(() => {})

    try {
      await this.raceWithTimeoutAndAbort(
        this.loadAndWaitDidFinishLoad(wc, params.renderUrl),
        navRemaining,
        params.signal,
        'nav_load_timeout'
      )
    } catch (err) {
      this.currentReadyWaiter = null
      return this.mapStageError(err, 'nav_load_timeout')
    }

    // ---------- 阶段 B：校验 readyState==='complete' + WebGL 双保险禁用断言 + 显式 ready + 2×rAF ----------
    const paintRemaining = Math.min(this.paintCapMs, params.taskDeadlineAt - this.nowFn())
    if (paintRemaining <= 0) {
      this.currentReadyWaiter = null
      return { status: 'Failed', reason: 'paint_timeout', detail: 'No budget left for paint' }
    }

    try {
      await this.raceWithTimeoutAndAbort(
        this.waitForReadyAndTwoRafs(wc, readyPromise),
        paintRemaining,
        params.signal,
        'paint_timeout'
      )
    } catch (err) {
      this.currentReadyWaiter = null
      return this.mapStageError(err, 'paint_timeout')
    }

    // ---------- 阶段 C：capturePage → resize(1024×1024) → 空白帧检测 → toPNG ----------
    const captureRemaining = params.taskDeadlineAt - this.nowFn()
    if (captureRemaining <= 0) {
      return { status: 'Failed', reason: 'paint_timeout', detail: 'No budget left for capturePage' }
    }

    try {
      const captured = await this.raceWithTimeoutAndAbort(
        wc.capturePage({
          x: 0,
          y: 0,
          width: OFFSCREEN_VIEWPORT_WIDTH,
          height: OFFSCREEN_VIEWPORT_HEIGHT
        }),
        captureRemaining,
        params.signal,
        'paint_timeout'
      )

      const resized = captured.resize({
        width: OFFSCREEN_VIEWPORT_WIDTH,
        height: OFFSCREEN_VIEWPORT_HEIGHT
      })

      const bitmap = resized.toBitmap()
      if (isBlankRgbaFrame(bitmap)) {
        return {
          status: 'Failed',
          reason: 'blank_frame',
          detail: 'Captured frame has identical RGBA across all pixels'
        }
      }

      const pngBuffer = resized.toPNG()
      const size = resized.getSize()
      return {
        status: 'Captured',
        pngBuffer,
        width: size.width || OFFSCREEN_VIEWPORT_WIDTH,
        height: size.height || OFFSCREEN_VIEWPORT_HEIGHT,
        durationMs: Math.max(0, this.nowFn() - startedAt)
      }
    } catch (err) {
      return this.mapStageError(err, 'paint_timeout')
    }
  }

  private async loadAndWaitDidFinishLoad(
    wc: OffscreenWebContentsLike,
    url: string
  ): Promise<void> {
    let finishResolve!: () => void
    let finishReject!: (err: Error) => void
    const didFinishPromise = new Promise<void>((resolve, reject) => {
      finishResolve = resolve
      finishReject = reject
    })

    const onFinish = (): void => {
      cleanup()
      finishResolve()
    }
    const onFail = (_evt: unknown, errorCode: unknown, errorDescription: unknown): void => {
      cleanup()
      const err = new Error(`did-fail-load (${String(errorCode)}): ${String(errorDescription)}`)
      ;(err as Error & { code?: string }).code = 'RENDERER_ERROR'
      finishReject(err)
    }
    const onGone = (): void => {
      cleanup()
      const err = new Error('render-process-gone during load')
      ;(err as Error & { code?: string }).code = 'RENDERER_CRASHED'
      finishReject(err)
    }
    const cleanup = (): void => {
      wc.removeListener('did-finish-load', onFinish)
      wc.removeListener('did-fail-load', onFail)
      wc.removeListener('render-process-gone', onGone)
    }

    wc.once('did-finish-load', onFinish)
    wc.once('did-fail-load', onFail)
    wc.once('render-process-gone', onGone)

    try {
      await wc.loadURL(url)
      await didFinishPromise
    } finally {
      cleanup()
    }
  }

  /**
   * 验证：
   * 1. `document.readyState === 'complete'`；
   * 2. Bootstrap WebGL 禁用断言 `getContext('webgl') === null && getContext('webgl2') === null`；
   * 3. 显式 `ready` 信号到达；
   * 4. 连续 2 次 `requestAnimationFrame` 完成。
   */
  private async waitForReadyAndTwoRafs(
    wc: OffscreenWebContentsLike,
    readyPromise: Promise<{ webglDisabled: boolean }>
  ): Promise<void> {
    // 1. 校验 readyState 与 WebGL 禁用断言
    const bootstrapCheck = await wc.executeJavaScript<{
      readyState: string
      webglNull: boolean
      webgl2Null: boolean
      devicePixelRatio: number
    }>(
      `(function(){` +
        `var c=document.createElement('canvas');` +
        `var g1=c&&c.getContext?c.getContext('webgl'):null;` +
        `var g2=c&&c.getContext?c.getContext('webgl2'):null;` +
        `return {readyState:document.readyState,webglNull:g1===null,webgl2Null:g2===null,devicePixelRatio:window.devicePixelRatio||1};` +
        `})()`
    )

    if (!bootstrapCheck.webglNull || !bootstrapCheck.webgl2Null) {
      const err = new Error('WebGL bootstrap assertion failed: getContext(webgl/webgl2) !== null')
      ;(err as Error & { code?: string }).code = 'WEBGL_ASSERTION_FAILED'
      throw err
    }

    // 2. 等待渲染器显式 ready 信号
    const readySignal = await readyPromise
    if (!readySignal.webglDisabled) {
      const err = new Error('WebGL preload assertion failed')
      ;(err as Error & { code?: string }).code = 'WEBGL_ASSERTION_FAILED'
      throw err
    }

    // 3. 确保 document.readyState === 'complete' 且经过连续 2 次 requestAnimationFrame
    await wc.executeJavaScript<boolean>(
      `new Promise(function(resolve){` +
        `function done(){requestAnimationFrame(function(){requestAnimationFrame(function(){resolve(true);});});}` +
        `if(document.readyState==='complete'){done();}else{window.addEventListener('load',done,{once:true});}` +
        `})`
    )
  }

  private raceWithTimeoutAndAbort<T>(
    promise: Promise<T>,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    timeoutCode: 'nav_load_timeout' | 'paint_timeout'
  ): Promise<T> {
    if (signal?.aborted) {
      const err = new Error('Aborted')
      ;(err as Error & { code?: string }).code = 'ABORTED'
      return Promise.reject(err)
    }

    return new Promise<T>((resolve, reject) => {
      let settled = false
      const cleanup = (): void => {
        clearTimeout(timer)
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort)
        }
      }

      const onAbort = (): void => {
        if (settled) return
        settled = true
        cleanup()
        const err = new Error('Aborted')
        ;(err as Error & { code?: string }).code = 'ABORTED'
        reject(err)
      }

      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        const err = new Error(`Offscreen stage timeout: ${timeoutCode}`)
        ;(err as Error & { code?: string }).code = timeoutCode
        reject(err)
      }, Math.max(0, timeoutMs))

      if (typeof (timer as { unref?: () => void }).unref === 'function') {
        ;(timer as { unref: () => void }).unref()
      }

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true })
      }

      promise.then(
        (val) => {
          if (settled) return
          settled = true
          cleanup()
          resolve(val)
        },
        (err) => {
          if (settled) return
          settled = true
          cleanup()
          reject(err)
        }
      )
    })
  }

  private mapStageError(
    err: unknown,
    fallbackTimeoutReason: 'nav_load_timeout' | 'paint_timeout'
  ): OffscreenSnapshotResult {
    const code = (err as { code?: string } | undefined)?.code
    const detail = err instanceof Error ? err.message : String(err)
    if (code === 'ABORTED') {
      return { status: 'Failed', reason: 'aborted', detail }
    }
    if (code === 'RENDERER_CRASHED') {
      return { status: 'Failed', reason: 'renderer_crashed', detail }
    }
    if (code === 'WEBGL_ASSERTION_FAILED') {
      return { status: 'Failed', reason: 'webgl_assertion_failed', detail }
    }
    if (code === 'nav_load_timeout') {
      return { status: 'Failed', reason: 'nav_load_timeout', detail }
    }
    if (code === 'paint_timeout') {
      return { status: 'Failed', reason: 'paint_timeout', detail }
    }
    if (code === 'RENDERER_ERROR') {
      return { status: 'Failed', reason: 'renderer_error', detail }
    }
    return { status: 'Failed', reason: fallbackTimeoutReason, detail }
  }

  /**
   * 销毁 Worker、取消所有定时器和排队任务，释放 IPC 监听。
   */
  dispose(): void {
    this.clearIdleTimer()
    this.clearHalfOpenTimer()

    while (this.pendingQueue.length > 0) {
      const item = this.pendingQueue.shift()!
      item.resolve({ status: 'SkippedBusy', reason: 'aborted_in_queue' })
    }

    this.destroyWindow()

    if (this.ipcBound && this.electronAdapter?.offIpc) {
      this.electronAdapter.offIpc(OFFSCREEN_IPC_CHANNELS.RENDERER_READY, this.onRendererReadyIpc)
      this.electronAdapter.offIpc(OFFSCREEN_IPC_CHANNELS.RENDERER_ERROR, this.onRendererErrorIpc)
      this.ipcBound = false
    }
  }
}
