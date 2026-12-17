import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  LogCategory,
  logger,
  normalizeLangCode,
  normalizeFileExtension,
  isTagProvenanceGroup,
  isTagAdmissible,
  getFileCategory,
  resolveRuntimeMaterializedPath,
  ensureTagPath,
  isControlledTagCode,
  upsertFileTagPrivate,
  shouldSkipAIServiceInTest
} from '@firefly/shared'
import type { AnalysisQueueItem } from '@firefly/types'
import { ConfigDbManager } from '../../config/config-db-manager'
import { databaseService } from '../../database/database-service'
import { queueFtsSync } from '../fts-sync-hooks'
import { shouldIgnoreFile } from '../../analysis/analysis-ignore-service'
import type { FileProcessorHost } from './stage-shared'

/**
 * 解析 mock 标签的唯一 code：
 * - 若夹具显式声明了 code，原样透传（保留受控/废弃前缀门控语义）；
 * - 若旧版夹具仅含 name（如中文名），回退为合法全小写 ASCII `user.*` 编码，
 *   避免被 file_tags_private 的 ASCII 预校验拦截。
 */
function resolveMockTagCode(tag: { code?: unknown; name?: unknown }): string {
  if (typeof tag.code === 'string' && tag.code.trim().length > 0) {
    return tag.code.trim()
  }
  const rawName = String(tag.name ?? '').trim()
  if (
    /^[a-z0-9][a-z0-9._-]*$/i.test(rawName) &&
    !rawName.includes('..') &&
    !rawName.endsWith('.')
  ) {
    return `user.${rawName.toLowerCase()}`
  }
  const hash = crypto.createHash('sha256').update(rawName).digest('hex').slice(0, 12)
  return `user.mock_${hash}`
}

/**
 * 双门禁测试模式拦截器判定：
 * 仅当处于测试/E2E 构建环境（NODE_ENV === 'test' 或编译期常量 __FF_E2E__ === true）
 * 且显式配置了非空 TEST_MOCK_JSON_PATH 时才允许激活 mock 回灌路径。
 */
export function isTestMockEnvironment(): boolean {
  return (
    ((!(typeof __IS_PROD__ !== 'undefined' && __IS_PROD__) && process.env.NODE_ENV === 'test') ||
      (typeof __FF_E2E__ !== 'undefined' && __FF_E2E__)) &&
    Boolean(process.env.TEST_MOCK_JSON_PATH?.trim())
  )
}

/**
 * Stage 1 测试模式拦截器：
 * 仅在编译期 DCE 门控通过后调用；检查 TEST_MOCK_JSON_PATH 指向的 Mock JSON 是否存在，
 * 命中时回灌并短路 Stage 1，普通集成测试未命中时标记完成避免队列卡死。
 */
export async function tryInterceptStage1Mock(
  item: AnalysisQueueItem,
  filePath: string,
  currentWorkspaceId: number,
  phase: 'all' | 'cpu' | 'gpu',
  host: Pick<FileProcessorHost, 'applyMockResult' | 'updateItemStatus'>
): Promise<{
  kind: 'terminal'
  cpuOutcome?: { outcome: 'terminal'; terminalKind: 'skipped' }
} | null> {
  if (!isTestMockEnvironment()) return null
  const mockJsonPath = process.env.TEST_MOCK_JSON_PATH!.trim()
  const hasMockJson = await fs.promises
    .access(mockJsonPath)
    .then(() => true)
    .catch(() => false)
  if (!hasMockJson) return null

  const handled = await host.applyMockResult(item.id, filePath, currentWorkspaceId)
  if (handled) {
    logger.debug(LogCategory.ANALYSIS_QUEUE, `[测试模式] 拦截器已处理完成: ${item.name}`)
    return {
      kind: 'terminal',
      cpuOutcome: phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'skipped' } : undefined
    }
  }
  logger.warn(LogCategory.ANALYSIS_QUEUE, `[测试模式] 拦截器未能从模拟库找到结果: ${item.name}`)
  // 普通集成测试模式下未命中 mock 也直接标记为完成，避免因缺少真实 AI 服务导致队列卡死；E2E 测试模式正常走真实 AI
  const isTest = shouldSkipAIServiceInTest()
  if (isTest) {
    logger.debug(
      LogCategory.ANALYSIS_QUEUE,
      `[测试模式] 文件不在 mock 库中，标记为已跳过: ${item.name}`
    )
    host.updateItemStatus(item.id, 'completed', 100)
    return {
      kind: 'terminal',
      cpuOutcome: phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'skipped' } : undefined
    }
  }
  return null
}

export async function applyMockResultImpl(
  mockDataRef: { current: any },
  itemId: number,
  filePath: string,
  workspaceId: number,
  host: Pick<FileProcessorHost, 'getCachedIgnoreRules' | 'updateItemStatus'>
): Promise<boolean> {
  const isAllowedEnv =
    (!(typeof __IS_PROD__ !== 'undefined' && __IS_PROD__) && process.env.NODE_ENV === 'test') ||
    (typeof __FF_E2E__ !== 'undefined' && __FF_E2E__)
  if (!isAllowedEnv) {
    logger.warn(
      LogCategory.ANALYSIS_QUEUE,
      `[file-processor] 非测试/非 E2E 环境，拒绝执行 applyMockResult: ${filePath}`
    )
    return false
  }

  const mockJsonPath = process.env.TEST_MOCK_JSON_PATH?.trim()
  if (!mockDataRef.current && !mockJsonPath) {
    logger.warn(
      LogCategory.ANALYSIS_QUEUE,
      `[file-processor] 未配置 TEST_MOCK_JSON_PATH 且无预置 mockDataRef，拒绝执行 applyMockResult: ${filePath}`
    )
    return false
  }
  const fileName = path.basename(filePath)
  try {
    if (!mockDataRef.current) {
      let rawMock: string
      try {
        rawMock = await fs.promises.readFile(mockJsonPath!, 'utf-8')
      } catch (err: any) {
        if (err?.code === 'ENOENT') return false
        throw err
      }
      mockDataRef.current = JSON.parse(rawMock)
    }

    const mockWorkspaceFile = mockDataRef.current.workspace_files.find(
      (f: any) =>
        f.name &&
        f.name.toLowerCase() === fileName.toLowerCase() &&
        (f.is_analyzed === 1 || f.is_analyzed === true)
    )
    if (!mockWorkspaceFile) return false

    const fingerprint = mockWorkspaceFile.file_fingerprint
    const fileData = mockDataRef.current.files.find((f: any) => f.file_fingerprint === fingerprint)
    if (!fileData) return false

    const db = databaseService.db!
    const directoryId = await databaseService.addDirectory(path.dirname(filePath), workspaceId)

    const now = new Date().toISOString()

    db.prepare(
      `
        INSERT INTO files (file_fingerprint, smart_name, description, size, extension, file_group, author, language, created_at, modified_at, accessed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(file_fingerprint) DO UPDATE SET
          smart_name = CASE
            WHEN COALESCE(files.smart_name_source, '') = 'user' THEN files.smart_name
            ELSE COALESCE(excluded.smart_name, files.smart_name)
          END,
          description = COALESCE(excluded.description, files.description)
      `
    ).run(
      fingerprint,
      fileData.smart_name || fileName,
      fileData.description || '',
      fileData.size || 0,
      normalizeFileExtension(fileData.type || fileData.extension || fileName),
      fileData.category ? JSON.stringify(fileData.category) : null,
      fileData.author || '',
      normalizeLangCode(fileData.language),
      now,
      now,
      now
    )

    db.prepare(
      `
        INSERT INTO file_contents (file_fingerprint, quality_score)
        VALUES (?, ?)
        ON CONFLICT(file_fingerprint) DO UPDATE SET quality_score = COALESCE(excluded.quality_score, quality_score)
      `
    ).run(fingerprint, fileData.quality_score || 5)

    db.prepare(
      `
        INSERT INTO workspace_files (file_fingerprint, workspace_id, directory_id, path, name, is_analyzed, last_analyzed_at, created_at, modified_at, accessed_at, file_size, mtime_ms, is_ignored)
        VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(workspace_id, path) DO UPDATE SET is_analyzed = 1, file_fingerprint = excluded.file_fingerprint, last_analyzed_at = ?, modified_at = ?, file_size = excluded.file_size, mtime_ms = excluded.mtime_ms, is_ignored = excluded.is_ignored
      `
    ).run(
      fingerprint,
      workspaceId,
      directoryId,
      filePath,
      fileName,
      now,
      now,
      now,
      now,
      fileData.size || 0,
      0,
      shouldIgnoreFile(filePath, fileName, host.getCachedIgnoreRules()) ? 1 : 0,
      now,
      now
    )

    const mockTagsList = mockDataRef.current.file_tags_private || mockDataRef.current.file_tags
    if (mockDataRef.current.file_tag_relations && mockTagsList) {
      // 清理该文件的所有旧标签关联，避免多次 mock 累积过期数据
      db.prepare('DELETE FROM file_tag_relations WHERE file_fingerprint = ?').run(fingerprint)

      const relations = mockDataRef.current.file_tag_relations.filter(
        (r: any) => r.file_fingerprint === fingerprint
      )
      for (const rel of relations) {
        const tag = mockTagsList.find(
          (t: any) =>
            (t.code && t.code === rel.tag_code) ||
            (t.id !== undefined && rel.tag_id !== undefined && t.id === rel.tag_id)
        )
        if (tag) {
          const tagCode = resolveMockTagCode(tag)
          const viaParentCode = rel.via_parent_code || ''
          // mock 回灌须显式携带 tag_group，否则落 DEFAULT '' 不进属性面板分组视图；
          // 夹具未声明分组时按分析引擎产出归 'ai'（勿依赖 insertTagToDb 的 'fact' 缺省）
          const mockGroup = isTagProvenanceGroup(rel.tag_group) ? rel.tag_group : 'ai'

          // (PRD-0057 S4 / GH #714) 旁路闸门：mock 回灌准入裁决。
          // 传入维度名黑名单激活 R-G2-07 按名拒绝：AI 误将维度名（如「作者」）作为内容标签时拦截。
          const verdict = isTagAdmissible({
            name: tag.name,
            tagGroup: mockGroup,
            dimensionNames: ConfigDbManager.getInstance().getDimensionNameBlacklist()
          })
          if (verdict.outcome === 'rejected') {
            logger.debug(
              LogCategory.ANALYSIS_QUEUE,
              `[tag-admissibility] ${verdict.rule} 拒绝 mock 标签入库: "${tag.name}" (${verdict.reason})`
            )
            continue
          }

          // 严格遵守 A/B 分离，file_tags_private.parent_codes 保留标签自身的稳定拓扑声明（若夹具已声明），
          // 严禁将单次标注关系的 viaParentCode 反向灌入 file_tags_private.parent_codes；
          // 受控前缀（omw.*/hownet.*/builtin.*）与已废弃前缀（dim.*）严禁写入 file_tags_private。
          if (isControlledTagCode(tagCode) || tagCode.startsWith('dim.')) {
            logger.warn(
              LogCategory.ANALYSIS_QUEUE,
              `[test-mode-interceptor] 跳过受控或废弃前缀写入 file_tags_private: code=${tagCode}, source=mock, skippedReason=forbidden_prefix`
            )
            if (tagCode.startsWith('dim.')) {
              continue
            }
          } else {
            let parsedParentCodes: string[] = []
            if (Array.isArray(tag.parent_codes)) {
              parsedParentCodes = tag.parent_codes
            } else if (typeof tag.parent_codes === 'string' && tag.parent_codes.trim()) {
              try {
                const parsed = JSON.parse(tag.parent_codes)
                if (Array.isArray(parsed)) parsedParentCodes = parsed
              } catch {
                parsedParentCodes = []
              }
            }
            const mockSource: 'expanded' | 'user' =
              tag.source === 'expanded' || tag.source === 'user' ? tag.source : 'user'
            const upsertRes = upsertFileTagPrivate(db, {
              code: tagCode,
              name: tag.name,
              originLocale: 'und',
              parentCodes: parsedParentCodes,
              source: mockSource
            })
            if (!upsertRes.written) {
              logger.warn(
                LogCategory.ANALYSIS_QUEUE,
                `[test-mode-interceptor] 私有标签写入被拦截跳过: code=${tagCode}, source=${mockSource}, skippedReason=${upsertRes.skippedReason}`
              )
              continue
            }
          }

          // 运行时计算并记录整个链路的父级到 code_path 和 name_path
          const relCodePath =
            typeof rel.code_path === 'string' && rel.code_path.trim() ? rel.code_path.trim() : ''
          const relNamePath =
            typeof rel.name_path === 'string' && rel.name_path.trim() ? rel.name_path.trim() : ''

          const fileCat = getFileCategory(filePath)
          const topologyContext = {
            category: fileCat,
            fileCategory: fileCat,
            filePath
          }

          const materialized = resolveRuntimeMaterializedPath({
            db,
            tagCode,
            viaParentCode,
            tagName: tag.name,
            existingCodePath: relCodePath,
            existingNamePath: relNamePath,
            context: topologyContext
          })

          if (!materialized.codePath) {
            logger.warn(
              LogCategory.ANALYSIS_QUEUE,
              `[file-processor] 夹具标签不符合媒体领域门控，已拦截丢弃: tag=${tagCode}, via=${viaParentCode}, file=${filePath}`
            )
            continue
          }

          const finalCodePath = materialized.codePath

          // 模型 B：先经唯一收口 ensureTagPath 取 path_id（带末段一致校验）；非法 code_path 按契约 warn + 记 CONSTRAINT 后跳过
          let pathId: number
          try {
            pathId = ensureTagPath(db, finalCodePath, tagCode)
          } catch (err) {
            logger.warn(
              LogCategory.ANALYSIS_QUEUE,
              `[file-processor][CONSTRAINT] mock 标签非法 code_path，跳过: tag=${tagCode}, codePath=${finalCodePath}, error=${err instanceof Error ? err.message : String(err)}`
            )
            continue
          }
          const nowMs = Date.now()
          db.prepare(
            `INSERT OR IGNORE INTO file_tag_relations (
                 file_fingerprint, tag_code, via_parent_code, path_id, tag_group, confidence, source, sync_status, created_at, updated_at, meta
               ) VALUES (?, ?, ?, ?, ?, 1.0, 'rule', 0, ?, ?, '{}')`
          ).run(fingerprint, tagCode, viaParentCode, pathId, mockGroup, nowMs, nowMs)
        }
      }
    }

    queueFtsSync(fingerprint)

    host.updateItemStatus(itemId, 'completed', 100)
    return true
  } catch (err) {
    logger.debug(
      LogCategory.ANALYSIS_QUEUE,
      `[file-processor] applyMockResult skipped: ${err instanceof Error ? err.message : String(err)}`
    )
    return false
  }
}
