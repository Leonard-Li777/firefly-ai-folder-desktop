/**
 * `ff-thumb://` 协议适配器最小降级存根（开源构建兜底，真实实现位于 `apps/desktop/pro/src/perf/thumb-protocol-adapter.ts`）
 */

export const FF_THUMB_SCHEME = 'ff-thumb'
export const DEFAULT_THUMB_WIDTH = 384
export const MIN_THUMB_WIDTH = 64
export const MAX_THUMB_WIDTH = 1024

export interface ThumbFileStat {
  mtimeMs: number
  size: number
}

export interface ThumbEncodedPayload {
  buffer: Buffer
  contentType: string
}

export interface ThumbProtocolAdapterDeps {
  getWorkspacePaths: () => Promise<string[]>
  getCommonThumbnailsDir: () => string
  createNativeThumbnail: (filePath: string, width: number) => Promise<ThumbEncodedPayload | null>
  renderWithSharp: (filePath: string, width: number) => Promise<Buffer | null>
  statFile?: (filePath: string) => Promise<ThumbFileStat>
  readFile?: (filePath: string) => Promise<Buffer>
  platform?: NodeJS.Platform
  lruMaxEntries?: number
  lruMaxBytes?: number
  concurrencyLimit?: number
}

export function clampThumbWidth(raw: string | number | null | undefined): number {
  const num = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_THUMB_WIDTH
  return Math.max(MIN_THUMB_WIDTH, Math.min(MAX_THUMB_WIDTH, Math.round(num)))
}

export function buildThumbProtocolUrl(filePath: string, width = DEFAULT_THUMB_WIDTH): string {
  if (!filePath) return ''
  return `${FF_THUMB_SCHEME}://local?path=${encodeURIComponent(filePath)}&w=${clampThumbWidth(width)}`
}

export class ThumbProtocolAdapter {
  constructor(_deps: ThumbProtocolAdapterDeps) {}
  public async refreshWhitelist(): Promise<void> {}
  public setAllowedRoots(_roots: string[]): void {}
  public getAllowedRoots(): string[] {
    return []
  }
  public isPathAllowed(_targetPath: string): boolean {
    return false
  }
  public async handleRequest(_request: Request): Promise<Response> {
    return new Response('Not Implemented', { status: 404 })
  }
  public getStats() {
    return { lruEntries: 0, lruBytes: 0, allowedRootsCount: 0, activeJobs: 0, queuedJobs: 0 }
  }
  public clearCache(): void {}
}
