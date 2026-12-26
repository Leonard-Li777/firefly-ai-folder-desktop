/**
 * TagTreeQuery · 文件筛选查询器（partial-class 混入）
 *
 * 承载职责（对应 tag-click-file-list-local-sqlite-perf-spec.md v1.1）：
 * 1. 单表自包含文件过滤 SQL 条件与参数构建（buildFilterQuery，复用 resolveEffectiveWorkspaceScope）；
 * 2. 选中标签的分级阈值 path_id 穿透（buildTagFilterSubClause，0 短路 / <=500 安全整数内联 / >500 非相关子查询）；
 * 3. 分页文件筛选主入口（getFilteredFilesPaged：0 Omni 通讯、Page-First、首页零 COUNT 短路与单次批量水合）。
 */
import path from 'path'
import { FilteredFilesResponse, SelectedTag } from '@firefly/types'
import { LogCategory, logger, isMultiHostDimension, stripTrailingSlash } from '@firefly/shared'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import { normalizeSupportedLocale } from '@runtime/database/database'
import { PinyinQueryPlanner } from './pinyin-query-expander'
import { escapeLikePrefixWindows, normalizeCodePath } from './tag-tree-query-path-utils'
import { escapeLike, FILE_FILTER_SORT_MAP } from './tag-tree-query-shared'
import { resolveEffectiveWorkspaceScope } from './dimension-tree-snapshot-helper'
import type { TagTreeQuery, FilterFilesParams } from './TagTreeQuery'

export interface BuildFilterQueryOptions {
  /** 跳过重复的 files_meta_fts / files_body_fts 子查询（由 HybridSearchArbiter 独立执行时） */
  skipFts?: boolean
  /** 跳过重复的 files_pinyin_fts 子查询（由 HybridSearchArbiter 独立执行时） */
  skipPinyin?: boolean
}

export interface TagTreeQueryFilter {
  buildFilterQuery(
    params: FilterFilesParams,
    options?: BuildFilterQueryOptions
  ): {
    whereClauses: string[]
    queryParams: any[]
    showMissing: boolean
  }

  resolveTagCodePaths(tag: SelectedTag): string[]

  buildTagFilterSubClause(
    tag: SelectedTag,
    params: any[],
    workspaceId?: number | string
  ): string | null

  buildUnionFingerprintsCondition(clauses: string[]): string

  getFilteredFilesPaged(params: FilterFilesParams): Promise<FilteredFilesResponse>
}

export const tagTreeQueryFilterMixin = {
  buildFilterQuery(
    params: FilterFilesParams,
    options?: BuildFilterQueryOptions
  ): {
    whereClauses: string[]
    queryParams: any[]
    showMissing: boolean
  } {
    const {
      selectedTags = [],
      workspaceId,
      workspaceDirectoryPath,
      searchKeyword,
      virtualDirectoryId,
      unionMode = 'intersection',
      includeUnanalyzed = false
    } = params

    let showMissing = true
    try {
      showMissing = ConfigOrchestrator.getInstance().getValue<boolean>('SHOW_MISSING_FILES') ?? true
    } catch (err) {
      // 配置中心未就绪属可容忍降级：按默认值显示缺失文件
      logger.debug(
        LogCategory.VIRTUAL_DIRECTORY,
        '[TagTreeQuery] 读取 SHOW_MISSING_FILES 失败，按默认 true 处理:',
        err
      )
    }

    // SC-3：改用切片A 预计算列 wf.is_ignored = 0，命中 idx_wf_ws_active_dir / idx_wf_diff_cover，
    //       消除 10 万文件下每次筛选 10 万次 Node↔SQLite UDF 跨界调用。should_ignore_file UDF 仅留作兼容兜底。
    const whereClauses: string[] = ['wf.is_ignored = 0']
    const queryParams: any[] = []

    if (!includeUnanalyzed) {
      whereClauses.unshift('wf.is_analyzed = 1')
    }

    if (!showMissing) {
      whereClauses.push('wf.status = 1')
    }

    // 保持 whereClauses 严格单表（wf）自包含，兼容 HybridSearchArbiter / fetchFieldCoverageRefs / getFilteredFiles
    const effectiveScope =
      virtualDirectoryId === undefined
        ? resolveEffectiveWorkspaceScope(this.db, { workspaceId, workspaceDirectoryPath })
        : undefined
    const resolvedWsId = effectiveScope?.workspaceId ?? workspaceId

    if (virtualDirectoryId !== undefined) {
      whereClauses.push(
        'wf.id IN (SELECT file_id FROM virtual_directory_files WHERE virtual_directory_id = ?)'
      )
      queryParams.push(virtualDirectoryId)
    } else if (effectiveScope) {
      if (effectiveScope.workspaceId !== undefined) {
        whereClauses.push('wf.workspace_id = ?')
        queryParams.push(effectiveScope.workspaceId)
      }
      if (effectiveScope.effectiveSubDirectoryPath) {
        const base = stripTrailingSlash(effectiveScope.effectiveSubDirectoryPath)
        const prefix = base + path.sep
        const escapedPrefix = escapeLikePrefixWindows(prefix)
        whereClauses.push("(wf.path = ? COLLATE NOCASE OR wf.path LIKE ? || '%' ESCAPE '|')")
        queryParams.push(base, escapedPrefix)
      }
    }

    if (searchKeyword && searchKeyword.trim()) {
      const trimmed = searchKeyword.trim()
      // 先解析当前语言：既用于拼音路语言门禁（仅中文激活），也用于下方 tag_aliases locale 过滤
      let safeAliasLocale = 'zh-CN'
      try {
        safeAliasLocale = normalizeSupportedLocale(
          ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE') || 'zh-CN'
        )
      } catch (err: unknown) {
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          '[TagTreeQuery] 读取 DEFAULT_LANGUAGE 失败，降级使用 zh-CN:',
          err
        )
        safeAliasLocale = normalizeSupportedLocale('zh-CN')
      }
      // 正排索引架构：查询分类由 PinyinQueryPlanner 承担（仅中文语言允许激活拼音路）
      const plan = PinyinQueryPlanner.getInstance().plan(trimmed, { language: safeAliasLocale })
      // LIKE 通配符转义（人工裁定项②，10-18 既存）：用户查询里的 `%`/`_`/`\` 必须按字面量
      // 匹配，否则 `50%` 会退化成「含 50 的任意后缀」把全库捞回（node:sqlite 实测：无 ESCAPE
      // 时模式 `a%b` 匹配含 `a\b`/`axb`/`a_b`/`a%b` 的全部行）。与 code_path 段同一口径
      // （:88 escapeLike + 子句 ESCAPE '\\'）。
      const patterns = plan.isPinyin
        ? Array.from(new Set([`%${escapeLike(plan.rawKeyword)}%`]))
        : [`%${escapeLike(trimmed)}%`]
      const ftsAvailable = this.isFtsAvailable()

      let ftsClause = ''
      let sanitizedQuery = ''
      if (ftsAvailable && !options?.skipFts) {
        const safeTerms = [trimmed]
          .map(w => {
            const cleaned = w.replace(/[*^()"\\-]/g, ' ').trim()
            return cleaned.length >= 3 ? `"${cleaned}"` : ''
          })
          .filter(Boolean)
        if (safeTerms.length > 0) {
          sanitizedQuery = safeTerms.join(' OR ')
          ftsClause = `(wf.file_fingerprint IS NOT NULL AND wf.file_fingerprint IN (
               SELECT f.file_fingerprint FROM files_meta_fts m
               JOIN files f ON f.id = m.rowid WHERE files_meta_fts MATCH ?
               UNION
               SELECT f.file_fingerprint FROM files_body_fts b
               JOIN files f ON f.id = b.rowid WHERE files_body_fts MATCH ?
             )) OR `
        }
      }

      // 拼音第 6 路：纯字母查询并入 files_pinyin_fts 子查询（设计文档 §5.2）；
      // 表不可用（旧库/局部 schema）时跳过，与 ftsClause 同样降级到 LIKE 路
      let pinyinClause = ''
      let pinyinMatchExpr = ''
      if (plan.isPinyin && !options?.skipPinyin && this.isPinyinAvailable()) {
        pinyinMatchExpr = plan.pinyinTokens
          .map(t => (t.length >= 3 ? `"${t}"` : `" ${t} "`))
          .join(' OR ')
        pinyinClause = `(wf.file_fingerprint IS NOT NULL AND wf.file_fingerprint IN (
             SELECT f.file_fingerprint
             FROM files_pinyin_fts
             JOIN files f ON f.id = files_pinyin_fts.rowid
             WHERE files_pinyin_fts MATCH ?
           )) OR `
      }

      // 模型 B 无物化 name_path：标签名模糊搜索改走「单表 tag_aliases(locale) ∪ file_tags_private
      // → 祖先闭包 → 关联表」结构化链路（Issue 02：动态 10 分表已退役）。
      // 先在 tag_aliases 当前 locale 命中展示名对应的 tag_code，再经 tag_path_ancestors
      // （闭包含自身）拿到 path_id 集合，最后用 idx_ftr_path_fp O(log N) 探测命中的 file_fingerprint。
      const patternClauses: string[] = []
      const likeParams: any[] = []
      for (const pattern of patterns) {
        patternClauses.push(`(
          wf.name LIKE ? ESCAPE '\\'
          OR f.smart_name LIKE ? ESCAPE '\\'
          OR f.description LIKE ? ESCAPE '\\'
          OR wf.path LIKE ? ESCAPE '\\'
          OR f.extension LIKE ? ESCAPE '\\'
          OR f.author LIKE ? ESCAPE '\\'
          OR f.language LIKE ? ESCAPE '\\'
          OR f.file_group LIKE ? ESCAPE '\\'
          OR wf.file_fingerprint IN (
            SELECT ftr.file_fingerprint
            FROM file_tag_relations ftr
            JOIN tag_path_ancestors tpa ON tpa.path_id = ftr.path_id
            WHERE tpa.ancestor_code IN (
              SELECT tag_code FROM tag_aliases WHERE locale = ? AND lemma LIKE ? ESCAPE '\\'
              UNION
              SELECT code FROM file_tags_private WHERE name LIKE ? ESCAPE '\\'
            )
          )
        )`)
        // 占位符顺序：8 个外层 LIKE → 1 个 locale → 2 个别名/私有标签 LIKE
        for (let i = 0; i < 8; i++) {
          likeParams.push(pattern)
        }
        likeParams.push(safeAliasLocale, pattern, pattern)
      }

      whereClauses.push(`(${ftsClause}${pinyinClause}${patternClauses.join(' OR ')})`)

      // 占位符顺序必须与 SQL 文本同序：fts MATCH → pinyin MATCH → LIKE 模式们
      if (ftsClause) queryParams.push(sanitizedQuery, sanitizedQuery)
      if (pinyinClause) queryParams.push(pinyinMatchExpr)
      queryParams.push(...likeParams)
    }

    if (selectedTags.length > 0) {
      // 与 getDimensionGroups 共用同一排他性穿透子句构造器（单一事实源，保障 AC-4 徽标/列表口径一致）
      if (unionMode === 'union') {
        const clauses: string[] = []
        for (const tag of selectedTags) {
          const clause = this.buildTagFilterSubClause(tag, queryParams, resolvedWsId)
          if (clause) clauses.push(clause)
        }
        if (clauses.length > 0) {
          whereClauses.push(this.buildUnionFingerprintsCondition(clauses))
        }
      } else {
        // intersection
        for (const tag of selectedTags) {
          const clause = this.buildTagFilterSubClause(tag, queryParams, resolvedWsId)
          if (clause) {
            whereClauses.push(`wf.file_fingerprint IN (
              SELECT ftr.file_fingerprint
              FROM file_tag_relations ftr
              WHERE ${clause}
            )`)
          }
        }
      }
    }

    return { whereClauses, queryParams, showMissing }
  },

  resolveTagCodePaths(tag: SelectedTag): string[] {
    const rawPaths = (tag as any).codePaths
    const candidates: unknown[] =
      Array.isArray(rawPaths) && rawPaths.length > 0
        ? rawPaths
        : [(tag as any).codePath ?? (tag as any).code_path ?? '']

    const seen = new Set<string>()
    const paths: string[] = []
    for (const candidate of candidates) {
      if (typeof candidate !== 'string') continue
      const trimmed = candidate.trim()
      if (!trimmed || seen.has(trimmed)) continue
      // 过滤未在 tag_paths 微型字典中物理存在的聚类纯内存合成路径（含 .cluster_ 以及 Stage 1 快照 cluster_id 的 :: 路径），
      // 避免 LIKE 盲查失败返回 1=0 并阻断后续受控 code / pan_cluster_snapshots 展开
      if (trimmed.includes('.cluster_') || trimmed.includes('::')) continue
      seen.add(trimmed)
      paths.push(trimmed)
    }
    return paths
  },

  buildTagFilterSubClause(
    tag: SelectedTag,
    params: any[],
    workspaceId?: number | string
  ): string | null {
    const rawPaths = this.resolveTagCodePaths(tag)
    if (rawPaths.length > 0) {
      // 排他性物化路径穿透（分级阈值，免疫 SQLITE_MAX_VARIABLE_NUMBER 并 100% 命中 idx_ftr_path_fp）：
      // 先在微型字典 tag_paths 收集精确 path_id（<=500 直接安全整数内联 0 变量消耗；>500 降级非相关 IN 子查询）
      const INLINE_PATH_ID_LIMIT = 500
      const collectedPathIds = new Set<number>()
      let exceededInlineLimit = false
      const normPaths = rawPaths.map(p => normalizeCodePath(p)).filter(Boolean)

      if (this.db && typeof this.db.prepare === 'function' && normPaths.length > 0) {
        try {
          const lookupStmt = this.db.prepare(
            `SELECT path_id FROM tag_paths
             WHERE code_path = ? OR code_path LIKE (? || '/%') ESCAPE '\\'
             LIMIT ?`
          )
          for (const normPath of normPaths) {
            const remaining = INLINE_PATH_ID_LIMIT + 1 - collectedPathIds.size
            if (remaining <= 0) {
              exceededInlineLimit = true
              break
            }
            const rows = lookupStmt.all(normPath, escapeLike(normPath), remaining) as Array<{
              path_id: number
            }>
            for (const r of rows) {
              if (Number.isSafeInteger(r.path_id)) {
                collectedPathIds.add(r.path_id)
              }
            }
            if (collectedPathIds.size > INLINE_PATH_ID_LIMIT) {
              exceededInlineLimit = true
              break
            }
          }
        } catch (err) {
          logger.warn(
            LogCategory.VIRTUAL_DIRECTORY,
            '[TagTreeQuery] buildTagFilterSubClause 预查 tag_paths 失败，回退非相关子查询:',
            err
          )
          exceededInlineLimit = true
        }
      } else {
        exceededInlineLimit = true
      }

      let pathClause: string | null = null
      if (exceededInlineLimit) {
        const subClauses = normPaths
          .map(normPath => {
            params.push(normPath, escapeLike(normPath))
            return `(tp.code_path = ? OR tp.code_path LIKE (? || '/%') ESCAPE '\\')`
          })
          .join(' OR ')
        pathClause = subClauses
          ? `ftr.path_id IN (SELECT tp.path_id FROM tag_paths tp WHERE ${subClauses})`
          : null
      } else if (collectedPathIds.size > 0) {
        pathClause = `ftr.path_id IN (${Array.from(collectedPathIds).join(',')})`
      }

      // Slice 3 本体原型吸附/同名簇归并穿透联合召回：
      // 既有本体父节点 P 恒持有物理 rawPaths，若其通过 _panClusterChildrenMap 挂载了
      // 向量吸附成员或归并 L2 子簇，须同步 BFS 展开额外穿透码，确保左侧徽标与右侧文件列表 100% 一致。
      const panClusterMap: Map<string, Set<string>> | undefined = (this as any)
        ._panClusterChildrenMap
      let extraClause: string | null = null
      if (panClusterMap instanceof Map && panClusterMap.size > 0) {
        const extraCodes = new Set<string>()
        const bfsVisited = new Set<string>()
        const bfsQueue: string[] = []
        const startKeys = [tag.code, tag.tagValue].filter((k): k is string => Boolean(k))
        for (const sk of startKeys) {
          if (panClusterMap.has(sk) && !bfsVisited.has(sk)) {
            bfsVisited.add(sk)
            bfsQueue.push(sk)
          }
        }
        while (bfsQueue.length > 0) {
          const cur = bfsQueue.shift()!
          const children = panClusterMap.get(cur)
          if (!children) continue
          for (const childCode of children) {
            if (!childCode || bfsVisited.has(childCode)) continue
            bfsVisited.add(childCode)
            if (panClusterMap.has(childCode)) {
              bfsQueue.push(childCode)
            }
            if (!childCode.includes('.cluster_')) {
              extraCodes.add(childCode)
            }
          }
        }
        if (extraCodes.size > 0) {
          const extraList = Array.from(extraCodes)
          if (extraList.length <= 100) {
            const extraPlaceholders = extraList.map(() => '?').join(',')
            params.push(...extraList)
            extraClause = `ftr.tag_code IN (${extraPlaceholders})`
          } else {
            // 超过 100 项改用 json_each(?)（仅消耗 1 个绑定变量，0 截断、100% 召回任意规模聚簇成员，免疫 SQLite 999 变量上限）
            params.push(JSON.stringify(extraList))
            extraClause = `ftr.tag_code IN (SELECT value FROM json_each(?))`
          }
        }
      }

      if (pathClause && extraClause) {
        return `(${pathClause} OR ${extraClause})`
      }
      if (pathClause) {
        return `(${pathClause})`
      }
      if (extraClause) {
        return `(${extraClause})`
      }
      // 0 命中且无吸附成员：直接短路，避免无意义扫描 file_tag_relations
      return '1 = 0'
    }

    // 过滤虚拟聚类节点误传的 .cluster_ 宿主码，避免 tag_path_ancestors 查无此码导致返回空列表
    const validHostScopeCode =
      tag.hostScopeCode && !tag.hostScopeCode.includes('.cluster_') ? tag.hostScopeCode : undefined

    // Fail-Closed 铁律：跨介质多宿主维度若既无 codePath 又无受控 hostScopeCode，绝对禁止全库泛查！
    // 必须在 params.push 之前拦截并直接返回 '1 = 0'，杜绝 SQL 占位符与绑定参数数量失配 (AGENTS.md §2.9)
    if (!validHostScopeCode) {
      const isMultiHostDim = isMultiHostDimension(
        (tag as { dimensionCode?: string }).dimensionCode || tag.dimensionName,
        tag.dimensionId
      )
      if (isMultiHostDim) {
        logger.warn(
          LogCategory.VIRTUAL_DIRECTORY,
          `[TagTreeQuery] 拦截到无路径无宿主的多宿主维度泛查: ${tag.tagValue}`
        )
        return '1 = 0'
      }
    }

    // 降级分支：物化路径缺失时，回退受控 code 精确匹配（100% 本地 SQLite 闭包 + 本地/内存邻接展开，0 Omni 通讯）
    const codes = this.resolveFilterTagCodes(tag, workspaceId)
    if (codes.length === 0) return null
    let baseTagClause: string
    if (codes.length <= 100) {
      const placeholders = codes.map(() => '?').join(',')
      params.push(...codes)
      baseTagClause = `ftr.tag_code IN (${placeholders})`
    } else {
      // 超过 100 项改用 json_each(?)（仅消耗 1 个绑定变量，0 截断、免疫 SQLite 999 变量上限）
      params.push(JSON.stringify(codes))
      baseTagClause = `ftr.tag_code IN (SELECT value FROM json_each(?))`
    }

    // 当标签携带宿主父级受控作用域（如外部细分维度挂载于文档/电子书）时，
    // 追加宿主共现约束，杜绝跨父类同名同Code叶子跨介质误召回（彻底保障 AC-4 树徽标与列表一致性）
    if (validHostScopeCode) {
      // 闭包表含自身：单条件 ancestor_code = ? 同时覆盖宿主自身与其任意祖先，
      // 经 ftr_host.path_id 命中 idx_ftr_path_fp，彻底消灭 LIKE '%/x/%' 前导通配全表扫。
      params.push(validHostScopeCode)
      return `(${baseTagClause} AND ftr.file_fingerprint IN (
        SELECT ftr_host.file_fingerprint
        FROM file_tag_relations ftr_host
        JOIN tag_path_ancestors tpa_host ON tpa_host.path_id = ftr_host.path_id
        WHERE tpa_host.ancestor_code = ?
      ))`
    }

    return baseTagClause
  },

  buildUnionFingerprintsCondition(clauses: string[]): string {
    const CHUNK_SIZE = 30
    if (clauses.length <= CHUNK_SIZE) {
      return `wf.file_fingerprint IN (
        SELECT ftr.file_fingerprint
        FROM file_tag_relations ftr
        WHERE ${clauses.join(' OR ')}
      )`
    }

    const subSelects: string[] = []
    for (let i = 0; i < clauses.length; i += CHUNK_SIZE) {
      const chunk = clauses.slice(i, i + CHUNK_SIZE)
      subSelects.push(`
        SELECT ftr.file_fingerprint
        FROM file_tag_relations ftr
        WHERE ${chunk.join(' OR ')}
      `)
    }
    return `wf.file_fingerprint IN (
      ${subSelects.join(' UNION ')}
    )`
  },

  async getFilteredFilesPaged(params: FilterFilesParams): Promise<FilteredFilesResponse> {
    const startTime = performance.now()
    let dbQueryTime = 0

    try {
      // 零 Omni 通讯铁律（tag-click-file-list-local-sqlite-perf-spec.md G1）：
      // 标签筛选 100% 直查本地 SQLite（tag_paths / tag_path_ancestors / file_tags_private / 已水合 _panClusterChildrenMap），
      // 严禁在热路径调用 await this.ensureFullChildrenMap() 触发全量 Omni HTTP 请求。

      const {
        sortBy = 'name',
        sortOrder = 'asc',
        page = 1,
        pageSize = 100,
        workspaceDirectoryPath,
        includeMultimodalContent = false
      } = params

      const sortColumn = FILE_FILTER_SORT_MAP[sortBy] || 'wf.name'
      const safeSortOrder = sortOrder.toLowerCase() === 'desc' ? 'DESC' : 'ASC'
      const limit = params.limit !== undefined ? Math.max(0, params.limit) : Math.max(1, pageSize)
      const offset =
        params.offset !== undefined ? Math.max(0, params.offset) : Math.max(0, (page - 1) * limit)

      // 混合检索分支：存在非空搜索词时启用（ADR-0039 Hybrid Search Everything）
      // 先判断搜索词再构建 baseFilter，消除无用的第 1 次含 searchKeyword 的 buildFilterQuery 重复调用
      const searchKeyword = (params.searchKeyword || '').trim()
      if (searchKeyword) {
        return this.hybridSession.runPaged(
          { ...params, limit, offset },
          searchKeyword,
          this.buildFilterQuery({ ...params, searchKeyword: undefined })
        )
      }

      const { whereClauses, queryParams, showMissing } = this.buildFilterQuery(params)

      const whereSql = whereClauses.join(' AND ')
      const needFileContentsJoin = sortBy === 'qualityScore' || includeMultimodalContent
      const fcJoinSql = needFileContentsJoin
        ? 'LEFT JOIN file_contents fc ON f.file_fingerprint = fc.file_fingerprint'
        : ''
      const fcSelectCols = needFileContentsJoin
        ? includeMultimodalContent
          ? 'fc.quality_score, fc.multimodal_content,'
          : 'fc.quality_score, NULL AS multimodal_content,'
        : 'NULL AS quality_score, NULL AS multimodal_content,'

      // Stage 1：极简分页主查询（剥离每页 200 次相关标量子查询，按需裁剪 file_contents 大表 JOIN；
      // 不使用窗口函数以保留 SQLite Top-N 堆排序优化，仅在内存中维持 LIMIT 100 行宽列）
      const selectQuery = `
        SELECT
          wf.id,
          wf.status,
          wf.file_fingerprint,
          wf.path,
          wf.name,
          wf.is_analyzed,
          wf.last_analyzed_at,
          wf.thumbnail_path,
          f.smart_name,
          f.size,
          f.extension,
          f.file_group,
          f.author,
          f.language,
          f.created_at,
          f.modified_at,
          ${fcSelectCols}
          f.description as description
        FROM workspace_files wf
        LEFT JOIN files f ON wf.file_fingerprint = f.file_fingerprint
        ${fcJoinSql}
        WHERE ${whereSql}
        ORDER BY ${sortColumn} ${safeSortOrder}
        LIMIT ? OFFSET ?
      `
      const selectStart = performance.now()
      const files =
        limit > 0 ? (this.db.prepare(selectQuery).all(...queryParams, limit, offset) as any[]) : []
      dbQueryTime += performance.now() - selectStart

      // Stage 2：首页零 COUNT 短路（offset === 0 且返回行数 < limit 时直接省去一次 COUNT 查询）；
      // 否则执行零冗余大表 JOIN 的轻量 countQuery（工作区根路径直击 idx_wf_tree_scope 覆盖索引）
      let total: number
      if (offset === 0 && limit > 0 && files.length < limit) {
        total = files.length
      } else {
        const countQuery = `
          SELECT COUNT(DISTINCT wf.id) as total
          FROM workspace_files wf
          WHERE ${whereSql}
        `
        const countStart = performance.now()
        const countResult = this.db.prepare(countQuery).get(...queryParams) as any
        dbQueryTime += performance.now() - countStart
        total = countResult?.total || 0
      }

      if (files.length === 0) {
        return {
          items: [],
          total,
          performance: {
            dbQueryTime: Math.round(dbQueryTime * 100) / 100,
            totalTime: Math.round((performance.now() - startTime) * 100) / 100
          }
        }
      }

      // Stage 3：单次 IN (...) 批量水合本页 <=100 个文件的 dimension_tags / fused_tags 与 quality_score（消灭 200 次相关子查询，保留列表/网格星级展示且不碰 multimodal_content 大文本）
      const uniqueFps = Array.from(
        new Set(
          files
            .map(f => f.file_fingerprint)
            .filter((fp): fp is string => typeof fp === 'string' && fp.length > 0)
        )
      )
      const dimTagsByFp = new Map<
        string,
        Array<{ code: string; name: string | null; code_path: string }>
      >()
      const fusedTagsByFp = new Map<
        string,
        Array<{ code: string; name: string | null; code_path: string }>
      >()
      const qualityScoreByFp = new Map<string, number>()

      if (uniqueFps.length > 0) {
        const tagStart = performance.now()
        const CHUNK_SIZE = 200
        for (let i = 0; i < uniqueFps.length; i += CHUNK_SIZE) {
          const chunk = uniqueFps.slice(i, i + CHUNK_SIZE)
          const placeholders = chunk.map(() => '?').join(',')
          const tagRows = this.db
            .prepare(
              `SELECT ftr.file_fingerprint, ftr.tag_code, ftr.tag_group, ft.name, tp.code_path
               FROM file_tag_relations ftr
               LEFT JOIN file_tags_private ft ON ft.code = ftr.tag_code
               JOIN tag_paths tp ON tp.path_id = ftr.path_id
               WHERE ftr.file_fingerprint IN (${placeholders})`
            )
            .all(...chunk) as Array<{
            file_fingerprint: string
            tag_code: string
            tag_group: string | null
            name: string | null
            code_path: string
          }>
          for (const tr of tagRows) {
            const entry = {
              code: tr.tag_code,
              name: tr.name,
              code_path: tr.code_path
            }
            let dimArr = dimTagsByFp.get(tr.file_fingerprint)
            if (!dimArr) {
              dimArr = []
              dimTagsByFp.set(tr.file_fingerprint, dimArr)
            }
            dimArr.push(entry)
            if (tr.tag_group === 'fused') {
              let fusedArr = fusedTagsByFp.get(tr.file_fingerprint)
              if (!fusedArr) {
                fusedArr = []
                fusedTagsByFp.set(tr.file_fingerprint, fusedArr)
              }
              fusedArr.push(entry)
            }
          }

          if (!needFileContentsJoin) {
            try {
              const scoreRows = this.db
                .prepare(
                  `SELECT file_fingerprint, quality_score
                   FROM file_contents
                   WHERE file_fingerprint IN (${placeholders}) AND quality_score IS NOT NULL`
                )
                .all(...chunk) as Array<{ file_fingerprint: string; quality_score: number }>
              for (const sr of scoreRows) {
                qualityScoreByFp.set(sr.file_fingerprint, sr.quality_score)
              }
            } catch (scoreErr) {
              logger.warn(
                LogCategory.VIRTUAL_DIRECTORY,
                '[TagTreeQuery] Stage 3 批量查询 quality_score 失败，跳过质量分回填:',
                scoreErr
              )
            }
          }
        }
        dbQueryTime += performance.now() - tagStart
      }

      for (const f of files) {
        const fp = f.file_fingerprint
        f.dimension_tags = fp ? dimTagsByFp.get(fp) || [] : []
        f.fused_tags = fp ? fusedTagsByFp.get(fp) || [] : []
        if (!needFileContentsJoin && fp && qualityScoreByFp.has(fp)) {
          f.quality_score = qualityScoreByFp.get(fp)
        }
      }

      const items = this.mapFilesToItems(files, workspaceDirectoryPath, showMissing)

      return {
        items,
        total,
        performance: {
          dbQueryTime: Math.round(dbQueryTime * 100) / 100,
          totalTime: Math.round((performance.now() - startTime) * 100) / 100
        }
      }
    } catch (err: unknown) {
      logger.error(LogCategory.VIRTUAL_DIRECTORY, '[TagTreeQuery] 分页过滤文件失败:', err)
      return { items: [], total: 0 }
    }
  }
} satisfies ThisType<TagTreeQuery> & TagTreeQueryFilter
