import {
  DIMENSION_CODES,
  LogCategory,
  isControlledTagCode,
  logger,
  type ControlledTagPrefix,
  type PrivateTagPrefix
} from '@firefly/shared'
import {
  TagReconciliationArbiter,
  isPlaceholderOrHashFileName,
  normalizeAndAssertPipelineTagInput,
  preResolveControlledCandidates,
  resolveControlledTagCode,
  type NormalizedPipelineTagInput,
  type PipelineTagInput
} from '@firefly/core-engine'
import {
  createStaticLocaleTranslator,
  type StaticLocaleTranslator
} from '@app/languages/static-locale'
import { resolveTagDisplayNamesSSOT } from '../../database/database-service/tag-display-ssot'
import {
  ensureSmartNameExtension,
  resolveUniqueSmartNameWithDb
} from '../../database/dao/file-dao/smart-name-unique'
import type { OmniPerceptionResponse, OmniTagChainItem } from '../../system/omni-service/types'
import {
  mergePerceptionIntoContentMeta,
  readPerceptionFromContentMeta
} from '../../../utils/exif-sanitizer'
import {
  buildVideoTimelineNamingEvidence,
  enrichCandidateControlledAncestors,
  isExcludedVideoNamingCode,
  meetsVideoVisualEvidenceThreshold,
  pruneAncestorTimelineTags,
  synthesizeVideoCoreNameFromTags
} from './video-timeline-context'

export interface VideoSegmentEnrichmentInput {
  db: any
  fileFingerprint: string
  segmentIndex: number
  effectiveLimitSec: number
  perception: OmniPerceptionResponse | undefined
  language?: string
  resolveControlledCode?: (lemma: string) => string | undefined
  queueFtsSync?: (fileFingerprint: string) => void
}

export interface VideoSegmentEnrichmentResult {
  signalsRecorded: boolean
  allTargetSegmentsCompleted: boolean
  tagsAdded: string[]
  descriptionEnriched: boolean
  smartNameBackfilled?: boolean
  stage34Triggered: false
}

interface StagedSegmentTag {
  tagName: string
  code?: string
  confidence: number
  viaParentCode?: string
  parentCodes?: string[]
}

interface StagedSegmentSignal {
  segmentIndex: number
  tags: StagedSegmentTag[]
  keywords: string[]
  summarySnippet?: string
}

const MIN_SEGMENT_TAG_CONFIDENCE = 0.55
const HIGH_CONFIDENCE_SINGLE_SLICE_THRESHOLD = 0.72
const MULTI_SLICE_CONFIDENCE_THRESHOLD = 0.58
const MAX_STAGED_TAGS_PER_SEGMENT = 16
const MAX_STAGED_KEYWORDS_PER_SEGMENT = 8
const MAX_AGGREGATED_VISUAL_TAGS = 12
const MAX_DESCRIPTION_ENRICH_TAGS = 6
const MAX_DESCRIPTION_TOTAL_LENGTH = 500

/**
 * 安全/分级/打码相关维度已由 `video-segment-safety-aggregator.ts` 独占负责，
 * 视觉标签聚合器显式跳过这些维度，避免重复写入或绕过 rating_user_override。
 */
const SAFETY_OWNED_DIMENSION_CODES = new Set<string>([
  DIMENSION_CODES.CONTENT_RATING,
  DIMENSION_CODES.MOSAIC_LEVEL,
  DIMENSION_CODES.SECURITY_LEVEL,
  DIMENSION_CODES.SENSITIVE_CONTENT,
  DIMENSION_CODES.PORN_SUBDIVISION,
  DIMENSION_CODES.BLOODY_SUBDIVISION,
  DIMENSION_CODES.POLITICAL_SUBDIVISION,
  DIMENSION_CODES.VIOLATION_SUBDIVISION
])

function isSafetyOwnedTag(item: OmniTagChainItem): boolean {
  const viaCode = item.via_parent_code || item.viaParentCode
  if (viaCode && SAFETY_OWNED_DIMENSION_CODES.has(viaCode)) return true
  if (Array.isArray(item.parent_codes)) {
    if (item.parent_codes.some(code => SAFETY_OWNED_DIMENSION_CODES.has(code))) {
      return true
    }
  }
  if (item.engine === 'nsfw') return true
  return false
}

function extractSegmentSignal(
  segmentIndex: number,
  perception: OmniPerceptionResponse | undefined
): StagedSegmentSignal | null {
  if (!perception) return null

  const candidatePool: OmniTagChainItem[] = [
    ...(Array.isArray(perception.visual_tags) ? perception.visual_tags : []),
    ...(Array.isArray(perception.fused_tags) ? perception.fused_tags : []),
    ...(Array.isArray(perception.activated_dimension_tags)
      ? perception.activated_dimension_tags
      : [])
  ]

  const bestByKey = new Map<string, StagedSegmentTag>()
  for (const item of candidatePool) {
    if (!item || typeof item !== 'object') continue
    if (isSafetyOwnedTag(item)) continue
    const rawName = (item.name || item.tag || '').trim()
    const rawCode = typeof item.code === 'string' && item.code.trim() ? item.code.trim() : undefined
    const confidence =
      typeof item.confidence === 'number' && Number.isFinite(item.confidence) ? item.confidence : 0
    if (!rawName || confidence < MIN_SEGMENT_TAG_CONFIDENCE) continue

    const key = rawCode || rawName.toLowerCase()
    const prev = bestByKey.get(key)
    if (!prev || confidence > prev.confidence) {
      bestByKey.set(key, {
        tagName: rawName,
        code: rawCode,
        confidence: Number(confidence.toFixed(4)),
        viaParentCode: item.via_parent_code || item.viaParentCode || undefined,
        parentCodes: Array.isArray(item.parent_codes)
          ? item.parent_codes.filter((c): c is string => typeof c === 'string' && Boolean(c.trim()))
          : undefined
      })
    }
  }

  const tags = Array.from(bestByKey.values())
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, MAX_STAGED_TAGS_PER_SEGMENT)

  const keywords = Array.from(
    new Set(
      (Array.isArray(perception.keywords) ? perception.keywords : [])
        .filter((kw): kw is string => typeof kw === 'string' && kw.trim().length > 0)
        .map(kw => kw.trim())
    )
  ).slice(0, MAX_STAGED_KEYWORDS_PER_SEGMENT)

  const rawDesc =
    (typeof perception.one_sentence_desc === 'string' && perception.one_sentence_desc.trim()) ||
    (typeof perception.content_description === 'string' && perception.content_description.trim()) ||
    undefined

  if (tags.length === 0 && keywords.length === 0 && !rawDesc) {
    return null
  }

  return {
    segmentIndex,
    tags,
    keywords,
    summarySnippet: rawDesc ? rawDesc.slice(0, 160) : undefined
  }
}

function buildIncrementalDescription(
  existingDescription: string | null | undefined,
  summarySnippets: string[],
  localeTranslator: StaticLocaleTranslator
): string | null {
  const base = (existingDescription || '').trim()
  const lowerBase = base.toLowerCase()
  const seen = new Set<string>()
  const unseenSnippets: string[] = []
  for (const snippet of summarySnippets) {
    const trimmed = snippet.trim().replace(/^[；;，,。.\s]+|[；;\s]+$/g, '')
    if (!trimmed) continue
    const lower = trimmed.toLowerCase()
    if (seen.has(lower) || lowerBase.includes(lower)) continue
    seen.add(lower)
    unseenSnippets.push(trimmed)
  }
  if (unseenSnippets.length === 0) return null

  const useCjkPunctuation = /^(zh|ja)/i.test(localeTranslator.locale)
  const joiner = useCjkPunctuation ? '；' : '; '
  const supplement = unseenSnippets.join(joiner)

  if (!base) {
    return supplement.length <= MAX_DESCRIPTION_TOTAL_LENGTH
      ? supplement
      : `${supplement.slice(0, MAX_DESCRIPTION_TOTAL_LENGTH - 1)}…`
  }

  const merged = `${base}${joiner}${supplement}`
  return merged.length <= MAX_DESCRIPTION_TOTAL_LENGTH
    ? merged
    : `${merged.slice(0, MAX_DESCRIPTION_TOTAL_LENGTH - 1)}…`
}

/**
 * 长视频全切片补齐后的确定性视觉标签聚合与摘要增量丰富器 (#44)。
 *
 * 严格遵循 `video-fast-first-slice-and-idle-backfill-spec.md` §1.3 / §6 零二次 LLM 浪费铁律：
 * - Stage 3/4 LLM 调用次数严格为 0；
 * - 绝不覆写首轮生成的 `smart_name`、`quality_score` 与既有用户/首段标签（`clearTagGroups: []` 纯增量）；
 * - 每个 `k >= 1` 切片完成时将视觉受控标签与关键词暂存至 `file_contents.meta.perception.backfill_segment_signals`；
 * - 当目标时长上限内的全部切片完成时，按跨片频次 + 置信度门限聚合新增视觉受控标签并无损补充 `files.description`，
 *   同时触发 FTS5 同步与拼音索引失效，让全片后续画面立即可搜可筛。
 */
export async function aggregateVideoSegmentEnrichmentAfterCompletion(
  input: VideoSegmentEnrichmentInput
): Promise<VideoSegmentEnrichmentResult> {
  const emptyResult: VideoSegmentEnrichmentResult = {
    signalsRecorded: false,
    allTargetSegmentsCompleted: false,
    tagsAdded: [],
    descriptionEnriched: false,
    stage34Triggered: false
  }

  const {
    db,
    fileFingerprint,
    segmentIndex,
    effectiveLimitSec,
    perception,
    language = 'zh-CN'
  } = input

  if (!db || typeof db.prepare !== 'function' || !fileFingerprint) {
    return emptyResult
  }

  let fileRow:
    | {
        description?: string | null
        smart_name?: string | null
        raw_smart_name?: string | null
        smart_name_source?: string | null
        smart_name_template_source?: string | null
        extension?: string | null
      }
    | undefined
  let contentRow: { meta?: unknown } | undefined
  let segmentRows: Array<{
    segment_index?: number
    status?: string
    start_pts_sec?: number
  }> = []

  try {
    const fileStmt = db.prepare(
      'SELECT description, smart_name, raw_smart_name, smart_name_source, smart_name_template_source, extension FROM files WHERE file_fingerprint = ?'
    )
    const contentStmt = db.prepare('SELECT meta FROM file_contents WHERE file_fingerprint = ?')
    const segStmt = db.prepare(
      'SELECT segment_index, status, start_pts_sec FROM file_video_segments WHERE file_fingerprint = ?'
    )
    if (
      typeof fileStmt?.get !== 'function' ||
      typeof contentStmt?.get !== 'function' ||
      typeof segStmt?.all !== 'function'
    ) {
      return emptyResult
    }
    fileRow = fileStmt.get(fileFingerprint) as
      | {
          description?: string | null
          smart_name?: string | null
          raw_smart_name?: string | null
          smart_name_source?: string | null
          smart_name_template_source?: string | null
          extension?: string | null
        }
      | undefined
    contentRow = contentStmt.get(fileFingerprint) as { meta?: unknown } | undefined
    segmentRows =
      (segStmt.all(fileFingerprint) as Array<{
        segment_index?: number
        status?: string
        start_pts_sec?: number
      }>) || []
  } catch (err) {
    logger.warn(
      LogCategory.ANALYSIS_QUEUE,
      `[视频补全标签聚合] 读取数据库状态失败，跳过聚合 (fileFingerprint=${fileFingerprint}):`,
      err
    )
    return emptyResult
  }

  if (!fileRow) {
    return emptyResult
  }

  const perceptionState = readPerceptionFromContentMeta(contentRow?.meta)
  const existingSignalsRaw =
    perceptionState.backfill_segment_signals &&
    typeof perceptionState.backfill_segment_signals === 'object'
      ? (perceptionState.backfill_segment_signals as Record<string, StagedSegmentSignal>)
      : {}
  const stagedSignals: Record<string, StagedSegmentSignal> = { ...existingSignalsRaw }

  let perceptionUpdated = false
  let signalsRecorded = false

  const segmentSignal = extractSegmentSignal(segmentIndex, perception)
  if (segmentSignal) {
    stagedSignals[String(segmentIndex)] = segmentSignal
    perceptionState.backfill_segment_signals = stagedSignals
    perceptionUpdated = true
    signalsRecorded = true
  }

  // 检查当前有效上限内的全部目标切片是否已完成
  const targetSegments =
    effectiveLimitSec > 0
      ? segmentRows.filter(
          row =>
            typeof row.start_pts_sec === 'number' &&
            Number.isFinite(row.start_pts_sec) &&
            row.start_pts_sec < effectiveLimitSec
        )
      : segmentRows

  const completedTargetSegments = targetSegments.filter(row => row.status === 'completed')
  const hasPendingOrProcessingTarget = targetSegments.some(
    row => row.status === 'pending' || row.status === 'processing'
  )
  // 终态判定（§3.2.4）：目标范围内无 pending/processing 分段且至少有 1 个 completed 分段
  const allTargetSegmentsTerminal =
    targetSegments.length > 0 &&
    !hasPendingOrProcessingTarget &&
    completedTargetSegments.length >= 1
  const allTargetSegmentsCompleted =
    targetSegments.length > 1 && targetSegments.every(row => row.status === 'completed')

  let tagsAdded: string[] = []
  let descriptionEnriched = false
  let smartNameBackfilled = false
  let optimisticLockConflicted = false
  let cachedLocaleTranslator: StaticLocaleTranslator | null = null
  const getLocaleTranslator = async (): Promise<StaticLocaleTranslator> => {
    if (!cachedLocaleTranslator) {
      cachedLocaleTranslator = await createStaticLocaleTranslator(language)
    }
    return cachedLocaleTranslator
  }

  // §3.2.4 Backfill 确定性无名补位（双列主权 + 占位名守卫 + 单语句对称乐观锁）
  if (allTargetSegmentsTerminal) {
    const expectedPrevSource = fileRow.smart_name_source ?? ''
    const expectedPrevRaw = fileRow.raw_smart_name ?? ''
    const rawSource = fileRow.smart_name_source ?? null
    const rawTemplateSource = fileRow.smart_name_template_source ?? null
    const rawSmartNameTrimmed = (fileRow.raw_smart_name ?? '').trim()
    const smartNameTrimmed = (fileRow.smart_name ?? '').trim()

    const isSovereigntyProtected =
      rawSource === 'user' || rawSource === 'ai' || rawTemplateSource === 'user'

    const isEligibleForNameBackfill =
      !isSovereigntyProtected &&
      ((rawSource == null &&
        (rawSmartNameTrimmed
          ? isPlaceholderOrHashFileName(rawSmartNameTrimmed)
          : !smartNameTrimmed || isPlaceholderOrHashFileName(smartNameTrimmed))) ||
        (rawSource === 'machine' &&
          ((!rawSmartNameTrimmed && !smartNameTrimmed) ||
            (Boolean(rawSmartNameTrimmed) && isPlaceholderOrHashFileName(rawSmartNameTrimmed)) ||
            (Boolean(smartNameTrimmed) && isPlaceholderOrHashFileName(smartNameTrimmed)))))

    if (isEligibleForNameBackfill) {
      const completedIndices = new Set<number>(
        completedTargetSegments
          .map(row => row.segment_index)
          .filter((idx): idx is number => typeof idx === 'number' && Number.isFinite(idx))
      )

      // 合并时间轴切片证据（file_video_chunks）与已完成分段暂存信号（backfill_segment_signals）
      const timelineEvidence = buildVideoTimelineNamingEvidence({
        db,
        fileFingerprint,
        language
      })

      type BackfillTagCandidate = {
        code: string
        displayName: string
        meanConf: number
        sliceHits: number
        rankingScore: number
        viaParentCode?: string
        parentCodes?: string[]
      }

      const mergedByCode = new Map<string, BackfillTagCandidate>()
      for (const item of timelineEvidence.topTags) {
        if (isExcludedVideoNamingCode(item.code)) continue
        mergedByCode.set(item.code, {
          code: item.code,
          displayName: item.displayName,
          meanConf: item.meanConf,
          sliceHits: item.sliceHits,
          rankingScore: item.rankingScore
        })
      }

      // 仅从已完成分段提取暂存视觉标签，绝不推断失败分段
      const stagedAgg = new Map<
        string,
        {
          code: string
          fallbackName: string
          confSum: number
          sliceHits: number
          viaParentCode?: string
          parentCodes?: string[]
        }
      >()
      for (const sig of Object.values(stagedSignals)) {
        if (!sig || typeof sig !== 'object') continue
        if (completedIndices.size > 0 && !completedIndices.has(sig.segmentIndex)) continue
        if (!Array.isArray(sig.tags)) continue
        const seenInSeg = new Map<string, StagedSegmentTag>()
        for (const tag of sig.tags) {
          if (!tag?.code) continue
          const code = tag.code.trim().toLowerCase()
          if (isExcludedVideoNamingCode(code, tag.viaParentCode, tag.parentCodes)) continue
          if (!Number.isFinite(tag.confidence) || tag.confidence < 0.5 || tag.confidence > 1) {
            continue
          }
          const prev = seenInSeg.get(code)
          if (!prev || tag.confidence > prev.confidence) {
            seenInSeg.set(code, tag)
          }
        }
        for (const [code, tag] of seenInSeg.entries()) {
          const acc = stagedAgg.get(code)
          if (!acc) {
            stagedAgg.set(code, {
              code,
              fallbackName: tag.tagName,
              confSum: tag.confidence,
              sliceHits: 1,
              viaParentCode: tag.viaParentCode,
              parentCodes: tag.parentCodes
            })
          } else {
            acc.confSum += tag.confidence
            acc.sliceHits += 1
            if (tag.viaParentCode && !acc.viaParentCode) acc.viaParentCode = tag.viaParentCode
            if (tag.parentCodes && tag.parentCodes.length > 0 && !acc.parentCodes) {
              acc.parentCodes = tag.parentCodes
            }
          }
        }
      }

      if (stagedAgg.size > 0) {
        const denom = Math.max(1, completedTargetSegments.length)
        const stagedCodes = Array.from(stagedAgg.keys())
        const ssotMap = resolveTagDisplayNamesSSOT(db, stagedCodes, language)
        for (const acc of stagedAgg.values()) {
          const meanConf = acc.confSum / acc.sliceHits
          const rankingScore = meanConf * Math.sqrt(Math.min(1, acc.sliceHits / denom))
          const ssotName = ssotMap[acc.code]
          if (!ssotName || ssotName === acc.code) continue
          const displayName = ssotName
          const existing = mergedByCode.get(acc.code)
          if (!existing || rankingScore > existing.rankingScore) {
            mergedByCode.set(acc.code, {
              code: acc.code,
              displayName,
              meanConf,
              sliceHits: acc.sliceHits,
              rankingScore,
              viaParentCode: acc.viaParentCode,
              parentCodes: acc.parentCodes
            })
          }
        }
      }

      const enrichedCandidates = Array.from(mergedByCode.values())
        .map(cand => enrichCandidateControlledAncestors(cand))
        .filter(cand => !isExcludedVideoNamingCode(cand.code, cand.viaParentCode, cand.parentCodes))

      const prunedCandidates = pruneAncestorTimelineTags(enrichedCandidates).sort((a, b) => {
        const scoreDiff = Math.round(b.rankingScore * 10000) - Math.round(a.rankingScore * 10000)
        if (scoreDiff !== 0) return scoreDiff
        if (b.sliceHits !== a.sliceHits) return b.sliceHits - a.sliceHits
        const meanDiff = Math.round(b.meanConf * 10000) - Math.round(a.meanConf * 10000)
        if (meanDiff !== 0) return meanDiff
        return a.code < b.code ? -1 : a.code > b.code ? 1 : 0
      })

      if (meetsVideoVisualEvidenceThreshold(prunedCandidates)) {
        const displayNames = prunedCandidates.map(item => item.displayName)
        const coreName = synthesizeVideoCoreNameFromTags(displayNames, language)
        if (coreName) {
          const normalizedName = ensureSmartNameExtension(
            coreName,
            fileRow.extension ?? '',
            fileRow.smart_name || coreName
          )
          const localeTranslator = await getLocaleTranslator()
          const useCjkPunctuation = /^(zh|ja)/i.test(localeTranslator.locale)
          const summaryTags = displayNames
            .slice(0, MAX_DESCRIPTION_ENRICH_TAGS)
            .join(useCjkPunctuation ? '、' : ', ')
          const backfillDescription = localeTranslator
            .t('视频画面包含：{tags}', { tags: summaryTags })
            .slice(0, MAX_DESCRIPTION_TOTAL_LENGTH)

          try {
            // 与乐观锁 UPDATE 在同一同步执行段内查工作区并去重，防止多个画面相似的无名视频回填同名
            const wsRow = db
              .prepare(
                `SELECT workspace_id FROM workspace_files WHERE file_fingerprint = ? LIMIT 1`
              )
              .get(fileFingerprint) as { workspace_id?: number } | undefined
            const finalName =
              wsRow?.workspace_id != null
                ? resolveUniqueSmartNameWithDb(
                    db,
                    normalizedName,
                    fileFingerprint,
                    wsRow.workspace_id
                  )
                : normalizedName
            const updRes = db
              .prepare(
                `UPDATE files
                 SET raw_smart_name = ?,
                     smart_name = ?,
                     smart_name_source = 'machine',
                     description = CASE WHEN COALESCE(TRIM(description), '') = '' THEN ? ELSE description END,
                     pinyin_state = 0,
                     modified_at = CURRENT_TIMESTAMP
                 WHERE file_fingerprint = ?
                   AND COALESCE(smart_name_source, '') = ?
                   AND COALESCE(raw_smart_name, '') = ?
                   AND COALESCE(smart_name_template_source, '') != 'user'`
              )
              .run(
                coreName,
                finalName,
                backfillDescription,
                fileFingerprint,
                expectedPrevSource,
                expectedPrevRaw
              )

            if (updRes && updRes.changes > 0) {
              smartNameBackfilled = true
              if (!(fileRow.description || '').trim()) {
                descriptionEnriched = true
                fileRow.description = backfillDescription
              }
            } else {
              optimisticLockConflicted = true
            }
          } catch (err) {
            logger.warn(
              LogCategory.ANALYSIS_QUEUE,
              `[视频补全无名补位] 原子更新 files.smart_name 失败 (file=${fileFingerprint}):`,
              err
            )
          }
        }
      }
    }
  }

  if (allTargetSegmentsCompleted) {
    const allStaged = Object.values(stagedSignals)
    const tagStats = new Map<
      string,
      {
        tagName: string
        code?: string
        maxConfidence: number
        segmentIndices: Set<number>
        viaParentCode?: string
        parentCodes?: string[]
      }
    >()
    const keywordPool = new Set<string>()

    for (const sig of allStaged) {
      if (!sig || typeof sig !== 'object') continue
      if (Array.isArray(sig.keywords)) {
        for (const kw of sig.keywords) {
          if (typeof kw === 'string' && kw.trim()) keywordPool.add(kw.trim())
        }
      }
      if (!Array.isArray(sig.tags)) continue
      for (const tag of sig.tags) {
        if (!tag || !tag.tagName) continue
        const key = tag.code || tag.tagName.toLowerCase()
        const prev = tagStats.get(key)
        if (!prev) {
          tagStats.set(key, {
            tagName: tag.tagName,
            code: tag.code,
            maxConfidence: tag.confidence,
            segmentIndices: new Set([sig.segmentIndex]),
            viaParentCode: tag.viaParentCode,
            parentCodes: tag.parentCodes
          })
        } else {
          prev.segmentIndices.add(sig.segmentIndex)
          if (tag.confidence > prev.maxConfidence) {
            prev.maxConfidence = tag.confidence
            if (tag.code) prev.code = tag.code
            if (tag.viaParentCode) prev.viaParentCode = tag.viaParentCode
            if (tag.parentCodes && tag.parentCodes.length > 0) prev.parentCodes = tag.parentCodes
          }
        }
      }
    }

    const admitted = Array.from(tagStats.values())
      .filter(entry => {
        const recurrence = entry.segmentIndices.size
        return (
          entry.maxConfidence >= HIGH_CONFIDENCE_SINGLE_SLICE_THRESHOLD ||
          (recurrence >= 2 && entry.maxConfidence >= MULTI_SLICE_CONFIDENCE_THRESHOLD)
        )
      })
      .sort((a, b) => {
        const scoreA = a.maxConfidence + Math.min(0.25, (a.segmentIndices.size - 1) * 0.08)
        const scoreB = b.maxConfidence + Math.min(0.25, (b.segmentIndices.size - 1) * 0.08)
        return scoreB - scoreA
      })
      .slice(0, MAX_AGGREGATED_VISUAL_TAGS)

    const preResolveBatch = Array.from(
      new Set(admitted.map(item => item.tagName).filter(name => Boolean(name && name.trim())))
    )
    if (preResolveBatch.length > 0) {
      try {
        await preResolveControlledCandidates(preResolveBatch, language)
      } catch (err) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[视频补全标签聚合] 前置受控词回源降级 (file=${fileFingerprint}):`,
          err
        )
      }
    }

    const resolveCode = (lemma: string): string | undefined =>
      input.resolveControlledCode?.(lemma) || resolveControlledTagCode(lemma)

    // 读取既有标签，保证严格纯增量不重复写入
    const existingTagCodes = new Set<string>()
    try {
      const relRows = db
        .prepare('SELECT tag_code FROM file_tag_relations WHERE file_fingerprint = ?')
        .all(fileFingerprint) as Array<{ tag_code?: string }>
      for (const r of relRows) {
        if (r?.tag_code) existingTagCodes.add(r.tag_code)
      }
    } catch (err) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[视频补全标签聚合] 读取既有标签失败 (file=${fileFingerprint}):`,
        err
      )
    }

    const normalizedTags: NormalizedPipelineTagInput[] = []
    const addedCodes: string[] = []
    const fallbackLabelsByCode = new Map<string, string>()

    for (const candidate of admitted) {
      const resolvedCode = (candidate.code || resolveCode(candidate.tagName) || '')
        .trim()
        .toLowerCase()
      if (!resolvedCode || existingTagCodes.has(resolvedCode)) continue
      const viaParentCode = candidate.viaParentCode || candidate.parentCodes?.[0]
      const confidence = Math.min(0.95, Number(candidate.maxConfidence.toFixed(3)))

      let rawInput: PipelineTagInput
      if (isControlledTagCode(resolvedCode)) {
        rawInput = {
          kind: 'controlled',
          code: resolvedCode as `${ControlledTagPrefix}${string}`,
          confidence,
          viaParentCode,
          parentCodes: candidate.parentCodes,
          group: 'visual'
        }
      } else if (
        resolvedCode.startsWith('_ext.') ||
        resolvedCode.startsWith('user.') ||
        resolvedCode.startsWith('custom.')
      ) {
        if (!candidate.tagName || !candidate.tagName.trim()) continue
        rawInput = {
          kind: 'ext',
          code: resolvedCode as `${PrivateTagPrefix}${string}`,
          originLabel: candidate.tagName,
          originLocale: language,
          confidence,
          viaParentCode,
          parentCodes: candidate.parentCodes,
          group: 'visual'
        }
      } else {
        continue
      }

      try {
        const normalized = normalizeAndAssertPipelineTagInput(rawInput)
        existingTagCodes.add(normalized.code)
        normalizedTags.push(normalized)
        addedCodes.push(normalized.code)
        if (candidate.tagName && candidate.tagName.trim()) {
          fallbackLabelsByCode.set(normalized.code, candidate.tagName.trim())
        }
      } catch (normErr) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[视频补全标签聚合] 非法标签输入已拦截跳过 (file=${fileFingerprint}, code=${resolvedCode}):`,
          normErr
        )
      }
    }

    if (normalizedTags.length > 0) {
      try {
        TagReconciliationArbiter.reconcileAndSaveNormalized({
          db,
          fileFingerprint,
          groundTruthTags: normalizedTags,
          clearTagGroups: [],
          language,
          resolveControlledCode: input.resolveControlledCode
        })
        const displayMap = resolveTagDisplayNamesSSOT(db, addedCodes, language)
        tagsAdded = addedCodes
          .map(code => {
            const resolved = displayMap[code]
            if (resolved && resolved !== code) return resolved
            return fallbackLabelsByCode.get(code) || resolved || code
          })
          .filter(Boolean)
      } catch (err) {
        logger.warn(
          LogCategory.ANALYSIS_QUEUE,
          `[视频补全标签聚合] 增量落库视觉标签失败 (file=${fileFingerprint}):`,
          err
        )
      }
    }

    // 摘要无损增量丰富：仅当后续切片确实产出了自然语言描述（summarySnippet）时才补充，不再将受控标签硬拼进 description
    const prevEnrichment =
      perceptionState.backfill_enrichment && typeof perceptionState.backfill_enrichment === 'object'
        ? (perceptionState.backfill_enrichment as Record<string, any>)
        : {}
    const summarySnippets = Object.values(stagedSignals)
      .filter((sig): sig is StagedSegmentSignal => Boolean(sig && typeof sig === 'object'))
      .sort((a, b) => a.segmentIndex - b.segmentIndex)
      .map(sig => (typeof sig.summarySnippet === 'string' ? sig.summarySnippet.trim() : ''))
      .filter(Boolean)

    if (
      !prevEnrichment.descriptionEnriched &&
      !descriptionEnriched &&
      !optimisticLockConflicted &&
      summarySnippets.length > 0
    ) {
      const localeTranslator = await getLocaleTranslator()
      const nextDesc = buildIncrementalDescription(
        fileRow.description,
        summarySnippets,
        localeTranslator
      )
      if (nextDesc && nextDesc !== (fileRow.description || '').trim()) {
        try {
          db.prepare(
            'UPDATE files SET description = ?, pinyin_state = 0 WHERE file_fingerprint = ?'
          ).run(nextDesc, fileFingerprint)
          descriptionEnriched = true
        } catch (err) {
          logger.warn(
            LogCategory.ANALYSIS_QUEUE,
            `[视频补全标签聚合] 更新增量摘要失败 (file=${fileFingerprint}):`,
            err
          )
        }
      }
    }

    perceptionState.backfill_enrichment = {
      completedAt: new Date().toISOString(),
      completedSegmentCount: targetSegments.length,
      targetSegmentCount: targetSegments.length,
      aggregatedTagCount: tagsAdded.length,
      addedTags: tagsAdded,
      enrichedKeywords: Array.from(keywordPool).slice(0, MAX_STAGED_KEYWORDS_PER_SEGMENT),
      descriptionEnriched: Boolean(prevEnrichment.descriptionEnriched || descriptionEnriched),
      smartNameBackfilled,
      stage34Triggered: false,
      stage34DecisionReason: 'zero_llm_waste_policy'
    }
    perceptionUpdated = true
  }

  if (tagsAdded.length > 0 || descriptionEnriched || smartNameBackfilled) {
    input.queueFtsSync?.(fileFingerprint)
  }

  if (perceptionUpdated) {
    try {
      const nextMeta = mergePerceptionIntoContentMeta(contentRow?.meta, perceptionState, true)
      const updRes = db
        .prepare('UPDATE file_contents SET meta = ? WHERE file_fingerprint = ?')
        .run(nextMeta, fileFingerprint)
      if (!updRes || updRes.changes === 0) {
        db.prepare(
          'INSERT OR IGNORE INTO file_contents (file_fingerprint, meta) VALUES (?, ?)'
        ).run(fileFingerprint, nextMeta)
      }
    } catch (err) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[视频补全标签聚合] 回写 file_contents.meta 失败 (file=${fileFingerprint}):`,
        err
      )
    }
  }

  return {
    signalsRecorded,
    allTargetSegmentsCompleted,
    tagsAdded,
    descriptionEnriched,
    smartNameBackfilled,
    stage34Triggered: false
  }
}
