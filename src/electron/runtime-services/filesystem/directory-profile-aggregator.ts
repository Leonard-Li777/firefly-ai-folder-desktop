/**
 * 主进程目录画像只读聚合器、受控标签筛选与双向缓存失效中心 (ADR-0086)
 *
 * 核心不变量：
 * 1. 纯只读观测面（零数据库写副作用、零自动 LLM 调用）；
 * 2. 数据源优先级：DB 子树非忽略行 > 0 优先走单 better-sqlite3 同步只读块；
 *    仅当 DB = 0 才走 directoryProfilerService.probeProfile（<=250ms，仅 stat 零内容读）；
 * 3. Phase 1 互斥分类计数严禁遍历 stats.categoryCounts，各桶之和严格等于 totalSampled；
 * 4. 单 SQL 子树聚合与 filter-directory-files-by-tag 共享唯一受控排除谓词 SSOT；
 * 5. dirEpoch 单调代次防 await 回写与前端重载漂移，invalidateDirectoryCaches 统一双向失效。
 */

import * as fs from 'fs'
import * as path from 'path'
import type Database from 'better-sqlite3'
import type {
  DirectoryProfileErrorCode,
  DirectoryProfilePhase,
  DirectoryProfileResponse,
  DirectoryProfileTopTag,
  DirectoryProfileView,
  DirectoryTagFilterQuery,
  DirectoryTagFilterResponse,
  FileItem
} from '@firefly/types'
import {
  DIMENSION_CODES,
  LogCategory,
  buildSubtreeLikePattern,
  escapeSqlLikeLiteral,
  getCanonicalConceptName,
  getFileCategory,
  logger,
  normalizeForCache,
  normalizeProfileCategoryKey
} from '@firefly/shared'
import { databaseService } from '../database/database-service'
import {
  directoryProfilerService,
  type DirectoryProfileStats,
  type DirectoryProfilerService
} from './directory-profiler-service'

/** 物理目录视图受控标签筛选硬顶条数（明确表述为最多展示 500 项，非伪分页） */
export const DIRECTORY_TAG_FILTER_MAX_RETURN = 500

/** 目录画像只读缓存 TTL（5s） */
const PROFILE_CACHE_TTL_MS = 5_000

/** Phase 1 冷启动文件探测硬时间盒（<=250ms） */
const PROBE_TIME_BUDGET_MS = 250

/** directory-profile-updated 事件防抖窗口（1,000ms） */
const PROFILE_UPDATE_DEBOUNCE_MS = 1_000

/**
 * 递归子树目录 CTE（MATERIALIZED UNION ALL 严格保证两分支不相交且双双命中索引）：
 * - 分支 1：精确匹配目录自身（命中 idx_workspace_directories_path）
 * - 分支 2：匹配带尾分隔符的转义前缀（命中 idx_workspace_directories_path，根目录绝不重复计入）
 */
export const SUBTREE_DIRS_CTE_SQL = `
  WITH sub(id) AS MATERIALIZED (
    SELECT id FROM workspace_directories WHERE path = ? COLLATE NOCASE
    UNION ALL
    SELECT id FROM workspace_directories WHERE path LIKE ? ESCAPE '|'
  )
`

/**
 * 受控标签过滤排除谓词单一事实源（Phase 2 TopTags 与 filter-directory-files-by-tag 共同引用）：
 * - 排除 fact 与空 tag_group
 * - 仅保留受控命名空间（omw.* / hownet.* / builtin.*）
 * - 排除 _ext.* 扩展名派生伪标签
 * - 排除 FILE_TYPE 根自身及 tag_path_ancestors 子树
 */
export const CONTROLLED_TAG_EXCLUSION_SQL = `
  ftr.tag_group NOT IN ('fact', '')
  AND (ftr.tag_code GLOB 'omw.*' OR ftr.tag_code GLOB 'hownet.*' OR ftr.tag_code GLOB 'builtin.*')
  AND ftr.tag_code NOT GLOB '_ext.*'
  AND ftr.tag_code != ?
  AND NOT EXISTS (
    SELECT 1 FROM tag_path_ancestors tpa
    WHERE tpa.path_id = ftr.path_id AND tpa.ancestor_code = ?
  )
`

export function getControlledTagExclusionParams(): [string, string] {
  const fileTypeRoot = DIMENSION_CODES.FILE_TYPE
  return [fileTypeRoot, fileTypeRoot]
}

export type CacheInvalidationDirection = 'up' | 'down' | 'both'
export type DirectoryCacheInvalidationListener = (
  normalizedPaths: string[],
  direction: CacheInvalidationDirection
) => void

interface ProfileCacheEntry {
  view: DirectoryProfileView
  epoch: number
  expiresAt: number
}

/**
 * 互斥提取 Phase 1 探测分类计数（严禁遍历 stats.categoryCounts 避免 installer/executable 2x 及 code/doc 重复计数）
 */
export function buildExclusiveDistributionFromProbeStats(
  stats: DirectoryProfileStats
): Record<string, number> {
  const dist: Record<string, number> = {}
  const add = (key: string, count: number | undefined) => {
    if (typeof count === 'number' && count > 0) {
      dist[key] = (dist[key] ?? 0) + count
    }
  }

  // directory-profiler-service 中 FileCategory.CODE 同时递增了 codeCount 与 docCount，此处必须扣减确保互斥
  const codeCount = stats.codeCount ?? 0
  const pureDocCount = Math.max(0, (stats.docCount ?? 0) - codeCount)

  add('document', pureDocCount)
  add('code', codeCount)
  add('image', stats.imageCount)
  add('video', stats.videoCount)
  add('audio', stats.audioCount)
  add('executable', stats.executableCount)
  add('archive', stats.archiveCount)
  add('shortcut', stats.shortcutCount)
  add('other', stats.otherCount)
  return dist
}

function resolveActiveLocale(locale?: string): string {
  if (locale) return locale
  try {
    // 延迟按需加载 ConfigOrchestrator，避免纯 Node/Vitest 测试环境触发 electron-conf 顶层导入
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { ConfigOrchestrator } = require('../../config/config-orchestrator')
    return ConfigOrchestrator.getInstance().getValue('DEFAULT_LANGUAGE') || 'zh-CN'
  } catch {
    return 'zh-CN'
  }
}

/**
 * 根据当前语言解析受控 tagCode 的展示名（永不用于等值判定，仅作只读展示）
 */
export function resolveControlledTagDisplayName(
  db: Database.Database,
  tagCode: string,
  locale?: string
): string {
  const activeLocale = resolveActiveLocale(locale)
  const isZh = activeLocale.toLowerCase().startsWith('zh')

  if (isZh) {
    const canonical = getCanonicalConceptName(tagCode)
    if (canonical) return canonical
  }

  try {
    const safeLocale = activeLocale.trim() || 'zh-CN'
    const row = db
      .prepare(
        `SELECT lemma FROM tag_aliases
         WHERE locale = ? AND tag_code = ? AND is_canonical = 1 LIMIT 1`
      )
      .get(safeLocale, tagCode) as { lemma?: string } | undefined
    if (row?.lemma) return row.lemma
  } catch {
    // 别名表不可用时安全降级到 AOT 规范名
  }

  return getCanonicalConceptName(tagCode) || tagCode.split('.').pop() || tagCode
}

/**
 * 枚举目录及其全部祖先路径（按原生路径分隔符向上剥离，不互换 / 与 \）
 */
function collectSelfAndAncestors(rawDirPath: string): string[] {
  const results: string[] = []
  let current = rawDirPath
  const seen = new Set<string>()
  while (current) {
    const norm = normalizeForCache(current)
    if (!norm || seen.has(norm)) break
    seen.add(norm)
    results.push(current)
    const parent = path.dirname(current)
    if (!parent || parent === current) break
    current = parent
  }
  return results
}

/**
 * 判断归一化缓存键是否命中给定目录或其子孙前缀
 */
function isKeyInSubtree(candidateKey: string, rootKey: string): boolean {
  if (!candidateKey || !rootKey) return false
  if (candidateKey === rootKey) return true
  if (rootKey.endsWith('\\') || rootKey.endsWith('/')) {
    return candidateKey.startsWith(rootKey)
  }
  return candidateKey.startsWith(`${rootKey}\\`) || candidateKey.startsWith(`${rootKey}/`)
}

/**
 * 按文件类型分桶，每种类型随机挑选最多 perCategoryCount 个代表性文件名（带扩展名、不含路径）
 */
function pickRepresentativeFileNames(rawNames: string[], perCategoryCount = 5): string[] {
  const byCategory = new Map<string, Set<string>>()
  for (const raw of rawNames) {
    const name = path.basename(raw.trim())
    if (!name || name.startsWith('.')) continue
    const category = normalizeProfileCategoryKey(getFileCategory(name))
    let bucket = byCategory.get(category)
    if (!bucket) {
      bucket = new Set<string>()
      byCategory.set(category, bucket)
    }
    bucket.add(name)
  }
  const picked: string[] = []
  for (const set of byCategory.values()) {
    const arr = Array.from(set)
    // Fisher-Yates 洗牌后每类取最多 perCategoryCount 个
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      const tmp = arr[i]
      arr[i] = arr[j]
      arr[j] = tmp
    }
    picked.push(...arr.slice(0, perCategoryCount))
  }
  return picked
}

export class DirectoryProfileAggregator {
  private static instance: DirectoryProfileAggregator

  private readonly dirEpoch = new Map<string, number>()
  private readonly profileCache = new Map<string, ProfileCacheEntry>()
  private readonly invalidationListeners = new Set<DirectoryCacheInvalidationListener>()
  private readonly pendingBroadcastDirs = new Map<string, NodeJS.Timeout>()

  static getInstance(): DirectoryProfileAggregator {
    if (!DirectoryProfileAggregator.instance) {
      DirectoryProfileAggregator.instance = new DirectoryProfileAggregator()
    }
    return DirectoryProfileAggregator.instance
  }

  getDirectoryEpoch(dirPath: string): number {
    return this.dirEpoch.get(normalizeForCache(dirPath)) ?? 0
  }

  private bumpDirectoryEpoch(normalizedKey: string): number {
    const next = (this.dirEpoch.get(normalizedKey) ?? 0) + 1
    this.dirEpoch.set(normalizedKey, next)
    return next
  }

  /**
   * 注册跨模块缓存失效监听器（如 Ticket 02 的 anchorCache）
   */
  registerInvalidationListener(listener: DirectoryCacheInvalidationListener): () => void {
    this.invalidationListeners.add(listener)
    return () => {
      this.invalidationListeners.delete(listener)
    }
  }

  /**
   * 统一双向缓存失效入口：
   * - 'up'：向上递增并清理自身及所有祖先链的 profileCache 与 epoch，并防抖广播 directory-profile-updated
   * - 'down'：向下前缀扫描递增并清理自身及所有子孙缓存（用于规则保存/清空 broadcast 生效）
   * - 'both'：双向同时清理
   */
  invalidateDirectoryCaches(
    paths: string | string[],
    direction: CacheInvalidationDirection = 'up',
    options?: { emitProfileUpdate?: boolean }
  ): void {
    const rawPaths = (Array.isArray(paths) ? paths : [paths]).filter(Boolean)
    if (rawPaths.length === 0) return

    const affectedNormalizedKeys = new Set<string>()
    const dirsToBroadcast = new Set<string>()

    for (const rawPath of rawPaths) {
      const rootNorm = normalizeForCache(rawPath)
      if (!rootNorm) continue

      if (direction === 'up' || direction === 'both') {
        const chain = collectSelfAndAncestors(rawPath)
        for (const ancestor of chain) {
          const norm = normalizeForCache(ancestor)
          if (!norm) continue
          affectedNormalizedKeys.add(norm)
          this.bumpDirectoryEpoch(norm)
          this.profileCache.delete(norm)
        }
        dirsToBroadcast.add(rawPath)
      }

      if (direction === 'down' || direction === 'both') {
        affectedNormalizedKeys.add(rootNorm)
        this.bumpDirectoryEpoch(rootNorm)
        this.profileCache.delete(rootNorm)

        // 前缀扫描已存在的缓存键与 epoch 键，逐一失效子孙
        for (const cachedKey of Array.from(this.profileCache.keys())) {
          if (isKeyInSubtree(cachedKey, rootNorm)) {
            this.profileCache.delete(cachedKey)
            this.bumpDirectoryEpoch(cachedKey)
            affectedNormalizedKeys.add(cachedKey)
          }
        }
        for (const epochKey of Array.from(this.dirEpoch.keys())) {
          if (epochKey !== rootNorm && isKeyInSubtree(epochKey, rootNorm)) {
            this.bumpDirectoryEpoch(epochKey)
            affectedNormalizedKeys.add(epochKey)
          }
        }
      }
    }

    const normalizedList = Array.from(affectedNormalizedKeys)
    for (const listener of this.invalidationListeners) {
      try {
        listener(normalizedList, direction)
      } catch (err) {
        logger.warn(
          LogCategory.DIRECTORY_CONTEXT,
          '[DirectoryProfileAggregator] 缓存失效监听器异常',
          err
        )
      }
    }

    const shouldBroadcast =
      options?.emitProfileUpdate ?? (direction === 'up' || direction === 'both')
    if (shouldBroadcast) {
      for (const dir of dirsToBroadcast) {
        this.scheduleProfileUpdatedBroadcast(dir)
      }
    }
  }

  /**
   * 防抖 1,000ms 向渲染进程广播 directory-profile-updated（仅观测面）
   */
  private scheduleProfileUpdatedBroadcast(directoryPath: string): void {
    const key = normalizeForCache(directoryPath)
    if (!key) return

    const existingTimer = this.pendingBroadcastDirs.get(key)
    if (existingTimer) {
      clearTimeout(existingTimer)
    }

    const timer = setTimeout(() => {
      this.pendingBroadcastDirs.delete(key)
      try {
        // 延迟按需加载 electron，确保纯 Node / Vitest 单测环境零崩溃
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { BrowserWindow } = require('electron') as typeof import('electron')
        if (BrowserWindow && typeof BrowserWindow.getAllWindows === 'function') {
          for (const win of BrowserWindow.getAllWindows()) {
            if (!win.isDestroyed()) {
              win.webContents.send('directory-profile-updated', { directoryPath })
            }
          }
        }
      } catch {
        // 非 Electron 环境（如 Vitest）静默忽略
      }
    }, PROFILE_UPDATE_DEBOUNCE_MS)

    // 允许测试进程自然退出，不阻塞事件循环
    if (typeof timer.unref === 'function') {
      timer.unref()
    }
    this.pendingBroadcastDirs.set(key, timer)
  }

  /**
   * 仅测试清理用：重置内存缓存与防抖计时器
   */
  resetForTest(): void {
    for (const timer of this.pendingBroadcastDirs.values()) {
      clearTimeout(timer)
    }
    this.pendingBroadcastDirs.clear()
    this.profileCache.clear()
    this.dirEpoch.clear()
  }

  /**
   * 纯只读获取目录画像（零数据库写副作用、零自动 LLM）
   */
  async getDirectoryProfileView(
    dirPath: string,
    requestId: string,
    options?: {
      db?: Database.Database
      locale?: string
      profiler?: Pick<DirectoryProfilerService, 'probeProfile'>
      forceRefresh?: boolean
    }
  ): Promise<DirectoryProfileResponse> {
    const cacheKey = normalizeForCache(dirPath)
    const startEpoch = this.getDirectoryEpoch(dirPath)

    if (!options?.forceRefresh && cacheKey) {
      const cached = this.profileCache.get(cacheKey)
      if (cached && cached.epoch === startEpoch && cached.expiresAt > Date.now()) {
        return {
          requestId,
          profileEpoch: startEpoch,
          directoryPath: dirPath,
          view: cached.view
        }
      }
    }

    const db = options?.db ?? databaseService.db
    const profiler = options?.profiler ?? directoryProfilerService

    // 1. 优先走单 better-sqlite3 同步只读块（零写副作用、杜绝分母跨快照竞态）
    let dbSnapshot: {
      isUnit: boolean
      totalFileCount: number
      analyzedFileCount: number
      totalSizeBytes: number
      earliestMs: number | null
      latestMs: number | null
      fileTypeDistribution: Record<string, number>
      topTags: DirectoryProfileTopTag[]
      sampledStems: string[]
      sampleFileNames: string[]
      boundWorkflow: { id: string; name: string } | null
    } | null = null

    if (db) {
      const likePattern = buildSubtreeLikePattern(dirPath)
      const [fileTypeRootSelf, fileTypeRootAncestor] = getControlledTagExclusionParams()

      // 在单一同步只读函数内执行全部查询（better-sqlite3 同步单线程天然保证快照一致）
      const readDbSnapshot = () => {
        const unitRow = db
          .prepare('SELECT id FROM file_units WHERE path = ? COLLATE NOCASE LIMIT 1')
          .get(dirPath) as { id: number } | undefined
        const isUnit = Boolean(unitRow)

        const boundWorkflowRow = db
          .prepare(
            `SELECT lw.id, lw.name
             FROM workspace_directories wd
             JOIN local_workflows lw ON lw.id = wd.bound_workflow_id
             WHERE wd.path = ? COLLATE NOCASE
             LIMIT 1`
          )
          .get(dirPath) as { id: string; name: string } | undefined

        // 单次遍历同时完成 counts + timeRange + totalSizeBytes + fileTypeDistribution
        // 未分析文件 f.file_group 为 NULL 时，退回按 wf.name 扩展名分组再经 getFileCategory 精确归类，避免全落入 other
        const groupRows = db
          .prepare(
            `${SUBTREE_DIRS_CTE_SQL}
             SELECT
               CASE
                 WHEN f.file_group IS NOT NULL AND f.file_group != '' THEN f.file_group
                 WHEN INSTR(wf.name, '.') > 0 THEN '__ext:' || LOWER(REPLACE(wf.name, RTRIM(wf.name, REPLACE(wf.name, '.', '')), ''))
                 ELSE 'other'
               END AS fileGroup,
               COUNT(1) AS totalCount,
               COALESCE(SUM(CASE WHEN wf.is_analyzed = 1 THEN 1 ELSE 0 END), 0) AS analyzedCount,
               COALESCE(SUM(COALESCE(wf.file_size, 0)), 0) AS totalSizeBytes,
               MIN(CASE WHEN wf.mtime_ms > 0 THEN wf.mtime_ms END) AS earliestMs,
               MAX(CASE WHEN wf.mtime_ms > 0 THEN wf.mtime_ms END) AS latestMs
             FROM workspace_files wf
             JOIN sub ON wf.directory_id = sub.id
             LEFT JOIN files f ON f.file_fingerprint = wf.file_fingerprint
             WHERE wf.is_ignored = 0
             GROUP BY 1`
          )
          .all(dirPath, likePattern) as Array<{
          fileGroup: string
          totalCount: number
          analyzedCount: number
          totalSizeBytes: number
          earliestMs: number | null
          latestMs: number | null
        }>

        let totalFileCount = 0
        let analyzedFileCount = 0
        let totalSizeBytes = 0
        let earliestMs: number | null = null
        let latestMs: number | null = null
        const fileTypeDistribution: Record<string, number> = {}

        for (const row of groupRows) {
          const cnt = Number(row.totalCount ?? 0)
          totalFileCount += cnt
          analyzedFileCount += Number(row.analyzedCount ?? 0)
          totalSizeBytes += Number(row.totalSizeBytes ?? 0)
          if (row.earliestMs != null) {
            const e = Number(row.earliestMs)
            if (earliestMs === null || e < earliestMs) earliestMs = e
          }
          if (row.latestMs != null) {
            const l = Number(row.latestMs)
            if (latestMs === null || l > latestMs) latestMs = l
          }
          const rawGroup = row.fileGroup || 'other'
          const resolvedGroup = rawGroup.startsWith('__ext:')
            ? getFileCategory(`f.${rawGroup.slice(6)}`)
            : rawGroup
          const normKey = normalizeProfileCategoryKey(resolvedGroup)
          fileTypeDistribution[normKey] = (fileTypeDistribution[normKey] ?? 0) + cnt
        }

        if (totalFileCount === 0) {
          return {
            isUnit,
            totalFileCount: 0,
            analyzedFileCount: 0,
            totalSizeBytes: 0,
            earliestMs: null,
            latestMs: null,
            fileTypeDistribution: {},
            topTags: [],
            sampledStems: [],
            sampleFileNames: [],
            boundWorkflow: boundWorkflowRow ?? null
          }
        }

        // 零排序快速采样最多 120 条文件记录（扫满即停 <0.3ms，不触发跨子树排序），按文件类型每类随机挑选最多 5 条代表性文件名
        const sampleRows = db
          .prepare(
            `${SUBTREE_DIRS_CTE_SQL}
             SELECT wf.name AS fileName
             FROM workspace_files wf
             JOIN sub ON wf.directory_id = sub.id
             WHERE wf.is_ignored = 0
             LIMIT 120`
          )
          .all(dirPath, likePattern) as Array<{ fileName?: string }>

        const sampleFileNames = pickRepresentativeFileNames(
          sampleRows.map(r => (r.fileName && r.fileName.trim()) || '').filter(Boolean),
          5
        )

        const sampledStems = Array.from(
          new Set(
            sampleRows
              .map(r => {
                const raw = (r.fileName && r.fileName.trim()) || ''
                return raw ? path.parse(raw).name.trim() : ''
              })
              .filter(Boolean)
          )
        ).slice(0, 12)

        let topTags: DirectoryProfileTopTag[] = []
        if (analyzedFileCount > 0) {
          const tagRows = db
            .prepare(
              `${SUBTREE_DIRS_CTE_SQL}
               SELECT
                 ftr.tag_code AS tagCode,
                 ftr.via_parent_code AS viaParentCode,
                 tp.code_path AS codePath,
                 COUNT(DISTINCT wf.id) AS fileCount,
                 MIN(1.0, ROUND(CAST(COUNT(DISTINCT wf.id) AS REAL) / MAX(?, 1), 4)) AS coverageRatio
               FROM workspace_files wf
               JOIN sub ON wf.directory_id = sub.id
               JOIN file_tag_relations ftr ON ftr.file_fingerprint = wf.file_fingerprint
               JOIN tag_paths tp ON tp.path_id = ftr.path_id
               WHERE wf.is_ignored = 0
                 AND wf.is_analyzed = 1
                 AND ${CONTROLLED_TAG_EXCLUSION_SQL}
               GROUP BY ftr.tag_code, ftr.via_parent_code, tp.code_path
               ORDER BY fileCount DESC, ftr.tag_code ASC, ftr.via_parent_code ASC, tp.code_path ASC
               LIMIT 5`
            )
            .all(
              dirPath,
              likePattern,
              analyzedFileCount,
              fileTypeRootSelf,
              fileTypeRootAncestor
            ) as Array<{
            tagCode: string
            viaParentCode: string
            codePath: string
            fileCount: number
            coverageRatio: number
          }>

          topTags = tagRows.map(row => ({
            tagCode: row.tagCode,
            viaParentCode: row.viaParentCode,
            codePath: row.codePath,
            displayName: resolveControlledTagDisplayName(db, row.tagCode, options?.locale),
            fileCount: Number(row.fileCount),
            coverageRatio: Number(row.coverageRatio)
          }))
        }

        return {
          isUnit,
          totalFileCount,
          analyzedFileCount,
          totalSizeBytes,
          earliestMs,
          latestMs,
          fileTypeDistribution,
          topTags,
          sampledStems,
          sampleFileNames,
          boundWorkflow: boundWorkflowRow ?? null
        }
      }

      dbSnapshot = readDbSnapshot()
    }

    // 2. DB 子树非忽略行 > 0：一律走 DB 精确视图（绝不回退 probe）
    if (dbSnapshot && dbSnapshot.totalFileCount > 0) {
      const phase: DirectoryProfilePhase = dbSnapshot.isUnit
        ? 'unit_readonly'
        : dbSnapshot.analyzedFileCount > 0
          ? 'evolved'
          : 'cold_start'

      const view: DirectoryProfileView = {
        directoryPath: dirPath,
        phase,
        dataSource: 'db',
        isSampled: false,
        totalFileCount: dbSnapshot.totalFileCount,
        analyzedFileCount: dbSnapshot.analyzedFileCount,
        totalSizeBytes: dbSnapshot.totalSizeBytes,
        fileTypeDistribution: dbSnapshot.fileTypeDistribution,
        ...(dbSnapshot.earliestMs && dbSnapshot.latestMs
          ? { timeRange: { earliestMs: dbSnapshot.earliestMs, latestMs: dbSnapshot.latestMs } }
          : {}),
        boundWorkflow: dbSnapshot.boundWorkflow,
        topTags: dbSnapshot.topTags,
        ...(dbSnapshot.sampledStems.length > 0 ? { sampledStems: dbSnapshot.sampledStems } : {}),
        ...(dbSnapshot.sampleFileNames.length > 0
          ? { sampleFileNames: dbSnapshot.sampleFileNames }
          : {}),
        updatedAt: new Date().toISOString()
      }

      const endEpoch = this.getDirectoryEpoch(dirPath)
      if (cacheKey && endEpoch === startEpoch) {
        this.profileCache.set(cacheKey, {
          view,
          epoch: startEpoch,
          expiresAt: Date.now() + PROFILE_CACHE_TTL_MS
        })
      }

      return {
        requestId,
        profileEpoch: endEpoch,
        directoryPath: dirPath,
        view
      }
    }

    // 3. DB 子树非忽略行 === 0：先核验目录可访问性，再走 <=250ms 纯文件系统探测
    const accessError = await this.checkDirectoryAccessibility(dirPath)
    if (accessError) {
      return {
        requestId,
        profileEpoch: this.getDirectoryEpoch(dirPath),
        directoryPath: dirPath,
        errorCode: accessError
      }
    }

    try {
      const probeResult = await profiler.probeProfile(dirPath, {
        timeBudgetMs: PROBE_TIME_BUDGET_MS
      })
      const stats = probeResult.stats
      const probeIncomplete = Boolean(stats.hitTimeBudget && stats.totalSampled === 0)
      const isUnit = Boolean(dbSnapshot?.isUnit)

      const phase: DirectoryProfilePhase = isUnit
        ? 'unit_readonly'
        : stats.totalSampled === 0 && !probeIncomplete
          ? 'empty'
          : 'cold_start'

      const sampledStems = (stats.sampledFileNames || [])
        .map(s => s.stem)
        .filter(Boolean)
        .slice(0, 12)
      const sampleFileNames = (stats.representativeFileNames || []).filter(Boolean).slice(0, 45)

      const view: DirectoryProfileView = {
        directoryPath: dirPath,
        phase,
        dataSource: 'probe',
        isSampled: true,
        ...(probeIncomplete ? { probeIncomplete: true } : {}),
        totalFileCount: stats.totalSampled,
        analyzedFileCount: 0,
        fileTypeDistribution: buildExclusiveDistributionFromProbeStats(stats),
        boundWorkflow: dbSnapshot?.boundWorkflow ?? null,
        topTags: [],
        ...(sampledStems.length > 0 ? { sampledStems } : {}),
        ...(sampleFileNames.length > 0 ? { sampleFileNames } : {}),
        updatedAt: new Date().toISOString()
      }

      // 防 await 期间发生缓存失效导致的旧结果回写
      const endEpoch = this.getDirectoryEpoch(dirPath)
      if (cacheKey && endEpoch === startEpoch) {
        this.profileCache.set(cacheKey, {
          view,
          epoch: startEpoch,
          expiresAt: Date.now() + PROFILE_CACHE_TTL_MS
        })
      }

      return {
        requestId,
        profileEpoch: endEpoch,
        directoryPath: dirPath,
        view
      }
    } catch (err) {
      logger.warn(
        LogCategory.DIRECTORY_CONTEXT,
        `[DirectoryProfileAggregator] 目录探测失败: ${dirPath}`,
        err
      )
      return {
        requestId,
        profileEpoch: this.getDirectoryEpoch(dirPath),
        directoryPath: dirPath,
        errorCode: 'PROBE_FAILED'
      }
    }
  }

  /**
   * 核验目录存在性与可读权限（仅 lstat + access，零内容读）
   */
  private async checkDirectoryAccessibility(
    dirPath: string
  ): Promise<DirectoryProfileErrorCode | null> {
    try {
      const stat = await fs.promises.lstat(dirPath)
      if (!stat.isDirectory()) {
        return 'PATH_NOT_FOUND'
      }
      await fs.promises.access(dirPath, fs.constants.R_OK)
      return null
    } catch (err: any) {
      const code = err?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return 'PATH_NOT_FOUND'
      }
      if (code === 'EACCES' || code === 'EPERM') {
        return 'ACCESS_DENIED'
      }
      return 'PROBE_FAILED'
    }
  }

  /**
   * 物理目录视图跨子树受控标签三元组筛选（与 TopTags 共享唯一受控排除谓词 SSOT）
   * - 硬顶 500 项，ORDER BY wf.mtime_ms DESC, wf.id ASC
   * - keyword 经 escapeSqlLikeLiteral 下沉 SQL
   */
  filterDirectoryFilesByTag(
    query: DirectoryTagFilterQuery,
    options?: { db?: Database.Database }
  ): DirectoryTagFilterResponse {
    const db = options?.db ?? databaseService.db
    if (!db || !query?.dirPath || !query?.tagCode || !query?.viaParentCode || !query?.codePath) {
      return { items: [], totalMatched: 0, truncated: false }
    }

    const limit = Math.max(
      1,
      Math.min(
        typeof query.limit === 'number' && Number.isFinite(query.limit)
          ? Math.floor(query.limit)
          : DIRECTORY_TAG_FILTER_MAX_RETURN,
        DIRECTORY_TAG_FILTER_MAX_RETURN
      )
    )
    const likePattern = buildSubtreeLikePattern(query.dirPath)
    const [fileTypeRootSelf, fileTypeRootAncestor] = getControlledTagExclusionParams()

    const trimmedKeyword = query.keyword?.trim() || ''
    const hasKeyword = trimmedKeyword.length > 0
    const keywordLike = hasKeyword ? `%${escapeSqlLikeLiteral(trimmedKeyword)}%` : ''

    const keywordSql = hasKeyword
      ? ` AND (wf.name LIKE ? ESCAPE '|' OR COALESCE(f.smart_name, '') LIKE ? ESCAPE '|')`
      : ''

    const baseWhereSql = `
      FROM workspace_files wf
      JOIN sub ON wf.directory_id = sub.id
      JOIN file_tag_relations ftr ON ftr.file_fingerprint = wf.file_fingerprint
      JOIN tag_paths tp ON tp.path_id = ftr.path_id
      LEFT JOIN files f ON f.file_fingerprint = wf.file_fingerprint
      WHERE wf.is_ignored = 0
        AND wf.is_analyzed = 1
        AND ${CONTROLLED_TAG_EXCLUSION_SQL}
        AND ftr.tag_code = ?
        AND ftr.via_parent_code = ?
        AND tp.code_path = ?
        ${keywordSql}
    `

    const baseParams: unknown[] = [
      query.dirPath,
      likePattern,
      fileTypeRootSelf,
      fileTypeRootAncestor,
      query.tagCode,
      query.viaParentCode,
      query.codePath,
      ...(hasKeyword ? [keywordLike, keywordLike] : [])
    ]

    const countRow = db
      .prepare(
        `${SUBTREE_DIRS_CTE_SQL} SELECT COUNT(DISTINCT wf.id) AS totalMatched ${baseWhereSql}`
      )
      .get(...baseParams) as { totalMatched: number } | undefined
    const totalMatched = Number(countRow?.totalMatched ?? 0)

    if (totalMatched === 0) {
      return { items: [], totalMatched: 0, truncated: false }
    }

    const rows = db
      .prepare(
        `${SUBTREE_DIRS_CTE_SQL}
         SELECT
           wf.id,
           wf.workspace_id AS workspaceId,
           wf.directory_id AS directoryId,
           wf.file_fingerprint AS fileFingerprint,
           wf.path,
           wf.name,
           wf.file_size AS fileSize,
           wf.mtime_ms AS mtimeMs,
           wf.is_analyzed AS isAnalyzed,
           wf.last_analyzed_at AS lastAnalyzedAt,
           f.smart_name AS smartName,
           f.description,
           f.extension,
           f.file_group AS fileGroup
         FROM workspace_files wf
         LEFT JOIN files f ON f.file_fingerprint = wf.file_fingerprint
         WHERE wf.id IN (
           SELECT DISTINCT wf.id
           ${baseWhereSql}
         )
         ORDER BY wf.mtime_ms DESC, wf.id ASC
         LIMIT ?`
      )
      .all(...baseParams, limit) as Array<{
      id: number
      workspaceId: number
      directoryId: number
      fileFingerprint: string | null
      path: string
      name: string
      fileSize: number | null
      mtimeMs: number | null
      isAnalyzed: number
      lastAnalyzedAt: string | null
      smartName: string | null
      description: string | null
      extension: string | null
      fileGroup: string | null
    }>

    const items: FileItem[] = rows.map(row => ({
      id: String(row.id),
      name: row.name,
      path: row.path,
      parentPath: path.dirname(row.path),
      smartName: row.smartName || undefined,
      description: row.description || undefined,
      size: Number(row.fileSize ?? 0),
      extension: row.extension || path.extname(row.name) || '',
      modifiedAt: row.mtimeMs ? new Date(row.mtimeMs) : new Date(0),
      isDirectory: false,
      isAnalyzed: Boolean(row.isAnalyzed),
      fileFingerprint: row.fileFingerprint || undefined,
      fileGroup: row.fileGroup || undefined
    })) as unknown as FileItem[]

    return {
      items,
      totalMatched,
      truncated: totalMatched > items.length
    }
  }
}

export const directoryProfileAggregator = DirectoryProfileAggregator.getInstance()

/**
 * 统一对外导出的双向目录缓存失效钩子（供文件落库/变更、规则保存、批量模板应用等调用）
 */
export function invalidateDirectoryCaches(
  paths: string | string[],
  direction: CacheInvalidationDirection = 'up',
  options?: { emitProfileUpdate?: boolean }
): void {
  directoryProfileAggregator.invalidateDirectoryCaches(paths, direction, options)
}
