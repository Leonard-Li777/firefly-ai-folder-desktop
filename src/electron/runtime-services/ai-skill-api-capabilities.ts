/**
 * AI Skill API 能力清单、发现文件原子发布/撤销、环回探活与 TTS 临时目录清理
 * apps/desktop/src/electron/runtime-services/ai-skill-api-capabilities.ts
 */

import * as http from 'node:http'
import * as fs from 'node:fs/promises'
import * as path from 'path'
import { logger, LogCategory } from '@firefly/shared'
import type {
  ExternalApiCapabilityDescriptor,
  ExternalApiCapabilityId,
  ExternalApiTestResultDTO
} from '@firefly/types'
import { SKILL_API_CONSTRAINTS } from './ai-skill-api-validators'
import type { AISkillApiHost } from './ai-skill-api-host'

/**
 * 发现文件原子发布与撤销协调器（串行排队防 .tmp.<pid> 并发踩踏）
 */
export class DiscoveryFileCoordinator {
  private discoveryOpChain: Promise<void> = Promise.resolve()

  constructor(private readonly host: AISkillApiHost) {}

  /**
   * 发现文件写/删统一串行排队，杜绝同 PID 临时文件 (.tmp.<pid>) 并发踩踏
   */
  private enqueueDiscoveryOp<T>(op: () => Promise<T>): Promise<T> {
    const next = this.discoveryOpChain.then(op, op)
    this.discoveryOpChain = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  /**
   * 运行期安全刷新发现文件中的 capabilities（仅 running 态生效，严禁停机后死文件复活）
   */
  async refreshDiscoveryCapabilities(): Promise<void> {
    return this.enqueueDiscoveryOp(async () => {
      if (
        !this.host.isAcceptingRequests() ||
        !this.host.getServer() ||
        !this.host.getDiscoveryFile()
      ) {
        return
      }
      const epoch = this.host.getCurrentEpoch()
      await this.publishDiscoveryFileUnlocked()
      // 若写盘期间并发发生了 stop() 且服务已非接收状态，立即撤销刚落盘的文件；
      // 若发生了 stop() -> start()（新一代已 running），严禁误删新一代，由后续排队写盘覆盖
      if (!this.host.isAcceptingRequests()) {
        await this.revokeDiscoveryFileUnlocked()
        this.host.setDiscoveryPresent(false)
      } else if (epoch !== this.host.getCurrentEpoch()) {
        logger.debug(
          LogCategory.SYSTEM,
          '[AI Skill API] refreshDiscoveryCapabilities 检测到代际切换且新服务已运行，跳过撤销交由新一代覆盖'
        )
      }
    })
  }

  /**
   * Windows 文件锁退避原子写 (V1 Schema，复用 @firefly/shared ServiceDiscoveryFile)
   */
  async atomicPublishDiscoveryFile(): Promise<void> {
    return this.enqueueDiscoveryOp(() => this.publishDiscoveryFileUnlocked())
  }

  private async publishDiscoveryFileUnlocked(): Promise<void> {
    const discoveryFile = this.host.getDiscoveryFile()
    if (!discoveryFile) return
    const actualPort = this.host.getActualPort()
    await discoveryFile.publish({
      instanceId: this.host.getInstanceId(),
      revision: this.host.nextDiscoveryRevision(),
      host: '127.0.0.1',
      port: actualPort,
      pid: process.pid,
      startedAt: (this.host.getStartedAt() || new Date()).toISOString(),
      userDataDir: discoveryFile.getUserDataPath(),
      capabilities: this.host.getActiveCapabilities()
    })

    this.host.setDiscoveryPresent(true)
    logger.info(
      LogCategory.SYSTEM,
      `[AI Skill API] 已成功原子写出端口配置文件 (port: ${actualPort}): ${this.host.getConfigFilePath()}`
    )
  }

  async removeConfigFile(): Promise<void> {
    return this.enqueueDiscoveryOp(() => this.revokeDiscoveryFileUnlocked())
  }

  private async revokeDiscoveryFileUnlocked(): Promise<void> {
    const discoveryFile = this.host.getDiscoveryFile()
    if (!discoveryFile) return
    await discoveryFile.revoke({ pid: process.pid, instanceId: this.host.getInstanceId() })
  }

  /**
   * 进程退出时的同步清理兜底 (DoD 10)
   */
  syncCleanupOnExit(): void {
    this.host.getDiscoveryFile()?.revokeSync({
      pid: process.pid,
      instanceId: this.host.getInstanceId()
    })
  }
}

/**
 * 清理 TTS 临时目录：prune 模式淘汰超时(>30m)或超量(>50)旧文件；all 模式清空全部临时 WAV
 */
export async function cleanupTtsTempDir(
  ttsTempDir: string,
  mode: 'prune' | 'all'
): Promise<void> {
  try {
    await fs.mkdir(ttsTempDir, { recursive: true })
    const entries = await fs.readdir(ttsTempDir)
    if (entries.length === 0) return

    const now = Date.now()
    const maxAgeMs = 30 * 60 * 1000
    const maxFiles = 50
    const stats: Array<{ fullPath: string; mtimeMs: number }> = []

    for (const name of entries) {
      if (!name.endsWith('.wav')) continue
      const fullPath = path.join(ttsTempDir, name)
      if (mode === 'all') {
        await fs.unlink(fullPath).catch(() => {})
        continue
      }
      try {
        const st = await fs.stat(fullPath)
        if (now - st.mtimeMs > maxAgeMs) {
          await fs.unlink(fullPath).catch(() => {})
        } else {
          stats.push({ fullPath, mtimeMs: st.mtimeMs })
        }
      } catch {
        // 忽略已被并发清理的文件
      }
    }

    if (mode === 'prune' && stats.length >= maxFiles) {
      stats.sort((a, b) => a.mtimeMs - b.mtimeMs)
      const toRemove = stats.slice(0, stats.length - maxFiles + 1)
      for (const item of toRemove) {
        await fs.unlink(item.fullPath).catch(() => {})
      }
    }
  } catch {
    // 临时目录清理不阻断主流程
  }
}

/**
 * 真实环回 HTTP 探针探活 (带 Nonce)
 */
export async function testSelfLoopback(
  server: http.Server | null,
  actualPort: number,
  probeNonce: string
): Promise<ExternalApiTestResultDTO> {
  if (!server || actualPort === 0) {
    return {
      success: false,
      latencyMs: null,
      error: { code: 'NOT_RUNNING', message: '服务未启动' }
    }
  }
  const startTime = Date.now()
  return new Promise<ExternalApiTestResultDTO>(resolve => {
    const req = http.get(
      {
        host: '127.0.0.1',
        port: actualPort,
        path: '/api/health',
        headers: {
          'X-Firefly-Probe': probeNonce
        },
        timeout: 2000
      },
      res => {
        const latencyMs = Math.max(0, Date.now() - startTime)
        const statusCode = res.statusCode
        res.resume()
        if (statusCode === 200) {
          resolve({
            success: true,
            latencyMs,
            statusCode
          })
        } else {
          resolve({
            success: false,
            latencyMs,
            statusCode,
            error: { code: 'INTERNAL', message: `HTTP状态码异常: ${statusCode}` }
          })
        }
      }
    )
    req.on('timeout', () => {
      req.destroy()
      resolve({
        success: false,
        latencyMs: null,
        error: { code: 'PROBE_TIMEOUT', message: '本地环回探针响应超时' }
      })
    })
    req.on('error', err => {
      resolve({
        success: false,
        latencyMs: null,
        error: { code: 'INTERNAL', message: err.message || '环回连接失败' }
      })
    })
  })
}

/**
 * 构造当前已激活能力的自描述清单（供 GET /api/capabilities 返回）
 */
export function buildCapabilityDescriptors(
  activeCapabilities: ExternalApiCapabilityId[]
): ExternalApiCapabilityDescriptor[] {
  const activeSet = new Set(activeCapabilities)
  const allDescriptors: ExternalApiCapabilityDescriptor[] = [
    {
      id: 'search',
      method: 'GET',
      path: '/api/files/search',
      description:
        '按关键词、模糊语义或音视频对白检索本地文件（单次查询最多可翻看前 200 条最相关结果）',
      inputSchema: {
        keyword: 'string (required)',
        limit: 'number (optional, 1-50, default 20)',
        offset: 'number (optional, >= 0, default 0)',
        minScore: 'number (optional, 0-1, default 0.55; pass 0.35 for broader recall)',
        videoMinScore:
          'number (optional, 0.25-1.0, default 0.45; must be <= minScore when explicitly specified)',
        scope: 'string (optional: real | virtual | all)'
      },
      constraints: {
        defaultMinScore: SKILL_API_CONSTRAINTS.search.defaultMinScore,
        defaultVideoMinScore: SKILL_API_CONSTRAINTS.search.defaultVideoMinScore,
        wideRecallMinScore: SKILL_API_CONSTRAINTS.search.wideRecallMinScore,
        minScoreRange: [...SKILL_API_CONSTRAINTS.search.minScoreRange],
        videoMinScoreRange: [...SKILL_API_CONSTRAINTS.search.videoMinScoreRange],
        explicitVideoMinScoreLeMinScore: true,
        maxLimit: SKILL_API_CONSTRAINTS.search.maxLimit,
        maxResultWindow: SKILL_API_CONSTRAINTS.search.maxResultWindow
      }
    },
    {
      id: 'timeline',
      method: 'GET',
      path: '/api/files/search',
      description: '在视频检索结果中返回精确的镜头片段与起止秒数 (videoSegments)',
      inputSchema: {
        keyword: 'string (required)',
        limit: 'number (optional, 1-50)'
      }
    },
    {
      id: 'progress',
      method: 'GET',
      path: '/api/analysis/progress',
      description: '查询当前电脑后台文件分析与索引进度',
      inputSchema: {}
    },
    {
      id: 'virtual-folder-draft',
      method: 'POST',
      path: '/api/organize/apply-plan',
      description: '向桌面端推送多维文件分类整理草案（需用户人工确认后生效）',
      inputSchema: {
        name: 'string (required, 1-128 chars)',
        strategy: 'string (required, 1-2500 chars)',
        perspective: 'string (optional, <= 500 chars)'
      },
      constraints: {
        maxNameChars: SKILL_API_CONSTRAINTS.organize.maxNameChars,
        maxStrategyChars: SKILL_API_CONSTRAINTS.organize.maxStrategyChars,
        maxPerspectiveChars: SKILL_API_CONSTRAINTS.organize.maxPerspectiveChars
      }
    },
    {
      id: 'ocr',
      method: 'POST',
      path: '/api/ai/ocr',
      description: '从本地图片、文档或 Base64 图片中识别并提取文字内容（也兼容直接传入 text）',
      inputSchema: {
        filePath: 'string (optional, absolute local image/document path)',
        imageBase64: 'string (optional, base64 image or data URI)',
        mimeType: 'string (optional, e.g. image/png)',
        text: 'string (optional, passthrough text)'
      },
      constraints: {
        maxDocumentBytes: SKILL_API_CONSTRAINTS.ocr.maxDocumentBytes
      }
    },
    {
      id: 'asr',
      method: 'POST',
      path: '/api/ai/transcribe',
      description:
        '将本地音视频文件或 Base64 音频中的说话内容转写为文字与整段覆盖时长（不提供逐词时间戳，超长音频按引擎分析窗口截取前段）',
      inputSchema: {
        filePath: 'string (optional, absolute local audio/video path)',
        audioBase64: 'string (optional, base64 audio or data URI)',
        language: 'string (optional)'
      },
      constraints: {
        maxFileBytes: SKILL_API_CONSTRAINTS.asr.maxFileBytes,
        timestamps: SKILL_API_CONSTRAINTS.asr.timestamps
      }
    },
    {
      id: 'tts',
      method: 'POST',
      path: '/api/ai/synthesize',
      description:
        '将短文本或本地 UTF-8 文本文件内容合成为自然流畅的 WAV 语音（单次最多 150 字，长文请分句串行调用）',
      inputSchema: {
        text: 'string (optional, 1-150 chars, mutually exclusive with filePath)',
        filePath: 'string (optional, local UTF-8 text file <= 64KB)',
        voiceId: 'string (optional)',
        speed: 'number (optional, 0.5-2.0)',
        responseFormat: 'string (optional: file | base64, default file)'
      },
      constraints: {
        maxTextChars: SKILL_API_CONSTRAINTS.tts.maxTextChars,
        maxFileBytes: SKILL_API_CONSTRAINTS.tts.maxFileBytes,
        maxChunkChars: SKILL_API_CONSTRAINTS.tts.maxChunkChars,
        chunkTimeoutMs: SKILL_API_CONSTRAINTS.tts.chunkTimeoutMs,
        firstChunkTimeoutMs: SKILL_API_CONSTRAINTS.tts.firstChunkTimeoutMs,
        requestTimeoutMs: SKILL_API_CONSTRAINTS.tts.requestTimeoutMs,
        maxConcurrent: SKILL_API_CONSTRAINTS.tts.maxConcurrent
      }
    },
    {
      id: 'sensitive',
      method: 'POST',
      path: '/api/ai/assert-sensitive',
      description:
        '检测本地图片/文档、Base64 图片或纯文本是否包含暴恐、涉政、违规、色情、辱骂、血腥等敏感内容并返回合规分级结果',
      inputSchema: {
        text: 'string (optional, plain text)',
        filePath: 'string (optional, local image/document path <= 50MB)',
        imageBase64: 'string (optional, base64 image)',
        language: 'string (optional)'
      },
      constraints: {
        maxFileBytes: SKILL_API_CONSTRAINTS.sensitive.maxFileBytes
      }
    }
  ]
  return allDescriptors.filter(d => activeSet.has(d.id))
}
