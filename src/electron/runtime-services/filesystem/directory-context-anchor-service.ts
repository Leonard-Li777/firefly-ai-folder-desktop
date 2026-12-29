/**
 * 单文件推理引导面：目录语境锚点解析服务 (DirectoryContextAnchorService, ADR-0086)
 *
 * 核心不变量：
 * 1. 严格仅查直接父目录 (`wd.path = ? COLLATE NOCASE`，严禁 `LIKE` 跨子目录串味)；
 * 2. 按目标文件 `file_group`（共用 `@firefly/shared` `getFileGroup`）条件化聚合，
 *    `other`/未知组或条件化无命中时回退非条件化并降级为 `reference` 层；
 * 3. `anchorCache`（TTL 30s）仅缓存观测槽位 1~3；槽位 4（规则）每次由调用方传入/现拼，
 *    绝不进观测缓存；同时订阅 `directoryProfileAggregator` 的双向失效通知；
 * 4. 兄弟命名示例去模板包裹污染（`template_source = 'template'` 取 `raw_smart_name`，
 *    `template_source = 'user'` 排除防二次包裹），`user` 示范 >=1 即生效但最多占 2 条；
 * 5. `supportsComplexContextExamples === false` 时提前短路跳过兄弟命名查询并每目录记录一次 warn。
 */

import * as path from 'path'
import type Database from 'better-sqlite3'
import type {
  DirectoryContextAnalysis,
  DirectoryContextAnchor,
  DirectoryContextAnchorTag
} from '@firefly/types'
import {
  LogCategory,
  getFileGroup,
  logger,
  normalizeForCache,
  sanitizeUntrustedLabel
} from '@firefly/shared'
import { databaseService } from '../database/database-service'
import { extractFileGroupCategoryName } from '../analysis-queue-service/file-processor/omni-category'
import {
  CONTROLLED_TAG_EXCLUSION_SQL,
  directoryProfileAggregator,
  getControlledTagExclusionParams,
  resolveControlledTagDisplayName,
  type CacheInvalidationDirection
} from './directory-profile-aggregator'

const ANCHOR_CACHE_TTL_MS = 30_000

interface CachedObservationSlots {
  ancestorSegments: string[]
  frequentTags: DirectoryContextAnchorTag[]
  coldStartHints: string[]
  siblingNamingExamples: string[]
  epoch: number
  expiresAt: number
}

/**
 * 过滤无信号词干（IMG_1234 / DSC_0001 / 纯数字 / >=16位 Hex / UUID）
 */
export function isLowSignalStem(raw: string): boolean {
  if (!raw) return true
  const s = raw.trim()
  if (s.length < 2) return true
  if (/^\d+$/.test(s)) return true
  if (
    /^(?:img|dsc|vid|mov|pxl|screenshot|screen|photo|image|file|doc|untitled)[_\-\s]*\d+$/i.test(s)
  ) {
    return true
  }
  if (/^[0-9a-f]{16,}$/i.test(s)) return true
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return true
  return false
}

/**
 * 判断路径分段是否应保留为祖先语境（保留年份纯数字段，过滤 UUID 与 >=16 位 Hex）
 */
function isValidAncestorSegment(segment: string): boolean {
  if (!segment) return false
  const s = segment.trim()
  if (!s) return false
  if (/^(?:19|20)\d{2}$/.test(s)) return true
  if (/^[0-9a-f]{16,}$/i.test(s)) return false
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return false
  return true
}

/**
 * 提取相对工作区根路径的离文件最近 <= 4 级祖先路径分段（全量经 sanitizeUntrustedLabel(..., 32)）
 */
export function extractAncestorSegments(
  dirPath: string,
  workspaceRootPath?: string | null
): string[] {
  let rel = dirPath
  if (workspaceRootPath) {
    const normDir = normalizeForCache(dirPath)
    const normRoot = normalizeForCache(workspaceRootPath)
    if (normDir === normRoot) {
      rel = ''
    } else if (
      normDir.startsWith(
        normRoot.endsWith('\\') || normRoot.endsWith('/') ? normRoot : `${normRoot}\\`
      ) ||
      normDir.startsWith(normRoot.endsWith('/') ? normRoot : `${normRoot}/`)
    ) {
      rel = dirPath.slice(workspaceRootPath.length).replace(/^[\\/]+/, '')
    }
  }

  const rawSegments = rel
    .split(/[\\/]+/)
    .map(s => s.trim())
    .filter(s => s.length > 0 && !/^[a-zA-Z]:$/.test(s))
    .filter(isValidAncestorSegment)

  const recent = rawSegments
    .slice(-4)
    .map(seg => sanitizeUntrustedLabel(seg, 32))
    .filter((s): s is string => Boolean(s))

  if (recent.length > 0) return recent

  const fallbackBase =
    sanitizeUntrustedLabel(path.basename(workspaceRootPath || dirPath), 32) || 'root'
  return [fallbackBase]
}

export interface ResolveDirectoryContextAnchorParams {
  dirPath: string
  filePath: string
  db?: Database.Database | null
  magikaCategory?: any
  effectiveConfig?: DirectoryContextAnalysis | null
  /** 三态模型能力位（false 时跳过兄弟命名查询并省略槽位 4） */
  supportsComplexContextExamples?: boolean
  /** 云端关闭文件名外发策略时设为 false，仅保留槽位 4 */
  cloudAllowFilenameSharing?: boolean
  workspaceRootPath?: string | null
  locale?: string
}

export class DirectoryContextAnchorService {
  private static instance: DirectoryContextAnchorService

  private readonly anchorCache = new Map<string, CachedObservationSlots>()
  private readonly warnedSmallModelDirs = new Set<string>()
  private unregisterInvalidation?: () => void

  constructor() {
    this.unregisterInvalidation = directoryProfileAggregator.registerInvalidationListener(
      (normalizedPaths, direction) => this.handleCacheInvalidation(normalizedPaths, direction)
    )
  }

  static getInstance(): DirectoryContextAnchorService {
    if (!DirectoryContextAnchorService.instance) {
      DirectoryContextAnchorService.instance = new DirectoryContextAnchorService()
    }
    return DirectoryContextAnchorService.instance
  }

  private handleCacheInvalidation(
    normalizedPaths: string[],
    direction: CacheInvalidationDirection
  ): void {
    if (normalizedPaths.length === 0) return
    const pathSet = new Set(normalizedPaths)
    for (const cacheKey of Array.from(this.anchorCache.keys())) {
      const dirNorm = cacheKey.split('::')[0]
      if (pathSet.has(dirNorm)) {
        this.anchorCache.delete(cacheKey)
        continue
      }
      if (direction === 'down' || direction === 'both') {
        for (const rootNorm of pathSet) {
          if (
            dirNorm === rootNorm ||
            dirNorm.startsWith(
              rootNorm.endsWith('\\') || rootNorm.endsWith('/') ? rootNorm : `${rootNorm}\\`
            ) ||
            dirNorm.startsWith(rootNorm.endsWith('/') ? rootNorm : `${rootNorm}/`)
          ) {
            this.anchorCache.delete(cacheKey)
            break
          }
        }
      }
    }
  }

  resetForTest(): void {
    this.anchorCache.clear()
    this.warnedSmallModelDirs.clear()
  }

  dispose(): void {
    this.unregisterInvalidation?.()
  }

  /**
   * 同步/低延迟解析单文件目录语境锚点（缓存命中 <= 1ms，未命中 <= 10ms）
   */
  resolveDirectoryContextAnchor(
    params: ResolveDirectoryContextAnchorParams
  ): DirectoryContextAnchor {
    const {
      dirPath,
      filePath,
      effectiveConfig,
      supportsComplexContextExamples = true,
      cloudAllowFilenameSharing = true,
      workspaceRootPath,
      locale
    } = params

    // 槽位 4：规则始终由调用方传入的 effectiveConfig 现拼，绝不进观测缓存；
    // 当 supportsComplexContextExamples === false 时整段省略。
    const effectiveNamingPattern = supportsComplexContextExamples
      ? effectiveConfig?.namingPattern?.trim() || undefined
      : undefined
    const effectiveAnalysisStrategy = supportsComplexContextExamples
      ? effectiveConfig?.analysisStrategy?.trim() || undefined
      : undefined

    // 云端关闭文件名外发策略：仅保留槽位 4
    if (!cloudAllowFilenameSharing) {
      return {
        directoryPath: dirPath,
        ancestorSegments: [],
        frequentTags: [],
        coldStartHints: [],
        siblingNamingExamples: [],
        effectiveNamingPattern,
        effectiveAnalysisStrategy
      }
    }

    const dirNorm = normalizeForCache(dirPath)
    if (!supportsComplexContextExamples && dirNorm && !this.warnedSmallModelDirs.has(dirNorm)) {
      this.warnedSmallModelDirs.add(dirNorm)
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[DirectoryContextAnchor] 模型不支持复杂目录语境示例，跳过兄弟命名与策略注入: ${dirPath}`
      )
    }

    const fileGroup = getFileGroup(params.magikaCategory ?? null, filePath) || 'other'
    const ext = path.extname(filePath).toLowerCase()
    const cacheKey = `${dirNorm}::${fileGroup}::${ext}::${supportsComplexContextExamples ? '1' : '0'}`
    const startEpoch = directoryProfileAggregator.getDirectoryEpoch(dirPath)

    const cached = this.anchorCache.get(cacheKey)
    if (cached && cached.epoch === startEpoch && cached.expiresAt > Date.now()) {
      return {
        directoryPath: dirPath,
        ancestorSegments: cached.ancestorSegments,
        frequentTags: cached.frequentTags,
        coldStartHints: cached.coldStartHints,
        siblingNamingExamples: cached.siblingNamingExamples,
        effectiveNamingPattern,
        effectiveAnalysisStrategy
      }
    }

    const db = params.db !== undefined ? params.db : databaseService.db
    let resolvedWorkspaceRoot = workspaceRootPath ?? null

    if (!resolvedWorkspaceRoot && db) {
      try {
        const wsRow = db
          .prepare(
            `SELECT w.path
             FROM workspace_directories wd
             JOIN workspaces w ON w.workspace_id = wd.workspace_id
             WHERE wd.path = ? COLLATE NOCASE
             LIMIT 1`
          )
          .get(dirPath) as { path?: string } | undefined
        if (wsRow?.path) {
          resolvedWorkspaceRoot = wsRow.path
        }
      } catch {
        // 忽略工作区路径回查失败
      }
    }

    const ancestorSegments = extractAncestorSegments(dirPath, resolvedWorkspaceRoot)
    let frequentTags: DirectoryContextAnchorTag[] = []
    let siblingNamingExamples: string[] = []
    let coldStartHints: string[] = []

    if (db) {
      const [ftSelf, ftAnc] = getControlledTagExclusionParams()

      // 1. 严格直接父目录 `wd.path = ? COLLATE NOCASE`（严禁 LIKE）
      const queryFrequentTags = (
        conditionedGroup: string | null
      ): {
        tags: DirectoryContextAnchorTag[]
        analyzedCount: number
      } => {
        const normalizedConditionedGroup = extractFileGroupCategoryName(conditionedGroup)
        const groupFilterSql = normalizedConditionedGroup
          ? ` AND (CASE
               WHEN LTRIM(f.file_group) LIKE '{%' AND json_valid(f.file_group) = 1 AND json_type(f.file_group, '$.group') = 'text'
                 THEN json_extract(f.file_group, '$.group')
               WHEN LTRIM(f.file_group) NOT LIKE '{%' THEN f.file_group
               ELSE NULL
             END) = ?`
          : ''
        const groupParams = normalizedConditionedGroup ? [normalizedConditionedGroup] : []

        const countRow = db
          .prepare(
            `SELECT COUNT(1) AS cnt
             FROM workspace_files wf
             JOIN workspace_directories wd ON wf.directory_id = wd.id
             LEFT JOIN files f ON f.file_fingerprint = wf.file_fingerprint
             WHERE wd.path = ? COLLATE NOCASE
               AND wf.is_ignored = 0
               AND wf.is_analyzed = 1
               ${groupFilterSql}`
          )
          .get(dirPath, ...groupParams) as { cnt: number } | undefined

        const analyzedCount = Number(countRow?.cnt ?? 0)
        if (analyzedCount < 2) {
          return { tags: [], analyzedCount }
        }

        const minFileCount = Math.min(3, analyzedCount)
        const rows = db
          .prepare(
            `SELECT
               ftr.tag_code AS tagCode,
               COUNT(DISTINCT wf.id) AS fileCount,
               MAX(CASE WHEN ftr.source = 'user' THEN 3 WHEN ftr.source = 'rule' THEN 2 ELSE 1 END) AS sourceRank
             FROM workspace_files wf
             JOIN workspace_directories wd ON wf.directory_id = wd.id
             JOIN files f ON f.file_fingerprint = wf.file_fingerprint
             JOIN file_tag_relations ftr ON ftr.file_fingerprint = wf.file_fingerprint
             WHERE wd.path = ? COLLATE NOCASE
               AND wf.is_ignored = 0
               AND wf.is_analyzed = 1
               ${groupFilterSql}
               AND (ftr.source IN ('user', 'rule') OR ftr.confidence >= 0.7)
               AND ${CONTROLLED_TAG_EXCLUSION_SQL}
             GROUP BY ftr.tag_code
             HAVING COUNT(DISTINCT wf.id) >= ?
               AND (CAST(COUNT(DISTINCT wf.id) AS REAL) / ?) >= 0.2
             ORDER BY sourceRank DESC, fileCount DESC, ftr.tag_code ASC
             LIMIT 3`
          )
          .all(dirPath, ...groupParams, ftSelf, ftAnc, minFileCount, analyzedCount) as Array<{
          tagCode: string
          fileCount: number
          sourceRank: number
        }>

        const tags: DirectoryContextAnchorTag[] = rows
          .map(r => {
            const rawName = resolveControlledTagDisplayName(db, r.tagCode, locale)
            const displayName = sanitizeUntrustedLabel(rawName, 32)
            if (!displayName) return null
            // 非条件化回退一律降级为 reference；条件化命中仅 user/rule 为 confirmed
            const tier: 'confirmed' | 'reference' =
              conditionedGroup && r.sourceRank >= 2 ? 'confirmed' : 'reference'
            return {
              tagCode: r.tagCode,
              displayName,
              tier
            }
          })
          .filter((t): t is DirectoryContextAnchorTag => t !== null)

        return { tags, analyzedCount }
      }

      const useConditioned = fileGroup && fileGroup !== 'other'
      let analyzedInGroup = 0
      if (useConditioned) {
        const res = queryFrequentTags(fileGroup)
        frequentTags = res.tags
        analyzedInGroup = res.analyzedCount
      }
      if (frequentTags.length === 0) {
        const fallback = queryFrequentTags(null)
        frequentTags = fallback.tags.map(t => ({ ...t, tier: 'reference' }))
        if (!useConditioned) {
          analyzedInGroup = fallback.analyzedCount
        }
      }

      // 2. 兄弟命名示例（supportsComplexContextExamples === false 时提前短路跳过）
      if (supportsComplexContextExamples) {
        siblingNamingExamples = this.querySiblingNamingExamples({
          db,
          dirPath,
          filePath,
          fileGroup,
          ext,
          analyzedInGroup
        })
      }

      // 3. 冷启动线索：仅当 frequentTags 为空且 siblingNamingExamples 未达标时启用
      if (frequentTags.length === 0 && siblingNamingExamples.length === 0) {
        coldStartHints = this.queryColdStartHints(db, dirPath)
      }
    }

    const endEpoch = directoryProfileAggregator.getDirectoryEpoch(dirPath)
    if (dirNorm && endEpoch === startEpoch) {
      this.anchorCache.set(cacheKey, {
        ancestorSegments,
        frequentTags,
        coldStartHints,
        siblingNamingExamples,
        epoch: startEpoch,
        expiresAt: Date.now() + ANCHOR_CACHE_TTL_MS
      })
    }

    return {
      directoryPath: dirPath,
      ancestorSegments,
      frequentTags,
      coldStartHints,
      siblingNamingExamples,
      effectiveNamingPattern,
      effectiveAnalysisStrategy
    }
  }

  /**
   * 查询直接父目录同 file_group（优先同扩展名）去模板污染的兄弟命名 Few-Shot
   */
  private querySiblingNamingExamples(params: {
    db: Database.Database
    dirPath: string
    filePath: string
    fileGroup: string
    ext: string
    analyzedInGroup: number
  }): string[] {
    const { db, dirPath, filePath, fileGroup, ext, analyzedInGroup } = params

    const queryByFilter = (extraSql: string, extraParams: unknown[]) =>
      db
        .prepare(
          `SELECT
             CASE
               WHEN f.smart_name_template_source = 'template' THEN NULLIF(f.raw_smart_name, '')
               WHEN f.smart_name_template_source IS NULL THEN COALESCE(NULLIF(f.smart_name, ''), NULLIF(f.raw_smart_name, ''))
               ELSE NULL
             END AS candidate_name,
             MAX(CASE WHEN f.smart_name_source = 'user' THEN 1 ELSE 0 END) AS is_user,
             MAX(wf.last_analyzed_at) AS latest_at,
             MAX(wf.id) AS latest_id
           FROM workspace_files wf
           JOIN workspace_directories wd ON wf.directory_id = wd.id
           JOIN files f ON f.file_fingerprint = wf.file_fingerprint
           WHERE wd.path = ? COLLATE NOCASE
             AND wf.is_ignored = 0
             AND wf.is_analyzed = 1
             AND wf.path != ? COLLATE NOCASE
             ${extraSql}
           GROUP BY candidate_name
           HAVING candidate_name IS NOT NULL AND TRIM(candidate_name) != ''
           ORDER BY is_user DESC, latest_at DESC, latest_id DESC
           LIMIT 10`
        )
        .all(dirPath, filePath, ...extraParams) as Array<{
        candidate_name: string
        is_user: number
      }>

    const rawRows: Array<{ candidate_name: string; is_user: number }> = []
    if (ext) {
      rawRows.push(...queryByFilter('AND LOWER(f.extension) = LOWER(?)', [ext]))
    }
    const normalizedFileGroup = extractFileGroupCategoryName(fileGroup)
    if (rawRows.length < 6 && normalizedFileGroup && normalizedFileGroup !== 'other') {
      rawRows.push(
        ...queryByFilter(
          `AND (CASE
             WHEN LTRIM(f.file_group) LIKE '{%' AND json_valid(f.file_group) = 1 AND json_type(f.file_group, '$.group') = 'text'
               THEN json_extract(f.file_group, '$.group')
             WHEN LTRIM(f.file_group) NOT LIKE '{%' THEN f.file_group
             ELSE NULL
           END) = ?`,
          [normalizedFileGroup]
        )
      )
    }

    // 净化后去重，分离 user 示范与 ai 样本
    const seen = new Set<string>()
    const userExamples: string[] = []
    const aiExamples: string[] = []

    for (const row of rawRows) {
      const cleaned = sanitizeUntrustedLabel(row.candidate_name, 64)
      if (!cleaned) continue
      const dedupKey = cleaned.toLowerCase()
      if (seen.has(dedupKey)) continue
      seen.add(dedupKey)

      if (row.is_user === 1) {
        userExamples.push(cleaned)
      } else {
        aiExamples.push(cleaned)
      }
    }

    // 防单点过拟合分级门禁：
    // - user 示范 >=1 即生效，但最多占 2 条，剩余名额由 ai 样本补齐，总计封顶 3 条
    // - 纯 ai 样本：同类已分析 <5 需 >=2 条，>=5 需 >=3 条，总计封顶 3 条
    if (userExamples.length >= 1) {
      const pickedUsers = userExamples.slice(0, 2)
      const remaining = 3 - pickedUsers.length
      return [...pickedUsers, ...aiExamples.slice(0, remaining)]
    }

    const aiMinRequired = analyzedInGroup < 5 ? 2 : 3
    if (aiExamples.length >= aiMinRequired) {
      return aiExamples.slice(0, 3)
    }

    return []
  }

  /**
   * 未达标期冷启动线索：绑定工作流名 + 直接父目录高信号文件词干（<= 3 词，经净化）
   */
  private queryColdStartHints(db: Database.Database, dirPath: string): string[] {
    const hints: string[] = []
    const seen = new Set<string>()
    const pushHint = (raw: string | null | undefined) => {
      if (!raw || hints.length >= 3) return
      const cleaned = sanitizeUntrustedLabel(raw, 32)
      if (!cleaned || isLowSignalStem(cleaned)) return
      const key = cleaned.toLowerCase()
      if (seen.has(key)) return
      seen.add(key)
      hints.push(cleaned)
    }

    try {
      const wfRow = db
        .prepare(
          `SELECT lw.name
           FROM workspace_directories wd
           JOIN local_workflows lw ON lw.id = wd.bound_workflow_id
           WHERE wd.path = ? COLLATE NOCASE
           LIMIT 1`
        )
        .get(dirPath) as { name?: string } | undefined
      if (wfRow?.name) {
        pushHint(wfRow.name)
      }

      const fileRows = db
        .prepare(
          `SELECT wf.name
           FROM workspace_files wf
           JOIN workspace_directories wd ON wf.directory_id = wd.id
           WHERE wd.path = ? COLLATE NOCASE AND wf.is_ignored = 0
           ORDER BY wf.mtime_ms DESC, wf.id ASC
           LIMIT 12`
        )
        .all(dirPath) as Array<{ name: string }>

      for (const row of fileRows) {
        if (hints.length >= 3) break
        const stem = path.basename(row.name, path.extname(row.name))
        pushHint(stem)
      }
    } catch {
      // 冷启动线索查询失败不影响主流程
    }

    return hints
  }
}

export const directoryContextAnchorService = DirectoryContextAnchorService.getInstance()
