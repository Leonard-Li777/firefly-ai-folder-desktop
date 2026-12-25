import {
  CANONICAL_NAMES,
  DIMENSION_CODES,
  FACT_TAG_CONFIDENCE,
  LogCategory,
  concept,
  getCanonicalConceptName,
  isControlledTagCode,
  isSubLevelSensitiveTag,
  logger,
  resolveVideoDurationSec,
  type ControlledTagPrefix,
  type PrivateTagPrefix
} from '@firefly/shared'
import {
  TagReconciliationArbiter,
  normalizeAndAssertPipelineTagInput,
  preResolveControlledCandidates,
  resolveControlledTagCode,
  type NormalizedPipelineTagInput,
  type PipelineTagInput
} from '@firefly/core-engine'
import type { OmniPerceptionResponse } from '../../system/omni-service/types'
import { decompressJson } from '../../../utils/text-compressor'
import {
  mergePerceptionIntoContentMeta,
  readPerceptionFromContentMeta
} from '../../../utils/exif-sanitizer'
import { getEditionPolicy } from '../../../../shared/edition'

export interface VideoSegmentSafetyAggregationInput {
  db: any
  fileFingerprint: string
  enableNsfwPerception: boolean
  perception: OmniPerceptionResponse | undefined
  language?: string
  resolveControlledCode?: (lemma: string) => string | undefined
  queueFtsSync?: (fileFingerprint: string) => void
}

export interface VideoSegmentSafetyAggregationResult {
  exifUpdated: boolean
  tagsUpdated: boolean
  escalatedRating?: string
  backfilledAllAges: boolean
  escalatedMosaicLevel?: number
}

interface RatingSpec {
  rank: number
  tagName: string
  tagCode: string
}

const RATING_SPECS: Record<string, RatingSpec> = {
  r18g: {
    rank: 5,
    tagName: getCanonicalConceptName(concept('R-18G')) || 'R-18G',
    tagCode: concept('R-18G')
  },
  r18: {
    rank: 4,
    tagName: getCanonicalConceptName(concept('R-18')) || 'R-18',
    tagCode: concept('R-18')
  },
  r15: {
    rank: 3,
    tagName: getCanonicalConceptName(concept('R-15')) || 'R-15',
    tagCode: concept('R-15')
  },
  pg13: {
    rank: 2,
    tagName: getCanonicalConceptName(concept('PG-13')) || 'PG-13',
    tagCode: concept('PG-13')
  },
  safe: {
    rank: 1,
    tagName: CANONICAL_NAMES.ALL_AGE,
    tagCode: concept('全年龄')
  }
}

const AUDIO_DURATION_TOLERANCE_SEC = 2.0
const VIDEO_TAIL_TOLERANCE_SEC = 2.0

function normalizeRatingSpec(raw: unknown, tags: string[] = []): RatingSpec | undefined {
  if (typeof raw === 'string' && raw.trim()) {
    const key = raw
      .trim()
      .toLowerCase()
      .replace(/[-_\s]/g, '')
    if (key === 'r18g') return RATING_SPECS.r18g
    if (key === 'r18') return RATING_SPECS.r18
    if (key === 'r15') return RATING_SPECS.r15
    if (key === 'pg13') return RATING_SPECS.pg13
    if (key === 'safe' || key === 'allages') return RATING_SPECS.safe
    const code = resolveControlledTagCode(raw.trim())
    if (code === RATING_SPECS.r18g.tagCode) return RATING_SPECS.r18g
    if (code === RATING_SPECS.r18.tagCode) return RATING_SPECS.r18
    if (code === RATING_SPECS.r15.tagCode) return RATING_SPECS.r15
    if (code === RATING_SPECS.pg13.tagCode) return RATING_SPECS.pg13
    if (code === RATING_SPECS.safe.tagCode) return RATING_SPECS.safe
  }

  let best: RatingSpec | undefined
  for (const tag of tags) {
    if (typeof tag !== 'string' || !tag.trim()) continue
    const spec = normalizeRatingSpec(tag, [])
    if (spec && (!best || spec.rank > best.rank)) {
      best = spec
    }
  }
  return best
}

function isSafeOrAllAgesToken(tag: string): boolean {
  const trimmed = tag.trim()
  if (!trimmed) return false
  const lower = trimmed.toLowerCase()
  if (lower === 'safe' || lower === 'all_ages' || lower === 'allages') return true
  const code = resolveControlledTagCode(trimmed)
  return (
    code === RATING_SPECS.safe.tagCode ||
    resolveControlledTagCode(trimmed) === resolveControlledTagCode('安全')
  )
}

function resolveSubtagMapping(
  tagName: string,
  tagCode: string | undefined
): { rootCode: string; dimName: string; parentCategoryName: string } | null {
  const codeOrName = tagCode || tagName
  if (
    codeOrName === concept('露骨性行为') ||
    codeOrName === concept('软色情') ||
    tagName === '露骨性行为' ||
    tagName === '软色情'
  ) {
    return {
      rootCode: DIMENSION_CODES.PORN_SUBDIVISION,
      dimName: getCanonicalConceptName(DIMENSION_CODES.PORN_SUBDIVISION) || '色情细分',
      parentCategoryName: getCanonicalConceptName(concept('色情')) || '色情'
    }
  }
  if (tagName === '血腥暴力' || codeOrName === resolveControlledTagCode('血腥暴力')) {
    return {
      rootCode: DIMENSION_CODES.BLOODY_SUBDIVISION,
      dimName: getCanonicalConceptName(DIMENSION_CODES.BLOODY_SUBDIVISION) || '血腥细分',
      parentCategoryName: getCanonicalConceptName(concept('血腥')) || '血腥'
    }
  }
  if (tagName === '涉政违规' || codeOrName === resolveControlledTagCode('涉政违规')) {
    return {
      rootCode: DIMENSION_CODES.POLITICAL_SUBDIVISION,
      dimName: getCanonicalConceptName(DIMENSION_CODES.POLITICAL_SUBDIVISION) || '涉政细分',
      parentCategoryName: getCanonicalConceptName(concept('涉政')) || '涉政'
    }
  }
  if (tagName === '违法违规' || codeOrName === resolveControlledTagCode('违法违规')) {
    return {
      rootCode: DIMENSION_CODES.VIOLATION_SUBDIVISION,
      dimName: getCanonicalConceptName(DIMENSION_CODES.VIOLATION_SUBDIVISION) || '违规细分',
      parentCategoryName: getCanonicalConceptName(concept('违规')) || '违规'
    }
  }
  return null
}

function parseExifObject(rawExif: unknown): Record<string, any> {
  if (!rawExif) return {}
  if (ArrayBuffer.isView(rawExif)) {
    const buf = Buffer.isBuffer(rawExif)
      ? rawExif
      : Buffer.from(rawExif.buffer, rawExif.byteOffset, rawExif.byteLength)
    const decompressed = decompressJson(buf)
    if (decompressed && typeof decompressed === 'object') {
      return { ...(decompressed as Record<string, any>) }
    }
    return {}
  }
  if (rawExif instanceof ArrayBuffer) {
    const decompressed = decompressJson(Buffer.from(rawExif))
    if (decompressed && typeof decompressed === 'object') {
      return { ...(decompressed as Record<string, any>) }
    }
    return {}
  }
  if (typeof rawExif === 'object') {
    return { ...(rawExif as Record<string, any>) }
  }
  const decompressed = decompressJson(rawExif as any)
  if (decompressed && typeof decompressed === 'object') {
    return { ...(decompressed as Record<string, any>) }
  }
  if (typeof rawExif === 'string') {
    try {
      const parsed = JSON.parse(rawExif)
      if (parsed && typeof parsed === 'object') return { ...parsed }
    } catch {
      // 非 JSON 字符串忽略，返回空对象
    }
  }
  return {}
}

function resolveProbedVideoDurationSec(exif: Record<string, any>): number | null {
  const sec = resolveVideoDurationSec(exif)
  return sec > 0 ? sec : null
}

function isAudioCoverageCompleteForBackfill(perception: Record<string, any>): boolean {
  if (perception.has_audio_stream === false) return true
  if (perception.audio_truncated === false) return true
  if (perception.audio_truncated === true) return false

  // 兼容仅落了总时长与已分析时长字段的场景
  if (
    typeof perception.audio_total_duration_sec === 'number' &&
    Number.isFinite(perception.audio_total_duration_sec) &&
    typeof perception.audio_analyzed_duration_sec === 'number' &&
    Number.isFinite(perception.audio_analyzed_duration_sec)
  ) {
    return (
      perception.audio_analyzed_duration_sec + AUDIO_DURATION_TOLERANCE_SEC >=
      perception.audio_total_duration_sec
    )
  }

  return false
}

/**
 * 在单个后台视频切片（k >= 1）完成向量持久化并标记 completed 后，
 * 对文件主记录与标签树执行单调安全聚合与全量完备「全年龄」延迟补标 (Spec §3.2 / §4)：
 * 1. 打码等级（mosaic_level）单调取 max 并更新薄码/有码事实标签；
 * 2. NSFW 风险分级与敏感标签单调上浮（严格尊重 files.rating_user_override）；
 * 3. 当且仅当全部切片完成、视频无未扫描尾部、音轨完成全量 ASR（或无音轨）且插件未禁用时，
 *    补签发 `全年龄` (`builtin.all_ages`) 并将 `nsfw_completeness` 置为 `'complete'`。
 */
export async function aggregateVideoSegmentSafetyAfterCompletion(
  input: VideoSegmentSafetyAggregationInput
): Promise<VideoSegmentSafetyAggregationResult> {
  const emptyResult: VideoSegmentSafetyAggregationResult = {
    exifUpdated: false,
    tagsUpdated: false,
    backfilledAllAges: false
  }

  const { db, fileFingerprint, enableNsfwPerception, perception, language = 'zh-CN' } = input
  if (!db || typeof db.prepare !== 'function' || !fileFingerprint) {
    return emptyResult
  }

  // 兼容单测中的轻量 mock db（未实现 .get / SQL 表时安全退出，不阻断切片主流程）
  let fileRow: { rating_user_override?: string | number | boolean | null } | undefined
  let contentRow: { exif?: unknown; meta?: unknown } | undefined
  let segmentRows: Array<{ status?: string; end_pts_sec?: number }> = []
  try {
    const fileStmt = db.prepare('SELECT rating_user_override FROM files WHERE file_fingerprint = ?')
    const contentStmt = db.prepare(
      'SELECT exif, meta FROM file_contents WHERE file_fingerprint = ?'
    )
    const segStmt = db.prepare(
      'SELECT status, end_pts_sec FROM file_video_segments WHERE file_fingerprint = ?'
    )
    if (
      typeof fileStmt?.get !== 'function' ||
      typeof contentStmt?.get !== 'function' ||
      typeof segStmt?.all !== 'function'
    ) {
      return emptyResult
    }
    fileRow = fileStmt.get(fileFingerprint) as
      | { rating_user_override?: string | number | boolean | null }
      | undefined
    contentRow = contentStmt.get(fileFingerprint) as { exif?: unknown; meta?: unknown } | undefined
    segmentRows =
      (segStmt.all(fileFingerprint) as Array<{ status?: string; end_pts_sec?: number }>) || []
  } catch (err) {
    logger.debug(
      LogCategory.ANALYSIS_QUEUE,
      `[视频补全安全聚合] 读取数据库状态跳过 (file=${fileFingerprint}):`,
      err
    )
    return emptyResult
  }

  if (!fileRow) {
    return emptyResult
  }

  const rawOverride =
    typeof fileRow.rating_user_override === 'string'
      ? fileRow.rating_user_override.trim()
      : fileRow.rating_user_override
  const hasUserRatingOverride =
    Boolean(rawOverride) && rawOverride !== '0' && rawOverride !== 'false'
  // 只读 file_contents.exif 获取文件原生时长等物理属性；分析/感知状态一律读写 file_contents.meta.perception
  const rawExif = parseExifObject(contentRow?.exif)
  const perceptionState = readPerceptionFromContentMeta(contentRow?.meta)
  let perceptionUpdated = false
  let escalatedRating: string | undefined
  let escalatedMosaicLevel: number | undefined
  let backfilledAllAges = false

  const normalizedTags: NormalizedPipelineTagInput[] = []
  const preResolveSeedLabels: string[] = []

  const pushNormalizedFactTag = (
    rawCode: string | undefined,
    fallbackLabel: string,
    viaParentCode: string
  ): void => {
    const cleanCode = (rawCode || '').trim().toLowerCase()
    let rawInput: PipelineTagInput
    if (cleanCode && isControlledTagCode(cleanCode)) {
      rawInput = {
        kind: 'controlled',
        code: cleanCode as `${ControlledTagPrefix}${string}`,
        confidence: FACT_TAG_CONFIDENCE,
        viaParentCode,
        parentCodes: [viaParentCode],
        group: 'fact'
      }
    } else {
      const label = fallbackLabel.trim()
      if (!label) return
      const hasPrivatePrefix =
        cleanCode.startsWith('_ext.') ||
        cleanCode.startsWith('user.') ||
        cleanCode.startsWith('custom.')
      rawInput = {
        kind: 'ext',
        ...(hasPrivatePrefix ? { code: cleanCode as `${PrivateTagPrefix}${string}` } : {}),
        originLabel: label,
        originLocale: language,
        confidence: FACT_TAG_CONFIDENCE,
        viaParentCode,
        parentCodes: [viaParentCode],
        group: 'fact'
      }
    }
    try {
      normalizedTags.push(normalizeAndAssertPipelineTagInput(rawInput))
    } catch (normErr) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[视频补全安全聚合] 非法标签输入已拦截跳过 (file=${fileFingerprint}, code=${cleanCode}):`,
        normErr
      )
    }
  }

  // 待前置回源的动态词列表（确保 preResolve 先执行，再查 resolveTagCode）
  let pendingMosaicTagName: string | undefined
  let pendingSecurityConfName: string | undefined
  let pendingSensCategories: string[] = []
  let pendingSubTags: string[] = []

  // 1. 马赛克/打码等级单调上浮（无视 NSFW 插件开关，视觉实体缺陷恒做单调聚合）
  const incomingMosaicLevel =
    typeof perception?.mosaic_level === 'number' && Number.isFinite(perception.mosaic_level)
      ? perception.mosaic_level
      : 0
  const existingMosaicLevel =
    typeof perceptionState.mosaic_level === 'number' &&
    Number.isFinite(perceptionState.mosaic_level)
      ? perceptionState.mosaic_level
      : 0

  if (incomingMosaicLevel > existingMosaicLevel && incomingMosaicLevel >= 1) {
    perceptionState.mosaic_level = incomingMosaicLevel
    perceptionState.has_mosaic = true
    perceptionState.mosaic_status = incomingMosaicLevel >= 2 ? 'heavy' : 'thin'
    perceptionUpdated = true
    escalatedMosaicLevel = incomingMosaicLevel

    pendingMosaicTagName =
      incomingMosaicLevel >= 2 ? CANONICAL_NAMES.HAS_MOSAIC : CANONICAL_NAMES.THIN_MOSAIC
  }

  // 2. NSFW 风险单调上浮与延迟「全年龄」补标（仅在启用 NSFW 感知且引擎未返回 disabled 时）
  const pluginAllowsNsfw =
    enableNsfwPerception !== false && perception?.nsfw_completeness !== 'disabled'

  const existingNsfwTags = Array.isArray(perceptionState.nsfw_tags)
    ? perceptionState.nsfw_tags.filter(
        (t: unknown): t is string => typeof t === 'string' && !isSafeOrAllAgesToken(t)
      )
    : []
  const existingSensitiveTypes = Array.isArray(perceptionState.sensitive_types)
    ? perceptionState.sensitive_types.filter(
        (t: unknown): t is string => typeof t === 'string' && Boolean(t.trim())
      )
    : []
  const existingRatingSpec = normalizeRatingSpec(perceptionState.content_rating, existingNsfwTags)
  let currentRatingRank = existingRatingSpec?.rank ?? 0

  if (pluginAllowsNsfw && perception) {
    const incomingRawNsfwTags = Array.isArray(perception.nsfw_tags)
      ? perception.nsfw_tags.filter(
          (t): t is string => typeof t === 'string' && Boolean(t.trim()) && !isSafeOrAllAgesToken(t)
        )
      : []
    const incomingSensitiveTypes = Array.isArray(perception.sensitive_types)
      ? perception.sensitive_types.filter(
          (t): t is string => typeof t === 'string' && Boolean(t.trim())
        )
      : []

    const incomingRatingSpec = normalizeRatingSpec(perception.content_rating, incomingRawNsfwTags)
    const incomingRiskSpec =
      incomingRatingSpec && incomingRatingSpec.rank >= 2 ? incomingRatingSpec : undefined

    const newSensitiveTypes = incomingSensitiveTypes.filter(
      st => !existingSensitiveTypes.includes(st)
    )
    const newNsfwTags = incomingRawNsfwTags.filter(t => !existingNsfwTags.includes(t))

    if (newSensitiveTypes.length > 0) {
      perceptionState.sensitive_types = [...existingSensitiveTypes, ...newSensitiveTypes]
      perceptionUpdated = true
    }
    if (newNsfwTags.length > 0) {
      perceptionState.nsfw_tags = [...existingNsfwTags, ...newNsfwTags]
      perceptionUpdated = true
    }

    // 分级单调上浮（绝不覆盖用户显式手选分级 files.rating_user_override）
    if (!hasUserRatingOverride && incomingRiskSpec && incomingRiskSpec.rank > currentRatingRank) {
      currentRatingRank = incomingRiskSpec.rank
      perceptionState.content_rating = incomingRiskSpec.tagName
      perceptionUpdated = true
      escalatedRating = incomingRiskSpec.tagName

      preResolveSeedLabels.push(incomingRiskSpec.tagName)
      pushNormalizedFactTag(
        incomingRiskSpec.tagCode,
        incomingRiskSpec.tagName,
        DIMENSION_CODES.CONTENT_RATING
      )
    }

    const totalSensitiveTypes = Array.isArray(perceptionState.sensitive_types)
      ? perceptionState.sensitive_types
      : []
    const effectiveRisk = (incomingRiskSpec?.rank ?? 0) >= 4 || totalSensitiveTypes.length > 0

    if (!hasUserRatingOverride && effectiveRisk) {
      pendingSecurityConfName = '保密'
      pendingSensCategories = newSensitiveTypes
      pendingSubTags = newNsfwTags
    }

    if (perception.video_truncated === true && perceptionState.video_truncated !== true) {
      perceptionState.video_truncated = true
      perceptionUpdated = true
    }

    // 3. 尾片全部完成后的完备「全年龄」延迟补标：
    const hasAnySegments = segmentRows.length > 0
    const allSegmentsCompleted =
      hasAnySegments && segmentRows.every(row => row.status === 'completed')
    const maxCompletedEndSec = segmentRows.reduce((max, row) => {
      const val =
        typeof row.end_pts_sec === 'number' && Number.isFinite(row.end_pts_sec)
          ? row.end_pts_sec
          : 0
      return Math.max(max, val)
    }, 0)
    const probedVideoDurationSec = resolveProbedVideoDurationSec(rawExif)
    const noVisualTruncation =
      perceptionState.video_truncated !== true && perception.video_truncated !== true
    const visualTailCovered =
      noVisualTruncation &&
      (probedVideoDurationSec === null
        ? perceptionState.video_truncated === false
        : maxCompletedEndSec + VIDEO_TAIL_TOLERANCE_SEC >= probedVideoDurationSec)
    const audioComplete = isAudioCoverageCompleteForBackfill(perceptionState)
    const stage0NotDisabled = perceptionState.nsfw_completeness !== 'disabled'
    const noRiskDetected =
      currentRatingRank < 2 &&
      (!Array.isArray(perceptionState.sensitive_types) ||
        perceptionState.sensitive_types.length === 0)

    if (
      !hasUserRatingOverride &&
      stage0NotDisabled &&
      allSegmentsCompleted &&
      visualTailCovered &&
      audioComplete &&
      noRiskDetected
    ) {
      if (
        perceptionState.content_rating !== CANONICAL_NAMES.ALL_AGE ||
        perceptionState.nsfw_completeness !== 'complete'
      ) {
        perceptionState.content_rating = CANONICAL_NAMES.ALL_AGE
        perceptionState.nsfw_completeness = 'complete'
        perceptionUpdated = true
        backfilledAllAges = true
      }
      preResolveSeedLabels.push(CANONICAL_NAMES.ALL_AGE)
      pushNormalizedFactTag(
        RATING_SPECS.safe.tagCode,
        CANONICAL_NAMES.ALL_AGE,
        DIMENSION_CODES.CONTENT_RATING
      )
    } else if (
      allSegmentsCompleted &&
      visualTailCovered &&
      audioComplete &&
      stage0NotDisabled &&
      perceptionState.nsfw_completeness !== 'complete'
    ) {
      // 已完备但命中了 R-15/R-18/R-18G 风险时，同样将完备态同步收口为 complete（保留风险分级，不落全年龄）
      perceptionState.nsfw_completeness = 'complete'
      perceptionUpdated = true
    }
  }

  // 在解析具体受控码与细分归属前，先批量执行 preResolveControlledCandidates，
  // 避免 `血腥暴力`/`涉政违规`/`违法违规`/`保密` 因未在 AOT 而被静默丢失。
  const preResolveBatch = Array.from(
    new Set(
      [
        pendingMosaicTagName,
        pendingSecurityConfName,
        ...pendingSensCategories,
        ...pendingSubTags,
        ...preResolveSeedLabels
      ].filter((w): w is string => Boolean(w && w.trim()))
    )
  )
  if (preResolveBatch.length > 0) {
    try {
      await preResolveControlledCandidates(preResolveBatch, language)
    } catch (err) {
      logger.warn(
        LogCategory.ANALYSIS_QUEUE,
        `[视频补全安全聚合] 前置受控词回源降级 (file=${fileFingerprint}):`,
        err
      )
    }
  }

  const resolveCode = (lemma: string): string | undefined =>
    input.resolveControlledCode?.(lemma) || resolveControlledTagCode(lemma)

  if (pendingMosaicTagName) {
    const mosaicCode = resolveCode(pendingMosaicTagName) || concept(pendingMosaicTagName as any)
    pushNormalizedFactTag(mosaicCode, pendingMosaicTagName, DIMENSION_CODES.MOSAIC_LEVEL)
  }

  if (pendingSecurityConfName) {
    const confCode = resolveCode(pendingSecurityConfName)
    const confName =
      (confCode ? getCanonicalConceptName(confCode) : undefined) || pendingSecurityConfName
    if (perceptionState.security_level !== confName) {
      perceptionState.security_level = confName
      perceptionUpdated = true
    }
    pushNormalizedFactTag(confCode, confName, DIMENSION_CODES.SECURITY_LEVEL)
  }

  if (pendingSensCategories.length > 0) {
    for (const cat of pendingSensCategories) {
      const catCode = resolveCode(cat)
      pushNormalizedFactTag(catCode, cat, DIMENSION_CODES.SENSITIVE_CONTENT)
    }
  }

  // 独立按 subTag 自身语义映射到对应细分子维度（即使母类此前切片已落库也能独立增量落库，且严禁跨类错挂）
  if (pendingSubTags.length > 0) {
    for (const subTag of pendingSubTags) {
      const subCode = resolveCode(subTag)
      const mapping = resolveSubtagMapping(subTag, subCode)
      if (!mapping) continue
      // 若子标签对应母类此前尚未记录进 perceptionState.sensitive_types，顺带补齐 perceptionState；
      // 同时幂等补推母类事实标签，确保库中与本批上下文均具备母类（满足色情细分/血腥细分等触发条件门禁）
      const knownCats = Array.isArray(perceptionState.sensitive_types)
        ? perceptionState.sensitive_types
        : []
      if (!knownCats.includes(mapping.parentCategoryName)) {
        perceptionState.sensitive_types = [...knownCats, mapping.parentCategoryName]
        perceptionUpdated = true
      }
      const catCode = resolveCode(mapping.parentCategoryName)
      pushNormalizedFactTag(catCode, mapping.parentCategoryName, DIMENSION_CODES.SENSITIVE_CONTENT)
      // 萤核千寻（search_free）仅输出一级敏感类标签，所有子级细分标签一律过滤不输出
      if (getEditionPolicy().getSensitiveTagPolicy() !== 'l1_only') {
        pushNormalizedFactTag(subCode, subTag, mapping.rootCode)
      }
    }
  }

  const effectiveNormalizedTags =
    getEditionPolicy().getSensitiveTagPolicy() === 'l1_only'
      ? normalizedTags.filter(
          t =>
            !isSubLevelSensitiveTag({
              tagCode: t.code,
              viaParentCode: t.viaParentCode,
              parentCodes: t.parentCodes,
              codePath: t.codePath
            })
        )
      : normalizedTags

  if (perceptionUpdated) {
    const nextMeta = mergePerceptionIntoContentMeta(contentRow?.meta, perceptionState, true)
    const updStmt = db.prepare('UPDATE file_contents SET meta = ? WHERE file_fingerprint = ?')
    const updRes = updStmt.run(nextMeta, fileFingerprint)
    if (!updRes || updRes.changes === 0) {
      db.prepare('INSERT OR IGNORE INTO file_contents (file_fingerprint, meta) VALUES (?, ?)').run(
        fileFingerprint,
        nextMeta
      )
    }
  }

  let tagsUpdated = false
  if (effectiveNormalizedTags.length > 0) {
    TagReconciliationArbiter.reconcileAndSaveNormalized({
      db,
      fileFingerprint,
      groundTruthTags: effectiveNormalizedTags,
      clearTagGroups: [],
      language,
      resolveControlledCode: input.resolveControlledCode
    })
    tagsUpdated = true
    input.queueFtsSync?.(fileFingerprint)
  }

  return {
    exifUpdated: perceptionUpdated,
    tagsUpdated,
    escalatedRating,
    backfilledAllAges,
    escalatedMosaicLevel
  }
}
