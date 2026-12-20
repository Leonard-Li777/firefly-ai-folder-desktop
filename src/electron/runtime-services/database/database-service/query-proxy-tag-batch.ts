import * as path from 'path'
import type Database from 'better-sqlite3'
import type { BatchTagOperation, BatchTagResult } from '@firefly/types'
import {
  LogCategory,
  logger,
  getCanonicalConceptName,
  isTagAdmissible,
  resolveRuntimeMaterializedPath,
  ensureTagPath,
  CONTROLLED_CONCEPTS,
  concept,
  isControlledConcept,
  isControlledDimensionApplicableInDomain,
  getParentDimensionCodeOfTag,
  CONTROLLED_CONCEPT_DETAILS,
  classifyDimensionMutexScope,
  resolveMediaDomain,
  resolveEffectiveFileCategory,
  normalizePhysicalExtension,
  hasDomainContext,
  extensionFromFileName,
  getFileCategory,
  CONTROLLED_CODE_TO_CANONICAL_NAME,
  normalizeLocaleTag,
  upsertFileTagPrivate,
  type TagProvenanceGroup
} from '@firefly/shared'
import {
  DeterministicCodeGenerator,
  preResolveControlledCandidates,
  isUnresolvedControlledLemma
} from '@firefly/core-engine'
import { omniClient } from '../../../services/omni-client'
import { ConfigDbManager } from '../../config/config-db-manager'
import type { DatabaseQueryProxyHost } from './query-proxy-host'

/**
 * 全局直接删除指定维度标签（同时兼容模型 B 受控标签 `omw.*`/`hownet.*`/`builtin.*` 与私有标签 `file_tags_private`）。
 *
 * 精确分支优先：
 * - 若传入 `options.codePath` / `options.codePaths`，仅删除对应物化路径及其子树下的 `file_tag_relations`
 *   （防删除 `文档 > 小说 > 题材 > 美食` 时误杀其他分支同名标签），并回收孤儿 `tag_paths` 与无引用的私有标签；
 * - 否则按 `options.code` / `file_tags_private` / 受控概念字典 / `tag_aliases` 反查目标 `tag_code` 删除关联。
 *
 * 严禁 0 命中时伪造 `true`：仅当实际删除了至少 1 条关联或私有标签记录时才返回 `true`。
 */
export async function deleteTagGlobally(
  host: DatabaseQueryProxyHost,
  dimensionId: number | string,
  tagName: string,
  options?: {
    code?: string
    codePath?: string
    codePaths?: string[]
    viaParentCode?: string
  }
): Promise<boolean> {
  const db = host.db
  if (!db) return false
  try {
    const dimCode = host.resolveDimensionCode(dimensionId) || String(dimensionId)
    const normalizeCodePath = (raw?: string): string => {
      if (!raw) return ''
      const segs = raw.trim().replace(/\\/g, '/').split('/').filter(Boolean)
      return segs.length > 0 ? `/${segs.join('/')}` : ''
    }
    const escapeLike = (s: string) => s.replace(/\|/g, '||').replace(/%/g, '|%').replace(/_/g, '|_')

    const targetCodePaths = Array.from(
      new Set(
        [
          ...(Array.isArray(options?.codePaths) ? options.codePaths : []),
          ...(options?.codePath ? [options.codePath] : [])
        ]
          .map(normalizeCodePath)
          .filter(Boolean)
      )
    )

    let deletedRelations = 0
    let deletedPrivateTags = 0
    const dirtyFingerprints = new Set<string>()

    db.transaction(() => {
      const candidatePrivateCodesToPrune = new Set<string>()

      // 1. 优先按精准物化路径（模型 B `tag_paths.code_path`）删除该节点及其子树关联
      if (targetCodePaths.length > 0) {
        const matchedPathIds = new Set<number>()
        const findPathsStmt = db.prepare(
          `SELECT path_id, leaf_code FROM tag_paths WHERE code_path = ? OR code_path LIKE ? ESCAPE '|'`
        )
        for (const cp of targetCodePaths) {
          const prefixPattern = `${escapeLike(cp)}/%`
          const rows = findPathsStmt.all(cp, prefixPattern) as Array<{
            path_id: number
            leaf_code: string
          }>
          for (const r of rows) {
            matchedPathIds.add(r.path_id)
            if (r.leaf_code) candidatePrivateCodesToPrune.add(r.leaf_code)
          }
        }

        if (matchedPathIds.size > 0) {
          const pathIdList = Array.from(matchedPathIds)
          const placeholders = pathIdList.map(() => '?').join(',')

          const affectedFps = db
            .prepare(
              `SELECT DISTINCT file_fingerprint FROM file_tag_relations WHERE path_id IN (${placeholders})`
            )
            .all(...pathIdList) as Array<{ file_fingerprint: string }>
          for (const row of affectedFps) {
            if (row.file_fingerprint) dirtyFingerprints.add(row.file_fingerprint)
          }

          const delRelRes = db
            .prepare(`DELETE FROM file_tag_relations WHERE path_id IN (${placeholders})`)
            .run(...pathIdList)
          deletedRelations += delRelRes.changes

          // 回收已无任何文件关联引用的孤儿 tag_paths（tag_path_ancestors 自动 ON DELETE CASCADE）
          db.prepare(
            `DELETE FROM tag_paths
               WHERE path_id IN (${placeholders})
                 AND NOT EXISTS (
                   SELECT 1 FROM file_tag_relations ftr WHERE ftr.path_id = tag_paths.path_id
                 )`
          ).run(...pathIdList)
        }
      }

      // 2. 若未传 codePath，或 codePath 未匹配到任何 path_id，回退按 tag_code 删除
      if (targetCodePaths.length === 0 || deletedRelations === 0) {
        const targetCodes = new Set<string>()
        if (options?.code && options.code.trim()) {
          targetCodes.add(options.code.trim())
        }

        // 2.1 查询私有标签表（先按维度收敛，无命中再按名称兜底）
        // Ticket 03：将 OR json_extract 拆分为 UNION，左支以主键范围扫描 (code >= 'dim.' AND code < 'dim/') 命中 PRIMARY KEY 索引；
        // file_tags_private.code 有 CHECK 强制小写约束，此处显式小写归一化 dimCode 以与 BINARY 范围扫描保持严格一致；
        // 保留 LOWER(TRIM(name)) = LOWER(TRIM(?)) 确保 Unicode / 空白裁剪等价语义不受损。
        const normalizedDimCode = dimCode.toLowerCase()
        const privateScoped = db
          .prepare(
            `SELECT code FROM file_tags_private
               WHERE code >= ? AND code < ?
                 AND LOWER(TRIM(name)) = LOWER(TRIM(?))
             UNION
             SELECT code FROM file_tags_private
               WHERE json_extract(parent_codes, '$[0]') = ?
                 AND LOWER(TRIM(name)) = LOWER(TRIM(?))`
          )
          .all(
            `${normalizedDimCode}.`,
            `${normalizedDimCode}/`,
            tagName,
            dimCode,
            tagName
          ) as Array<{ code: string }>
        for (const row of privateScoped) targetCodes.add(row.code)

        if (targetCodes.size === 0 && tagName?.trim()) {
          const privateByName = db
            .prepare(`SELECT code FROM file_tags_private WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))`)
            .all(tagName) as Array<{ code: string }>
          for (const row of privateByName) targetCodes.add(row.code)
        }

        // 2.2 受控标签（omw.* / hownet.* / builtin.*）不在 file_tags_private 中，按受控字典与 tag_aliases 反查
        if (targetCodes.size === 0 && tagName?.trim()) {
          const trimmedName = tagName.trim()
          if (isControlledConcept(trimmedName)) {
            const c = concept(trimmedName as any)
            if (c) targetCodes.add(c)
          }
          try {
            const aliasRows = db
              .prepare(
                `SELECT DISTINCT tag_code FROM tag_aliases WHERE LOWER(TRIM(lemma)) = LOWER(TRIM(?))`
              )
              .all(trimmedName) as Array<{ tag_code: string }>
            for (const row of aliasRows) {
              if (row.tag_code) targetCodes.add(row.tag_code)
            }
          } catch {}
        }

        for (const code of targetCodes) {
          candidatePrivateCodesToPrune.add(code)
          const hasViaParent = Boolean(options?.viaParentCode && options.viaParentCode.trim())
          const affectedFps = hasViaParent
            ? (db
                .prepare(
                  `SELECT DISTINCT file_fingerprint FROM file_tag_relations WHERE tag_code = ? AND via_parent_code = ?`
                )
                .all(code, options!.viaParentCode!.trim()) as Array<{ file_fingerprint: string }>)
            : (db
                .prepare(
                  `SELECT DISTINCT file_fingerprint FROM file_tag_relations WHERE tag_code = ?`
                )
                .all(code) as Array<{ file_fingerprint: string }>)
          for (const row of affectedFps) {
            if (row.file_fingerprint) dirtyFingerprints.add(row.file_fingerprint)
          }

          const delRelRes = hasViaParent
            ? db
                .prepare(
                  `DELETE FROM file_tag_relations WHERE tag_code = ? AND via_parent_code = ?`
                )
                .run(code, options!.viaParentCode!.trim())
            : db.prepare(`DELETE FROM file_tag_relations WHERE tag_code = ?`).run(code)
          deletedRelations += delRelRes.changes
        }
      }

      // 3. 清理已无任何文件关联引用的私有标签记录（受控标签不在 file_tags_private 中，此句安全无副作用）
      for (const code of candidatePrivateCodesToPrune) {
        const stillReferenced = db
          .prepare(`SELECT 1 FROM file_tag_relations WHERE tag_code = ? LIMIT 1`)
          .get(code)
        if (!stillReferenced) {
          const delPrivRes = db.prepare(`DELETE FROM file_tags_private WHERE code = ?`).run(code)
          deletedPrivateTags += delPrivRes.changes
        }
      }

      // 4. 标记受影响文件拼音/检索脏位
      if (dirtyFingerprints.size > 0) {
        const fpList = Array.from(dirtyFingerprints)
        const updatePinyinStmt = db.prepare(
          `UPDATE files SET pinyin_state = 0 WHERE file_fingerprint = ?`
        )
        for (const fp of fpList) {
          try {
            updatePinyinStmt.run(fp)
          } catch {}
        }
      }
    })()

    host.clearDimensionsCache()
    omniClient.clearTaxonomyTreeCache()

    const actuallyDeleted = deletedRelations > 0 || deletedPrivateTags > 0
    logger.info(
      LogCategory.DATABASE_SERVICE,
      `全局删除标签完成: dimId=${dimensionId}, tagName=${tagName}, code=${options?.code || ''}, codePaths=${targetCodePaths.join(',')}, deletedRelations=${deletedRelations}, deletedPrivateTags=${deletedPrivateTags}`
    )
    return actuallyDeleted
  } catch (error) {
    logger.error(
      LogCategory.DATABASE_SERVICE,
      `全局删除标签失败: dimId=${dimensionId}, tagName=${tagName}`,
      {
        error
      }
    )
    return false
  }
}

/**
 * 批量应用/解除维度标签
 */
export async function batchApplyTags(
  host: DatabaseQueryProxyHost,
  operation: BatchTagOperation
): Promise<BatchTagResult> {
  const db = host.db
  if (!db || !operation.fileIds || operation.fileIds.length === 0) {
    return { successCount: 0, failedCount: 0, updatedFileIds: [], overriddenCount: 0 }
  }

  let successCount = 0
  let failedCount = 0
  const updatedFileIds: number[] = []
  // 标签集合有增删变更的文件指纹（供事务末尾置 files.pinyin_state=0 脏标记）
  const dirtyFingerprints = new Set<string>()

  // ──────── Phase 1: 事务外异步预裁决 (Pre-transaction Async Arbitration) ────────
  // 收集所有待添加标签，若未携带显式受控 tagCode 则批量请求 Omni 鉴别受控与祖先继承链
  interface ResolvedAddTagItem {
    tagName: string
    dimCode: string
    tagCode?: string
    isControlled: boolean
    matchedParent: boolean
  }

  const resolvedAddTagItems: ResolvedAddTagItem[] = []
  const combinedAddTags = [...(operation.addTags || []), ...(operation.newTags || [])]
  const uninspectedItems: Array<{
    tagName: string
    targetParentCode: string
    originalIndex: number
  }> = []

  for (let i = 0; i < combinedAddTags.length; i++) {
    const item = combinedAddTags[i]
    let dimCode =
      item.viaParentCode ||
      item.dimensionCode ||
      host.resolveDimensionCode((item as any).dimensionId, item.dimensionName)

    // 只有显式传入已完成鉴别且匹配父级的受控 code，或显式传入的私有 code 时，才跳过 Omni 预检
    const explicitTagCode = (item as any).tagCode

    // 优先从受控本体反查规范父维度，阻断受控标签私自跌落内容标签伪分支
    if (!dimCode || dimCode === concept('内容标签')) {
      const autoParent =
        (isControlledConcept(item.tagName)
          ? CONTROLLED_CONCEPT_DETAILS[item.tagName]?.parentName
            ? concept(CONTROLLED_CONCEPT_DETAILS[item.tagName].parentName as any)
            : undefined
          : undefined) ||
        (explicitTagCode ? getParentDimensionCodeOfTag(explicitTagCode) : undefined)
      dimCode = autoParent || dimCode || concept('内容标签')
    }
    const safeDimCode: string = dimCode || concept('内容标签')

    // 权威受控反查与伪代码净化：凡是以 builtin. 或 dim. 开头但不在权威受控字典中，或包含非 ASCII 字符的，一律判定为非法拼接伪码
    let safeExplicitTagCode = explicitTagCode
    const isBogusControlledCode =
      Boolean(safeExplicitTagCode) &&
      (safeExplicitTagCode.startsWith('builtin.') ||
        safeExplicitTagCode.startsWith('dim.') ||
        /[^\u0020-\u007E]/.test(safeExplicitTagCode)) &&
      !CONTROLLED_CODE_TO_CANONICAL_NAME[safeExplicitTagCode]

    if (isBogusControlledCode) {
      // 提取尾段真实词面（如从 "builtin.security_level.内部" 提取 "内部"）
      const tailLemma = safeExplicitTagCode.split('.').pop() || ''
      const candidateName = item.tagName || tailLemma
      if (isControlledConcept(candidateName)) {
        safeExplicitTagCode = concept(candidateName)
      } else {
        // 查找规范展示名别名反查
        let foundControlledCode: string | undefined
        for (const [code, canonName] of Object.entries(CONTROLLED_CODE_TO_CANONICAL_NAME)) {
          if (canonName.toLowerCase() === candidateName.toLowerCase()) {
            foundControlledCode = code
            break
          }
        }
        safeExplicitTagCode = foundControlledCode
      }
    }

    if (safeExplicitTagCode) {
      // 已有受控或私有 tagCode
      const isControlled =
        !safeExplicitTagCode.startsWith('_ext.') &&
        !safeExplicitTagCode.startsWith('custom.') &&
        (safeExplicitTagCode.startsWith('omw.') ||
          safeExplicitTagCode.startsWith('hownet.') ||
          safeExplicitTagCode.startsWith('builtin.') ||
          Boolean(CONTROLLED_CODE_TO_CANONICAL_NAME[safeExplicitTagCode]))
      const matchedParent = (item as any).matchedParent !== false
      resolvedAddTagItems.push({
        tagName: item.tagName,
        dimCode: safeDimCode,
        tagCode: safeExplicitTagCode,
        isControlled,
        matchedParent
      })
    } else {
      uninspectedItems.push({
        tagName: item.tagName,
        targetParentCode: safeDimCode,
        originalIndex: resolvedAddTagItems.length
      })
      resolvedAddTagItems.push({
        tagName: item.tagName,
        dimCode: safeDimCode,
        isControlled: false,
        matchedParent: false
      })
    }
  }

  if (uninspectedItems.length > 0) {
    // Issue 02 Fix-14：手动/批量打标与 AI saver 共用统一预解析闸口
    // （本地覆盖索引 → 10k LRU 负缓存 → Omni inspectTags 回源 → unresolved 暂存）
    await preResolveControlledCandidates(
      uninspectedItems.map(u => u.tagName),
      host.currentLanguage
    )
    try {
      const { omniService } = await import('../../system/omni-service')
      const isTestEnv = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST)
      const shouldInspect = !isTestEnv || (await omniService.checkHealth().catch(() => false))

      if (shouldInspect) {
        const inspectResp = await omniService.inspectControlledTags(
          uninspectedItems.map(u => ({
            tagName: u.tagName,
            targetParentCode: u.targetParentCode
          })),
          host.currentLanguage,
          1500
        )
        if (inspectResp && inspectResp.success && Array.isArray(inspectResp.results)) {
          for (let k = 0; k < uninspectedItems.length; k++) {
            const u = uninspectedItems[k]
            const res = inspectResp.results[k]
            if (res) {
              const target = resolvedAddTagItems[u.originalIndex]
              target.isControlled = res.isControlled
              target.matchedParent = res.matchedParent
              if (res.isControlled && res.matchedParent && res.code) {
                target.tagCode = res.code
                if (res.ancestryMatchedCode) {
                  target.dimCode = res.ancestryMatchedCode
                }
              }
            }
          }
        }
      }
    } catch (err: any) {
      // 测试环境下若未部署常驻 Omni 微服务，降级为私有标签以便单元测试验证离线/派生逻辑
      if (process.env.NODE_ENV === 'test' || process.env.VITEST) {
        logger.debug(
          LogCategory.DATABASE_SERVICE,
          `[batchApplyTags] 测试环境 Omni 未连通，降级为私有标签处理: ${err.message}`
        )
      } else {
        logger.warn(
          LogCategory.DATABASE_SERVICE,
          `[batchApplyTags] Omni 受控鉴别预裁决异常:`,
          err.message
        )
        // 按照悲观熔断铁律：生产环境中严禁静默吞掉假装成功，抛出异常阻断保存
        throw err
      }
    }
  }

  // S2 裁决明细（规格 §4.6）：收录所有发生过裁决的作用域（含「仅跳过、未删除」），最多 100 条。
  // 声明必须在事务回调之外——返回点在回调外读取，放里面会 TS18004。
  const overrides: Array<{
    fileId: number | string
    parentCode: string
    keptTagCode: string
    deletedTagCodes: string[]
    skippedTagCodes: string[]
  }> = []
  let overriddenCount = 0

  // ──────── Phase 2: 同步事务原子落库 (Atomic Synchronous Transaction) ────────
  try {
    db.transaction(() => {
      // 1. 处理结构化 addTags 与 newTags
      const createdTagMap = new Map<string, string>()

      for (const item of resolvedAddTagItems) {
        const dimCode = item.dimCode
        if (item.isControlled && item.matchedParent && item.tagCode) {
          // ✅ 受控标签：复用受控 code，绝对不写 file_tags_private
          createdTagMap.set(`${dimCode}:${item.tagName}`, item.tagCode)
        } else if (isUnresolvedControlledLemma(item.tagName, host.currentLanguage)) {
          // P0-K：Omni 未决候选禁止派生 _ext.* 伪受控码，留待下一批预解析重试
          logger.warn(
            LogCategory.DATABASE_SERVICE,
            `[Fix-14] 手动打标跳过未决受控候选：lemma="${item.tagName}", locale=${host.currentLanguage}`
          )
          continue
        } else {
          // ⚠️ 私有自定义标签：在 file_tags_private 中注册或复用
          let code: string | undefined
          const existingRow = db
            .prepare(
              'SELECT code, parent_codes FROM file_tags_private WHERE name = ? COLLATE NOCASE AND name = ?'
            )
            .get(item.tagName, item.tagName) as { code: string; parent_codes?: string } | undefined

          if (existingRow?.code) {
            code = existingRow.code
            let parents: string[] = []
            try {
              parents = JSON.parse(existingRow.parent_codes || '[]')
            } catch {
              parents = []
            }
            if (!parents.includes(dimCode)) {
              parents.push(dimCode)
              db.prepare('UPDATE file_tags_private SET parent_codes = ? WHERE code = ?').run(
                JSON.stringify(parents),
                code
              )
            }
          } else {
            const originLocale = normalizeLocaleTag(host.currentLanguage)
            code = DeterministicCodeGenerator.generateUnique(item.tagName, originLocale, {
              lookupExistingName: DeterministicCodeGenerator.createDbLookup(db)
            })
            const upsertRes = upsertFileTagPrivate(db, {
              code,
              name: item.tagName,
              originLocale,
              parentCodes: [dimCode],
              source: 'user',
              fileGroups: '[]',
              meta: {
                isLeaf: true,
                isSystem: false,
                isMultiSelect: true,
                syncStatus: 0
              }
            })
            if (!upsertRes.written) {
              logger.warn(
                LogCategory.DATABASE_SERVICE,
                `[batchApplyTags] 私有标签写入被拦截跳过: code=${code}, source=user, skippedReason=${upsertRes.skippedReason}`
              )
              continue
            }
          }
          createdTagMap.set(`${dimCode}:${item.tagName}`, code)
        }
      }

      // 2. 处理待移除标签 removeTags 与 removeTagCodes（精准受控与动态私有分流）
      // 区分「维度限定精准点删 (via_parent_code)」与「全量全局点删」
      const globalDeleteCodes = new Set<string>(operation.removeTagCodes || [])
      const dimDeletePlansMap = new Map<string, Set<string>>()
      const removeItemPlans: Array<{ tagCodes: string[]; dimCode?: string }> = []

      if (operation.removeTags && operation.removeTags.length > 0) {
        for (const item of operation.removeTags) {
          const dimCode =
            item.viaParentCode ||
            item.dimensionCode ||
            host.resolveDimensionCode((item as any).dimensionId, item.dimensionName) ||
            undefined

          const itemCodes: string[] = []
          if (item.tagCode) {
            itemCodes.push(item.tagCode)
          }
          if (item.tagName) {
            const tagName = String(item.tagName).trim()
            if (tagName) {
              // 1. 受控概念字典优先解析
              let controlled: string | undefined
              try {
                controlled = (CONTROLLED_CONCEPTS as Record<string, string>)[tagName]
              } catch {}
              if (!controlled && isControlledConcept(tagName)) {
                controlled = concept(tagName)
              }

              if (controlled) {
                itemCodes.push(controlled)
              }

              // 2. 反查所有具有相同规范展示名的历史/异名受控码（如 omw.01704761.a 对应 公开）
              for (const [code, canonName] of Object.entries(CONTROLLED_CODE_TO_CANONICAL_NAME)) {
                if (canonName === tagName) {
                  itemCodes.push(code)
                }
              }

              // 3. 别名表与私有表解析 (统一委托给 resolveTagCode)
              const resolved = host.resolveTagCode(tagName, dimCode)
              if (resolved) {
                itemCodes.push(resolved)
              }

              // 3. 开放动态私有标签：防范多维度同名多代码遗漏
              try {
                const rows = db
                  .prepare(
                    'SELECT code FROM file_tags_private WHERE name = ? COLLATE NOCASE AND name = ?'
                  )
                  .all(tagName, tagName) as Array<{ code: string }>
                for (const r of rows) {
                  if (r.code) {
                    itemCodes.push(r.code)
                  }
                }
              } catch {}

              // 4. 清理可能存在的历史同名伪受控码（如 builtin.security_level.内部）
              if (dimCode) {
                itemCodes.push(`${dimCode}.${tagName}`)
              }

              itemCodes.push(tagName)
            }
          }

          if (dimCode && itemCodes.length > 0) {
            let dimSet = dimDeletePlansMap.get(dimCode)
            if (!dimSet) {
              dimSet = new Set<string>()
              dimDeletePlansMap.set(dimCode, dimSet)
            }
            for (const c of itemCodes) {
              dimSet.add(c)
            }
            removeItemPlans.push({ tagCodes: itemCodes, dimCode })
          } else {
            for (const c of itemCodes) {
              globalDeleteCodes.add(c)
            }
          }
        }
      }

      // 3. 遍历文件应用或解绑
      const allAddTagItems: Array<{
        tagCode: string
        viaParentCode: string
        tagName?: string
        tagGroup: TagProvenanceGroup
      }> = []
      for (const [key, code] of createdTagMap.entries()) {
        const parts = key.split(':')
        const dimCode = parts[0] || ''
        const tagName = parts.slice(1).join(':')
        const resolvedItem = resolvedAddTagItems.find(
          r => r.dimCode === dimCode && r.tagName === tagName
        )
        const isControlled =
          resolvedItem?.isControlled ??
          (!code.startsWith('_ext.') &&
            !code.startsWith('custom.') &&
            (isControlledConcept(tagName) || Boolean(CONTROLLED_CODE_TO_CANONICAL_NAME[code])))
        const tagGroup = host.resolveBatchTagProvenanceGroup(code, dimCode, isControlled)
        allAddTagItems.push({ tagCode: code, viaParentCode: dimCode, tagName, tagGroup })
      }
      for (const code of operation.addTagCodes || []) {
        const found = db
          .prepare('SELECT code, name, parent_codes FROM file_tags_private WHERE code = ?')
          .get(code) as { code: string; name?: string; parent_codes?: string } | undefined
        let viaParentCode = ''
        if (found?.parent_codes) {
          try {
            const parents = JSON.parse(found.parent_codes)
            if (Array.isArray(parents) && parents.length > 0) {
              viaParentCode = parents[0]
            }
          } catch {}
        }
        const tagName = found?.name || getCanonicalConceptName(code) || code
        const isControlled =
          !code.startsWith('_ext.') &&
          !code.startsWith('custom.') &&
          (Boolean(CONTROLLED_CODE_TO_CANONICAL_NAME[code]) ||
            Boolean(tagName && isControlledConcept(tagName)))
        const tagGroup = host.resolveBatchTagProvenanceGroup(code, viaParentCode, isControlled)
        allAddTagItems.push({
          tagCode: code,
          viaParentCode,
          tagName,
          tagGroup
        })
      }

      // 全媒体领域排他门控铁律：非适格介质严禁挂载专有维度与标签
      const isDimensionApplicableForFile = (
        dimCode: string,
        tagCode: string,
        ctx: any
      ): boolean => {
        const effectiveDim = dimCode || getParentDimensionCodeOfTag(tagCode)
        if (effectiveDim && !isControlledDimensionApplicableInDomain(effectiveDim, ctx)) {
          return false
        }
        if (tagCode && !isControlledDimensionApplicableInDomain(tagCode, ctx)) {
          return false
        }
        return true
      }

      // 按领域分片缓存当前批次物化路径三元组 (O(M*Domains) 缓存，杜绝热循环内部重复计算与跨领域串色)
      const materializedMap = new Map<
        string,
        { codePath: string; namePath: string; depth: number }
      >()

      // 模型 B：路径三元组迁至 tag_paths，本表只存 path_id 外键；
      // created_at / updated_at 为 INTEGER NOT NULL（Unix ms），必须显式 Date.now()
      const insertStmt = db.prepare(
        `INSERT OR REPLACE INTO file_tag_relations (
             file_fingerprint, tag_code, via_parent_code, path_id, tag_group, source, confidence, sync_status, created_at, updated_at, meta
           ) VALUES (?, ?, ?, ?, ?, 'user', 1.0, 0, ?, ?, '{}')`
      )

      // 预编译指纹与路径查询语句（杜绝循环内重复 prepare）
      // 铁律（S0-b）：只能引用 GENESIS_V1_SCHEMA 中真实存在的列。
      // files 表主键只有 file_fingerprint，既无 id 也无 path（database.ts:90-109）；
      // id / path 仅存在于 workspace_files（database.ts:133-153）。better-sqlite3 的 prepare
      // 是即时编译，引用不存在的列会在此处（逐文件 try/catch 之外）抛错并让整批事务回滚。
      const selectWfByIdStmt = db.prepare(
        'SELECT file_fingerprint, path FROM workspace_files WHERE id = ?'
      )
      const selectFilesByFpStmt = db.prepare(
        'SELECT file_fingerprint, extension, file_group FROM files WHERE file_fingerprint = ?'
      )
      const selectWfByPathStmt = db.prepare(
        'SELECT file_fingerprint, path FROM workspace_files WHERE path = ?'
      )

      // 预编译精准删除语句（杜绝循环内重复 prepare，对齐 Spec §3.6 性能铁律）
      const dimDeleteStmts: Array<{ stmt: any; dimCode: string; params: string[] }> = []
      for (const [dimCode, codeSet] of dimDeletePlansMap.entries()) {
        if (codeSet.size > 0) {
          const codes = Array.from(codeSet)
          const placeholders = codes.map(() => '?').join(',')
          const stmt = db.prepare(
            `DELETE FROM file_tag_relations WHERE file_fingerprint = ? AND via_parent_code = ? AND tag_code IN (${placeholders})`
          )
          dimDeleteStmts.push({ stmt, dimCode, params: codes })
        }
      }

      let globalDeleteStmt: { stmt: any; params: string[] } | null = null
      if (globalDeleteCodes.size > 0) {
        const codes = Array.from(globalDeleteCodes)
        const placeholders = codes.map(() => '?').join(',')
        globalDeleteStmt = {
          stmt: db.prepare(
            `DELETE FROM file_tag_relations WHERE file_fingerprint = ? AND tag_code IN (${placeholders})`
          ),
          params: codes
        }
      }

      // S2 互斥收拢语句（规格 §4.1 阶段 B / §4.3）：与 insertStmt 一同在事务开头预编译，循环内只 run/get。
      // 覆盖删除必须写成「tag_code <> winner」而不是「清空该作用域」——否则 INSERT winner 失败时维度已被清空（P0-A）。
      const selectSiblingsStmt = db.prepare(
        `SELECT ftr.tag_code FROM file_tag_relations ftr
           WHERE ftr.file_fingerprint = ?
             AND (ftr.via_parent_code = ?
               OR ftr.path_id IN (SELECT tpa.path_id FROM tag_path_ancestors tpa WHERE tpa.ancestor_code = ?)
               OR ftr.tag_code LIKE (? || '.%'))
             AND ftr.tag_code <> ?`
      )
      const overrideDeleteStmt = db.prepare(
        `DELETE FROM file_tag_relations
           WHERE file_fingerprint = ?
             AND (via_parent_code = ?
               OR path_id IN (SELECT tpa.path_id FROM tag_path_ancestors tpa WHERE tpa.ancestor_code = ?)
               OR tag_code LIKE (? || '.%'))
             AND tag_code <> ?`
      )

      // S2 显式移除集合（覆盖删除豁免判定用，规格 §4.4 第三行）：
      // removeTags 解析出的维度限定码 ∪ removeTagCodes 全局码。winner 落在本集合 ⇒ 跳过覆盖删除，
      // 否则「既有兄弟被清空 + winner 随后又被点删 ⇒ 维度变空」，比「保留兄弟」更糟。
      const explicitRemoveCodes = new Set<string>(globalDeleteCodes)
      for (const codeSet of dimDeletePlansMap.values()) {
        for (const c of codeSet) explicitRemoveCodes.add(c)
      }

      // S2 作用域判定批级缓存：父行 meta 在本事务前已注册，批内不变
      const scopeModeCache = new Map<string, 'single' | 'multi' | 'skip'>()

      for (const fileId of operation.fileIds) {
        try {
          let fp: string | undefined
          let filePath: string | undefined

          // 1. 优先从 workspace_files 按 id 查询指纹与路径（前端文件列表的主标识通常为 workspace_files.id）
          const wfRow = selectWfByIdStmt.get(fileId) as
            | { file_fingerprint: string; path?: string }
            | undefined

          if (wfRow?.file_fingerprint) {
            fp = wfRow.file_fingerprint
            filePath = wfRow.path
          } else {
            // 2. 尝试作为 file_fingerprint 字符串本身查询（files 表无 path，只能取指纹）
            const fpRow = selectFilesByFpStmt.get(fileId) as
              | { file_fingerprint: string }
              | undefined
            if (fpRow?.file_fingerprint) {
              fp = fpRow.file_fingerprint
            } else {
              // 3. 尝试作为 workspace_files 路径查询（UI 侧 fileIds 可能退化为 f.path）
              const pathRow = selectWfByPathStmt.get(fileId) as
                | { file_fingerprint: string; path?: string }
                | undefined
              if (pathRow?.file_fingerprint) {
                fp = pathRow.file_fingerprint
                filePath = pathRow.path
              }
            }
          }

          if (!fp) {
            failedCount++
            continue
          }

          // ────────── S2 阶段 A：候选过滤 / 去重 / 分组 / 裁决（规格 §4.1 步骤 2-6） ──────────
          // 门禁依赖 filePath，故过滤与分组必须逐文件进行（时效性：filePath 是本文件解析结果）。
          // ADR-0045：本路径为用户手动批量打标，来源分组固定落 'user'，source 固定落 'user'。
          let fileCategory: string | undefined = filePath ? getFileCategory(filePath) : undefined
          let fileExtension: string | undefined = filePath
            ? extensionFromFileName(filePath, { withDot: true }) || undefined
            : undefined
          if ((!fileCategory || fileCategory === 'unknown') && fp) {
            try {
              const fRow = selectFilesByFpStmt.get(fp) as
                | { extension?: string; file_group?: string }
                | undefined
              if (fRow) {
                if (fRow.file_group) {
                  fileCategory = fRow.file_group
                }
                if (!fileExtension && fRow.extension) {
                  fileExtension = fRow.extension
                }
              }
            } catch {}
          }
          const fileCtx = {
            filePath,
            category: fileCategory,
            fileCategory,
            extension: fileExtension
          }
          const fileDomain = resolveMediaDomain(fileCtx)
          const hasCtx = hasDomainContext(fileCtx) ? '1' : '0'
          const trimmedFilePath = typeof filePath === 'string' ? filePath.trim() : ''
          const hasPath = trimmedFilePath.length > 0
          const effectiveCategory = resolveEffectiveFileCategory(fileCtx) || 'unknown'
          const normalizedExt = normalizePhysicalExtension(fileCtx) || ''
          const extCacheToken =
            normalizedExt ||
            (hasPath
              ? `file:${(trimmedFilePath.replace(/\\/g, '/').split('/').pop() || '').toLowerCase()}`
              : '')

          const materializeOf = (tagCode: string, viaParentCode: string, tagName: string) => {
            const cacheKey = `${hasCtx}:${hasPath ? '1' : '0'}:${effectiveCategory}:${fileDomain}:${extCacheToken}:${viaParentCode || ''}:${tagCode}`
            let materialized = materializedMap.get(cacheKey)
            if (!materialized) {
              materialized = resolveRuntimeMaterializedPath({
                db,
                tagCode,
                viaParentCode,
                tagName,
                context: fileCtx
              })
              materializedMap.set(cacheKey, materialized)
            }
            return materialized
          }

          const insertItem = (
            tagCode: string,
            viaParentCode: string,
            tagName?: string,
            tagGroup?: TagProvenanceGroup
          ) => {
            const name = tagName || getCanonicalConceptName(tagCode) || tagCode
            const materialized = materializeOf(tagCode, viaParentCode, name)
            if (!materialized.codePath) {
              logger.warn(
                LogCategory.DATABASE_SERVICE,
                `[batchApplyTags] 标签不符合媒体领域门控，跳过写入: ${tagCode} (${viaParentCode})`
              )
              return
            }
            // 模型 B：先经唯一收口 ensureTagPath 取 path_id（带末段一致校验）；非法 code_path 按契约 warn + 记 CONSTRAINT 后跳过
            let pathId: number
            try {
              pathId = ensureTagPath(db, materialized.codePath, tagCode)
            } catch (err) {
              logger.warn(
                LogCategory.DATABASE_SERVICE,
                `[batchApplyTags][CONSTRAINT] 非法 code_path，跳过写入: ${tagCode} (${materialized.codePath}), error=${err instanceof Error ? err.message : String(err)}`
              )
              return
            }
            const effectiveGroup =
              tagGroup || host.resolveBatchTagProvenanceGroup(tagCode, viaParentCode)
            const now = Date.now()
            insertStmt.run(fp, tagCode, viaParentCode, pathId, effectiveGroup, now, now)
            if (fp) dirtyFingerprints.add(fp)
          }

          // 步骤 2：过滤（全媒体排他门禁 + 准入闸）。被拦者不参与胜出裁决，也就不会造成覆盖删除。
          const survivors: Array<{
            tagCode: string
            viaParentCode: string
            tagName?: string
            tagGroup: TagProvenanceGroup
          }> = []
          for (const item of allAddTagItems) {
            // 全媒体领域排他门控铁律：非适格介质严禁挂载专有维度与标签
            if (!isDimensionApplicableForFile(item.viaParentCode, item.tagCode, fileCtx)) {
              logger.debug(
                LogCategory.DATABASE_SERVICE,
                `[batchApplyTags] 全媒体排他门禁拦截: 跳过向非适格介质挂载专有标签 (${filePath || fp} -> ${item.tagCode})`
              )
              continue
            }

            // (PRD-0057 S4 / GH #714) 用户手动批量打标旁路闸门：
            // 来源为 user，走豁免短路（isTagAdmissible 永不拒，断言全部放行）。
            // dimensionNames 仍按契约传入：当前 user 组在闸门①步即豁免短路，但若未来
            // tagGroup 语义变化或非 user 路径复用本裁决，维度名按名拒绝（R-G2-07）即刻生效。
            const tagName = item.tagName || getCanonicalConceptName(item.tagCode) || item.tagCode
            const verdict = isTagAdmissible({
              name: tagName,
              tagGroup: item.tagGroup,
              dimensionNames: ConfigDbManager.getInstance().getDimensionNameBlacklist()
            })
            if (verdict.outcome === 'rejected') {
              logger.debug(
                LogCategory.DATABASE_SERVICE,
                `[tag-admissibility] ${verdict.rule} 拒绝用户打标入库: "${tagName}" (${verdict.reason})`
              )
              continue
            }

            survivors.push(item)
          }

          // 步骤 3+4：按 (effectiveParent, tagCode) 去重（保留末位）后按父级分组。
          // 去重是必需的（规格 §4.2）：createdTagMap 以 `${dim}:${tagName}` 为键，不同别名可映射到
          // 同一 code；addTagCodes 也会与 addTags 重复。不去重会出现「同一 code 既 kept 又 skipped」。
          const candidateGroups = new Map<
            string,
            Array<{ tagCode: string; tagName?: string; tagGroup: TagProvenanceGroup }>
          >()
          for (const item of survivors) {
            let group = candidateGroups.get(item.viaParentCode)
            if (!group) {
              group = []
              candidateGroups.set(item.viaParentCode, group)
            }
            // 先移除同 code 旧位次再压入，保证组内顺序即「末位胜出」顺序
            const dupIdx = group.findIndex(c => c.tagCode === item.tagCode)
            if (dupIdx >= 0) group.splice(dupIdx, 1)
            group.push({
              tagCode: item.tagCode,
              tagName: item.tagName,
              tagGroup: item.tagGroup
            })
          }

          // ────────── S2 阶段 B：落库（规格 §4.1 步骤 7-8；铁律：先 INSERT winner，后 DELETE 兄弟） ──────────
          for (const [parentCode, candidates] of candidateGroups) {
            const mode = host.resolveBatchTagScopeMode(parentCode, scopeModeCache, db)

            if (mode !== 'single' || candidates.length === 0) {
              // 8. multi / rule / unknown(显式多选) / 无父级：按原逻辑逐条 INSERT，绝不做覆盖删除
              for (const c of candidates) insertItem(c.tagCode, parentCode, c.tagName, c.tagGroup)
              continue
            }

            // 5. 裁决：数组末位胜出（D-06 已裁定不做点击顺序，末位仅作确定性兜底）
            const winner = candidates[candidates.length - 1]
            let skippedTagCodes = candidates.slice(0, -1).map(c => c.tagCode)

            // 6. winner 被同批显式移除 ⇒ 用户意图是「删它」，跳过覆盖删除（否则维度被清空）
            const skipOverrideDelete = explicitRemoveCodes.has(winner.tagCode)

            // 7a. 先 INSERT winner：失败即抛（本文件记 failedCount），此刻未发生任何删除 ⇒ 维度未被修改
            insertItem(winner.tagCode, parentCode, winner.tagName, winner.tagGroup)

            let deletedTagCodes: string[] = []
            if (!skipOverrideDelete) {
              // 7b. 覆盖前 SELECT 既有兄弟（不含 winner 自身）
              const siblingRows = selectSiblingsStmt.all(
                fp,
                parentCode,
                parentCode,
                parentCode,
                winner.tagCode
              ) as Array<{
                tag_code: string
              }>
              deletedTagCodes = siblingRows.map(r => r.tag_code).filter(Boolean)

              if (deletedTagCodes.length > 0) {
                // 7c. 删除既有兄弟；`tag_code <> winner` 保证刚写入的 winner 不被自己删掉
                overrideDeleteStmt.run(fp, parentCode, parentCode, parentCode, winner.tagCode)
                if (fp) dirtyFingerprints.add(fp)
                // 7d. 只有真实删除过既有兄弟才计入 overriddenCount（回答「有没有覆盖旧值」）
                overriddenCount++
              }

              // 规格 §4.2 末段：同一 code 只按「被删」记一次，从 skipped 中剔除
              if (deletedTagCodes.length > 0 && skippedTagCodes.length > 0) {
                skippedTagCodes = skippedTagCodes.filter(c => !deletedTagCodes.includes(c))
              }
            }

            // 明细：收录所有发生过裁决的作用域（含「仅跳过」），这样 skippedTagCodes 才有承载对象
            if (
              overrides.length < 100 &&
              (skippedTagCodes.length > 0 || deletedTagCodes.length > 0)
            ) {
              overrides.push({
                fileId,
                parentCode,
                keptTagCode: winner.tagCode,
                deletedTagCodes,
                skippedTagCodes
              })
            }
          }

          // 移除标签关联（精准索引点删：有维度限定走带 via_parent_code，无维度限定走全局点删）
          for (const { stmt, dimCode, params } of dimDeleteStmts) {
            stmt.run(fp, dimCode, ...params)
            if (fp) dirtyFingerprints.add(fp)
          }

          if (globalDeleteStmt) {
            globalDeleteStmt.stmt.run(fp, ...globalDeleteStmt.params)
            if (fp) dirtyFingerprints.add(fp)
          }

          successCount++
          updatedFileIds.push(fileId)
        } catch (err: any) {
          logger.warn(
            LogCategory.DATABASE_SERVICE,
            `[batchApplyTags] 单个文件(${fileId})打标落库失败:`,
            err?.message || err
          )
          failedCount++
        }
      }

      // 同步清理 file_tags_private 中针对已移除维度的 parent_codes 关联
      // 铁律：仅当全库中已无任何文件在此维度下引用该标签时，才从全局词库解绑该维度的 parent_codes，绝不误杀多文件共享词库！
      // Ticket 03：存在性探测改用 SELECT 1 ... LIMIT 1 短路并将语句预编译外提至循环外
      const checkTagRefStmt = db.prepare(
        'SELECT 1 FROM file_tag_relations WHERE tag_code = ? AND via_parent_code = ? LIMIT 1'
      )
      const selectPrivateParentsStmt = db.prepare(
        'SELECT parent_codes FROM file_tags_private WHERE code = ?'
      )
      const updatePrivateParentsStmt = db.prepare(
        'UPDATE file_tags_private SET parent_codes = ? WHERE code = ?'
      )
      for (const plan of removeItemPlans) {
        if (plan.dimCode && plan.tagCodes.length > 0) {
          for (const code of plan.tagCodes) {
            try {
              const hasRemainingRef = checkTagRefStmt.get(code, plan.dimCode)
              if (hasRemainingRef) {
                // 数据库中仍有其他文件在当前维度下关联此标签，绝不破坏全局词库关系！
                continue
              }

              const row = selectPrivateParentsStmt.get(code) as
                | { parent_codes?: string }
                | undefined
              if (row?.parent_codes) {
                let parents: string[] = []
                try {
                  parents = JSON.parse(row.parent_codes)
                } catch {
                  parents = []
                }
                if (parents.includes(plan.dimCode)) {
                  parents = parents.filter(p => p !== plan.dimCode)
                  updatePrivateParentsStmt.run(JSON.stringify(parents), code)
                }
              }
            } catch (cleanErr: any) {
              logger.warn(
                LogCategory.DATABASE_SERVICE,
                `[batchApplyTags] 清理私有标签(${code})父级关联失败:`,
                cleanErr?.message || cleanErr
              )
            }
          }
        }
      }

      // 标签集合有增删变更时置脏，供后台拼音回填刷新 files_pinyin_fts.tags_py（Spec §2.4.2 R2-7 & §3.1.B L304）
      if (dirtyFingerprints.size > 0) {
        const pinyinDirtyStmt = db.prepare(
          'UPDATE files SET pinyin_state = 0 WHERE file_fingerprint = ?'
        )
        for (const fp of dirtyFingerprints) pinyinDirtyStmt.run(fp)
      }
    })()

    host.clearDimensionsCache()
  } catch (err) {
    logger.error(LogCategory.DATABASE_SERVICE, '批量打标签事务失败:', err)
    throw err
  }

  return {
    successCount,
    failedCount,
    updatedFileIds,
    // S2：互斥收拢统计（规格 §4.6）。overriddenCount 只统计真实删除过既有兄弟的「文件-作用域」次数；
    // overrides 收录所有发生过裁决的作用域（含「仅跳过」），供 UI 做 toast 回显与排障。
    overriddenCount,
    overrides
  }
}

/**
 * S2 互斥收拢的作用域判定（规格 §3.2 `resolveScopeMode`，是 `classifyDimensionMutexScope` 的写库侧包装）
 *
 * 判定顺序（`rule` 必须优先：规则自有维度本身就在 RAW_SINGLE / RAW_MULTI 里）：
 *   1. 无父级            → 'skip'（无作用域可定义，绝不删）
 *   2. 'rule'（规则自有） → 'skip'（程序写入的事实标签，误删会破坏扩展名/文件类型等识别结果）
 *   3. 'multi'           → 'multi'（全放行）
 *   4. 'single'          → 'single'（互斥收拢 + 覆盖删除）
 *   5. 'unknown'         → 读父行 `file_tags_private.meta.isMultiSelect`：
 *                         显式 true ⇒ 'multi'，否则 'single'（ADR-0034 默认单选）
 *
 * 第 5 条的逃生口恰好覆盖「叶标签当父级」：`batchApplyTags` 给私有叶标签写的 meta 恒为
 * `{ isLeaf: true, isMultiSelect: true }`（本函数下方私有标签注册处），其语义是「子节点可多选」，
 * 读到这里正好导向非破坏性的 'multi'。`unknown` 取 'single' 而非 'skip' 的理由见规格 §3.2：
 * UI 互斥不删已入库标签（`BatchTagView.tsx` 仅把兄弟置回 `initial`），'skip' 会放任冲突累积。
 *
 * @param parentCode 作用域 = 维度根 code（写入键与删除键同源，均为 `via_parent_code`）
 * @param cache 批级缓存：父行 meta 在事务前已注册，批内不变，同一父级只解析一次
 */
export function resolveBatchTagScopeMode(
  parentCode: string,
  cache: Map<string, 'single' | 'multi' | 'skip'>,
  db: Database.Database
): 'single' | 'multi' | 'skip' {
  const cached = cache.get(parentCode)
  if (cached) return cached

  let mode: 'single' | 'multi' | 'skip'
  if (!parentCode) {
    mode = 'skip'
  } else {
    switch (classifyDimensionMutexScope(parentCode)) {
      case 'rule':
        mode = 'skip'
        break
      case 'multi':
        mode = 'multi'
        break
      case 'single':
        mode = 'single'
        break
      default: {
        let isMulti = false
        try {
          const row = db
            .prepare('SELECT meta FROM file_tags_private WHERE code = ?')
            .get(parentCode) as { meta?: string } | undefined
          if (row?.meta) {
            const meta = JSON.parse(row.meta) as { isMultiSelect?: boolean } | null
            isMulti = meta?.isMultiSelect === true
          }
        } catch {
          // meta 缺失/解析失败：按单选兜底（保守方向，宁可收拢也不放任冲突）
        }
        mode = isMulti ? 'multi' : 'single'
      }
    }
  }

  cache.set(parentCode, mode)
  return mode
}
