/**
 * AI Skill API 文件检索、分析详情、工作区与整理草案路由
 * apps/desktop/src/electron/runtime-services/ai-skill-api-file-routes.ts
 */

import { t } from '@app/languages'
import * as http from 'node:http'
import * as path from 'path'
import { BrowserWindow } from 'electron'
import {
  logger,
  LogCategory,
  VIDEO_EXTENSIONS,
  isDecodableImage,
  CATEGORY_EXT_MAP,
  FileCategory
} from '@firefly/shared'
import { databaseService } from './database/database-service'
import { analysisQueueService } from './analysis-queue-service'
import { organizeRealDirectoryService, virtualDirectoryService } from '../main/state'
import {
  SKILL_API_CONSTRAINTS,
  requireObjectBody,
  parseStrictInt,
  parseQueryFloat,
  validateApplyPlanBody
} from './ai-skill-api-validators'
import {
  SseChannel,
  type AISkillApiHost,
  type SearchResultItemDTO,
  type VideoSegmentItem
} from './ai-skill-api-host'

const SHARED_DOC_EXT_SET: ReadonlySet<string> = new Set([
  ...(CATEGORY_EXT_MAP[FileCategory.DOCUMENT] || []),
  ...(CATEGORY_EXT_MAP[FileCategory.TEXT] || [])
])

export function resolveSearchMediaType(
  filePath: string,
  name: string
): 'video' | 'image' | 'document' | 'other' {
  const target = name || filePath
  const ext = path.extname(target).toLowerCase()
  if (VIDEO_EXTENSIONS.has(ext)) return 'video'
  if (isDecodableImage(target)) return 'image'
  if (SHARED_DOC_EXT_SET.has(ext)) return 'document'
  return 'other'
}

export function mapItemsToDTO(items: any[]): SearchResultItemDTO[] {
  if (!Array.isArray(items)) return []
  return items.map(item => {
    const rawChunks: any[] =
      item.matchedChunks || item.videoSegments || (item.matchedChunk ? [item.matchedChunk] : [])
    const videoSegmentsTotal = rawChunks.length
    const topChunks = rawChunks.slice(0, 3)
    const videoSegmentsTruncated = videoSegmentsTotal > topChunks.length

    const videoSegments: VideoSegmentItem[] = topChunks.map(c => {
      let indices: number[] = []
      if (Array.isArray(c.chunkIndices)) {
        indices = c.chunkIndices
      } else if (c.chunkIndex !== undefined && Number.isFinite(c.chunkIndex)) {
        indices = [c.chunkIndex]
      }
      return {
        chunkIndices: indices,
        startSec: typeof c.startSec === 'number' ? c.startSec : 0,
        endSec: typeof c.endSec === 'number' ? c.endSec : 0,
        repPtsSec: typeof c.repPtsSec === 'number' ? c.repPtsSec : c.startSec || 0,
        seekSec: typeof c.seekSec === 'number' ? c.seekSec : c.startSec || 0,
        score: typeof c.score === 'number' ? c.score : c.similarity || 0.8,
        textSnippet: item.snippet ? item.snippet.slice(0, 150) : undefined
      }
    })

    const hasVideoSegments = videoSegments.length > 0
    const mediaType = resolveSearchMediaType(item.path || '', item.name || '')
    const snippet = item.snippet
      ? item.snippet.slice(0, 200)
      : item.description
        ? item.description.slice(0, 200)
        : undefined

    let score = 1.0
    if (typeof item.similarity === 'number') {
      score = item.similarity
    } else if (videoSegments.length > 0 && typeof videoSegments[0].score === 'number') {
      score = videoSegments[0].score
    }

    let matchType: 'exact' | 'fuzzy' | 'semantic' | 'unanalyzed' | 'video_chunk' = 'exact'
    if (hasVideoSegments) {
      matchType = 'video_chunk'
    } else if (
      item.matchType === 'fuzzy' ||
      item.matchType === 'semantic' ||
      item.matchType === 'unanalyzed'
    ) {
      matchType = item.matchType
    }

    return {
      id: String(item.id ?? item.path ?? ''),
      name: item.name || path.basename(item.path || ''),
      path: item.path || '',
      score: Math.round(score * 1000) / 1000,
      matchType,
      mediaType,
      hasVideoSegments,
      snippet,
      videoSegments,
      videoSegmentsTotal,
      videoSegmentsTruncated
    }
  })
}

export function filterInfrastructureFields(data: any): any {
  if (!data || typeof data !== 'object') return data

  const infraFields = [
    'isAnalyzed',
    'is_analyzed',
    'isHit',
    'is_hit',
    'lastHitAt',
    'syncStatus',
    'sync_status',
    'createdAt',
    'created_at',
    'modifiedAt',
    'modified_at',
    'accessedAt',
    'accessed_at',
    'analysisError',
    'analysis_error'
  ]

  const result = { ...data }
  infraFields.forEach(field => {
    delete result[field]
  })
  return result
}

export async function handleFileAndOrganizeRoute(
  host: AISkillApiHost,
  method: string,
  pathname: string,
  query: Record<string, string>,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  recordRequest: () => void
): Promise<boolean> {
  if (method === 'GET' && pathname === '/api/workspaces') {
    recordRequest()
    const workspaces = await databaseService.getAllWorkspaceDirectories()
    host.sendSuccess(res, workspaces)
    return true
  }

  if (method === 'GET' && pathname === '/api/analysis/queue-status') {
    recordRequest()
    const workspaceId = query.workspaceId ? Number(query.workspaceId) : undefined
    const status = analysisQueueService.getQueueStatus(workspaceId)
    host.sendSuccess(res, status)
    return true
  }

  if (method === 'GET' && pathname === '/api/analysis/progress') {
    recordRequest()
    const workspaceId = query.workspaceId ? Number(query.workspaceId) : undefined
    const progress = analysisQueueService.getProgress(workspaceId)
    host.sendSuccess(res, progress)
    return true
  }

  if (method === 'GET' && pathname === '/api/files/analysis-data') {
    recordRequest()
    const fileId = query.fileId ? Number(query.fileId) : undefined
    const filePath = query.filePath ? String(query.filePath) : undefined
    const rawFields = query.fields
      ? (query.fields as string)
          .split(',')
          .map(s => s.trim())
          .filter(Boolean)
      : undefined
    const fields = rawFields && rawFields.length > 0 ? rawFields : undefined
    const hasExplicitLimit = query.limit !== undefined && String(query.limit).trim() !== ''
    const limit = hasExplicitLimit ? Number(query.limit) : 20
    const offset = Number(query.offset) || 0

    if (!Number.isInteger(limit) || limit <= 0) {
      host.sendStructuredError(res, 400, {
        error: 'INVALID_ARGUMENT',
        message: `单页 limit (${query.limit}) 必须为正整数`
      })
      return true
    }

    const target = filePath || fileId
    if (target) {
      const file = await databaseService.getFileAnalysisData(target, fields)
      if (!file) {
        host.sendError(res, 404, t('文件未找到'))
        return true
      }
      host.sendSuccess(res, filterInfrastructureFields(file))
      return true
    }

    // Ticket 03：需要正文 BLOB 且显式 limit > 50 时在路由层 400 fail-fast（严禁 DAO 无声钳制导致调用方误判尾页）
    const needsContent = !fields || fields.includes('content')
    if (needsContent && limit > 50) {
      host.sendStructuredError(res, 400, {
        error: 'INVALID_ARGUMENT',
        message: `请求包含正文 content 字段时，单页 limit (${limit}) 不得超过 50`
      })
      return true
    }

    const files = await databaseService.getPagedFileAnalysisData(limit, offset, fields)
    host.sendSuccess(
      res,
      files.map((f: any) => filterInfrastructureFields(f))
    )
    return true
  }

  if (method === 'POST' && pathname === '/api/files/analysis-data-smart') {
    recordRequest()
    const rawBody = await host.readBody(req)
    const bodyRes = requireObjectBody(rawBody)
    if (!bodyRes.ok) {
      host.sendStructuredError(res, bodyRes.statusCode, {
        error: bodyRes.error,
        message: bodyRes.message
      })
      return true
    }
    const body = bodyRes.value
    const filePath = body.filePath as string
    const autoQueue = body.autoQueue !== false
    const priority = typeof body.priority === 'number' ? body.priority : 100

    if (!filePath) {
      host.sendError(res, 400, t('缺少必填字段: filePath'))
      return true
    }

    const { getFileAnalysisData } = await import('./file-analysis-service')
    const result = await getFileAnalysisData(filePath, autoQueue, priority)
    host.sendSuccess(res, result)
    return true
  }

  if (method === 'GET' && pathname === '/api/files/search') {
    recordRequest()
    // 4. 并发守卫：在途搜索请求上限 4
    if (host.getActiveSearchesCount() >= 4) {
      res.writeHead(429, {
        'Content-Type': 'application/json',
        'Retry-After': '2'
      })
      res.end(
        JSON.stringify({
          success: false,
          error: 'Too many search requests, please retry shortly'
        })
      )
      return true
    }
    host.incrementActiveSearchesCount()

    try {
      const keyword = typeof query.keyword === 'string' ? query.keyword.trim() : ''
      if (!keyword) {
        host.sendError(res, 400, t('搜索关键词不能为空'))
        return true
      }

      const mode = (query.mode as string) || 'final'
      if (mode !== 'final' && mode !== 'stream') {
        host.sendError(res, 400, t('无效的搜索模式，仅支持 final 或 stream'))
        return true
      }

      const scope = (query.scope as string) || 'real'
      if (scope !== 'real' && scope !== 'virtual' && scope !== 'all') {
        host.sendError(res, 400, t('无效的搜索范围，仅支持 real、virtual 或 all'))
        return true
      }

      const limitRes = parseStrictInt(query.limit, {
        name: 'limit',
        min: 1,
        max: SKILL_API_CONSTRAINTS.search.maxLimit,
        defaultValue: SKILL_API_CONSTRAINTS.search.defaultLimit
      })
      if (!limitRes.ok) {
        host.sendStructuredError(res, 400, { error: limitRes.error, message: limitRes.message })
        return true
      }
      const offsetRes = parseStrictInt(query.offset, {
        name: 'offset',
        min: 0,
        defaultValue: 0
      })
      if (!offsetRes.ok) {
        host.sendStructuredError(res, 400, {
          error: offsetRes.error,
          message: offsetRes.message
        })
        return true
      }
      const minScoreRes = parseQueryFloat(query.minScore, {
        name: 'minScore',
        min: SKILL_API_CONSTRAINTS.search.minScoreRange[0],
        max: SKILL_API_CONSTRAINTS.search.minScoreRange[1],
        defaultValue: SKILL_API_CONSTRAINTS.search.defaultMinScore
      })
      if (!minScoreRes.ok) {
        host.sendStructuredError(res, 400, {
          error: minScoreRes.error,
          message: minScoreRes.message
        })
        return true
      }
      const limit = limitRes.value
      const offset = offsetRes.value
      const minScore = minScoreRes.value

      let videoMinScore: number = SKILL_API_CONSTRAINTS.search.defaultVideoMinScore
      if (query.videoMinScore !== undefined) {
        const videoMinScoreRes = parseQueryFloat(query.videoMinScore, {
          name: 'videoMinScore',
          min: SKILL_API_CONSTRAINTS.search.videoMinScoreRange[0],
          max: SKILL_API_CONSTRAINTS.search.videoMinScoreRange[1]
        })
        if (!videoMinScoreRes.ok) {
          host.sendStructuredError(res, 400, {
            error: videoMinScoreRes.error,
            message: videoMinScoreRes.message
          })
          return true
        }
        if (videoMinScoreRes.value > minScore) {
          host.sendStructuredError(res, 400, {
            error: 'INVALID_ARGUMENT',
            message: `显式传入的 videoMinScore (${videoMinScoreRes.value}) 不得大于 minScore (${minScore})`
          })
          return true
        }
        videoMinScore = videoMinScoreRes.value
      }

      const virtualDirectoryId = query.virtualDirectoryId
        ? Number(query.virtualDirectoryId)
        : undefined
      const workspaceId = query.workspaceId ? Number(query.workspaceId) : undefined

      let workspaceDirectoryPath: string | undefined = undefined
      if (workspaceId !== undefined) {
        const ws = await databaseService.getWorkspaceDirectoryById(workspaceId)
        if (!ws) {
          host.sendError(res, 400, t('工作区不存在'))
          return true
        }
        workspaceDirectoryPath = ws.path
      }

      const abortController = new AbortController()
      host.addAbortController(abortController)

      const params: any = {
        searchKeyword: keyword,
        workspaceDirectoryPath: scope === 'virtual' ? undefined : workspaceDirectoryPath,
        virtualDirectoryId: scope === 'virtual' ? virtualDirectoryId : undefined,
        limit,
        offset,
        similarityThreshold: minScore,
        videoMinScore,
        exactMinScore: true,
        includeUnanalyzed: true,
        signal: abortController.signal
      }

      const buildSearchMeta = (
        rawItems: any[],
        rawTotal: number | undefined,
        baseDegraded: boolean,
        baseReasons: string[]
      ) => {
        const mapped = mapItemsToDTO(rawItems)
        const total = rawTotal ?? mapped.length
        const poolTruncated = total >= SKILL_API_CONSTRAINTS.search.maxResultWindow
        const relaxable =
          minScore > SKILL_API_CONSTRAINTS.search.wideRecallMinScore && mapped.length < limit
        return {
          total,
          items: mapped,
          degraded: baseDegraded,
          degradedReasons: baseReasons,
          appliedMinScore: minScore,
          appliedVideoMinScore: videoMinScore,
          poolTruncated,
          relaxable,
          ...(relaxable
            ? {
                hint: `未找到足够高相关结果。如需弱相关候选可传 minScore=${SKILL_API_CONSTRAINTS.search.wideRecallMinScore}，结果可能包含不相关项。`
              }
            : {})
        }
      }

      if (mode === 'stream') {
        const channel = new SseChannel(res, () => {
          host.deleteSseChannel(channel)
          abortController.abort()
        })
        host.addSseChannel(channel)
        res.once('close', () => {
          host.deleteSseChannel(channel)
        })
        params.onProgress = async (phase: 'phase1' | 'phase2' | 'phase3', progRes: any) => {
          if (channel.isClosed()) return
          const meta = buildSearchMeta(progRes?.items || [], progRes?.total, false, [])
          if (phase === 'phase1') {
            await channel.sendEvent('phase1', {
              phase: 1,
              total: meta.total,
              isSettled: false,
              appliedMinScore: meta.appliedMinScore,
              appliedVideoMinScore: meta.appliedVideoMinScore,
              poolTruncated: meta.poolTruncated,
              items: meta.items
            })
          } else if (phase === 'phase2') {
            await channel.sendEvent('phase2', {
              phase: 2,
              total: meta.total,
              isSettled: true,
              clipPending: Boolean(progRes?.clipPending),
              appliedMinScore: meta.appliedMinScore,
              appliedVideoMinScore: meta.appliedVideoMinScore,
              poolTruncated: meta.poolTruncated,
              relaxable: meta.relaxable,
              ...(meta.hint ? { hint: meta.hint } : {}),
              items: meta.items
            })
          } else if (phase === 'phase3') {
            await channel.sendEvent('phase3', {
              phase: 3,
              total: meta.total,
              isSettled: true,
              appliedMinScore: meta.appliedMinScore,
              appliedVideoMinScore: meta.appliedVideoMinScore,
              poolTruncated: meta.poolTruncated,
              relaxable: meta.relaxable,
              ...(meta.hint ? { hint: meta.hint } : {}),
              items: meta.items
            })
          }
        }

        try {
          if (virtualDirectoryService) {
            await virtualDirectoryService.getFilteredFilesPaged(params)
          } else {
            const { TagTreeQuery } =
              await import('./filesystem/virtual-directory-service/TagTreeQuery')
            const db = databaseService.db
            if (!db) throw new Error('[AISkillAPI] 数据库未初始化，无法执行标签树查询')
            const tagTreeQuery = new TagTreeQuery(db)
            try {
              await tagTreeQuery.getFilteredFilesPaged(params)
            } finally {
              tagTreeQuery.dispose()
            }
          }
          await channel.sendEvent('done', { isSettled: true })
        } catch (err: any) {
          if (!channel.isClosed()) {
            await channel.sendEvent('error', { error: err?.message || String(err) })
          }
        } finally {
          channel.close()
          host.deleteAbortController(abortController)
        }
        return true
      }

      // mode === 'final'
      const startTime = performance.now()
      let lastProgressResult: any = null
      params.onProgress = (_phase: string, progRes: any) => {
        lastProgressResult = progRes
      }

      try {
        const timeoutPromise = new Promise<'timeout'>(resolve => {
          setTimeout(() => resolve('timeout'), 8000)
        })

        const searchPromise = (async () => {
          if (virtualDirectoryService) {
            return await virtualDirectoryService.getFilteredFilesPaged(params)
          } else {
            const { TagTreeQuery } =
              await import('./filesystem/virtual-directory-service/TagTreeQuery')
            const db = databaseService.db
            if (!db) throw new Error('[AISkillAPI] 数据库未初始化，无法执行标签树查询')
            const tagTreeQuery = new TagTreeQuery(db)
            try {
              return await tagTreeQuery.getFilteredFilesPaged(params)
            } finally {
              tagTreeQuery.dispose()
            }
          }
        })()

        const raceResult = await Promise.race([searchPromise, timeoutPromise])
        const duration = Math.round(performance.now() - startTime)

        if (raceResult === 'timeout') {
          abortController.abort()
          const meta = buildSearchMeta(
            lastProgressResult?.items || [],
            lastProgressResult?.total,
            true,
            ['search_timeout']
          )
          host.sendSuccess(res, {
            total: meta.total,
            isSettled: true,
            searchDurationMs: duration,
            degraded: meta.degraded,
            degradedReasons: meta.degradedReasons,
            appliedMinScore: meta.appliedMinScore,
            appliedVideoMinScore: meta.appliedVideoMinScore,
            poolTruncated: meta.poolTruncated,
            relaxable: meta.relaxable,
            ...(meta.hint ? { hint: meta.hint } : {}),
            items: meta.items
          })
        } else {
          const searchRes = raceResult
          const meta = buildSearchMeta(searchRes.items, searchRes.total, false, [])
          host.sendSuccess(res, {
            total: meta.total,
            isSettled: true,
            searchDurationMs: duration,
            degraded: meta.degraded,
            degradedReasons: meta.degradedReasons,
            clipPending: Boolean((searchRes as any).clipPending),
            appliedMinScore: meta.appliedMinScore,
            appliedVideoMinScore: meta.appliedVideoMinScore,
            poolTruncated: meta.poolTruncated,
            relaxable: meta.relaxable,
            ...(meta.hint ? { hint: meta.hint } : {}),
            items: meta.items
          })
        }
      } catch (err: any) {
        host.sendError(res, 500, err?.message || String(err))
      } finally {
        host.deleteAbortController(abortController)
      }
      return true
    } finally {
      host.decrementActiveSearchesCount()
    }
  }

  if (method === 'GET' && pathname === '/api/organize/templates') {
    recordRequest()
    const wsIdRes = parseStrictInt(query.workspaceId, {
      name: 'workspaceId',
      min: 1,
      required: true
    })
    if (!wsIdRes.ok) {
      host.sendStructuredError(res, 400, { error: wsIdRes.error, message: wsIdRes.message })
      return true
    }
    const workspaceId = wsIdRes.value
    const userInstruction = (query.userInstruction as string) || ''

    const ws = await databaseService.getWorkspaceDirectoryById(workspaceId)
    if (!ws) {
      host.sendStructuredError(res, 400, {
        error: 'INVALID_ARGUMENT',
        message: '目标工作区不存在'
      })
      return true
    }

    if (!organizeRealDirectoryService) throw new Error('Organize service not ready')

    const { systemPrompt, userPrompt } = await organizeRealDirectoryService.buildOrganizePrompts(
      ws.path,
      userInstruction
    )

    const fileCount = await databaseService.countAnalyzedFilesByWorkspace(workspaceId)

    host.sendSuccess(res, {
      workspaceId,
      workspacePath: ws.path,
      fileCount,
      systemPrompt,
      userPrompt
    })
    return true
  }

  if (method === 'GET' && pathname === '/api/virtual-directories') {
    recordRequest()
    const wsIdRes = parseStrictInt(query.workspaceId, {
      name: 'workspaceId',
      min: 1,
      required: true
    })
    if (!wsIdRes.ok) {
      host.sendStructuredError(res, 400, { error: wsIdRes.error, message: wsIdRes.message })
      return true
    }
    const workspaceId = wsIdRes.value
    const ws = await databaseService.getWorkspaceDirectoryById(workspaceId)
    if (!ws) {
      host.sendStructuredError(res, 400, {
        error: 'INVALID_ARGUMENT',
        message: '目标工作区不存在'
      })
      return true
    }

    if (!virtualDirectoryService) throw new Error('Virtual directory service not ready')
    const list = await virtualDirectoryService.list(workspaceId)
    host.sendSuccess(res, list)
    return true
  }

  if (method === 'POST' && pathname === '/api/organize/apply-plan') {
    recordRequest()
    const body = await host.readBody(req)
    const planRes = validateApplyPlanBody(body)
    if (!planRes.ok) {
      host.sendStructuredError(res, 400, { error: planRes.error, message: planRes.message })
      return true
    }
    const { name, strategy, perspective } = planRes.value

    const windows = BrowserWindow.getAllWindows()
    windows.forEach(w => {
      w.webContents.send('organize:apply-plan', { name, strategy, perspective })
    })

    logger.info(LogCategory.SYSTEM, `[AI Skill API] 整理方案已转发到渲染进程: ${name}`)

    host.sendSuccess(res, {
      message: '整理方案已发送到整理页面'
    })
    return true
  }

  return false
}
