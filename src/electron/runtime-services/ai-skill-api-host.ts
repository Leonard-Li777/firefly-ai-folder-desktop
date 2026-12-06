/**
 * AI Skill API 窄宿主接口、共享 DTO 与 SSE 通道原语
 * apps/desktop/src/electron/runtime-services/ai-skill-api-host.ts
 *
 * 单向 DAG 叶子模块：供 capabilities / multimodal-routes / file-routes 与主壳共享，
 * 杜绝子模块反向 import ai-skill-api-service.ts。
 */

import * as http from 'node:http'
import type { ServiceDiscoveryFile } from '@firefly/shared'
import type { ExternalApiCapabilityId } from '@firefly/types'

export interface VideoSegmentItem {
  chunkIndices: number[]
  startSec: number
  endSec: number
  repPtsSec: number
  seekSec: number
  score: number
  textSnippet?: string
}

export interface SearchResultItemDTO {
  id: string
  name: string
  path: string
  score: number
  matchType: 'exact' | 'fuzzy' | 'semantic' | 'unanalyzed' | 'video_chunk'
  mediaType: 'video' | 'image' | 'document' | 'other'
  hasVideoSegments: boolean
  snippet?: string
  videoSegments: VideoSegmentItem[]
  videoSegmentsTotal: number
  videoSegmentsTruncated: boolean
}

export class SseChannel {
  private res: http.ServerResponse
  private ended = false

  constructor(res: http.ServerResponse, onAbort?: () => void) {
    this.res = res
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    })
    res.flushHeaders?.()

    const cleanup = () => {
      if (!this.ended) {
        this.ended = true
        onAbort?.()
      }
    }
    res.once('close', cleanup)
    res.once('error', cleanup)
  }

  isClosed(): boolean {
    return this.ended || this.res.writableEnded || this.res.destroyed
  }

  async sendEvent(event: string, data: any): Promise<boolean> {
    if (this.isClosed()) return false
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    const canWrite = this.res.write(payload)
    if (!canWrite && !this.isClosed()) {
      await new Promise<void>(resolve => {
        this.res.once('drain', resolve)
        this.res.once('close', resolve)
      })
    }
    return !this.isClosed()
  }

  close(): void {
    if (this.isClosed()) return
    this.ended = true
    try {
      this.res.end()
    } catch {
      // ignore
    }
  }
}

export interface AISkillApiHost {
  // 生命周期与发现文件状态
  getServer(): http.Server | null
  getActualPort(): number
  getProbeNonce(): string
  getDiscoveryFile(): ServiceDiscoveryFile | null
  getConfigFilePath(): string
  getInstanceId(): string
  getStartedAt(): Date | null
  isAcceptingRequests(): boolean
  getCurrentEpoch(): number
  nextDiscoveryRevision(): number
  setDiscoveryPresent(present: boolean): void
  getActiveCapabilities(): ExternalApiCapabilityId[]
  getTtsTempDir(): string
  getTmpInputDir(): string

  // 并发槽与连接生命周期跟踪
  getActiveSearchesCount(): number
  incrementActiveSearchesCount(): void
  decrementActiveSearchesCount(): void
  getActiveMultimodalCount(): number
  incrementActiveMultimodalCount(): void
  decrementActiveMultimodalCount(): void
  getActiveTtsCount(): number
  incrementActiveTtsCount(): void
  decrementActiveTtsCount(): void
  addAbortController(controller: AbortController): void
  deleteAbortController(controller: AbortController): void
  addSseChannel(channel: SseChannel): void
  deleteSseChannel(channel: SseChannel): void

  // HTTP 读写与响应原语
  readBody(req: http.IncomingMessage, maxBytes?: number): Promise<any>
  getMaxMultimodalBodyBytes(): number
  sendSuccess(res: http.ServerResponse, data: any): void
  sendError(res: http.ServerResponse, statusCode: number, message: string): void
  sendStructuredError(
    res: http.ServerResponse,
    statusCode: number,
    payload: { error: string; message: string; [key: string]: any },
    headers?: Record<string, string>
  ): void
}
