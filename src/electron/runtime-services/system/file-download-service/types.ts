/**
 * 通用文件下载与资源解压服务 — 公共类型契约
 */

import type { DualTrackSourceRouter } from './source-router'

export interface DownloadProgress {
  percent: number // 0-100
  receivedBytes: number
  totalBytes: number
  speed: number // bytes per second
}

export interface VerifiedDownloadResult {
  success: boolean
  actualSha256: string
  finalBytes: number
  etag?: string
  lastModified?: string
  isResumed?: boolean
  errorCode?: string
  errorMessage?: string
  /** 仅当分块非续传且全程仅单一原始源写入字节并校验失败时回填 */
  failedUrl?: string
}

export interface DownloadWatchdogOptions {
  taskId?: string
  connectTimeoutMs?: number // 默认 15000ms: TCP/TLS 握手
  ttfbTimeoutMs?: number // 默认 15000ms: 握手成功至收到响应头
  stallTimeoutMs?: number // 默认 30000ms: 连续 chunk 最大间隔
  signal?: AbortSignal
}

export interface ChunkDownloadOptions {
  taskId: string
  assetId?: string
  urls: string[]
  destPath: string
  expectedBytes: number
  expectedSha256: string
  /** 可选 Base64 SHA-512 完整性摘要（供 electron-updater 整包加速复用） */
  expectedSha512?: string
  /** 可选自定义固定分块大小（默认 4MiB；对 1.5~5.3GB 大文件可显式透传 32MiB 防 HF 429 限流） */
  blockSize?: number
  /** 可选最大重定向跳数上限（如 WeMM 下载强制 <= 5） */
  maxRedirects?: number
  /** 可选强制仅允许 HTTPS 且禁止重定向至私网/环回地址 */
  httpsOnly?: boolean
  maxConcurrency?: number
  maxInflightBlocks?: number
  maxRedownloadRetries?: number
  router?: DualTrackSourceRouter
  transport?: IDownloadTransport
  signal?: AbortSignal
  onProgress?: (progress: DownloadProgress) => void
}

export interface IDownloadTransportResponse {
  statusCode: number
  headers: Record<string, string | string[] | undefined>
  on(event: 'data', listener: (chunk: Buffer) => void): this
  on(event: 'end', listener: () => void): this
  on(event: 'error', listener: (err: Error) => void): this
}

export interface IDownloadTransportRequest {
  on(event: 'response', listener: (response: IDownloadTransportResponse) => void): this
  on(event: 'error', listener: (err: Error) => void): this
  on(event: 'abort', listener: () => void): this
  end(): void
  abort(): void
}

export interface IDownloadTransport {
  request(options: {
    url: string
    method?: string
    headers?: Record<string, string>
  }): IDownloadTransportRequest
}

export interface DownloadOptions {
  /** 任务 ID，用于中途取消 */
  taskId?: string
  /** 下载链接 */
  url: string
  /** 保存的目标完整路径 */
  destPath: string
  /** 预期文件大小 (字节) */
  expectedBytes?: number
  /** 权威预期 SHA-256 完整性摘要 */
  expectedSha256?: string
  /** 缓存 ETag，用于 If-Range */
  etag?: string
  /** 进度回调 */
  onProgress?: (progress: DownloadProgress) => void
  /** 是否覆盖已存在文件，默认为 true。如果为 true 且大小与哈希一致，仍会跳过。 */
  overwrite?: boolean
  /** 可选注入的下载传输适配器（单测模拟 Range 206、偏移篡改等场景） */
  transport?: IDownloadTransport
}

export interface DirSwitchIntent {
  readonly state: 'prepared' | 'old-moved' | 'new-moved'
  readonly targetDir: string
  readonly trashDir: string
  readonly stagingDir: string
  readonly updatedAt: number
}

export interface DiskSpaceCheckResult {
  sufficient: boolean
  requiredBytes: number
  availableBytes: number
}
