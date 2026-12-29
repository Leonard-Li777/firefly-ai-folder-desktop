import { AnalysisQueueItem } from '@firefly/types'
import { getRootGroupsWithChildren } from '../../../adapters/tag-tree-view-adapter'
import {
  LogCategory,
  logger,
  FileCategory,
  getFileCategory,
  isCategory,
  isDecodableImage,
  sanitizeFilename,
  sanitizeAITagValue,
  isControlledCodeLeak,
  isValidAITag,
  isTagAdmissible,
  isTagProvenanceGroup,
  shouldKeepExistingGroup,
  type TagProvenanceGroup,
  DIMENSION_CODES,
  CANONICAL_NAMES,
  concept,
  isTrustworthyMaterializedCodePath,
  resolveRuntimeMaterializedPath,
  normalizeLangCode,
  normalizeLocaleTag,
  isControlledConcept,
  isControlledTagCode,
  isPrivateTagCode,
  upsertFileTagPrivate,
  validateFileTagPrivateInput,
  CONTROLLED_CONCEPT_DETAILS,
  ensureTagPath,
  getParentDimensionCodeOfTag,
  normalizeFileExtension
} from '@firefly/shared'
import { t } from '@app/languages'
import { preResolveControlledCandidates } from '@pro'

const CONTENT_TAGS_NAME = CANONICAL_NAMES.CONTENT_TAGS
import { DeterministicCodeGenerator, stripXmlWrapperTags } from '@firefly/core-engine'
import { databaseService } from '../../database/database-service'
import { resolveMergedFileGroupInTx } from '../../database/dao/file-dao/file-crud'
import {
  ensureSmartNameExtension,
  resolveUniqueSmartNameWithDb
} from '../../database/dao/file-dao/smart-name-unique'
import { readDisplayLocale } from '../../database/database-service/display-locale-seam'
import { ConfigDbManager } from '../../config/config-db-manager'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import { incrementalAbsorbNewTagsOnWritePath } from '../../filesystem/virtual-directory-service/pan-cluster-persistence'
import { magikaService } from '../../system/magika-service'
import { thumbnailService } from '../../filesystem/thumbnail-service'
import fs from 'node:fs'
import path from 'node:path'
import { compressTextAsync, compressJsonAsync } from '../../../utils/text-compressor'
import { sanitizePureFileExif } from '../../../utils/exif-sanitizer'
// 工单 05 终态 D（缓存命中）：与 file-processor 五终态共用同一 canonical 固化入口
import { solidifyCanonicalForTerminal } from '../canonical-text-service'
import { queueBodyFtsSync, queueFtsSync } from '../fts-sync-hooks'
import { loadIgnoreRules, shouldIgnoreFile } from '../../analysis/analysis-ignore-service'

/**
 * 解析云端缓存回放落库使用的文件扩展名（纯函数，便于单测）。
 * 核心原则：物理路径已有明确扩展名时以其为准，严禁用 Magika 推导值覆盖；
 * 仅当物理文件无后缀时，才采信高置信度（score >= 0.8）的 Magika 推导扩展名。
 */
export function resolveCloudResultExtension(
  filePath: string,
  itemType?: string | null,
  magikaCategory?: { extensions?: string[]; label?: string; score?: number } | string | null
): string {
  const physicalExt = path.extname(filePath || '').toLowerCase()
  const rawType = physicalExt || itemType || ''
  let fileType = normalizeFileExtension(rawType)

  if (!fileType && magikaCategory && typeof magikaCategory !== 'string') {
    const magikaScore = typeof magikaCategory.score === 'number' ? magikaCategory.score : 0
    if (magikaScore >= 0.8) {
      const magikaExt = magikaCategory.extensions?.[0] || magikaCategory.label
      if (magikaExt && magikaExt.trim() !== '' && magikaExt !== 'empty') {
        fileType = normalizeFileExtension(magikaExt)
      }
    }
  }

  return fileType
}

/**
 * 保存云端分析结果到数据库
 */
export async function saveCloudResult(
  item: AnalysisQueueItem,
  fileFingerprint: string,
  data: any,
  isCloudCache: boolean,
  workspaceId: number,
  getModelName: (modelId: string, mode: string) => string
): Promise<void> {
  const db = databaseService.db
  if (!db) throw new Error(t('数据库未初始化'))

  try {
    const filePath = item.path
    const physicalExt = path.extname(filePath).toLowerCase()
    const rawType = physicalExt || item.type || ''
    let fileType = normalizeFileExtension(rawType)
    const stats = await fs.promises.stat(filePath)
    const fileCategory = getFileCategory(filePath)
    const topologyContext = {
      category: fileCategory,
      fileCategory,
      filePath,
      extension: fileType
    }

    // Fix-14：云缓存回放链路不经过 reconcile 闸点，落库前必须先批量回源，
    // 否则 pack 已受控、本地别名镜像缺失的标签会被 insertTagToDb 直接铸成 `_ext.*`。
    if (Array.isArray(data?.tags) && data.tags.length > 0) {
      try {
        await preResolveControlledCandidates(
          data.tags.map((tag: any) => (typeof tag?.name === 'string' ? tag.name : undefined)),
          readDisplayLocale()
        )
      } catch (err) {
        logger.warn(
          LogCategory.FILE_ANALYSIS,
          '[saveCloudResult] 受控候选回源闸口异常，保留既有降级路径:',
          err
        )
      }
    }

    // 仅当物理文件无明确扩展名时，才调用 Magika 并在高置信度（score >= 0.8）下推导补全扩展名，
    // 防止低置信度 Magika 误判（如将纯文本 .txt 误识别为 .zip）污染数据库 files.extension
    if (!fileType) {
      const magikaCategory = await magikaService.identifyFile(filePath)
      fileType = resolveCloudResultExtension(filePath, item.type, magikaCategory)
    }

    let thumbnailRelativePath = null
    const normalizedNoDot = fileType.replace(/^\./, '').toLowerCase()
    if (
      normalizedNoDot &&
      ['jpg', 'jpeg', 'png', 'webp', 'mp4', 'mov', 'avi', 'mkv', 'webm', 'pdf', 'pdfx'].includes(
        normalizedNoDot
      )
    ) {
      try {
        const rootDir = await databaseService.findRootWorkspaceDirectory(filePath)
        const thumbnailResult = await thumbnailService.generateThumbnail({
          fileId: fileFingerprint,
          filePath: filePath,
          smartName: item.name,
          workspaceDirectoryPath: rootDir?.path
        })
        if (thumbnailResult && thumbnailResult.success) {
          thumbnailRelativePath = thumbnailResult.absolutePath || thumbnailResult.relativePath
        }

        // 检查是否是非浏览器原生支持的特殊图片格式，若是则提前转码原尺寸 WebP
        // 注意：仅对可解码图片（排除 dwg/dxf 等 CAD 矢量与 RAW 格式，图像解码器无法读取）
        if (isCategory(filePath, FileCategory.IMAGE) && isDecodableImage(filePath)) {
          const ext = path.extname(filePath).toLowerCase()
          const nativeImageExtensions = [
            '.jpg',
            '.jpeg',
            '.png',
            '.gif',
            '.webp',
            '.svg',
            '.ico',
            '.bmp',
            '.avif'
          ]
          if (!nativeImageExtensions.includes(ext)) {
            await thumbnailService.getOrGenerateOriginalTranscodedImage(
              filePath,
              fileFingerprint,
              item.name || path.basename(filePath),
              rootDir?.path
            )
          }
        }
      } catch (e) {
        logger.debug(
          LogCategory.ANALYSIS_QUEUE,
          '[分析队列] 保存云端结果时生成缩略图或预转码大图失败',
          e
        )
      }
    }

    const isHit = isCloudCache ? 1 : 0
    const lastHitAt = isHit ? new Date().toISOString() : null

    // 智能文件名规范化：保留原始扩展名（防止目录树缺失后缀）并安全剥离纯词干落 raw_smart_name；
    // 重名去重延后至同步事务内执行，彻底消除与 addDirectory/ensureCodesHydrated/compress 之间的 TOCTOU 竞态
    const fallbackFileName = item.name || path.basename(filePath)
    const effectiveExt = normalizeFileExtension(fileType || path.extname(fallbackFileName))
    const normalizedSmartName = ensureSmartNameExtension(
      data.smart_name || data.smartName || fallbackFileName,
      effectiveExt,
      fallbackFileName
    )
    const normalizedExt = path.extname(normalizedSmartName)
    const rawSmartName =
      (normalizedExt
        ? normalizedSmartName.slice(0, -normalizedExt.length)
        : normalizedSmartName
      ).trim() || path.basename(fallbackFileName, path.extname(fallbackFileName))
    let smartName = normalizedSmartName
    const description = data.description || data.summary || null
    const content = data.content || data.textContent || null
    // 云端多模态描述同样可能携带小模型输出的 XML 包装标记（<response><description> 等），落库前统一清洗
    const multimodalContent =
      stripXmlWrapperTags(data.multimodal_content || data.multimodalContent) || null
    const qualityScore = data.quality_score || data.qualityScore || null
    let analysisStats = data.analysis_stats || data.analysisStats || null

    if (analysisStats) {
      try {
        const statsObj =
          typeof analysisStats === 'string' ? JSON.parse(analysisStats) : analysisStats
        if (
          statsObj &&
          statsObj.model?.id &&
          (!statsObj.model.name || statsObj.model.name === statsObj.model.id)
        ) {
          const mode = statsObj.model.provider || 'local'
          statsObj.model.name = getModelName(statsObj.model.id, mode)
          analysisStats = statsObj
        }
      } catch (e) {
        logger.warn(LogCategory.FILE_ANALYSIS, '[云端结果] 解析云端分析统计 JSON 失败:', e)
      }
    }

    const fileData = {
      contentHash: fileFingerprint,
      smartName: smartName,
      // 原始智能文件名（无扩展名）落 files.raw_smart_name 列
      rawSmartName: rawSmartName,
      size: stats.size,
      description: description,
      content: content,
      multimodalContent: multimodalContent,
      lrc: data.lrc || null,
      qualityScore: qualityScore,
      qualityConfidence: data.quality_confidence || data.qualityConfidence || null,
      qualityReasoning: data.quality_reasoning || data.qualityReasoning || null,
      qualityCriteria:
        typeof (data.quality_criteria || data.qualityCriteria) === 'string'
          ? data.quality_criteria || data.qualityCriteria
          : JSON.stringify(data.quality_criteria || data.qualityCriteria || {}),
      groupingReason: data.grouping_reason || data.groupingReason || null,
      groupingConfidence: data.grouping_confidence || data.groupingConfidence || null,
      author: data.author || null,
      language: data.language ? normalizeLangCode(data.language) : null,
      analysisStats:
        typeof analysisStats === 'string' ? analysisStats : JSON.stringify(analysisStats || null),
      metadata:
        typeof data.metadata === 'string' ? data.metadata : JSON.stringify(data.metadata || {}),
      thumbnailPath: thumbnailRelativePath || null,
      isHit: isHit === 1,
      syncStatus: 2
    }

    const dirPath = path.dirname(filePath)
    const directoryId = await databaseService.addDirectory(dirPath, workspaceId)

    // Issue 02 Step 5：云端下行携带的受控码先按当前语言补齐规范名（差集回源，离线不阻断）。
    // 必须置于同步事务之外：Omni 回源是 async IO，禁止在 db.transaction 回调内 await。
    if (Array.isArray(data.tags)) {
      await ConfigDbManager.getInstance().ensureCodesHydrated(
        db,
        data.tags.map((tag: any) => (typeof tag?.code === 'string' ? tag.code : undefined)),
        databaseService.getCurrentLanguage()
      )
    }

    // 纯净化守卫：file_contents.exif 严禁写入任何 AI / Omni 分析产物与向量，仅保留 exiftool / 文件原生元数据
    const sanitizedMetadata = sanitizePureFileExif(fileData.metadata)
    const [compressedContent, compressedMultimodal, compressedOcr, compressedLrc, compressedExif] =
      await Promise.all([
        compressTextAsync(content),
        compressTextAsync(multimodalContent),
        compressTextAsync(data.ocr || null),
        compressTextAsync(data.lrc || null),
        compressJsonAsync(sanitizedMetadata)
      ])

    // 本次回灌是否造成文件标签集合增删（供事务末尾置 files.pinyin_state=0 脏标记）
    let tagsChanged = false
    const runTransaction = db.transaction(() => {
      const existingFile = db
        .prepare(`SELECT smart_name, smart_name_source FROM files WHERE file_fingerprint = ?`)
        .get(fileFingerprint) as
        | { smart_name?: string | null; smart_name_source?: string | null }
        | undefined
      if (existingFile?.smart_name_source === 'user' && existingFile.smart_name?.trim()) {
        smartName = existingFile.smart_name
      } else {
        smartName = resolveUniqueSmartNameWithDb(
          db,
          normalizedSmartName,
          fileFingerprint,
          workspaceId
        )
      }
      fileData.smartName = smartName
      // @pitfall: 覆写 file_group 必须经 resolveMergedFileGroupInTx 合并保留 user_ignored_extensions，且保留 user 更名后的 extension | 详见 docs/specs/extension-reconciliation-omni-magika-ssot-spec.md §2.3
      const mergedFileGroup = resolveMergedFileGroupInTx(
        db,
        fileFingerprint,
        data.file_group || null
      )
      db.prepare(
        `
        INSERT INTO files (
          file_fingerprint, smart_name, raw_smart_name, smart_name_source, description, size, extension, file_group,
          author, language, is_hit, last_hit_at, sync_status,
          created_at, modified_at, accessed_at
        ) VALUES (?, ?, ?, 'ai', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(file_fingerprint) DO UPDATE SET
          smart_name = CASE
            WHEN COALESCE(files.smart_name_source, '') = 'user' THEN files.smart_name
            ELSE excluded.smart_name
          END,
          raw_smart_name = CASE
            WHEN COALESCE(files.smart_name_source, '') = 'user' THEN files.raw_smart_name
            ELSE COALESCE(excluded.raw_smart_name, files.raw_smart_name)
          END,
          smart_name_source = CASE
            WHEN COALESCE(files.smart_name_source, '') = 'user' THEN files.smart_name_source
            ELSE 'ai'
          END,
          description = excluded.description,
          extension = CASE
            WHEN COALESCE(files.smart_name_source, '') = 'user' THEN files.extension
            ELSE excluded.extension
          END,
          file_group = COALESCE(NULLIF(excluded.file_group, ''), files.file_group),
          author = excluded.author,
          language = excluded.language,
          is_hit = excluded.is_hit,
          last_hit_at = excluded.last_hit_at,
          sync_status = excluded.sync_status,
          modified_at = excluded.modified_at
      `
      ).run(
        fileFingerprint,
        smartName,
        rawSmartName,
        description,
        stats.size,
        normalizeFileExtension(fileType),
        mergedFileGroup,
        data.author || null,
        data.language ? normalizeLangCode(data.language) : null,
        isHit,
        lastHitAt,
        fileData.syncStatus,
        new Date(stats.birthtime).toISOString(),
        new Date(stats.mtime).toISOString(),
        new Date(stats.atime).toISOString()
      )

      db.prepare(
        `
        INSERT INTO file_contents (
          file_fingerprint, content, multimodal_content, ocr, lrc, exif, analysis_stats,
          quality_score, quality_confidence, quality_reasoning, quality_criteria,
          grouping_reason, grouping_confidence
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(file_fingerprint) DO UPDATE SET
          content = excluded.content,
          multimodal_content = excluded.multimodal_content,
          ocr = excluded.ocr,
          lrc = excluded.lrc,
          exif = excluded.exif,
          quality_score = excluded.quality_score,
          quality_confidence = excluded.quality_confidence,
          quality_reasoning = excluded.quality_reasoning,
          quality_criteria = excluded.quality_criteria,
          grouping_reason = excluded.grouping_reason,
          grouping_confidence = excluded.grouping_confidence
      `
      ).run(
        fileFingerprint,
        compressedContent,
        compressedMultimodal,
        compressedOcr,
        compressedLrc,
        compressedExif,
        fileData.analysisStats,
        qualityScore,
        fileData.qualityConfidence,
        fileData.qualityReasoning,
        fileData.qualityCriteria,
        fileData.groupingReason,
        fileData.groupingConfidence
      )

      db.prepare(
        `
        INSERT INTO workspace_files (
          file_fingerprint, workspace_id, directory_id,
          path, name, is_analyzed, last_analyzed_at,
          created_at, modified_at, accessed_at,
          file_size, mtime_ms, is_ignored
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(workspace_id, path) DO UPDATE SET
          file_fingerprint = excluded.file_fingerprint,
          is_analyzed = 1,
          last_analyzed_at = ?,
          file_size = CASE WHEN excluded.file_size = 0 THEN workspace_files.file_size ELSE excluded.file_size END,
          mtime_ms = CASE WHEN excluded.mtime_ms = 0 THEN workspace_files.mtime_ms ELSE excluded.mtime_ms END
      `
      ).run(
        fileFingerprint,
        workspaceId,
        directoryId,
        filePath,
        path.basename(filePath),
        1,
        new Date().toISOString(),
        new Date(stats.birthtime).toISOString(),
        new Date(stats.mtime).toISOString(),
        new Date(stats.atime).toISOString(),
        stats?.size ?? 0,
        Math.trunc(stats?.mtimeMs ?? Date.now()),
        shouldIgnoreFile(filePath, path.basename(filePath), loadIgnoreRules()) ? 1 : 0,
        new Date().toISOString()
      )

      if (data.tags && Array.isArray(data.tags)) {
        // 创世 Baseline V1：维度与预设标签统一由 file_tags 标签树推导，不再查询 file_dimensions。
        // 视图分组统一收口 TagTreeViewAdapter：根=parent_codes 为空，子节点多父全挂（禁首父推导）。
        const allDimRows = getRootGroupsWithChildren(db).map(r => ({
          id: r.code,
          code: r.code,
          name: r.name,
          tags: JSON.stringify(r.children.map(c => c.name)),
          metadata: r.meta
        }))
        const officialDimNames = new Set(allDimRows.map(d => d.name))
        // 注：name_path 兜底组装已收口 resolveRuntimeMaterializedPath（受控概念指南 §1.4 根对齐仲裁），
        // 不再需要「维度 code → 展示名」映射表
        // 内容标签维度作为兜底路由目标（受控域契约）。
        // GH #717：兜底值必须是受控 builtin.* code —— dim.content 已废除（spec §6.9.6），
        // 失配时落 DIMENSION_CODES.CONTENT_TAGS（builtin.content_tags），与动态命中值同码域。
        let contentDimCode: string = DIMENSION_CODES.CONTENT_TAGS
        for (const row of allDimRows) {
          if (row.code === DIMENSION_CODES.CONTENT_TAGS || row.name === CONTENT_TAGS_NAME) {
            contentDimCode = row.code
            break
          }
        }
        const CONTENT_DIM_CODE = contentDimCode

        for (const tag of data.tags) {
          let tagName = typeof tag?.name === 'string' ? tag.name : ''
          const tagCode = typeof tag?.code === 'string' ? tag.code.trim() : ''

          // 若 name 为空但有 code，通过受控概念字典 / 本地语言分表反查母语展示名
          if (!tagName && tagCode) {
            const displayMap = databaseService.resolveTagDisplayNames([tagCode])
            tagName = displayMap[tagCode] || ''
            // 若仍无法反查出有意义的名称：仅允许对 builtin.<slug> 或三段式 _ext.<slug>.<hash> 提取人类可读 slug；
            // 严禁对 _ext.{hash8} / omw.* / hownet.* 取末段（末段为哈希或词性后缀），无可读名时跳过防污染。
            if (!tagName || tagName === tagCode) {
              if (tagCode.startsWith('_ext.')) {
                const parts = tagCode.split('.')
                const slug = parts.length >= 3 ? parts[1] : ''
                const isPureHex = slug.length >= 8 && /^[0-9a-f]+$/i.test(slug)
                tagName = slug && !isPureHex ? slug.replace(/_/g, ' ') : ''
              } else if (tagCode.startsWith('omw.') || tagCode.startsWith('hownet.')) {
                tagName = ''
              } else {
                const parts = tagCode.split('.')
                tagName = parts[parts.length - 1] || ''
              }
            }
          }

          if (!tagName) continue

          // 清洗顺序不能错：必须先拦截内部受控代码泄露（防去点整容绕过），再清洗（去引号等非法字符），最后校验维度名
          if (tagName && isControlledCodeLeak(tagName)) continue
          const cleanName = sanitizeAITagValue(tagName).trim()
          if (!cleanName || !isValidAITag(cleanName, officialDimNames)) continue

          // ADR-0045 票据 04：回灌须保留标签**原始**来源分组。读 RPC rpc_get_file_by_id 已返回
          // tag_group（与上行 payload、云端列、写入 RPC 同批落地）。
          // 缺失或非法一律落 ''（暂不分组，面板不展示该行），**绝不兜底为 'fact'**——
          // 兜底会把 AI / 融合标签错标成物理事实。
          const cloudGroup: TagProvenanceGroup | '' = isTagProvenanceGroup(tag.tag_group)
            ? tag.tag_group
            : ''

          try {
            // PRD-0060 v2.3 / 票 02 终稿口径：维度归属槽只认经由父 `via_parent_code`
            // （rpc_get_file_by_id 已返回该列，见 023_file_sync_rpc.sql:33-49）。
            // 为空即真根/无父，回退内容标签维度（builtin.content_tags）。
            // 严禁再读已废除的 `dimension_id`，也严禁退读 `parent_codes[0]` 二次猜测。
            const viaParent =
              typeof tag.via_parent_code === 'string' ? tag.via_parent_code.trim() : ''
            let localDimCode = viaParent
            // 若经由父为空或被填成内容标签，但该词本身是受控标签：优先反查受控父维度自愈回正
            if (!localDimCode || localDimCode === CONTENT_DIM_CODE) {
              const autoParent = isControlledConcept(cleanName)
                ? CONTROLLED_CONCEPT_DETAILS[cleanName]?.parentName
                  ? concept(CONTROLLED_CONCEPT_DETAILS[cleanName].parentName as any)
                  : undefined
                : tagCode
                  ? getParentDimensionCodeOfTag(tagCode)
                  : undefined
              localDimCode = autoParent || localDimCode || CONTENT_DIM_CODE
            }

            const isControlled = Boolean(tagCode && isControlledTagCode(tagCode))

            if (isControlled) {
              // PRD-0060 B-3b / D9 / AC-12：受控标签直写 file_tag_relations，
              // 严禁调用 insertTagToDb 派生 _ext.*，严禁插入 file_tags_private，避免身份篡改与反向污染
              // 受控概念指南 §1.4 写侧根对齐仲裁：载荷伪 content_tags 包装链 / 半截短路径一律丢弃，
              // 整体回退 resolveRuntimeMaterializedPath 按受控拓扑重新补全根链（杜绝 /content_tags/摄影照片细分/... 入库）。
              // 三元组（code_path/name_path/depth）必须同源，任一缺失即整体重物化，避免链段错位。
              const materialized = resolveRuntimeMaterializedPath({
                db,
                tagCode,
                viaParentCode: localDimCode || viaParent,
                tagName: cleanName,
                existingCodePath: typeof tag.code_path === 'string' ? tag.code_path : undefined,
                existingNamePath: typeof tag.name_path === 'string' ? tag.name_path : undefined,
                context: topologyContext
              })

              if (!materialized.codePath) {
                logger.warn(
                  LogCategory.FILE_ANALYSIS,
                  `[saveCloudResult] 受控标签不符合媒体领域门控，已拦截丢弃: tag=${tagCode}, via=${localDimCode || viaParent}, file=${filePath}`
                )
                continue
              }

              const codePath = materialized.codePath
              const confidence = typeof tag.confidence === 'number' ? tag.confidence : 1.0

              // 模型 B：先经唯一收口 ensureTagPath 取 path_id（带末段一致校验）；非法 code_path 按契约 warn + 记 CONSTRAINT 后跳过
              let pathId: number
              try {
                pathId = ensureTagPath(db, codePath, tagCode)
              } catch (err) {
                logger.warn(
                  LogCategory.FILE_ANALYSIS,
                  `[saveCloudResult][CONSTRAINT] 受控标签非法 code_path，跳过: tag=${tagCode}, codePath=${codePath}, error=${err instanceof Error ? err.message : String(err)}`
                )
                continue
              }
              const now = Date.now()
              const insertRes = db
                .prepare(
                  `INSERT OR IGNORE INTO file_tag_relations (
                   file_fingerprint, tag_code, via_parent_code, path_id, tag_group, confidence, source, sync_status, created_at, updated_at, meta
                 ) VALUES (?, ?, ?, ?, ?, ?, 'rule', 2, ?, ?, ?)`
                )
                .run(
                  fileFingerprint,
                  tagCode,
                  localDimCode,
                  pathId,
                  cloudGroup,
                  confidence,
                  now,
                  now,
                  JSON.stringify({ syncStatus: 2 })
                )
              if (insertRes?.changes > 0) tagsChanged = true
            } else {
              // 私有标签：统一经 upsertFileTagPrivate 写入 file_tags_private（initialSyncStatus = 1 防无效回推）
              const admissibilityVerdict = isTagAdmissible({
                name: cleanName,
                tagGroup: cloudGroup
              })
              if (admissibilityVerdict.outcome === 'rejected') {
                logger.debug(
                  LogCategory.FILE_ANALYSIS,
                  `[saveCloudResult] 准入闸拒绝私有标签入库: "${cleanName}" (${admissibilityVerdict.reason})`
                )
                continue
              }

              const originLocale = normalizeLocaleTag(tag.locale)
              const rawSource = tag.source
              const normalizedSource: 'expanded' | 'user' =
                rawSource === 'expanded' || rawSource === 'user' ? rawSource : 'user'
              if (rawSource !== undefined && rawSource !== null && rawSource !== normalizedSource) {
                logger.warn(
                  LogCategory.FILE_ANALYSIS,
                  `[saveCloudResult] 云端下行私有标签非法 source 已归一为 'user': code=${tagCode}, source=${String(rawSource)}`
                )
              }

              // 直接复用云端下发的合法私有主键（不重新铸码，确保含 ja-JP 在内的全部语种 'und' → 具体语种单调升级命中同一主键行）
              const isSafePrivateCode =
                Boolean(tagCode) &&
                isPrivateTagCode(tagCode) &&
                validateFileTagPrivateInput({
                  code: tagCode,
                  name: cleanName,
                  source: normalizedSource
                }).ok

              let finalTagCode = isSafePrivateCode ? tagCode : ''
              if (!finalTagCode) {
                const existingPrivate = db
                  .prepare(
                    'SELECT code FROM file_tags_private WHERE name = ? COLLATE NOCASE AND name = ? LIMIT 1'
                  )
                  .get(cleanName, cleanName) as { code: string } | undefined
                if (existingPrivate?.code) {
                  finalTagCode = existingPrivate.code
                }
              }
              if (!finalTagCode) {
                finalTagCode = DeterministicCodeGenerator.generateUnique(cleanName, originLocale, {
                  lookupExistingName: DeterministicCodeGenerator.createDbLookup(db)
                })
              }

              const materialized = resolveRuntimeMaterializedPath({
                db,
                tagCode: finalTagCode,
                viaParentCode: localDimCode || viaParent,
                tagName: cleanName,
                existingCodePath: typeof tag.code_path === 'string' ? tag.code_path : undefined,
                existingNamePath: typeof tag.name_path === 'string' ? tag.name_path : undefined,
                context: topologyContext
              })

              if (!materialized.codePath) {
                logger.warn(
                  LogCategory.FILE_ANALYSIS,
                  `[saveCloudResult] 私有标签不符合媒体领域门控，已拦截丢弃: tag=${finalTagCode}, via=${localDimCode || viaParent}, file=${filePath}`
                )
                continue
              }

              const upsertRes = upsertFileTagPrivate(db, {
                code: finalTagCode,
                name: cleanName,
                originLocale,
                initialSyncStatus: 1,
                parentCodes: [localDimCode || concept('内容标签')],
                source: normalizedSource,
                fileGroups: '[]',
                meta: {
                  isLeaf: true,
                  isSystem: false,
                  isMultiSelect: true,
                  syncStatus: 1
                }
              })
              if (!upsertRes.written) {
                logger.warn(
                  LogCategory.FILE_ANALYSIS,
                  `[saveCloudResult] 私有标签写入被拦截跳过（不推进 sync_status）: code=${finalTagCode}, source=${normalizedSource}, skippedReason=${upsertRes.skippedReason}`
                )
                continue
              }

              // ADR-0045 组优先守卫：保留既有更高优先级分组，防止低位阶云端缓存覆盖本地 fact/fused
              const existingRel = db
                .prepare(
                  'SELECT tag_group FROM file_tag_relations WHERE file_fingerprint = ? AND tag_code = ? AND via_parent_code = ?'
                )
                .get(fileFingerprint, finalTagCode, localDimCode) as
                | { tag_group?: string }
                | undefined
              if (existingRel && shouldKeepExistingGroup(existingRel.tag_group, cloudGroup)) {
                continue
              }

              const codePath = materialized.codePath
              const confidence = typeof tag.confidence === 'number' ? tag.confidence : 1.0

              // 模型 B：先经唯一收口 ensureTagPath 取 path_id（带末段一致校验）；非法 code_path 按契约 warn + 记 CONSTRAINT 后跳过
              let pathId: number
              try {
                pathId = ensureTagPath(db, codePath, finalTagCode)
              } catch (err) {
                logger.warn(
                  LogCategory.FILE_ANALYSIS,
                  `[saveCloudResult][CONSTRAINT] 私有标签非法 code_path，跳过: tag=${finalTagCode}, codePath=${codePath}, error=${err instanceof Error ? err.message : String(err)}`
                )
                continue
              }
              const now = Date.now()
              const insertRes = db
                .prepare(
                  `INSERT OR REPLACE INTO file_tag_relations (
                   file_fingerprint, tag_code, via_parent_code, path_id, tag_group, confidence, source, sync_status, created_at, updated_at, meta
                 ) VALUES (?, ?, ?, ?, ?, ?, 'rule', 2, ?, ?, ?)`
                )
                .run(
                  fileFingerprint,
                  finalTagCode,
                  localDimCode,
                  pathId,
                  cloudGroup,
                  confidence,
                  now,
                  now,
                  JSON.stringify({ syncStatus: 2 })
                )
              if (insertRes?.changes > 0) tagsChanged = true
            }
          } catch (tagError) {
            logger.warn(LogCategory.FILE_ANALYSIS, '[云端结果] 写入文件标签关系失败:', tagError)
          }
        }
      }

      // 标签集合有增删变更时置脏，供后台拼音回填刷新 files_pinyin_fts.tags_py（Spec §2.4.2 R2-7 & §3.1.B L304）
      if (tagsChanged) {
        db.prepare('UPDATE files SET pinyin_state = 0 WHERE file_fingerprint = ?').run(
          fileFingerprint
        )
      }
    })

    runTransaction.immediate()
    const dbEpoch =
      typeof (databaseService as any).getDbEpoch === 'function'
        ? (databaseService as any).getDbEpoch()
        : 0
    queueBodyFtsSync(fileFingerprint, dbEpoch)
    queueFtsSync(fileFingerprint)
    // Phase 3 写路径增量维护：新落库的内容标签按 O(K) 质心相似度尝试吸附入既有持久化快照簇（零阻塞）
    if (tagsChanged && Array.isArray(data?.tags) && data.tags.length > 0 && workspaceId != null) {
      try {
        const newTagKeys = data.tags
          .map((t: any) => String(t?.code || t?.name || '').trim())
          .filter(Boolean)
        if (newTagKeys.length > 0) {
          const cfg = ConfigOrchestrator.getInstance()
          const rawProf = cfg.getValue<string>('AI_EMBEDDING_PROFILE') || 'classic_light'
          const isGemma = rawProf.includes('gemma')
          const profile = isGemma ? 'gemma_unified' : 'classic_light'
          const dim = isGemma ? cfg.getValue<number>('EMBEDDING_MRL_DIMENSION') || 512 : 384
          incrementalAbsorbNewTagsOnWritePath(
            db,
            String(workspaceId),
            concept('内容标签'),
            'general',
            newTagKeys,
            profile,
            dim
          )
        }
      } catch (absorbErr) {
        logger.warn(
          LogCategory.FILE_ANALYSIS,
          '[saveCloudResult] 写路径泛维度增量吸附异常（已忽略不阻断分析）:',
          absorbErr
        )
      }
    }
    // 工单 05 终态 D（缓存命中）：本地缓存与云端缓存共用本入口，标签落库 + FTS 同步后
    // 固化 canonical 语义文本/向量；canonical 失败不阻断 completed。
    await solidifyCanonicalForTerminal('cache_hit', fileFingerprint)
  } catch (error) {
    logger.error(LogCategory.ANALYSIS_QUEUE, '[AI分析] 保存云端结果失败:', error)
    throw error
  }
}
